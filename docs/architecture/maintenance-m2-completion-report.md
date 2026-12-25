# Maintenance Workflow — M2 Completion Report: Financial and Budget Integration

M1 is approved and closed (backend `e7cb37a`, frontend `41cca21`). This report covers M2 —
financial allocation on maintenance requests, a read-time available-budget calculation, and the
`PurchaseCommitment` (encumbrance) model and service defined by ADR-018.

## 1. Executive summary

M2 connects the maintenance workflow to the existing financial module without introducing a
second ledger, a duplicate Chart of Accounts/budget system, or a new accounting engine. A manager
can now attach a fund, expense account, budget line and estimated expenditure to a maintenance
request before quoting; the request, its work order, and the quote-comparison screen all show a
read-time available-budget figure computed from the existing General Ledger and a new
`PurchaseCommitment` encumbrance table. The `PurchaseCommitment` model, service and full lifecycle
(create, adjust, consume, release, cancel) are implemented and tested now; automatic commitment
creation at formal work-order issuance is deliberately deferred to M6, and invoice-closeout
consumption to M7, matching the client-approved gap-analysis milestone split (§13 Ticket 2).

Every new financial-adjacent field uses `Decimal(14,2)`; nothing is stored as a running balance —
available budget and outstanding commitment are always computed at read time from the GL and from
each commitment's own stored facts. No `PurchaseCommitment` ever posts a `JournalEntry`. Properties
without financial management enabled are completely unaffected — the financial allocation section
and purchase-commitment panel simply do not render for them, verified both in the test suite and in
the browser (§9).

Two real bugs were found and fixed before this report: `overBudgetWarning` was computed but
discarded on `createCommitment`/`adjustCommitment`'s response, and an upward `adjustCommitment`
compared only its delta against available budget instead of the new total exposure. A third,
UX-level gap was found during browser validation and fixed: the frontend's commitment-creation
form had no way to supply a fund or budget line, so every attempt to create a commitment failed
validation; it now inherits the originating request's own allocation automatically (§3, §8).

## 2. Implemented requirements

Against the maintenance-workflow gap analysis's own REQ IDs (client-confirmed scope, 2026-12-22):

| REQ | Description | M2 status |
|---|---|---|
| REQ-03-01 | Link job to a Fund | **Implemented** — `MaintenanceRequest.financialFundId` |
| REQ-03-02 | Link job to GL Code | **Implemented** — `MaintenanceRequest.expenseAccountId` |
| REQ-03-03 | Live available-balance view | **Implemented** — `BudgetAvailabilityService`, surfaced on the request, work order, and quote-comparison screens |
| REQ-03-04 | Available Budget formula | **Implemented** — ADR-018 D4, `Approved Budget − Actual − Outstanding Commitments` |
| REQ-03-05 | Over-budget warning | **Implemented** — `budgetControlMode` (`WARN`/`RESTRICT`, default `RESTRICT`) with mandatory-reason override |
| REQ-09-09 | Issuing WO creates a Committed hold | **Model/service implemented, manual trigger only** — automatic creation at formal WO issuance is M6 scope (gap analysis Ticket 2's own split) |
| REQ-09-10 | Available budget drops immediately | **Implemented** — a created commitment reduces available budget read-time, immediately |
| REQ-09-11 | Prevents overspending | **Implemented** — `RESTRICT` blocks without an authorised override |
| REQ-09-12 | Hold adjustable on approved variation | **Model/service implemented** — `adjustCommitment`; automatic triggering from a work-order variation is M6/M7 |
| REQ-09-13 | Hold released on cancellation | **Model/service implemented** — `releaseCommitment`/`cancelCommitment`; automatic triggering on WO cancellation is M6 |
| REQ-11-01 | Three-way match | Not in M2 scope (M7) — the GL-posting mechanism it depends on already exists (`SupplierInvoicesService.approve()`) |
| REQ-11-02 | Release hold on completed+invoiced | Not in M2 scope (M7) — `releaseCommitment`/`consumeCommitment` exist and are ready to be wired in |
| REQ-11-03 | Post final invoice as Actual Expense | **Already implemented pre-M2**, confirmed and reused unmodified — `SupplierInvoicesService.approve()` posts `Dr expense (+ GST_RECEIVABLE) / Cr ACCOUNTS_PAYABLE` at approval, not payment |

Also implemented, not separately REQ-numbered in the gap analysis: the explicit "no approved
budget" UI/API state (client's M2 §2 — never a misleading $0 available), and independent
`financials.view`/`financials.manage` gating of all new fields (client's M2 §8).

## 3. Architecture and schema changes

- `MaintenanceRequest` gained four nullable fields: `financialFundId`, `expenseAccountId`,
  `financialBudgetLineId`, `estimatedExpenditure` (`Decimal(14,2)`). Per the client-approved gap
  analysis decision 5 ("financial allocation happens at job level... carries forward unchanged into
  the resulting work order"), these fields live only here — `WorkOrder` reads them by following
  `maintenanceRequestId`, never duplicating columns. A `WorkOrder` created with no originating
  `MaintenanceRequest` therefore has no M2 allocation path (§13).
- New `PurchaseCommitment` model: `workOrderId` is a required, unique FK (one commitment per work
  order, enforced by the database); `originalCommittedAmount`/`committedAmount`/`consumedAmount`/
  `releasedAmount` are the only stored facts; `outstanding` is always computed
  (`committedAmount − consumedAmount − releasedAmount`), never stored; `status` is
  `OPEN | CLOSED | CANCELLED`. It is encumbrance-only — nothing in this model or its service ever
  creates a `JournalEntry`.
- New `PurchaseCommitmentEvent` model: one append-only table serving both "approved commitment
  adjustments" and "complete audit history" (`eventType` ∈
  `CREATED | ADJUSTED | CONSUMED | RELEASED | CANCELLED | OVERRIDE_APPLIED`, a signed `amount`
  delta, a mandatory `reason` for `ADJUSTED`/`CANCELLED`/`OVERRIDE_APPLIED`, and an idempotency key
  `(purchaseCommitmentId, sourceType, sourceId, sourceEventVersion)` scoped per-commitment so a
  future M6/M7 producer can call `consume`/`release` idempotently).
- `FinancialConfiguration.budgetControlMode` (`WARN | RESTRICT`, default `RESTRICT`).
- `ActivityEventType` extended with one coarse event per new mutating action (allocation update,
  commitment created/adjusted/consumed/released/cancelled).
- Migration `20261223163243_maintenance_financial_integration` applied cleanly against the dev
  database.

## 4. Existing services reused (not duplicated)

- **`FinancialReportsService.aggregateJournalLinesInRange`** — extracted into a new shared,
  exported function (`journal-aggregation.ts`), now used by both the existing financial reports and
  the new `BudgetAvailabilityService`. `FinancialReportsService` itself was reduced to a one-line
  delegating call; no behaviour change (verified via `tsc`/`eslint`/its own existing test suite).
- **`SupplierInvoicesService.approve()`** — already posts the GL journal at approval, not payment.
  This is what makes REQ-11-03 (and the "approved-unpaid = actual expense, payment never
  double-counts" requirement of client's M2 §4) already correct with zero new logic.
- **The `financial_configurations ... FOR UPDATE` row-lock pattern** (ADR-021), already used by
  `ledger-posting.service.ts`, `budgets.service.ts`, `accounting-periods.service.ts`, reused
  unmodified by `PurchaseCommitmentService.createCommitment`/`adjustCommitment`.
- **The `(scope, sourceType, sourceId, sourceEventVersion)` idempotency pattern**, already used by
  `JournalEntry`, reused (scoped per-commitment) by `PurchaseCommitmentEvent`.
- **`withPublicReference('PCOM', ...)`**, the existing collision-safe public-reference generator.
- **The three-tier `financials.view`/`financials.manage`/`financials.approve` capability model** —
  no new capability names were introduced, per the client's own instruction.
- **Existing frontend financial components and design tokens** (status-badge vocabulary, card/label
  layout) — no new screen was built; the Stitch MCP tools were unavailable this session (same as
  M1), which is immaterial here since client's M2 §7 explicitly permits reusing existing components
  for additions to existing screens.

No duplicate Chart of Accounts, fund, or budget entity was created anywhere in M2.

## 5. Budget calculation examples

`Available Budget = Approved Budget − Actual Recognised Expenses − Outstanding Commitments`
(ADR-018 D4), computed read-time by `BudgetAvailabilityService.computeForBudgetLine`:

**Example A — straightforward.** A budget line has `plannedAmount = 5,000.00`. No GL postings yet
against its account, no commitments. `Actual = 0.00`, `Outstanding = 0.00`,
`Available = 5,000.00`. A manager creates a `1,200.00` commitment on a work order against this
line: `Outstanding` becomes `1,200.00`, `Available` becomes `3,800.00` — confirmed live in the
browser (§9, screenshot 1 → 2).

**Example B — approved-unpaid invoice.** The same line's account receives a supplier invoice for
`800.00`, approved (not yet paid). `SupplierInvoicesService.approve()` posts
`Dr Repairs & Maintenance 800.00 / Cr Accounts Payable 800.00` immediately. `Actual` becomes
`800.00` the moment the invoice is approved — before any payment. Paying that invoice later posts
`Dr Accounts Payable / Cr Bank`, which never touches the expense account again, so `Actual` does
not move a second time. `Available = 5,000.00 − 800.00 − 1,200.00 = 3,000.00`.

**Example C — GST.** A `1,100.00` invoice including `100.00` GST is approved. The GL posting is
`Dr Repairs & Maintenance 1,000.00 / Dr GST_RECEIVABLE 100.00 / Cr Accounts Payable 1,100.00`.
`BudgetAvailabilityService` only aggregates the budget line's own `accountId` (the expense
account), so `Actual` increases by exactly `1,000.00`, never `1,100.00` — the comparison is already
ex-GST on both sides with no special-casing required, since `plannedAmount` is also a
planning figure with no GST component. This basis is flagged for accountant confirmation (§12).

**Example D — no approved budget.** A property has funds and an expense account configured but no
`APPROVED`/`ACTIVE` budget for the current financial year. `computeForBudgetLine` returns
`{ noApprovedBudget: true }` rather than a numeric `available`. The UI shows an explicit
"No approved budget" badge, never a misleading `$0.00` (client's M2 §2/§4 requirement, verified in
both the integration test suite and the budget-availability unit-level tests).

## 6. PurchaseCommitment lifecycle and invariants

```
CREATE (createCommitment)
  └─ validates: fund/budget-line belong to this org+property; amount > 0;
     at most one OPEN commitment per workOrderId (DB-unique, duplicate rejected)
  └─ authorizeAgainstBudget: fits available budget → OPEN, no warning
                              exceeds it, budgetControlMode=WARN → OPEN + warning
                              exceeds it, budgetControlMode=RESTRICT, no override → rejected (409)
                              exceeds it, RESTRICT + financials.approve + reason → OPEN + warning + OVERRIDE_APPLIED event
ADJUST (adjustCommitment, financials.approve only)
  └─ mandatory reason; re-checks the NEW TOTAL outstanding (not just the delta) against
     available budget, excluding this commitment's own existing exposure from that check
  └─ rejects if it would make outstanding negative
CONSUME (consumeCommitment)
  └─ rejects consuming more than outstanding; auto-closes at outstanding = 0;
     idempotent on a repeated (sourceType, sourceId, sourceEventVersion)
RELEASE (releaseCommitment) / CANCEL (cancelCommitment)
  └─ release: partial or full (omit amount ⇒ release everything outstanding), mandatory reason
  └─ cancel: releases the entire remaining outstanding amount, terminal CANCELLED status
```

Invariants, all enforced in `purchase-commitment.service.ts` and covered by its own test suite:

- `outstanding = committedAmount − consumedAmount − releasedAmount` is **never stored**, always
  computed, both in the service's own views and in `BudgetAvailabilityService`'s aggregation.
- A commitment **never posts a `JournalEntry`** — structurally true because no code path in this
  service (or anywhere else in the codebase) does so for a `PurchaseCommitment`.
- `workOrderId` uniqueness is a database constraint, not just an application check — a duplicate
  commitment for the same work order is impossible even under a race (confirmed by the concurrency
  test, §10).
- Every mutation writes exactly one `PurchaseCommitmentEvent` (plus a second `OVERRIDE_APPLIED`
  event when an override was used) — this is simultaneously the "approved commitment adjustments"
  audit trail and the "complete audit history" the client's M2 §3 asked for, from one table.
- A part-fulfilled commitment's remaining exposure is reduced **incrementally**, on each
  `consumeCommitment` call, rather than only on full reconciliation. This was an item ADR-018 left
  open; it is now a working default (documented in ADR-018's M2 addendum) that needs accountant/
  client confirmation before M7 wires it to real invoice events (§12).

## 7. Transactional and concurrency guarantees

- `createCommitment` and `adjustCommitment` each run inside one `prisma.$transaction`, row-locking
  the property's `FinancialConfiguration` (`SELECT ... FOR UPDATE`) before re-checking available
  budget and writing the commitment — the same lock pattern already used for budgets, levies, and
  ledger posting, so a concurrent commitment against the same budget line serializes rather than
  racing past the check.
- `adjustCommitment`/`consumeCommitment`/`releaseCommitment`/`cancelCommitment` additionally lock
  the specific `purchase_commitments` row before reading its current amounts, preventing two
  concurrent mutations on the same commitment from both reading a stale `outstanding`.
- Verified directly: two concurrent `createCommitment` calls against the same budget line, where
  only one can fit within available budget, resolve to exactly one success and one rejection — no
  double-spend of the same budget headroom (integration test, §10).
- `consumeCommitment` is idempotent on a repeated `(sourceType, sourceId, sourceEventVersion)` —
  a retry from a future automated caller (M6/M7) is a safe no-op, not a double-consumption.
- Duplicate commitment creation for the same work order is prevented at the database level
  (`workOrderId` unique constraint), not only by an application-level check, so it holds even under
  concurrent requests.
- Historical allocations remain traceable across budget revisions and financial-year boundaries:
  a `PurchaseCommitment` references its `financialBudgetLineId` at creation time directly, so even
  if that budget line's parent budget is later revised/superseded, the commitment's own origin
  stays resolvable — the same pattern ledger/journal rows already use.

## 8. Security and permission validation

- `financials.view`/`financials.manage`/`financials.approve` gate every new read/write
  independently of `maintenance.view`/`maintenance.manage`/`work_orders.view`/`work_orders.manage`
  — verified by code reading (confirmed `PROPERTY_MANAGER`/`FACILITY_MANAGER` never get
  `financials.*` by default) and by dedicated tests: a caller with `maintenance.manage` but no
  `financials.*` gets a 403 on every purchase-commitment endpoint and sees `null` allocation fields
  on `GET` requests for both the maintenance request **and** its work order; a `financials.view`-only
  committee member (no `maintenance.manage`) can read allocation/commitment data but not mutate it.
- This independence was found to be missing on the Work Order endpoints during this session's own
  review (the `maintenanceRequest.financialFundId`/`financialBudgetLineId`/`estimatedExpenditure`
  fields newly embedded in `GET /work-orders/:id` and `GET /work-orders` had no stripping for a
  viewer without `financials.view`) and was fixed before this report, mirroring the pattern already
  applied to `MaintenanceService`.
- `adjustCommitment` and the over-budget override path both additionally require
  `financials.approve` — the same maker-checker split already used elsewhere (e.g. budget
  approval), not a new approval mechanism (client's M2 §5 explicitly disallows inventing one).
- Cross-property/cross-organisation isolation: a budget line, fund, or work order from a different
  property or organisation is rejected (404/`NotFoundError`, never silently cross-wired) at every
  new endpoint — covered by dedicated tests.
- All M1 security fixes were preserved; no M1 test regressed.

## 9. Browser validation

Performed with two synthetic properties seeded via the real API (no invite/email flows used):
**Darling Harbour Towers** — strata-managed, financial management `ACTIVE`, one `ADMINISTRATION`
fund, one `EXPENSE` account, an `APPROVED`+`ACTIVE` budget with a `5,000.00` line — and
**Riverside General Apartments** — a general property with financial management never enabled.

1. ![Maintenance request — financial allocation with budget availability breakdown](./m2-screenshots/01-maintenance-request-financial-allocation.jpg)
   Fund/account/budget-line allocation, `AUD 1,200.00` estimated expenditure, and the full
   approved/actual/outstanding/available breakdown rendering correctly on the strata property's
   request.
2. ![Work order — purchase commitment created, inheriting the request's allocation](./m2-screenshots/02-work-order-purchase-commitment-created.jpg)
   A commitment created directly from the Work Order detail page, automatically using the fund and
   budget line already allocated on the originating request (no manual re-selection needed) and
   pre-filling the amount from the estimated expenditure.
3. ![Work order — commitment detail and audit history after a page reload](./m2-screenshots/03-work-order-purchase-commitment-audit-history.jpg)
   The same commitment, correctly recovered after a full page reload via the new
   `GET /purchase-commitments/by-work-order/:workOrderId` lookup (§13), with its `CREATED` audit
   event visible.
4. ![General property request — no financial section at all](./m2-screenshots/04-general-property-no-financial-section.jpg)
   Confirms client's M2 §1 architectural requirement directly: a property without financial
   management enabled shows no financial allocation section and behaves exactly as it did before
   M2.

Returning to the strata request after creating the commitment also confirmed the read-time
recomputation end-to-end: `Outstanding commitments` rose from `AUD 0.00` to `AUD 1,200.00` and
`Available budget` fell from `AUD 5,000.00` to `AUD 3,800.00` with no other change.

## 10. Automated test results

**New/extended backend tests** (all passing, both in isolation and in combined re-runs):

- `test/integration/purchase-commitments.test.ts` — 15 tests: create (happy path, validation,
  duplicate-work-order rejection, cross-property isolation, RESTRICT/WARN, override with
  `financials.approve`, bare-fund/no-approved-budget), adjust (reason + approve required, negative-
  outstanding rejection, upward-over-budget), consume (over-outstanding rejection, auto-close,
  idempotent retry), release/cancel (partial/full, audit trail), concurrency (two simultaneous
  creates against the same budget line — exactly one succeeds), security (403 for
  `maintenance.manage`-only; read-only for `financials.view`-only).
- `test/integration/budget-availability.test.ts` — 8 tests: no-allocation vs. no-approved-budget
  states, the formula itself, GST exclusion, approved-unpaid vs. paid invoices, reversed journal
  entries, multi-account isolation, organisation/property isolation.
- `test/integration/maintenance.test.ts`, new `financial allocation (M2)` block — 7 tests: happy
  path, cross-property isolation, non-EXPENSE/deactivated-account rejection, fund/budget-line
  mismatch rejection, CLOSED-request rejection, and `financials.view` gating in both `getById` and
  `list` for a `FACILITY_MANAGER` vs. a `COMMITTEE_MEMBER`.
- `test/integration/work-orders.test.ts` — existing suite re-run clean after the `financials.view`
  stripping fix (13 tests, no regressions).

**New frontend tests** (all passing): `test/financial-allocation-section.test.tsx` (5 tests),
`test/purchase-commitment-panel.test.tsx` (6 tests, including the "no allocation yet" state),
`test/quote-comparison.test.tsx` extended (+3 tests for the budget-impact card).

**Full regression, both repos:**

- Backend: 1201 tests across 82 files. Every M2-specific file passes 100% clean both alone and run
  together. Two separate full-concurrent-suite runs each showed 3–5 unrelated failures (ECONNRESET,
  `resetDb()` FK-constraint races, and assertion mismatches) — a **different** subset of files each
  time (e.g. `financial-budgets`/`public-references` on one run, `financial-ledger`/
  `financial-levies` plus one `purchase-commitments` test on another), never the same test twice,
  and every implicated file passed cleanly when re-run alone or in a smaller combined run. This
  matches `vitest.config.ts`'s own documented limitation ("Integration tests share one real
  Postgres test database — no per-file isolation") and the pattern the client's own M1/M2
  instructions anticipated — it was investigated per-occurrence, not assumed, and is a pre-existing
  infrastructure characteristic of the shared test database under full concurrent-file load, not an
  M2 regression.
- Frontend: 351/351 tests across 65 files, no flakiness observed.
- `npx tsc --noEmit`: clean on both repos.
- `eslint`: 0 errors on both repos (6 pre-existing warnings in frontend files untouched by M2).
- `npm run build` (frontend): succeeds (pre-existing bundle-size warning only, unchanged from M1).
- Backend OpenAPI document (`getOpenApiDocument()`): builds cleanly, 304 total paths including all
  6 purchase-commitment endpoints and the 2 new maintenance-request endpoints.

## 11. Updated client requirement traceability

`docs/architecture/financial-requirements-traceability.md` updated: FIN-015 moved to *Partial —
model/service done this milestone, automatic creation at WO issuance deferred to M6*; FIN-017 moved
to *Done — available-budget figure implemented, no standalone dashboard UI*. Both rows now point at
this track's M2 (previously "M16.8+"). See §2 above for the REQ-ID-level mapping against the
maintenance-workflow gap analysis, which is the authoritative, client-confirmed scope document for
this track.

## 12. Remaining client/accountant confirmations

Carried over and newly raised by M2, all implemented with a documented working default per
`CLAUDE.md`'s "default from double-entry principles, flag for validation, never block development"
policy:

1. **GST basis** (§5, Example C) — available budget compares against the expense account only,
   excluding GST (posted to a separate `GST_RECEIVABLE` account). Needs accountant confirmation
   that this is the intended comparison basis for budget control purposes.
2. **Partial-fulfilment consumption timing** (ADR-018, previously unresolved) — this session
   implemented **incremental** consumption (each `consumeCommitment` call reduces outstanding
   immediately) rather than waiting for full reconciliation. Needs client/accountant confirmation
   before M7 wires this to real invoice events.
3. **`budgetControlMode` default** — shipped as `RESTRICT` (block over-budget commitments unless
   explicitly overridden by a `financials.approve` holder with a reason). Needs client confirmation
   that this, rather than `WARN`-by-default, is the desired out-of-the-box behaviour per property.
4. **Accrual basis for "Actual"** — implemented as accrual (an approved-but-unpaid invoice counts
   immediately), matching the client's own M2 §4 instruction and the existing
   `SupplierInvoicesService.approve()` convention. Flagged for confirmation only because it is a
   genuine accounting policy choice, not because the implementation is in doubt.

## 13. Outstanding limitations

- A `WorkOrder` created with no originating `MaintenanceRequest` has no financial allocation path
  in M2 (no fund/budget-line to inherit) — a direct consequence of the client-approved "allocation
  lives at job level" decision, not an oversight. Revisit only if a direct-creation path gains its
  own allocation requirement.
- Automatic `PurchaseCommitment` creation at formal work-order issuance (REQ-09-09/10/11),
  automatic adjustment on approved variations (REQ-09-12), automatic release on cancellation
  (REQ-09-13), and invoice-driven consumption/release (REQ-11-01/02) are **not** wired in M2 by
  design — the model and service are complete and tested; M6/M7 add the triggering, per the
  client-approved gap-analysis milestone split. Creating/adjusting/releasing a commitment in M2 is
  a manual action from the Work Order detail page.
- The pre-existing, documented connection-pool/shared-test-database flakiness under full concurrent
  backend test runs (§10) remains unresolved — it predates M2, was investigated (not assumed) both
  by the backend test author and independently in this report, and is outside M2's scope to fix.
- No Stitch design pass was used for the new frontend UI; it was scoped and reviewed as additions
  to existing screens (financial allocation section on the request detail page, a commitment panel
  on the work order detail page, a budget-impact card on quote comparison), per the client's own M2
  §7 carve-out. If a genuinely new screen is needed in a later milestone, Stitch availability should
  be re-checked before proceeding.
- The new `estimatedExpenditure` figure embedded in a Work Order's `maintenanceRequest` response is
  serialized as a bare `Decimal.toString()` (e.g. `"1200"`), not `.toFixed(2)`, for consistency with
  `work-orders.service.ts`'s own existing convention for every other money field in that module —
  cosmetic only; the frontend's amount input accepts and displays it correctly either way.

## 14. Readiness for M3

M2's `PurchaseCommitment` model, service, and budget-availability calculation are complete, tested,
and ready to serve as the foundation M3 (committee/delegated-authority approval) and M6/M7
(automatic lifecycle wiring) both build on. No schema redesign is anticipated for either — the
model was explicitly built to support partial invoicing, approved variations, cancellations, credit
adjustments and release of unused commitments without a subsequent schema change (client's M2 §3
requirement), and the append-only `PurchaseCommitmentEvent` table already carries everything an
approval-policy extension would need to attach itself to.

**Both repositories were committed locally only — no push, merge, or deploy. M3 has not been
started and will not begin without separate, explicit approval**, per the client's instruction.
