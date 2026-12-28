import { createHash, randomBytes } from 'node:crypto';
import { Prisma, type PrismaClient, type WorkOrderStatus, type WorkOrderSubmissionPurpose } from '@prisma/client';
import { env } from '../../config/env.js';
import { ConflictError, ForbiddenError, GovernanceErrorCode, NotFoundError } from '../../errors/AppError.js';
import { isDevLinkCaptureEnabled } from '../../lib/devSafety.js';
import { logger } from '../../lib/logger.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { isFinanciallyClosed, lockWorkOrder } from './work-order-attachments.service.js';
import { renderSubmissionLinkEmail, sendTruthfully } from './work-order-submission.email.js';

/**
 * M7 (design §8.1) — purpose-scoped, expiring, revocable contractor
 * submission links. Entirely separate from the M6 read-only
 * WorkOrderDocumentAccessToken: a document token grants nothing here, and
 * this token grants no document access. Only the sha256 of the raw token is
 * stored; the raw value exists once, in the email (and, in development with
 * DEV_EXTERNAL_LINK_CAPTURE=true only, the dev log).
 */

type Client = PrismaClient | Prisma.TransactionClient;

export const SUBMISSION_LINK_MAX_EXPIRY_DAYS = 30;
/** §8.2 caps per token. */
export const SUBMISSION_LINK_MAX_SUBMISSIONS = 20;
export const SUBMISSION_LINK_MAX_UPLOADS = 50;

export type SubmissionLinkRevocationReason = 'CANCELLED' | 'CONTRACTOR_CHANGED' | 'FINANCIALLY_CLOSED' | 'STAFF_REVOKED';

export function generateSubmissionToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashSubmissionSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function submissionLinkUrl(rawToken: string): string {
  const frontend = env.FRONTEND_URL.split(',')[0]!.trim();
  return `${frontend}/external/work-order-submissions/${rawToken}`;
}

const COMPLETION_PURPOSE_STATUSES = new Set<WorkOrderStatus>(['ISSUED', 'SCHEDULED', 'IN_PROGRESS']);
const INVOICE_PURPOSE_STATUSES = new Set<WorkOrderStatus>(['ISSUED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']);

/** Whether a purpose is usable in the work order's current status (§8.1):
 * completion feedback only on live, not-yet-accepted work; invoices also
 * after acceptance, and on a cancelled work order only while an OPEN
 * commitment still has a retained outstanding amount. */
export function purposeAllowed(
  purpose: WorkOrderSubmissionPurpose,
  status: WorkOrderStatus,
  cancelledWithRetained: boolean,
): boolean {
  if (purpose === 'COMPLETION_FEEDBACK') return COMPLETION_PURPOSE_STATUSES.has(status);
  if (!INVOICE_PURPOSE_STATUSES.has(status)) return false;
  return status !== 'CANCELLED' || cancelledWithRetained;
}

export async function cancelledWithRetainedOutstanding(client: Client, workOrderId: string): Promise<boolean> {
  const commitment = await client.purchaseCommitment.findUnique({ where: { workOrderId } });
  if (!commitment || commitment.status !== 'OPEN') return false;
  return commitment.committedAmount.minus(commitment.consumedAmount).minus(commitment.releasedAmount).greaterThan(0);
}

/** Revokes every still-active submission link of a work order (or one, by
 * id). Runs inside the caller's transaction after its work-order lock
 * (cancelWorkOrder, assignContractor, B3 financial closeout, staff revoke). */
export async function revokeWorkOrderSubmissionTokens(
  tx: Prisma.TransactionClient,
  workOrderId: string,
  reason: SubmissionLinkRevocationReason,
  revokedByUserId: string | null,
  tokenId?: string,
): Promise<number> {
  const result = await tx.workOrderSubmissionToken.updateMany({
    where: { workOrderId, revokedAt: null, ...(tokenId ? { id: tokenId } : {}) },
    data: {
      revokedAt: new Date(),
      revokedReason: reason,
      revokedByUserId,
      verifiedSessionHash: null,
      verifiedSessionExpiresAt: null,
      otpCodeHash: null,
      otpExpiresAt: null,
    },
  });
  return result.count;
}

const linkInclude = {
  contractor: { select: { id: true, name: true, companyName: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
  revokedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.WorkOrderSubmissionTokenInclude;

type LinkRow = Prisma.WorkOrderSubmissionTokenGetPayload<{ include: typeof linkInclude }>;

/** Staff view of a link — state only, never the token, OTP or session. */
export function submissionLinkView(token: LinkRow) {
  const state = token.revokedAt ? 'REVOKED' : token.expiresAt.getTime() < Date.now() ? 'EXPIRED' : 'ACTIVE';
  return {
    id: token.id,
    workOrderId: token.workOrderId,
    contractor: token.contractor,
    purposes: token.purposes,
    message: token.message,
    state: state as 'ACTIVE' | 'REVOKED' | 'EXPIRED',
    expiresAt: token.expiresAt,
    revokedAt: token.revokedAt,
    revokedReason: token.revokedReason,
    revokedBy: token.revokedBy,
    verified: token.otpVerifiedAt !== null,
    lastUsedAt: token.lastUsedAt,
    submissionCount: token.submissionCount,
    uploadCount: token.uploadCount,
    emailStatus: token.emailStatus,
    emailAttemptedAt: token.emailAttemptedAt,
    emailError: token.emailError,
    createdBy: token.createdBy,
    createdAt: token.createdAt,
  };
}

function linkNotAllowed(message: string, details?: unknown): ConflictError {
  return new ConflictError(message, details, GovernanceErrorCode.SUBMISSION_LINK_NOT_ALLOWED);
}

export class WorkOrderSubmissionLinksService {
  private readonly authz: AuthorizationService;

  constructor(private readonly prisma: PrismaClient) {
    this.authz = new AuthorizationService(prisma);
  }

  private async getOwnedWorkOrder(organisationId: string, workOrderId: string) {
    const workOrder = await this.prisma.workOrder.findFirst({ where: { id: workOrderId, organisationId } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    return workOrder;
  }

  /** §8.1 — `work_orders.manage` (route); the INVOICE purpose also needs
   * `financials.manage`. */
  async create(
    organisationId: string,
    auth: AuthContext,
    workOrderId: string,
    input: { purposes: WorkOrderSubmissionPurpose[]; message?: string; expiresInDays?: number },
  ) {
    const workOrder = await this.getOwnedWorkOrder(organisationId, workOrderId);
    const purposes = [...new Set(input.purposes)].sort() as WorkOrderSubmissionPurpose[];
    if (purposes.includes('INVOICE') && !(await this.authz.can(auth, 'financials.manage', workOrder.propertyId))) {
      throw new ForbiddenError('An invoice submission link requires financials.manage.');
    }
    const expiresInDays = Math.min(input.expiresInDays ?? env.WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS, SUBMISSION_LINK_MAX_EXPIRY_DAYS);
    const rawToken = generateSubmissionToken();

    const created = await this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      if (await isFinanciallyClosed(tx, workOrderId)) {
        throw linkNotAllowed('This work order is financially closed — no further submissions can be requested.');
      }
      if (!locked.contractorId) throw linkNotAllowed('This work order has no contractor assigned.');
      const contractor = await tx.contractor.findUnique({ where: { id: locked.contractorId } });
      if (!contractor || contractor.status !== 'ACTIVE') {
        throw linkNotAllowed('The assigned contractor is not active.');
      }
      if (!locked.issuedAt && locked.status !== 'SCHEDULED' && locked.status !== 'IN_PROGRESS') {
        throw linkNotAllowed('Submission links can only be issued for a work order that has been issued to the contractor.', {
          status: locked.status,
        });
      }
      const retained = locked.status === 'CANCELLED' ? await cancelledWithRetainedOutstanding(tx, workOrderId) : false;
      const refused = purposes.filter((p) => !purposeAllowed(p, locked.status, retained));
      if (refused.length) {
        throw linkNotAllowed(
          refused.includes('COMPLETION_FEEDBACK') && (locked.status === 'COMPLETED' || locked.status === 'CANCELLED')
            ? 'Completion feedback cannot be requested on a completed or cancelled work order.'
            : locked.status === 'CANCELLED'
              ? 'An invoice link on a cancelled work order needs an open commitment with a retained amount outstanding.'
              : `This link purpose is not available while the work order is ${locked.status.toLowerCase().replace('_', ' ')}.`,
          { status: locked.status, refusedPurposes: refused },
        );
      }

      const token = await tx.workOrderSubmissionToken.create({
        data: {
          organisationId,
          workOrderId,
          contractorId: contractor.id,
          tokenHash: hashSubmissionSecret(rawToken),
          purposes,
          message: input.message ?? null,
          expiresAt: new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000),
          createdByUserId: auth.userId,
        },
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: locked.propertyId,
        spaceId: locked.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_FEEDBACK_REQUESTED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: purposes.includes('COMPLETION_FEEDBACK')
          ? `Completion feedback requested from ${contractor.name}`
          : `Invoice submission requested from ${contractor.name}`,
        metadata: { linkId: token.id, purposes, expiresAt: token.expiresAt.toISOString() },
      });
      const context = await tx.workOrder.findUniqueOrThrow({
        where: { id: workOrderId },
        select: { publicReference: true, title: true, property: { select: { name: true } }, organisation: { select: { name: true } } },
      });
      return { token, contractor, context };
    });

    // After commit (design §8.1): a mail failure never rolls back the link;
    // the outcome is recorded truthfully on the link row.
    const link = submissionLinkUrl(rawToken);
    const email = renderSubmissionLinkEmail({
      contractorName: created.contractor.name,
      organisationName: created.context.organisation.name,
      propertyName: created.context.property.name,
      workOrderReference: created.context.publicReference,
      workOrderTitle: created.context.title,
      purposes,
      message: input.message ?? null,
      link,
      expiresAt: created.token.expiresAt,
    });
    const outcome = await sendTruthfully({ to: created.contractor.email, ...email });
    if (outcome.status === 'SUPPRESSED' && isDevLinkCaptureEnabled()) {
      // Development only (DEV_EXTERNAL_LINK_CAPTURE=true, NODE_ENV=development,
      // non-hosted — design §23.1): the suppressed email's only actionable
      // content, so the external page can be exercised without sending mail.
      logger.warn(
        { workOrderId, linkId: created.token.id, purposes, devCapturedSubmissionLink: link },
        'Work order submission link email suppressed — dev-only capture of the contractor submission link',
      );
    }
    const updated = await this.prisma.workOrderSubmissionToken.update({
      where: { id: created.token.id },
      data: { emailStatus: outcome.status, emailAttemptedAt: new Date(), emailError: outcome.error },
      include: linkInclude,
    });
    return submissionLinkView(updated);
  }

  async list(organisationId: string, workOrderId: string) {
    await this.getOwnedWorkOrder(organisationId, workOrderId);
    const tokens = await this.prisma.workOrderSubmissionToken.findMany({
      where: { organisationId, workOrderId },
      orderBy: { createdAt: 'desc' },
      include: linkInclude,
    });
    return tokens.map(submissionLinkView);
  }

  /** One link, or every active link when linkId is omitted. */
  async revoke(organisationId: string, auth: AuthContext, workOrderId: string, linkId?: string) {
    await this.getOwnedWorkOrder(organisationId, workOrderId);
    if (linkId) {
      const token = await this.prisma.workOrderSubmissionToken.findFirst({ where: { id: linkId, organisationId, workOrderId } });
      if (!token) throw new NotFoundError('Submission link not found');
    }
    const revokedCount = await this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      const count = await revokeWorkOrderSubmissionTokens(tx, workOrderId, 'STAFF_REVOKED', auth.userId, linkId);
      if (count > 0) {
        await recordActivity(tx, {
          organisationId,
          propertyId: locked.propertyId,
          spaceId: locked.spaceId,
          actorUserId: auth.userId,
          eventType: 'WORK_ORDER_SUBMISSION_LINK_REVOKED',
          entityType: 'WorkOrder',
          entityId: workOrderId,
          title: `Contractor submission link${count === 1 ? '' : 's'} revoked (${count})`,
          metadata: { linkId: linkId ?? null, count },
        });
      }
      return count;
    });
    return { revokedCount };
  }
}
