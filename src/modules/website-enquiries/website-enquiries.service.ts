import { createHash, createHmac } from 'node:crypto';
import {
  Prisma,
  type DemoEnquiry,
  type DemoEnquiryNotificationStatus,
  type PrismaClient,
} from '@prisma/client';
import { env } from '../../config/env.js';
import { ConflictError, GovernanceErrorCode } from '../../errors/AppError.js';
import { emailService, isEmailSendSuppressed } from '../../lib/email.js';
import { logger } from '../../lib/logger.js';
import { buildPublicReference } from '../../lib/public-reference.js';
import { renderDemoEnquiryNotification } from './website-enquiries.email.js';
import type { DemoEnquiryBody, DemoEnquiryResponse } from './website-enquiries.schemas.js';

/**
 * Public website "Book a demo" enquiries (docs/architecture/website-demo-enquiries.md).
 *
 * - Spam: a filled honeypot or a form submitted < 3 s after it rendered is a
 *   silent drop — a 202 with a plausible (never stored) reference.
 * - Idempotency-Key: same key + same normalised body → 200 duplicate with the
 *   original reference; same key + different body → 409 IDEMPOTENCY_KEY_REUSED.
 * - 24 h dedupe: the same normalised email + company + portfolio size within
 *   24 h → 200 duplicate with the existing reference, no new row. Serialised
 *   per dedupe key with a transaction-scoped advisory lock so two concurrent
 *   submissions cannot both create a row.
 * - Notification: only the configured DEMO_ENQUIRY_NOTIFY_TO mailbox, never
 *   the enquirer; recorded truthfully (SENT / SUPPRESSED / NOT_CONFIGURED /
 *   FAILED) and never able to fail the request — the enquiry is already stored.
 * - Logs carry the reference and outcome only — never name, email, company,
 *   requirements or IP.
 */

export const DEMO_ENQUIRY_REFERENCE_PREFIX = 'ENQ';
export const DEMO_ENQUIRY_MIN_FILL_MS = 3_000;
export const DEMO_ENQUIRY_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const USER_AGENT_MAX_LENGTH = 256;
const NOTIFICATION_ERROR_MAX_LENGTH = 500;
const MAX_REFERENCE_ATTEMPTS = 3;

export interface DemoEnquiryRequestMeta {
  idempotencyKey: string;
  ip: string | undefined;
  userAgent: string | undefined;
}

export interface DemoEnquiryResult {
  httpStatus: 200 | 202;
  body: DemoEnquiryResponse;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normaliseText(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** sha256 of the canonical, normalised enquiry content — formStartedAt and the
 * honeypot are request metadata, not content, so they are excluded. */
export function demoEnquiryRequestHash(input: DemoEnquiryBody): string {
  return sha256(
    JSON.stringify([
      input.fullName,
      input.workEmail,
      input.companyName,
      input.country,
      input.portfolioSize,
      input.requirements ?? null,
      input.privacyAcknowledged,
    ]),
  );
}

export function demoEnquiryDedupeKey(
  input: Pick<DemoEnquiryBody, 'workEmail' | 'companyName' | 'portfolioSize'>,
): string {
  return sha256(
    JSON.stringify([
      normaliseText(input.workEmail),
      normaliseText(input.companyName),
      input.portfolioSize,
    ]),
  );
}

/** Keyed hash of the client IP: a plain sha256 of an IPv4 address is
 * trivially reversible (2^32 candidates), so it is an HMAC under a key derived
 * from a server secret, with domain separation. Rotating that secret only
 * breaks correlation with older rows, which is acceptable. */
export function hashSourceIp(ip: string | undefined): string | null {
  if (!ip) return null;
  const key = createHmac('sha256', env.JWT_ACCESS_SECRET)
    .update('wasl:demo-enquiry:source-ip:v1')
    .digest();
  return createHmac('sha256', key).update(ip).digest('hex');
}

function isUniqueViolationOn(error: unknown, field: string): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002' &&
    String((error.meta as { target?: unknown } | undefined)?.target ?? '').includes(field)
  );
}

function idempotencyConflict(): ConflictError {
  return new ConflictError(
    'This Idempotency-Key was already used for a different enquiry — use a new key for a new enquiry.',
    undefined,
    GovernanceErrorCode.IDEMPOTENCY_KEY_REUSED,
  );
}

type Persisted =
  { kind: 'duplicate'; reference: string } | { kind: 'created'; enquiry: DemoEnquiry };

export class WebsiteEnquiriesService {
  constructor(private readonly prisma: PrismaClient) {}

  async submit(
    input: DemoEnquiryBody,
    meta: DemoEnquiryRequestMeta,
    now = new Date(),
  ): Promise<DemoEnquiryResult> {
    const dropReason = this.spamReason(input, now);
    if (dropReason) {
      logger.info({ reason: dropReason }, 'Demo enquiry silently dropped by spam heuristics');
      return {
        httpStatus: 202,
        body: {
          reference: buildPublicReference(DEMO_ENQUIRY_REFERENCE_PREFIX),
          status: 'RECEIVED',
        },
      };
    }

    const requestHash = demoEnquiryRequestHash(input);
    const dedupeKey = demoEnquiryDedupeKey(input);
    const persisted = await this.persist(input, meta, requestHash, dedupeKey, now);

    if (persisted.kind === 'duplicate') {
      logger.info(
        { reference: persisted.reference },
        'Demo enquiry duplicate — existing reference returned',
      );
      return {
        httpStatus: 200,
        body: { reference: persisted.reference, status: 'RECEIVED', duplicate: true },
      };
    }

    const notificationStatus = await this.notify(persisted.enquiry);
    logger.info(
      { reference: persisted.enquiry.reference, notificationStatus },
      'Demo enquiry received',
    );
    return {
      httpStatus: 202,
      body: { reference: persisted.enquiry.reference, status: 'RECEIVED' },
    };
  }

  private spamReason(input: DemoEnquiryBody, now: Date): 'HONEYPOT' | 'TOO_FAST' | null {
    if (input.website && input.website.trim() !== '') return 'HONEYPOT';
    const elapsed = now.getTime() - input.formStartedAt;
    // A negative elapsed time means the browser clock is ahead of ours: it
    // cannot be judged either way, so it is not treated as spam (dropping a
    // real prospect silently is worse than letting a crafted bot through —
    // the honeypot and rate limits still apply).
    if (elapsed >= 0 && elapsed < DEMO_ENQUIRY_MIN_FILL_MS) return 'TOO_FAST';
    return null;
  }

  private async persist(
    input: DemoEnquiryBody,
    meta: DemoEnquiryRequestMeta,
    requestHash: string,
    dedupeKey: string,
    now: Date,
  ): Promise<Persisted> {
    const { idempotencyKey } = meta;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx): Promise<Persisted> => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`demo-enquiry:${dedupeKey}`}::text, 0))`;

          const byKey = await tx.demoEnquiry.findUnique({
            where: { idempotencyKey },
            select: { reference: true, requestHash: true },
          });
          if (byKey) {
            if (byKey.requestHash !== requestHash) throw idempotencyConflict();
            return { kind: 'duplicate', reference: byKey.reference };
          }

          const recent = await tx.demoEnquiry.findFirst({
            where: {
              dedupeKey,
              createdAt: { gte: new Date(now.getTime() - DEMO_ENQUIRY_DEDUPE_WINDOW_MS) },
            },
            orderBy: { createdAt: 'asc' },
            select: { reference: true },
          });
          if (recent) return { kind: 'duplicate', reference: recent.reference };

          const enquiry = await tx.demoEnquiry.create({
            data: {
              reference: buildPublicReference(DEMO_ENQUIRY_REFERENCE_PREFIX),
              fullName: input.fullName,
              workEmail: input.workEmail,
              companyName: input.companyName,
              country: input.country,
              portfolioSize: input.portfolioSize,
              requirements: input.requirements ?? null,
              privacyAcknowledgedAt: now,
              idempotencyKey,
              requestHash,
              dedupeKey,
              notificationStatus: env.DEMO_ENQUIRY_NOTIFY_TO ? 'PENDING' : 'NOT_CONFIGURED',
              sourceIpHash: hashSourceIp(meta.ip),
              userAgent: meta.userAgent ? meta.userAgent.slice(0, USER_AGENT_MAX_LENGTH) : null,
            },
          });
          return { kind: 'created', enquiry };
        });
      } catch (error) {
        // The same key used concurrently with a different body (a different
        // dedupe key, so not serialised by the advisory lock above).
        if (isUniqueViolationOn(error, 'idempotencyKey')) {
          const existing = await this.prisma.demoEnquiry.findUnique({
            where: { idempotencyKey },
            select: { reference: true, requestHash: true },
          });
          if (existing && existing.requestHash === requestHash)
            return { kind: 'duplicate', reference: existing.reference };
          throw idempotencyConflict();
        }
        // A reference collision (~1 in 10^9): retry the whole transaction with a fresh one.
        if (isUniqueViolationOn(error, 'reference') && attempt < MAX_REFERENCE_ATTEMPTS) continue;
        throw error;
      }
    }
  }

  /** Never throws: the enquiry is already stored, so a notification problem
   * is recorded on the row, not surfaced to the enquirer. */
  private async notify(enquiry: DemoEnquiry): Promise<DemoEnquiryNotificationStatus> {
    const to = env.DEMO_ENQUIRY_NOTIFY_TO;
    if (!to) return enquiry.notificationStatus; // NOT_CONFIGURED, set at insert

    let status: DemoEnquiryNotificationStatus;
    let notificationError: string | null = null;
    let notifiedAt: Date | null = null;
    if (isEmailSendSuppressed()) {
      // EMAIL_SEND_DISABLED / NODE_ENV=test: nothing leaves the process, so
      // the outcome is SUPPRESSED, never SENT.
      status = 'SUPPRESSED';
    } else {
      try {
        await emailService.send(renderDemoEnquiryNotification(enquiry, to));
        status = 'SENT';
        notifiedAt = new Date();
      } catch (error) {
        status = 'FAILED';
        const name = error instanceof Error ? error.name : 'Error';
        const message = error instanceof Error ? error.message : 'Unknown error';
        notificationError = `${name}: ${message}`.slice(0, NOTIFICATION_ERROR_MAX_LENGTH);
        logger.warn(
          { reference: enquiry.reference, errorName: name },
          'Demo enquiry notification failed',
        );
      }
    }

    try {
      await this.prisma.demoEnquiry.update({
        where: { id: enquiry.id },
        data: { notificationStatus: status, notificationError, notifiedAt },
      });
    } catch {
      // Leaves the row at PENDING, which is truthful ("outcome not recorded").
      logger.error(
        { reference: enquiry.reference, notificationStatus: status },
        'Failed to record demo enquiry notification outcome',
      );
    }
    return status;
  }
}
