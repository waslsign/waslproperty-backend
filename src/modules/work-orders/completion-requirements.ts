import type {
  CompletionRequirementExceptionPolicy,
  MaintenanceCategory,
  MaintenanceCompletionPolicy,
  MaintenanceCompletionRequirement,
  Prisma,
  PrismaClient,
  WorkOrderAttachmentKind,
} from '@prisma/client';

/**
 * M7 (maintenance-m7-architecture-design.md §6) — configurable completion
 * requirements. Pure resolution + evaluation helpers shared by the staff
 * completion service, acceptance, the contractor submission page and (B3)
 * financial closeout. Nothing here is hardcoded as mandatory: with no
 * policy configured a work order has no requirements at all.
 */

type Client = PrismaClient | Prisma.TransactionClient;

/** Kinds a completion policy may require. SUPPLIER_INVOICE (a financial
 * document, matched in §9) and PROGRESS_PHOTO (interim, not evidence of
 * completion) are refused (§4.3). */
export const POLICY_REQUIREMENT_KINDS = [
  'COMPLETION_PHOTO',
  'COMPLIANCE_CERTIFICATE',
  'WARRANTY',
  'INSPECTION_REPORT',
  'COMPLETION_REPORT',
  'OTHER_SUPPORTING',
] as const satisfies readonly WorkOrderAttachmentKind[];

/** Every non-financial evidence kind (uploads under COMPLETION_FEEDBACK). */
export const EVIDENCE_KINDS = [
  'PROGRESS_PHOTO',
  ...POLICY_REQUIREMENT_KINDS,
] as const satisfies readonly WorkOrderAttachmentKind[];

export const ATTACHMENT_KIND_LABEL: Record<WorkOrderAttachmentKind, string> = {
  PROGRESS_PHOTO: 'Progress photo',
  COMPLETION_PHOTO: 'Completion photo',
  COMPLIANCE_CERTIFICATE: 'Compliance certificate',
  WARRANTY: 'Warranty document',
  INSPECTION_REPORT: 'Inspection report',
  COMPLETION_REPORT: 'Contractor completion report',
  OTHER_SUPPORTING: 'Other supporting document',
  SUPPLIER_INVOICE: 'Supplier invoice',
};

export type PolicySource = 'PROPERTY' | 'ORGANISATION' | 'NONE';

export type PolicyWithRequirements = MaintenanceCompletionPolicy & { requirements: MaintenanceCompletionRequirement[] };

/**
 * Adjusted (B2, design §6): a requirement removed from a policy while a
 * WorkOrderRequirementException still references it cannot be deleted (the
 * exception is insert-only audit history and its FK is RESTRICT), so it is
 * retired in place — mandatory=false, minimumCount=0. minimumCount 0 is
 * unreachable through the policy API (min 1), so it is an unambiguous
 * marker; retired rows are excluded from every resolution and view.
 */
export function isRetiredRequirement(requirement: Pick<MaintenanceCompletionRequirement, 'mandatory' | 'minimumCount'>): boolean {
  return !requirement.mandatory && requirement.minimumCount === 0;
}

/** Property policy if one exists, else the organisation policy, else none.
 * A property row REPLACES the organisation row entirely (§6). */
export async function resolveCompletionPolicy(
  client: Client,
  organisationId: string,
  propertyId: string,
): Promise<{ source: PolicySource; policy: PolicyWithRequirements | null }> {
  const policies = await client.maintenanceCompletionPolicy.findMany({
    where: { organisationId, OR: [{ propertyId }, { propertyId: null }] },
    include: { requirements: true },
  });
  const property = policies.find((p) => p.propertyId === propertyId);
  if (property) return { source: 'PROPERTY', policy: property };
  const organisation = policies.find((p) => p.propertyId === null);
  if (organisation) return { source: 'ORGANISATION', policy: organisation };
  return { source: 'NONE', policy: null };
}

/** The policy's requirements applicable to a category: category IS NULL OR
 * = category; a category-specific row wins over a null row for the same
 * kind; retired rows never apply. */
export function applicableRequirements(
  requirements: MaintenanceCompletionRequirement[],
  category: MaintenanceCategory | null,
): MaintenanceCompletionRequirement[] {
  const live = requirements.filter((r) => !isRetiredRequirement(r));
  const byKind = new Map<WorkOrderAttachmentKind, MaintenanceCompletionRequirement>();
  for (const r of live.filter((r) => r.category === null)) byKind.set(r.kind, r);
  if (category) {
    for (const r of live.filter((r) => r.category === category)) byKind.set(r.kind, r);
  }
  const order = new Map<string, number>(POLICY_REQUIREMENT_KINDS.map((k, i) => [k, i]));
  return [...byKind.values()].sort((a, b) => (order.get(a.kind) ?? 99) - (order.get(b.kind) ?? 99));
}

export interface RequirementItem {
  requirementId: string;
  kind: WorkOrderAttachmentKind;
  label: string;
  category: MaintenanceCategory | null;
  minimumCount: number;
  mandatory: boolean;
  exceptionPolicy: CompletionRequirementExceptionPolicy;
  exceptionAllowed: boolean;
  description: string | null;
  satisfiedCount: number;
  satisfiedAttachmentIds: string[];
  exception: { id: string; reason: string; grantedByUserId: string; grantedAt: Date } | null;
  /** SATISFIED (enough evidence), EXCEPTED (an exception covers it) or
   * MISSING (optional requirements can be MISSING without blocking). */
  state: 'SATISFIED' | 'EXCEPTED' | 'MISSING';
}

export interface MissingRequirement {
  requirementId: string;
  kind: WorkOrderAttachmentKind;
  label: string;
  minimumCount: number;
  satisfiedCount: number;
  exceptionAllowed: boolean;
}

export interface RequirementsEvaluation {
  policySource: PolicySource;
  policyId: string | null;
  category: MaintenanceCategory | null;
  items: RequirementItem[];
  allMandatorySatisfied: boolean;
  missing: MissingRequirement[];
  /** Copied from the resolved policy (defaults when NONE). */
  notifyReporterOnAcceptance: boolean;
  requestReporterFeedback: boolean;
  depositInvoicesPermitted: boolean;
}

/**
 * Evaluates the applicable requirements for one work order (§6). Evidence
 * counts ACTIVE attachments of the kind that are staff uploads or that a
 * contractor has claimed into a submission. Adjusted (B2): a contractor
 * upload that was never submitted is a draft and does not count yet.
 */
export async function evaluateCompletionRequirements(
  client: Client,
  workOrder: { id: string; organisationId: string; propertyId: string; maintenanceRequestId: string | null },
): Promise<RequirementsEvaluation> {
  const { source, policy } = await resolveCompletionPolicy(client, workOrder.organisationId, workOrder.propertyId);
  const category = workOrder.maintenanceRequestId
    ? ((
        await client.maintenanceRequest.findUnique({
          where: { id: workOrder.maintenanceRequestId },
          select: { category: true },
        })
      )?.category ?? null)
    : null;
  const requirements = policy ? applicableRequirements(policy.requirements, category) : [];

  const [attachments, exceptions] = await Promise.all([
    requirements.length
      ? client.workOrderAttachment.findMany({
          where: {
            workOrderId: workOrder.id,
            status: 'ACTIVE',
            kind: { in: requirements.map((r) => r.kind) },
            OR: [{ uploadedByUserId: { not: null } }, { submissionId: { not: null } }],
          },
          select: { id: true, kind: true },
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([]),
    requirements.length
      ? client.workOrderRequirementException.findMany({
          where: { workOrderId: workOrder.id, requirementId: { in: requirements.map((r) => r.id) } },
        })
      : Promise.resolve([]),
  ]);

  const items: RequirementItem[] = requirements.map((r) => {
    const ids = attachments.filter((a) => a.kind === r.kind).map((a) => a.id);
    const exception = exceptions.find((e) => e.requirementId === r.id) ?? null;
    const satisfied = ids.length >= r.minimumCount;
    return {
      requirementId: r.id,
      kind: r.kind,
      label: ATTACHMENT_KIND_LABEL[r.kind],
      category: r.category,
      minimumCount: r.minimumCount,
      mandatory: r.mandatory,
      exceptionPolicy: r.exceptionPolicy,
      exceptionAllowed: r.exceptionPolicy === 'ALLOWED_WITH_AUTHORITY',
      description: r.description,
      satisfiedCount: ids.length,
      satisfiedAttachmentIds: ids,
      exception: exception
        ? { id: exception.id, reason: exception.reason, grantedByUserId: exception.grantedByUserId, grantedAt: exception.grantedAt }
        : null,
      state: satisfied ? 'SATISFIED' : exception ? 'EXCEPTED' : 'MISSING',
    };
  });
  const missing = items
    .filter((i) => i.mandatory && i.state === 'MISSING')
    .map((i) => ({
      requirementId: i.requirementId,
      kind: i.kind,
      label: i.label,
      minimumCount: i.minimumCount,
      satisfiedCount: i.satisfiedCount,
      exceptionAllowed: i.exceptionAllowed,
    }));

  return {
    policySource: source,
    policyId: policy?.id ?? null,
    category,
    items,
    allMandatorySatisfied: missing.length === 0,
    missing,
    notifyReporterOnAcceptance: policy?.notifyReporterOnAcceptance ?? true,
    requestReporterFeedback: policy?.requestReporterFeedback ?? false,
    depositInvoicesPermitted: policy?.depositInvoicesPermitted ?? false,
  };
}

/** The frozen acceptance snapshot shape (design §4.3). */
export function requirementsSnapshot(evaluation: RequirementsEvaluation): Prisma.InputJsonValue {
  return evaluation.items.map((i) => ({
    requirementId: i.requirementId,
    kind: i.kind,
    category: i.category,
    minimumCount: i.minimumCount,
    mandatory: i.mandatory,
    satisfiedAttachmentIds: i.satisfiedAttachmentIds,
    exceptionId: i.exception?.id ?? null,
  }));
}
