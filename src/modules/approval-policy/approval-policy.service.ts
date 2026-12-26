import type { Prisma, PrismaClient, ProcurementPath, WorkflowMode } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import type { UpsertApprovalPolicyInput } from './approval-policy.schemas.js';

function toCents(amount: number | string): number {
  return Math.round(Number(amount) * 100);
}

function formatMoney(amount: number | string, currencyCode: string): string {
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(amount));
  return `${currencyCode} ${formatted}`;
}

const WORKFLOW_MODE_LABEL: Record<WorkflowMode, string> = {
  NONE: 'no approval or signature',
  APPROVAL_ONLY: 'approval',
  SIGNATURE_ONLY: 'signature',
  APPROVAL_THEN_SIGNATURE: 'approval and signature',
};

/** Which gate(s) a workflow mode actually requires — the two independent
 * axes (an internal approval decision, a formal signature) that
 * APPROVAL_ONLY and SIGNATURE_ONLY each satisfy exactly one of, and
 * APPROVAL_THEN_SIGNATURE satisfies both of. Used to decide whether one
 * mode is "at least as strong" as another without inventing a single
 * total ordering across two genuinely different modes (see
 * meetsOrExceedsRequirement's doc comment). */
export function requiredGates(mode: WorkflowMode): { approval: boolean; signature: boolean } {
  return {
    approval: mode === 'APPROVAL_ONLY' || mode === 'APPROVAL_THEN_SIGNATURE',
    signature: mode === 'SIGNATURE_ONLY' || mode === 'APPROVAL_THEN_SIGNATURE',
  };
}

/**
 * True if `chosen` satisfies every gate `required` mandates — i.e. chosen
 * is at least as strong, never weaker. APPROVAL_ONLY and SIGNATURE_ONLY are
 * NOT comparable to each other (neither is "weaker"): a policy requiring
 * APPROVAL_ONLY is only satisfied by APPROVAL_ONLY or
 * APPROVAL_THEN_SIGNATURE, never by swapping in SIGNATURE_ONLY instead —
 * that would drop the mandated approval gate even though it adds a
 * different one.
 */
export function meetsOrExceedsRequirement(chosen: WorkflowMode, required: WorkflowMode): boolean {
  const c = requiredGates(chosen);
  const r = requiredGates(required);
  return (!r.approval || c.approval) && (!r.signature || c.signature);
}

export interface ApprovalPolicyResolution {
  /** Null means no floor is enforced — either no enabled policy exists, or
   * the requested currency doesn't match the policy's own currency. In
   * both cases a manager must explicitly choose a workflow; never silently
   * treated as NONE. */
  workflowMode: WorkflowMode | null;
  policyConfigured: boolean;
  currencyMismatch: boolean;
  policyId: string | null;
  policyCurrencyCode: string | null;
  matchedRuleId: string | null;
  minAmount: string | null;
  maxAmount: string | null;
  /** Plain-language, generated only from the actual configured rule this
   * resolution matched — never fabricated boilerplate. Frozen onto the
   * record that requested this resolution (see ContractorQuote.
   * approvalPolicySnapshot) so a later policy edit can't retroactively
   * change what a historical decision says it required. */
  reason: string;
}

/** Input to resolveWithPolicyContext — the M3-extended entry point, see the
 * M3 architecture design doc §5.1. Deliberately a separate method from
 * resolve() rather than a signature change: resolve()'s existing three
 * callers (quote creation, RFQ award, variation creation) are left
 * untouched here and continue calling the simple three-arg form; they are
 * wired onto this richer context only once the committee decision core
 * (design doc §17 step 6) exists to actually act on `committeeApprovalRequired`
 * — half-wiring a committee requirement into the quote/work-order flow with
 * nothing downstream able to create/track the approval request would be
 * worse than not wiring it yet. */
export interface ApprovalPolicyContext {
  organisationId: string;
  propertyId: string;
  amount: number | string;
  currencyCode: string;
  procurementPath: ProcurementPath;
  isVariation: boolean;
  /** Pre-computed by the caller (BudgetAvailabilityService) — this method
   * never queries financials itself, keeping it a pure merge function. */
  budgetImpact?: { available: string; wouldGoNegative: boolean } | null;
}

export interface ApprovalRequirement {
  workflowMode: WorkflowMode | null;
  policyConfigured: boolean;
  currencyMismatch: boolean;
  reason: string;

  committeeApprovalRequired: boolean;
  /** Null only if committeeApprovalRequired is false. */
  requiredApprovalCount: number | null;
  /** True if a delegatedAuthorityLimit carve-out — agreed by every level
   * that itself required committee approval for this band — bypassed
   * committee approval for this amount. */
  delegatedAuthorityApplies: boolean;
  /** True if EMERGENCY_WORK + a merged emergencyBypassAllowed let work
   * proceed pre-approval, in ratification mode (see design doc §5.3/§5.5). */
  emergencyBypassApplied: boolean;
  overBudgetTriggeredCommittee: boolean;

  /** Traceability — which band produced each half of the result, frozen
   * onto the snapshot the same way matchedRuleId already is today. */
  organisationRuleId: string | null;
  propertyRuleId: string | null;
}

type ApprovalBandRow = {
  id: string;
  minAmount: Prisma.Decimal;
  maxAmount: Prisma.Decimal | null;
  workflowMode: WorkflowMode;
  requiresCommittee: boolean;
  requiredApprovalCount: number | null;
  delegatedAuthorityLimit: Prisma.Decimal | null;
  emergencyBypassAllowed: boolean;
  overBudgetRequiresCommittee: boolean;
};

interface PolicySideResolution {
  /** True once a policy row exists, is enabled, and has at least one rule
   * — independent of whether the currency matches or a band actually
   * matched this amount (mirrors ApprovalPolicyResolution.policyConfigured's
   * existing meaning). */
  configured: boolean;
  currencyMismatch: boolean;
  matched: ApprovalBandRow | null;
}

/**
 * The single source of truth for "does this commercial commitment need
 * Approval & Acceptance, and if so what shape" — replaces the old
 * Approval & Acceptance, and if so what shape" — replaces the old
 * env-var-driven `amount >= WORK_ORDER_WASLSIGN_THRESHOLD_AED` check
 * (quotes.service.ts's former defaultWorkflowMode). Called from exactly
 * three places: QuotesService.create (Direct Work, at the moment a quote —
 * the commercial commitment — is first recorded), QuoteRoundsService.award
 * (RFQ, at the moment a quote is selected/awarded — receiving a quote is
 * NOT a resolution point, only being selected is), and
 * WorkOrderVariationsService.create (a proposed variation, evaluated on
 * its own amount — see that service's doc comment for why, not the
 * resulting authorised total). Never call this from anywhere else, and
 * never re-implement the amount-to-workflow comparison outside this class.
 *
 * Shaped so future policy dimensions (property, maintenance category, work
 * type, procurement path, emergency work, variation-vs-original-quote) can
 * be added to `resolve`'s input and to ApprovalPolicyRule without changing
 * this class's callers — none of those dimensions are implemented yet,
 * deliberately, since nothing today requires them.
 */
export class ApprovalPolicyService {
  constructor(private readonly prisma: PrismaClient) {}

  async getPolicy(organisationId: string) {
    return this.prisma.organisationApprovalPolicy.findUnique({
      where: { organisationId },
      include: { rules: { orderBy: { minAmount: 'asc' } }, updatedByUser: true, createdBy: true },
    });
  }

  /**
   * Replaces the whole rule set atomically. Deliberately not a per-rule
   * CRUD API (unlike ContractorComplianceRequirement) — an amount-banded
   * policy only makes sense as one coherent, gapless, non-overlapping
   * ordered set, so editing is "redefine the bands," not "add one row."
   * minAmount for each band is derived here, never trusted from the
   * client: band 0 always starts at 0; band N starts exactly one cent
   * above band N-1's cap. This is what makes overlapping or gapped ranges
   * structurally impossible rather than merely validated.
   */
  async upsertPolicy(
    organisationId: string,
    actorUserId: string,
    input: UpsertApprovalPolicyInput,
  ) {
    const existing = await this.prisma.organisationApprovalPolicy.findUnique({
      where: { organisationId },
    });

    const ruleData = input.rules.map((rule, index) => {
      const minCents = index === 0 ? 0 : toCents(input.rules[index - 1]!.maxAmount as number) + 1;
      return {
        organisationId,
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
      const saved = await tx.organisationApprovalPolicy.upsert({
        where: { organisationId },
        create: {
          organisationId,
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

      // Replace-in-full: simplest correct way to guarantee the persisted
      // set is exactly the contiguous, gapless set just validated — a
      // partial per-row diff invites exactly the overlap/gap bugs this
      // design exists to prevent.
      await tx.approvalPolicyRule.deleteMany({ where: { policyId: saved.id } });
      await tx.approvalPolicyRule.createMany({
        data: ruleData.map((r) => ({ ...r, policyId: saved.id })),
      });

      await recordActivity(tx, {
        organisationId,
        actorUserId,
        eventType: 'APPROVAL_POLICY_UPDATED',
        entityType: 'OrganisationApprovalPolicy',
        entityId: saved.id,
        title: existing
          ? `Approval & Acceptance policy updated (${ruleData.length} rule${ruleData.length === 1 ? '' : 's'}, ${input.currencyCode}${input.enabled ? '' : ', disabled'})`
          : `Approval & Acceptance policy configured (${ruleData.length} rule${ruleData.length === 1 ? '' : 's'}, ${input.currencyCode})`,
      });

      return saved;
    });

    return this.getOwned(organisationId, policy.id);
  }

  private async getOwned(organisationId: string, policyId: string) {
    const policy = await this.prisma.organisationApprovalPolicy.findFirst({
      where: { id: policyId, organisationId },
      include: { rules: { orderBy: { minAmount: 'asc' } } },
    });
    if (!policy) throw new NotFoundError('Approval policy not found');
    return policy;
  }

  /** Disables (never deletes) the policy — rules are preserved so
   * re-enabling doesn't require re-entering them. A disabled policy
   * behaves identically to "not configured" for resolve(). */
  async disable(organisationId: string, actorUserId: string) {
    const existing = await this.prisma.organisationApprovalPolicy.findUnique({
      where: { organisationId },
    });
    if (!existing) throw new NotFoundError('Approval policy not found');
    if (!existing.enabled) return existing;

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.organisationApprovalPolicy.update({
        where: { organisationId },
        data: { enabled: false, updatedByUserId: actorUserId },
      });
      await recordActivity(tx, {
        organisationId,
        actorUserId,
        eventType: 'APPROVAL_POLICY_UPDATED',
        entityType: 'OrganisationApprovalPolicy',
        entityId: updated.id,
        title: 'Approval & Acceptance policy disabled',
      });
      return updated;
    });
  }

  /**
   * The one place an amount+currency ever becomes a required workflow.
   * Never throws for "no policy" or "currency mismatch" — both are valid,
   * safe states the caller must handle explicitly (see
   * ApprovalPolicyResolution.workflowMode's doc comment), not exceptions.
   */
  async resolve(
    organisationId: string,
    amount: number | string,
    currencyCode: string,
  ): Promise<ApprovalPolicyResolution> {
    const policy = await this.prisma.organisationApprovalPolicy.findUnique({
      where: { organisationId },
      include: { rules: { orderBy: { minAmount: 'asc' } } },
    });

    if (!policy || !policy.enabled || policy.rules.length === 0) {
      return {
        workflowMode: null,
        policyConfigured: false,
        currencyMismatch: false,
        policyId: policy?.id ?? null,
        policyCurrencyCode: policy?.currencyCode ?? null,
        matchedRuleId: null,
        minAmount: null,
        maxAmount: null,
        reason:
          'No Approval & Acceptance policy is configured for this organisation — choose a workflow manually.',
      };
    }

    if (policy.currencyCode !== currencyCode) {
      return {
        workflowMode: null,
        policyConfigured: true,
        currencyMismatch: true,
        policyId: policy.id,
        policyCurrencyCode: policy.currencyCode,
        matchedRuleId: null,
        minAmount: null,
        maxAmount: null,
        reason: `This amount is in ${currencyCode}, but the organisation's Approval & Acceptance policy is configured in ${policy.currencyCode} — no rule can be applied automatically. Choose a workflow manually.`,
      };
    }

    const amountCents = toCents(amount);
    const matched = policy.rules.find((rule) => {
      const minCents = toCents(rule.minAmount.toString());
      const maxCents = rule.maxAmount === null ? null : toCents(rule.maxAmount.toString());
      return amountCents >= minCents && (maxCents === null || amountCents <= maxCents);
    });

    if (!matched) {
      // Should be unreachable given upsertPolicy's contiguous/open-ended
      // guarantee — defensive fallback only, never silently NONE.
      return {
        workflowMode: null,
        policyConfigured: true,
        currencyMismatch: false,
        policyId: policy.id,
        policyCurrencyCode: policy.currencyCode,
        matchedRuleId: null,
        minAmount: null,
        maxAmount: null,
        reason: 'This amount did not match any configured band — choose a workflow manually.',
      };
    }

    const label = WORKFLOW_MODE_LABEL[matched.workflowMode];
    const reason =
      matched.maxAmount === null
        ? `Amounts of ${formatMoney(matched.minAmount.toString(), policy.currencyCode)} or more require ${label}, per organisation policy.`
        : matched.minAmount.toString() === '0.00'
          ? `Amounts up to ${formatMoney(matched.maxAmount.toString(), policy.currencyCode)} require ${label}, per organisation policy.`
          : `Amounts from ${formatMoney(matched.minAmount.toString(), policy.currencyCode)} to ${formatMoney(matched.maxAmount.toString(), policy.currencyCode)} require ${label}, per organisation policy.`;

    return {
      workflowMode: matched.workflowMode,
      policyConfigured: true,
      currencyMismatch: false,
      policyId: policy.id,
      policyCurrencyCode: policy.currencyCode,
      matchedRuleId: matched.id,
      minAmount: matched.minAmount.toString(),
      maxAmount: matched.maxAmount?.toString() ?? null,
      reason,
    };
  }

  private matchBand(rules: ApprovalBandRow[], amountCents: number): ApprovalBandRow | null {
    return (
      rules.find((rule) => {
        const minCents = toCents(rule.minAmount.toString());
        const maxCents = rule.maxAmount === null ? null : toCents(rule.maxAmount.toString());
        return amountCents >= minCents && (maxCents === null || amountCents <= maxCents);
      }) ?? null
    );
  }

  private async resolveOrgSide(
    organisationId: string,
    amountCents: number,
    currencyCode: string,
  ): Promise<PolicySideResolution> {
    const policy = await this.prisma.organisationApprovalPolicy.findUnique({
      where: { organisationId },
      include: { rules: { orderBy: { minAmount: 'asc' } } },
    });
    if (!policy || !policy.enabled || policy.rules.length === 0) {
      return { configured: false, currencyMismatch: false, matched: null };
    }
    if (policy.currencyCode !== currencyCode) {
      return { configured: true, currencyMismatch: true, matched: null };
    }
    return { configured: true, currencyMismatch: false, matched: this.matchBand(policy.rules, amountCents) };
  }

  private async resolvePropertySide(
    propertyId: string,
    amountCents: number,
    currencyCode: string,
  ): Promise<PolicySideResolution> {
    const policy = await this.prisma.propertyApprovalPolicy.findUnique({
      where: { propertyId },
      include: { rules: { orderBy: { minAmount: 'asc' } } },
    });
    if (!policy || !policy.enabled || policy.rules.length === 0) {
      return { configured: false, currencyMismatch: false, matched: null };
    }
    if (policy.currencyCode !== currencyCode) {
      return { configured: true, currencyMismatch: true, matched: null };
    }
    return { configured: true, currencyMismatch: false, matched: this.matchBand(policy.rules, amountCents) };
  }

  /** Combines two independently-sourced workflow-mode requirements into one
   * that satisfies both. `meetsOrExceedsRequirement` alone only produces a
   * total order when one side's gates are a subset of the other's — the
   * M3 architecture design doc §5.2 says to reuse it "as-is," but doesn't
   * spell out the one case it can't resolve by itself: an
   * APPROVAL_ONLY requirement from one level and a SIGNATURE_ONLY
   * requirement from the other are genuinely incomparable (neither
   * satisfies the other). Silently picking either would drop a mandated
   * gate, which "a property-specific rule must not silently weaken
   * organisation controls" (§5.2) rules out regardless of which direction
   * the conflict runs — so the only mode that satisfies both is
   * APPROVAL_THEN_SIGNATURE. */
  private combineWorkflowModes(a: WorkflowMode | null, b: WorkflowMode | null): WorkflowMode | null {
    if (a === null) return b;
    if (b === null) return a;
    if (meetsOrExceedsRequirement(a, b)) return a;
    if (meetsOrExceedsRequirement(b, a)) return b;
    return 'APPROVAL_THEN_SIGNATURE';
  }

  /**
   * The M3-extended resolution entry point — see ApprovalPolicyContext's
   * own doc comment for why this is additive rather than a signature
   * change to resolve(). Implements the merge algorithm in the M3
   * architecture design doc §5.2: each field is merged independently by
   * taking the stricter side, never a single "winning" policy object and
   * never a generic precedence DSL. An organisation or property side that
   * has no enabled, matching band contributes the neutral element for
   * whichever operator that field uses (false for the OR-merged fields,
   * true for the AND-merged emergencyBypassAllowed) — i.e. an unconfigured
   * level imposes no additional constraint, it simply defers entirely to
   * whichever level actually has an opinion.
   */
  async resolveWithPolicyContext(context: ApprovalPolicyContext): Promise<ApprovalRequirement> {
    const amountCents = toCents(context.amount);
    const [orgSide, propertySide, committeePolicy] = await Promise.all([
      this.resolveOrgSide(context.organisationId, amountCents, context.currencyCode),
      this.resolvePropertySide(context.propertyId, amountCents, context.currencyCode),
      this.prisma.committeeApprovalPolicy.findUnique({ where: { propertyId: context.propertyId } }),
    ]);

    const policyConfigured = orgSide.configured || propertySide.configured;
    const currencyMismatch = orgSide.currencyMismatch || propertySide.currencyMismatch;

    const workflowMode = this.combineWorkflowModes(
      orgSide.matched?.workflowMode ?? null,
      propertySide.matched?.workflowMode ?? null,
    );

    const requiresCommittee =
      (orgSide.matched?.requiresCommittee ?? false) || (propertySide.matched?.requiresCommittee ?? false);

    const rawRequiredApprovalCount = Math.max(
      orgSide.matched?.requiredApprovalCount ?? 0,
      propertySide.matched?.requiredApprovalCount ?? 0,
    );

    // Delegation can only carve a band out of a committee requirement that
    // the SAME level imposed, and only if every level that itself imposed
    // a committee requirement for this band agrees the amount falls under
    // its own delegation limit — a property-level mandatory-committee rule
    // can never be bypassed by an org-level delegation limit alone, or
    // vice versa (§5.2).
    const sidesRequiringCommittee = [orgSide.matched, propertySide.matched].filter(
      (band): band is ApprovalBandRow => band !== null && band.requiresCommittee,
    );
    const delegatedAuthorityApplies =
      requiresCommittee &&
      sidesRequiringCommittee.length > 0 &&
      sidesRequiringCommittee.every(
        (band) =>
          band.delegatedAuthorityLimit !== null &&
          amountCents <= toCents(band.delegatedAuthorityLimit.toString()),
      );

    const emergencyBypassAllowed =
      (orgSide.matched?.emergencyBypassAllowed ?? true) && (propertySide.matched?.emergencyBypassAllowed ?? true);

    const overBudgetRequiresCommittee =
      (orgSide.matched?.overBudgetRequiresCommittee ?? false) ||
      (propertySide.matched?.overBudgetRequiresCommittee ?? false);
    const overBudgetTriggeredCommittee =
      overBudgetRequiresCommittee && context.budgetImpact?.wouldGoNegative === true;

    const committeeApprovalRequired =
      (requiresCommittee && !delegatedAuthorityApplies) || overBudgetTriggeredCommittee;

    const requiredApprovalCount = committeeApprovalRequired
      ? rawRequiredApprovalCount > 0
        ? rawRequiredApprovalCount
        : (committeePolicy?.defaultRequiredApprovalCount ?? 1)
      : null;

    const emergencyBypassApplied =
      context.procurementPath === 'EMERGENCY_WORK' && emergencyBypassAllowed && committeeApprovalRequired;

    const reason = this.composePolicyContextReason({
      policyConfigured,
      currencyMismatch,
      currencyCode: context.currencyCode,
      workflowMode,
      committeeApprovalRequired,
      requiredApprovalCount,
      delegatedAuthorityApplies,
      overBudgetTriggeredCommittee,
      orgMatched: orgSide.matched !== null,
      propertyMatched: propertySide.matched !== null,
      // Property overrides org when both matched (same precedence the rest
      // of this method already applies) — used only to quote the matched
      // band's own amount range in the reason text below.
      matchedBand: propertySide.matched ?? orgSide.matched,
    });

    return {
      workflowMode,
      policyConfigured,
      currencyMismatch,
      reason,
      committeeApprovalRequired,
      requiredApprovalCount,
      delegatedAuthorityApplies,
      emergencyBypassApplied,
      overBudgetTriggeredCommittee,
      organisationRuleId: orgSide.matched?.id ?? null,
      propertyRuleId: propertySide.matched?.id ?? null,
    };
  }

  private composePolicyContextReason(args: {
    policyConfigured: boolean;
    currencyMismatch: boolean;
    currencyCode: string;
    workflowMode: WorkflowMode | null;
    committeeApprovalRequired: boolean;
    requiredApprovalCount: number | null;
    delegatedAuthorityApplies: boolean;
    overBudgetTriggeredCommittee: boolean;
    orgMatched: boolean;
    propertyMatched: boolean;
    matchedBand: ApprovalBandRow | null;
  }): string {
    if (!args.policyConfigured) {
      return 'No Approval & Acceptance policy is configured for this organisation or property — choose a workflow manually.';
    }
    if (args.currencyMismatch && args.workflowMode === null) {
      return `This amount is in ${args.currencyCode}, but the configured Approval & Acceptance policy uses a different currency — no rule can be applied automatically. Choose a workflow manually.`;
    }

    const parts: string[] = [];
    if (args.workflowMode) {
      const label = WORKFLOW_MODE_LABEL[args.workflowMode];
      const source =
        args.orgMatched && args.propertyMatched
          ? 'organisation and property policy'
          : args.propertyMatched
            ? 'property policy'
            : 'organisation policy';
      const band = args.matchedBand;
      const amountClause =
        band === null
          ? ''
          : band.maxAmount === null
            ? ` Amounts of ${formatMoney(band.minAmount.toString(), args.currencyCode)} or more`
            : band.minAmount.toString() === '0.00'
              ? ` Amounts up to ${formatMoney(band.maxAmount.toString(), args.currencyCode)}`
              : ` Amounts from ${formatMoney(band.minAmount.toString(), args.currencyCode)} to ${formatMoney(band.maxAmount.toString(), args.currencyCode)}`;
      parts.push(
        amountClause
          ? `${amountClause.trim()} require ${label}, per ${source}.`
          : `This amount requires ${label}, per ${source}.`,
      );
    }
    if (args.delegatedAuthorityApplies) {
      parts.push('Committee approval is bypassed under delegated authority for this amount.');
    } else if (args.committeeApprovalRequired) {
      const countLabel =
        args.requiredApprovalCount === 1
          ? 'at least 1 committee decision'
          : `at least ${args.requiredApprovalCount} committee decisions`;
      parts.push(
        args.overBudgetTriggeredCommittee
          ? `Committee approval (${countLabel}) is required because this would exceed the available budget.`
          : `Committee approval (${countLabel}) is required for this amount.`,
      );
    }
    return parts.length > 0 ? parts.join(' ') : 'No specific Approval & Acceptance requirement matched this amount.';
  }
}
