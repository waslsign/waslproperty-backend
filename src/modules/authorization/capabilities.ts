import type { PropertyRole } from '@prisma/client';

/**
 * Every property-scoped capability WaslProp currently backs with real
 * functionality, in one place — mirrors the existing PLATFORM_CAPABILITIES
 * pattern (src/platform/capabilities.ts). Controllers/services never check
 * `role === 'PROPERTY_MANAGER'`; they call the central AuthorizationService,
 * which resolves a role's effective capabilities and checks them here.
 *
 * `capability` is stored as a plain string (not a Prisma enum) on
 * OrganisationRolePermission deliberately: adding a new capability must
 * never require a schema migration, only a code change to this file plus
 * (optionally) an organisation override row. A capability that doesn't
 * appear in CAPABILITIES below is never granted, even if an override row
 * for it somehow exists (defensive — see AuthorizationService).
 *
 * Deliberately NOT included (no real functionality behind them yet):
 * - documents.* — no document storage feature exists.
 * - levies.*, funds.* — explicitly out of scope for this milestone (levy
 *   generation/UOE allocation and a standalone fund ledger belong to
 *   M16.3+ — see financials.* below for what M16.1 actually ships).
 * - approvals.* as a standalone resource — "Approval & Acceptance" is not
 *   a separate entity/route in this codebase; it's the workflow embedded
 *   in ContractorQuote (workflowMode/approve/reject) and WorkOrder status.
 *   See quotes.approve.
 */
export const CAPABILITIES = [
  'property.view',
  'property.manage',
  'spaces.view',
  'spaces.manage',
  'people.view',
  'people.manage',
  'maintenance.view',
  'maintenance.manage',
  'work_orders.view',
  'work_orders.manage',
  /** M6 — formal issuance (WorkOrdersService.issueWorkOrder) and
   * cancellation of an issued work order. Separate from work_orders.manage
   * for the same reason quotes.approve is separate from quotes.manage: an
   * irreversible, financially-consequential action (issuance creates a
   * PurchaseCommitment; see the M6 architecture design doc §4/§14) gets
   * its own narrower capability rather than riding along with ordinary
   * work-order editing. Not granted to FACILITY_MANAGER by default — same
   * PROPERTY_MANAGER-only default quotes.approve already uses. M6 final
   * remediation (design doc §20.1): default holders are PROPERTY_MANAGER
   * plus the organisation roles OWNER/ADMIN only — never a lot owner
   * (PropertyRole.OWNER), committee member, tenant/resident, agent or
   * facility manager by virtue of that role. Cancelling an issued work
   * order (or one with a commitment) requires it in addition to
   * work_orders.manage — enforced in WorkOrdersService.cancelWorkOrder. */
  'work_orders.issue',
  'contractors.view',
  'contractors.manage',
  /** Credentials/licences/insurance a contractor holds, and the
   * organisation's compliance requirements that judge them. Deliberately
   * separate from contractors.view/manage: seeing a contractor's basic
   * profile never implies seeing (or worse, verifying) their compliance
   * documents — see the contractor-compliance milestone report. */
  'contractor_compliance.view',
  'contractor_compliance.manage',
  /** Marking a credential VERIFIED/REJECTED is a meaningful trust decision,
   * not a data-entry action — held separately from
   * contractor_compliance.manage so an organisation can let more people add
   * credentials than can attest to their validity. */
  'contractor_compliance.verify',
  'quotes.view',
  'quotes.manage',
  'quotes.approve',
  'communications.view',
  'communications.send',
  'communications.manage',
  'analytics.view',
  'activity.view',
  /** Placeholder for the M11-A strata foundation — today this rides along
   * with property.view/property.manage at the route level (strata data
   * lives on Property/Space), included here so the catalogue is already
   * shaped for independent strata routes/screens later without a schema
   * change. Still subject to the STRATA_MANAGEMENT organisation feature
   * gate (src/modules/organisations/organisation-features.ts) — a
   * capability grant here never bypasses that jurisdiction check. */
  'strata.view',
  'strata.manage',
  /** M16.1 — Strata Financial Management foundation (financial onboarding,
   * opening position, reconciliation/activation). Mirrors strata.view/
   * strata.manage exactly: same default grants (see
   * DEFAULT_ROLE_CAPABILITIES — no PropertyRole holds financials.manage by
   * default, only org OWNER/ADMIN via AuthorizationService.can's blanket
   * bypass, until an organisation explicitly grants an override), same
   * "narrower than property.manage" rationale.
   */
  'financials.view',
  'financials.manage',
  /** M16.2.2 — General Ledger & Posting Engine. Gates the maker-checker
   * actions on posted financial history: closing/reopening an accounting
   * period, reversing a posted journal, generating the opening journal,
   * and editing the posting profile (account/fund role mappings). Not
   * granted to any PropertyRole by default (same convention as
   * financials.manage's own introduction) — only org OWNER/ADMIN hold it
   * via AuthorizationService.can's blanket bypass until an organisation
   * explicitly grants an override. Deliberately separate from
   * financials.manage: manage covers budgets/accounts/funds (reversible,
   * pre-posting data); approve covers actions on the immutable ledger
   * itself.
   */
  'financials.approve',
  /** Use the Wasl AI workspace and contextual "Investigate"/"Analyse with
   * Wasl AI" entry points — see the M14 milestone. Deliberately separate
   * from every other capability: holding e.g. maintenance.view never
   * implies ai.use, and ai.use never grants access to data the holder
   * couldn't otherwise see — every AI tool call still independently
   * re-checks the specific capability its underlying domain data requires
   * (see src/modules/ai/gateway/tool-gateway.ts). This capability gates
   * only "is this user allowed to use the assistant at all", one of three
   * ANDed conditions alongside the platform AI_ENABLED env var and the
   * organisation's own aiEnabled toggle — see AiService.isAiAvailableForUser.
   */
  'ai.use',
  /** Intelligent Scheme Onboarding — create/edit onboarding sessions and
   * upload source documents, including submitting a session for financial
   * approval (M15's property-documents router uses the same
   * "property.manage AND strata.manage" shape for its own
   * pre-property-exists flow, but onboarding sessions span strata AND
   * financial data and get a separate onboarding.approve for the Phase 5
   * approval action, so this gets its own capability rather than
   * overloading either existing one — same rationale as
   * financials.manage/financials.approve's original split). Not granted
   * to any PropertyRole by default (same convention as strata.manage/
   * financials.manage) — only org OWNER/ADMIN hold it via
   * AuthorizationService.can's blanket bypass until an organisation
   * explicitly grants an override. */
  'onboarding.manage',
  /** Phase 5 — grants the onboarding financial-approval action
   * (`POST .../approve-financial-approval`), moving a session from
   * AWAITING_FINANCIAL_APPROVAL to READY_TO_ACTIVATE. By explicit client
   * decision this does NOT enforce that the approver be a different
   * person from whoever submitted (financialApprovalSubmittedByUserId) —
   * the single onboarding operator, who already manually cross-verifies
   * the AI's extraction against the source documents through the Phase
   * 2/3 correction workflow, may hold both this and onboarding.manage and
   * perform both actions themselves. This capability still exists
   * separately so an organisation that wants to restrict who may finalize
   * a scheme's financial setup can do so — same convention as every other
   * capability here, not granted to any PropertyRole by default. */
  'onboarding.approve',
  /** M3 — view a committee approval request/submission pack scoped to the
   * caller's own currently-effective committee memberships (never a
   * blanket view of a property's maintenance/quote/financial data —
   * CommitteeDecisionService always re-derives scope from the caller's
   * own PropertyMembership rows, same pattern as listMyMemberships). The
   * necessary financial context for a decision travels with the
   * submission pack itself, not through financials.view — see the M3
   * architecture design doc §6.6 for why financials.view was removed from
   * COMMITTEE_MEMBER's defaults. Deliberately NOT named with a ".manage"
   * suffix — see committee.decide's own comment for why. */
  'committee.view',
  /** M3 — cast a collective committee decision through
   * CommitteeDecisionService only. Never implies, and is never implied
   * by, quotes.approve: a committee member casting a decision here can
   * never reach the single-actor QuotesService.approve()/
   * WorkOrderVariationsService.approve() endpoints directly, closing the
   * "a single committee member already holds quotes.approve today" gap
   * the M3 architecture design doc §1.2/§6.5 identified. Deliberately NOT
   * named with a ".manage" suffix: src/modules/auth/usePersona.ts's
   * useIsOperational hook on the frontend treats any `.manage`-suffixed
   * capability as "this is an operational/staff account" — a committee
   * member must keep landing on the resident portal shell, never the
   * staff operations shell (see the M1 StaffOnlyRoute/useIsOperational
   * fix this must not regress). */
  'committee.decide',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export function isCapability(value: string): value is Capability {
  return (CAPABILITIES as readonly string[]).includes(value);
}

/** Functional groups for the Roles & Permissions editor UI — display only,
 * not consulted by any authorization check. */
export const CAPABILITY_GROUPS: Array<{ label: string; capabilities: Capability[] }> = [
  {
    label: 'Properties & Spaces',
    capabilities: ['property.view', 'property.manage', 'spaces.view', 'spaces.manage'],
  },
  { label: 'People', capabilities: ['people.view', 'people.manage'] },
  { label: 'Maintenance', capabilities: ['maintenance.view', 'maintenance.manage'] },
  { label: 'Work Orders', capabilities: ['work_orders.view', 'work_orders.manage', 'work_orders.issue'] },
  {
    label: 'Contractors & Quotes',
    capabilities: [
      'contractors.view',
      'contractors.manage',
      'quotes.view',
      'quotes.manage',
      'quotes.approve',
    ],
  },
  {
    label: 'Contractor Compliance',
    capabilities: [
      'contractor_compliance.view',
      'contractor_compliance.manage',
      'contractor_compliance.verify',
    ],
  },
  {
    label: 'Communications',
    capabilities: ['communications.view', 'communications.send', 'communications.manage'],
  },
  { label: 'Visibility', capabilities: ['analytics.view', 'activity.view'] },
  { label: 'Strata', capabilities: ['strata.view', 'strata.manage'] },
  {
    label: 'Financial Management',
    capabilities: ['financials.view', 'financials.manage', 'financials.approve'],
  },
  { label: 'Wasl AI', capabilities: ['ai.use'] },
  { label: 'Scheme Onboarding', capabilities: ['onboarding.manage', 'onboarding.approve'] },
  { label: 'Committee', capabilities: ['committee.view', 'committee.decide'] },
];

/**
 * WaslProp system defaults per PropertyRole — the baseline every
 * organisation gets until it saves an override (see
 * OrganisationRolePermission). Conservative, derived from actual current
 * product semantics — never organisation-admin-equivalent.
 *
 * TENANT and RESIDENT deliberately get an EMPTY capability set here: their
 * portal access (own maintenance requests, own property/unit view,
 * announcements addressed to them) is handled by existing resident-specific
 * logic (e.g. MaintenanceService.list scoping to reportedByUserId) that
 * predates and is narrower than this capability system — a resident seeing
 * only their own request is intentionally NOT the same as granting
 * `maintenance.view` (which would let them see every request on the whole
 * property, including neighbours'). Capabilities here are strictly about
 * the OPERATIONAL/staff-like roles.
 */
export const DEFAULT_ROLE_CAPABILITIES: Record<PropertyRole, Capability[]> = {
  PROPERTY_MANAGER: [
    'property.view',
    'spaces.view',
    'spaces.manage',
    'people.view',
    'people.manage',
    'maintenance.view',
    'maintenance.manage',
    'work_orders.view',
    'work_orders.manage',
    'work_orders.issue',
    'contractors.view',
    'contractors.manage',
    'contractor_compliance.view',
    'contractor_compliance.manage',
    'contractor_compliance.verify',
    'quotes.view',
    'quotes.manage',
    'quotes.approve',
    'communications.view',
    'communications.send',
    'communications.manage',
    'analytics.view',
    'activity.view',
    'strata.view',
    'financials.view',
    'ai.use',
  ],
  FACILITY_MANAGER: [
    'property.view',
    'spaces.view',
    'maintenance.view',
    'maintenance.manage',
    'work_orders.view',
    'work_orders.manage',
    'contractors.view',
    'contractor_compliance.view',
    'quotes.view',
    'communications.view',
    'analytics.view',
    'activity.view',
    'ai.use',
  ],
  AGENT: [
    'property.view',
    'spaces.view',
    'people.view',
    'maintenance.view',
    'work_orders.view',
    'communications.view',
    'activity.view',
  ],
  /// M3 — quotes.approve and financials.view were removed from these
  /// defaults. Before M3, any COMMITTEE_MEMBER could unilaterally approve
  /// a quote/variation via the single-actor QuotesService.approve()/
  /// WorkOrderVariationsService.approve() endpoints, with zero quorum
  /// check — exactly the bug the client's M3 §4 instruction warned
  /// against (see the M3 architecture design doc §1.2/§6.5). The
  /// financial information a committee member needs for a specific
  /// decision now travels with that decision's submission pack
  /// (committee.view), not through a blanket financials.view grant (§6.6)
  /// — an organisation that wants a committee member to additionally
  /// browse the property's general financial module can still grant
  /// financials.view as an explicit OrganisationRolePermission override;
  /// it is simply no longer a default.
  COMMITTEE_MEMBER: [
    'property.view',
    'spaces.view',
    'people.view',
    'maintenance.view',
    'work_orders.view',
    'quotes.view',
    'communications.view',
    'activity.view',
    'strata.view',
    'committee.view',
    'committee.decide',
  ],
  /// PropertyRole.OWNER = a LOT OWNER / resident property owner — never
  /// the organisation owner (OrgRole.OWNER on OrganisationMembership, which
  /// AuthorizationService.can treats as full organisation access). Owning
  /// a lot grants no work_orders.* capability at all, so it can never
  /// preview/issue/cancel a work order or release its commitment (M6 final
  /// remediation, design doc §20.1).
  OWNER: [
    'property.view',
    'spaces.view',
    'maintenance.view',
    'activity.view',
    'strata.view',
    'financials.view',
  ],
  TENANT: [],
  RESIDENT: [],
};

/** Capabilities an organisation MEMBER already effectively has today
 * (every list/get route in these modules was open to any authenticated org
 * member with no role check at all) — preserved exactly as-is by the new
 * authorization model; MEMBER never loses or gains beyond this baseline
 * except by separately holding a PropertyMembership. See
 * AuthorizationService.can's own doc comment for the full reasoning. */
export const ORG_MEMBER_LEGACY_CAPABILITIES: ReadonlySet<Capability> = new Set([
  'property.view',
  'spaces.view',
  'people.view',
  'maintenance.view',
  'activity.view',
  'strata.view',
  'financials.view',
]);
