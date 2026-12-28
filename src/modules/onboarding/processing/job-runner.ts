import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient, ProcessingJobType } from '@prisma/client';
import { logger } from '../../../lib/logger.js';
import { env } from '../../../config/env.js';

/**
 * Durable, database-backed job foundation (decision #7 — no Redis/SQS
 * without a concrete justified need). Same in-process `setInterval(...)
 * .unref()` polling shape as every other scheduler in this codebase
 * (reminder-scheduler.ts), but backed by the ProcessingJob table instead
 * of relying on the caller's own dedup/claim logic — this is what makes
 * it a reusable foundation rather than another one-off scheduler.
 *
 * Restart recovery is NOT a separate code path: a CLAIMED/RUNNING row
 * whose leaseExpiresAt has passed is simply eligible for claim again on
 * the next tick, by this worker or any other. If the process dies
 * mid-job, the lease alone is what brings it back — there is no
 * "batch status row that forgets individual jobs" failure mode here.
 */

export type JobHandler = (payload: Prisma.JsonValue) => Promise<Prisma.InputJsonValue>;

export interface JobHandlerEntry {
  run: JobHandler;
  /** Called exactly once, only when a job has exhausted maxAttempts and is
   * being marked DEAD_LETTER — never on an attempt that will still be
   * retried. This is the one place a handler should make any
   * caller-visible side effect (e.g. marking a document FAILED) based on
   * failure, so that side effect never races against an in-flight retry. */
  onFinalFailure?: (payload: Prisma.JsonValue, lastError: string) => Promise<void>;
  /** Per-job-type overrides of the runner-wide timeout/lease (options.
   * timeoutMs/leaseMs below) — classification finishes in well under a
   * second, but an extraction job running OCR + an AI interpretation call
   * (and possibly a vision fallback) genuinely needs minutes, not the
   * runner-wide default. Falls back to the runner's own option, then the
   * env default, when unset — existing single-timeout job types need no
   * change. */
  timeoutMs?: number;
  leaseMs?: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Enqueues a job, or returns the existing one unchanged if the same
 * idempotencyKey was already enqueued — this is the whole mechanism
 * behind "prevention of duplicate extraction", not a convention callers
 * have to remember to uphold themselves. */
export async function enqueueJob(
  // A transaction client is accepted so a caller can make "this work must
  // happen" durable in the SAME commit as the state change requiring it
  // (M6 final remediation — the variation-authorising transaction enqueues
  // document generation atomically with the PENDING document row).
  prisma: PrismaClient | Prisma.TransactionClient,
  input: {
    organisationId: string;
    jobType: ProcessingJobType;
    idempotencyKey: string;
    payload: Prisma.InputJsonValue;
    maxAttempts?: number;
  },
) {
  return prisma.processingJob.upsert({
    where: { idempotencyKey: input.idempotencyKey },
    update: {},
    create: {
      organisationId: input.organisationId,
      jobType: input.jobType,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      status: 'PENDING',
      ...(input.maxAttempts ? { maxAttempts: input.maxAttempts } : {}),
    },
  });
}

export class ProcessingJobRunner {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly workerId = randomUUID();
  private ticking = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly handlers: Partial<Record<ProcessingJobType, JobHandlerEntry>>,
    private readonly options: {
      pollIntervalMs?: number;
      leaseMs?: number;
      maxConcurrent?: number;
      timeoutMs?: number;
    } = {},
  ) {}

  start(): void {
    if (this.timer) return;
    const intervalMs = this.options.pollIntervalMs ?? env.ONBOARDING_JOB_POLL_INTERVAL_MS;
    this.timer = setInterval(() => {
      this.tick().catch((err) => logger.error({ err }, 'Processing job tick failed'));
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Exposed for tests — runs exactly one poll/claim/execute cycle
   * synchronously instead of waiting for the interval. */
  async runOnce(): Promise<void> {
    await this.tick();
  }

  private async tick(): Promise<void> {
    // Never let two overlapping ticks on this same instance both try to
    // claim at once (the interval is short enough that a slow previous
    // tick could still be running).
    if (this.ticking) return;
    this.ticking = true;
    try {
      const maxConcurrent = this.options.maxConcurrent ?? env.ONBOARDING_JOB_MAX_CONCURRENT;
      const leaseMs = this.options.leaseMs ?? env.ONBOARDING_JOB_LEASE_MS;
      const now = new Date();

      const candidates = await this.prisma.processingJob.findMany({
        where: {
          jobType: { in: Object.keys(this.handlers) as ProcessingJobType[] },
          OR: [
            { status: 'PENDING' },
            { status: { in: ['CLAIMED', 'RUNNING'] }, leaseExpiresAt: { lt: now } },
          ],
        },
        orderBy: { createdAt: 'asc' },
        take: maxConcurrent,
        select: { id: true, jobType: true },
      });
      if (candidates.length === 0) return;

      for (const { id, jobType } of candidates) {
        const jobLeaseMs = this.handlers[jobType]?.leaseMs ?? leaseMs;
        const leaseExpiresAt = new Date(now.getTime() + jobLeaseMs);
        // Re-checks eligibility in the WHERE itself, so a job another
        // worker claimed between the findMany above and this update
        // simply doesn't match and is skipped — no lost-update risk.
        const claimed = await this.prisma.processingJob.updateMany({
          where: {
            id,
            OR: [
              { status: 'PENDING' },
              { status: { in: ['CLAIMED', 'RUNNING'] }, leaseExpiresAt: { lt: new Date() } },
            ],
          },
          data: {
            status: 'CLAIMED',
            claimedByWorkerId: this.workerId,
            claimedAt: now,
            leaseExpiresAt,
          },
        });
        if (claimed.count === 1) {
          await this.runJob(id);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async runJob(jobId: string): Promise<void> {
    const job = await this.prisma.processingJob.findUnique({ where: { id: jobId } });
    if (!job) return;
    const handler = this.handlers[job.jobType];
    if (!handler) return;

    await this.prisma.processingJob.update({
      where: { id: jobId },
      data: { status: 'RUNNING', startedAt: new Date() },
    });

    const timeoutMs = handler.timeoutMs ?? this.options.timeoutMs ?? env.ONBOARDING_JOB_TIMEOUT_MS;
    try {
      const result = await withTimeout(handler.run(job.payload), timeoutMs, `${job.jobType} job`);
      await this.prisma.processingJob.update({
        where: { id: jobId },
        data: { status: 'SUCCEEDED', resultJson: result, completedAt: new Date() },
      });
    } catch (err) {
      const attempts = job.attempts + 1;
      const lastError = err instanceof Error ? err.message : String(err);
      const failedFinally = attempts >= job.maxAttempts;
      await this.prisma.processingJob.update({
        where: { id: jobId },
        data: {
          attempts,
          lastError,
          status: failedFinally ? 'DEAD_LETTER' : 'PENDING',
          // Freed immediately for retry on the next tick — no artificial
          // backoff delay in Phase 1; add one here if retries turn out to
          // need spacing once this runs against real traffic.
          leaseExpiresAt: null,
          completedAt: failedFinally ? new Date() : null,
        },
      });
      logger.warn({ jobId, jobType: job.jobType, attempts, lastError }, 'Processing job failed');
      if (failedFinally && handler.onFinalFailure) {
        await handler.onFinalFailure(job.payload, lastError);
      }
    }
  }
}
