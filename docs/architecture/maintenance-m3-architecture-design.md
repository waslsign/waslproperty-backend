# WaslProp Maintenance Workflow M3 — Committee Management and Approval Policies: Architecture Design

Status: **DESIGN ONLY — not implemented.** No application code, Prisma migration, or schema change has
been applied as part of this document. This is the M3 architecture approval gate deliverable. Backend
commit `161ddeb` and frontend commit `6968235` (M2) remain the current HEAD of both repositories.

Scope note on terminology: this codebase has no separate `Scheme` entity. "Scheme" in the client's M3
brief and in the gap analysis means a `Property` with `isStrataManaged = true`. This document uses
"property" and "scheme" interchangeably for a strata-managed property, and says "general property"
explicitly whenever a non-strata property is meant.

---

## 1. Existing architecture and confirmed gaps

Confirmed directly against the current (post-M2) codebase, not assumed from the gap analysis alone.

### 1.1 What already exists and is reused as-is

| Capability | Where | Reused for M3 as |
|---|---|---|
| `COMMITTEE_MEMBER` as a `PropertyRole` value | `prisma/schema.prisma` enum `PropertyRole` | The membership role M3 extends — no new role enum needed |
| `PropertyMembership` (contact, role, space, status, startDate, endDate, ownershipSharePercent) | `prisma/schema.prisma` | Extended additively for committee position + enforced dates (§6) |
| Membership CRUD (`addPerson`, `assignExistingPerson`, `updateMembership`, `endMembership`) | `src/modules/people/people.service.ts` | Template and, where possible, direct extension point for committee membership management (§2, §6) |
| Capability model (`CAPABILITIES`, `DEFAULT_ROLE_CAPABILITIES`, `OrganisationRolePermission` override) | `src/modules/authorization/capabilities.ts`, `role-permissions.service.ts` | Unchanged mechanism; only `COMMITTEE_MEMBER`'s default grants change (§2.3) |
| `ApprovalPolicyService.resolve()` — org-level amount-banded workflow resolution | `src/modules/approval-policy/approval-policy.service.ts` | The single resolution function, extended (not replaced) (§4, §5) |
| `WorkflowMode` (`NONE`/`APPROVAL_ONLY`/`SIGNATURE_ONLY`/`APPROVAL_THEN_SIGNATURE`) + `requiredGates`/`meetsOrExceedsRequirement` | same file | Unchanged; remains the signature/approval-mechanics axis, orthogonal to the new committee axis |
| RFQ external-token pattern (`generateRfqToken`/`hashRfqToken`, `QuoteRoundInvitation.tokenHash`, unauthenticated `rfq-public.routes.ts`) | `src/lib/tokens.ts`, `src/modules/quotes/` | Cloned for the committee external link, with an added OTP binding step (§9) |
| `ContractorQuote`/`WorkOrderVariation` single-actor approve/reject (`approvalStatus`, `workflowMode`, `approvedByUserId`) | `src/modules/quotes/quotes.service.ts`, `src/modules/work-orders/work-order-variations.service.ts` | The transition target a committee decision ultimately drives — not replaced, invoked through a shared internal primitive (§3) |
| `PurchaseCommitment`/`PurchaseCommitmentEvent` (M2, encumbrance-only, never posts GL) | `src/modules/financials/purchase-commitment.service.ts` | Preserved unchanged; boundary clarified (§7) |
| `BudgetAvailabilityService.computeForBudgetLine` (read-time `plannedAmount − actual − outstandingCommitments`) | `src/modules/financials/budget-availability.service.ts` | Reused for the "budget impact" policy dimension and for release-time revalidation (§2, §6) |
| Activity/audit trail (`recordActivity`, `ActivityEvent`, filterable by `entityId`) | `src/modules/activity/` | Reused for committee membership and decision history — no new audit table |
| `authRateLimit.ts` (per-IP, windowed, test-safe) | `src/middlewares/authRateLimit.ts` | Pattern reused for OTP throttling (§9) |
| Provider-agnostic `EmailProvider.send()` | `src/lib/email/*` | Reused for OTP delivery and committee notifications — no new email infrastructure |

### 1.2 Confirmed gaps this design must close

1. **No property/scheme-level approval policy exists.** `OrganisationApprovalPolicy` is unique per
   `organisationId`; there is no property dimension at all. The service's own doc comment explicitly
   earmarks "property, maintenance category, work type, procurement path, emergency work" as future,
   unimplemented dimensions. This is genuinely new build, not an extension of a half-built feature.
2. **A single committee member can already unilaterally approve a quote today.** `COMMITTEE_MEMBER`'s
   default capability set (`capabilities.ts:249`) includes `quotes.approve` and `financials.view`. Any
   one committee member can call the existing single-actor `QuotesService.approve()` /
   `WorkOrderVariationsService.approve()` with no quorum check whatsoever. This is a live, pre-existing
   behaviour, not a hypothetical risk, and is the literal bug the client's §4 instruction warns against.
3. **Direct Work bypasses approval entirely.** `WorkOrdersService.create()` (Direct Work) never calls
   `ApprovalPolicyService.resolve()` and creates no `ContractorQuote`. `WorkOrdersService.updateStatus`'s
   `READY` gate (`work-orders.service.ts:304-397`) finds the "governing quote" via
   `governingQuote(workOrder)`; for Direct Work this is `null`, so `deriveWorkflowResult(null, null,
   null)` returns `NOT_REQUIRED` and `canReleaseWorkOrder` returns `true`. **A Direct Work order can
   move `DRAFT → READY` today with zero approval gate of any kind.**
4. **`WorkOrdersService.updateCost`** (`work-orders.service.ts:457-464`) is capability-gated
   (`work_orders.manage`, confirmed at the route) but has no business-rule gate: cost can be changed
   after a quote/variation has already been approved, with no re-validation and no invalidation of the
   existing approval. Not itself a committee-approval gap, but directly relevant to §6's "material
   change" rules and is closed by the same mechanism.
5. **`PurchaseCommitmentService.createCommitment` is a free-standing manual action.** It is gated only
   by `financials.manage` and has no dependency on `WorkOrder.status` or on any approval/committee
   state. A manager holding `financials.manage` can create a commitment for a work order that has not
   passed (or has failed) its approval/committee gate. This is the exact risk the client's §9 flags
   against the M2 panel.
6. **No OTP, identity-verification, or comment/clarification infrastructure exists anywhere in the
   codebase.** Confirmed by repository-wide search. The RFQ token pattern treats bearer possession as
   sufficient identity for a contractor's quote response — acceptable there (a company quoting is not a
   named individual casting a binding vote), but explicitly insufficient per the client's §7 instruction
   for a committee member's binding financial decision. This is new build, not an extension.
7. **`ProcurementPath.EMERGENCY_WORK` exists in the schema and OpenAPI enum only** — grep across
   `src/modules` (excluding tests) shows zero service logic branches on it. It is a placeholder with no
   behaviour today.
8. **`PropertyMembership`'s `startDate`/`endDate` are recorded but never enforced.**
   `AuthorizationService.getPropertyCapabilitiesForContact` filters only on `status: 'ACTIVE'`; it never
   checks `startDate <= now <= endDate`. In practice this has been harmless because no existing code
   path ever sets a future `startDate` (`assignExistingPerson` always uses `new Date()`) or a future
   `endDate` (`endMembership` always sets `endDate` to the same instant it sets `status: 'ENDED'`) — so
   every historical row already satisfies `startDate <= now` and has `endDate` either `null` or `<= now`.
   Enforcing the window is therefore safe to add without a backfill, but it is a real, previously-latent
   gap once committee terms with a fixed future commencement/expiry date are introduced.
9. **The three §11 permission/routing issues the gap analysis raised against a future committee feature
   were already fixed in M1** (`StaffOnlyRoute` re-added to the staff work-order detail route,
   `useIsOperational` confirmed correct, financial routes confirmed capability-gated) — verified against
   the M1 completion report. M3's committee portal starts from a clean base; no re-fix needed here, only
   non-regression testing.

---

## 2. Proposed entity relationship diagram

```
Organisation
  │
  ├─ OrganisationApprovalPolicy (existing) ──< ApprovalPolicyRule (existing, extended — §4)
  │
  └─ Property ("scheme" when isStrataManaged)
       │
       ├─ PropertyApprovalPolicy (NEW) ──< PropertyApprovalPolicyRule (NEW)
       │
       ├─ PropertyMembership (existing, extended)  [role = COMMITTEE_MEMBER subset]
       │      │  + committeePosition (NEW nullable field)
       │      │  + startDate / endDate (existing fields, NOW ENFORCED)
       │      │
       │      ├──< CommitteeApprovalEligibleApprover (NEW) >── CommitteeApprovalRequest
       │      └──< CommitteeDecision (NEW)                  >── CommitteeApprovalRequest
       │
       └─ MaintenanceRequest
              │
              ├──< CommitteeSubmissionPack (NEW, versioned, immutable)
              │         └── supersededByPackId → CommitteeSubmissionPack (self)
              │
              └──< CommitteeApprovalRequest (NEW)
                        │  supersededByRequestId → CommitteeApprovalRequest (self)
                        │  → CommitteeSubmissionPack (the version being decided)
                        │
                        ├──< CommitteeApprovalEligibleApprover (NEW, snapshot)
                        ├──< CommitteeDecision (NEW, ≤1 per eligible approver, immutable)
                        ├──< CommitteeApprovalComment (NEW, append-only, not unique-constrained)
                        └──< CommitteeApprovalToken (NEW) ── 1:1 per eligible approver per request
                                  + OTP fields (hash, expiry, attempts, verifiedAt)

WorkOrder (existing)
  ├─ quotes: ContractorQuote[] (existing)
  │     Direct Work now ALSO produces exactly one ContractorQuote (§3.2) — closes the bypass
  │     without adding a parallel release-gate mechanism
  └─ purchaseCommitment: PurchaseCommitment? (existing, M2 — unchanged, §7)
```

No new top-level "workflow engine" entity is introduced. Every new entity hangs off either
`Property`/`PropertyMembership` (committee membership/authority) or `MaintenanceRequest`/`WorkOrder`
(the decision/submission-pack lifecycle), consistent with "extend, don't parallel."

---

## 3. Prisma schema changes

All changes below are additive (new nullable fields, new models) except the removal of
`COMMITTEE_MEMBER`'s default capabilities, which is a data/config change in `capabilities.ts`, not a
schema change. **Nothing in this section has been applied.**

### 3.1 `PropertyMembership` — additive extension

```prisma
enum CommitteePosition {
  CHAIR
  SECRETARY
  TREASURER
  MEMBER
}

model PropertyMembership {
  // ...existing fields unchanged...

  /// Only meaningful when role == COMMITTEE_MEMBER. Purely descriptive/
  /// organisational — carries NO implicit decision authority by itself.
  /// Decision authority is a separate concept (CommitteeApprovalEligibleApprover).
  committeePosition CommitteePosition?

  eligibleForRequests CommitteeApprovalEligibleApprover[]
  decisions           CommitteeDecision[]
}
```

`startDate`/`endDate` fields are unchanged in shape; only their *enforcement* changes (§6.2).

### 3.2 Direct Work — close the bypass by always producing a governing quote

No new field on `WorkOrder`. Instead, `WorkOrdersService.create()` (Direct Work path) is changed to
also create exactly one `ContractorQuote` row in the same transaction, representing the direct-work
commercial commitment (`amount = estimatedCost`, `contractorId` = the assigned contractor if known at
creation time or set when `assignContractor` runs, `source = 'DIRECT_WORK'` — a new
`ContractorQuoteSource` enum value). This makes `governingQuote(workOrder)` — already the single
existing release-gate lookup — never `null` for a Direct Work order, so the *existing*
`deriveWorkflowResult`/`canReleaseWorkOrder` gate automatically covers Direct Work with no new
parallel gate. `ApprovalPolicyService.resolve()` is called at the same point `QuoteRoundsService.award`
already calls it, against this synthetic quote's amount.

This is flagged explicitly for implementation-time care: confirm nothing in the existing codebase or
frontend assumes "Direct Work work orders have zero `ContractorQuote` rows" before relying on this.

### 3.3 Approval policy extension — symmetric shape, org and property level

```prisma
// Existing model, extended with new nullable/defaulted fields:
model ApprovalPolicyRule {
  // ...existing fields unchanged (minAmount, maxAmount, workflowMode)...

  /// Independent of workflowMode — workflowMode governs HOW a decision is
  /// recorded (approval/signature mechanics); this governs WHO must make
  /// it (an individual manager vs. the scheme committee).
  requiresCommittee Boolean @default(false)

  /// Null = use the committee's own configured default quorum
  /// (CommitteeApprovalPolicy.defaultRequiredApprovalCount, §4.2).
  /// Non-null overrides it for amounts in this specific band.
  requiredApprovalCount Int?

  /// Amounts at or below this figure bypass requiresCommittee even if the
  /// band above says true — the "delegated expenditure authority" the
  /// client's §3 asks for. Null = no delegation carve-out for this band.
  delegatedAuthorityLimit Decimal? @db.Decimal(12, 2)

  /// Only consulted when procurementPath = EMERGENCY_WORK. true = work may
  /// proceed without upfront committee approval, subject to mandatory
  /// retrospective ratification (§5.5). Never applies to non-emergency work.
  emergencyBypassAllowed Boolean @default(false)

  /// If resolve()'s computed budget impact is negative for this amount
  /// band, committee approval is required regardless of requiresCommittee
  /// above (an OR, never an override that can turn requiresCommittee off).
  overBudgetRequiresCommittee Boolean @default(true)
}

/// New — scheme/property-specific override of the organisation's policy.
/// Mirrors OrganisationApprovalPolicy's shape exactly (same field names,
/// same replace-whole-ruleset-atomically convention) so the precedence
/// merge in §5 is a simple pairwise comparison, not a second code path.
model PropertyApprovalPolicy {
  id             String  @id @default(cuid())
  organisationId String
  propertyId     String  @unique
  currencyCode   String
  enabled        Boolean @default(true)

  createdByUserId String
  updatedByUserId String?
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt

  organisation Organisation                 @relation(fields: [organisationId], references: [id])
  property     Property                     @relation(fields: [propertyId], references: [id])
  createdBy    User                         @relation("PropertyApprovalPolicyCreatedBy", fields: [createdByUserId], references: [id])
  updatedByUser User?                       @relation("PropertyApprovalPolicyUpdatedBy", fields: [updatedByUserId], references: [id])
  rules        PropertyApprovalPolicyRule[]

  @@map("property_approval_policies")
}

model PropertyApprovalPolicyRule {
  id             String @id @default(cuid())
  organisationId String
  propertyId     String
  policyId       String

  minAmount Decimal  @db.Decimal(12, 2)
  maxAmount Decimal? @db.Decimal(12, 2)

  workflowMode                WorkflowMode
  requiresCommittee           Boolean  @default(false)
  requiredApprovalCount       Int?
  delegatedAuthorityLimit     Decimal? @db.Decimal(12, 2)
  emergencyBypassAllowed      Boolean  @default(false)
  overBudgetRequiresCommittee Boolean  @default(true)

  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  organisation Organisation           @relation(fields: [organisationId], references: [id])
  property     Property               @relation(fields: [propertyId], references: [id])
  policy       PropertyApprovalPolicy @relation(fields: [policyId], references: [id], onDelete: Cascade)

  @@index([organisationId])
  @@index([propertyId])
  @@index([policyId])
  @@map("property_approval_policy_rules")
}

/// Scheme-level defaults that aren't amount-banded — quorum default and
/// whether committee requirements apply at all for this property. Kept
/// separate from PropertyApprovalPolicy (the amount-banded table) because
/// these are single-value settings, not a ruleset — folding them into the
/// same row avoids a second "is committee management even configured for
/// this property" boolean living somewhere else.
model CommitteeApprovalPolicy {
  id             String  @id @default(cuid())
  organisationId String
  propertyId     String  @unique
  enabled        Boolean @default(false)

  /// Used whenever a matched rule's requiredApprovalCount is null. A fixed
  /// count, never a percentage — see §4.3 for why percentage-of-committee
  /// is deliberately out of scope for M3.
  defaultRequiredApprovalCount Int @default(1)

  /// How many days a committee approval request remains decidable before
  /// it auto-expires (status -> EXPIRED). Expired requests block work order
  /// release exactly like a pending one — expiry is not an implicit approval.
  requestExpiryDays Int @default(14)

  /// Grace period for retrospective ratification of EMERGENCY_WORK that
  /// bypassed upfront approval (§5.5).
  emergencyRatificationGraceDays Int @default(7)

  createdByUserId String
  updatedByUserId String?
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt

  organisation Organisation @relation(fields: [organisationId], references: [id])
  property     Property     @relation(fields: [propertyId], references: [id])

  @@map("committee_approval_policies")
}
```

### 3.4 Committee decision entities

```prisma
enum CommitteeApprovalRequestStatus {
  PENDING
  APPROVED
  REJECTED
  EXPIRED
  SUPERSEDED
}

/// Why a request resolved the way it did — set once, on the terminal
/// transition, purely for reporting/traceability (never re-derived from
/// decisions after the fact, since decisions remain mutable-looking
/// history otherwise).
enum CommitteeApprovalOutcome {
  QUOTE_APPROVED
  ALL_QUOTES_REJECTED
  JOB_REJECTED
  EXPIRED_NO_QUORUM
  SUPERSEDED_BY_MATERIAL_CHANGE
}

enum CommitteeDecisionType {
  APPROVE_QUOTE
  REJECT_ALL_QUOTES
  REJECT_JOB
  ABSTAIN
}

enum CommitteeDecisionChannel {
  PORTAL
  EXTERNAL_LINK
}

model CommitteeApprovalRequest {
  id                   String @id @default(cuid())
  organisationId       String
  propertyId           String
  maintenanceRequestId String
  submissionPackId     String

  status  CommitteeApprovalRequestStatus @default(PENDING)
  outcome CommitteeApprovalOutcome?

  /// Frozen at creation — see ApprovalPolicyResolution's own doc comment
  /// for why (a later policy edit must never retroactively change what an
  /// in-flight request requires).
  requiredApprovalCount  Int
  approvalPolicySnapshot Json

  supersededByRequestId String? @unique

  createdByUserId String
  createdAt       DateTime  @default(now())
  expiresAt       DateTime?
  decidedAt       DateTime?

  organisation       Organisation           @relation(fields: [organisationId], references: [id])
  property           Property               @relation(fields: [propertyId], references: [id])
  maintenanceRequest MaintenanceRequest     @relation(fields: [maintenanceRequestId], references: [id])
  submissionPack     CommitteeSubmissionPack @relation(fields: [submissionPackId], references: [id])
  createdBy          User                   @relation("CommitteeApprovalRequestCreatedBy", fields: [createdByUserId], references: [id])
  supersededBy       CommitteeApprovalRequest?  @relation("CommitteeApprovalRequestSupersession", fields: [supersededByRequestId], references: [id])
  supersedes         CommitteeApprovalRequest?  @relation("CommitteeApprovalRequestSupersession")

  eligibleApprovers CommitteeApprovalEligibleApprover[]
  decisions         CommitteeDecision[]
  comments          CommitteeApprovalComment[]
  tokens            CommitteeApprovalToken[]

  @@index([organisationId])
  @@index([propertyId])
  @@index([maintenanceRequestId])
  @@map("committee_approval_requests")
}

/// Snapshot of who was entitled to decide, taken at request-creation time
/// (or re-taken fresh at new-version creation, §6.3) — never re-derived
/// live from current membership once the request exists, so a later
/// membership change doesn't silently add or remove voters mid-review.
model CommitteeApprovalEligibleApprover {
  id                   String @id @default(cuid())
  requestId            String
  propertyMembershipId String

  request    CommitteeApprovalRequest @relation(fields: [requestId], references: [id])
  membership PropertyMembership       @relation(fields: [propertyMembershipId], references: [id])

  @@unique([requestId, propertyMembershipId])
  @@index([requestId])
  @@map("committee_approval_eligible_approvers")
}

/// Exactly one row per (requestId, propertyMembershipId) — the DB
/// constraint, not application logic alone, is what makes "a decision must
/// never be counted more than once" structurally true. Immutable: no
/// update path exists, only insert.
model CommitteeDecision {
  id                   String @id @default(cuid())
  requestId            String
  propertyMembershipId String

  decisionType    CommitteeDecisionType
  approvedQuoteId String?  // required iff decisionType == APPROVE_QUOTE
  rejectionReason String?  // required iff decisionType == REJECT_JOB
  conflictOfInterest Boolean @default(false) // meaningful only with ABSTAIN
  comment         String?
  channel         CommitteeDecisionChannel

  decidedAt DateTime @default(now())

  request    CommitteeApprovalRequest @relation(fields: [requestId], references: [id])
  membership PropertyMembership       @relation(fields: [propertyMembershipId], references: [id])
  approvedQuote ContractorQuote?      @relation(fields: [approvedQuoteId], references: [id])

  @@unique([requestId, propertyMembershipId])
  @@index([requestId])
  @@index([requestId, approvedQuoteId])
  @@map("committee_decisions")
}

/// Clarification/comment thread — deliberately NOT unique-constrained per
/// approver, so a member can ask several questions before casting their
/// one, final, immutable decision above.
model CommitteeApprovalComment {
  id                   String  @id @default(cuid())
  requestId            String
  propertyMembershipId String?  // null when authored by the responsible manager, not a committee member
  authorUserId         String?

  body    String
  channel CommitteeDecisionChannel

  createdAt DateTime @default(now())

  request    CommitteeApprovalRequest @relation(fields: [requestId], references: [id])
  membership PropertyMembership?      @relation(fields: [propertyMembershipId], references: [id])

  @@index([requestId])
  @@map("committee_approval_comments")
}
```

### 3.4.1 Chokepoint #3 additive extension — variation-subject committee decisions

**Implemented.** Rather than introduce a parallel, variation-specific committee entity set, the
existing committee decision architecture above was extended additively, per the client's explicit
instruction to "prefer extending the existing `CommitteeDecision` and approval request architecture
rather than introducing separate variation-specific committee entities":

- `CommitteeSubmissionPack` gains `variationId String?` — a real foreign key to `WorkOrderVariation`
  (unlike `selectedQuoteId`, which is a loose, non-FK reference; strengthened here since this is the
  one field every downstream consumer branches on) — and `variationSnapshot Json?` (original amount,
  previously-approved-variations total, proposed delta, revised total expenditure, attachment ids).
  A pack's **subject** (quote vs. variation) is determined entirely by `variationId` being null vs.
  non-null — never a separate `subjectType` discriminator field. `quotesSnapshot`/`selectedQuoteId`
  remain populated on a variation-subject pack purely as read-only background context (a committee
  reviewing a variation can still see the original quote it varies), never as something a
  variation-subject decision acts on.
- `CommitteeDecision` gains `approvedVariationId String?`, with a real FK to `WorkOrderVariation`, plus
  two new `CommitteeDecisionType` values (`APPROVE_VARIATION`, `REJECT_VARIATION` — no
  `REJECT_ALL_VARIATIONS` counterpart to `REJECT_ALL_QUOTES`, since exactly one variation is ever under
  review per request) and two new `CommitteeApprovalOutcome` values (`VARIATION_APPROVED`,
  `VARIATION_REJECTED`).
- **"No decision approving both a quotation and a variation"** (client requirement) is enforced
  structurally, not merely by application logic: a hand-added `CHECK` constraint,
  `committee_decisions_target_consistency` (mirroring the precedent in
  `20260911062414_m10_5_platform_auth/migration.sql`'s `sessions_type_organisation_consistency`, since
  Prisma's schema DSL has no multi-column CHECK attribute), ties each `decisionType` to exactly the
  right one of `approvedQuoteId`/`approvedVariationId` being non-null and the other being null — a row
  with `APPROVE_QUOTE` and a non-null `approvedVariationId`, or vice versa, is rejected at the database
  level regardless of what application code attempts. `CommitteeDecisionService.recordDecision` also
  validates the pack-subject-vs-decision-type match before insert, so a mismatch surfaces as an
  ordinary 409 `ConflictError`, not a raw Postgres constraint violation.
- **Migration sequencing:** the enum `ADD VALUE` statements had to be split into their own migration,
  separate from the one adding the columns/FKs/CHECK constraint that reference those new values —
  Postgres forbids using a newly-added enum value within the same transaction that added it.
- Rejection/abstention decisions and backward compatibility with existing quotation decisions are both
  automatic consequences of this being an additive extension of the same tables: every existing
  `APPROVE_QUOTE`/`REJECT_ALL_QUOTES`/`REJECT_JOB`/`ABSTAIN` row, and every existing quote-subject pack
  (`variationId` staying null), is untouched by this migration.
- Organisation/property/submission-version isolation is inherited for free from the existing
  `CommitteeApprovalRequest`/`CommitteeSubmissionPack` scoping (§3.4 above) — no new isolation
  dimension was introduced; a variation-subject request is scoped by `organisationId`/`propertyId`
  exactly like a quote-subject one.

See `work-order-variations.service.ts`, `committee-submission-pack.service.ts`'s `prepareVariationPack`,
`committee-approval-request.service.ts`'s `createVariationRequest`/`listForVariation`, and
`committee-decision.service.ts`'s subject-validation block for the service-layer implementation, and
`work-order-variation-committee.test.ts` for the integration coverage.

### 3.5 Versioned submission pack

```prisma
model CommitteeSubmissionPack {
  id                   String @id @default(cuid())
  organisationId       String
  propertyId           String
  maintenanceRequestId String

  /// Monotonic per maintenanceRequestId, starting at 1. Never reused.
  version Int

  // --- Immutable snapshot fields, frozen at creation, never updated ---
  scopeDescription             String
  managerNotes                 String?
  financialAllocationSnapshot  Json  // fund/account/budgetLine/estimatedExpenditure at pack time
  budgetAvailabilitySnapshot   Json  // BudgetAvailabilityView at pack time — see §6.4 on why this is never trusted at release time
  quotesSnapshot               Json  // [{quoteId, contractorId, amount, currencyCode, complianceSnapshot, attachmentIds}]
  selectedQuoteId              String?
  propertyAndLocationSnapshot  Json  // property/space display fields, in case they change later

  supersededByPackId String? @unique
  preparedByUserId   String
  createdAt          DateTime @default(now())

  organisation       Organisation         @relation(fields: [organisationId], references: [id])
  property           Property             @relation(fields: [propertyId], references: [id])
  maintenanceRequest MaintenanceRequest   @relation(fields: [maintenanceRequestId], references: [id])
  preparedBy         User                 @relation("CommitteeSubmissionPackPreparedBy", fields: [preparedByUserId], references: [id])
  supersededBy       CommitteeSubmissionPack? @relation("CommitteeSubmissionPackSupersession", fields: [supersededByPackId], references: [id])
  supersedes         CommitteeSubmissionPack? @relation("CommitteeSubmissionPackSupersession")
  approvalRequests   CommitteeApprovalRequest[]

  @@unique([maintenanceRequestId, version])
  @@map("committee_submission_packs")
}
```

### 3.6 External token + OTP

```prisma
model CommitteeApprovalToken {
  id                   String @id @default(cuid())
  organisationId       String
  requestId            String
  propertyMembershipId String

  tokenHash      String    @unique
  tokenExpiresAt DateTime
  revokedAt      DateTime?

  /// OTP state lives on the same row as the access token it belongs to —
  /// one token, one OTP lifecycle, never a separate table to keep in sync.
  otpCodeHash   String?
  otpExpiresAt  DateTime?
  otpAttempts   Int       @default(0)
  otpRequestedAt DateTime?
  otpVerifiedAt  DateTime?  // set + otpCodeHash cleared atomically on success; single-use

  createdByUserId String
  createdAt       DateTime @default(now())

  organisation Organisation             @relation(fields: [organisationId], references: [id])
  request      CommitteeApprovalRequest @relation(fields: [requestId], references: [id])
  membership   PropertyMembership       @relation(fields: [propertyMembershipId], references: [id])
  createdBy    User                     @relation("CommitteeApprovalTokenCreatedBy", fields: [createdByUserId], references: [id])

  @@unique([requestId, propertyMembershipId])
  @@index([organisationId])
  @@map("committee_approval_tokens")
}
```

### 3.7 New enum values on existing types

- `ContractorQuoteSource` gains `DIRECT_WORK` (alongside existing `MANUAL`/`CONTRACTOR_PORTAL`).
- `ActivityEventType` gains: `COMMITTEE_MEMBER_ADDED`, `COMMITTEE_MEMBERSHIP_ENDED`,
  `COMMITTEE_POSITION_CHANGED`, `COMMITTEE_APPROVAL_POLICY_UPDATED`, `COMMITTEE_SUBMISSION_PACK_PREPARED`,
  `COMMITTEE_APPROVAL_REQUESTED`, `COMMITTEE_DECISION_RECORDED`, `COMMITTEE_APPROVAL_RESOLVED`,
  `COMMITTEE_APPROVAL_SUPERSEDED` — all following the existing naming/granularity convention
  (one event per meaningful state transition, never per-field).

---

## 4. Approval policy configuration model

Deliberately **not** a generic rules/condition engine. The configuration surface is two amount-banded
tables with an identical row shape (§3.3) plus one small per-property settings row
(`CommitteeApprovalPolicy`). This satisfies "minimal, maintainable... avoid unnecessary complexity"
while covering every dimension the client listed:

| Client-listed dimension | How it's represented |
|---|---|
| Organisation default | `OrganisationApprovalPolicy` + `ApprovalPolicyRule` (existing, extended) |
| Property/scheme policy | `PropertyApprovalPolicy` + `PropertyApprovalPolicyRule` (new, same shape) |
| Expenditure amount + currency | `minAmount`/`maxAmount`/band `currencyCode` (existing mechanism, unchanged) |
| Manager delegated authority | `delegatedAuthorityLimit` per band |
| Committee approval threshold | `requiresCommittee` + `requiredApprovalCount` (or property default) |
| Emergency approval pathway | `emergencyBypassAllowed`, consulted only when `procurementPath = EMERGENCY_WORK` |
| Over-budget approval requirement | `overBudgetRequiresCommittee`, consulted against `BudgetAvailabilityService` output |
| Work order variation rules | Same bands, applied to the variation's own delta (§5.4) |

### 4.1 Why two tables, not one generic table with a `scope` discriminator

A single polymorphic table (`scope: ORG | PROPERTY`, nullable `propertyId`) was considered and
rejected: it would require every query to filter on `scope`, makes the uniqueness constraint
(`@@unique([organisationId])` vs. `@@unique([propertyId])`) awkward to express in one table, and gains
nothing — the two policies are never queried together, only resolved independently and merged in
application code (§5). Two small tables with identical row shape is simpler and is exactly the
`OrganisationApprovalPolicy`/`ApprovalPolicyRule` pattern already in production, copy-pasted with a
`propertyId` instead of relying on `organisationId` alone.

### 4.2 Why `requiredApprovalCount` is a plain integer, never a percentage

The client's instruction is explicit: "Support configurable approval counts or supported voting
thresholds... Do not hardcode majority voting as a statutory requirement." A fixed count (e.g. "any 2 of
the committee") is configured directly by the organisation and requires no runtime knowledge of
committee size. A percentage-of-committee threshold (e.g. "simple majority") would require recomputing
against the *current* eligible-approver count every time, which interacts awkwardly with mid-review
membership changes (§6.3) and reopens exactly the "statutory majority" assumption the client told us not
to hardcode. **Recommended default, not yet client-confirmed:** organisations that want "majority of a
5-person committee" configure `requiredApprovalCount = 3` directly. If a client later wants true
percentage-of-current-committee semantics, that is a scoped future extension, not blocking M3.

### 4.3 Why `CommitteeApprovalPolicy` is a separate row from `PropertyApprovalPolicy`

`PropertyApprovalPolicy.enabled` only means "this property has an amount-banded override of the org
policy." Whether *committee management itself* is switched on for a property is a different, coarser
question (a property can be strata-managed with a configured committee roster but still have zero
approval-policy override, inheriting the org's amount bands verbatim while still requiring committee
sign-off per the org policy's own `requiresCommittee` flags). Keeping these as two independently
toggleable settings avoids forcing every property that wants committee requirements to also define a
full custom amount-banded ruleset.

---

## 5. Policy resolution and precedence rules

### 5.1 Extended `resolve()` signature

```ts
export interface ApprovalPolicyContext {
  organisationId: string;
  propertyId: string;
  amount: number | string;
  currencyCode: string;
  procurementPath: ProcurementPath;
  maintenanceCategory?: MaintenanceCategory;
  priority?: MaintenancePriority; // "urgency"
  isVariation: boolean;
  /** Pre-computed by the caller via BudgetAvailabilityService — resolve()
   * never queries financials itself, keeping it a pure merge function. */
  budgetImpact?: { available: string; wouldGoNegative: boolean } | null;
}

export interface ApprovalRequirement {
  // Existing fields, unchanged meaning:
  workflowMode: WorkflowMode | null;
  policyConfigured: boolean;
  currencyMismatch: boolean;
  reason: string;

  // New:
  committeeApprovalRequired: boolean;
  requiredApprovalCount: number | null; // null only if committeeApprovalRequired is false
  delegatedAuthorityApplies: boolean;   // true if a delegatedAuthorityLimit carve-out bypassed committee
  emergencyBypassApplied: boolean;      // true if EMERGENCY_WORK + emergencyBypassAllowed let work proceed pre-approval
  overBudgetTriggeredCommittee: boolean;

  // Traceability — which policy level produced each half of the result:
  organisationRuleId: string | null;
  propertyRuleId: string | null;
}
```

`resolve()` keeps its existing three call sites (quote creation, RFQ award, variation creation) and
gains the one new call site identified in §1.2.3 (Direct Work, via the synthetic quote in §3.2). No
caller outside `ApprovalPolicyService` ever re-implements this comparison — unchanged invariant from
today.

### 5.2 Resolution algorithm (deterministic, no generic engine)

1. Resolve the **organisation** band for `amount`/`currencyCode` exactly as today (§1 of
   `approval-policy.service.ts`, unchanged). If no org policy is configured/enabled, the organisation
   side contributes an "unconstrained" result (`workflowMode: null`, `requiresCommittee: false`, etc.) —
   identical to today's "no floor enforced" semantics.
2. If a `PropertyApprovalPolicy` exists, is `enabled`, and its `currencyCode` matches, resolve the
   **property** band for the same amount. Otherwise the property side also contributes "unconstrained."
3. **Merge, per field, by taking the stricter side — never a weighted average, never a single
   "winning" policy object:**

   | Field | Merge rule |
   |---|---|
   | `workflowMode` | `meetsOrExceedsRequirement`-stronger of the two (existing comparator, reused as-is) |
   | `requiresCommittee` | `OR` — true if either side says true |
   | `requiredApprovalCount` | `MAX` of the two (treating "not required" as 0); falls back to `CommitteeApprovalPolicy.defaultRequiredApprovalCount` if both sides left it null but `requiresCommittee` ended up true |
   | `delegatedAuthorityLimit` carve-out | Applied **only if both sides either have no `requiresCommittee`-band conflict, or both explicitly permit delegation at this amount** — i.e. delegation can never let a property-level mandatory-committee rule be bypassed by an org-level delegation limit alone, or vice versa; both levels must agree delegation applies |
   | `emergencyBypassAllowed` | `AND` — both levels must allow the bypass, never just one |
   | `overBudgetRequiresCommittee` | `OR` |

   This "strictest wins per independent field" rule is what makes "a property-specific rule must not
   silently weaken mandatory organisation controls" structurally true without a generic precedence DSL:
   there is no notion of one policy "overriding" the other, only each field independently tightening.

4. `committeeApprovalRequired` in the final `ApprovalRequirement` is `true` if the merged
   `requiresCommittee` is true **and** the amount exceeds any applicable `delegatedAuthorityLimit`
   carve-out, **or** if `overBudgetRequiresCommittee` is true and `budgetImpact.wouldGoNegative` is true
   — the budget-impact check is an unconditional `OR` on top of the amount-band outcome, never something
   a delegation limit can suppress (a manager's delegated authority is about routine in-budget spend
   below a threshold, not about overriding an over-budget situation).
5. `reason` is composed the same way the existing function already does — a plain-language sentence
   generated only from the actual matched bands, never boilerplate — extended to mention which side
   (organisation/property/budget-impact) produced the binding requirement, so a snapshot read back later
   is self-explanatory without re-deriving it.

### 5.3 Emergency pathway (§5.5 cross-reference)

`procurementPath = EMERGENCY_WORK` only changes behaviour if the merged `emergencyBypassAllowed` is
true. When it is: `committeeApprovalRequired` as computed above still determines whether a
`CommitteeApprovalRequest` is created, but it is created in **ratification mode** — it does not block
`WorkOrdersService.updateStatus`'s `READY` transition. See §5.5 for the full sequence.

### 5.4 Work order variations

**Implemented (chokepoint #3), superseding this section's original delta-only recommendation below.**
Variations are evaluated against the Work Order's REVISED TOTAL authorised exposure — original
authorised amount + every other already-APPROVED variation + the variation under evaluation — never
the variation's own `amountDelta` in isolation. This was a deliberate, client-directed reversal of the
delta-only design originally proposed in this section: evaluating the delta alone lets an arbitrary
number of individually-small variations accumulate past a committee threshold without any single one
of them ever crossing it (the exact "approval threshold bypass through multiple smaller variations"
failure mode the client's chokepoint #3 brief calls out). `WorkOrderVariationsService.
resolveVariationApprovalRequirement` is the one place this is computed: it calls the pre-existing
`getCommercialSummary` for the current `authorisedTotal` (original + APPROVED variations only —
PENDING variations never count towards another variation's base, by design, since a pending variation
isn't yet an authorised commitment), adds this variation's own delta, and passes the **absolute value**
of that revised total (never the delta) into `resolveWithPolicyContext`. The same revised total is used
for budget-impact evaluation (§13), via `BudgetAvailabilityService.computeForBudgetLine`'s existing
`excludeCommitmentId` parameter — the Work Order's own existing `PurchaseCommitment` (if any) is
excluded from the "outstanding commitments" term before comparing the full revised total against the
resulting availability figure, so the portion already encumbered by that Work Order's own commitment is
never counted twice.

Because a variation's required workflow/committee requirement is **locked in at creation time** against
whichever APPROVED total existed at that moment, two variations left simultaneously PENDING are each
evaluated against the SAME (lower) base — neither can see the other's pending delta. If both were then
approved through the single-actor path back-to-back, their combined exposure could cross the committee
threshold without either one's frozen snapshot ever having reflected that. `WorkOrderVariationsService.
approve()` closes this specific residual gap by re-running
`resolveVariationApprovalRequirement` **fresh, at approval time** (never trusting the creation-time
`approvalPolicySnapshot` alone) and refusing the single-actor approval if the FRESH result now requires
committee approval — regardless of what the frozen snapshot originally said. This is scoped narrowly to
the committee-required check; it does not re-derive or escalate the variation's own `requiredWorkflowMode`
(a manager-confirmed workflow mode is still never silently downgraded or upgraded after the fact — see
§5.2's existing "never silently weaken" rule, which this mirrors in spirit for the committee axis
specifically). See `work-order-variation-committee.test.ts`'s "multiple variations left simultaneously
PENDING cannot combine to bypass the committee threshold" test for the concrete scenario this closes.

No separate variation-specific amount bands exist — the same organisation/property bands apply to a
variation's revised total exactly as they apply to an original quote's amount. If the client later wants
variations held to a stricter (or looser) band than the original quote, that remains an additive
extension of the same rule row (e.g. an `appliesToVariationsOnly` flag — `ApprovalPolicyContext.
isVariation` already exists for exactly this future purpose and is passed through today, but nothing yet
branches on it), not a redesign.

<details>
<summary>Original (superseded) design text, kept for history</summary>

Variations reuse the exact same `resolve()` call, evaluated on `amountDelta`'s magnitude (`isVariation:
true`), consistent with the existing, deliberate "evaluate the delta, not the resulting total" design
documented in `WorkOrderVariationsService`. **Recommended default, not yet client-confirmed:** no
separate variation-specific amount bands in M3 — the same organisation/property bands apply. If the
client later wants variations held to a stricter (or looser) band than the original quote, that is an
additive extension of the same rule row (e.g. an `appliesToVariationsOnly` flag), not a redesign.

</details>

### 5.5 Emergency work — detailed sequence

1. A manager logs or escalates a job with `procurementPath = EMERGENCY_WORK`.
2. `resolve()` is called as normal. If `emergencyBypassAllowed` is false for the matched band, emergency
   work is treated exactly like any other procurement path — full upfront committee approval required,
   no special-casing.
3. If `emergencyBypassAllowed` is true: the work order may proceed to `READY`/issuance **without**
   waiting on a committee decision. A `CommitteeApprovalRequest` is still created at the same moment (not
   skipped), with a `ratificationMode: true` flag in its `approvalPolicySnapshot`, and its `expiresAt` is
   set from `CommitteeApprovalPolicy.emergencyRatificationGraceDays`, not the normal
   `requestExpiryDays`.
4. The committee is notified identically to a normal request, but the submission pack and portal/email
   copy make clear this is a **retrospective ratification**, not a pre-authorisation gate.
5. If the ratification request is ultimately rejected (threshold of `REJECT_JOB`/`REJECT_ALL_QUOTES`
   reached) after work has already proceeded, the system does **not** retroactively undo the work order
   or reverse any posted financials (§7) — it records the rejection, flags the work order
   (`emergencyRatificationOutcome: REJECTED` surfaced in the UI and activity feed), and leaves any
   further action (e.g. a conversation with the contractor, a governance review) to the organisation.
   WaslProp does not infer or automate a consequence from a failed ratification.
6. **This entire mechanic (retrospective ratification vs. some other statutory treatment of emergency
   works) is a recommended default, not a client-confirmed decision** — jurisdictions' strata legislation
   on emergency repairs varies, and this needs explicit client/legal sign-off before M3 implementation
   proceeds past this design. See §18.

---

## 6. Committee membership and authority model

### 6.1 Membership = extend `PropertyMembership`, not a new entity

Confirmed against `PeopleService`: `assignExistingPerson` already accepts any existing `PropertyContact`
and a `PropertyRole`, with no `spaceId` required (property-level membership is already supported — a
committee is scheme-wide, not per-lot, by definition). Adding a committee member is therefore:
`assignExistingPerson(organisationId, actorUserId, propertyId, { contactId, role: 'COMMITTEE_MEMBER',
committeePosition, startDate })` — the same function, with two additive input fields
(`committeePosition`, and a now-accepted explicit `startDate` instead of always defaulting to `now()`).
`endMembership` is reused verbatim for immediate removal. `updateMembership` gains the ability to change
`committeePosition` and (for any role, not just committee) a future `endDate`.

### 6.2 Enforcing `startDate`/`endDate` — the cross-role regression review

**Required by the client's instruction explicitly.** The change: `AuthorizationService
.getPropertyCapabilitiesForContact` adds `startDate: { lte: now }` and `OR [{ endDate: null }, {
endDate: { gt: now } }]` to its existing `status: 'ACTIVE'` filter.

**Regression analysis across every existing `PropertyRole`:**

| Role | Can a future `startDate` exist today? | Can a future `endDate` exist today? | Impact of enforcing the window |
|---|---|---|---|
| OWNER | No — `upsertOwnerMembership`/`assignExistingPerson` always use `new Date()` | No — only `endMembership` sets `endDate`, always `= now` | None — every existing row already satisfies the window |
| TENANT | Same as OWNER (`upsertTenantMembership`) | Same | None |
| RESIDENT / AGENT / PROPERTY_MANAGER / FACILITY_MANAGER | Same (`assignExistingPerson` is the only creation path) | Same | None |
| COMMITTEE_MEMBER (new) | **Yes, deliberately** — this is the feature being added | **Yes, deliberately** — a fixed-term appointment | By design — this is what makes a scheduled future term start/end actually take effect |

Because no pre-M3 code path can produce a future-dated row, this is a safe additive tightening with
**zero backfill risk** — it only starts to matter for rows created through the new committee-specific
input, and only once a caller deliberately sets a future date. The same date-input capability is exposed
generically on `updateMembership`/`assignExistingPerson` for all roles (no reason to special-case the
validation), but no existing frontend flow for non-committee roles will start passing a future date
unless someone deliberately builds that UI later — this design does not add such UI for M3.

**One additional consequence to test explicitly:** a membership whose `status` is `ACTIVE` but whose
`startDate` is still in the future is **not yet effectively active** — it must not appear in "current
committee" listings, must not be notified of approval requests, and must not be counted toward
`eligibleApprovers` snapshots taken before its `startDate` arrives. This is a live-computed check, not a
cron-flipped status — there is no background job anywhere in this codebase that mutates rows on a
schedule, and this design deliberately does not introduce the first one. "Expiry" of a fixed-term
committee appointment is therefore enforced the same way: the row's `status` stays `ACTIVE` until
someone explicitly calls `endMembership`, but `getPropertyCapabilitiesForContact` (and every committee
eligibility check, §6.3) stops granting authority the instant `endDate` passes, purely by re-evaluating
the window on every read. "Removal" (explicit `endMembership`, immediate) and "expiry" (the `endDate`
window lapsing on its own) are therefore both represented, distinctly, without a scheduler.

### 6.3 Separating membership, position and decision authority

Three distinct, independently-checked concepts, per the client's explicit instruction:

1. **Committee membership** — a `PropertyMembership` row with `role = COMMITTEE_MEMBER`, currently
   effective per §6.2. Answers "is this person on the committee right now."
2. **Committee position** — the nullable `committeePosition` field. Purely descriptive (who is chair,
   secretary, treasurer) for display, correspondence templates, and organisational clarity. **Carries no
   capability or decision weight on its own** — a chair is not thereby entitled to approve alone.
3. **Decision authority for a specific request** — `CommitteeApprovalEligibleApprover`, a snapshot taken
   when a `CommitteeApprovalRequest` is created (or re-created on a new submission-pack version, §6.4
   below), consisting of every `PropertyMembership` that is currently-effective (§6.2) for that property
   with `role = COMMITTEE_MEMBER` at that instant. A membership that is currently-effective is always
   snapshotted — there is no further "is this specific person entitled to decide on this specific
   matter" filter in M3 (e.g. no per-category exclusion); if the client wants finer-grained delegation
   (some committee members can only decide on amounts below some figure, say), that is a scoped future
   extension of this snapshot step, not a redesign.

This separation directly satisfies "do not assume every committee member automatically has unrestricted
financial or operational access" — holding `role = COMMITTEE_MEMBER` no longer implies `quotes.approve`
(§6.5) or unrestricted `financials.view` (§6.6); it only implies eligibility to be snapshotted as a
decision-maker on requests for that specific property, and even that is re-verified live at decision
time (§6.4), not trusted from the snapshot alone.

### 6.4 Decision-time re-verification (membership changes during review)

A `CommitteeDecision` may be recorded only if, **at the moment of decision**, all of the following hold:
the deciding `propertyMembershipId` appears in that request's `eligibleApprovers` snapshot; that same
membership is still currently-effective per §6.2 (not ended, not yet expired); and no decision already
exists for that `(requestId, propertyMembershipId)` pair (DB-enforced). If a member's authority is
revoked mid-review, a *new* decision attempt from them is rejected with a clear, specific error; a
decision they **already cast** before revocation remains valid, immutable history — removing someone
from a committee must never retroactively erase or recount a vote they already legitimately cast. This
also closes the obvious gaming vector (resigning to annul an inconvenient already-cast vote achieves
nothing, since the vote already counted).

### 6.5 Removing unilateral `quotes.approve` from committee members

`COMMITTEE_MEMBER`'s entry in `DEFAULT_ROLE_CAPABILITIES` (`capabilities.ts:249`) drops `quotes.approve`
(and, by the same reasoning, must never gain an equivalent blanket variation-approve capability). The
single-actor `QuotesService.approve()`/`WorkOrderVariationsService.approve()` endpoints remain gated by
`quotes.approve` exactly as today — unchanged mechanism — but a plain `COMMITTEE_MEMBER` no longer holds
that capability by default, so they can no longer reach those endpoints at all. Their only path to
approving anything is the new committee-decision endpoint (§10), gated by a new, narrow capability:

```ts
'committee.decide', // new capability — cast a committee decision via the committee-decision service only
```

**If** a property's resolved `ApprovalRequirement.committeeApprovalRequired` is `false` for a given
amount (e.g. it falls under a delegated-authority carve-out, or the property has no committee policy
configured at all — a general property, or a strata property that hasn't enabled committee management),
then no committee decision is needed in the first place and the existing single-actor
manager/`PROPERTY_MANAGER`/`FACILITY_MANAGER` approval path (which already holds `quotes.approve` by
default) is used unchanged. A `COMMITTEE_MEMBER` is never re-granted `quotes.approve` to "fill that gap"
— if an organisation genuinely wants one specific person (e.g. a chair) to hold broader unilateral
authority outside the collective mechanism, that is an explicit `OrganisationRolePermission` override
they opt into deliberately, never a default.

### 6.6 Reviewing the default `financials.view` grant

`COMMITTEE_MEMBER`'s default capability set also drops blanket `financials.view`. The financial
information a committee member needs to make an informed decision (budget impact, financial allocation,
available-budget figure) is instead delivered **as fields embedded in the submission pack they are
reviewing** (`financialAllocationSnapshot`/`budgetAvailabilitySnapshot`, §3.5) — scoped to that one
request via the same access control as the rest of the pack (portal query scoped to their own
memberships, or the external token), never via a capability that would additionally let them browse the
property's general ledger, accounts, or budgets screens. This directly satisfies "committee members must
only receive explicitly authorised financial access, including the financial information necessary for
their assigned approval decisions" — necessary information travels with the specific decision, general
financial-module access does not.

**Flagged for pre-implementation audit, not resolved in this design:** the frontend may have call sites
that currently rely on a logged-in `COMMITTEE_MEMBER` holding `financials.view` for some other, unrelated
screen (e.g. incidentally viewing a property's financial summary card). This needs a grep-and-confirm
pass over the frontend before the capability default is actually flipped, to avoid an unintended
frontend regression distinct from the backend authorization change itself.

---

## 7. Collective decision lifecycle and voting rules

### 7.1 Lifecycle state machine

```
                 ┌────────────────────────────────────────┐
                 │   CommitteeApprovalRequest.status       │
                 └────────────────────────────────────────┘
   (created) ──> PENDING ──> APPROVED    (a quote's tally reached requiredApprovalCount)
                    │  └───> REJECTED    (REJECT_ALL_QUOTES or REJECT_JOB tally reached requiredApprovalCount)
                    │  └───> EXPIRED     (expiresAt passed with no tally resolved)
                    └───> SUPERSEDED  (a material change created a new submission-pack version — §7.5)
```

`PENDING` is the only non-terminal state. Once a request leaves `PENDING`, no further `CommitteeDecision`
rows may be recorded against it (enforced inside the same transaction that resolves the tally, under a
row lock on the request — see §7.3).

### 7.2 Tallying — independent per target, never combined

Each `CommitteeDecision.decisionType` tallies against its **own** target, counted independently:

- `APPROVE_QUOTE` decisions tally **per `approvedQuoteId`** — approvals for quote A and quote B are
  separate counts. A request resolves `APPROVED` the instant **any one** `quoteId`'s tally reaches
  `requiredApprovalCount`. **Approvals split across different quotations are never summed to satisfy one
  quotation's threshold** — this is enforced structurally by grouping on `approvedQuoteId`, not by an
  application-level check that could be bypassed.
- `REJECT_ALL_QUOTES` decisions tally together, independent of any `APPROVE_QUOTE` tally.
- `REJECT_JOB` decisions tally together, independent of the above two.
- `ABSTAIN` (including conflict-of-interest abstentions) consumes that approver's one decision slot for
  this request but contributes to **no** tally. An abstaining member cannot later cast a second,
  different decision on the same request — abstention is itself a terminal personal decision, consistent
  with "a decision must never be counted more than once" applying per-person as well as per-tally.
  (Asking a clarification question is *not* a decision — see `CommitteeApprovalComment`, §3.4 — and does
  not consume the slot.)

### 7.3 Concurrency — the same row-lock discipline the rest of the codebase already uses

Recording a decision runs inside `prisma.$transaction`, row-locking the `CommitteeApprovalRequest` row
(`SELECT ... FOR UPDATE`, the exact pattern `financial_configurations` and the approval-policy upsert
already use) before re-reading the current tally, inserting the new `CommitteeDecision`, and — if a
threshold is now met — flipping `status`/`outcome`/`decidedAt` in the same transaction. This is what
makes "concurrent committee decisions" safe: two members submitting a decision at the same instant are
serialized by the lock, so the tally check that decides whether the request resolves always sees a
consistent count, and exactly one of two simultaneous "final" decisions is the one that actually flips
the status (the other still records, as that member's own valid decision, against a request that is now
already resolved from the next read onward — see §7.4).

### 7.4 Tied/inconclusive outcomes

Because approval and rejection are independent tallies rather than a single yes/no vote, there is no
"tie" in the traditional sense: a specific quote becomes `APPROVED` only when *its own* tally resolves,
regardless of how other tallies are progressing. The only genuinely inconclusive case is **expiry with
no tally resolved** (`EXPIRED_NO_QUORUM`) — handled by `expiresAt` (set from
`CommitteeApprovalPolicy.requestExpiryDays`), checked lazily on every read of a `PENDING` request (if
`now > expiresAt`, the status is resolved to `EXPIRED` at read time, in the same row-locked fashion as a
decision) rather than by a scheduled job, consistent with this codebase having no scheduler anywhere. An
`EXPIRED` request blocks work order release exactly like a `PENDING` one — expiry is never treated as
implicit approval, and the responsible manager must act (re-submit, escalate, or formally close the job)
to move forward.

### 7.5 Material change mid-review → supersession, not mutation

Any material change (defined precisely in §8.1) to the underlying request while a `CommitteeApprovalRequest`
is `PENDING` triggers, in one transaction:

1. A new `CommitteeSubmissionPack` version is created (immutable snapshot of the new state).
2. The current `PENDING` request's `status` is set to `SUPERSEDED`, `outcome:
   SUPERSEDED_BY_MATERIAL_CHANGE`, and `supersededByRequestId` is set once the new request (step 4)
   exists.
3. Every decision already cast against the superseded request **remains in the database, unmodified** —
   immutable history — but no longer counts toward any live tally (tallies are always scoped to the
   current, non-superseded request only).
4. A brand-new `CommitteeApprovalRequest` is created against the new pack version, with a **freshly
   re-derived** `eligibleApprovers` snapshot (current committee membership at this instant, not copied
   from the old request) and a tally that starts at zero. All committee members must explicitly re-decide
   on the new version — an old `APPROVE_QUOTE` decision is never carried forward, even if the member's
   underlying choice happens to still be valid in spirit, because the thing they approved has, by
   definition of "material," changed.
5. All outstanding `CommitteeApprovalToken`s for the superseded request are revoked (§9.6); fresh tokens
   are issued for the new request.

This is the mechanism that satisfies "committee members must review the same identifiable submission
version" and "do not allow an approval for one quotation version to authorise a materially different
work order" — by construction, not by a secondary check, since an approval can only ever exist against
one specific, immutable pack version, and work order release (§10) always checks the *current,
non-superseded* request's outcome.

---

## 8. Submission versioning and invalidation rules

### 8.1 Material vs. non-material changes

| Change | Material? | Rationale |
|---|---|---|
| Quote amount change | **Material** | Directly changes the financial ask the committee is being asked to authorise |
| Different selected/proposed contractor | **Material** | Changes who performs the work and under what compliance profile |
| Scope description change | **Material** | Changes what is being authorised |
| Financial allocation change (fund/account/budget line) | **Material** | Changes which budget the spend is charged against |
| Estimated expenditure change | **Material** (default: zero tolerance — any change is material) | See note below on tolerance |
| Procurement path change | **Material** | Changes which approval rules apply at all (§5) |
| Replacing/adding a quotation attachment that carries commercial terms | **Material** | The committee must see the actual document their approval is based on |
| Manager notes edits | Non-material | Context only, not a term being authorised |
| Adding a clarifying comment/answering a question | Non-material | `CommitteeApprovalComment`, not a pack field |
| Non-financial scheduling preference (desired start date) | Non-material | Doesn't change the commercial ask |
| Adding supplementary, non-quotation supporting documents | Non-material | Doesn't change the commercial terms already presented |

**Flagged for client confirmation, not resolved in this design:** whether a small rounding/tolerance band
(e.g. a sub-1% quote amount correction) should be treated as non-material to avoid forcing a full
re-vote over negligible corrections. The recommended default above is zero tolerance (any numeric change
is material) because it is the safer default and because no tolerance value has been client-confirmed;
introducing one later is additive (a single comparison change), not a redesign.

### 8.2 What the immutable pack version contains

Per the client's explicit list (§3.5 fields): maintenance request details (via FK + denormalised
`propertyAndLocationSnapshot`), proposed scope, contractor quotations (`quotesSnapshot`, including each
quote's own compliance snapshot and attachment references), the selected/proposed quotation, financial
allocation, available budget and projected budget impact (`budgetAvailabilitySnapshot`), manager notes,
and supporting documents (via the existing `MaintenanceRequestAttachment`/`ContractorQuoteAttachment`
models, referenced by ID from `quotesSnapshot` — **not copied**, since the underlying S3 objects are
already immutable once uploaded; only the *association* between a pack version and a specific set of
attachment IDs needs to be frozen, which the snapshot JSON already does).

### 8.3 Revalidation before work order release — never trust a frozen snapshot as a current guarantee

`budgetAvailabilitySnapshot` reflects budget availability **at pack-preparation time**. Per the client's
explicit instruction, this must never be treated as a guarantee that funds remain available at release
time — other spending may have occurred in the interim. `WorkOrdersService.updateStatus`'s `READY` gate
(§10) must, in addition to checking the committee-approval outcome, **re-run**
`BudgetAvailabilityService.computeForBudgetLine` live and re-check contractor eligibility and approval
authority against *current* state before allowing release — not re-use the frozen snapshot for anything
except display/audit ("this is what the committee was shown"). If live budget availability has worsened
since the pack was prepared such that the spend would now be over budget and `overBudgetRequiresCommittee`
is true, release is blocked even though the committee already approved the pack as originally presented
— this is a new, additional gate at release time, not a re-trigger of the whole committee vote (the
vote already happened on the scope/contractor/amount; only the budget-availability precondition is
re-checked).

---

## 9. External token and OTP verification sequence

### 9.1 Why the RFQ pattern alone is insufficient here

Confirmed directly: `rfq-public.routes.ts` resolves identity *purely* from token possession, with no
further verification — correct for a contractor's quote response, because receiving a response from
*whoever holds the link* is the entire point (a company, not a named individual, is responding, and the
quote itself is non-binding until the organisation separately chooses to award it). A committee
member's decision is different: it is itself the binding act, by a specific named individual, and the
client's §7 instruction is explicit that a bearer token alone must not be treated as verified personal
identity for this. Hence the added OTP step below — reusing the RFQ token's cryptographic shape, but
never its "token alone is enough" trust model.

### 9.2 Sequence (as implemented)

```
1. Request created/entitled → for each CommitteeApprovalEligibleApprover
   WITH an email on file, generate a CommitteeApprovalToken (32-byte
   random, sha256-hashed, raw value only ever placed in the outbound
   email) and send a notification email to that membership's
   PropertyContact.email containing the link
   https://app.waslproperty.com/committee-approval/:token. A member with
   no email on file simply gets no external token — they rely on the
   authenticated portal (§9.3/§11.4) only.

2. GET /committee-approval/:token  (public, unauthenticated route)
   → resolves token exactly like RFQ's getInvitationByRawToken (hash
     lookup, revokedAt/tokenExpiresAt checks, plus a live re-check that
     the underlying membership is still currently effective)
   → returns a deliberately MINIMAL, NON-CONFIDENTIAL preview only
     (organisation/property/member name, request id/status/outcome/
     required-approval-count/expiry, and whether this token has already
     completed OTP verification) — no amount, scope, quote/variation
     detail, or documents. This tightens the original design above:
     confidential submission detail is now gated behind OTP (client's
     explicit instruction), not freely viewable on token possession
     alone.

3. POST /committee-approval/:token/request-otp
   → re-resolves the token (not expired/revoked/membership still
     effective)
   → generates a 6-digit numeric OTP (crypto.randomInt, uniform), sha256-
     hashes it, stores otpCodeHash/otpExpiresAt (10 minutes)/resets
     otpAttempts to 0, records otpRequestedAt — persisted only AFTER the
     email send succeeds, so a failed send never locks a member out
   → emails the OTP to the EXACT PropertyContact.email on this token's
     own propertyMembershipId → contact record — never a client-supplied
     address, which is what makes this a verification step rather than
     just a second contact point
   → rate-limited: max 5 OTP requests per token per rolling hour, keyed
     by tokenHash (not IP), plus a separate IP-keyed limiter (10 per 15
     minutes) as defense-in-depth against pure brute force against many
     tokens from one source

4. POST /committee-approval/:token/verify-otp   { otp }
   → NEW endpoint, not in the original design: verifies the OTP but does
     NOT consume it (otpCodeHash is left intact), so the same code can
     still complete step 6 afterward. This exists specifically so a
     member can unlock full submission detail (step 5) without being
     forced to also decide in the same step — needed once step 2 stopped
     returning confidential detail unconditionally.
   → rate-limited (IP-keyed) and counts against the same 5-attempt
     otpAttempts lockout as step 6's verification (one shared attempt
     budget per issued code, whichever endpoint is used to check it).

5. GET /committee-approval/:token/details
   → NEW endpoint: the full submission pack (scope, quotes/variation
     snapshot, budget impact, financial allocation) — 401 unless
     otpVerifiedAt is set on the token (i.e. step 4 or step 6 has
     already succeeded for this token). Document CONTENT (attached
     files, not just ids) is deliberately not proxied through this
     external path at all in M3 — a member who needs to inspect an
     actual attachment uses the authenticated portal (§9.3).

6. POST /committee-approval/:token/decide
   body: { otp: string, decisionType, approvedQuoteId?, rejectionReason?,
           comment? }
   → implemented as TWO SEQUENTIAL transactions, not one, after a
     correctness issue surfaced during testing: Prisma's
     `$transaction(async (tx) => {...})` rolls back every write the
     callback made the instant it throws, so an "increment otpAttempts,
     then throw" pattern inside a single combined transaction silently
     discarded every failed-attempt increment, making the 5-attempt
     lockout non-functional (caught by this milestone's own integration
     test, fixed before any user-facing report). The verify-and-consume
     step (its own transaction, which always commits regardless of
     outcome and reports success/failure via a return value rather than
     by throwing) runs first; only if it succeeds does
     CommitteeDecisionService.recordDecision (§10, its own pre-existing,
     unmodified transaction) run as a second, separate transaction. A
     verified-but-then-separately-failing recordDecision (e.g. the
     request resolved moments earlier) simply spends the OTP — a UX
     inconvenience (request a fresh code), not a security gap, since a
     consumed code can never be reused by anyone.
   → this remains functionally "verify-and-decide" in one request, just
     no longer one atomic database transaction underneath it.

7. POST /committee-approval/:token/comments   { comment }
   → no OTP required (a clarification question is never a decision and
     carries no quorum weight), as originally specified.
```

### 9.3 Authenticated portal path uses the same decision service

A logged-in committee member (session-authenticated, known `propertyContactId`) calls
`POST /committee/approval-requests/:id/decide` with the same decision payload, no OTP. The identity
assurance here is a live authenticated session plus the existing login/session security model — already
a stronger signal than a bearer link, so an additional OTP would add friction without adding real
assurance. Both this route and the external `/decide` route above call the **exact same**
`CommitteeDecisionService.recordDecision(requestId, propertyMembershipId, decisionPayload, channel)`
internal method — "use the same server-side decision service for authenticated portal actions and
external link actions" is satisfied by construction, not by parallel reimplementation.

### 9.4 Expiry, rate limiting, retry limits

| Control | Value (as implemented) | Enforced where |
|---|---|---|
| Token expiry | `tokenExpiresAt`, default 14 days (configurable via `CommitteeApprovalPolicy.requestExpiryDays`, same horizon as request expiry) | Checked on every resolve, mirrors RFQ |
| OTP expiry | 10 minutes | `otpExpiresAt` |
| OTP request rate limit | 5 per token per rolling hour | `createCommitteeOtpRequestRateLimiter` — token-keyed (`committee-otp:${token}`), `authRateLimit.ts` shape |
| OTP verify attempt limit | 5 per issued OTP, shared across `/verify-otp` and `/decide` | `otpAttempts` counter on the token row, checked+incremented inside `checkAndRecordOtpAttempt` |
| IP-based defense in depth | 10 per 15 minutes, applied to `/request-otp`, `/verify-otp`, and `/decide` | `createCommitteeExternalIpRateLimiter`, separate instance per route |

### 9.5 Replay prevention

Three independent layers, not one: (a) the OTP itself is single-use (cleared on successful verify); (b)
`CommitteeDecision`'s `@@unique([requestId, propertyMembershipId])` makes a second decision from the same
membership on the same request impossible regardless of channel or token state; (c) once a request
leaves `PENDING` (§7.1), no further decision of any kind is accepted on it, token or no token, OTP or no
OTP.

### 9.6 Revocation triggers

A `CommitteeApprovalToken` is explicitly revoked (`revokedAt` set) when: the underlying
`PropertyMembership`'s authority ends or expires (§6.2/§6.4) before the member decides; the submission
pack is superseded (§7.5) — all tokens for the superseded request are revoked together with it; or the
request itself resolves (`APPROVED`/`REJECTED`/`EXPIRED`) — any *other* still-`PENDING`, not-yet-used
tokens for the same already-resolved request are revoked at that point too, since there is nothing left
to decide and a late "approval" after the matter is closed must not be possible.

### 9.7 Explicitly not introduced

Per the client's instruction: no SMS verification, no external identity provider (e.g. no OAuth/SSO
addition), no new infrastructure beyond the existing `EmailProvider` and a new token/OTP table. If a
future milestone demonstrates a real requirement for stronger-than-email verification (e.g. a client
jurisdiction mandating it for binding strata decisions), that is a separate, explicitly-scoped decision —
not pre-built speculatively here.

---

## 10. Complete backend enforcement chokepoint mapping

| # | Chokepoint | Current state | M3 change |
|---|---|---|---|
| 1 | `QuotesService.create` (Direct Work quote recorded) | Calls `resolve()` already | Extend context (procurementPath, category, priority, budgetImpact); if `committeeApprovalRequired`, create a `CommitteeApprovalRequest` instead of (or in addition to) allowing single-actor approval |
| 2 | `QuoteRoundsService.award` (RFQ award) | Calls `resolve()` already | Same extension as #1 |
| 3 | `WorkOrderVariationsService.create` | Calls `resolve()` already | Same extension, with `isVariation: true` |
| 4 | **`WorkOrdersService.create` (Direct Work)** | **Never calls `resolve()`; no `ContractorQuote` created at all** | Create the synthetic `ContractorQuote` (§3.2) in the same transaction; call `resolve()` against it — closes the confirmed bypass |
| 5 | **`QuotesService.approve()` / `WorkOrderVariationsService.approve()` (single-actor)** | Gated by `quotes.approve`, reachable by any `COMMITTEE_MEMBER` today | Extract the internal "mark approved" transition into a shared primitive called by **both** the existing single-actor path (when `committeeApprovalRequired` is false) **and** the new committee-decision finalisation (§7.3, when the tally resolves) — never two separate approval-application code paths |
| 6 | **`CommitteeDecisionService.recordDecision`** (new) | N/A | The one place a `CommitteeApprovalRequest`'s tally is evaluated and, on resolution, invokes chokepoint #5's shared primitive |
| 7 | `WorkOrdersService.updateStatus` (`READY` gate, `governingQuote`/`deriveWorkflowResult`/`canReleaseWorkOrder`) | Correctly blocks on `workflowMode`/`approvalStatus`/`signatureStatus`; blind to committee state; blind to Direct Work (via #4, now fixed) | `canReleaseWorkOrder` additionally requires: no `PENDING`/`EXPIRED` `CommitteeApprovalRequest` outstanding for the governing quote; live budget-availability re-check (§8.3); live contractor-eligibility re-check |
| 8 | **`PurchaseCommitmentService.createCommitment`** | Gated only by `financials.manage`; no dependency on `WorkOrder.status` or approval state at all | Restrict to only be callable once `WorkOrder.status` has reached `READY` or later (i.e. after chokepoint #7 has already been satisfied) — closes the manual-bypass risk structurally, without duplicating the release-gate logic inside the commitment service |
| 9 | `WorkOrdersService.updateCost` | Capability-gated (`work_orders.manage`); no business-rule check | If the governing quote/variation already has a resolved `approvalStatus`/committee outcome, a cost change must be treated as a material change (§8.1) on the *originating* quote/variation, triggering the same supersession flow (§7.5) rather than silently mutating cost post-approval |
| 10 | `ApprovalPolicyService.resolve()` itself | Org-level only | Extended per §5; remains the single resolution function, now also consulted for Direct Work (#4) |
| 11 | **`QuotesService.reviseQuote` (quote revision)** | **Confirmed missing from this table entirely — the gap this omission caused. Never called `resolve()`; the revised row's `approvalPolicySnapshot`/`requiredWorkflowMode` were left `null`, which every enforcement point (`setWorkflowMode`, `approve()`, the release gate) read as "no policy configured" rather than "not yet resolved," permitting single-actor approval of a revision that should have required committee review.** | Found and fixed in the M5 final-acceptance pass (see the M5 completion report §10). `reviseQuote` now resolves fresh against the revised amount/currency via `resolveDirectWorkApprovalRequirement` before creating the revision row, exactly as chokepoints #1–#3 already did. A defensive `ensureApprovalPolicyResolved` self-heal was also added at chokepoints #5/#6 (`setWorkflowMode`, `approve()`) and #7 (`updateStatus`'s `READY` gate) so a `null` snapshot — however it might arise — can never again be read as a resolved "no approval required," only ever as "resolution pending, resolve now." |

No new endpoint bypasses `resolve()`, and no endpoint outside `CommitteeDecisionService` and the
existing single-actor `approve()`/`reject()` methods can ever move a quote/variation's `approvalStatus`
to `APPROVED` — this is what makes "ensure committee approval requirements cannot be bypassed through an
alternative endpoint or direct work path" true by construction rather than by an exhaustive manual audit
that could miss a future new endpoint.

**Chokepoint #3 implementation note:** rows 3, 5, and 6 above are now implemented for the variation
path. Row 3 (`WorkOrderVariationsService.create`) actually calls `resolveWithPolicyContext` against the
REVISED TOTAL authorised exposure, not the variation amount alone — see §5.4's updated text, which
supersedes this table's original "with `isVariation: true`" description (that flag is still passed, but
by itself was never sufficient to prevent the multi-small-variation bypass). Row 5
(`WorkOrderVariationsService.approve()`) additionally re-runs that same resolution fresh at approval
time, not only at creation time, closing the residual bypass where two variations left simultaneously
PENDING could each be individually approved under a stale, lower-total snapshot. Row 6
(`CommitteeDecisionService.recordDecision`) now tallies `APPROVE_VARIATION`/`REJECT_VARIATION`
independently from the pre-existing quote decision types, dispatching to
`WorkOrderVariationsService.approveViaCommitteeDecision`/`rejectViaCommitteeDecision` on resolution
(§3.4.1).

---

## 11. Proposed APIs

All new routes follow the existing `requireCapability(capability, fromParam(...))` convention; none
introduce a new authorization primitive.

### 11.1 Committee membership (staff-authenticated)

```
GET    /properties/:propertyId/committee/members
POST   /properties/:propertyId/committee/members          { contactId, committeePosition?, startDate? }
PATCH  /committee/members/:membershipId                   { committeePosition?, endDate? }
DELETE /committee/members/:membershipId                    (= endMembership, immediate)
GET    /properties/:propertyId/committee/members/history   (activity feed, filtered by entityType=PropertyMembership)
```
Gated by `people.manage` (unchanged capability — this is just `PeopleService` with `role:
'COMMITTEE_MEMBER'`, not a new resource).

### 11.2 Approval policy configuration (staff-authenticated)

```
GET  /organisations/:organisationId/approval-policy          (existing, unchanged)
PUT  /organisations/:organisationId/approval-policy          (existing, unchanged)
GET  /properties/:propertyId/approval-policy                 (new — PropertyApprovalPolicy)
PUT  /properties/:propertyId/approval-policy                 (new)
GET  /properties/:propertyId/committee-approval-policy        (new — CommitteeApprovalPolicy settings row)
PUT  /properties/:propertyId/committee-approval-policy        (new)
```
Gated by `strata.manage` (property-level) / existing org-admin gate (organisation-level) — mirrors the
existing approval-policy route's own gating exactly.

### 11.3 Committee approval requests (staff-authenticated — manager/visibility side)

```
GET  /maintenance-requests/:id/committee-approval-requests
POST /maintenance-requests/:id/committee-approval-requests    (manager prepares + submits a pack — M3 is manual, per client §5)
GET  /work-order-variations/:id/committee-approval-requests
POST /work-order-variations/:id/committee-approval-requests
GET  /committee-approval-requests/:id
GET  /committee-approval-requests/:id/comments
POST /committee-approval-requests/:id/comments                (manager-authored clarification reply)
```
Gated by `maintenance.manage`.

### 11.4 Committee portal (authenticated, committee member)

```
GET  /committee/approval-requests                 (scoped to the caller's own currently-effective committee memberships only)
GET  /committee/approval-requests/:id
POST /committee/approval-requests/:id/decide       { decisionType, approvedQuoteId?, rejectionReason?, comment? }
GET  /committee/approval-requests/:id/comments
POST /committee/approval-requests/:id/comments
```
Gated by the new `committee.decide` capability for `/decide`; `committee.view` (new, narrow) for reads —
**never** `quotes.view`/`work_orders.view` directly, since those would leak non-committee-scoped data;
the controller always re-derives scope from the caller's own `PropertyMembership` rows, mirroring
`listMyMemberships`'s existing scoping pattern.

### 11.5 External committee approval (public, unauthenticated) — as implemented

```
GET  /committee-approval/:token                   (minimal, non-confidential preview only — §9.2 step 2)
GET  /committee-approval/:token/details            (full pack — 401 unless OTP-verified — §9.2 step 5)
POST /committee-approval/:token/request-otp
POST /committee-approval/:token/verify-otp         { otp }   (non-consuming — §9.2 step 4)
POST /committee-approval/:token/decide             { otp, decisionType, approvedQuoteId?, rejectionReason?, comment? }
POST /committee-approval/:token/comments           { comment }   (no OTP required — a question is not a binding decision)
```
No authentication middleware at all, mirroring `rfq-public.routes.ts` exactly — all scoping comes from
the token. `/details` and the two previously-planned-combined steps (`/verify-otp` separate from
`/decide`) are additions beyond the original §9.2 sequence, made to satisfy the client's explicit
instruction that confidential detail must never be reachable without OTP (the original text allowed
unconditional viewing on token possession alone).

---

## 12. Frontend screens and navigation

Per the project's permanent Stitch-first UI policy: every screen below is designed in Stitch against the
existing `WaslProperty` design system (project `17365736688974073408`) before implementation — this
document specifies *what* screens are needed and where they sit in navigation, not their visual design.
The M1-only limited Stitch exception does not apply to any of these.

**Status (superseded):** the backend-only pass above found Stitch's MCP tools unavailable and reported
the frontend as a blocker. A subsequent, explicitly client-authorised "M3 Final Activities" instruction
granted a documented exception (Stitch confirmed unavailable again) to build the frontend reusing
existing WaslProp components/layouts instead of waiting on Stitch. All three screen groups below
(§12.1–§12.3) are now implemented, live-browser-verified, and reported in full in
`docs/architecture/maintenance-m3-completion-report.md` (see that report's frontend sections) — this
section is retained as the original design intent, not the current status.

### 12.1 Staff/manager side (existing strata scheme management area)

- **Committee** tab added to the existing scheme/property management navigation (alongside existing
  Spaces/People tabs) — not a new top-level module, per the client's §10 instruction. Shows current
  roster (name, position, start/end date, status), add/end actions, membership history.
- **Approval policy** section added to the existing strata settings area — org-default display (read
  only here) + property-specific override editor + committee-approval-policy settings (enabled,
  default quorum, expiry windows).
- **Committee approval request** panel added to the existing `WorkOrderDetailPage`/quote-comparison
  screens (where the manager prepares the submission pack and tracks live decision status) — reuses
  existing quote-comparison components, does not duplicate them.

### 12.2 Committee portal (new, purpose-built, inside the existing resident/owner portal shell)

- `/committee/approval-requests` — list, scoped to the member's own active committee memberships
  (mirrors `/my-requests`'s existing resident-scoped pattern).
- `/committee/approval-requests/:id` — submission pack review (scope, quotes, budget impact, documents)
  + decision action + comment thread. Mobile-first layout per the client's explicit "keep the approval
  process simple... particularly on mobile browsers" instruction.
- Reuses the existing resident portal's navigation shell and `ProtectedRoute` wrapper (no `StaffOnlyRoute`
  involved — a committee member is a resident-type account, consistent with the already-fixed M1 routing
  rule that a committee member must never reach the staff operations shell).

### 12.3 External approval page (new, public, unauthenticated)

- `/committee-approval/:token` — mirrors `/rfq/:token`'s existing top-level public route shape exactly:
  read-only pack view → "Verify to decide" step (OTP entry) → decision form → confirmation. No app
  shell/navigation chrome at all (consistent with the RFQ public page's own minimal presentation).

---

## 13. Financial integration boundaries

- **M2 boundary (unchanged):** `PurchaseCommitment`/`PurchaseCommitmentEvent` remain encumbrance-only
  and never post a GL journal entry. Nothing in this design adds a financial posting anywhere in the
  committee-decision path.
- **M3 boundary (this milestone):** a committee decision changes `ContractorQuote`/`WorkOrderVariation
  .approvalStatus` (via the shared primitive, §10 chokepoint #5) — exactly the same field the existing
  single-actor path already mutates. **A committee decision, by itself, creates no `PurchaseCommitment`
  and no budget commitment of any kind.** It only clears (or fails to clear) the approval precondition
  that `WorkOrdersService.updateStatus`'s `READY` gate checks.
- **M6 boundary (future, unchanged by this design):** `PurchaseCommitment` creation at work-order
  issuance remains M6's responsibility. This design's only addition relevant to M6 is chokepoint #8
  (§10) — restricting manual `createCommitment` calls to `WorkOrder.status >= READY` — which M6 should
  treat as an existing precondition it inherits, not something it needs to re-derive.
  **Important interim note:** `PurchaseCommitmentService.createCommitment` was built in M2 as a
  manually-triggerable action (so M2 could exercise and test the full commitment lifecycle ahead of
  automatic M6 wiring). Chokepoint #8's fix must ship as part of M3, since M3 is what introduces the
  first *mandatory* approval precondition manual commitment creation could otherwise bypass — this is
  not deferred to M6.
- **M7 boundary (future, unchanged by this design):** commitment release on invoice approval/closeout is
  untouched by this design.

---

## 14. Security and threat assessment

| Threat | Mitigation |
|---|---|
| A single committee member approves unilaterally | §6.5 — `quotes.approve` removed from default `COMMITTEE_MEMBER` capabilities; only the new `committee.decide` capability + collective tally can resolve a request |
| A committee member from Scheme A accesses Scheme B's submission | Portal: scope always re-derived from the caller's own currently-effective `PropertyMembership` rows (§11.4), never a caller-supplied `propertyId` trusted alone. External: token is scoped to one `(requestId, propertyMembershipId)` pair (§3.6 unique constraint); resolving a token never reveals or grants access to any other request |
| A resident who is not a committee member reaches committee data | `committee.decide`/`committee.view` are capabilities a plain `RESIDENT`/`TENANT`/`OWNER` never holds by default (unchanged convention — these roles get an empty capability set, per `capabilities.ts`'s existing documented rationale) |
| Bearer-token-only impersonation of a committee member for a binding decision | §9 — OTP verification bound to the token's own `propertyMembershipId`'s registered email, required before any `/decide` call succeeds, not required for read-only viewing |
| OTP brute force | §9.4 — 5 attempts per issued OTP, 5 OTP requests per token per hour, plus IP-based rate limiting |
| Token replay after a decision is already recorded | §9.5 — three independent layers (single-use OTP, DB unique constraint, terminal request status check) |
| Token reuse after membership is revoked or the pack is superseded | §9.6 — explicit revocation on every relevant transition |
| Concurrent decisions racing the same threshold | §7.3 — row lock on the request inside the decision transaction, same discipline as `financial_configurations` |
| Direct Work bypassing approval entirely | §3.2/§10#4 — synthetic governing quote closes the gap structurally |
| Manual `PurchaseCommitment` creation bypassing a pending committee approval | §10#8 — gated on `WorkOrder.status >= READY` |
| Approval granted against one version authorising a materially different outcome | §7.5/§8.1 — supersession invalidates in-flight requests on any material change; a decision can never be re-attributed to a different pack version |
| Logs leaking an approval token or OTP | No token/OTP value is ever logged — follows the existing codebase convention that raw RFQ/invite tokens are never logged, only their hashes persisted; this must be explicitly checked in code review during implementation (new logging statements are the most likely place to accidentally regress this) |
| A future-dated committee appointment granting authority early (a latent gap this design closes) | §6.2 — `startDate <= now` now enforced, not just recorded |
| An abstaining or conflicted member's vote being miscounted as support or opposition | §7.2 — `ABSTAIN` contributes to no tally; `conflictOfInterest` is recorded but does not change tallying semantics (flagged in §18 for client confirmation on whether conflicted members should be excluded from the eligible-approver snapshot entirely rather than merely flagged) |

---

## 15. Existing data migration and backward compatibility

- **No destructive schema change.** Every new field is nullable or defaulted; every new table is
  additive. `COMMITTEE_MEMBER`'s capability default change is a code/config change
  (`DEFAULT_ROLE_CAPABILITIES`), not a data migration — existing `OrganisationRolePermission` override
  rows, if any organisation already has one for `COMMITTEE_MEMBER`, are unaffected and continue to apply
  on top of the new (smaller) default set exactly as the existing override mechanism already guarantees.
- **Historical `ContractorQuote`/`WorkOrderVariation` rows with `approvalStatus: APPROVED` are never
  retroactively re-evaluated.** The new chokepoints (§10) only apply going forward, to new
  `resolve()` calls and new release-gate checks; nothing in this design re-opens or re-validates a
  transaction that already completed under the pre-M3 rules. This directly satisfies "do not
  retroactively invalidate historical completed transactions."
- **Historical Direct Work orders that already reached `READY`/`COMPLETED` under the pre-M3 bypass are
  left exactly as they are.** The synthetic-quote change (§3.2) only applies to Direct Work orders
  *created* after M3 ships; no backfill of a synthetic quote onto pre-existing Direct Work orders is
  performed (doing so would fabricate a quote amount/contractor for a transaction that never actually
  went through that flow, which is worse than leaving history alone).
- **`startDate`/`endDate` enforcement (§6.2)** requires no backfill, as established — every existing row
  already satisfies the window being newly enforced.
- **Existing non-strata ("general") properties are entirely unaffected.** No `PropertyApprovalPolicy` or
  `CommitteeApprovalPolicy` row exists for them unless explicitly created; `resolve()`'s merge logic
  (§5.2) treats an absent property-level policy as "unconstrained," falling back to the organisation
  policy exactly as it does today. No UI element described in §12 appears for a property with no
  committee policy configured — "no config → feature invisible, not locked," matching the existing
  `FinancialConfiguration.status === 'ACTIVE'` conditional-display precedent from M2.

---

## 16. Testing strategy

Mirrors existing test file conventions (`*.test.ts` per module, integration tests hitting a real test
database per `test/helpers/db.ts`'s isolation guarantees) rather than introducing a new test framework or
pattern.

**Backend integration tests, by area:**

- *Membership & authority*: add/end/history for committee membership; `committeePosition` carries no
  implicit capability; `startDate`/`endDate` window enforcement for `COMMITTEE_MEMBER` specifically, plus
  a regression suite re-running the *existing* membership test files for every other `PropertyRole`
  unchanged, to prove §6.2's cross-role review claim empirically, not just by inspection.
- *Policy resolution & precedence*: org-only, property-only, both-configured-agreeing,
  both-configured-conflicting (property stricter / property looser — confirm looser never wins),
  currency mismatch at each level, delegated-authority carve-out, emergency bypass with and without
  policy permission, over-budget forcing committee regardless of amount band.
- *Decision lifecycle*: single approval below threshold (stays `PENDING`), threshold reached (resolves
  `APPROVED`), two different quotes each receiving some approvals (neither combined), `REJECT_ALL_QUOTES`
  threshold, `REJECT_JOB` with/without mandatory reason, abstention (incl. conflict-of-interest flag),
  duplicate decision attempt (rejected, DB constraint), decision after membership revoked mid-review
  (rejected), decision from someone never in the eligible-approvers snapshot (rejected), expiry
  resolving `EXPIRED` and blocking release, concurrent decisions via `Promise.all` against a
  near-threshold request (exactly one flips the status).
- *Versioning*: material change superseding a `PENDING` request (old decisions preserved but excluded
  from the new tally); non-material change leaving the request untouched; attempting to decide against a
  superseded request's token (rejected).
- *External access security*: expired token, revoked token, replayed OTP, OTP after max attempts,
  cross-request token use, cross-scheme token use (mirroring `quote-procurement.test.ts`'s existing
  "contractor response via secure token" pattern, extended with the OTP step and a cross-record-leakage
  negative test per the gap analysis's own Ticket 3 testing note).
- *Enforcement bypass attempts*: Direct Work creation now produces a governing quote and is blocked by
  the same `READY` gate as RFQ-awarded work; manual `createCommitment` call before `WorkOrder.status`
  reaches `READY` (rejected); attempting to call the single-actor `approve()` endpoint directly as a
  `COMMITTEE_MEMBER` once the default capability is removed (rejected at the capability-gate level, not
  reachable at all).
- *Non-regression*: the full existing `maintenance`/`quotes`/`work-orders`/`approval-policy` suites
  re-run unmodified and passing; a general (non-strata) property's full existing maintenance/quote/work
  order flow re-run unmodified and passing, with no committee-related screen or check appearing anywhere
  in it.

**Frontend tests:** committee roster management screen (add/end/position/date validation), approval
policy editor (org vs. property precedence display), committee portal list/detail/decide flow, external
`/committee-approval/:token` page (OTP step, error states), and a regression pass on `useIsOperational`
plus the `StaffOnlyRoute` guard (per §1.2.9, already fixed in M1 — re-confirmed, not re-fixed, here) to
ensure the new `committee.decide`/`committee.view` capabilities don't accidentally make
`useIsOperational` misclassify a committee member as staff (it currently keys off any `.manage`-suffixed
capability — `committee.decide`/`committee.view` are deliberately *not* named with a `.manage` suffix,
specifically to avoid re-triggering that check).

**Browser validation (per the client's explicit instruction):** a synthetic strata scheme with multiple
committee members, demonstrating: authenticated portal approval reaching threshold; secure external
approval via OTP; a non-committee owner attempting and failing to access committee data; a committee
member from a different scheme attempting and failing to access this scheme's submission; a general
property's maintenance flow working unaffected with no committee UI present anywhere.

---

## 17. Proposed implementation sequence

1. **Schema migration** (§3) — additive only; `npx prisma migrate dev`, verify `prisma migrate status`
   clean, regenerate client.
2. **Capability/config change** (§6.5/§6.6) — remove `quotes.approve`/`financials.view` from
   `COMMITTEE_MEMBER` defaults; add `committee.decide`/`committee.view`; frontend audit for incidental
   reliance on the removed grants (flagged §6.6) completed *before* this step ships.
3. **`PropertyMembership` extension** — `committeePosition` field, date-window enforcement in
   `AuthorizationService`, `PeopleService` additive changes (`committeePosition`, explicit `startDate`
   input) — with the full cross-role regression suite (§16) run immediately after, before anything else
   depends on it.
4. **Approval policy extension** — `PropertyApprovalPolicy`/`PropertyApprovalPolicyRule`/
   `CommitteeApprovalPolicy` services + `resolve()` extension (§4/§5) — unit-tested against the full
   precedence matrix before any caller is changed.
5. **Direct Work bypass fix** (§3.2/§10#4) — synthetic quote creation, with the existing Direct Work test
   suite re-run and extended.
6. **Committee decision core** — `CommitteeSubmissionPack`, `CommitteeApprovalRequest`,
   `CommitteeApprovalEligibleApprover`, `CommitteeDecision`, `CommitteeApprovalComment`,
   `CommitteeDecisionService` (the shared decision primitive, §10#5/#6), wired into chokepoints #1–#3.
7. **Work order release gate extension** (§10#7) and **commitment-creation restriction** (§10#8) — the
   two enforcement closures, tested against both legitimate release and every bypass attempt in §16.
8. **External token + OTP** (§9) — `CommitteeApprovalToken`, rate limiters, email templates, public
   routes.
9. **Committee portal + staff screens** (§12) — Stitch design pass first, then implementation against
   the now-stable API surface from steps 1–8.
10. **Full regression, browser validation, completion report** — per the client's §11/§12 instructions.

Each step is independently testable before the next begins, consistent with not shipping a half-wired
approval mechanism at any intermediate point.

**Status:** steps 1–6 are complete, including chokepoint #3's variation wiring (step 6's "wired into
chokepoints #1–#3") — closed in the order #1 (Direct Work quotes), #2 (RFQ award), #3 (work order
variations), each gated on the previous one's full regression passing before proceeding, per standing
instruction. Step 7 (release gate / commitment-creation restriction) is complete for the parts that
intersect the quote and variation paths (§10 rows 7–8). Step 8 (external token + OTP) is now **complete**
— see §9.2/§9.4/§11.5 for the as-implemented design, which tightens the original spec (OTP-gated
confidential detail, a separate non-consuming verify step, two sequential transactions instead of one
for `/decide`). Step 9 is **backend-complete, frontend not started**: the authenticated committee portal
routes and staff-side comment routes are implemented and tested; the Stitch-designed screens themselves
(§12) are blocked on Stitch tool availability per the standing fallback policy. In-app and email
notifications (invitation emails, OTP emails, comment-reply notifications) are implemented alongside the
above. Step 10 (full regression, browser validation, completion report) is covered by the M3 completion
report.

---

## 18. Outstanding client decisions and recommended defaults

| # | Decision needed | Recommended default (this document's working assumption) |
|---|---|---|
| 1 | Emergency-work treatment: retrospective ratification vs. some other statutory model | Retrospective ratification within a configurable grace period (§5.5) — **not yet legally confirmed for any specific jurisdiction** |
| 2 | Material-change tolerance for quote amount corrections | Zero tolerance — any numeric change is material (§8.1) |
| 3 | `requiredApprovalCount`: fixed count only, or also percentage-of-current-committee | Fixed count only for M3; percentage is a scoped future extension (§4.2) |
| 4 | Should a conflict-of-interest abstention remove that member from the eligible-approver *denominator* used for quorum, or only flag the vote | Flag only, no denominator adjustment, since `requiredApprovalCount` is a fixed count, not a fraction (§7.2/§14) |
| 5 | Request/token/OTP expiry windows (14 days / 10 minutes / 7-day emergency grace) | As stated in §3.3/§9.4 — configurable per property, these specific numbers are starting defaults only |
| 6 | Whether variations should ever be held to stricter bands than original quotes | No — same bands apply to both in M3 (§5.4) |
| 7 | Whether a failed emergency ratification should trigger any automated consequence (beyond flagging) | No automation — a failed ratification is recorded and surfaced; any follow-up action is a human governance decision outside WaslProp (§5.5) |
| 8 | Whether committee members should ever be granted finer-grained, per-category or per-amount decision authority (beyond the blanket per-property eligibility snapshot) | Out of scope for M3 — every currently-effective `COMMITTEE_MEMBER` on a property is eligible for every request on that property (§6.3); finer delegation is a scoped future extension |
| 9 | Exact wording/branding of the "this is a retrospective ratification, not a pre-authorisation" copy shown to committees for emergency work | Deferred to the Stitch design pass (§12) — functionally required, wording not yet drafted |

---

## 19. Worked examples

### 19.1 Routine maintenance, general (non-strata) property

Property has `isStrataManaged = false`. No `PropertyApprovalPolicy`/`CommitteeApprovalPolicy` row exists
and none is ever created for it. `resolve()`'s property side is always "unconstrained"; only the
organisation policy applies, exactly as it does today. No committee screen appears anywhere for this
property. **Unaffected by M3**, verified by regression test (§16).

### 19.2 Committee-approved expenditure, strata scheme

Scheme has a `PropertyApprovalPolicy` with a band `$5,000–$20,000 → requiresCommittee: true,
requiredApprovalCount: 2`. A manager runs an RFQ, selects a $12,000 quote. `QuoteRoundsService.award`
calls the extended `resolve()`; `committeeApprovalRequired: true`. A `CommitteeSubmissionPack` v1 and a
`CommitteeApprovalRequest` (requiredApprovalCount: 2) are created; eligible approvers snapshot =
currently-effective committee members. Two members approve the same `quoteId` via the portal → request
resolves `APPROVED` → the shared primitive (chokepoint #5) sets the quote's `approvalStatus: APPROVED` →
`WorkOrdersService.updateStatus` to `READY` succeeds.

### 19.3 Emergency work

A burst pipe is logged with `procurementPath: EMERGENCY_WORK`. The matched band has
`emergencyBypassAllowed: true`. Work proceeds to `READY`/issuance immediately. A ratification-mode
`CommitteeApprovalRequest` is created in parallel with a 7-day grace `expiresAt`. The committee reviews
after the fact; if they approve, the request resolves `APPROVED` with `outcome: QUOTE_APPROVED` and
nothing further happens (the work already proceeded). If they reject, the request resolves `REJECTED`
with `outcome: JOB_REJECTED`, which is recorded and surfaced but does not undo the already-completed
work.

### 19.4 Direct Work

A manager creates a Direct Work order for $8,000 against the same scheme/band as §19.2. Under the fixed
bypass, `WorkOrdersService.create` now also creates a synthetic `ContractorQuote` (amount $8,000, source
`DIRECT_WORK`) and calls `resolve()` against it — `committeeApprovalRequired: true`, identical treatment
to the RFQ case above. The work order cannot reach `READY` until the same committee tally resolves.
Before this fix, this exact scenario reached `READY` with zero approval of any kind.

### 19.5 Over-budget expenditure

A $3,000 quote falls under a band with `requiresCommittee: false` (below the committee threshold), but
`BudgetAvailabilityService` reports that approving it would take the budget line negative, and
`overBudgetRequiresCommittee: true` for that band. `resolve()`'s unconditional OR (§5.2 step 4) sets
`committeeApprovalRequired: true` anyway, with `overBudgetTriggeredCommittee: true` recorded in the
snapshot/reason — the committee is asked to decide specifically because of budget impact, not amount.

### 19.6 Work order variation

An approved $15,000 work order (committee-approved per §19.2) needs a $6,000 variation. The same
property policy band structure applies to the delta ($6,000) under `isVariation: true`. If that delta
alone crosses into a `requiresCommittee: true` band, a new `CommitteeApprovalRequest` is created for the
variation specifically — independent of the original request, which remains resolved and untouched
(the original work is not re-litigated; only the incremental variation is).
