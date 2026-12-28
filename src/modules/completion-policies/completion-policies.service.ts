import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import {
  ATTACHMENT_KIND_LABEL,
  isRetiredRequirement,
  resolveCompletionPolicy,
  type PolicyWithRequirements,
} from '../work-orders/completion-requirements.js';
import type { CompletionPolicyInput } from './completion-policies.schemas.js';

/**
 * M7 (maintenance-m7-architecture-design.md §6) — organisation and property
 * completion policies. A property policy REPLACES the organisation policy
 * entirely (same convention as the approval policy). With no policy, a work
 * order has no completion requirements (nothing is hardcoded mandatory).
 *
 * PUT replaces the policy's requirement set atomically. Requirement rows are
 * matched by (category, kind) and updated in place so their ids — referenced
 * by WorkOrderRequirementException and acceptance snapshots — stay stable.
 * A removed requirement that an exception references is retired in place
 * (see isRetiredRequirement); an unreferenced one is deleted.
 */

const DEFAULTS = { notifyReporterOnAcceptance: true, requestReporterFeedback: false, depositInvoicesPermitted: false };

type PolicyRow = PolicyWithRequirements & { updatedBy?: { id: string; firstName: string; lastName: string } | null };

export function completionPolicyView(policy: PolicyRow | null, scope: 'ORGANISATION' | 'PROPERTY', propertyId: string | null = null) {
  if (!policy) {
    return {
      id: null,
      scope,
      propertyId,
      configured: false,
      ...DEFAULTS,
      requirements: [],
      updatedBy: null,
      updatedAt: null,
    };
  }
  return {
    id: policy.id,
    scope,
    propertyId: policy.propertyId,
    configured: true,
    notifyReporterOnAcceptance: policy.notifyReporterOnAcceptance,
    requestReporterFeedback: policy.requestReporterFeedback,
    depositInvoicesPermitted: policy.depositInvoicesPermitted,
    requirements: policy.requirements
      .filter((r) => !isRetiredRequirement(r))
      .sort((a, b) => `${a.category ?? ''}:${a.kind}`.localeCompare(`${b.category ?? ''}:${b.kind}`))
      .map((r) => ({
        id: r.id,
        category: r.category,
        kind: r.kind,
        kindLabel: ATTACHMENT_KIND_LABEL[r.kind],
        minimumCount: r.minimumCount,
        mandatory: r.mandatory,
        exceptionPolicy: r.exceptionPolicy,
        description: r.description,
      })),
    updatedBy: policy.updatedBy ?? null,
    updatedAt: policy.updatedAt,
  };
}

const include = {
  requirements: true,
  updatedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.MaintenanceCompletionPolicyInclude;

export class CompletionPoliciesService {
  constructor(private readonly prisma: PrismaClient) {}

  private async assertProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({ where: { id: propertyId, organisationId }, select: { id: true } });
    if (!property) throw new NotFoundError('Property not found');
  }

  private findPolicy(client: PrismaClient | Prisma.TransactionClient, organisationId: string, propertyId: string | null) {
    return client.maintenanceCompletionPolicy.findFirst({ where: { organisationId, propertyId }, include });
  }

  async getOrganisation(organisationId: string) {
    return completionPolicyView(await this.findPolicy(this.prisma, organisationId, null), 'ORGANISATION');
  }

  async putOrganisation(organisationId: string, userId: string, input: CompletionPolicyInput) {
    return completionPolicyView(await this.upsert(organisationId, userId, null, input), 'ORGANISATION');
  }

  async getProperty(organisationId: string, propertyId: string) {
    await this.assertProperty(organisationId, propertyId);
    const propertyPolicy = await this.findPolicy(this.prisma, organisationId, propertyId);
    const effective = await resolveCompletionPolicy(this.prisma, organisationId, propertyId);
    const effectivePolicy = effective.policy ? await this.findPolicy(this.prisma, organisationId, effective.policy.propertyId) : null;
    return {
      propertyId,
      propertyPolicy: propertyPolicy ? completionPolicyView(propertyPolicy, 'PROPERTY', propertyId) : null,
      effective: {
        source: effective.source,
        policy: completionPolicyView(effectivePolicy, effective.source === 'PROPERTY' ? 'PROPERTY' : 'ORGANISATION', effectivePolicy?.propertyId ?? null),
      },
    };
  }

  async putProperty(organisationId: string, userId: string, propertyId: string, input: CompletionPolicyInput) {
    await this.assertProperty(organisationId, propertyId);
    return completionPolicyView(await this.upsert(organisationId, userId, propertyId, input), 'PROPERTY', propertyId);
  }

  /** Removes the property override (the organisation policy applies again).
   * Adjusted (B2): refused (409) while a requirement exception recorded on a
   * work order references one of its requirements — exceptions are
   * insert-only audit history. */
  async deleteProperty(organisationId: string, propertyId: string) {
    await this.assertProperty(organisationId, propertyId);
    await this.prisma.$transaction(async (tx) => {
      const policy = await this.findPolicy(tx, organisationId, propertyId);
      if (!policy) throw new NotFoundError('This property has no completion policy of its own');
      await tx.$queryRaw`SELECT id FROM "maintenance_completion_policies" WHERE id = ${policy.id} FOR UPDATE`;
      const referenced = await tx.workOrderRequirementException.findMany({
        where: { requirementId: { in: policy.requirements.map((r) => r.id) } },
        select: { requirementId: true },
        distinct: ['requirementId'],
      });
      if (referenced.length > 0) {
        throw new ConflictError(
          'Requirement exceptions recorded on work orders reference this property policy, so it cannot be removed. Edit its requirements instead (removed requirements are retired).',
          { referencedRequirementIds: referenced.map((r) => r.requirementId) },
        );
      }
      await tx.maintenanceCompletionRequirement.deleteMany({ where: { policyId: policy.id } });
      await tx.maintenanceCompletionPolicy.delete({ where: { id: policy.id } });
    });
  }

  private async upsert(organisationId: string, userId: string, propertyId: string | null, input: CompletionPolicyInput) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const flags = {
          notifyReporterOnAcceptance: input.notifyReporterOnAcceptance,
          requestReporterFeedback: input.requestReporterFeedback,
          depositInvoicesPermitted: input.depositInvoicesPermitted,
          updatedByUserId: userId,
        };
        let policy = await this.findPolicy(tx, organisationId, propertyId);
        if (policy) {
          await tx.$queryRaw`SELECT id FROM "maintenance_completion_policies" WHERE id = ${policy.id} FOR UPDATE`;
          await tx.maintenanceCompletionPolicy.update({ where: { id: policy.id }, data: flags });
        } else {
          policy = await tx.maintenanceCompletionPolicy.create({ data: { organisationId, propertyId, ...flags }, include });
        }
        const existing = await tx.maintenanceCompletionRequirement.findMany({ where: { policyId: policy.id } });
        const keyOf = (r: { category?: string | null; kind: string }) => `${r.category ?? '*'}:${r.kind}`;
        const incoming = new Map(input.requirements.map((r) => [keyOf(r), r]));

        for (const row of existing) {
          const next = incoming.get(keyOf(row));
          if (next) {
            await tx.maintenanceCompletionRequirement.update({
              where: { id: row.id },
              data: {
                minimumCount: next.minimumCount,
                mandatory: next.mandatory,
                exceptionPolicy: next.exceptionPolicy,
                description: next.description ?? null,
              },
            });
            incoming.delete(keyOf(row));
          } else if (!isRetiredRequirement(row)) {
            const referenced = (await tx.workOrderRequirementException.count({ where: { requirementId: row.id } })) > 0;
            if (referenced) {
              await tx.maintenanceCompletionRequirement.update({ where: { id: row.id }, data: { mandatory: false, minimumCount: 0 } });
            } else {
              await tx.maintenanceCompletionRequirement.delete({ where: { id: row.id } });
            }
          }
        }
        for (const next of incoming.values()) {
          await tx.maintenanceCompletionRequirement.create({
            data: {
              organisationId,
              policyId: policy.id,
              category: next.category ?? null,
              kind: next.kind,
              minimumCount: next.minimumCount,
              mandatory: next.mandatory,
              exceptionPolicy: next.exceptionPolicy,
              description: next.description ?? null,
            },
          });
        }
        return tx.maintenanceCompletionPolicy.findUniqueOrThrow({ where: { id: policy.id }, include });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError('The completion policy was changed concurrently — reload and try again.');
      }
      throw error;
    }
  }
}
