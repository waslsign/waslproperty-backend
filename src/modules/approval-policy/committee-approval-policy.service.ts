import type { PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import type { UpsertCommitteeApprovalPolicyInput } from './property-approval-policy.schemas.js';

/** The single-row, non-amount-banded settings counterpart to
 * PropertyApprovalPolicyService — see CommitteeApprovalPolicy's own doc
 * comment in schema.prisma for why this is a separate table rather than
 * folded into PropertyApprovalPolicy. */
export class CommitteeApprovalPolicyService {
  constructor(private readonly prisma: PrismaClient) {}

  private async assertPropertyInOrg(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, organisationId },
    });
    if (!property) throw new NotFoundError('Property not found');
    return property;
  }

  /** Never null in practice once a caller needs it for resolution —
   * resolveWithPolicyContext treats "no row" identically to the schema's
   * own defaults (enabled: false, defaultRequiredApprovalCount: 1, etc.),
   * so this returns the row only for display/editing, not resolution. */
  async getPolicy(organisationId: string, propertyId: string) {
    await this.assertPropertyInOrg(organisationId, propertyId);
    return this.prisma.committeeApprovalPolicy.findUnique({ where: { propertyId } });
  }

  async upsertPolicy(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: UpsertCommitteeApprovalPolicyInput,
  ) {
    const property = await this.assertPropertyInOrg(organisationId, propertyId);
    const existing = await this.prisma.committeeApprovalPolicy.findUnique({ where: { propertyId } });

    return this.prisma.$transaction(async (tx) => {
      const saved = await tx.committeeApprovalPolicy.upsert({
        where: { propertyId },
        create: {
          organisationId,
          propertyId,
          enabled: input.enabled,
          defaultRequiredApprovalCount: input.defaultRequiredApprovalCount,
          requestExpiryDays: input.requestExpiryDays,
          emergencyRatificationGraceDays: input.emergencyRatificationGraceDays,
          createdByUserId: actorUserId,
        },
        update: {
          enabled: input.enabled,
          defaultRequiredApprovalCount: input.defaultRequiredApprovalCount,
          requestExpiryDays: input.requestExpiryDays,
          emergencyRatificationGraceDays: input.emergencyRatificationGraceDays,
          updatedByUserId: actorUserId,
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'COMMITTEE_APPROVAL_POLICY_UPDATED',
        entityType: 'CommitteeApprovalPolicy',
        entityId: saved.id,
        title: existing
          ? `Committee approval settings updated for ${property.name}`
          : `Committee approval settings configured for ${property.name}${input.enabled ? '' : ' (disabled)'}`,
      });

      return saved;
    });
  }
}
