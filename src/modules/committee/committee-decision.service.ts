import type { CommitteeApprovalOutcome, CommitteeDecisionType, PrismaClient } from '@prisma/client';
import { ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { isMembershipCurrentlyEffective } from '../authorization/authorization.service.js';
import { QuotesService } from '../quotes/quotes.service.js';
import { WorkOrderVariationsService } from '../work-orders/work-order-variations.service.js';
import type { RecordCommitteeDecisionInput } from './committee.schemas.js';

interface ResolvedOutcome {
  status: 'APPROVED' | 'REJECTED';
  outcome: CommitteeApprovalOutcome;
  approvedQuoteId?: string;
  approvedVariationId?: string;
}

const QUOTE_DECISION_TYPES: CommitteeDecisionType[] = ['APPROVE_QUOTE', 'REJECT_ALL_QUOTES', 'REJECT_JOB'];
const VARIATION_DECISION_TYPES: CommitteeDecisionType[] = ['APPROVE_VARIATION', 'REJECT_VARIATION'];

/**
 * M3 — the row-locked tallying primitive (design doc §7.2/§7.3/§6.4).
 * Every decision this records is re-verified live against the caller's
 * CURRENT PropertyContact + PropertyMembership (never a client-supplied
 * membership id, and never the eligible-approver snapshot's membership row
 * taken at face value) before being counted, closing the "a member whose
 * committee authority lapsed mid-review still gets to decide" gap §6.4
 * flags. Tallying is independent per target (APPROVE_QUOTE grouped by
 * approvedQuoteId; REJECT_ALL_QUOTES/REJECT_JOB each tallied on their own;
 * ABSTAIN consumes the one-decision-per-member slot but contributes to no
 * tally) — see §7.2. Expiry is checked lazily on read, never via a
 * scheduler (§7.4).
 */
export class CommitteeDecisionService {
  private readonly quotes: QuotesService;
  private readonly variations: WorkOrderVariationsService;

  constructor(private readonly prisma: PrismaClient) {
    this.quotes = new QuotesService(prisma);
    this.variations = new WorkOrderVariationsService(prisma);
  }

  /**
   * M3 design doc §9.3 — called identically by the authenticated portal
   * (`propertyContactId` from the session) and, after
   * CommitteeExternalAccessService has independently verified-and-consumed
   * the caller's OTP in its own prior transaction, by the external token
   * route (`propertyContactId` from the token's own membership) — "use the
   * same server-side decision service for authenticated portal actions and
   * external link actions" is satisfied by construction, not by parallel
   * reimplementation.
   */
  async recordDecision(
    organisationId: string,
    propertyContactId: string,
    requestId: string,
    input: RecordCommitteeDecisionInput,
    channel: 'PORTAL' | 'EXTERNAL_LINK',
  ) {
    const { decision, resolved, createdByUserId, governingQuoteId, governingVariationId } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "committee_approval_requests" WHERE id = ${requestId} FOR UPDATE`;

      const request = await tx.committeeApprovalRequest.findFirst({
        where: { id: requestId, organisationId },
        include: { eligibleApprovers: true, decisions: true, submissionPack: true },
      });
      if (!request) throw new NotFoundError('Committee approval request not found');

      let status = request.status;
      if (status === 'PENDING' && request.expiresAt && request.expiresAt.getTime() < Date.now()) {
        await tx.committeeApprovalRequest.update({
          where: { id: requestId },
          data: { status: 'EXPIRED', outcome: 'EXPIRED_NO_QUORUM', decidedAt: new Date() },
        });
        await tx.committeeApprovalToken.updateMany({
          where: { requestId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        status = 'EXPIRED';
      }
      if (status !== 'PENDING') {
        throw new ConflictError(`This committee approval request is already ${status.toLowerCase()}`);
      }

      const membership = await tx.propertyMembership.findFirst({
        where: {
          organisationId,
          propertyId: request.propertyId,
          contactId: propertyContactId,
          role: 'COMMITTEE_MEMBER',
        },
      });
      if (!membership || !isMembershipCurrentlyEffective(membership)) {
        throw new ForbiddenError('Your committee authority on this property is not currently effective');
      }

      const isEligible = request.eligibleApprovers.some(
        (e) => e.propertyMembershipId === membership.id,
      );
      if (!isEligible) {
        throw new ForbiddenError('You were not an eligible approver when this request was opened');
      }

      const alreadyDecided = request.decisions.some(
        (d) => d.propertyMembershipId === membership.id,
      );
      if (alreadyDecided) {
        throw new ConflictError('You have already cast a decision on this request');
      }

      // M3 chokepoint #3 — a request's subject (quote vs variation) is
      // fixed for its whole lineage by its submission pack (see
      // CommitteeSubmissionPack.variationId's own doc comment); a decision
      // type for the wrong subject is rejected here rather than silently
      // accepted into a tally bucket nothing will ever resolve.
      const isVariationSubject = request.submissionPack.variationId !== null;
      if (isVariationSubject && QUOTE_DECISION_TYPES.includes(input.decisionType)) {
        throw new ConflictError(
          'This request concerns a work order variation — use a variation decision type',
        );
      }
      if (!isVariationSubject && VARIATION_DECISION_TYPES.includes(input.decisionType)) {
        throw new ConflictError('This request concerns a quote — use a quote decision type');
      }
      if (
        input.decisionType === 'APPROVE_VARIATION' &&
        input.approvedVariationId !== request.submissionPack.variationId
      ) {
        throw new ConflictError(
          'approvedVariationId does not match the variation under review for this request',
        );
      }

      const decision = await tx.committeeDecision.create({
        data: {
          requestId,
          propertyMembershipId: membership.id,
          decisionType: input.decisionType,
          approvedQuoteId: input.decisionType === 'APPROVE_QUOTE' ? input.approvedQuoteId : null,
          approvedVariationId:
            input.decisionType === 'APPROVE_VARIATION' ? input.approvedVariationId : null,
          rejectionReason:
            input.decisionType === 'REJECT_JOB' || input.decisionType === 'REJECT_VARIATION'
              ? input.rejectionReason
              : null,
          conflictOfInterest: input.conflictOfInterest,
          comment: input.comment ?? null,
          channel,
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: request.propertyId,
        actorUserId: null,
        eventType: 'COMMITTEE_DECISION_RECORDED',
        entityType: 'CommitteeApprovalRequest',
        entityId: requestId,
        title: `Committee decision recorded (${input.decisionType})`,
      });

      const allDecisions = [...request.decisions, decision];
      let resolved: ResolvedOutcome | null = null;

      if (input.decisionType === 'APPROVE_QUOTE') {
        const count = allDecisions.filter(
          (d) => d.decisionType === 'APPROVE_QUOTE' && d.approvedQuoteId === input.approvedQuoteId,
        ).length;
        if (count >= request.requiredApprovalCount) {
          resolved = {
            status: 'APPROVED',
            outcome: 'QUOTE_APPROVED',
            approvedQuoteId: input.approvedQuoteId,
          };
        }
      } else if (input.decisionType === 'REJECT_ALL_QUOTES') {
        const count = allDecisions.filter((d) => d.decisionType === 'REJECT_ALL_QUOTES').length;
        if (count >= request.requiredApprovalCount) {
          resolved = { status: 'REJECTED', outcome: 'ALL_QUOTES_REJECTED' };
        }
      } else if (input.decisionType === 'REJECT_JOB') {
        const count = allDecisions.filter((d) => d.decisionType === 'REJECT_JOB').length;
        if (count >= request.requiredApprovalCount) {
          resolved = { status: 'REJECTED', outcome: 'JOB_REJECTED' };
        }
      } else if (input.decisionType === 'APPROVE_VARIATION') {
        const count = allDecisions.filter(
          (d) =>
            d.decisionType === 'APPROVE_VARIATION' &&
            d.approvedVariationId === input.approvedVariationId,
        ).length;
        if (count >= request.requiredApprovalCount) {
          resolved = {
            status: 'APPROVED',
            outcome: 'VARIATION_APPROVED',
            approvedVariationId: input.approvedVariationId,
          };
        }
      } else if (input.decisionType === 'REJECT_VARIATION') {
        const count = allDecisions.filter((d) => d.decisionType === 'REJECT_VARIATION').length;
        if (count >= request.requiredApprovalCount) {
          resolved = { status: 'REJECTED', outcome: 'VARIATION_REJECTED' };
        }
      }

      if (resolved) {
        await tx.committeeApprovalRequest.update({
          where: { id: requestId },
          data: { status: resolved.status, outcome: resolved.outcome, decidedAt: new Date() },
        });
        // M3 design doc §9.6 — "the request itself resolves... any other
        // still-PENDING, not-yet-used tokens for the same already-resolved
        // request are revoked at that point too, since there is nothing
        // left to decide." The token belonging to the member who just cast
        // this very decision has already been consumed (otpVerifiedAt set,
        // otpCodeHash cleared) when decided via the external link, or never
        // existed when decided via the authenticated portal — either way,
        // this blanket revoke is safe to run unconditionally.
        await tx.committeeApprovalToken.updateMany({
          where: { requestId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await recordActivity(tx, {
          organisationId,
          propertyId: request.propertyId,
          actorUserId: null,
          eventType: 'COMMITTEE_APPROVAL_RESOLVED',
          entityType: 'CommitteeApprovalRequest',
          entityId: requestId,
          title: `Committee approval request resolved: ${resolved.outcome}`,
        });
      }

      return {
        decision,
        resolved,
        createdByUserId: request.createdByUserId,
        governingQuoteId: request.submissionPack.selectedQuoteId,
        governingVariationId: request.submissionPack.variationId,
      };
    });

    // Deliberately outside the row-locked transaction above, mirroring
    // QuotesService.approve()'s own existing pattern of applying the
    // approval in one transaction and running its release side effect in a
    // separate one afterward — approveViaCommitteeDecision/
    // rejectViaCommitteeDecision each open their own transaction
    // internally.
    //
    // The REJECTED branches check governingVariationId BEFORE
    // governingQuoteId deliberately: a variation-subject pack still
    // carries selectedQuoteId as read-only background context (see
    // CommitteeSubmissionPack's own doc comment), so checking
    // governingQuoteId first here would reject the ORIGINAL quote instead
    // of the variation under review whenever a variation request
    // resolves REJECTED — variationId set is what actually determines
    // this request's subject, never the mere presence of a quote id.
    if (resolved?.status === 'APPROVED' && resolved.approvedQuoteId) {
      await this.quotes.approveViaCommitteeDecision(
        organisationId,
        resolved.approvedQuoteId,
        createdByUserId,
      );
    } else if (resolved?.status === 'APPROVED' && resolved.approvedVariationId) {
      await this.variations.approveViaCommitteeDecision(
        organisationId,
        resolved.approvedVariationId,
        createdByUserId,
      );
    } else if (resolved?.status === 'REJECTED' && governingVariationId) {
      await this.variations.rejectViaCommitteeDecision(
        organisationId,
        governingVariationId,
        `Committee decision: ${resolved.outcome}`,
      );
    } else if (resolved?.status === 'REJECTED' && governingQuoteId) {
      // ALL_QUOTES_REJECTED/JOB_REJECTED have no single approvedQuoteId
      // target (design doc §7.2) — reject the submission pack's own
      // governing quote instead, so the Work Order's existing workflow
      // check reports an accurate rejected state (see
      // rejectViaCommitteeDecision's own doc comment). A pack with no
      // selectedQuoteId (should not happen — createRequest already
      // requires a governing quote to exist) is a silent no-op here rather
      // than throwing, since the request itself has already resolved.
      await this.quotes.rejectViaCommitteeDecision(
        organisationId,
        governingQuoteId,
        `Committee decision: ${resolved.outcome}`,
      );
    }

    return { decision, resolved };
  }
}
