import { Prisma, type PrismaClient, type WorkOrderAttachmentKind, type WorkOrderStatus } from '@prisma/client';
import { ConflictError, GovernanceErrorCode, NotFoundError, ValidationError } from '../../errors/AppError.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ContractorEligibilityService } from '../contractors/compliance/eligibility.service.js';
import { notifyUser, notifyUsers } from '../notifications/notifications.js';
import {
  ATTACHMENT_KIND_LABEL,
  evaluateCompletionRequirements,
  requirementsSnapshot,
  type RequirementsEvaluation,
} from './completion-requirements.js';
import { attachmentInclude, attachmentView, isFinanciallyClosed, lockWorkOrder } from './work-order-attachments.service.js';
import { renderChangesRequestedEmail, sendTruthfully } from './work-order-submission.email.js';
import { WorkOrderSubmissionLinksService } from './work-order-submission-links.service.js';
import { residentWorkOrderStatusLabel, WorkOrdersService } from './work-orders.service.js';

/**
 * M7 (maintenance-m7-architecture-design.md §3, §6, §8.3) — operational
 * completion: progress updates, contractor/staff completion reports,
 * manager review (request changes), requirement exceptions and the
 * completion acceptance that is now the ONLY way a work order reaches
 * COMPLETED. Every write takes the work-order row lock first (§7) and
 * re-reads under it. Acceptance never approves an invoice, pays, releases a
 * commitment or closes out (§3.1).
 */

type Client = PrismaClient | Prisma.TransactionClient;

/** Statuses in which progress / completion reports can be recorded. */
export const REPORTABLE_STATUSES = new Set<WorkOrderStatus>(['ISSUED', 'SCHEDULED', 'IN_PROGRESS']);

export type OperationalStage =
  | 'CANCELLED'
  | 'COMPLETION_ACCEPTED'
  | 'NOT_ISSUED'
  | 'COMPLETION_SUBMITTED'
  | 'CHANGES_REQUESTED'
  | 'FEEDBACK_REQUESTED'
  | 'WORK_IN_PROGRESS';

const userSelect = { select: { id: true, firstName: true, lastName: true } } as const;

export const submissionInclude = {
  attachments: {
    select: { id: true, kind: true, fileName: true, contentType: true, fileSize: true, status: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  },
  contractor: { select: { id: true, name: true, companyName: true } },
  submittedBy: userSelect,
  reviewedBy: userSelect,
} satisfies Prisma.WorkOrderSubmissionInclude;

export type SubmissionRow = Prisma.WorkOrderSubmissionGetPayload<{ include: typeof submissionInclude }>;

export function dateOnly(value: Date | null): string | null {
  return value ? value.toISOString().slice(0, 10) : null;
}

/** Staff view of a submission. notes/reviewNotes are operational notes
 * (§18.3); declared invoice values are financial (financials.view). */
export function submissionView(
  submission: SubmissionRow,
  options: { includeOperationalNotes: boolean; includeFinancial: boolean },
) {
  return {
    id: submission.id,
    workOrderId: submission.workOrderId,
    kind: submission.kind,
    channel: submission.channel,
    status: submission.status,
    notes: options.includeOperationalNotes ? submission.notes : null,
    reportedCompletedOn: dateOnly(submission.reportedCompletedOn),
    declaredInvoice:
      submission.kind === 'INVOICE' && options.includeFinancial
        ? {
            invoiceNumber: submission.declaredInvoiceNumber,
            invoiceDate: dateOnly(submission.declaredInvoiceDate),
            totalAmount: submission.declaredTotalAmount?.toFixed(2) ?? null,
            gstAmount: submission.declaredGstAmount?.toFixed(2) ?? null,
            currencyCode: submission.declaredCurrencyCode,
            invoiceKind: submission.declaredInvoiceKind,
          }
        : null,
    convertedSupplierInvoiceId: options.includeFinancial ? submission.convertedSupplierInvoiceId : null,
    contractor: submission.contractor,
    submittedBy: submission.submittedBy,
    reviewedBy: submission.reviewedBy,
    reviewedAt: submission.reviewedAt,
    reviewNotes: options.includeOperationalNotes ? submission.reviewNotes : null,
    attachments: submission.attachments.map((a) => ({ ...a, kindLabel: ATTACHMENT_KIND_LABEL[a.kind] })),
    createdAt: submission.createdAt,
  };
}

/** §3.2 — first matching rule wins. */
export function deriveOperationalStage(
  status: WorkOrderStatus,
  submissions: Array<{ kind: string; status: string; createdAt: Date }>,
  activeCompletionLinkCreatedAt: Date[],
): OperationalStage {
  if (status === 'CANCELLED') return 'CANCELLED';
  if (status === 'COMPLETED') return 'COMPLETION_ACCEPTED';
  if (status === 'DRAFT' || status === 'READY') return 'NOT_ISSUED';
  const latestReport = submissions
    .filter((s) => s.kind === 'COMPLETION_REPORT' && s.status !== 'SUPERSEDED')
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (latestReport?.status === 'RECEIVED') return 'COMPLETION_SUBMITTED';
  if (latestReport?.status === 'CHANGES_REQUESTED') return 'CHANGES_REQUESTED';
  const latestSubmissionAt = submissions
    .filter((s) => s.kind !== 'INVOICE')
    .reduce<number>((max, s) => Math.max(max, s.createdAt.getTime()), 0);
  if (activeCompletionLinkCreatedAt.some((at) => at.getTime() > latestSubmissionAt)) return 'FEEDBACK_REQUESTED';
  return 'WORK_IN_PROGRESS';
}

export function assertReportable(status: WorkOrderStatus, financiallyClosed: boolean) {
  if (financiallyClosed) {
    throw new ConflictError('This work order is financially closed.', undefined, GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED);
  }
  if (!REPORTABLE_STATUSES.has(status)) {
    throw new ConflictError(
      `Progress and completion can only be recorded on an issued, scheduled or in-progress work order (this one is ${status.toLowerCase().replace('_', ' ')}).`,
      { status },
      GovernanceErrorCode.COMPLETION_NOT_ALLOWED_IN_STATUS,
    );
  }
}

/**
 * Claims uploaded attachments into a new submission. Every id must belong to
 * this work order, be ACTIVE and unclaimed, have an allowed kind, and come
 * from the same source (the same contractor link, or a staff upload).
 * Called under the work-order lock; the guarded updateMany is the backstop.
 */
export async function claimAttachments(
  tx: Prisma.TransactionClient,
  input: {
    workOrderId: string;
    submissionId: string;
    attachmentIds: string[];
    allowedKinds: readonly WorkOrderAttachmentKind[];
    tokenId: string | null;
  },
) {
  const ids = [...new Set(input.attachmentIds)];
  if (ids.length === 0) return;
  const rows = await tx.workOrderAttachment.findMany({ where: { id: { in: ids }, workOrderId: input.workOrderId } });
  const problems: string[] = [];
  for (const id of ids) {
    const row = rows.find((r) => r.id === id);
    if (!row) problems.push(`${id}: not an attachment of this work order`);
    else if (input.tokenId ? row.uploadedViaTokenId !== input.tokenId : row.uploadedViaTokenId !== null) {
      problems.push(`${id}: not uploaded through this ${input.tokenId ? 'link' : 'staff session'}`);
    } else if (row.submissionId) problems.push(`${id}: already part of another submission`);
    else if (row.status !== 'ACTIVE') problems.push(`${id}: rejected`);
    else if (!input.allowedKinds.includes(row.kind)) problems.push(`${id}: ${ATTACHMENT_KIND_LABEL[row.kind]} is not allowed here`);
  }
  if (problems.length) {
    throw new ValidationError('One or more attachments cannot be used for this submission.', { problems });
  }
  const claimed = await tx.workOrderAttachment.updateMany({
    where: { id: { in: ids }, submissionId: null, status: 'ACTIVE' },
    data: { submissionId: input.submissionId },
  });
  if (claimed.count !== ids.length) {
    throw new ConflictError('One or more attachments were claimed by another submission — refresh and try again.');
  }
}

/** Supersedes every open (RECEIVED / CHANGES_REQUESTED) completion report
 * other than `keepId`. */
export async function supersedeOpenCompletionReports(tx: Prisma.TransactionClient, workOrderId: string, keepId: string | null) {
  await tx.workOrderSubmission.updateMany({
    where: {
      workOrderId,
      kind: 'COMPLETION_REPORT',
      status: { in: ['RECEIVED', 'CHANGES_REQUESTED'] },
      ...(keepId ? { id: { not: keepId } } : {}),
    },
    data: { status: 'SUPERSEDED' },
  });
}

/** In-app notification to organisation staff (OWNER/ADMIN) plus the work
 * order's creator, excluding the actor (design §20). */
export async function notifyWorkOrderStaff(
  tx: Prisma.TransactionClient,
  workOrder: { id: string; organisationId: string; createdByUserId: string },
  input: { title: string; body?: string | null },
  excludeUserId: string | null,
) {
  const staff = await tx.organisationMembership.findMany({
    where: { organisationId: workOrder.organisationId, status: 'ACTIVE', role: { in: ['OWNER', 'ADMIN'] } },
    select: { userId: true },
  });
  const recipients = new Set([...staff.map((s) => s.userId), workOrder.createdByUserId]);
  if (excludeUserId) recipients.delete(excludeUserId);
  await notifyUsers(
    tx,
    [...recipients].map((userId) => ({
      organisationId: workOrder.organisationId,
      userId,
      title: input.title,
      body: input.body ?? null,
      entityType: 'WorkOrder',
      entityId: workOrder.id,
    })),
  );
}

export function missingSummary(evaluation: RequirementsEvaluation): string | null {
  if (evaluation.missing.length === 0) return null;
  return `Missing mandatory evidence (${evaluation.missing.length}): ${evaluation.missing
    .map((m) => `${m.label} ${m.satisfiedCount}/${m.minimumCount}`)
    .join(', ')}`;
}

const NON_INVOICE_EVIDENCE: readonly WorkOrderAttachmentKind[] = [
  'PROGRESS_PHOTO',
  'COMPLETION_PHOTO',
  'COMPLIANCE_CERTIFICATE',
  'WARRANTY',
  'INSPECTION_REPORT',
  'COMPLETION_REPORT',
  'OTHER_SUPPORTING',
];

export class WorkOrderCompletionService {
  private readonly authz: AuthorizationService;
  private readonly eligibility: ContractorEligibilityService;
  private readonly links: WorkOrderSubmissionLinksService;
  private readonly workOrders: WorkOrdersService;

  constructor(private readonly prisma: PrismaClient) {
    this.authz = new AuthorizationService(prisma);
    this.eligibility = new ContractorEligibilityService(prisma);
    this.links = new WorkOrderSubmissionLinksService(prisma);
    this.workOrders = new WorkOrdersService(prisma);
  }

  private async getOwnedWorkOrder(organisationId: string, workOrderId: string, client: Client = this.prisma) {
    const workOrder = await client.workOrder.findFirst({ where: { id: workOrderId, organisationId } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    return workOrder;
  }

  /** GET /work-orders/:id/completion (work_orders.view). Operational notes
   * are stripped without work_orders.manage; invoice submissions and
   * invoice documents are omitted without financials.view; links are
   * listed only for work_orders.manage holders. */
  async getCompletion(organisationId: string, auth: AuthContext, workOrderId: string) {
    const workOrder = await this.getOwnedWorkOrder(organisationId, workOrderId);
    const [canManage, canViewFinancials, canIssue, canManageFinancials] = await Promise.all([
      this.authz.can(auth, 'work_orders.manage', workOrder.propertyId),
      this.authz.can(auth, 'financials.view', workOrder.propertyId),
      this.authz.can(auth, 'work_orders.issue', workOrder.propertyId),
      this.authz.can(auth, 'financials.manage', workOrder.propertyId),
    ]);
    const [evaluation, submissions, attachments, acceptance, exceptions, tokens, closed] = await Promise.all([
      evaluateCompletionRequirements(this.prisma, workOrder),
      this.prisma.workOrderSubmission.findMany({ where: { workOrderId }, orderBy: { createdAt: 'desc' }, include: submissionInclude }),
      this.prisma.workOrderAttachment.findMany({
        where: { workOrderId, OR: [{ uploadedByUserId: { not: null } }, { submissionId: { not: null } }] },
        orderBy: { createdAt: 'asc' },
        include: attachmentInclude,
      }),
      this.prisma.workOrderCompletionAcceptance.findUnique({ where: { workOrderId }, include: { acceptedBy: userSelect } }),
      this.prisma.workOrderRequirementException.findMany({
        where: { workOrderId },
        orderBy: { grantedAt: 'asc' },
        include: { grantedBy: userSelect },
      }),
      this.prisma.workOrderSubmissionToken.findMany({
        where: { workOrderId, revokedAt: null, expiresAt: { gt: new Date() } },
        select: { purposes: true, createdAt: true },
      }),
      isFinanciallyClosed(this.prisma, workOrderId),
    ]);

    const operationalStage = deriveOperationalStage(
      workOrder.status,
      submissions,
      tokens.filter((t) => t.purposes.includes('COMPLETION_FEEDBACK')).map((t) => t.createdAt),
    );
    const notes = { includeOperationalNotes: canManage, includeFinancial: canViewFinancials };
    return {
      workOrderId,
      status: workOrder.status,
      operationalStage,
      completedAt: workOrder.completedAt,
      financiallyClosed: closed,
      requirements: {
        policySource: evaluation.policySource,
        policyId: evaluation.policyId,
        category: evaluation.category,
        allMandatorySatisfied: evaluation.allMandatorySatisfied,
        missing: evaluation.missing,
        items: evaluation.items.map((item) => ({
          ...item,
          exception: item.exception ? { ...item.exception, reason: canManage ? item.exception.reason : null } : null,
        })),
      },
      submissions: submissions.filter((s) => s.kind !== 'INVOICE' || canViewFinancials).map((s) => submissionView(s, notes)),
      attachments: attachments
        .filter((a) => a.kind !== 'SUPPLIER_INVOICE' || canViewFinancials)
        .map((a) => attachmentView(a, { includeOperationalNotes: canManage })),
      acceptance: acceptance
        ? {
            id: acceptance.id,
            submissionId: acceptance.submissionId,
            acceptedBy: acceptance.acceptedBy,
            acceptedAt: acceptance.acceptedAt,
            notes: canManage ? acceptance.notes : null,
            policySource: acceptance.policySource,
            requirementsSnapshot: acceptance.requirementsSnapshot,
          }
        : null,
      exceptions: exceptions.map((e) => ({
        id: e.id,
        requirementId: e.requirementId,
        kind: e.kind,
        reason: canManage ? e.reason : null,
        grantedBy: e.grantedBy,
        grantedAt: e.grantedAt,
      })),
      links: canManage ? await this.links.list(organisationId, workOrderId) : null,
      viewer: {
        canManage,
        canGrantException: canIssue,
        canViewFinancials,
        canRequestInvoiceLink: canManage && canManageFinancials,
      },
    };
  }

  private async loadSubmission(tx: Client, submissionId: string) {
    return tx.workOrderSubmission.findUniqueOrThrow({ where: { id: submissionId }, include: submissionInclude });
  }

  /** POST /work-orders/:id/progress-updates — staff-recorded progress. */
  async recordProgress(organisationId: string, auth: AuthContext, workOrderId: string, input: { notes: string; attachmentIds: string[] }) {
    await this.getOwnedWorkOrder(organisationId, workOrderId);
    return this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      assertReportable(locked.status, await isFinanciallyClosed(tx, workOrderId));
      const submission = await tx.workOrderSubmission.create({
        data: {
          organisationId,
          propertyId: locked.propertyId,
          workOrderId,
          contractorId: locked.contractorId,
          kind: 'PROGRESS_UPDATE',
          channel: 'STAFF_RECORDED',
          notes: input.notes,
          submittedByUserId: auth.userId,
        },
      });
      await claimAttachments(tx, {
        workOrderId,
        submissionId: submission.id,
        attachmentIds: input.attachmentIds,
        allowedKinds: NON_INVOICE_EVIDENCE,
        tokenId: null,
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: locked.propertyId,
        spaceId: locked.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_PROGRESS_RECORDED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Progress recorded: ${locked.title}`,
        description: input.notes,
        metadata: { submissionId: submission.id, channel: 'STAFF_RECORDED', attachmentCount: input.attachmentIds.length },
      });
      return submissionView(await this.loadSubmission(tx, submission.id), { includeOperationalNotes: true, includeFinancial: true });
    });
  }

  /** POST /work-orders/:id/completion/submissions — a completion report the
   * contractor gave by phone/email, recorded by staff (STAFF_RECORDED).
   * Supersedes the previous open report. Never accepts the work. */
  async recordStaffCompletion(
    organisationId: string,
    auth: AuthContext,
    workOrderId: string,
    input: { notes: string; completedOn: Date; attachmentIds: string[] },
  ) {
    await this.getOwnedWorkOrder(organisationId, workOrderId);
    return this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      assertReportable(locked.status, await isFinanciallyClosed(tx, workOrderId));
      const submission = await tx.workOrderSubmission.create({
        data: {
          organisationId,
          propertyId: locked.propertyId,
          workOrderId,
          contractorId: locked.contractorId,
          kind: 'COMPLETION_REPORT',
          channel: 'STAFF_RECORDED',
          notes: input.notes,
          reportedCompletedOn: input.completedOn,
          submittedByUserId: auth.userId,
        },
      });
      await claimAttachments(tx, {
        workOrderId,
        submissionId: submission.id,
        attachmentIds: input.attachmentIds,
        allowedKinds: NON_INVOICE_EVIDENCE,
        tokenId: null,
      });
      await supersedeOpenCompletionReports(tx, workOrderId, submission.id);
      const evaluation = await evaluateCompletionRequirements(tx, locked);
      await recordActivity(tx, {
        organisationId,
        propertyId: locked.propertyId,
        spaceId: locked.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_COMPLETION_SUBMITTED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Completion report recorded: ${locked.title}`,
        description: input.notes,
        metadata: { submissionId: submission.id, channel: 'STAFF_RECORDED', missingMandatory: evaluation.missing.length },
      });
      await notifyWorkOrderStaff(
        tx,
        locked,
        { title: `Completion reported: ${locked.title}`, body: missingSummary(evaluation) ?? 'All mandatory evidence is present — ready for acceptance.' },
        auth.userId,
      );
      return submissionView(await this.loadSubmission(tx, submission.id), { includeOperationalNotes: true, includeFinancial: true });
    });
  }

  /** §8.3 — RECEIVED → CHANGES_REQUESTED, with the reason emailed to the
   * contractor (link submissions only; reason only, no amounts). */
  async requestChanges(organisationId: string, auth: AuthContext, workOrderId: string, submissionId: string, input: { reason: string }) {
    await this.getOwnedWorkOrder(organisationId, workOrderId);
    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      const submission = await tx.workOrderSubmission.findFirst({ where: { id: submissionId, workOrderId, organisationId } });
      if (!submission || submission.kind !== 'COMPLETION_REPORT') throw new NotFoundError('Completion report not found');
      if (!REPORTABLE_STATUSES.has(locked.status)) {
        throw new ConflictError(
          'Changes can only be requested before the work is accepted.',
          { status: locked.status },
          GovernanceErrorCode.COMPLETION_NOT_ALLOWED_IN_STATUS,
        );
      }
      const updated = await tx.workOrderSubmission.updateMany({
        where: { id: submissionId, status: 'RECEIVED' },
        data: { status: 'CHANGES_REQUESTED', reviewedByUserId: auth.userId, reviewedAt: new Date(), reviewNotes: input.reason },
      });
      if (updated.count === 0) throw new ConflictError(`This completion report is ${submission.status.toLowerCase().replace('_', ' ')}, not awaiting review.`);
      await recordActivity(tx, {
        organisationId,
        propertyId: locked.propertyId,
        spaceId: locked.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_COMPLETION_CHANGES_REQUESTED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Changes requested on completion report: ${locked.title}`,
        description: input.reason,
        metadata: { submissionId },
      });
      const context = await tx.workOrder.findUniqueOrThrow({
        where: { id: workOrderId },
        select: { publicReference: true, title: true, organisation: { select: { name: true } } },
      });
      const contractor =
        submission.channel === 'CONTRACTOR_LINK' && submission.contractorId
          ? await tx.contractor.findUnique({ where: { id: submission.contractorId } })
          : null;
      return { view: submissionView(await this.loadSubmission(tx, submissionId), { includeOperationalNotes: true, includeFinancial: true }), context, contractor };
    });

    let contractorEmailStatus: 'SENT' | 'FAILED' | 'SUPPRESSED' | null = null;
    if (result.contractor) {
      const email = renderChangesRequestedEmail({
        contractorName: result.contractor.name,
        organisationName: result.context.organisation.name,
        workOrderReference: result.context.publicReference,
        workOrderTitle: result.context.title,
        reason: input.reason,
      });
      contractorEmailStatus = (await sendTruthfully({ to: result.contractor.email, ...email })).status;
    }
    return { ...result.view, contractorEmailStatus };
  }

  /** POST /work-orders/:id/completion/requirement-exceptions
   * (work_orders.issue) — only for a requirement whose policy allows it,
   * with a mandatory reason and an activity record (§6). */
  async grantException(organisationId: string, auth: AuthContext, workOrderId: string, input: { requirementId: string; reason: string }) {
    await this.getOwnedWorkOrder(organisationId, workOrderId);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const locked = await lockWorkOrder(tx, workOrderId);
        if (await isFinanciallyClosed(tx, workOrderId)) {
          throw new ConflictError('This work order is financially closed.', undefined, GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED);
        }
        if (!REPORTABLE_STATUSES.has(locked.status)) {
          throw new ConflictError(
            'Requirement exceptions can only be granted before the work is accepted.',
            { status: locked.status },
            GovernanceErrorCode.COMPLETION_NOT_ALLOWED_IN_STATUS,
          );
        }
        const evaluation = await evaluateCompletionRequirements(tx, locked);
        const item = evaluation.items.find((i) => i.requirementId === input.requirementId);
        if (!item) throw new NotFoundError('That requirement does not apply to this work order');
        if (!item.exceptionAllowed) {
          throw new ConflictError(
            `The completion policy does not allow an exception for "${item.label}".`,
            { requirementId: item.requirementId, kind: item.kind },
            GovernanceErrorCode.REQUIREMENT_EXCEPTION_NOT_PERMITTED,
          );
        }
        const exception = await tx.workOrderRequirementException.create({
          data: {
            organisationId,
            workOrderId,
            requirementId: item.requirementId,
            kind: item.kind,
            reason: input.reason,
            grantedByUserId: auth.userId,
          },
          include: { grantedBy: userSelect },
        });
        await recordActivity(tx, {
          organisationId,
          propertyId: locked.propertyId,
          spaceId: locked.spaceId,
          actorUserId: auth.userId,
          eventType: 'WORK_ORDER_REQUIREMENT_EXCEPTION_GRANTED',
          entityType: 'WorkOrder',
          entityId: workOrderId,
          title: `Completion requirement excepted: ${item.label}`,
          description: input.reason,
          metadata: { exceptionId: exception.id, requirementId: item.requirementId, kind: item.kind, satisfiedCount: item.satisfiedCount, minimumCount: item.minimumCount },
        });
        return {
          id: exception.id,
          requirementId: exception.requirementId,
          kind: exception.kind,
          reason: exception.reason,
          grantedBy: exception.grantedBy,
          grantedAt: exception.grantedAt,
        };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError('An exception has already been granted for this requirement.');
      }
      throw error;
    }
  }

  /**
   * POST /work-orders/:id/completion/accept — manager verification and
   * acceptance (§3.1): the only path to COMPLETED. Allowed from ISSUED,
   * SCHEDULED or IN_PROGRESS; refused (422) while a mandatory requirement is
   * unsatisfied and not excepted. Records an insert-only acceptance with a
   * frozen requirements snapshot and a contractor-compliance snapshot
   * (expired credentials are warnings, never blocks — the work is done).
   */
  async accept(organisationId: string, auth: AuthContext, workOrderId: string, input: { submissionId?: string; notes?: string }) {
    const workOrder = await this.getOwnedWorkOrder(organisationId, workOrderId);
    if (!REPORTABLE_STATUSES.has(workOrder.status)) {
      throw new ConflictError(
        workOrder.status === 'COMPLETED'
          ? 'This work order has already been accepted as complete.'
          : `Completion can only be accepted on an issued, scheduled or in-progress work order (this one is ${workOrder.status.toLowerCase().replace('_', ' ')}).`,
        { status: workOrder.status },
        GovernanceErrorCode.COMPLETION_NOT_ALLOWED_IN_STATUS,
      );
    }
    // Pre-check outside the transaction so the "missing evidence" in-app
    // notification to the actor (design §20) is not rolled back by the 422.
    const preview = await evaluateCompletionRequirements(this.prisma, workOrder);
    if (!preview.allMandatorySatisfied) {
      await notifyUser(this.prisma, {
        organisationId,
        userId: auth.userId,
        title: `Completion not accepted — missing evidence: ${workOrder.title}`,
        body: missingSummary(preview),
        entityType: 'WorkOrder',
        entityId: workOrderId,
      });
      throw this.requirementsUnsatisfied(preview);
    }
    const eligibility = workOrder.contractorId
      ? await this.eligibility.evaluateForWorkOrder(organisationId, workOrder.contractorId, workOrderId)
      : null;

    const acceptance = await this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      if (await isFinanciallyClosed(tx, workOrderId)) {
        throw new ConflictError('This work order is financially closed.', undefined, GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED);
      }
      if (!REPORTABLE_STATUSES.has(locked.status)) {
        throw new ConflictError(
          `This work order is now ${locked.status.toLowerCase().replace('_', ' ')} — refresh before accepting.`,
          { status: locked.status },
          GovernanceErrorCode.COMPLETION_NOT_ALLOWED_IN_STATUS,
        );
      }
      const evaluation = await evaluateCompletionRequirements(tx, locked);
      if (!evaluation.allMandatorySatisfied) throw this.requirementsUnsatisfied(evaluation);

      let submissionId: string | null = null;
      if (input.submissionId) {
        const submission = await tx.workOrderSubmission.findFirst({ where: { id: input.submissionId, workOrderId } });
        if (!submission || submission.kind !== 'COMPLETION_REPORT') throw new NotFoundError('Completion report not found');
        if (submission.status !== 'RECEIVED') {
          throw new ConflictError(`That completion report is ${submission.status.toLowerCase().replace('_', ' ')}, not awaiting review.`);
        }
        submissionId = submission.id;
      } else {
        const latest = await tx.workOrderSubmission.findFirst({
          where: { workOrderId, kind: 'COMPLETION_REPORT', status: 'RECEIVED' },
          orderBy: { createdAt: 'desc' },
        });
        submissionId = latest?.id ?? null;
      }
      if (submissionId) {
        await tx.workOrderSubmission.update({
          where: { id: submissionId },
          data: { status: 'ACCEPTED', reviewedByUserId: auth.userId, reviewedAt: new Date(), reviewNotes: input.notes ?? null },
        });
      }
      await supersedeOpenCompletionReports(tx, workOrderId, submissionId);

      const now = new Date();
      await tx.workOrder.update({ where: { id: workOrderId }, data: { status: 'COMPLETED', completedAt: now } });
      const created = await tx.workOrderCompletionAcceptance.create({
        data: {
          organisationId,
          propertyId: locked.propertyId,
          workOrderId,
          submissionId,
          acceptedByUserId: auth.userId,
          acceptedAt: now,
          notes: input.notes ?? null,
          requirementsSnapshot: requirementsSnapshot(evaluation),
          policySource: evaluation.policySource,
          contractorEligibilitySnapshot: eligibility ? (JSON.parse(JSON.stringify(eligibility)) as Prisma.InputJsonValue) : Prisma.JsonNull,
        },
        include: { acceptedBy: userSelect },
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: locked.propertyId,
        spaceId: locked.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_COMPLETION_ACCEPTED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Work order completion accepted: ${locked.title}`,
        description: input.notes ?? null,
        metadata: {
          acceptanceId: created.id,
          submissionId,
          policySource: evaluation.policySource,
          exceptedRequirements: evaluation.items.filter((i) => i.state === 'EXCEPTED').map((i) => i.requirementId),
        },
      });

      // Reporter: plain-language status only — never contractor, cost or
      // invoice data (§18.5, §20). Configurable by policy.
      if (locked.maintenanceRequestId && evaluation.notifyReporterOnAcceptance) {
        const request = await tx.maintenanceRequest.findUnique({
          where: { id: locked.maintenanceRequestId },
          select: { id: true, title: true, reportedByUserId: true },
        });
        if (request?.reportedByUserId && request.reportedByUserId !== auth.userId) {
          await notifyUser(tx, {
            organisationId,
            userId: request.reportedByUserId,
            title: `Your request '${request.title}': ${residentWorkOrderStatusLabel.COMPLETED!.toLowerCase()}`,
            body: evaluation.requestReporterFeedback ? 'Tell us how it went — you can rate the completed work from your request.' : null,
            entityType: 'MaintenanceRequest',
            entityId: request.id,
          });
        }
      }

      // Outstanding obligations (§20): accepted work with an open
      // commitment and no invoice yet — the job still awaits invoices.
      const commitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId } });
      if (commitment && commitment.status === 'OPEN') {
        const outstanding = commitment.committedAmount.minus(commitment.consumedAmount).minus(commitment.releasedAmount);
        const invoices = await tx.workOrderInvoiceMatch.count({ where: { workOrderId, status: { not: 'UNLINKED' } } });
        if (outstanding.greaterThan(0) && invoices === 0) {
          await notifyWorkOrderStaff(
            tx,
            locked,
            {
              title: `Awaiting invoices: ${locked.title}`,
              body: `Completion accepted; ${outstanding.toFixed(2)} ${commitment.currencyCode} remains committed with no invoice received yet.`,
            },
            null,
          );
        }
      }
      return created;
    });

    const warnings = eligibility
      ? [...eligibility.blockingIssues, ...eligibility.warnings].map((issue) => ({
          code: 'CONTRACTOR_COMPLIANCE',
          message: issue.message,
          reason: issue.reason,
        }))
      : [];
    return {
      workOrder: await this.workOrders.getById(organisationId, auth, workOrderId),
      acceptance: {
        id: acceptance.id,
        submissionId: acceptance.submissionId,
        acceptedBy: acceptance.acceptedBy,
        acceptedAt: acceptance.acceptedAt,
        notes: acceptance.notes,
        policySource: acceptance.policySource,
        requirementsSnapshot: acceptance.requirementsSnapshot,
      },
      warnings,
    };
  }

  private requirementsUnsatisfied(evaluation: RequirementsEvaluation) {
    return new ValidationError(
      `Completion cannot be accepted until the mandatory requirements are met: ${evaluation.missing.map((m) => m.label).join(', ')}.`,
      { missing: evaluation.missing },
      GovernanceErrorCode.COMPLETION_REQUIREMENTS_UNSATISFIED,
    );
  }
}
