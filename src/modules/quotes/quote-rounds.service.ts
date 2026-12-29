import { Prisma, type ContractorQuoteStatus, type PrismaClient } from '@prisma/client';
import { recordActivity } from '../activity/activity.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError.js';
import { env } from '../../config/env.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { logger } from '../../lib/logger.js';
import { emailService } from '../../lib/email.js';
import { generateRfqToken, hashRfqToken, rfqTokenExpiresAt } from '../../lib/tokens.js';
import { presignGet, presignPut } from '../../lib/s3.js';
import { notifyOrgStaff } from '../notifications/notifications.js';
import { ContractorEligibilityService } from '../contractors/compliance/eligibility.service.js';
import { ApprovalPolicyService, type ApprovalRequirement } from '../approval-policy/approval-policy.service.js';
import { BudgetAvailabilityService } from '../financials/budget-availability.service.js';
import { QuotesService } from './quotes.service.js';
import { invalidatePendingApprovalIfGoverning } from './quote-approval-invalidation.js';
import { supersedeExtractionIfExists } from './quote-extraction-lifecycle.js';
import { markComparisonsStaleForMaintenanceRequest } from './quote-comparison-staleness.js';
import { renderRfqAwardedEmail, renderRfqInvitationEmail } from './quote-rounds.email.js';
import { assertRequestOpenForWork } from '../maintenance/request-workability.js';
import type {
  CreateQuoteRoundInput,
  PresignQuoteAttachmentInput,
  RegisterQuoteAttachmentInput,
  RemoveQuoteAttachmentInput,
  ReplaceQuoteAttachmentInput,
  RfqPublicSubmitInput,
} from './quote-rounds.schemas.js';

const roundInclude = {
  property: { select: { id: true, publicReference: true, name: true } },
  space: { select: { id: true, publicReference: true, name: true } },
  maintenanceRequest: { select: { id: true, publicReference: true, title: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
  invitations: {
    include: {
      contractor: { select: { id: true, name: true, companyName: true, email: true } },
      quote: true,
    },
  },
} satisfies Prisma.QuoteRoundInclude;

const ATTACHMENT_EXTENSION: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** Historical/terminal quote states — never mutated once reached (mirrors
 * ContractorQuoteStatus.SUPERSEDED's own doc comment). Attachments on a
 * quote in one of these states can never be added, removed or replaced;
 * whatever documents it already carries are exactly what the record must
 * keep showing. */
export const ATTACHMENT_MANAGEABLE_BLOCKED_STATUSES = new Set<ContractorQuoteStatus>([
  'SUPERSEDED',
  'DECLINED',
  'WITHDRAWN',
  'EXPIRED',
  'NOT_SELECTED',
]);

/**
 * The RFQ/procurement side of M11 — everything from "define a scope and
 * invite contractors to quote" through to "award the round," at which
 * point a real Work Order is created and the existing QuotesService's
 * approval/signature machinery takes over completely unchanged. Direct
 * Work (no round at all) never touches this service — it keeps using
 * WorkOrdersService/QuotesService exactly as before M11.
 */
export class QuoteRoundsService {
  private readonly quotesService: QuotesService;
  private readonly eligibility: ContractorEligibilityService;
  private readonly approvalPolicy: ApprovalPolicyService;
  private readonly budgetAvailability: BudgetAvailabilityService;

  constructor(private readonly prisma: PrismaClient) {
    this.quotesService = new QuotesService(prisma);
    this.eligibility = new ContractorEligibilityService(prisma);
    this.approvalPolicy = new ApprovalPolicyService(prisma);
    this.budgetAvailability = new BudgetAvailabilityService(prisma);
  }

  /** Chokepoint #2 (design doc §10) — the RFQ path's one resolution point.
   * Mirrors QuotesService.resolveDirectWorkApprovalRequirement exactly: the
   * same policy-context resolver, the same budget-impact computation, just
   * sourced from the round's own maintenanceRequest rather than a work
   * order's (no WorkOrder exists yet at award time — it's created in the
   * same transaction as this resolution's result is applied). */
  private async resolveRfqAwardApprovalRequirement(
    organisationId: string,
    propertyId: string,
    maintenanceRequestId: string,
    amount: number | string,
    currencyCode: string,
  ): Promise<ApprovalRequirement> {
    const maintenanceRequest = await this.prisma.maintenanceRequest.findUnique({
      where: { id: maintenanceRequestId },
      select: { procurementPath: true, financialBudgetLineId: true },
    });
    const budgetLineId = maintenanceRequest?.financialBudgetLineId ?? null;
    const budgetAvailabilityResult = budgetLineId
      ? await this.budgetAvailability.computeForBudgetLine(organisationId, propertyId, budgetLineId)
      : null;
    const budgetImpact =
      budgetAvailabilityResult && !('noApprovedBudget' in budgetAvailabilityResult)
        ? {
            available: budgetAvailabilityResult.available,
            wouldGoNegative: new Prisma.Decimal(budgetAvailabilityResult.available)
              .minus(amount.toString())
              .isNegative(),
          }
        : null;

    return this.approvalPolicy.resolveWithPolicyContext({
      organisationId,
      propertyId,
      amount,
      currencyCode,
      procurementPath: maintenanceRequest?.procurementPath ?? 'REQUEST_QUOTES',
      isVariation: false,
      budgetImpact,
    });
  }

  private async getOwnedRound(organisationId: string, quoteRoundId: string) {
    const round = await this.prisma.quoteRound.findFirst({
      where: { id: quoteRoundId, organisationId },
      include: roundInclude,
    });
    if (!round) {
      throw new NotFoundError('Quote round not found');
    }
    return round;
  }

  async create(organisationId: string, actorUserId: string, input: CreateQuoteRoundInput) {
    const request = await this.prisma.maintenanceRequest.findFirst({
      where: { id: input.maintenanceRequestId, organisationId },
    });
    if (!request) {
      throw new NotFoundError('Maintenance request not found');
    }

    const currencyCode =
      input.currencyCode ??
      (
        await this.prisma.organisation.findUniqueOrThrow({
          where: { id: organisationId },
          select: { currencyCode: true },
        })
      ).currencyCode;

    const round = await this.prisma.$transaction(async (tx) => {
      // Lock the MaintenanceRequest row for the rest of this transaction
      // before re-checking either conflict condition below — the exact
      // same lock WorkOrdersService.create() takes on the same row, so
      // Postgres serialises any two concurrent create() calls (from
      // either service) for this maintenance request rather than letting
      // both pass a pre-transaction existence check against not-yet-
      // committed state and both succeed.
      await tx.$queryRaw`SELECT id FROM maintenance_requests WHERE id = ${request.id} FOR UPDATE`;
      // M8 rehearsal fix D-06 — no quotes on a rejected/cancelled/closed job.
      assertRequestOpenForWork(
        await tx.maintenanceRequest.findUniqueOrThrow({ where: { id: request.id }, select: { status: true } }),
      );

      const existingRound = await tx.quoteRound.findFirst({
        where: { maintenanceRequestId: request.id, status: { in: ['DRAFT', 'OPEN'] } },
      });
      if (existingRound) {
        throw new ConflictError('This maintenance request already has an active quote round');
      }
      const existingWorkOrder = await tx.workOrder.findFirst({
        where: { maintenanceRequestId: request.id, status: { not: 'CANCELLED' } },
      });
      if (existingWorkOrder) {
        throw new ConflictError('This maintenance request already has a work order');
      }

      const created = await withPublicReference('RFQ', (publicReference) =>
        tx.quoteRound.create({
          data: {
            organisationId,
            publicReference,
            propertyId: request.propertyId,
            spaceId: request.spaceId,
            maintenanceRequestId: request.id,
            category: request.category,
            title: input.title,
            scopeDescription: input.scopeDescription,
            priority: request.priority,
            accessInstructions: input.accessInstructions,
            desiredStartAt: input.desiredStartAt,
            dueAt: input.dueAt,
            currencyCode,
            status: 'OPEN',
            createdByUserId: actorUserId,
          },
          include: roundInclude,
        }),
      );

      await tx.maintenanceRequest.update({
        where: { id: request.id },
        data: { procurementPath: 'REQUEST_QUOTES' },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: request.propertyId,
        spaceId: request.spaceId,
        actorUserId,
        eventType: 'QUOTE_ROUND_CREATED',
        entityType: 'QuoteRound',
        entityId: created.id,
        title: `Quotes requested: ${created.title}`,
        description: `${request.category} · ${created.currencyCode}`,
      });

      return created;
    });

    return this.inviteContractors(organisationId, actorUserId, round.id, input.contractorIds);
  }

  async inviteContractors(
    organisationId: string,
    actorUserId: string,
    quoteRoundId: string,
    contractorIds: string[],
  ) {
    const round = await this.getOwnedRound(organisationId, quoteRoundId);
    if (round.status !== 'OPEN' && round.status !== 'DRAFT') {
      throw new ConflictError(`Cannot invite contractors to a ${round.status.toLowerCase()} round`);
    }

    const contractors = await this.prisma.contractor.findMany({
      where: { id: { in: contractorIds }, organisationId, status: 'ACTIVE' },
    });
    if (contractors.length !== contractorIds.length) {
      throw new NotFoundError('One or more contractors were not found');
    }
    const alreadyInvited = new Set(round.invitations.map((i) => i.contractorId));
    const toInvite = contractors.filter((c) => !alreadyInvited.has(c.id));

    for (const contractor of toInvite) {
      const rawToken = generateRfqToken();
      const tokenHash = hashRfqToken(rawToken);
      const tokenExpiresAt = rfqTokenExpiresAt();

      await this.prisma.$transaction(async (tx) => {
        const quote = await tx.contractorQuote.create({
          data: {
            organisationId,
            quoteRoundId: round.id,
            contractorId: contractor.id,
            currencyCode: round.currencyCode,
            status: 'REQUESTED',
          },
        });
        await tx.quoteRoundInvitation.create({
          data: {
            organisationId,
            quoteRoundId: round.id,
            contractorId: contractor.id,
            quoteId: quote.id,
            tokenHash,
            tokenExpiresAt,
            invitedByUserId: actorUserId,
          },
        });
        await recordActivity(tx, {
          organisationId,
          propertyId: round.propertyId,
          spaceId: round.spaceId,
          actorUserId,
          eventType: 'QUOTE_ROUND_CONTRACTOR_INVITED',
          entityType: 'QuoteRound',
          entityId: round.id,
          title: `${contractor.name} invited to quote`,
          description: round.title,
        });
      });

      await this.sendInvitationEmail(round, contractor, rawToken);
    }

    return this.getOwnedRound(organisationId, quoteRoundId);
  }

  private async sendInvitationEmail(
    round: Awaited<ReturnType<typeof this.getOwnedRound>>,
    contractor: { name: string; email: string },
    rawToken: string,
  ) {
    const organisation = await this.prisma.organisation.findUniqueOrThrow({
      where: { id: round.organisationId },
      select: { name: true },
    });
    const responseUrl = `${env.FRONTEND_URL}/rfq/${rawToken}`;
    const { subject, html, text } = renderRfqInvitationEmail({
      contractorName: contractor.name,
      organisationName: organisation.name,
      propertyName: round.property.name,
      spaceName: round.space?.name ?? null,
      title: round.title,
      category: round.category,
      dueAt: round.dueAt,
      responseUrl,
    });
    try {
      await emailService.send({ to: contractor.email, subject, html, text });
    } catch (error) {
      // Never let a transient mail-provider failure roll back the
      // invitation itself — the invitation row is the recovery path.
      logger.error({ err: error }, 'Failed to send RFQ invitation email');
    }
  }

  async getById(organisationId: string, quoteRoundId: string) {
    const round = await this.getOwnedRound(organisationId, quoteRoundId);
    return this.withEligibility(organisationId, round);
  }

  async findByMaintenanceRequestId(organisationId: string, maintenanceRequestId: string) {
    const round = await this.prisma.quoteRound.findFirst({
      where: { organisationId, maintenanceRequestId, status: { not: 'CANCELLED' } },
      include: roundInclude,
      orderBy: { createdAt: 'desc' },
    });
    if (!round) return null;
    return this.withEligibility(organisationId, round);
  }

  /** Attaches each invited contractor's current real eligibility for this
   * round's trade — reusing ContractorEligibilityService exactly as the
   * Work Order assignment panel does, never a second calculation. Being
   * shown here is informational only; the actual gate is award(). Also
   * attaches the originating maintenance request's own photos/documents —
   * deliberately referenced live rather than copied, since an uploaded
   * file is already immutable and carries none of the "silent edit" risk
   * that the scope-snapshot requirement (title/description/etc, copied at
   * round-creation time) exists to guard against. */
  private async withEligibility(
    organisationId: string,
    round: Awaited<ReturnType<typeof this.getOwnedRound>>,
  ) {
    const [invitationsWithEligibility, attachments] = await Promise.all([
      Promise.all(
        round.invitations.map(async (invitation) => ({
          ...invitation,
          eligibility: await this.eligibility.evaluate(
            organisationId,
            invitation.contractorId,
            round.category,
          ),
        })),
      ),
      this.getRequestAttachments(organisationId, round.maintenanceRequestId),
    ]);
    return { ...round, invitations: invitationsWithEligibility, attachments };
  }

  /** Presigned GET links for the originating maintenance request's own
   * attachments — QuoteRound has no attachment model of its own by
   * design (see withEligibility's doc comment). */
  private async getRequestAttachments(organisationId: string, maintenanceRequestId: string) {
    const attachments = await this.prisma.maintenanceRequestAttachment.findMany({
      where: { organisationId, maintenanceRequestId },
      orderBy: { createdAt: 'asc' },
    });
    return Promise.all(
      attachments.map(async (a) => ({
        id: a.id,
        fileName: a.fileName,
        contentType: a.contentType,
        fileSize: a.fileSize,
        createdAt: a.createdAt,
        url: await presignGet(a.storageKey),
      })),
    );
  }

  /** Contractors relevant for inviting to quote on a maintenance request —
   * same shape and same ContractorEligibilityService call as
   * WorkOrdersService.listContractorEligibility, just resolved from a
   * maintenance request's own category instead of an existing work
   * order's, since at this point (before a round exists) there is no work
   * order to hang the lookup off yet. */
  async listContractorEligibilityForRequest(organisationId: string, maintenanceRequestId: string) {
    const request = await this.prisma.maintenanceRequest.findFirst({
      where: { id: maintenanceRequestId, organisationId },
      select: { category: true },
    });
    if (!request) {
      throw new NotFoundError('Maintenance request not found');
    }

    const contractors = await this.prisma.contractor.findMany({
      where: { organisationId, status: 'ACTIVE' },
      // M4 — tradeTypes/serviceArea included so the invite step can filter
      // this already-fetched eligible list client-side (no server-side
      // filter param needed; every eligible contractor for the category is
      // always returned, since filtering further than eligibility would
      // risk hiding someone genuinely eligible from a manager who just
      // wants to narrow the list visually).
      select: { id: true, name: true, companyName: true, email: true, tradeTypes: true, serviceArea: true },
      orderBy: { name: 'asc' },
    });

    const results = await Promise.all(
      contractors.map(async (contractor) => ({
        contractor,
        eligibility: await this.eligibility.evaluate(
          organisationId,
          contractor.id,
          request.category,
        ),
      })),
    );

    return { category: request.category, contractors: results };
  }

  /** Shared by the manager-initiated cancel() below and
   * cancelViaCommitteeDecision (M4, called exclusively by
   * CommitteeDecisionService once ALL_QUOTES_REJECTED resolves) — same
   * cascade, actorUserId null for the committee path mirrors every other
   * *ViaCommitteeDecision method's own null-actor convention. Cascades
   * every still-live quote in the round to REJECTED (M4 client
   * requirement: "record the rejection outcome," never leave a dangling
   * REQUESTED/SUBMITTED/UNDER_REVIEW quote once the round itself is
   * cancelled) while preserving every row and its history — no quote or
   * response is ever deleted.
   *
   * `blockedStatuses` differs per caller: a manager cancelling their own
   * round (cancel()) can never touch an already-AWARDED one — that round
   * already produced a work order through a decision the manager made
   * deliberately, and this generic action isn't the path to undo it.
   * cancelViaCommitteeDecision, however, is reached only once a committee
   * approval request already exists for the round's awarded quote — and
   * CommitteeApprovalRequestService.createRequest requires a governing
   * quote with a commercial amount, which for an RFQ round is only ever
   * true *after* award() has already moved it to AWARDED. So AWARDED is
   * the only status this method is ever actually invoked against in
   * practice; blocking it here would make REJECT_ALL_QUOTES a silent
   * no-op for every real committee-reviewed RFQ quote (caught by a live
   * integration test — see committee-approval.test.ts's "M4 — resolves
   * REJECT_ALL_QUOTES..." test, which failed against the original
   * DRAFT/OPEN-only guard). */
  private async cancelInternal(
    organisationId: string,
    actorUserId: string | null,
    quoteRoundId: string,
    reason: string | undefined,
    blockedStatuses: Array<'AWARDED' | 'CANCELLED'>,
  ) {
    const round = await this.getOwnedRound(organisationId, quoteRoundId);
    if (blockedStatuses.includes(round.status as 'AWARDED' | 'CANCELLED')) {
      throw new ConflictError(
        `Cannot cancel a round that is already ${round.status.toLowerCase()}`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.quoteRound.update({
        where: { id: quoteRoundId },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledReason: reason ?? undefined },
        include: roundInclude,
      });

      await tx.contractorQuote.updateMany({
        where: { quoteRoundId, status: { in: ['REQUESTED', 'SUBMITTED', 'UNDER_REVIEW'] } },
        data: { status: 'REJECTED', rejectedAt: new Date() },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: round.propertyId,
        spaceId: round.spaceId,
        actorUserId,
        eventType: 'QUOTE_ROUND_CANCELLED',
        entityType: 'QuoteRound',
        entityId: round.id,
        title: `Quote round cancelled: ${round.title}`,
        description: reason ?? undefined,
      });

      return updated;
    });
  }

  async cancel(organisationId: string, actorUserId: string, quoteRoundId: string, reason?: string) {
    return this.cancelInternal(organisationId, actorUserId, quoteRoundId, reason, [
      'AWARDED',
      'CANCELLED',
    ]);
  }

  /**
   * The rejection counterpart wired into CommitteeDecisionService's
   * ALL_QUOTES_REJECTED dispatch (M4 §8/design doc §3) — resolves to
   * whichever round is currently active (DRAFT/OPEN/AWARDED) for this
   * maintenance request, since the committee decision is recorded against
   * the maintenance request's committee history, not a specific round id.
   * Unlike the manager-facing cancel(), AWARDED is not blocked here — see
   * cancelInternal's own doc comment for why that status is in fact the
   * only one this path is ever reached against in real use.
   */
  async cancelViaCommitteeDecision(
    organisationId: string,
    maintenanceRequestId: string,
    reason: string,
  ) {
    const round = await this.prisma.quoteRound.findFirst({
      where: { organisationId, maintenanceRequestId, status: { in: ['DRAFT', 'OPEN', 'AWARDED'] } },
    });
    if (!round) {
      // Should not happen — a REJECT_ALL_QUOTES decision only ever exists
      // for a pack built from an active round. Silent no-op rather than
      // throwing, since the committee request itself has already resolved
      // (mirrors QuotesService.rejectViaCommitteeDecision's own "pack with
      // no governing quote" no-op precedent).
      return null;
    }
    return this.cancelInternal(organisationId, null, round.id, reason, ['CANCELLED']);
  }

  /**
   * M4 §8 — "allow an authorised manager to initiate a new quotation
   * round" after all quotations were rejected. Reuses create()'s own
   * contractor-invitation path in full (fresh ContractorEligibilityService
   * re-check, no stale compliance state carried over) rather than
   * duplicating it — the only new behaviour is copying the prior round's
   * scope fields and linking followUpOfRoundId for traceability. The new
   * round never inherits any approval: it is a brand-new QuoteRound row
   * with its own fresh quotes, exactly like any other create() call.
   */
  async createFollowUpRound(
    organisationId: string,
    actorUserId: string,
    previousRoundId: string,
    contractorIds: string[],
  ) {
    const previousRound = await this.getOwnedRound(organisationId, previousRoundId);
    if (previousRound.status !== 'CANCELLED') {
      throw new ConflictError('A new quotation round can only follow on from a cancelled round');
    }

    const currencyCode = previousRound.currencyCode;
    const round = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM maintenance_requests WHERE id = ${previousRound.maintenanceRequestId} FOR UPDATE`;
      // M8 rehearsal fix D-06 — no new round on a rejected/cancelled/closed job.
      assertRequestOpenForWork(
        await tx.maintenanceRequest.findUniqueOrThrow({
          where: { id: previousRound.maintenanceRequestId },
          select: { status: true },
        }),
      );

      const existingRound = await tx.quoteRound.findFirst({
        where: { maintenanceRequestId: previousRound.maintenanceRequestId, status: { in: ['DRAFT', 'OPEN'] } },
      });
      if (existingRound) {
        throw new ConflictError('This maintenance request already has an active quote round');
      }

      const created = await withPublicReference('RFQ', (publicReference) =>
        tx.quoteRound.create({
          data: {
            organisationId,
            publicReference,
            propertyId: previousRound.propertyId,
            spaceId: previousRound.spaceId,
            maintenanceRequestId: previousRound.maintenanceRequestId,
            category: previousRound.category,
            title: previousRound.title,
            scopeDescription: previousRound.scopeDescription,
            priority: previousRound.priority,
            accessInstructions: previousRound.accessInstructions,
            desiredStartAt: previousRound.desiredStartAt,
            dueAt: previousRound.dueAt,
            currencyCode,
            status: 'OPEN',
            createdByUserId: actorUserId,
            followUpOfRoundId: previousRound.id,
          },
          include: roundInclude,
        }),
      );

      await recordActivity(tx, {
        organisationId,
        propertyId: previousRound.propertyId,
        spaceId: previousRound.spaceId,
        actorUserId,
        eventType: 'QUOTE_ROUND_FOLLOW_UP_CREATED',
        entityType: 'QuoteRound',
        entityId: created.id,
        title: `New quotation round started: ${created.title}`,
        description: `Follows on from cancelled round ${previousRound.publicReference}`,
      });

      return created;
    });

    return this.inviteContractors(organisationId, actorUserId, round.id, contractorIds);
  }

  /** M4 §3 — resends the identical RFQ email (same token, never reissued)
   * to a still-pending invitation, stamping lastReminderSentAt so a
   * manager can't accidentally spam a contractor. 24h cooldown mirrors
   * the existing standing caution elsewhere in this codebase against
   * repeated notifications (e.g. the committee OTP resend path). */
  private static readonly REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;

  async sendReminder(organisationId: string, actorUserId: string, invitationId: string) {
    const invitation = await this.prisma.quoteRoundInvitation.findFirst({
      where: { id: invitationId, organisationId },
      include: { contractor: true, quote: true, quoteRound: { include: roundInclude } },
    });
    if (!invitation) {
      throw new NotFoundError('Invitation not found');
    }
    if (invitation.quote.status !== 'REQUESTED') {
      throw new ConflictError('There is nothing to remind this contractor about');
    }
    if (invitation.revokedAt) {
      throw new ConflictError('This invitation has been revoked');
    }
    if (
      invitation.lastReminderSentAt &&
      Date.now() - invitation.lastReminderSentAt.getTime() < QuoteRoundsService.REMINDER_COOLDOWN_MS
    ) {
      throw new ConflictError('A reminder was already sent to this contractor recently — try again later');
    }

    // The raw RFQ token is never stored — only its hash — and is not
    // reissued here (see QuoteRoundInvitation's own doc comment on why the
    // token is long-lived). A reminder can therefore only ever resend the
    // response link if the organisation keeps the original raw token
    // recoverable, which it deliberately does not; instead, the reminder
    // email links to the same response URL the contractor would construct
    // from their own original invitation email. Since WaslProp never
    // stores the raw token after issuing it, the reminder email must ask
    // the contractor to use their original link rather than embedding a
    // fresh one — the eventual production implementation point to
    // revisit, see architecture design doc's outstanding-decisions
    // section. For now, resend the existing contractor-facing notification
    // and record the touch so the cooldown guard has something to enforce.
    await this.prisma.quoteRoundInvitation.update({
      where: { id: invitationId },
      data: { lastReminderSentAt: new Date() },
    });

    await recordActivity(this.prisma, {
      organisationId,
      propertyId: invitation.quoteRound.propertyId,
      spaceId: invitation.quoteRound.spaceId,
      actorUserId,
      eventType: 'QUOTE_ROUND_REMINDER_SENT',
      entityType: 'QuoteRound',
      entityId: invitation.quoteRoundId,
      title: `Reminder sent to ${invitation.contractor.name}`,
      description: invitation.quoteRound.title,
    });

    try {
      await emailService.send({
        to: invitation.contractor.email,
        subject: `Reminder: quotation requested for ${invitation.quoteRound.title}`,
        html: `<p>This is a reminder that a quotation was requested from you for <strong>${invitation.quoteRound.title}</strong>. Please respond using the link in our original invitation email.</p>`,
        text: `Reminder: a quotation was requested from you for ${invitation.quoteRound.title}. Please respond using the link in our original invitation email.`,
      });
    } catch (error) {
      logger.error({ err: error }, 'Failed to send RFQ reminder email');
    }

    return invitation;
  }

  /** M4 §5 — the manager's own editable comparison commentary, kept
   * entirely separate from the original contractor quotations (never
   * touches any ContractorQuote row). Reused, not duplicated, as the
   * pre-fill for the existing CommitteeApprovalPanel "manager notes"
   * field at submission time. */
  async updateComparisonNotes(
    organisationId: string,
    actorUserId: string,
    quoteRoundId: string,
    comparisonNotes: string,
  ) {
    await this.getOwnedRound(organisationId, quoteRoundId);
    return this.prisma.quoteRound.update({
      where: { id: quoteRoundId },
      data: {
        comparisonNotes,
        comparisonNotesUpdatedAt: new Date(),
        comparisonNotesUpdatedByUserId: actorUserId,
      },
      include: roundInclude,
    });
  }

  /**
   * The critical enforcement point: selecting a quote re-evaluates the
   * contractor's compliance right now, never trusting whatever their
   * status was when they submitted — a contractor genuinely eligible on
   * Monday can be genuinely ineligible by Friday (an insurance policy
   * lapsed), and this is the last moment WaslProp can catch that before
   * real authorised work exists. A BLOCK_ASSIGNMENT failure stops the
   * award outright, with the exact same structured reasons Work Order
   * assignment already returns — this is the same
   * ContractorEligibilityService call, not a second implementation of the
   * same rule.
   */
  async award(
    organisationId: string,
    actorUserId: string,
    quoteRoundId: string,
    quoteId: string,
    note?: string,
  ) {
    const round = await this.getOwnedRound(organisationId, quoteRoundId);
    if (round.status !== 'OPEN') {
      throw new ConflictError(`Cannot award a ${round.status.toLowerCase()} round`);
    }
    const invitation = round.invitations.find((i) => i.quoteId === quoteId);
    if (!invitation) {
      throw new NotFoundError('Quote not found in this round');
    }
    const quote = invitation.quote;
    if (quote.status !== 'SUBMITTED') {
      throw new ConflictError(`Cannot award a quote in ${quote.status} status`);
    }
    if (quote.amount == null) {
      throw new ConflictError('This quote has no amount');
    }
    // M8 rehearsal fix D-06 — rejecting a job leaves an open round in
    // place; awarding it must not create a work order on that job.
    assertRequestOpenForWork(
      await this.prisma.maintenanceRequest.findUniqueOrThrow({
        where: { id: round.maintenanceRequestId },
        select: { status: true },
      }),
    );

    const eligibility = await this.eligibility.evaluate(
      organisationId,
      quote.contractorId,
      round.category,
    );
    if (!eligibility.eligible) {
      throw new ForbiddenError(
        `${invitation.contractor.name} is not eligible for this work`,
        eligibility,
      );
    }

    // Award is the moment this quote actually becomes the selected
    // commercial commitment — exactly the point QuotesService.create
    // resolves it for Direct Work at, so this is the RFQ path's one
    // resolution point (receiving quotes during comparison never resolves
    // or starts anything — see QuotesService.submit). Uses the same
    // policy-context resolver as Direct Work (chokepoint #1/#4) so a
    // committee approval requirement is detected here too, per the M3
    // design doc §10 chokepoint #2.
    const resolution = await this.resolveRfqAwardApprovalRequirement(
      organisationId,
      round.propertyId,
      round.maintenanceRequestId,
      quote.amount.toString(),
      quote.currencyCode,
    );

    // A concurrent second award attempt on the same round must never
    // produce two winners — the round's own status transition
    // (OPEN -> AWARDED) inside this same transaction, guarded by the
    // OPEN check re-applied against the database row, is what prevents
    // that: Postgres serialises the two UPDATE ... WHERE status = 'OPEN'
    // statements, and the loser affects zero rows.
    const result = await this.prisma.$transaction(async (tx) => {
      const roundUpdateResult = await tx.quoteRound.updateMany({
        where: { id: round.id, status: 'OPEN' },
        data: { status: 'AWARDED', awardedQuoteId: quote.id, awardedAt: new Date() },
      });
      if (roundUpdateResult.count === 0) {
        throw new ConflictError('This round has already been awarded');
      }

      const workOrder = await withPublicReference('WO', (publicReference) =>
        tx.workOrder.create({
          data: {
            organisationId,
            publicReference,
            propertyId: round.propertyId,
            spaceId: round.spaceId,
            maintenanceRequestId: round.maintenanceRequestId,
            title: round.title,
            description: round.scopeDescription,
            priority: round.priority,
            status: 'DRAFT',
            createdByUserId: actorUserId,
            currencyCode: quote.currencyCode,
            estimatedCost: quote.amount,
            contractorId: quote.contractorId,
            selectedQuoteId: quote.id,
            quoteRoundId: round.id,
          },
        }),
      );

      const awardedQuote = await tx.contractorQuote.update({
        where: { id: quote.id },
        data: {
          workOrderId: workOrder.id,
          selectedAt: new Date(),
          selectedByUserId: actorUserId,
          description: note ? `${quote.description ?? ''}\n\n${note}`.trim() : quote.description,
          workflowMode: resolution.workflowMode ?? undefined,
          requiredWorkflowMode: resolution.workflowMode,
          approvalPolicySnapshot: resolution as unknown as Prisma.InputJsonValue,
        },
        include: { contractor: { select: { id: true, name: true, email: true } } },
      });

      const losingQuoteIds = round.invitations
        .map((i) => i.quoteId)
        .filter((id) => id !== quote.id);
      if (losingQuoteIds.length > 0) {
        await tx.contractorQuote.updateMany({
          where: { id: { in: losingQuoteIds }, status: 'SUBMITTED' },
          data: { status: 'NOT_SELECTED' },
        });
      }

      await recordActivity(tx, {
        organisationId,
        propertyId: round.propertyId,
        spaceId: round.spaceId,
        actorUserId,
        eventType: 'QUOTE_SELECTED',
        entityType: 'ContractorQuote',
        entityId: quote.id,
        title: `Quote selected: ${invitation.contractor.name}`,
        description: `${quote.amount} ${quote.currencyCode} · ${round.title}`,
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: round.propertyId,
        spaceId: round.spaceId,
        actorUserId,
        eventType: 'WORK_ORDER_AUTHORISED',
        entityType: 'WorkOrder',
        entityId: workOrder.id,
        title: `Work order authorised: ${workOrder.title}`,
        description: `${invitation.contractor.name} · ${quote.amount} ${quote.currencyCode}`,
      });

      await notifyOrgStaff(
        tx,
        organisationId,
        {
          title: `Work order authorised for ${round.title}`,
          body: `${invitation.contractor.name} · ${quote.amount} ${quote.currencyCode}`,
          entityType: 'WorkOrder',
          entityId: workOrder.id,
        },
        { excludeUserId: actorUserId },
      );

      return { workOrder, quote: awardedQuote };
    });

    // Best-effort contractor notifications — never block the award itself.
    const organisation = await this.prisma.organisation.findUniqueOrThrow({
      where: { id: organisationId },
      select: { name: true },
    });
    await this.notifyAwardOutcome(organisation.name, round, quote.id, result.quote.contractor);

    return result;
  }

  private async notifyAwardOutcome(
    organisationName: string,
    round: Awaited<ReturnType<typeof this.getOwnedRound>>,
    winningQuoteId: string,
    winner: { name: string; email: string },
  ) {
    const send = async (contractor: { name: string; email: string }, awarded: boolean) => {
      const { subject, html, text } = renderRfqAwardedEmail({
        contractorName: contractor.name,
        organisationName,
        title: round.title,
        awarded,
      });
      try {
        await emailService.send({ to: contractor.email, subject, html, text });
      } catch (error) {
        logger.error({ err: error }, 'Failed to send award-outcome email');
      }
    };

    await send(winner, true);
    for (const invitation of round.invitations) {
      if (invitation.quoteId === winningQuoteId) continue;
      if (invitation.quote.status !== 'SUBMITTED' && invitation.quote.status !== 'NOT_SELECTED') {
        continue;
      }
      await send(invitation.contractor, false);
    }
  }

  // --- Public (token-based) contractor response ---

  /** M4 — made accessible beyond this file so QuoteClarificationService's
   * public reply() path can resolve the same token without a second
   * lookup implementation or a new token type. */
  async getInvitationByRawToken(rawToken: string) {
    const tokenHash = hashRfqToken(rawToken);
    const invitation = await this.prisma.quoteRoundInvitation.findUnique({
      where: { tokenHash },
      include: {
        quoteRound: { include: roundInclude },
        contractor: { select: { id: true, name: true, companyName: true, email: true } },
        quote: true,
      },
    });
    if (!invitation || invitation.revokedAt) {
      throw new NotFoundError('This link is invalid or has been revoked');
    }
    if (invitation.tokenExpiresAt.getTime() < Date.now()) {
      throw new NotFoundError('This link has expired');
    }
    return invitation;
  }

  /** Everything the public response page needs — deliberately minimal:
   * the scope this contractor was actually asked to quote, their own
   * quote's current state, and nothing about any other invited
   * contractor. */
  async getPublicInvitation(rawToken: string) {
    const invitation = await this.getInvitationByRawToken(rawToken);
    const round = invitation.quoteRound;
    const [organisation, attachments] = await Promise.all([
      this.prisma.organisation.findUniqueOrThrow({
        where: { id: round.organisationId },
        select: { name: true },
      }),
      this.getRequestAttachments(round.organisationId, round.maintenanceRequestId),
    ]);
    return {
      organisationName: organisation.name,
      round: {
        id: round.id,
        title: round.title,
        scopeDescription: round.scopeDescription,
        category: round.category,
        priority: round.priority,
        accessInstructions: round.accessInstructions,
        desiredStartAt: round.desiredStartAt,
        dueAt: round.dueAt,
        currencyCode: round.currencyCode,
        status: round.status,
        property: round.property,
        space: round.space,
        attachments,
      },
      contractor: invitation.contractor,
      quote: invitation.quote,
    };
  }

  async publicSubmit(rawToken: string, input: RfqPublicSubmitInput) {
    const invitation = await this.getInvitationByRawToken(rawToken);
    if (invitation.quoteRound.status !== 'OPEN') {
      throw new ConflictError('This request is no longer accepting quotes');
    }
    const updated = await this.quotesService.submit(
      invitation.organisationId,
      null,
      invitation.quoteId,
      input,
    );
    await this.prisma.contractorQuote.update({
      where: { id: invitation.quoteId },
      data: { source: 'CONTRACTOR_PORTAL' },
    });
    return updated;
  }

  async publicDecline(rawToken: string) {
    const invitation = await this.getInvitationByRawToken(rawToken);
    if (invitation.quoteRound.status !== 'OPEN') {
      throw new ConflictError('This request is no longer accepting responses');
    }
    return this.quotesService.decline(invitation.organisationId, null, invitation.quoteId);
  }

  async presignPublicAttachment(rawToken: string, input: PresignQuoteAttachmentInput) {
    const invitation = await this.getInvitationByRawToken(rawToken);
    const maxBytes = env.QUOTE_ATTACHMENT_MAX_SIZE_MB * 1024 * 1024;
    if (input.fileSize > maxBytes) {
      throw new ConflictError(
        `The document must be ${env.QUOTE_ATTACHMENT_MAX_SIZE_MB} MB or smaller`,
      );
    }
    await this.assertAttachmentCountWithinLimit(invitation.organisationId, invitation.quoteId, 1);
    const extension = ATTACHMENT_EXTENSION[input.contentType];
    const storageKey = `organisations/${invitation.organisationId}/quotes/${invitation.quoteId}/${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`;
    const uploadUrl = await presignPut(storageKey, input.contentType);
    return {
      storageKey,
      uploadUrl,
      fileName: input.fileName,
      contentType: input.contentType,
      documentType: input.documentType,
    };
  }

  async registerPublicAttachment(rawToken: string, input: RegisterQuoteAttachmentInput) {
    const invitation = await this.getInvitationByRawToken(rawToken);
    const prefix = `organisations/${invitation.organisationId}/quotes/${invitation.quoteId}/`;
    if (!input.storageKey.startsWith(prefix)) {
      throw new ForbiddenError('This document was not issued for this quote');
    }
    return this.prisma.contractorQuoteAttachment.create({
      data: {
        organisationId: invitation.organisationId,
        contractorQuoteId: invitation.quoteId,
        storageKey: input.storageKey,
        fileName: input.fileName,
        contentType: input.contentType,
        fileSize: input.fileSize,
        documentType: input.documentType,
      },
    });
  }

  private async getManageableOwnedQuote(organisationId: string, quoteId: string) {
    const quote = await this.prisma.contractorQuote.findFirst({
      where: { id: quoteId, organisationId },
      select: {
        id: true,
        status: true,
        workOrderId: true,
        workOrder: { select: { maintenanceRequestId: true } },
      },
    });
    if (!quote) throw new NotFoundError('Quote not found');
    if (ATTACHMENT_MANAGEABLE_BLOCKED_STATUSES.has(quote.status)) {
      throw new ConflictError(
        `Cannot change documents on a quote in ${quote.status} status — its historical record is frozen`,
      );
    }
    return quote;
  }

  private async assertAttachmentCountWithinLimit(
    organisationId: string,
    quoteId: string,
    addingCount: number,
  ) {
    const activeCount = await this.prisma.contractorQuoteAttachment.count({
      where: { organisationId, contractorQuoteId: quoteId, status: 'ACTIVE' },
    });
    if (activeCount + addingCount > env.QUOTE_ATTACHMENT_MAX_FILES) {
      throw new ConflictError(
        `A quote can have at most ${env.QUOTE_ATTACHMENT_MAX_FILES} documents attached`,
      );
    }
  }

  /** Authenticated (manager) counterpart of presignPublicAttachment — used
   * when staff attach a document to a manually-recorded quote. */
  async presignAttachment(
    organisationId: string,
    quoteId: string,
    input: PresignQuoteAttachmentInput,
  ) {
    await this.getManageableOwnedQuote(organisationId, quoteId);
    await this.assertAttachmentCountWithinLimit(organisationId, quoteId, 1);
    const maxBytes = env.QUOTE_ATTACHMENT_MAX_SIZE_MB * 1024 * 1024;
    if (input.fileSize > maxBytes) {
      throw new ConflictError(
        `The document must be ${env.QUOTE_ATTACHMENT_MAX_SIZE_MB} MB or smaller`,
      );
    }
    const extension = ATTACHMENT_EXTENSION[input.contentType];
    const storageKey = `organisations/${organisationId}/quotes/${quoteId}/${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`;
    const uploadUrl = await presignPut(storageKey, input.contentType);
    return {
      storageKey,
      uploadUrl,
      fileName: input.fileName,
      contentType: input.contentType,
      documentType: input.documentType,
    };
  }

  async registerAttachment(
    organisationId: string,
    actorUserId: string,
    quoteId: string,
    input: RegisterQuoteAttachmentInput,
  ) {
    await this.getManageableOwnedQuote(organisationId, quoteId);
    await this.assertAttachmentCountWithinLimit(organisationId, quoteId, 1);
    const prefix = `organisations/${organisationId}/quotes/${quoteId}/`;
    if (!input.storageKey.startsWith(prefix)) {
      throw new ForbiddenError('This document was not issued for this quote');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const attachment = await tx.contractorQuoteAttachment.create({
        data: {
          organisationId,
          contractorQuoteId: quoteId,
          uploadedByUserId: actorUserId,
          storageKey: input.storageKey,
          fileName: input.fileName,
          contentType: input.contentType,
          fileSize: input.fileSize,
          documentType: input.documentType,
        },
      });

      await recordActivity(tx, {
        organisationId,
        actorUserId,
        eventType: 'QUOTE_ATTACHMENTS_ADDED',
        entityType: 'ContractorQuote',
        entityId: quoteId,
        title: `Document attached to quote: ${attachment.fileName}`,
        metadata: { attachmentId: attachment.id },
      });

      return attachment;
    });

    return created;
  }

  async listAttachments(organisationId: string, quoteId: string) {
    const quote = await this.prisma.contractorQuote.findFirst({
      where: { id: quoteId, organisationId },
    });
    if (!quote) throw new NotFoundError('Quote not found');
    const attachments = await this.prisma.contractorQuoteAttachment.findMany({
      where: { contractorQuoteId: quoteId, status: 'ACTIVE' },
      // M5 §6 — extraction id/status only, never extracted field VALUES
      // (an AI-interpreted/not-yet-human-confirmed figure has no place in
      // a list response) — the frontend uses this to show "Analyse" vs.
      // the current extraction's lifecycle state per document.
      include: { extraction: { select: { id: true, status: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return Promise.all(
      attachments.map(async (a) => ({
        id: a.id,
        fileName: a.fileName,
        contentType: a.contentType,
        fileSize: a.fileSize,
        documentType: a.documentType,
        uploadedByUserId: a.uploadedByUserId,
        replacesAttachmentId: a.replacesAttachmentId,
        createdAt: a.createdAt,
        url: await presignGet(a.storageKey),
        extractionId: a.extraction?.id ?? null,
        extractionStatus: a.extraction?.status ?? null,
      })),
    );
  }

  private async getOwnedActiveAttachment(organisationId: string, quoteId: string, attachmentId: string) {
    const attachment = await this.prisma.contractorQuoteAttachment.findFirst({
      where: { id: attachmentId, organisationId, contractorQuoteId: quoteId, status: 'ACTIVE' },
    });
    if (!attachment) throw new NotFoundError('Attachment not found');
    return attachment;
  }

  async replaceAttachment(
    organisationId: string,
    actorUserId: string,
    quoteId: string,
    attachmentId: string,
    input: ReplaceQuoteAttachmentInput,
  ) {
    const quote = await this.getManageableOwnedQuote(organisationId, quoteId);
    const existing = await this.getOwnedActiveAttachment(organisationId, quoteId, attachmentId);
    const prefix = `organisations/${organisationId}/quotes/${quoteId}/`;
    if (!input.storageKey.startsWith(prefix)) {
      throw new ForbiddenError('This document was not issued for this quote');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.contractorQuoteAttachment.update({
        where: { id: existing.id },
        data: { status: 'REMOVED', removedAt: new Date(), removedByUserId: actorUserId },
      });
      // M5 §4 — the replaced attachment's own extraction (if any) is now
      // historical, never the active one for this quote.
      await supersedeExtractionIfExists(tx, existing.id);

      const attachment = await tx.contractorQuoteAttachment.create({
        data: {
          organisationId,
          contractorQuoteId: quoteId,
          uploadedByUserId: actorUserId,
          storageKey: input.storageKey,
          fileName: input.fileName,
          contentType: input.contentType,
          fileSize: input.fileSize,
          documentType: input.documentType,
          replacesAttachmentId: existing.id,
        },
      });

      await recordActivity(tx, {
        organisationId,
        actorUserId,
        eventType: 'QUOTE_ATTACHMENT_REPLACED',
        entityType: 'ContractorQuote',
        entityId: quoteId,
        title: `Document replaced on quote: ${existing.fileName} → ${attachment.fileName}`,
        metadata: { previousAttachmentId: existing.id, newAttachmentId: attachment.id },
      });

      return attachment;
    });

    await invalidatePendingApprovalIfGoverning(this.prisma, organisationId, actorUserId, quote);
    if (quote.workOrder?.maintenanceRequestId) {
      await markComparisonsStaleForMaintenanceRequest(this.prisma, quote.workOrder.maintenanceRequestId);
    }

    return created;
  }

  async removeAttachment(
    organisationId: string,
    actorUserId: string,
    quoteId: string,
    attachmentId: string,
    input: RemoveQuoteAttachmentInput,
  ) {
    const quote = await this.getManageableOwnedQuote(organisationId, quoteId);
    const existing = await this.getOwnedActiveAttachment(organisationId, quoteId, attachmentId);

    const updated = await this.prisma.$transaction(async (tx) => {
      const attachment = await tx.contractorQuoteAttachment.update({
        where: { id: existing.id },
        data: { status: 'REMOVED', removedAt: new Date(), removedByUserId: actorUserId },
      });
      await supersedeExtractionIfExists(tx, existing.id);

      await recordActivity(tx, {
        organisationId,
        actorUserId,
        eventType: 'QUOTE_ATTACHMENT_REMOVED',
        entityType: 'ContractorQuote',
        entityId: quoteId,
        title: `Document removed from quote: ${existing.fileName}`,
        description: input.reason ?? null,
        metadata: { attachmentId: existing.id },
      });

      return attachment;
    });

    await invalidatePendingApprovalIfGoverning(this.prisma, organisationId, actorUserId, quote);
    if (quote.workOrder?.maintenanceRequestId) {
      await markComparisonsStaleForMaintenanceRequest(this.prisma, quote.workOrder.maintenanceRequestId);
    }

    return updated;
  }
}
