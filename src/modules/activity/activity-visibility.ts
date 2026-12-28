import { ActivityEventType, type Prisma, type PrismaClient } from '@prisma/client';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import type { Capability } from '../authorization/capabilities.js';

/**
 * M7 (maintenance-m7-architecture-design.md §18.4, defect D5) — the
 * activity feed is filtered by what the caller may see on each event's
 * property. The route's own activity.view gate is unchanged; this removes
 * the event types the caller is not entitled to on top of it. Every listed
 * capability is required. Event types not in the map stay governed by
 * activity.view alone. Org OWNER/ADMIN see everything.
 */
const WORK_ORDER_MANAGE_ONLY = new Set<string>([
  'WORK_ORDER_PROGRESS_RECORDED',
  'WORK_ORDER_REQUIREMENT_EXCEPTION_GRANTED',
  'WORK_ORDER_FEEDBACK_REQUESTED',
  'WORK_ORDER_SUBMISSION_LINK_REVOKED',
  'WORK_ORDER_ACKNOWLEDGED',
  'WORK_ORDER_DOCUMENT_ACCESSED',
]);

function requiredCapabilities(eventType: string): Capability[] | undefined {
  if (eventType === 'MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED') return ['maintenance.manage'];
  if (
    eventType.startsWith('SUPPLIER_') ||
    eventType.startsWith('PURCHASE_COMMITMENT_') ||
    eventType.startsWith('FINANCIAL_JOURNAL_') ||
    eventType.startsWith('CONTRACTOR_SUPPLIER_') ||
    eventType === 'GST_REGISTRATION_DECLARED'
  ) {
    return ['financials.view'];
  }
  if (
    eventType.startsWith('WORK_ORDER_INVOICE_') ||
    eventType === 'WORK_ORDER_OBLIGATION_EXCEPTION_APPROVED' ||
    eventType === 'WORK_ORDER_FINANCIAL_CLOSEOUT'
  ) {
    return ['work_orders.view', 'financials.view'];
  }
  if (eventType === 'WORK_ORDER_CANCELLED') return ['work_orders.manage', 'financials.view'];
  if (
    eventType.startsWith('WORK_ORDER_COMPLETION_') ||
    eventType.startsWith('WORK_ORDER_EVIDENCE_') ||
    WORK_ORDER_MANAGE_ONLY.has(eventType)
  ) {
    return ['work_orders.manage'];
  }
  if (eventType.startsWith('WORK_ORDER_')) return ['work_orders.view'];
  return undefined;
}

export const ACTIVITY_EVENT_VISIBILITY: Partial<Record<ActivityEventType, Capability[]>> = Object.fromEntries(
  Object.values(ActivityEventType)
    .map((type) => [type, requiredCapabilities(type)] as const)
    .filter((entry): entry is readonly [ActivityEventType, Capability[]] => entry[1] !== undefined),
);

/** Event types grouped by their (sorted, joined) capability requirement. */
const VISIBILITY_GROUPS: Array<{ capabilities: Capability[]; eventTypes: ActivityEventType[] }> = (() => {
  const groups = new Map<string, { capabilities: Capability[]; eventTypes: ActivityEventType[] }>();
  for (const [type, caps] of Object.entries(ACTIVITY_EVENT_VISIBILITY) as Array<[ActivityEventType, Capability[]]>) {
    const key = [...caps].sort().join('+');
    const group = groups.get(key) ?? { capabilities: [...caps].sort(), eventTypes: [] };
    group.eventTypes.push(type);
    groups.set(key, group);
  }
  return [...groups.values()];
})();

/**
 * The extra `where` clauses that hide what the caller may not see. Empty
 * for org OWNER/ADMIN (and any caller who holds every required capability
 * everywhere). For each requirement group the condition is "not one of
 * these event types, OR on a property where the caller holds every
 * required capability" — an org-wide (null-property) event of a restricted
 * type is therefore hidden from property-scoped callers.
 */
export async function activityVisibilityFilter(
  prisma: PrismaClient,
  auth: AuthContext,
): Promise<Prisma.ActivityEventWhereInput[]> {
  if (auth.orgRole === 'OWNER' || auth.orgRole === 'ADMIN') return [];
  const authz = new AuthorizationService(prisma);
  const needed = [...new Set(VISIBILITY_GROUPS.flatMap((g) => g.capabilities))];
  const accessible = new Map(
    await Promise.all(needed.map(async (cap) => [cap, await authz.getAccessiblePropertyIds(auth, cap)] as const)),
  );

  const clauses: Prisma.ActivityEventWhereInput[] = [];
  for (const group of VISIBILITY_GROUPS) {
    const sets = group.capabilities.map((cap) => accessible.get(cap)!);
    if (sets.every((set) => set === 'ALL')) continue;
    const lists = sets.filter((set): set is string[] => set !== 'ALL');
    const visibleProperties = lists.reduce((acc, list) => acc.filter((id) => list.includes(id)));
    clauses.push({
      OR: [{ eventType: { notIn: group.eventTypes } }, { propertyId: { in: visibleProperties } }],
    });
  }
  return clauses;
}
