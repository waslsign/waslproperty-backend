import { createHash, randomBytes, randomInt } from 'node:crypto';
import {
  Prisma,
  type PrismaClient,
  type WorkOrderAttachmentKind,
  type WorkOrderInvoiceKind,
  type WorkOrderSubmissionPurpose,
} from '@prisma/client';
import { ConflictError, ForbiddenError, GovernanceErrorCode, NotFoundError, UnauthorizedError, ValidationError } from '../../errors/AppError.js';
import { isDevLinkCaptureEnabled } from '../../lib/devSafety.js';
import { emailService, isEmailSendSuppressed } from '../../lib/email.js';
import { logger } from '../../lib/logger.js';
import { presignPut } from '../../lib/s3.js';
import { recordActivity } from '../activity/activity.js';
import { notifyOrgStaff } from '../notifications/notifications.js';
import { ATTACHMENT_KIND_LABEL, EVIDENCE_KINDS, evaluateCompletionRequirements } from './completion-requirements.js';
import {
  ATTACHMENT_UPLOAD_URL_TTL_SECONDS,
  assertUploadRequest,
  lockWorkOrder,
  maxAttachmentBytes,
  newAttachmentStorageKey,
  verifyUploadedObject,
} from './work-order-attachments.service.js';
import {
  claimAttachments,
  dateOnly,
  missingSummary,
  notifyWorkOrderStaff,
  supersedeOpenCompletionReports,
} from './work-order-completion.service.js';
import { renderSubmissionOtpEmail } from './work-order-submission.email.js';
import {
  cancelledWithRetainedOutstanding,
  hashSubmissionSecret,
  purposeAllowed,
  SUBMISSION_LINK_MAX_SUBMISSIONS,
  SUBMISSION_LINK_MAX_UPLOADS,
} from './work-order-submission-links.service.js';
import { WorkOrderVariationsService } from './work-order-variations.service.js';

/**
 * M7 (maintenance-m7-architecture-design.md §8.2) — the public, unauthenticated
 * contractor submission API behind `/api/v1/work-order-submissions/:token`.
 *
 * - Every call runs the liveness check (token not revoked/expired, work order
 *   in the token's organisation, still assigned to the token's contractor,
 *   contractor ACTIVE, not financially closed, at least one granted purpose
 *   usable in the current status). Any failure is the same 404.
 * - Everything beyond the non-confidential envelope needs an OTP sent to the
 *   contractor's email and the per-browser verification session it mints
 *   (X-Submission-Session header; committee pattern).
 * - Every write needs an Idempotency-Key: same key + same body replays the
 *   original submission (200); same key + different body is 409
 *   IDEMPOTENCY_KEY_REUSED. Writes lock work order → token (canonical order).
 * - A submission is never acceptance, an invoice, approval, payment or
 *   closeout: it creates a WorkOrderSubmission (plus claimed attachments),
 *   records activity and notifies staff.
 */

const OTP_EXPIRY_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const VERIFICATION_SESSION_EXPIRY_MS = 30 * 60 * 1000;

const NON_INVOICE_KINDS: readonly WorkOrderAttachmentKind[] = EVIDENCE_KINDS;

function linkNotFound(): NotFoundError {
  return new NotFoundError('This link is invalid or has expired');
}

function verificationRequired(message: string): UnauthorizedError {
  return new UnauthorizedError(message, undefined, GovernanceErrorCode.SUBMISSION_VERIFICATION_REQUIRED);
}

/** Deterministic JSON (sorted keys, sorted id arrays) — the replay fingerprint. */
function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const mapped = value.map(canonical);
    return mapped.every((v) => typeof v === 'string') ? [...(mapped as string[])].sort() : mapped;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export function requestFingerprint(operation: string, body: unknown): string {
  return createHash('sha256').update(JSON.stringify({ operation, body: canonical(body) })).digest('hex');
}

const tokenInclude = {
  contractor: true,
  workOrder: {
    include: {
      property: { select: { name: true } },
      organisation: { select: { name: true } },
    },
  },
} satisfies Prisma.WorkOrderSubmissionTokenInclude;

type ResolvedToken = Prisma.WorkOrderSubmissionTokenGetPayload<{ include: typeof tokenInclude }>;

const publicSubmissionInclude = {
  attachments: { select: { id: true, kind: true, fileName: true, contentType: true, fileSize: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
} satisfies Prisma.WorkOrderSubmissionInclude;

type PublicSubmissionRow = Prisma.WorkOrderSubmissionGetPayload<{ include: typeof publicSubmissionInclude }>;

/** The contractor's own view of one of their submissions. reviewNotes is
 * the reason staff gave the contractor (changes requested / rejected). */
function publicSubmissionView(s: PublicSubmissionRow) {
  return {
    id: s.id,
    kind: s.kind,
    status: s.status,
    notes: s.notes,
    reportedCompletedOn: dateOnly(s.reportedCompletedOn),
    declaredInvoice:
      s.kind === 'INVOICE'
        ? {
            invoiceNumber: s.declaredInvoiceNumber,
            invoiceDate: dateOnly(s.declaredInvoiceDate),
            totalAmount: s.declaredTotalAmount?.toFixed(2) ?? null,
            gstAmount: s.declaredGstAmount?.toFixed(2) ?? null,
            currencyCode: s.declaredCurrencyCode,
            invoiceKind: s.declaredInvoiceKind,
          }
        : null,
    reviewNotes: s.status === 'CHANGES_REQUESTED' || s.status === 'REJECTED' ? s.reviewNotes : null,
    attachments: s.attachments.map((a) => ({ ...a, kindLabel: ATTACHMENT_KIND_LABEL[a.kind] })),
    createdAt: s.createdAt,
  };
}

export type PublicSubmissionResult = ReturnType<typeof publicSubmissionView> & { replayed: boolean };

export class WorkOrderSubmissionAccessService {
  private readonly variations: WorkOrderVariationsService;

  constructor(private readonly prisma: PrismaClient) {
    this.variations = new WorkOrderVariationsService(prisma);
  }

  /** The liveness check (§8.2) against already-loaded rows; returns the
   * purposes usable right now. */
  private async livePurposes(
    client: PrismaClient | Prisma.TransactionClient,
    token: {
      revokedAt: Date | null;
      expiresAt: Date;
      organisationId: string;
      contractorId: string;
      purposes: WorkOrderSubmissionPurpose[];
      workOrderId: string;
    },
    workOrder: { organisationId: string; contractorId: string | null; status: string },
    contractorStatus: string | null,
  ): Promise<WorkOrderSubmissionPurpose[]> {
    if (token.revokedAt || token.expiresAt.getTime() <= Date.now()) throw linkNotFound();
    if (workOrder.organisationId !== token.organisationId) throw linkNotFound();
    if (workOrder.contractorId !== token.contractorId) throw linkNotFound();
    if (contractorStatus !== 'ACTIVE') throw linkNotFound();
    if ((await client.workOrderFinancialCloseout.count({ where: { workOrderId: token.workOrderId } })) > 0) throw linkNotFound();
    const status = workOrder.status as Parameters<typeof purposeAllowed>[1];
    const retained = status === 'CANCELLED' ? await cancelledWithRetainedOutstanding(client, token.workOrderId) : false;
    const active = token.purposes.filter((p) => purposeAllowed(p, status, retained));
    if (active.length === 0) throw linkNotFound();
    return active;
  }

  private async resolve(rawToken: string): Promise<{ token: ResolvedToken; active: WorkOrderSubmissionPurpose[] }> {
    if (!/^[0-9a-f]{64}$/.test(rawToken)) throw linkNotFound();
    const token = await this.prisma.workOrderSubmissionToken.findUnique({
      where: { tokenHash: hashSubmissionSecret(rawToken) },
      include: tokenInclude,
    });
    if (!token) throw linkNotFound();
    const active = await this.livePurposes(this.prisma, token, token.workOrder, token.contractor.status);
    return { token, active };
  }

  private sessionValid(
    token: { otpVerifiedAt: Date | null; verifiedSessionHash: string | null; verifiedSessionExpiresAt: Date | null },
    sessionToken: string | undefined,
  ): boolean {
    return Boolean(
      token.otpVerifiedAt &&
        sessionToken &&
        token.verifiedSessionHash &&
        token.verifiedSessionExpiresAt &&
        token.verifiedSessionExpiresAt.getTime() > Date.now() &&
        token.verifiedSessionHash === hashSubmissionSecret(sessionToken),
    );
  }

  private assertSession(
    token: { otpVerifiedAt: Date | null; verifiedSessionHash: string | null; verifiedSessionExpiresAt: Date | null },
    sessionToken: string | undefined,
  ) {
    if (!token.otpVerifiedAt) throw verificationRequired('Verify the one-time code sent to your email first.');
    if (!this.sessionValid(token, sessionToken)) {
      throw verificationRequired('Your verification session has expired or belongs to a different browser — request and verify a new code.');
    }
  }

  /** 403 when the link never granted the purpose; 404 when it did but the
   * purpose is no longer usable (e.g. completion feedback after acceptance). */
  private assertPurpose(token: { purposes: WorkOrderSubmissionPurpose[] }, active: WorkOrderSubmissionPurpose[], purpose: WorkOrderSubmissionPurpose) {
    if (!token.purposes.includes(purpose)) {
      throw new ForbiddenError(
        purpose === 'INVOICE' ? 'This link does not allow invoice submission.' : 'This link does not allow progress or completion submission.',
        undefined,
        GovernanceErrorCode.SUBMISSION_PURPOSE_NOT_GRANTED,
      );
    }
    if (!active.includes(purpose)) throw linkNotFound();
  }

  /** GET / — the non-confidential envelope; no amounts, no site details. */
  async getEnvelope(rawToken: string, sessionToken: string | undefined) {
    const { token, active } = await this.resolve(rawToken);
    return {
      organisationName: token.workOrder.organisation.name,
      propertyName: token.workOrder.property.name,
      workOrderReference: token.workOrder.publicReference,
      workOrderTitle: token.workOrder.title,
      contractorName: token.contractor.name,
      purposes: active,
      message: token.message,
      expiresAt: token.expiresAt,
      verified: token.otpVerifiedAt !== null,
      sessionValid: this.sessionValid(token, sessionToken),
    };
  }

  /** POST /request-otp — a 6-digit code (10 min, 5 attempts, one active
   * code) to the contractor's email. A send failure is a 409 and nothing is
   * persisted (committee pattern); a suppressed send is reported truthfully
   * and, in development with DEV_EXTERNAL_LINK_CAPTURE only, logged. */
  async requestOtp(rawToken: string) {
    const { token } = await this.resolve(rawToken);
    const otp = randomInt(0, 1_000_000).toString().padStart(6, '0');
    let emailStatus: 'SENT' | 'SUPPRESSED' = 'SENT';
    if (isEmailSendSuppressed()) {
      emailStatus = 'SUPPRESSED';
      if (isDevLinkCaptureEnabled()) {
        logger.warn(
          { workOrderId: token.workOrderId, linkId: token.id, devCapturedOtp: otp },
          'Work order submission OTP email suppressed — dev-only capture of the verification code',
        );
      }
    } else {
      const email = renderSubmissionOtpEmail({
        contractorName: token.contractor.name,
        organisationName: token.workOrder.organisation.name,
        otp,
      });
      try {
        await emailService.send({ to: token.contractor.email, ...email });
      } catch (error) {
        logger.error({ err: error }, 'Failed to send work order submission OTP email');
        throw new ConflictError('Could not send the verification code — please try again shortly');
      }
    }
    await this.prisma.workOrderSubmissionToken.update({
      where: { id: token.id },
      data: {
        otpCodeHash: hashSubmissionSecret(otp),
        otpExpiresAt: new Date(Date.now() + OTP_EXPIRY_MS),
        otpAttempts: 0,
        otpRequestedAt: new Date(),
        otpVerifiedAt: null,
        verifiedSessionHash: null,
        verifiedSessionExpiresAt: null,
      },
    });
    return { sent: emailStatus === 'SENT', emailStatus };
  }

  /** POST /verify-otp — single-use: a correct code is consumed and mints a
   * fresh browser-bound session (30 min, hashed at rest), superseding any
   * earlier one. The attempt counter persists even on failure (the
   * transaction always commits; the error is thrown after it). */
  async verifyOtp(rawToken: string, otp: string) {
    const { token } = await this.resolve(rawToken);
    const sessionToken = randomBytes(32).toString('hex');
    const sessionExpiresAt = new Date(Date.now() + VERIFICATION_SESSION_EXPIRY_MS);
    const outcome = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "work_order_submission_tokens" WHERE id = ${token.id} FOR UPDATE`;
      const current = await tx.workOrderSubmissionToken.findUniqueOrThrow({ where: { id: token.id } });
      if (current.revokedAt || current.expiresAt.getTime() <= Date.now()) return 'EXPIRED' as const;
      if (!current.otpCodeHash || !current.otpExpiresAt || current.otpExpiresAt.getTime() < Date.now()) return 'NO_CODE' as const;
      if (current.otpAttempts >= MAX_OTP_ATTEMPTS) return 'TOO_MANY_ATTEMPTS' as const;
      if (current.otpCodeHash !== hashSubmissionSecret(otp)) {
        await tx.workOrderSubmissionToken.update({ where: { id: token.id }, data: { otpAttempts: { increment: 1 } } });
        return 'INCORRECT' as const;
      }
      await tx.workOrderSubmissionToken.update({
        where: { id: token.id },
        data: {
          otpCodeHash: null,
          otpExpiresAt: null,
          otpVerifiedAt: new Date(),
          verifiedSessionHash: hashSubmissionSecret(sessionToken),
          verifiedSessionExpiresAt: sessionExpiresAt,
          lastUsedAt: new Date(),
        },
      });
      return 'OK' as const;
    });
    switch (outcome) {
      case 'OK':
        return { verified: true, sessionToken, sessionExpiresAt };
      case 'EXPIRED':
        throw linkNotFound();
      case 'NO_CODE':
        throw new ConflictError('Request a new verification code');
      case 'TOO_MANY_ATTEMPTS':
        throw new ConflictError('Too many incorrect verification code attempts — request a new code');
      default:
        throw new UnauthorizedError('Incorrect verification code');
    }
  }

  /** GET /details — contractor-facing work order details (session). The
   * commercial summary is the gross figures printed on the issued document;
   * no budget, commitment or internal data. */
  async getDetails(rawToken: string, sessionToken: string | undefined) {
    const { token, active } = await this.resolve(rawToken);
    this.assertSession(token, sessionToken);
    const wo = token.workOrder;

    let commercialSummary: { currencyCode: string; originalQuotation: string; approvedVariations: string; totalAuthorised: string } | null = null;
    if (wo.issuedAt) {
      try {
        const summary = await this.variations.getCommercialSummary(wo.organisationId, wo.id);
        commercialSummary = {
          currencyCode: summary.currencyCode,
          originalQuotation: new Prisma.Decimal(summary.originalAmount).toFixed(2),
          approvedVariations: new Prisma.Decimal(summary.approvedVariationsTotal).toFixed(2),
          totalAuthorised: new Prisma.Decimal(summary.authorisedTotal).toFixed(2),
        };
      } catch {
        commercialSummary = null;
      }
    }
    const [submissions, pending, evaluation] = await Promise.all([
      this.prisma.workOrderSubmission.findMany({
        where: { workOrderId: wo.id, contractorId: token.contractorId, channel: 'CONTRACTOR_LINK' },
        orderBy: { createdAt: 'desc' },
        include: publicSubmissionInclude,
      }),
      this.prisma.workOrderAttachment.findMany({
        where: { uploadedViaTokenId: token.id, submissionId: null, status: 'ACTIVE' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, kind: true, fileName: true, contentType: true, fileSize: true, createdAt: true },
      }),
      active.includes('COMPLETION_FEEDBACK') ? evaluateCompletionRequirements(this.prisma, wo) : Promise.resolve(null),
    ]);
    return {
      organisationName: wo.organisation.name,
      propertyName: wo.property.name,
      contractorName: token.contractor.name,
      workOrder: {
        reference: wo.publicReference,
        title: wo.title,
        description: wo.description,
        status: wo.status,
        scheduledAt: wo.scheduledAt,
        issuedDocumentVersion: wo.issuedDocumentVersion,
      },
      purposes: active,
      message: token.message,
      expiresAt: token.expiresAt,
      sessionExpiresAt: token.verifiedSessionExpiresAt,
      commercialSummary,
      completionRequirements: (evaluation?.items ?? []).map((i) => ({
        kind: i.kind,
        label: i.label,
        minimumCount: i.minimumCount,
        mandatory: i.mandatory,
        description: i.description,
        satisfiedCount: i.satisfiedCount,
      })),
      submissions: submissions.map(publicSubmissionView),
      pendingAttachments: pending.map((a) => ({ ...a, kindLabel: ATTACHMENT_KIND_LABEL[a.kind] })),
      limits: {
        maxFileSize: maxAttachmentBytes(),
        submissionsRemaining: Math.max(0, SUBMISSION_LINK_MAX_SUBMISSIONS - token.submissionCount),
        uploadsRemaining: Math.max(0, SUBMISSION_LINK_MAX_UPLOADS - token.uploadCount),
      },
    };
  }

  private purposeForKind(kind: WorkOrderAttachmentKind): WorkOrderSubmissionPurpose {
    return kind === 'SUPPLIER_INVOICE' ? 'INVOICE' : 'COMPLETION_FEEDBACK';
  }

  async presignAttachment(
    rawToken: string,
    sessionToken: string | undefined,
    input: { kind: WorkOrderAttachmentKind; fileName: string; contentType: string; fileSize: number },
  ) {
    const { token, active } = await this.resolve(rawToken);
    this.assertSession(token, sessionToken);
    this.assertPurpose(token, active, this.purposeForKind(input.kind));
    if (token.uploadCount >= SUBMISSION_LINK_MAX_UPLOADS) {
      throw new ConflictError('This link has reached its upload limit.', undefined, GovernanceErrorCode.SUBMISSION_LIMIT_REACHED);
    }
    assertUploadRequest(input.kind, input.contentType, input.fileSize);
    const storageKey = newAttachmentStorageKey(token.organisationId, token.workOrderId, input.contentType);
    const uploadUrl = await presignPut(storageKey, input.contentType, ATTACHMENT_UPLOAD_URL_TTL_SECONDS);
    return { storageKey, uploadUrl, expiresInSeconds: ATTACHMENT_UPLOAD_URL_TTL_SECONDS, maxFileSize: maxAttachmentBytes() };
  }

  /** Locks work order → token (canonical order) and re-runs the liveness
   * check on the locked rows. */
  private async lockLive(tx: Prisma.TransactionClient, tokenId: string, workOrderId: string) {
    const workOrder = await lockWorkOrder(tx, workOrderId);
    await tx.$queryRaw`SELECT id FROM "work_order_submission_tokens" WHERE id = ${tokenId} FOR UPDATE`;
    const token = await tx.workOrderSubmissionToken.findUniqueOrThrow({ where: { id: tokenId } });
    const contractor = await tx.contractor.findUnique({ where: { id: token.contractorId }, select: { status: true } });
    const active = await this.livePurposes(tx, token, workOrder, contractor?.status ?? null);
    return { workOrder, token, active };
  }

  async registerAttachment(
    rawToken: string,
    sessionToken: string | undefined,
    input: { kind: WorkOrderAttachmentKind; storageKey: string; fileName: string; contentType: string; fileSize: number; description?: string },
  ) {
    const { token, active } = await this.resolve(rawToken);
    this.assertSession(token, sessionToken);
    this.assertPurpose(token, active, this.purposeForKind(input.kind));
    if (await this.prisma.workOrderAttachment.findUnique({ where: { storageKey: input.storageKey }, select: { id: true } })) {
      throw new ConflictError('This upload has already been registered.');
    }
    const verified = await verifyUploadedObject({ organisationId: token.organisationId, workOrderId: token.workOrderId, ...input });
    try {
      return await this.prisma.$transaction(async (tx) => {
        const locked = await this.lockLive(tx, token.id, token.workOrderId);
        this.assertPurpose(locked.token, locked.active, this.purposeForKind(input.kind));
        if (locked.token.uploadCount >= SUBMISSION_LINK_MAX_UPLOADS) {
          throw new ConflictError('This link has reached its upload limit.', undefined, GovernanceErrorCode.SUBMISSION_LIMIT_REACHED);
        }
        const attachment = await tx.workOrderAttachment.create({
          data: {
            organisationId: token.organisationId,
            propertyId: locked.workOrder.propertyId,
            workOrderId: token.workOrderId,
            kind: input.kind,
            storageKey: input.storageKey,
            fileName: input.fileName,
            contentType: input.contentType,
            fileSize: verified.fileSize,
            sha256: verified.sha256,
            description: input.description ?? null,
            uploadedViaTokenId: token.id,
          },
        });
        await tx.workOrderSubmissionToken.update({
          where: { id: token.id },
          data: { uploadCount: { increment: 1 }, lastUsedAt: new Date() },
        });
        return {
          attachmentId: attachment.id,
          id: attachment.id,
          kind: attachment.kind,
          kindLabel: ATTACHMENT_KIND_LABEL[attachment.kind],
          fileName: attachment.fileName,
          contentType: attachment.contentType,
          fileSize: attachment.fileSize,
          createdAt: attachment.createdAt,
        };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError('This upload has already been registered.');
      }
      throw error;
    }
  }

  /**
   * The shared write path: session → purpose → (tx) lock WO → token →
   * liveness re-check → idempotency replay / reuse check → cap → create.
   */
  private async submit(
    rawToken: string,
    sessionToken: string | undefined,
    idempotencyKey: string | undefined,
    purpose: WorkOrderSubmissionPurpose,
    operation: 'PROGRESS' | 'COMPLETION' | 'INVOICE',
    body: unknown,
    create: (
      tx: Prisma.TransactionClient,
      ctx: { token: { id: string; contractorId: string; organisationId: string }; workOrder: Awaited<ReturnType<typeof lockWorkOrder>>; contractorName: string },
    ) => Promise<string>,
  ): Promise<PublicSubmissionResult> {
    const { token, active } = await this.resolve(rawToken);
    this.assertSession(token, sessionToken);
    this.assertPurpose(token, active, purpose);
    if (!idempotencyKey || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
      throw new ValidationError(
        'An Idempotency-Key header (a UUID, reused when retrying the same submission) is required.',
        undefined,
        GovernanceErrorCode.SUBMISSION_IDEMPOTENCY_KEY_REQUIRED,
      );
    }
    const fingerprint = requestFingerprint(operation, body);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const locked = await this.lockLive(tx, token.id, token.workOrderId);
        const existing = await tx.workOrderSubmission.findUnique({
          where: { submittedViaTokenId_idempotencyKey: { submittedViaTokenId: token.id, idempotencyKey } },
          include: publicSubmissionInclude,
        });
        if (existing) {
          if (existing.requestFingerprint !== fingerprint) {
            throw new ConflictError(
              'This Idempotency-Key was already used for a different submission — use a new key for a new submission.',
              undefined,
              GovernanceErrorCode.IDEMPOTENCY_KEY_REUSED,
            );
          }
          return { ...publicSubmissionView(existing), replayed: true };
        }
        this.assertPurpose(locked.token, locked.active, purpose);
        if (locked.token.submissionCount >= SUBMISSION_LINK_MAX_SUBMISSIONS) {
          throw new ConflictError('This link has reached its submission limit.', undefined, GovernanceErrorCode.SUBMISSION_LIMIT_REACHED);
        }
        const submissionId = await create(tx, { token: locked.token, workOrder: locked.workOrder, contractorName: token.contractor.name });
        await tx.workOrderSubmission.update({ where: { id: submissionId }, data: { idempotencyKey, requestFingerprint: fingerprint } });
        await tx.workOrderSubmissionToken.update({
          where: { id: token.id },
          data: { submissionCount: { increment: 1 }, lastUsedAt: new Date() },
        });
        const created = await tx.workOrderSubmission.findUniqueOrThrow({ where: { id: submissionId }, include: publicSubmissionInclude });
        return { ...publicSubmissionView(created), replayed: false };
      });
    } catch (error) {
      // A concurrent duplicate that slipped past the lock (should not happen:
      // both take the WO lock) — resolve it as a replay check.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.prisma.workOrderSubmission.findUnique({
          where: { submittedViaTokenId_idempotencyKey: { submittedViaTokenId: token.id, idempotencyKey } },
          include: publicSubmissionInclude,
        });
        if (existing && existing.requestFingerprint === fingerprint) return { ...publicSubmissionView(existing), replayed: true };
        throw new ConflictError('This Idempotency-Key was already used.', undefined, GovernanceErrorCode.IDEMPOTENCY_KEY_REUSED);
      }
      throw error;
    }
  }

  async submitProgress(
    rawToken: string,
    sessionToken: string | undefined,
    idempotencyKey: string | undefined,
    input: { notes: string; attachmentIds: string[] },
  ) {
    return this.submit(rawToken, sessionToken, idempotencyKey, 'COMPLETION_FEEDBACK', 'PROGRESS', input, async (tx, ctx) => {
      const submission = await tx.workOrderSubmission.create({
        data: {
          organisationId: ctx.token.organisationId,
          propertyId: ctx.workOrder.propertyId,
          workOrderId: ctx.workOrder.id,
          contractorId: ctx.token.contractorId,
          kind: 'PROGRESS_UPDATE',
          channel: 'CONTRACTOR_LINK',
          notes: input.notes,
          submittedViaTokenId: ctx.token.id,
        },
      });
      await claimAttachments(tx, {
        workOrderId: ctx.workOrder.id,
        submissionId: submission.id,
        attachmentIds: input.attachmentIds,
        allowedKinds: NON_INVOICE_KINDS,
        tokenId: ctx.token.id,
      });
      await recordActivity(tx, {
        organisationId: ctx.token.organisationId,
        propertyId: ctx.workOrder.propertyId,
        spaceId: ctx.workOrder.spaceId,
        actorUserId: null,
        eventType: 'WORK_ORDER_PROGRESS_RECORDED',
        entityType: 'WorkOrder',
        entityId: ctx.workOrder.id,
        title: `Progress update from ${ctx.contractorName}: ${ctx.workOrder.title}`,
        description: input.notes,
        metadata: { submissionId: submission.id, channel: 'CONTRACTOR_LINK', linkId: ctx.token.id, attachmentCount: input.attachmentIds.length },
      });
      await notifyWorkOrderStaff(tx, ctx.workOrder, { title: `Progress update from ${ctx.contractorName}: ${ctx.workOrder.title}` }, null);
      return submission.id;
    });
  }

  async submitCompletion(
    rawToken: string,
    sessionToken: string | undefined,
    idempotencyKey: string | undefined,
    input: { notes: string; completedOn: Date; attachmentIds: string[] },
  ) {
    return this.submit(rawToken, sessionToken, idempotencyKey, 'COMPLETION_FEEDBACK', 'COMPLETION', input, async (tx, ctx) => {
      const submission = await tx.workOrderSubmission.create({
        data: {
          organisationId: ctx.token.organisationId,
          propertyId: ctx.workOrder.propertyId,
          workOrderId: ctx.workOrder.id,
          contractorId: ctx.token.contractorId,
          kind: 'COMPLETION_REPORT',
          channel: 'CONTRACTOR_LINK',
          notes: input.notes,
          reportedCompletedOn: input.completedOn,
          submittedViaTokenId: ctx.token.id,
        },
      });
      await claimAttachments(tx, {
        workOrderId: ctx.workOrder.id,
        submissionId: submission.id,
        attachmentIds: input.attachmentIds,
        allowedKinds: NON_INVOICE_KINDS,
        tokenId: ctx.token.id,
      });
      await supersedeOpenCompletionReports(tx, ctx.workOrder.id, submission.id);
      const evaluation = await evaluateCompletionRequirements(tx, ctx.workOrder);
      await recordActivity(tx, {
        organisationId: ctx.token.organisationId,
        propertyId: ctx.workOrder.propertyId,
        spaceId: ctx.workOrder.spaceId,
        actorUserId: null,
        eventType: 'WORK_ORDER_COMPLETION_SUBMITTED',
        entityType: 'WorkOrder',
        entityId: ctx.workOrder.id,
        title: `Completion reported by ${ctx.contractorName}: ${ctx.workOrder.title}`,
        description: input.notes,
        metadata: {
          submissionId: submission.id,
          channel: 'CONTRACTOR_LINK',
          linkId: ctx.token.id,
          missingMandatory: evaluation.missing.length,
        },
      });
      await notifyWorkOrderStaff(
        tx,
        ctx.workOrder,
        {
          title: `Contractor completion submitted: ${ctx.workOrder.title}`,
          body: missingSummary(evaluation) ?? 'All mandatory evidence is present — ready for review and acceptance.',
        },
        null,
      );
      return submission.id;
    });
  }

  /** POST /invoices — records the contractor's DECLARED, unverified invoice
   * values and document. Never creates a SupplierInvoice or journal; staff
   * convert or reject it (B3). */
  async submitInvoice(
    rawToken: string,
    sessionToken: string | undefined,
    idempotencyKey: string | undefined,
    input: {
      invoiceNumber: string;
      invoiceDate: Date;
      totalAmount: string;
      gstAmount: string;
      currencyCode: string;
      invoiceKind: WorkOrderInvoiceKind;
      notes?: string;
      attachmentId: string;
    },
  ) {
    return this.submit(rawToken, sessionToken, idempotencyKey, 'INVOICE', 'INVOICE', input, async (tx, ctx) => {
      const document = await tx.workOrderAttachment.findFirst({ where: { id: input.attachmentId, workOrderId: ctx.workOrder.id } });
      if (!document || document.kind !== 'SUPPLIER_INVOICE') {
        throw new ValidationError('attachmentId must be an invoice document uploaded through this link.', {
          problems: [`${input.attachmentId}: not an invoice document of this work order`],
        });
      }
      const duplicate = await tx.workOrderAttachment.findFirst({
        where: {
          organisationId: ctx.token.organisationId,
          kind: 'SUPPLIER_INVOICE',
          status: 'ACTIVE',
          sha256: document.sha256,
          id: { not: document.id },
          OR: [{ uploadedByUserId: { not: null } }, { submission: { status: { not: 'REJECTED' } } }],
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new ConflictError(
          'This invoice document has already been submitted.',
          undefined,
          GovernanceErrorCode.DUPLICATE_INVOICE_DOCUMENT,
        );
      }
      const submission = await tx.workOrderSubmission.create({
        data: {
          organisationId: ctx.token.organisationId,
          propertyId: ctx.workOrder.propertyId,
          workOrderId: ctx.workOrder.id,
          contractorId: ctx.token.contractorId,
          kind: 'INVOICE',
          channel: 'CONTRACTOR_LINK',
          notes: input.notes ?? null,
          declaredInvoiceNumber: input.invoiceNumber,
          declaredInvoiceDate: input.invoiceDate,
          declaredTotalAmount: new Prisma.Decimal(input.totalAmount),
          declaredGstAmount: new Prisma.Decimal(input.gstAmount),
          declaredCurrencyCode: input.currencyCode,
          declaredInvoiceKind: input.invoiceKind,
          submittedViaTokenId: ctx.token.id,
        },
      });
      await claimAttachments(tx, {
        workOrderId: ctx.workOrder.id,
        submissionId: submission.id,
        attachmentIds: [input.attachmentId],
        allowedKinds: ['SUPPLIER_INVOICE'],
        tokenId: ctx.token.id,
      });
      const total = `${new Prisma.Decimal(input.totalAmount).toFixed(2)} ${input.currencyCode}`;
      await recordActivity(tx, {
        organisationId: ctx.token.organisationId,
        propertyId: ctx.workOrder.propertyId,
        spaceId: ctx.workOrder.spaceId,
        actorUserId: null,
        eventType: 'WORK_ORDER_INVOICE_RECEIVED',
        entityType: 'WorkOrder',
        entityId: ctx.workOrder.id,
        title: `Invoice ${input.invoiceNumber} received from ${ctx.contractorName}`,
        description: `${total} (declared by the contractor; not yet reviewed)`,
        metadata: { submissionId: submission.id, channel: 'CONTRACTOR_LINK', linkId: ctx.token.id, invoiceKind: input.invoiceKind },
      });
      await notifyOrgStaff(tx, ctx.token.organisationId, {
        title: `Invoice received: ${input.invoiceNumber} — ${ctx.workOrder.title}`,
        body: `${total} declared by ${ctx.contractorName}; awaiting review.`,
        entityType: 'WorkOrder',
        entityId: ctx.workOrder.id,
      });
      return submission.id;
    });
  }
}
