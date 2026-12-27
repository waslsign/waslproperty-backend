import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { notifyUsers } from '../notifications/notifications.js';
import { effectiveMembershipWhere } from '../authorization/authorization.service.js';
import { ApprovalPolicyService } from '../approval-policy/approval-policy.service.js';
import { presignGet } from '../../lib/s3.js';
import { CommitteeExternalAccessService } from './committee-external-access.service.js';
import { CommitteeSubmissionPackService } from './committee-submission-pack.service.js';
import type { CreateCommitteeApprovalRequestInput } from './committee.schemas.js';

/**
 * M3 — the single manager-facing action that both prepares a submission
 * pack (CommitteeSubmissionPackService) and opens the approval request
 * against it (design doc §11.3). Re-calling this on a maintenance request
 * that already has a PENDING request is how a material change is
 * resubmitted (§7.5/§8.1): the prior request is marked SUPERSEDED inside
 * the same transaction as the new one's creation, and a fresh set of
 * eligible approvers is snapshotted — never carried over from the old
 * request, since membership may have changed in the meantime.
 *
 * Deliberately does NOT attempt automated material-vs-non-material change
 * classification (the design doc's §8.1 table) — that is a genuinely
 * separate diffing feature, not yet built. A manager who wants to resubmit
 * simply calls this endpoint again; there is no silent auto-resubmission.
 */
export class CommitteeApprovalRequestService {
  private readonly packs: CommitteeSubmissionPackService;
  private readonly approvalPolicy: ApprovalPolicyService;
  private readonly externalAccess: CommitteeExternalAccessService;

  constructor(private readonly prisma: PrismaClient) {
    this.packs = new CommitteeSubmissionPackService(prisma);
    this.approvalPolicy = new ApprovalPolicyService(prisma);
    this.externalAccess = new CommitteeExternalAccessService(prisma);
  }

  async createRequest(
    organisationId: string,
    actorUserId: string,
    maintenanceRequestId: string,
    input: CreateCommitteeApprovalRequestInput,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const { pack, request, workOrder, selectedQuoteId, budgetAvailabilitySnapshot } =
        await this.packs.preparePack(organisationId, actorUserId, maintenanceRequestId, input, tx);

      const governingQuote = workOrder.quotes.find((q) => q.id === selectedQuoteId) ?? null;
      if (!governingQuote || governingQuote.amount === null) {
        throw new ConflictError(
          'This job has no quote with a commercial amount yet — nothing for the committee to review',
        );
      }

      const governingAmount = governingQuote.amount;

      const budgetImpact =
        'noBudgetLineAllocated' in budgetAvailabilitySnapshot ||
        'noApprovedBudget' in budgetAvailabilitySnapshot
          ? null
          : {
              available: budgetAvailabilitySnapshot.available,
              wouldGoNegative: new Prisma.Decimal(budgetAvailabilitySnapshot.available)
                .minus(governingAmount.toString())
                .isNegative(),
            };

      const resolution = await this.approvalPolicy.resolveWithPolicyContext({
        organisationId,
        propertyId: request.propertyId,
        amount: governingAmount.toString(),
        currencyCode: governingQuote.currencyCode,
        procurementPath: request.procurementPath ?? 'DIRECT_WORK',
        isVariation: false,
        budgetImpact,
      });
      if (!resolution.committeeApprovalRequired) {
        throw new ConflictError('Committee approval is not required for this amount');
      }

      const eligible = await tx.propertyMembership.findMany({
        where: {
          organisationId,
          propertyId: request.propertyId,
          role: 'COMMITTEE_MEMBER',
          ...effectiveMembershipWhere(),
        },
        include: { contact: { select: { userId: true, email: true, firstName: true, lastName: true } } },
      });
      if (eligible.length === 0) {
        throw new ConflictError(
          'No currently-effective committee members exist on this property — add one before submitting for committee approval',
        );
      }

      const organisation = await tx.organisation.findUniqueOrThrow({
        where: { id: organisationId },
        select: { name: true },
      });

      const committeePolicy = await tx.committeeApprovalPolicy.findUnique({
        where: { propertyId: request.propertyId },
      });
      const expiresAt = new Date(
        Date.now() + (committeePolicy?.requestExpiryDays ?? 14) * 24 * 60 * 60 * 1000,
      );

      // M3 chokepoint #3 — scoped to a quote-subject pack (variationId:
      // null) so a resubmission here only ever supersedes a prior quote
      // request for this maintenance request, never an unrelated,
      // independently-lineaged variation request that happens to also be
      // PENDING for the same maintenanceRequestId (see
      // createVariationRequest's own identical scoping, mirrored the
      // other way).
      const existingPending = await tx.committeeApprovalRequest.findFirst({
        where: { maintenanceRequestId, status: 'PENDING', submissionPack: { variationId: null } },
      });

      const newRequest = await tx.committeeApprovalRequest.create({
        data: {
          organisationId,
          propertyId: request.propertyId,
          maintenanceRequestId,
          submissionPackId: pack.id,
          requiredApprovalCount: resolution.requiredApprovalCount ?? 1,
          approvalPolicySnapshot: resolution as unknown as Prisma.InputJsonValue,
          createdByUserId: actorUserId,
          expiresAt,
        },
      });

      await tx.committeeApprovalEligibleApprover.createMany({
        data: eligible.map((m) => ({ requestId: newRequest.id, propertyMembershipId: m.id })),
      });

      if (existingPending) {
        await tx.committeeApprovalRequest.update({
          where: { id: existingPending.id },
          data: {
            status: 'SUPERSEDED',
            outcome: 'SUPERSEDED_BY_MATERIAL_CHANGE',
            decidedAt: new Date(),
            supersededByRequestId: newRequest.id,
          },
        });
        await tx.committeeSubmissionPack.update({
          where: { id: existingPending.submissionPackId },
          data: { supersededByPackId: pack.id },
        });
        // M3 design doc §9.6 — "the submission pack is superseded — all
        // tokens for the superseded request are revoked together with it."
        await tx.committeeApprovalToken.updateMany({
          where: { requestId: existingPending.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await recordActivity(tx, {
          organisationId,
          propertyId: request.propertyId,
          actorUserId,
          eventType: 'COMMITTEE_APPROVAL_SUPERSEDED',
          entityType: 'CommitteeApprovalRequest',
          entityId: existingPending.id,
          title: `Committee approval request superseded by a resubmission (pack v${pack.version})`,
        });
      }

      await recordActivity(tx, {
        organisationId,
        propertyId: request.propertyId,
        actorUserId,
        eventType: 'COMMITTEE_APPROVAL_REQUESTED',
        entityType: 'CommitteeApprovalRequest',
        entityId: newRequest.id,
        title: `Committee approval requested: ${request.title}`,
        description: `${governingAmount.toString()} ${governingQuote.currencyCode} · requires ${newRequest.requiredApprovalCount} approval(s)`,
      });

      const notifiableUserIds = eligible
        .map((m) => m.contact.userId)
        .filter((id): id is string => id !== null);
      if (notifiableUserIds.length > 0) {
        await notifyUsers(
          tx,
          notifiableUserIds.map((userId) => ({
            organisationId,
            userId,
            title: `Committee approval requested: ${request.title}`,
            body: `${governingAmount.toString()} ${governingQuote.currencyCode} — your decision is needed`,
            entityType: 'CommitteeApprovalRequest',
            entityId: newRequest.id,
          })),
        );
      }

      // M3 design doc §9.2 step 1 — one external token per eligible member
      // with an email on file; the raw values are carried out of the
      // transaction below and emailed only once it has actually committed.
      const tokenRecipients = await this.externalAccess.issueTokensForRequest(
        tx,
        organisationId,
        newRequest.id,
        actorUserId,
        expiresAt,
        eligible,
      );

      return {
        newRequest,
        tokenRecipients,
        organisationName: organisation.name,
        propertyName: request.property.name,
        subjectLabel: request.title,
        amountLine: `${governingAmount.toString()} ${governingQuote.currencyCode} · requires ${newRequest.requiredApprovalCount} approval(s)`,
      };
    });

    await this.externalAccess.sendInvitationEmails(
      result.organisationName,
      result.propertyName,
      result.subjectLabel,
      result.amountLine,
      result.tokenRecipients,
    );
    return result.newRequest;
  }

  /**
   * M3 chokepoint #3 — the variation-subject counterpart of createRequest
   * above, reusing the exact same shared machinery (eligible-approver
   * snapshotting, expiry window, supersession, activity/notifications) —
   * only the pack preparation and the amount/budget-impact resolution
   * differ (prepareVariationPack / revisedTotalExpenditure, per
   * resolveVariationApprovalRequirement's identical reasoning in
   * WorkOrderVariationsService). Re-calling this for the SAME variationId
   * is how a material change to a still-PENDING variation request is
   * resubmitted — mirrors createRequest's own resubmission pattern.
   */
  async createVariationRequest(
    organisationId: string,
    actorUserId: string,
    variationId: string,
    input: CreateCommitteeApprovalRequestInput,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const { pack, variation, workOrder, maintenanceRequest, revisedTotalExpenditure, budgetAvailabilitySnapshot } =
        await this.packs.prepareVariationPack(organisationId, actorUserId, variationId, input, tx);

      const budgetImpact =
        'noBudgetLineAllocated' in budgetAvailabilitySnapshot ||
        'noApprovedBudget' in budgetAvailabilitySnapshot
          ? null
          : {
              available: budgetAvailabilitySnapshot.available,
              wouldGoNegative: new Prisma.Decimal(budgetAvailabilitySnapshot.available)
                .minus(revisedTotalExpenditure)
                .isNegative(),
            };

      const resolution = await this.approvalPolicy.resolveWithPolicyContext({
        organisationId,
        propertyId: workOrder.propertyId,
        amount: revisedTotalExpenditure.abs().toString(),
        currencyCode: variation.currencyCode,
        procurementPath: maintenanceRequest.procurementPath ?? 'DIRECT_WORK',
        isVariation: true,
        budgetImpact,
      });
      if (!resolution.committeeApprovalRequired) {
        throw new ConflictError('Committee approval is not required for this amount');
      }

      const eligible = await tx.propertyMembership.findMany({
        where: {
          organisationId,
          propertyId: workOrder.propertyId,
          role: 'COMMITTEE_MEMBER',
          ...effectiveMembershipWhere(),
        },
        include: { contact: { select: { userId: true, email: true, firstName: true, lastName: true } } },
      });
      if (eligible.length === 0) {
        throw new ConflictError(
          'No currently-effective committee members exist on this property — add one before submitting for committee approval',
        );
      }

      const organisation = await tx.organisation.findUniqueOrThrow({
        where: { id: organisationId },
        select: { name: true },
      });

      const committeePolicy = await tx.committeeApprovalPolicy.findUnique({
        where: { propertyId: workOrder.propertyId },
      });
      const expiresAt = new Date(
        Date.now() + (committeePolicy?.requestExpiryDays ?? 14) * 24 * 60 * 60 * 1000,
      );

      // Scoped to THIS variation's own pack lineage (variationId), never
      // just maintenanceRequestId — a different variation on the same
      // work order, or the original quote request, must never be
      // superseded by this resubmission (see createRequest's identical
      // scoping, mirrored the other way).
      const existingPending = await tx.committeeApprovalRequest.findFirst({
        where: {
          maintenanceRequestId: maintenanceRequest.id,
          status: 'PENDING',
          submissionPack: { variationId },
        },
      });

      const newRequest = await tx.committeeApprovalRequest.create({
        data: {
          organisationId,
          propertyId: workOrder.propertyId,
          maintenanceRequestId: maintenanceRequest.id,
          submissionPackId: pack.id,
          requiredApprovalCount: resolution.requiredApprovalCount ?? 1,
          approvalPolicySnapshot: resolution as unknown as Prisma.InputJsonValue,
          createdByUserId: actorUserId,
          expiresAt,
        },
      });

      await tx.committeeApprovalEligibleApprover.createMany({
        data: eligible.map((m) => ({ requestId: newRequest.id, propertyMembershipId: m.id })),
      });

      if (existingPending) {
        await tx.committeeApprovalRequest.update({
          where: { id: existingPending.id },
          data: {
            status: 'SUPERSEDED',
            outcome: 'SUPERSEDED_BY_MATERIAL_CHANGE',
            decidedAt: new Date(),
            supersededByRequestId: newRequest.id,
          },
        });
        await tx.committeeSubmissionPack.update({
          where: { id: existingPending.submissionPackId },
          data: { supersededByPackId: pack.id },
        });
        // M3 design doc §9.6 — "the submission pack is superseded — all
        // tokens for the superseded request are revoked together with it."
        await tx.committeeApprovalToken.updateMany({
          where: { requestId: existingPending.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await recordActivity(tx, {
          organisationId,
          propertyId: workOrder.propertyId,
          actorUserId,
          eventType: 'COMMITTEE_APPROVAL_SUPERSEDED',
          entityType: 'CommitteeApprovalRequest',
          entityId: existingPending.id,
          title: `Committee approval request superseded by a resubmission (pack v${pack.version})`,
        });
      }

      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        actorUserId,
        eventType: 'COMMITTEE_APPROVAL_REQUESTED',
        entityType: 'CommitteeApprovalRequest',
        entityId: newRequest.id,
        title: `Committee approval requested for a variation: ${variation.description}`,
        description: `${revisedTotalExpenditure.toString()} ${variation.currencyCode} revised total · requires ${newRequest.requiredApprovalCount} approval(s)`,
      });

      const notifiableUserIds = eligible
        .map((m) => m.contact.userId)
        .filter((id): id is string => id !== null);
      if (notifiableUserIds.length > 0) {
        await notifyUsers(
          tx,
          notifiableUserIds.map((userId) => ({
            organisationId,
            userId,
            title: `Committee approval requested for a variation: ${variation.description}`,
            body: `${revisedTotalExpenditure.toString()} ${variation.currencyCode} revised total — your decision is needed`,
            entityType: 'CommitteeApprovalRequest',
            entityId: newRequest.id,
          })),
        );
      }

      const tokenRecipients = await this.externalAccess.issueTokensForRequest(
        tx,
        organisationId,
        newRequest.id,
        actorUserId,
        expiresAt,
        eligible,
      );

      return {
        newRequest,
        tokenRecipients,
        organisationName: organisation.name,
        propertyName: workOrder.property.name,
        subjectLabel: `Variation: ${variation.description}`,
        amountLine: `${revisedTotalExpenditure.toString()} ${variation.currencyCode} revised total · requires ${newRequest.requiredApprovalCount} approval(s)`,
      };
    });

    await this.externalAccess.sendInvitationEmails(
      result.organisationName,
      result.propertyName,
      result.subjectLabel,
      result.amountLine,
      result.tokenRecipients,
    );
    return result.newRequest;
  }

  async getById(organisationId: string, requestId: string) {
    const request = await this.prisma.committeeApprovalRequest.findFirst({
      where: { id: requestId, organisationId },
      include: {
        submissionPack: true,
        eligibleApprovers: { include: { membership: { include: { contact: true } } } },
        decisions: true,
      },
    });
    if (!request) throw new NotFoundError('Committee approval request not found');
    return request;
  }

  /**
   * §4 — "committee members can access only documents included in their
   * authorised submission pack." Authorisation here is entirely the
   * frozen quotesSnapshot's own attachmentIds list (never a live
   * ContractorQuote.attachments query), so a document added to the quote
   * after this pack was prepared — or belonging to a different quote in
   * the same round — is never reachable through this request, even once
   * it's later folded into a newer, superseding pack. Mirrored for the
   * unauthenticated OTP-token path by
   * CommitteeExternalAccessService.getVerifiedAttachment (M5 §7), which
   * enforces the exact same frozen-snapshot allow-list behind its own
   * OTP-verification gate.
   */
  async getAttachment(organisationId: string, requestId: string, attachmentId: string) {
    const request = await this.prisma.committeeApprovalRequest.findFirst({
      where: { id: requestId, organisationId },
      include: { submissionPack: { select: { quotesSnapshot: true } } },
    });
    if (!request) throw new NotFoundError('Committee approval request not found');

    const quotesSnapshot = (request.submissionPack.quotesSnapshot ?? []) as Array<{
      attachmentIds?: string[];
    }>;
    const allowedIds = new Set(quotesSnapshot.flatMap((q) => q.attachmentIds ?? []));
    if (!allowedIds.has(attachmentId)) {
      throw new NotFoundError('Attachment not found in this submission pack');
    }

    const attachment = await this.prisma.contractorQuoteAttachment.findFirst({
      where: { id: attachmentId, organisationId },
    });
    if (!attachment) throw new NotFoundError('Attachment not found');

    return {
      id: attachment.id,
      fileName: attachment.fileName,
      contentType: attachment.contentType,
      documentType: attachment.documentType,
      url: await presignGet(attachment.storageKey),
    };
  }

  async listForMaintenanceRequest(organisationId: string, maintenanceRequestId: string) {
    return this.prisma.committeeApprovalRequest.findMany({
      where: { organisationId, maintenanceRequestId },
      include: { submissionPack: true, decisions: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async listForVariation(organisationId: string, variationId: string) {
    return this.prisma.committeeApprovalRequest.findMany({
      where: { organisationId, submissionPack: { variationId } },
      include: { submissionPack: true, decisions: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** The committee portal's "my queue" (design doc §11.4) — scoped
   * entirely from the caller's own currently-effective PropertyMembership
   * rows, never a blanket `committee.view`-gated list of every request in
   * the organisation (mirrors listMyMemberships's existing scoping
   * pattern — see that method's own doc comment in people.service.ts). */
  /** The committee portal's "my queue" (design doc §11.4), now also
   * backing the portal's history view (M3 Final Activities §6 —
   * "historical decisions") via the same membership-based scoping: a
   * committee member sees every request their currently-or-previously
   * effective COMMITTEE_MEMBER membership was ever listed as an eligible
   * approver for, split by status rather than by a separate endpoint.
   * `includeHistory` flips the filter from PENDING-only to
   * everything-but-PENDING — never a blanket `committee.view`-gated list
   * of every request in the organisation. */
  async listForContact(
    organisationId: string,
    propertyContactId: string,
    includeHistory = false,
  ) {
    const memberships = await this.prisma.propertyMembership.findMany({
      where: {
        organisationId,
        contactId: propertyContactId,
        role: 'COMMITTEE_MEMBER',
        ...effectiveMembershipWhere(),
      },
      select: { id: true },
    });
    if (memberships.length === 0) return [];

    return this.prisma.committeeApprovalRequest.findMany({
      where: {
        organisationId,
        status: includeHistory ? { not: 'PENDING' } : 'PENDING',
        eligibleApprovers: { some: { propertyMembershipId: { in: memberships.map((m) => m.id) } } },
      },
      include: { submissionPack: true, decisions: true },
      orderBy: { createdAt: 'desc' },
    });
  }
}
