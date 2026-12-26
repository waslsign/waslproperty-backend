import type { PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import type { UpsertPropertyApprovalPolicyInput } from './property-approval-policy.schemas.js';

function toCents(amount: number | string): number {
  return Math.round(Number(amount) * 100);
}

/**
 * The property/scheme-level counterpart to ApprovalPolicyService — same
 * replace-whole-ruleset-atomically convention, same contiguous/non-overlapping
 * band guarantee, scoped by propertyId instead of organisationId alone. Never
 * queried standalone for a workflow decision — only
 * ApprovalPolicyService.resolveWithPolicyContext reads this, merging it
 * against the organisation policy per the M3 architecture design doc §5.
 */
export class PropertyApprovalPolicyService {
  constructor(private readonly prisma: PrismaClient) {}

  private async assertPropertyInOrg(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, organisationId },
    });
    if (!property) throw new NotFoundError('Property not found');
    return property;
  }

  async getPolicy(organisationId: string, propertyId: string) {
    await this.assertPropertyInOrg(organisationId, propertyId);
    return this.prisma.propertyApprovalPolicy.findUnique({
      where: { propertyId },
      include: { rules: { orderBy: { minAmount: 'asc' } }, updatedByUser: true, createdBy: true },
    });
  }

  async upsertPolicy(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: UpsertPropertyApprovalPolicyInput,
  ) {
    const property = await this.assertPropertyInOrg(organisationId, propertyId);
    const existing = await this.prisma.propertyApprovalPolicy.findUnique({ where: { propertyId } });

    const ruleData = input.rules.map((rule, index) => {
      const minCents = index === 0 ? 0 : toCents(input.rules[index - 1]!.maxAmount as number) + 1;
      return {
        organisationId,
        propertyId,
        minAmount: (minCents / 100).toFixed(2),
        maxAmount: rule.maxAmount === null ? null : rule.maxAmount.toFixed(2),
        workflowMode: rule.workflowMode,
        requiresCommittee: rule.requiresCommittee,
        requiredApprovalCount: rule.requiredApprovalCount ?? null,
        delegatedAuthorityLimit:
          rule.delegatedAuthorityLimit === null || rule.delegatedAuthorityLimit === undefined
            ? null
            : rule.delegatedAuthorityLimit.toFixed(2),
        emergencyBypassAllowed: rule.emergencyBypassAllowed,
        overBudgetRequiresCommittee: rule.overBudgetRequiresCommittee,
      };
    });

    const policy = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.propertyApprovalPolicy.upsert({
        where: { propertyId },
        create: {
          organisationId,
          propertyId,
          currencyCode: input.currencyCode,
          enabled: input.enabled,
          createdByUserId: actorUserId,
        },
        update: {
          currencyCode: input.currencyCode,
          enabled: input.enabled,
          updatedByUserId: actorUserId,
        },
      });

      await tx.propertyApprovalPolicyRule.deleteMany({ where: { policyId: saved.id } });
      await tx.propertyApprovalPolicyRule.createMany({
        data: ruleData.map((r) => ({ ...r, policyId: saved.id })),
      });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'PROPERTY_APPROVAL_POLICY_UPDATED',
        entityType: 'PropertyApprovalPolicy',
        entityId: saved.id,
        title: existing
          ? `Approval & Acceptance policy updated for ${property.name} (${ruleData.length} rule${ruleData.length === 1 ? '' : 's'}, ${input.currencyCode}${input.enabled ? '' : ', disabled'})`
          : `Property-level Approval & Acceptance policy configured for ${property.name} (${ruleData.length} rule${ruleData.length === 1 ? '' : 's'}, ${input.currencyCode})`,
      });

      return saved;
    });

    return this.getOwned(propertyId, policy.id);
  }

  private async getOwned(propertyId: string, policyId: string) {
    const policy = await this.prisma.propertyApprovalPolicy.findFirst({
      where: { id: policyId, propertyId },
      include: { rules: { orderBy: { minAmount: 'asc' } } },
    });
    if (!policy) throw new NotFoundError('Property approval policy not found');
    return policy;
  }

  /** Disables (never deletes) — identical semantics to
   * ApprovalPolicyService.disable: a disabled property policy contributes
   * nothing to the merge, so resolution falls back to the organisation
   * policy alone. */
  async disable(organisationId: string, actorUserId: string, propertyId: string) {
    const property = await this.assertPropertyInOrg(organisationId, propertyId);
    const existing = await this.prisma.propertyApprovalPolicy.findUnique({ where: { propertyId } });
    if (!existing) throw new NotFoundError('Property approval policy not found');
    if (!existing.enabled) return existing;

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.propertyApprovalPolicy.update({
        where: { propertyId },
        data: { enabled: false, updatedByUserId: actorUserId },
      });
      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'PROPERTY_APPROVAL_POLICY_UPDATED',
        entityType: 'PropertyApprovalPolicy',
        entityId: updated.id,
        title: `Property-level Approval & Acceptance policy disabled for ${property.name}`,
      });
      return updated;
    });
  }
}
