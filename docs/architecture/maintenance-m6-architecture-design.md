# WaslProp Maintenance Workflow M6 — Formal Work Order Issuance and Financial Commitments: Architecture Design

Status: **DESIGN ONLY — not implemented.** No application code, Prisma migration, or schema change
has been applied as part of this document. This is the M6 architecture approval gate deliverable.
Backend commit `8ee27f2` and frontend commit `9852af6` (M5, client-approved) remain the current HEAD
of both repositories.

Scope note: this document covers the client's M6 spec sections 2–16 (architecture audit through
frontend/M7-prep). Sections 17–18 (testing, completion report) are implementation-phase deliverables,
not design-phase ones, and are only outlined here (§16) for traceability.

---

## 1. Executive finding

M2 ("Financial and Budget Integration") was not merely planned — **it is fully implemented** in the
current codebase: `PurchaseCommitment`/`PurchaseCommitmentEvent` models, `PurchaseCommitmentService`
(create/adjust/consume/release/cancel, row-locked, idempotent, over-budget override logic),
`BudgetAvailabilityService`, `MaintenanceRequest`'s financial-allocation fields, and a working
frontend (`PurchaseCommitmentPanel.tsx`, `FinancialAllocationSection.tsx`) are all present and
exercised by existing tests. The M2 plan document the client's spec implicitly assumes as "to be
built" was in fact the plan *for* this already-shipped work.

This substantially changes M6's shape from what its own wording ("reuse the M2 PurchaseCommitment
model and service") might suggest to a reader unfamiliar with the codebase: M6 is **not** building a
commitment system from scratch. M6's real job is:

1. A new, explicit **work order issuance** step in the lifecycle (does not exist today — `READY` is
   the existing approval-complete gate, and nothing distinguishes "ready" from "formally issued").
2. Wiring the *already-complete* `PurchaseCommitmentService` into that new step as an **automatic**
   trigger (today it is manual-only, gated by `financials.manage`/`financials.approve`, callable at
   any time after `DRAFT`/`CANCELLED`).
3. A new formal work-order **document** (richer than the existing WaslSign acceptance PDF) and
   **contractor delivery** tracking — both genuinely new.
4. Wiring **variation approval → commitment adjustment**, which the variations service already reads
   around (it excludes the work order's own commitment from budget-availability math, with a doc
   comment literally saying "M2/M6's adjustCommitment use of the same parameter") but never writes.
5. One structural refactor of `PurchaseCommitmentService` to make its mutating methods
   transaction-composable (§9) — required for issuance atomicity, not a redesign.

The defensive-governance audit (§5, client spec §5) also lands on firmer ground than a cold read of
the spec implies: every failure mode the client lists (missing snapshot ⇒ no approval required,
missing committee decision ⇒ approval, missing signature ⇒ complete, missing financial config ⇒
controls disabled) is **already fail-closed** in the M3/M5-era code this design reuses unchanged (see
§5's table). M6's job there is almost entirely "re-run these same checks at the new issuance
chokepoint," not invent new ones — with one genuine new failure mode to close: a governing quote
revised or superseded concurrently with issuance (§5, §9).

---

## 2. Existing architecture — audit against the client's checklist

All confirmed directly against the current codebase (not assumed from the M2 plan).

| System | File(s) | State |
|---|---|---|
| WorkOrder lifecycle / `VALID_TRANSITIONS` | `work-orders.service.ts:59-66` | `DRAFT→READY→SCHEDULED→IN_PROGRESS→COMPLETED`, `CANCELLED` from any non-terminal state. **No issuance concept.** |
| READY release gate | `work-orders.service.ts:416-495` (`updateStatus`) | Governing-quote presence check, `workflowMode` floor check, `deriveWorkflowResult`/`canReleaseWorkOrder`, committee-request PENDING/REJECTED check, and (post-M5) the committee-required-but-no-APPROVED-request check. Complete and fail-closed for *READY*; none of it re-runs at any later lifecycle point today. |
| `QuotesService` | `quotes.service.ts` (full) | `create`/`reviseQuote`/`setWorkflowMode`/`approve`/`approveViaCommitteeDecision`/`startSignatureWorkflow` all present; M5 closed the revision-snapshot bypass. No concept of "freeze the governing quote once issued" — a quote in status `APPROVED` is still in `REVISABLE_STATUSES` (`quotes.service.ts:34`) and can be revised after its work order is `READY`. **Gap for M6 §9** (issuance against a concurrently-revised quote). |
| `QuoteRoundsService.award()` | `quote-rounds.service.ts:705-830` | Resolves the approval policy fresh at award (chokepoint #2), creates the `WorkOrder` row itself (`status: DRAFT`), sets `selectedQuoteId`. Complete, unaffected by M6. |
| Work order variation approval | `work-order-variations.service.ts` (full) | Full parallel workflow to quotes (workflowMode/approvalStatus/signatureStatus, `finalizeIfComplete`). **Already reads** the work order's `PurchaseCommitment` (excluding it from budget-availability math, `:220-229`) but **never writes to it** — confirmed via grep, zero calls to `PurchaseCommitmentService` anywhere in this file. This is exactly M6 §11's gap. |
| `ApprovalPolicyService` | `approval-policy.service.ts` (full) | `resolveWithPolicyContext` is the single resolution function; unaffected by M6 except being called again at the new issuance chokepoint (§4, §5). |
| Committee approval / frozen packs | `committee-approval-request.service.ts`, `committee-submission-pack.service.ts`, `committee-decision.service.ts` | Full M3 implementation: versioned, frozen `CommitteeSubmissionPack` snapshots; `CommitteeDecisionService.recordDecision` tallies and calls `quotes.approveViaCommitteeDecision`/`variations.approveViaCommitteeDecision`. The **versioned immutable snapshot pattern** here (`pack.version`, frozen `quotesSnapshot`/`attachmentIds`) is the direct precedent reused for the new `WorkOrderIssuanceDocument` (§6). |
| Signature / acceptance workflows | `waslSign.ts`, `quotes.service.ts:startSignatureWorkflow`, `quoteAcceptanceDocument.ts` | Full WaslSign integration; `generateQuoteAcceptanceDocument`/`generateVariationAcceptanceDocument` (pdf-lib) are the direct precedent for the new, richer `generateWorkOrderIssuanceDocument` (§6) — same page geometry, same "return bytes + compute signature-field coordinates" shape (not needed for the issuance doc itself, which has no signature fields of its own — see §6). |
| Contractor compliance/eligibility | `contractors/compliance/eligibility.service.ts` | `ContractorEligibilityService.evaluateForWorkOrder` exists and is enforced **once**, at `assignContractor` time (`work-orders.service.ts:604-614`). **Never re-checked later** — a credential can expire between assignment and issuance, which may be weeks. §4 gap. |
| `PurchaseCommitment` model + service | `prisma/schema.prisma:5413-5511`, `purchase-commitment.service.ts` (full) | **Fully implemented**, not just planned (see §1). Manual-only today; every mutating method opens its own `this.prisma.$transaction` — not composable with an outer transaction as-is (§9 gap, the one required refactor). |
| `BudgetAvailabilityService` | `budget-availability.service.ts` (full) | `computeForBudgetLine` with `excludeCommitmentId` support already built for exactly this use case (adjust-in-place without double-counting). Reused unchanged. |
| Financial allocation / accounting config | `prisma/schema.prisma` (`MaintenanceRequest.financialFundId/expenseAccountId/financialBudgetLineId/estimatedExpenditure`, `FinancialConfiguration`, `FinancialFund`, `FinancialBudget`/`FinancialBudgetLine`, `AccountingAccount`, `AccountingPeriod`, `JournalEntry`) | All present (M2). `WorkOrder` itself still has zero FK into financials — allocation lives on `MaintenanceRequest`, read via `workOrder.maintenanceRequestId` (unchanged by M6; the new `PurchaseCommitment` row is M6's own first direct WorkOrder↔financials link, already modeled that way since M2). |
| PDF generation | `quoteAcceptanceDocument.ts` (pdf-lib) | The only existing PDF generator in the repo (confirmed via grep — no other `generate*Document`). Reused as the template for §6's new generator. |
| Document storage | `lib/s3.ts` — `presignPut`, `presignGet`, `getObjectBytes` | **No direct server-side `putObject` helper exists.** Every existing document flow (quote attachments, variation attachments) is "client gets a presigned PUT URL, uploads directly, then registers the resulting key" — because the *client* always held the original bytes (an uploaded file). The issuance document is the first case where **the server itself generates the bytes** and must store them without a client round-trip. Flagged as the one new, small S3 primitive needed (§6). |
| Email / notification infra | `notifications/notifications.ts`, `lib/email.ts`, `lib/email/smtpEmailProvider.ts` | `notifyOrgStaff`/`notifyUser`/`notifyUsers` (in-app) + provider-agnostic `EmailProvider.send()` with the existing `EMAIL_SEND_DISABLED \|\| NODE_ENV === 'test'` kill-switch (`email.ts:15`) already used for committee external-access invitations. Reused unchanged for contractor delivery (§7) — **never sends a real email in dev/test**, consistent with this project's standing rule that the dev SMTP account is a real Gmail inbox. |
| Activity/audit | `activity/activity.ts` (`recordActivity`) | Unchanged; every new mutation records one `ActivityEvent`, same as everywhere else in the codebase. |
| Frontend — financial panels | `PurchaseCommitmentPanel.tsx`, `FinancialAllocationSection.tsx`, already wired into `WorkOrderDetailPage.tsx` | **Already built and already carries a doc comment**: *"Automatic creation at Work Order issuance is M6."* §14's frontend scope is therefore much smaller than the client spec implies — mostly additive (issuance action, document preview, delivery status), not new financial UI. |

---

## 3. Work order lifecycle extension — issuance as a new, distinct status

### 3.1 Decision: insert one new status, `ISSUED`, between `READY` and `SCHEDULED`

```
DRAFT -> READY -> ISSUED -> SCHEDULED -> IN_PROGRESS -> COMPLETED
  \        \         \           \            \
   -------- CANCELLED (from any non-terminal state, unchanged) --------
```

Rationale, directly against the client's own distinction list (§3):

| Client distinction | Existing/new state |
|---|---|
| Work order creation | `DRAFT` (unchanged) |
| Quotation selection | `selectedQuoteId` set (Direct Work: at creation; RFQ: at award) — unchanged, not a status |
| Approval completion | `READY` (unchanged meaning: `canReleaseWorkOrder` + committee check pass) |
| Readiness for issuance | `READY` — **this is what READY already means**; the client's spec explicitly says not to assume READY *already is* formal issuance, and it is correct not to assume that, but READY is correctly kept as "readiness," the step immediately before issuance |
| Formal issuance | **new `ISSUED`** — the authorised manager's explicit act (§3.3) |
| Contractor acknowledgement | a field on `WorkOrder` (`acknowledgedAt`/`acknowledgedMethod`), not a new status — see §3.4 |
| Work execution | `SCHEDULED`/`IN_PROGRESS` (unchanged) |
| Completion | `COMPLETED` (unchanged) |
| Cancellation | `CANCELLED` (unchanged transition set, extended with mandatory-reason capture, §12) |

This is "the smallest backward-compatible extension" per the client's own instruction: one enum
value, one new transition edge (`READY → ISSUED`), `ISSUED → SCHEDULED` replacing today's
`READY → SCHEDULED` edge. Every work order already in `READY` or beyond at migration time needs no
backfill — a migration simply adds the enum value; existing rows keep their current status
untouched, and the one additional manual step (issue before scheduling) only applies going forward.
No second status enum, no parallel "issuance state machine."

Naming precedent: this codebase already has an `issuedAt`/`issuedByUserId` pair on `LevySchedule`
(`schema.prisma:1726`) for an analogous "formally issued, now immutable" concept — the new
`WorkOrder` fields below reuse that exact naming, not a new vocabulary.

### 3.2 New `WorkOrder` fields

```
issuedAt           DateTime?
issuedByUserId     String?
/// The governing ContractorQuote's id AT THE MOMENT OF ISSUANCE — frozen,
/// distinct from selectedQuoteId (which could, before this milestone,
/// still be repointed by a later reviseQuote()). See §3.3's freeze rule:
/// post-issuance, selectedQuoteId and issuedQuoteId are guaranteed equal,
/// because no further revision is possible once ISSUED.
issuedQuoteId      String?
issuedDocumentVersion Int?
acknowledgedAt       DateTime?
/// Free text ("verbal — phone call", "email reply", "signed in person") —
/// no contractor portal exists for a two-way digital acknowledgement
/// today (see §7's own flag). Recorded by a manager, not the contractor.
acknowledgedMethod   String?
cancellationReason   String?
cancelledAt          DateTime?
cancelledByUserId    String?
```

`VALID_TRANSITIONS` updated to:
```ts
DRAFT: ['READY', 'CANCELLED'],
READY: ['ISSUED', 'CANCELLED'],
ISSUED: ['SCHEDULED', 'CANCELLED'],
SCHEDULED: ['IN_PROGRESS', 'CANCELLED'],
IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
COMPLETED: [],
CANCELLED: [],
```

### 3.3 The freeze rule — closing the "revised concurrently with issuance" gap

`QuotesService.reviseQuote()`'s `REVISABLE_STATUSES` (`quotes.service.ts:34`) includes `APPROVED`,
meaning an approved, `READY`-governing quote can be revised today, silently invalidating what READY
already certified (M3's own revision-invalidation path already handles this correctly *while still in
READY* — `markComparisonsStaleForMaintenanceRequest`, a fresh committee resubmission — but nothing
stops a revision **after** issuance). The client spec's §4 ("prevent issuance against ... superseded
quotation") and §9 ("issuance against a quotation revised concurrently") both point at the same rule:

**Binding rule: once a work order reaches `ISSUED` (or later), its governing quote can never be
revised again.** `reviseQuote()` gains one additional guard: if the quote's `workOrderId` points at a
`WorkOrder` whose status is `ISSUED`/`SCHEDULED`/`IN_PROGRESS`/`COMPLETED`, reject with "This work
order has already been issued — use a work order variation for any further change." This is not a new
mechanism: `WorkOrderVariationsService` *is* the existing, already-complete mechanism for "additional
scope/cost discovered once a Work Order is already authorised" (its own doc comment, verbatim) — M6
simply makes that the exclusive path post-issuance, closing the gap rather than building a second one.

Concurrency: the `issueWorkOrder` transaction (§9) re-reads the governing quote's `status` and
`supersededAt` *inside* its own row lock, immediately before generating the document — so a revision
that commits a split second before the issuance lock is acquired is seen (issuance then fails with
"this quote has changed, re-confirm the workflow before issuing"); a revision attempted after the lock
is held blocks on `reviseQuote()`'s own row-level contention until issuance's transaction completes,
at which point the new `ISSUED` status itself is what makes `reviseQuote()`'s new guard trigger.

### 3.4 Contractor acknowledgement

No contractor portal/authentication exists in this codebase (contractors interact only via the
unauthenticated RFQ-token link and email). A genuine two-way "contractor clicked accept" flow is **out
of scope for M6** — flagged as an M7+ confirmation item (§17). For M6, "contractor acknowledgement
where supported" is satisfied by a manager-recorded fact (`acknowledgedAt`/`acknowledgedMethod`), set
via a simple `POST /work-orders/:id/acknowledge` action, never automatically inferred from email
delivery success (delivery ≠ acknowledgement, per the client's own §7 distinction).

---

## 4. Mandatory issuance authorisation — checklist mapping

`WorkOrdersService.issueWorkOrder(organisationId, actorUserId, workOrderId)`, every check performed
**inside** the transaction's row lock (not before it — a check-then-act gap outside the lock is
exactly the race the client's §9 warns about):

| Client checklist item | Existing mechanism reused | New work |
|---|---|---|
| Organisation and property access | `requireCapability` middleware at the route (new `work_orders.issue` — see §13 on why not reusing `work_orders.manage` alone) | Route wiring only |
| Issuing user's permissions | Same capability check | — |
| Governing quotation identity and version | `governingQuote(workOrder)` (existing) + assert `status === 'APPROVED'` and `supersededAt === null` | New explicit assertion (today only implicitly relied on via `canReleaseWorkOrder`) |
| Current authorised expenditure | `WorkOrderVariationsService.getCommercialSummary().authorisedTotal` (existing) | Used as the commitment amount (not `estimatedCost` alone — §8) |
| Applicable approval policy | `ensureApprovalPolicyResolved` (M5) re-run against the quote | — |
| Delegated expenditure authority | Already baked into `approvalPolicySnapshot.delegatedAuthorityApplies` (M3) | Re-read, not recomputed (frozen at approval time, correctly) |
| Manager approval | `deriveWorkflowResult`/`canReleaseWorkOrder` (existing, same as READY gate) | Re-run fresh, not trusted from the past |
| Committee approval and quorum | The M5-hardened committee-request-row check (existing) | Re-run fresh |
| Signature requirements | `deriveWorkflowResult` (existing — `signatureResult(null)` already fails closed to `PENDING`) | Re-run fresh |
| Contractor eligibility and compliance | `ContractorEligibilityService.evaluateForWorkOrder` (existing) | **New: called again at issuance**, not trusted from assignment time (§2 gap) |
| Financial allocation | `maintenanceRequest.financialBudgetLineId`/`financialFundId` (existing) | Read, branch on presence (§8) |
| Current budget availability | `BudgetAvailabilityService.computeForBudgetLine` (existing) | Re-run fresh, inside the lock |
| Over-budget restrictions/overrides | `PurchaseCommitmentService.decideOverBudget` (existing — reused verbatim, not reimplemented) | Called via the new tx-composable path (§9) |
| Maintenance request / work order lifecycle | `status === 'READY'` transition guard (existing pattern, new edge) | — |

"Committee approval must not replace manager approval or signature requirements where both are
applicable" (client §4) is already structurally true: `committeeApprovalRequired` and `workflowMode`'s
`requiredGates` (`approval.service.ts:32`) are independent fields merged by `resolveWithPolicyContext`,
never substituted for each other — `canReleaseWorkOrder` requires the workflow-mode gates to complete
*and* the committee check passes separately. No new logic needed, only re-invoking what exists.

If any check fails, `issueWorkOrder` throws a `ConflictError`/`ForbiddenError` with the specific
missing requirement named (mirroring the existing READY-gate error style exactly) — never a generic
"cannot issue."

---

## 5. Defensive governance audit — scoped to maintenance-expenditure/commitment boundaries

Per the client's §1 instruction, this audit is scoped to the maintenance→quote→approval→commitment
chain only — not a platform-wide refactor. Each named failure mode, mapped to its current state:

| Failure mode | Current state | M6 action |
|---|---|---|
| Missing policy snapshot ⇒ no approval required | **Already closed** (M5 `ensureApprovalPolicyResolved`, carried forward unchanged) | Re-invoke at the new issuance chokepoint |
| Missing governing quotation ⇒ unauthorised issuance | Partially closed (READY gate already checks "cost entered, no quote") | New explicit `governingQuote !== null` + `status === 'APPROVED'` assertion at issuance (§4) |
| Missing budget allocation ⇒ treated as unlimited | **Already closed** (`BudgetAvailabilityResult`'s explicit `{ noApprovedBudget: true }` sentinel, never a numeric default) | Reused unchanged; `decideOverBudget` already treats "no budget" the same as "over budget" (requires override), never as "unlimited" |
| Missing committee decision ⇒ treated as approval | **Already closed** (M5 release-gate "must have an APPROVED committee request" check) | Re-invoke at issuance, not only at READY |
| Missing financial configuration ⇒ silently disables controls | **Already closed** (`PurchaseCommitmentService.createCommitment` throws if no `FinancialConfiguration` row exists) | Reused unchanged via the tx-composable refactor (§9) |
| Missing signature record ⇒ treated as complete | **Already closed** (`signatureResult(null)` → `PENDING`, never `COMPLETED`) | Re-invoke via `deriveWorkflowResult` at issuance |
| *(new, M6-specific)* Governing quote revised/superseded concurrently with issuance | **Open today** (§3.3) | Closed by the freeze rule + row-lock re-check (§3.3, §9) |

"Review direct API calls, alternate lifecycle transitions, manual commitment operations and
concurrent requests. Do not rely on frontend action visibility for enforcement" — every check above
is a backend assertion inside `issueWorkOrder`/`reviseQuote`, independent of what the frontend shows;
the manual commitment endpoints' interaction with issuance is separately closed in §13.

---

## 6. Formal work order document

### 6.1 New model — `WorkOrderIssuanceDocument`

Versioned and immutable, mirroring `CommitteeSubmissionPack`'s already-established pattern (a frozen
snapshot + an incrementing `version`, never mutated once created — a material change produces a new
version row, not an edit):

```
model WorkOrderIssuanceDocument {
  id               String   @id @default(cuid())
  organisationId    String
  workOrderId       String
  version           Int
  storageKey        String
  /// Frozen content snapshot (quote terms, scope, amount, GST, contractor,
  /// property, conditions) at generation time — never re-read live from
  /// the quote/work order after this row is created, same discipline as
  /// CommitteeSubmissionPack.quotesSnapshot.
  snapshot          Json
  generatedAt       DateTime @default(now())
  generatedByUserId String

  @@unique([workOrderId, version])
}
```

Content (client §6 list, all sourced from already-existing fields — no new data collection
required): work order `publicReference`; `maintenanceRequest.publicReference`; organisation name;
property name + `isStrataManaged` label; space/lot name; contractor name/company/email; governing
quote's `quotationReference` + `issuedDocumentVersion` (as "quote version N"); `description`/scope;
`inclusions`/`exclusions`; `amountExclGst`/`gstAmount`/`amount` (total); site contact — **new,
optional free-text field needed** (`WorkOrder.siteAccessInstructions String?`,
`WorkOrder.siteContactName String?` — neither exists today, both nullable, filled in at issuance time
by the issuing manager, not mandatory); `scheduledAt`/estimated completion where set; `warrantyInfo`;
attachment list (existing `ContractorQuoteAttachment` rows, same frozen-id-list pattern as
`CommitteeSubmissionPack.quotesSnapshot[].attachmentIds`); `issuedAt`; issuing user's name.

**Configurable work order conditions** (client: "requiring written approval before undertaking
additional expenditure... do not hardcode as universally applicable"): a new, optional
`FinancialConfiguration.defaultWorkOrderConditions String?` (organisation/property-level default
text, editable in the existing financial-settings area) plus a per-issuance override textarea —
printed verbatim into the document's "Conditions" section, blank if neither is set. Never a hardcoded
legal clause.

**Never exposed to the contractor** (client's explicit list): the document generator receives only
the fields above — never `budget-availability` figures, never other quotes from the same comparison,
never committee discussion/decision text, never resident identity beyond what the work itself already
requires (space/lot name only, never the reporting resident's name — consistent with
`residentWorkOrderStatusLabel`'s existing resident-facing redaction discipline, applied here in the
opposite direction).

### 6.2 Storage — the one new S3 primitive

`lib/s3.ts` gains one function: `putObjectBytes(key: string, bytes: Uint8Array, contentType: string): Promise<void>`
— a direct server-side `PutObjectCommand` against the already-configured S3 client (no presigning,
since the server itself holds the bytes). This is the only new storage primitive in M6; everything
else reuses `presignGet` for later retrieval, identical to every other document in the system.

### 6.3 Immutability and re-versioning

"Subsequent edits must not silently alter the historical issued work order" — satisfied structurally:
version `N` is never updated after creation. A variation approved post-issuance (§11) or any other
material change triggers generation of version `N+1` (new row, `issuedDocumentVersion` bumped on
`WorkOrder`), never a mutation of version `N`. Every historical version remains retrievable
(as built: `GET /work-orders/:id/issuance/documents` lists versions and `GET /work-orders/:id/issuance/documents/:documentId/download` returns a short-lived presigned URL, both `work_orders.view`), gated the same as the attachment download
endpoints (`committee.view`/`work_orders.view` + organisation ownership).

---

## 7. Contractor delivery

### 7.1 New model — `WorkOrderIssuanceDeliveryAttempt`

Append-only, one row per attempt (original send or manual resend) — mirrors this codebase's existing
append-only-event convention (`PurchaseCommitmentEvent`, `ActivityEvent`) rather than a mutable
"delivery status" field that could lose history on overwrite:

```
model WorkOrderIssuanceDeliveryAttempt {
  id                         String   @id @default(cuid())
  organisationId             String
  workOrderIssuanceDocumentId String
  /// Snapshotted, not a live FK read — the contractor's email at time of
  /// send may differ from their current record later.
  recipientEmail             String
  recipientContractorId      String
  attemptedAt                DateTime @default(now())
  status                     DeliveryAttemptStatus   // SENT | FAILED
  failureReason              String?
  /// Null for the automatic send at issuance time; set for a manual resend.
  performedByUserId          String?
}
```

### 7.2 Semantics

- Formal issuance (`issueWorkOrder`) triggers exactly one delivery attempt immediately after the
  transaction commits (delivery is explicitly **not** inside the DB transaction — client §9: "external
  document storage and email delivery cannot be assumed to participate in the database transaction").
- A delivery failure never rolls back or invalidates the already-committed issuance — it records a
  `FAILED` attempt row and the Work Order detail page shows a "Delivery failed — retry" action.
- `POST /work-orders/:id/issuance-documents/:version/resend` creates exactly one new
  `WorkOrderIssuanceDeliveryAttempt` row and re-sends the same stored document (never regenerates it,
  never creates a new `WorkOrderIssuanceDocument` version, never touches the commitment) — this is
  what makes "a delivery retry must not create another work order or commitment" trivially true: retry
  only ever inserts into this one append-only table.
- Reuses `lib/email.ts`'s existing `isEmailSendDisabled()` kill-switch unchanged — in dev/test,
  delivery attempts are recorded with the distinct status `SUPPRESSED` (decided at implementation —
  recording `SENT` would claim a send that never happened; `SENT` itself means "accepted by the mail
  provider", never proof of mailbox delivery, and the UI labels it "Sent", not "Delivered"),
  **never a real send**, honoring this project's standing "the dev SMTP account is a real Gmail inbox"
  rule.
- "Formal issuance" (the `ISSUED` status + document version) is recorded and queryable independent of
  delivery outcome — the client's explicit "distinguish formal issuance from successful email
  delivery" is satisfied by these being two different tables/concepts, not two states of one field.

---

## 8. Automatic purchase commitment creation

### 8.1 Trigger and amount

Exactly one trigger: the `READY → ISSUED` transition inside `issueWorkOrder`, for a work order whose
`maintenanceRequest.financialBudgetLineId` **or** `financialFundId` is set (i.e., "for applicable
financial properties" — a work order on a property with no financial allocation at all simply skips
commitment creation entirely, unchanged general-property behaviour).

Amount = `WorkOrderVariationsService.getCommercialSummary(workOrderId).authorisedTotal` — **not**
`workOrder.estimatedCost` alone. This matters: a variation approved *before* issuance (the system does
not forbid this, even though it is the unusual case) must already be folded into the committed amount
at issuance, or the commitment would under-represent the true authorised exposure from the moment it
is created.

Confirms the client's explicit non-triggers, all already true by construction (none of these states
ever reaches `issueWorkOrder`, since it only runs on the `READY → ISSUED` edge):
logged/quoted/AI-analysed/committee-requested/committee-approved/approved-but-not-issued all stop
short of `ISSUED`. No new guard needed — the existing status machine already makes this impossible to
reach the commitment-creation code from any of those states.

### 8.2 No GL journal

Unchanged invariant (ADR-018, M2): `PurchaseCommitmentService` never constructs a `JournalEntry`,
structurally enforced by `createCommitment`'s own code never importing anything from
`financial-reports.service.ts`'s journal-writing paths. M6 adds no new journal-writing code either —
reusing `createCommitment`'s existing body verbatim (via the tx-composable refactor, §9) preserves
this by construction, not by a new rule to remember.

---

## 9. Atomicity, concurrency, idempotency

### 9.1 The nested-transaction problem (the one required refactor)

`PurchaseCommitmentService.createCommitment`/`adjustCommitment`/`releaseCommitment` each open their
own `this.prisma.$transaction(...)`. Calling one of these from *inside* `WorkOrdersService`'s own
`issueWorkOrder` transaction would use a **different** Prisma client (the outer `tx`, vs. the
service's own `this.prisma`), producing two independent transactions — not atomic, and defeating the
client's explicit §9 requirement ("if mandatory commitment creation fails, issuance must not be
recorded as successfully completed").

**Fix**: extract each method's body into a `*WithinTransaction(tx: Prisma.TransactionClient, ...)`
sibling (mirroring the exact pattern `WorkOrdersService.maybeCreateDirectWorkQuote(tx, ...)` and
`BudgetAvailabilityService.computeForBudgetLine(..., client)` already use elsewhere in this codebase —
not a new pattern). The existing public `createCommitment`/`adjustCommitment`/`releaseCommitment`
become thin wrappers: `return this.prisma.$transaction((tx) => this.createCommitmentWithinTransaction(tx, ...))`.
Every existing caller (the manual API routes, all existing M2 tests) is unaffected — same signature,
same behaviour, same transaction guarantees, just now also independently callable with a
caller-supplied `tx`. `issueWorkOrder` calls the `*WithinTransaction` form with its own `tx`.

### 9.2 Row locking

`issueWorkOrder` opens `tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE``
as its first statement (identical pattern to every other locked mutation in this codebase), then
re-reads `status` from that locked row before proceeding — this is what prevents two concurrent
issuance requests from both succeeding (the second blocks until the first commits, then sees
`status = 'ISSUED'` and fails with a clear "already issued" conflict), and what makes the governing
quote's `status`/`supersededAt` re-check (§3.3) race-free against a concurrent revision.

`PurchaseCommitmentService`'s own `financial_configurations ... FOR UPDATE` lock (already existing)
is acquired *after* the work-order lock, inside the same transaction — consistent lock ordering with
every other path that touches both (no new deadlock risk introduced, since no other code path
acquires these two locks in the reverse order).

### 9.3 Idempotency / duplicate prevention summary

| Client requirement | Mechanism |
|---|---|
| Duplicate commitments from repeated issuance requests | `PurchaseCommitment.workOrderId` unique constraint (existing) + the work-order row lock making a second concurrent attempt see `status ≠ READY` before it would even reach commitment creation |
| Duplicate issuance from concurrent requests | Row lock + re-checked status guard (§9.2) |
| Budget oversubscription from concurrent work orders | `authorizeAgainstBudget` re-runs `computeForBudgetLine` **inside** the `financial_configurations` lock (existing `PurchaseCommitmentService` behaviour, unchanged) — two concurrent issuances against the same budget line serialise on that lock |
| Issuance against a concurrently-revised quote | §3.3 |
| Issuance using stale approval evidence | §4 — every check re-run fresh inside the lock, never trusted from an earlier read |
| Cross-property financial allocations | Existing `resolveFundAndBudgetLine` org+property-scoped lookups (unchanged) |
| Negative/inconsistent outstanding balances | Existing `outstandingOf`/`newOutstanding.lessThan(0)` guards in every `PurchaseCommitmentService` method (unchanged) |

---

## 10. Budget availability

No changes to `BudgetAvailabilityService` itself. `issueWorkOrder` calls
`computeForBudgetLine(..., tx, excludeCommitmentId: undefined)` (no existing commitment to exclude,
since issuance is the commitment's creation moment) to get `{ plannedAmount, actual,
outstandingCommitments, available }`, computes `projectedAvailable = available - authorisedTotal`,
and surfaces both figures in the issuance preview response — this is a read/compose operation in the
controller layer, not a new service method.

---

## 11. Variation-to-commitment integration

`WorkOrderVariationsService`'s `finalizeIfComplete` (the sole place `status` becomes `APPROVED`, per
its own doc comment) gains: after the existing finalization logic, if the work order has reached
`ISSUED` or later **and** has an `OPEN` `PurchaseCommitment`, call
`purchaseCommitments.adjustCommitmentWithinTransaction(tx, commitment.id, variation.amountDelta,
'Work order variation <publicReference> approved', actorUserId)` inside the same `finalizeIfComplete`
transaction (same §9.1 refactor pattern).

If the work order has **not yet** been issued when a variation is approved (the system permits this,
even though it is the unusual ordering) — no commitment exists yet, so nothing to adjust; the
variation's `APPROVED` amount is picked up automatically at issuance time via `getCommercialSummary`
(§8.1), which already is the authoritative total regardless of ordering. No special-casing needed.

A variation approved post-issuance also bumps `issuedDocumentVersion` and generates a new
`WorkOrderIssuanceDocument` version reflecting the revised total (§6.3) — generation is automatic;
**re-delivery to the contractor is a separate, manager-triggered action** (reusing §7's resend
action against the new version), not automatic — flagged as an open judgment call (§17) since an
automatic "we just changed your contract, here's a new email" without a human decision point felt like
the wrong default, but the client may prefer automatic notification.

"Do not create a separate unrelated commitment for every variation" / "do not reduce a commitment
below recognised or contractually obligated expenditure" — both already enforced structurally:
`adjustCommitment` operates on the one existing `workOrderId`-unique commitment (never creates a
second), and its own existing guard (`newOutstanding.lessThan(0)` throws) already prevents reducing
below the already-consumed amount.

---

## 12. Cancellation and commitment release

New `WorkOrdersService.cancelWorkOrder(organisationId, actorUserId, workOrderId, { reason,
releaseCommitmentAmount? })`:

- Requires `reason` (new, mandatory — `updateStatusSchema` today has no reason field at all for any
  transition; cancellation gets its own dedicated schema/endpoint rather than overloading
  `updateStatus`, since only cancellation needs a reason and the optional commitment-release amount).
- Distinguishes the four client-listed scenarios entirely via the work order's own current state at
  cancellation time — no new field needed to record *which* scenario applied, since it is always
  reconstructable from `status` (pre/post-issuance) and the commitment's `consumedAmount` (partial
  work/invoiced obligations already present):
  - **Before issuance** (`DRAFT`/`READY`): no commitment exists yet — cancellation is a pure status
    change.
  - **After issuance, before work begins** (`ISSUED`): commitment exists, `consumedAmount` is 0 — the
    full outstanding amount is normally safe to release in the same call.
  - **After partial work / contractual expenditure** (`SCHEDULED`/`IN_PROGRESS` with
    `consumedAmount > 0`): only the unconsumed remainder may ever be released — enforced by
    `releaseCommitment`'s existing `amount > outstanding` guard (unchanged).
  - **Invoices already exist**: out of scope for M6 (no `SupplierInvoice↔PurchaseCommitment` link
    exists yet — that is explicit M7 work, §15) — for M6, "obligations remain" is approximated by
    `consumedAmount > 0`, documented as a known limitation pending M7's invoice linkage.
- `releaseCommitmentAmount` is **optional and manager-supplied, never auto-computed** — satisfies "do
  not automatically release the entire commitment" while still allowing cancel+release as one action
  when the manager confirms it is safe (client §16 step 17's combined scenario). Omitting it cancels
  the work order without touching the commitment, leaving it for a separate, later
  `releaseCommitment`/`cancelCommitment` call once the manager is ready.
- Both the status change and the (optional) release happen in one transaction (§9.1's refactor again:
  `releaseCommitmentWithinTransaction`).
- Notifies the contractor and relevant stakeholders via the existing `notifyOrgStaff`/email
  infrastructure (unchanged mechanism, new trigger).
- `VALID_TRANSITIONS` already permits `CANCELLED` from `ISSUED`/`SCHEDULED`/`IN_PROGRESS` — "prevent
  further unauthorised execution against cancelled work orders" is already true by construction
  (`CANCELLED` is terminal, `VALID_TRANSITIONS['CANCELLED'] = []`).
- Historical commitments/work orders are never deleted (unchanged — `PurchaseCommitment.status`
  already has `CANCELLED` as a terminal, non-deleting state; `WorkOrder` rows are never deleted
  anywhere in this codebase).

---

## 13. Manual commitment bypass prevention

**Revised during implementation** — the blanket-reject approach originally proposed below was found
to directly break M2's own existing, approved, tested behaviour and was not implemented. Documenting
both for the record:

**Originally proposed (not implemented):** tighten `PurchaseCommitmentService.createCommitment`'s
existing guard so that, for a work order **with** a `maintenanceRequestId` (i.e., one that went
through the quote/approval pipeline at all), manual creation via the standalone API is rejected
outright with "this work order's commitment is created automatically at issuance." This was found,
on inspection of `purchase-commitments.test.ts`'s own `createWorkOrder` helper, to reject *every*
work order that test file exercises — every work order created anywhere in this codebase's M2 tests
(and, per `WorkOrder.maintenanceRequestId`'s own schema doc comment, the overwhelming majority of
real work orders) has a `maintenanceRequestId`. Applying this guard verbatim is a regression against
M2's own existing manual-commitment contract, not a new restriction on an unused edge case — rejected
per the client's own instruction not to "introduce a blanket restriction that breaks unrelated
financial workflows."

**What is actually implemented instead:** `createCommitment`'s existing guard
(`status === 'DRAFT' || 'CANCELLED'` → reject) is left unchanged — manual creation on a READY (or
later) work order, maintenance-linked or not, remains possible exactly as it was pre-M6. The real risk
this section exists to close is not "manual creation is possible" but "a manually-created, pre-
issuance commitment amount could silently diverge from the quote's authorised total once issuance
resolves the real figure" (client §8's non-trigger list: no commitment should exist that
misrepresents an approved-but-not-issued work order's true committed spend). `issueWorkOrder` (§8)
closes this directly: when it finds a commitment already exists for the work order (created manually
in advance via M2's own endpoint), rather than silently leaving it as-is, it reconciles the
commitment's `committedAmount` to the authorised total via `adjustCommitmentWithinTransaction` (the
same row-locked, budget-checked path a manual adjustment uses), recording a normal `ADJUSTED` event
with an explicit "reconciled... was pre-existing manual commitment" reason — auditable, and never a
silent under/over-statement of committed funds. The unique `workOrderId` constraint still prevents a
second commitment from ever being created at issuance; this only changes what happens when one is
already there. Verified by a new regression test (§16/test file) that manually creates a 3,000
commitment, issues an 8,000 work order, and confirms the commitment ends at exactly 8,000 with a
`CREATED` + `ADJUSTED` event pair.

`adjustCommitment`/`releaseCommitment`/`cancelCommitment` are **not** further restricted beyond what
already exists (`financials.manage`/`financials.approve` gating, mandatory reasons, existing
outstanding-balance guards) — these are the legitimate, existing maker-checker commitment-management
actions a manager uses after issuance (e.g., §12's cancellation-triggered release), not a bypass of
the issuance lifecycle itself.

---

## 14. Frontend implementation

Per §2's finding, most of the client's §14 list already exists via `PurchaseCommitmentPanel.tsx` and
`FinancialAllocationSection.tsx`, already wired into `WorkOrderDetailPage.tsx`. Net-new frontend work:

- `WorkOrderDetailPage.tsx`: an "Issue work order" action, visible only when `status === 'READY'` and
  the viewer holds the new `work_orders.issue` capability — opens a preview (server-rendered PDF via
  a new, read-only `GET /work-orders/:id/issuance-preview` endpoint that runs the same §4 checklist
  and returns the projected document content + budget figures **without** committing anything, so a
  manager can review before issuing) then confirms.
- Issued-state section: document version history (list, each linking to `presignGet` for that
  version), delivery status/attempts/resend button, acknowledgement capture form.
- `PurchaseCommitmentPanel.tsx`: update its own "Automatic creation at Work Order issuance is M6" doc
  comment to point at the now-implemented trigger; no structural change needed — it already renders
  whatever commitment exists, auto-created or manual.
- Cancellation flow: extend the existing status-change UI with the mandatory reason field and,
  post-issuance, an inline "release the outstanding commitment now?" optional amount field feeding the
  new `cancelWorkOrder` endpoint.
- Stitch: per this project's own standing fallback (used identically in M2/M3), if Stitch MCP tools
  are unavailable at implementation time, these are additions to the *existing* Work Order detail
  screen, not a new screen — implementation proceeds using the established design system without
  blocking.
- Financial information remains gated by `financials.view` independent of `work_orders.view`
  (unchanged pattern); general (non-strata) properties with no financial allocation simply never show
  the commitment/budget sections, exactly as `FinancialAllocationSection.tsx` already conditions on
  `FinancialConfiguration.status === 'ACTIVE'`.

---

## 15. M7 integration preparation

Already in place, requiring no new work:

- `PurchaseCommitmentEvent.sourceType`/`sourceId`/`sourceEventVersion` (M2, unique-constrained) — the
  exact idempotency key a future supplier-invoice-driven `consumeCommitment`/`releaseCommitment` call
  will use, already wired into `consumeCommitment`'s existing idempotent-no-op check.
- `WorkOrderIssuanceDocument.snapshot` (§6.1) carries the governing quote reference, contractor,
  fund/account/budget-line, and authorised amount an M7 invoice-matching flow will need to associate
  an invoice back to its originating work order/quote/variation history.
- No invoice matching, progressive processing, payment workflows, or closeout are implemented in M6 —
  confirmed as entirely M7, consistent with the client's own §15 instruction.

---

## 16. End-to-end acceptance scenario — service mapping

| Step | Service(s) |
|---|---|
| 1. Create + allocate maintenance job | `MaintenanceService.create`/`allocateFinancials` (existing, unchanged) |
| 2. Obtain/select AUD 8,000 quotation | `QuotesService.create`/`submit` or RFQ `award` (existing) |
| 3. Complete manager/committee/signature requirements | `setWorkflowMode`/`approve`/committee flow (existing) |
| 4. Verify available budget still 25,000 pre-issuance | `GET /work-orders/:id/issuance-preview` (new, read-only) |
| 5. Preview formal work order | Same preview endpoint (§14) |
| 6. Issue the work order | `WorkOrdersService.issueWorkOrder` (new) |
| 7. Exactly one 8,000 commitment created | `PurchaseCommitmentService.createCommitmentWithinTransaction` (refactored, §9) |
| 8. Available budget becomes 17,000 | `BudgetAvailabilityService.computeForBudgetLine` (existing, re-read) |
| 9. Actual expenditure unchanged at 15,000 | Unaffected — `PurchaseCommitment` never posts a journal (§8.2) |
| 10. Document + delivery record | `WorkOrderIssuanceDocument` + `WorkOrderIssuanceDeliveryAttempt` (new, §6–§7) |
| 11. Retry issuance → no duplicate | Row lock + unique constraint (§9) |
| 12. Propose 2,000 variation | `WorkOrderVariationsService.create` (existing) |
| 13. Commitment unchanged while pending | No write until `finalizeIfComplete` (§11) |
| 14. Complete variation approvals | Existing variation workflow (unchanged) |
| 15. Commitment increases to 10,000 | `adjustCommitmentWithinTransaction` from `finalizeIfComplete` (new wiring, §11) |
| 16. Available budget becomes 15,000 | Re-read via `computeForBudgetLine` (existing, automatic) |
| 17. Cancel + release unused, no obligations | `WorkOrdersService.cancelWorkOrder` with `releaseCommitmentAmount` (new, §12) |
| 18. Verify balances + audit history | `PurchaseCommitmentEvent` rows + `ActivityEvent` (existing, unchanged) |

Separately: a second cancellation scenario with `consumedAmount > 0` demonstrates
`releaseCommitment`'s existing guard correctly refusing to release the full amount.

---

## 17. Open judgment calls (documented defaults, per this project's own convention — not blockers)

1. **Automatic vs. manager-triggered re-delivery** after a post-issuance variation regenerates the
   document (§11) — default: generation automatic, delivery manual. Flag for client confirmation.
2. **Manual commitment endpoint restriction depth** (§13) — **resolved during implementation**: the
   originally-proposed `createCommitment` tightening was dropped (it broke M2's own existing tested
   behaviour); the real gap is closed instead by reconciling a pre-existing manual commitment's amount
   to the authorised total at issuance time. See §13 for the full reasoning. No longer open.
3. **"Obligations remain" detection for cancellation** (§12) — default: `consumedAmount > 0` as the
   M6 proxy, pending M7's real invoice linkage. Flag for client confirmation.
4. **New capability name** `work_orders.issue` (§4, §14) vs. reusing `work_orders.manage` — default:
   a new, narrower capability, consistent with this codebase's existing pattern of a dedicated
   capability for an irreversible/high-stakes action (e.g., `financials.approve` vs `financials.manage`)
   rather than overloading the general manage capability. Flag for client confirmation.
5. **Site contact / access instructions fields** (§6.1) are new, optional `WorkOrder` columns filled
   in at issuance time — not sourced from any existing field. Default: manager types them at issuance;
   no pre-fill source exists today. Flag for client confirmation on whether these belong at the
   `MaintenanceRequest` level instead (reusable across re-issuance) — proposed as a non-blocking
   future enhancement, not built in M6.

None of the above blocks implementation; each has a stated, reasoned default per `CLAUDE.md`'s
standing instruction to proceed with a documented assumption rather than stall on confirmation.

---

## 18. Proposed implementation sequence

1. Schema migration: `WorkOrderStatus.ISSUED`, `WorkOrder` new fields (§3.2, §6.1 site fields),
   `WorkOrderIssuanceDocument`, `WorkOrderIssuanceDeliveryAttempt`, `DeliveryAttemptStatus` enum,
   `FinancialConfiguration.defaultWorkOrderConditions`.
2. `PurchaseCommitmentService` tx-composable refactor (§9.1) — pure refactor, re-run existing M2 tests
   unchanged to confirm zero behaviour change for the manual API.
3. `reviseQuote()` freeze-rule guard (§3.3).
4. `lib/s3.ts` — `putObjectBytes` (§6.2).
5. `generateWorkOrderIssuanceDocument` (§6.1), new S3 storage wiring.
6. `WorkOrdersService.issueWorkOrder` (§4, §8, §9) + issuance-preview read endpoint.
7. Contractor delivery (§7) — reusing existing email infra.
8. `WorkOrderVariationsService` → `adjustCommitmentWithinTransaction` wiring (§11).
9. `WorkOrdersService.cancelWorkOrder` (§12).
10. `issueWorkOrder` pre-existing-commitment reconciliation (§13, revised from the original
    `createCommitment` guard-tightening proposal during implementation).
11. Frontend additions (§14).
12. Full regression (§17 of the client spec), completion report, local commits.

---

## 19. As-built deltas (recorded at implementation, 2026-12-28)

Changes made while implementing and validating M6 in the browser. The completion report covers each one in detail.

- **Freeze rule widened** (§3.3): the governing quote of an issued work order now refuses
  `setWorkflowMode` and `withdraw` as well as `reviseQuote`. Without this, the workflow mode could
  be changed after issuance, re-opening an approval step on an already-issued work order. A shared
  `QuotesService.assertGoverningQuoteNotIssued` enforces it.
- **Post-issuance document regeneration implemented** (§6.3/§11): `WorkOrdersService.regenerateIssuanceDocument`
  runs after the variation-authorising transaction commits, on all four authorising paths (NONE
  approve, APPROVAL_ONLY approve, committee decision, WaslSign callback). It writes version N+1 and
  carries the commencement/completion dates and conditions forward from version N. It is best-effort:
  if generation fails, the failure is logged and version N stays current. Re-delivery remains a
  manual resend (§17 item 1).
- **Document content**: the governing quote is printed as a contractor-facing label (quotation
  number and date when recorded, otherwise the date received, plus original/revision N), never the
  internal id. The commercial summary prints the quotation excl. GST and GST, then an "Approved
  variations" line when non-zero, then the total authorised, so the lines always add up. Long values
  wrap within the margin.
- **Delivery status**: `DeliveryAttemptStatus` gains `SUPPRESSED` (migration
  `20261228100000_m6_delivery_attempt_suppressed`); see §7.2 above.
- **Acknowledgement** (§7): `POST /work-orders/:id/issuance/acknowledgement` (`work_orders.issue`).
  The manager records the method and date. It is accepted once, only after issuance, with no
  future dates and no dates before issuance. It writes a `WORK_ORDER_ACKNOWLEDGED` activity
  (migration `20261228090000_m6_work_order_acknowledged_event`).
- **Cancellation** (§12): the generic `PATCH /status` refuses `CANCELLED`, so cancellation always
  goes through `POST /cancel` with a mandatory reason. Releasing commitment on cancel additionally
  requires `financials.manage`, matching the standalone release endpoint. Status is re-checked
  under the row lock.
- **Stale active-status lists** now include `ISSUED`: maintenance-request rejection guard,
  dashboards, back-office stats, AI tool, attention engine, and data-explorer metadata.

