# Maintenance Workflow — M7 Completion Report: Completion, Invoice Matching and Financial Closeout

M6 is approved. The baselines are backend `c2b95ef` and frontend `afbe978`. This report covers M7
as built, structured exactly as the client's M7 §20 requires.

Companion documents: the design
[`maintenance-m7-architecture-design.md`](maintenance-m7-architecture-design.md) (its "Adjusted
(B1/B2/B3a/B3b)" notes record where the build deviated);
[ADR-035](adr/ADR-035-maintenance-budget-valuation-basis-and-gst-registration.md) (valuation basis,
GST registration); [ADR-036](adr/ADR-036-work-order-invoice-consumption-reversal-and-closeout.md)
(consumption, reversal, obligation exceptions, closeout); and the user-facing
[`../guides/maintenance-end-to-end-flows.md`](../guides/maintenance-end-to-end-flows.md).

Everything below was checked against the code on disk (`git status` / `git diff` against the
baselines), the phase reports and the live acceptance run on the local stack (backend `:4201`,
frontend `:5174`, email suppressed, synthetic data only).

---

## 1. Executive summary

**Status.** M7 is implemented end to end in both repositories and stops at the M7 approval gate.
Nothing is pushed, merged or deployed, and M8 has not begun. Each repository has one local,
unpushed M7 commit on top of its baseline.

**What M7 delivers.**
- **Completion workflow.** Progress updates, feedback requests and contractor-reported completion
  are stored as submissions. Configurable completion evidence (organisation, property and
  category policy) with authorised exceptions. Manager **acceptance is now the only way to reach
  `COMPLETED`**.
- **Secure contractor submissions** without a native app. A purpose-scoped, expiring, revocable
  `WorkOrderSubmissionToken` (separate from the M6 read-only document token), with OTP, a
  per-browser session, rate limits and `Idempotency-Key` replay protection.
- **Invoice intake** on the existing `SupplierInvoice` model (contractor link, staff entry, link
  existing; five invoice kinds; duplicate detection) and **deterministic matching** (34 finding
  codes with explanation and remedy; no tolerance). Optional AI extraction is suggestion-only.
- **Atomic approval.** One transaction revalidates the match, posts the existing
  `SUPPLIER_INVOICE` journal and consumes the commitment, keyed by the invoice id. The generic
  accounts payable approve delegates linked invoices, so it is not a bypass.
- **One budget valuation basis** (ADR-035). The commitment, its consumption and budget actual are
  all measured as the amount recognised in the expense account. Scheme GST registration is now
  explicit, dated and insert-only.
- **Minimum reusable AP reversal** (restores consumption only before closeout), **retained
  obligations** on cancelled work orders with an authorised exception path, and an **explicit,
  insert-only financial closeout** that releases the unused commitment (ADR-036). Operational and
  financial stages are derived, never stored.
- **A read-time maintenance history** of activity, documents, ledger, commitment events and
  payments, filtered by permission.
- **M6 follow-ups.** Dev link/OTP capture and fault injection are fail-closed in hosted
  environments; over-budget committee approval must cover the current shortfall; cancellation
  assessments and operational notes are restricted to internal staff; the activity feed is
  filtered by capability.

**Acceptance.** The live run (2026-12-28, 20:01–20:16 UTC) passed all 25 steps of the mandatory
§17 scenario, the GST variants G1 (registered), G3 (declared later) and G4 (not declared), every
§18 bullet and both live §19 checks. No application code was changed during acceptance. Thirteen
observations are recorded in §17 (register items R-01 to R-13).

**Tests.**
- **Frontend:** the full suite passes (77 files, 528 tests), and type-check, lint and build are clean.
- **Backend:** type-check and lint are clean. Every test file passes when run on its own. A whole-suite run still has 8–11 infrastructure-flake failures in rotating files, which is the pre-existing test-DB pool contention (R-33). Details are in §14.

**Design.** Stitch MCP was unavailable for the whole of M7. All UI was built from the existing
design system. Every new or materially changed screen is in the Stitch register (§17.E), and
**no Stitch designs exist for M7 screens**.

**Public website.** The marketing site on the separate branch `feature/website-expansion`
(frontend worktree `waslproperty-frontend-website`) keeps M7 content gated until the client
approves M7. This report and M7 do not touch that worktree or `docs/marketing/`.

---

## 2. Original client requirement traceability

| Client § | Requirement | Implementation | Evidence |
|---|---|---|---|
| §1 | Architecture before build | Design doc (27 sections), ADR-035, ADR-036; 20 documented-default ambiguities (design §26); no blocking decision | design doc; this report §16 |
| §2 | Progress, feedback, contractor completion, manager acceptance; secure external submission | `WorkOrderSubmission`, `WorkOrderCompletionAcceptance`, `WorkOrderSubmissionToken`; public `/api/v1/work-order-submissions/:token`; generic `PATCH /status` refuses `COMPLETED` (409 `COMPLETION_ACCEPTANCE_REQUIRED`) | `m7-completion-lifecycle`, `m7-external-submissions`; live §17 step 7, [EXT-*], a03, a24–a27 |
| §3 | Configurable evidence, missing list, block acceptance/closeout, authorised exceptions | `MaintenanceCompletionPolicy` / `Requirement` (org, property, category); `WorkOrderRequirementException` (`work_orders.issue`, policy `ALLOWED_WITH_AUTHORITY`) | `m7-completion-requirements`; live [18-EVIDENCE], a22; photo exception refused 409 `REQUIREMENT_EXCEPTION_NOT_PERMITTED` |
| §4 | Contractor ↔ supplier relationship | `ContractorSupplierLink`: explicit, one active per (contractor, property), staff with `financials.manage`, never inferred | `m7-contractor-supplier-link`; frontend `ContractorSupplierLinkCard` |
| §5 | Intake channels, multiple invoices, duplicates | `WorkOrderInvoiceMatch` (unique per invoice), kinds `DEPOSIT/PROGRESS/FINAL/CANCELLATION_CHARGE/RETAINED_OBLIGATION`, `invoiceNumberNormalised`, document sha256 | `m7-invoice-entries`; live 409 `DUPLICATE_INVOICE_NUMBER` |
| §6 | Matching against commercial summary, actionable explanations, no tolerance | `invoice-matching.ts` (pure, re-run under locks at approval); authorised total read from the extended commercial summary | `m7-invoice-matching` (all 34 codes); a04, a20, a21 |
| §7 | AI extraction, suggestion only; manual path with AI off | `invoice-extraction.*` on the M5 OCR/interpreter/redaction/ProcessingJob/budget pipeline; writes only extraction tables | `m7-invoice-extraction`, `m7-ai-guarantees`; live [AI-OFF] [AI-ON-1..7], a09, a10 |
| §8 | Atomic approval and consumption | `WorkOrderInvoicesService.approve`: WO → invoice → commitment → config; journal + `CONSUMED` in one transaction; journal reconciliation assertion | `m7-invoice-approval-atomicity`, `m7-invoice-concurrency`; live fault rollbacks both directions |
| §9 | GST, accrual, consistent valuation basis | ADR-035: `GstRegistrationPeriod`, `PurchaseCommitment.valuationBasis`, posting matrix, controlled basis correction | `m7-gst-registration`, `m7-acceptance-scenario` (G1/G3/G4); live G1/G3/G4, a17–a19 |
| §10 | Partial payments, credits, reversals, derived status | Existing allocations (with row locks); `SupplierInvoiceStatus.REVERSED`; `CONSUMPTION_REVERSED` event; derived `paymentStatus` | `m7-credits-reversals`, `m7-payments-locking`; live [14], [18-REVERSAL-1..4], a06, a07 |
| §11 | Cancelled WO retained obligations | Retained outstanding is the remaining authority; `WorkOrderObligationException` for excess; no auto-release | `m7-cancelled-retained`; live [18-CANCEL-1..8], a23 |
| §12 | Financial closeout separate from completion | `WorkOrderFinancialCloseout` (insert-only), checks, confirmations, optimistic release amount; freeze after closeout | `m7-financial-closeout`; live §17 steps 20–24, a11–a13 |
| §13 | Notifications, truthful email status | Existing `notifyUser`/`notifyOrgStaff` inside the state-changing transaction; email via the existing provider with `SENT/FAILED/SUPPRESSED` | design §20; live: 14 issuance + 4 link deliveries all `SUPPRESSED` |
| §14 | End-to-end history, no duplicate archive | `GET /work-orders/:id/history`: read-time merge of activity, documents, ledger, commitment events, payments | live §17 step 25: 64 entries, a15, a16 |
| §15 | Permissions, isolation, M6 follow-up on assessments | Composed existing capabilities; `activity-visibility.ts`; cancellation assessment → `work_orders.manage` + `financials.view`; operational notes stripped | `m7-permission-matrix`, `m7-completion-permissions`, `m7-activity-visibility`, `m7-cancellation-visibility`; live [18-PERM] [18-XPROP] |
| §16 | Frontend extending existing pages; Stitch | Completion section, external page, invoices section, closeout panel, history tab, GST card, policy editor, resident card; Stitch blocked | 10 new frontend test files; screenshots a01–a29; register §17.E |
| §17 | Mandatory financial scenario | Scheme A, `NOT_REGISTERED`, committee path | all 25 steps PASS (§13) |
| §18 | Additional scenarios | All 19 bullets demonstrated live, plus CORS; after-closeout reversal cited from `m7-credits-reversals` | §13.3 |
| §19 | M6 follow-up safeguards | `env.ts` `superRefine` + `src/lib/devSafety.ts`; committee relevance rule (`OVER_BUDGET_COMMITTEE_APPROVAL_STALE`); carry-forward items registered | `env-validation`, `dev-safety`, `m7-over-budget-committee-relevance`; live [19-ENV] [19-OBC], a29 |
| §20 | Tests, report, local commits | This report; suites in §14 | §14 |

---

## 3. Architecture and schema changes

### 3.1 Reuse, not parallel systems

M7 creates no parallel accounting, invoice, contractor, approval or maintenance system. It extends
`SupplierInvoice` / `SupplierPayment` / `LedgerPostingService`, `PurchaseCommitmentService`, the
commercial summary, `ProcessingJob`, the committee OTP / verification-session pattern, the M5
extraction pipeline, and the activity and notification services.

**Baseline defects fixed on the M7 critical path** (design §2.3): D1 commitment
`*WithinTransaction` methods read before locking (now lock-then-read); D2 payment allocation
checked outstanding before any lock (now invoices, then payment, are locked); D3 supplier
invoice/allocation journals were reversible through the generic journal reversal (now
subledger-guarded); D4 `PATCH /cost` could change `estimatedCost` after issuance (now 409
`AUTHORISED_AMOUNT_FROZEN` / `ACTUAL_COST_DERIVED`); D5 the activity feed was unfiltered (now
`ACTIVITY_EVENT_VISIBILITY`); D6 supplier invoice approve and D7 generic status change had no row
lock (now locked).

### 3.2 Schema: one migration

`prisma/migrations/20261228130000_m7_completion_invoice_matching` (sorts after
`20261228120000_m6_final_remediation_documents`). It was applied to the dev and test databases,
and `test/helpers/db.ts` `resetDb` covers every new table.

| Change | Detail |
|---|---|
| 16 new tables | `gst_registration_periods`, `contractor_supplier_links`, `maintenance_completion_policies`, `maintenance_completion_requirements`, `work_order_attachments`, `work_order_submissions`, `work_order_submission_tokens`, `work_order_completion_acceptances`, `work_order_requirement_exceptions`, `work_order_invoice_matches`, `work_order_obligation_exceptions`, `work_order_financial_closeouts`, `work_order_invoice_extractions`, `work_order_invoice_extracted_fields`, `work_order_invoice_field_corrections`, `maintenance_completion_feedback` |
| 13 new enums | `GstRegistrationStatus`, `SupplierInvoiceGstTreatment`, `PurchaseCommitmentValuationBasis`, `WorkOrderInvoiceKind`, `WorkOrderInvoiceIntakeChannel`, `WorkOrderInvoiceMatchStatus`, `WorkOrderAttachmentKind`, `WorkOrderAttachmentStatus`, `WorkOrderSubmissionKind`, `WorkOrderSubmissionChannel`, `WorkOrderSubmissionStatus`, `WorkOrderSubmissionPurpose`, `CompletionRequirementExceptionPolicy` |
| Enum additions | `SupplierInvoiceStatus.REVERSED`; `PurchaseCommitmentEventType.CONSUMPTION_REVERSED`, `.REOPENED`; `ProcessingJobType.WORK_ORDER_INVOICE_EXTRACTION`; 28 `ActivityEventType` values |
| Existing models | `PurchaseCommitment.valuationBasis` (existing rows `GST_INCLUSIVE`; no event, no amount change). `WorkOrderVariation.amountDeltaExclGst`, `gstAmountDelta`. `SupplierInvoice.invoiceNumberNormalised` (SQL backfill), `gstTreatment`, `recognisedExpenseAmount`, `reversalJournalEntryId` (unique), `reversedAt`, `reversedByUserId`, `reversalReason` |
| Constraints | Partial unique: one active link per (contractor, property); one org-level completion policy; all-category requirements (B1 adjusted, plus 2 CHECKs). Unique `(submittedViaTokenId, idempotencyKey)`; one acceptance and one closeout per WO; one match per invoice |

### 3.3 Configuration

New env variables, all validated in `src/config/env.ts`: `DEV_EXTERNAL_LINK_CAPTURE`,
`DEV_FAULT_INJECTION`, `DEPLOYMENT_HOSTED` (default `false`);
`WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS` (1–30, default 14);
`INVOICE_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT` (2) and
`INVOICE_EXTRACTION_MAX_AI_CALLS_PER_WORK_ORDER` (10). `.env.example` is updated. `.env.test` pins both dev flags to `false`: without that, dotenv
backfilled the developer's `.env` values into test runs and validation refused to boot (B2).

### 3.4 Changed and new files (against the baselines)

**Backend** (excluding `docs/`): 38 tracked files modified (+3,168 / −224 lines) and 71 new
files under `src/`, `test/` and `prisma/`.

| Area | Modified | New |
|---|---|---|
| Schema / config | `prisma/schema.prisma`, `src/config/env.ts`, `.env.example`, `.env.test`, `src/errors/AppError.ts`, `src/lib/devFaultInjection.ts`, `src/middlewares/authRateLimit.ts`, `src/routes/v1/index.ts` | migration; `src/lib/devSafety.ts` |
| Financials | `purchase-commitment.service.ts`, `supplier-invoices.{service,controller,schemas}.ts`, `supplier-payments.service.ts`, `ledger-posting.service.ts` | `gst-registration.{service,controller,schemas}.ts`, `contractor-supplier-links.{service,controller,schemas}.ts` |
| Work orders | `work-orders.{service,routes}.ts`, `work-order-variations.{service,schemas}.ts`, `issuance-financial-allocation.ts`, `issuance-document-storage.ts` | `work-order-completion.{service,controller,schemas}.ts`, `completion-requirements.ts`, `work-order-attachments.service.ts`, `work-order-submission-links.service.ts`, `work-order-submission-access.{service,controller,routes}.ts`, `work-order-submission.email.ts`, `invoice-matching.ts`, `work-order-invoices.{service,controller,schemas}.ts`, `work-order-financial-status.ts`, `work-order-closeout.{service,controller}.ts`, `work-order-history.service.ts`, `invoice-extraction.{contract,worker,service,budget,controller}.ts` |
| Other modules | `activity.{service,controller}.ts`, `dashboard.service.ts`, `maintenance.{routes,service}.ts`, `properties.routes.ts`, `onboarding-job-scheduler.ts`, `quote-extraction-worker.ts` (ABN helper exported) | `activity-visibility.ts`, `src/modules/completion-policies/*` (4), `maintenance/completion-feedback.{service,controller}.ts` |
| OpenAPI | `document.ts`, `entities.schemas.ts`, `financial-accounts-payable.paths.ts`, `maintenance.paths.ts`, `work-orders.paths.ts` | `completion-policies`, `financial-contractor-supplier-links`, `financial-gst-registration`, `work-order-closeout`, `work-order-completion`, `work-order-invoices`, `work-order-submissions` `.paths.ts` |
| Tests | `test/helpers/db.ts`, `dashboard.test.ts`, `work-order-permission-matrix.test.ts`, `work-orders.test.ts`, `unit/env-validation.test.ts` | `test/helpers/m7-fixtures.ts`, `m7-invoice-fixtures.ts`; 22 `test/integration/m7-*.test.ts`; `unit/dev-safety.test.ts`, `unit/m7-ai-guarantees.test.ts` |
| Docs | `financial-requirements-traceability.md`, `financial-management-implementation-plan.md` | design doc, ADR-035, ADR-036, `docs/guides/maintenance-end-to-end-flows.md`, `m7-screenshots/` (29), this report |

**Frontend:** 23 tracked files modified (+1,115 / −41 lines) and 61 new files.

| Area | Modified | New |
|---|---|---|
| Work order page | `WorkOrderDetailPage.tsx`, `CommercialSummarySection.tsx`, `PurchaseCommitmentPanel.tsx`, `CancellationAssessmentCard.tsx`, `IssueWorkOrderModal.tsx`, `RecordVariationPanel.tsx`, `issuance.types.ts`, `variations.types.ts`, `labels.ts` | `modules/work-orders/completion/*` (13), `modules/work-orders/invoices/*` (25) |
| Financials | `accounts-payable-{api,hooks,types}.ts`, `purchase-commitment-types.ts`, `GeneralLedgerSettingsPage.tsx` | `GstRegistrationCard.tsx`, `gst-registration-{api,hooks,types}.ts` |
| Other pages | `App.tsx` (route), `ApprovalPolicySettingsPage.tsx`, `PropertyApprovalPolicyPage.tsx`, `ContractorDetailPage.tsx`, `ResidentRequestDetailPage.tsx`, `maintenance/types.ts` | `routes/external/ExternalWorkOrderSubmissionPage.tsx`, `modules/completion-policies/*` (4), `contractors/ContractorSupplierLinkCard.tsx`, `maintenance/CompletionFeedbackCard.tsx`, `completion-feedback{,-api}.ts` |
| Tests | `work-order-detail.test.tsx`, `approval-policy-settings.test.tsx`, `resident-request-detail.test.tsx` | 10 files (§14.3) |

**Frontend deviations from design §24** (not recorded as "Adjusted" notes in the design doc): the
invoices section sits in the main column, not the side column (F2a); `CancellationAssessmentCard`
is also gated on `work_orders.manage`, matching backend §18.3; no shared
`src/components/extraction/*` was extracted from the M5 quote panel (the invoice extraction panel
reuses `components/onboarding-review/provenance`, and no M5 file changed); there is no "info"
badge tone, so `primary` is used (F1).

---

## 4. Operational lifecycle

**Stored status is unchanged:** `DRAFT → READY → ISSUED → SCHEDULED → IN_PROGRESS → COMPLETED`,
plus `CANCELLED`.
- `ISSUED → COMPLETED` and `SCHEDULED → COMPLETED` exist only for the acceptance path.
- `COMPLETED` now means a manager with `work_orders.manage` verified and accepted the work under
  the WO lock, with every mandatory requirement satisfied or excepted. The acceptance is stored as
  an insert-only `WorkOrderCompletionAcceptance` with a frozen requirements snapshot.
- `COMPLETED` never implies invoice approval, payment, release or closeout.

**Derived operational stage** (`GET /work-orders/:id/completion`; first match wins): `CANCELLED`;
`COMPLETION_ACCEPTED` (status `COMPLETED`); `NOT_ISSUED` (`DRAFT`/`READY`); `COMPLETION_SUBMITTED`
or `CHANGES_REQUESTED` (state of the latest non-superseded completion report);
`FEEDBACK_REQUESTED` (an active completion-purpose link newer than the latest submission);
otherwise `WORK_IN_PROGRESS`.

**Derived financial stage** (`GET /work-orders/:id/financial-status`; computed on every read,
never stored):

| Stage | Rule |
|---|---|
| `NOT_APPLICABLE` | no commitment and no linked invoice |
| `FINANCIALLY_CLOSED` | closeout exists, no draft invoices, `paymentStatus` `NONE` or `FULLY_PAID` |
| `INVOICE_REVIEW` | any draft linked invoice or received invoice submission |
| `PARTIALLY_PAID` | `0 < paid < approved gross` |
| `OUTSTANDING_OBLIGATIONS` | approved invoices unpaid |
| `AWAITING_INVOICES` | commitment open with outstanding > 0 |
| `FULLY_PAID` | all approved paid, commitment outstanding 0, no closeout yet |
| `WORK_IN_PROGRESS` | otherwise |

**Invoice-level lifecycle** (client §10): received = contractor submission `RECEIVED`; awaiting
review = invoice `DRAFT` with a match; then `APPROVED`, `PART_PAID`, `PAID`; credited/reversed =
`REVERSED`; rejected = match `REJECTED` + invoice `VOID`.

A cancelled work order never becomes `COMPLETED` but can still reach `FINANCIALLY_CLOSED`. Live
evidence: the WO stayed `CANCELLED` after its closeout ([18-CANCEL]), and scheme F was a
non-financial work order with `applicable = false` (a28).

---

## 5. Invoice matching behaviour

**Function.** `evaluateInvoiceMatch` is pure and deterministic. It runs at intake, on every
`DRAFT` edit, on `GET …/match` and again inside the approval transaction, under the locks. Its
result is `MATCHED`, `MATCHED_WITH_WARNINGS` or `BLOCKED`. Each finding carries `code`,
`severity`, `message`, `explanation`, `remedy` and `data`. Explanations are template text built
from the numbers, so they need no AI.

**Approval rules.** Any `BLOCKING` finding gives 409 `INVOICE_MATCH_BLOCKED`. Every `WARNING` must
be listed in `acknowledgedWarningCodes`, else 409 `MATCH_WARNINGS_NOT_ACKNOWLEDGED`; the
acknowledgements are stored on the match. **No tolerance exists anywhere**, and an invoice never
raises authority.

**Remaining authority** (ADR-036) on a live WO is `min(basis authorised total − Σ approved
unreversed basis amounts, commitment outstanding)`; on a cancelled WO it is the retained
outstanding. The authorised total comes only from the extended commercial summary.

**Summary shown to the reviewer** (`AuthorisedExpenditureSummary`, a04): original quotation,
approved and pending variations, total authorised, previously approved, current invoice,
remaining, commitment and budget line, with gross and basis columns when they differ.

**The 34 finding codes** (design §9, every code covered by `m7-invoice-matching.test.ts`):

| Client §6 detection | Codes (severity) |
|---|---|
| Duplicates | `DUPLICATE_INVOICE_NUMBER` (B), `DUPLICATE_INVOICE_DOCUMENT` (B), `POSSIBLE_DUPLICATE` (W) |
| Supplier / contractor | `SUPPLIER_LINK_MISSING` (B), `SUPPLIER_CONTRACTOR_MISMATCH` (B), `SUPPLIER_INACTIVE` (B), `ABN_MISMATCH` (W) |
| Work order / document version | `WORK_ORDER_REFERENCE_MISMATCH` (W), `WORK_ORDER_NOT_ISSUED` (B), `WORK_ORDER_FINANCIALLY_CLOSED` (B), `REVISED_WORK_ORDER_DOCUMENT_PENDING` (W), `INVOICE_DATE_BEFORE_ISSUANCE` (W) |
| Authority / variations | `EXCEEDS_REMAINING_AUTHORITY` (B), `DEPENDS_ON_PENDING_VARIATION` (B), `PENDING_VARIATION_EXISTS` (I), `UNAUTHORISED_ADDITIONAL_CHARGES` (B) |
| Currency | `CURRENCY_MISMATCH` (B); no FX in M7 |
| GST | `GST_ARITHMETIC_MISMATCH` (B), `GST_RATE_UNUSUAL` (W), `GST_TREATMENT_DIFFERS_FROM_QUOTE` (W), `GST_REGISTRATION_NOT_DECLARED` (B), `COMMITMENT_VALUATION_BASIS_MISMATCH` (B), `TAX_INVOICE_DETAILS_MISSING` (W) |
| Evidence | `COMPLETION_NOT_ACCEPTED` (B, `FINAL` only), `COMPLETION_EVIDENCE_OUTSTANDING` (W), `INVOICE_DOCUMENT_MISSING` (W) |
| Allocation / period | `ALLOCATION_MISMATCH` (B), `COMMITMENT_OUT_OF_SYNC` (B), `ACCOUNTING_PERIOD_CLOSED` (B), `INVOICE_DATE_OUTSIDE_COMMITMENT_YEAR` (W) |
| Cancelled WO / kind | `CANCELLED_WITHOUT_RETAINED_OBLIGATION` (B), `EXCEEDS_RETAINED_OBLIGATION` (B), `INVOICE_KIND_INVALID` (B), `DEPOSIT_NOT_PERMITTED` (B) |

**Duplicate handling.**
- Staff create/link refuses a duplicate normalised number outright with 409.
- Duplicate checks ignore `VOID` and `REVERSED` invoices, so a replacement may reuse the number of
  a reversed invoice.
- A staff or contractor upload whose sha256 equals an in-use invoice document is refused with 409
  `DUPLICATE_INVOICE_DOCUMENT`, and the object is deleted.

**Reading a match on a non-draft invoice** (B3b gap 5). `GET …/match` is always a live
re-evaluation, so for an approved invoice it counts the invoice against itself. The UI therefore
calls it only for `DRAFT` invoices. For other statuses it shows the stored `lastEvaluation` and
`acknowledgedWarnings` snapshot.

**Live evidence:** matched 4,000 progressive invoice with 6,000 remaining (a04); exceeds-authority
block (a20); warnings needing acknowledgement (a21); USD → `CURRENCY_MISMATCH`; unlinked supplier
→ `SUPPLIER_CONTRACTOR_MISMATCH`; pending variation → `DEPENDS_ON_PENDING_VARIATION`; closed
period → `ACCOUNTING_PERIOD_CLOSED`.

---

## 6. Accounting and GST treatment

**Principle (ADR-035).** The budget valuation basis of every maintenance figure is the amount
recognised in the budget line's expense account: ex-GST when the scheme is GST-registered on the
invoice date, gross when it is not. The commitment, consumption and actual all use this basis. The AP liability is always the gross
total. The approval transaction asserts that the expense debit equals the basis amount and that
total debits equal the invoice total (`APPROVAL_JOURNAL_MISMATCH` would roll back).

**M6 finding.** M6 committed the GST-inclusive quote total, while actual was posted net of GST.
That is inconsistent for any GST-recovering scheme. History was not rewritten: existing
commitments are `GST_INCLUSIVE`, and a mismatch blocks approval until an explicit, audited
correction is made.

**Posting matrix** (status on the invoice date):

| Status | Posting | `gstTreatment` | Basis amount |
|---|---|---|---|
| `REGISTERED`, GST > 0 | Dr expense `amount` + Dr GST receivable / Cr AP `total` | `RECOVERABLE` | ex-GST |
| `NOT_REGISTERED`, GST > 0 | Dr expense `total` / Cr AP `total` | `NOT_RECOVERABLE` | gross |
| any, GST = 0 | Dr expense `total` / Cr AP `total` | `NO_GST` | gross |
| `NOT_DECLARED`, GST > 0 | Unlinked invoices: unchanged legacy posting. **WO-linked: blocked** `GST_REGISTRATION_NOT_DECLARED` | `RECOVERABLE` | ex-GST |

**Scheme GST registration** (`GET`/`POST /properties/:pid/financials/gst-registration`,
`financials.approve`) uses insert-only, dated, non-overlapping periods. A period cannot start on
or before the latest invoice date of an approved, part-paid, paid or reversed invoice on the
property (409 `GST_REGISTRATION_BACKDATED`). Every existing property is `NOT_DECLARED`, so unrelated supplier invoices behave as before.

**Issuance and variations.** At issuance, `REGISTERED` gives a `GST_EXCLUSIVE` commitment and
needs the quote's ex-GST breakout (`GST_BREAKOUT` checklist item); anything else gives
`GST_INCLUSIVE` (M6 behaviour), with a preview warning when `NOT_DECLARED`. Variations need
`amountDeltaExclGst` + `gstAmountDelta` when the commitment is `GST_EXCLUSIVE` or the scheme is
`REGISTERED` today (422 `VARIATION_GST_BREAKOUT_REQUIRED`). Approval-policy thresholds still
evaluate the gross amount.

**Basis correction.** `POST /work-orders/:id/commitment/valuation-basis-correction`
(`financials.approve`) writes one `ADJUSTED` event with source `VALUATION_BASIS_CORRECTION`. It is
allowed only while nothing is consumed, and the value must lie in `[floor(gross/1.1), gross]`.
The reverse case (`GST_EXCLUSIVE` commitment with a non-recoverable invoice) is referred to the
accountant.

**Invariants kept:** commitments never post journals; payment settles AP only and never posts
expense; the posting engine refuses closed periods; the invoice fund must equal the commitment
fund; actual follows the invoice date, and a cross-year invoice raises a warning.

**Live GST results** (all PASS):

| Variant | Result |
|---|---|
| G1 `REGISTERED` (B) | 8,800 quote → commitment 8,000 `GST_EXCLUSIVE`, available 17,000. Variation without breakout 422; with breakout, authorised gross 11,000 / basis 10,000, available 15,000. Invoice 4,400 `RECOVERABLE` → 19,000 / 16,000 / 15,000, GST receivable 400. Final 5,500 → 24,000 / 11,000 / 15,000, receivable 900. Closeout 1,000 + pay → 24,000 / 10,000 / 16,000. Ledger 140000 900, 200000 0, 500000 24,000 |
| G4 `NOT_DECLARED` (C) | Preview warning. Linked GST invoice `BLOCKED` `GST_REGISTRATION_NOT_DECLARED`, approve 409, 0 journals. GST-0 invoice 3,000 approved (Dr 500000 3,000 / Cr 200000 3,000). Unlinked generic AP 1,000 + 100 posts unchanged legacy |
| G3 declared later (C) | Issued 11,000 `GST_INCLUSIVE`. `REGISTERED` from 2026-07-01 → 409 `GST_REGISTRATION_BACKDATED`; from 2026-12-21 → 201. Invoice 4,400 `BLOCKED` `COMMITMENT_VALUATION_BASIS_MISMATCH`. Correction 9,999 → 422; 10,000 → 200 (`ADJUSTED` −1,000). Approve consumes 4,000: Dr 500000 4,000 / Dr 140000 400 / Cr 200000 4,400. Second correction 409 |

---

## 7. Transaction and concurrency guarantees

**Canonical lock order** on every M7 path and every existing path M7 touches. Each table is
skipped when not needed and never revisited out of order, and each lock is followed by a re-read:

```
work_orders → work_order_submission_tokens → supplier_invoices (ascending id)
→ supplier_payments → purchase_commitments → financial_configurations
```

| Path | Locks |
|---|---|
| Issuance | WO → (commitment) → config |
| Variation authorisation (all three entry points, including the WaslSign callback) | WO first → commitment |
| Cancellation | WO → commitment |
| Completion acceptance, changes, exception, evidence, progress | WO |
| External submission write | WO → token |
| WO invoice create / link / edit / unlink / reject | WO → invoice |
| **WO invoice approve**, reverse, obligation exception | WO → invoice → commitment → config |
| Valuation basis correction | WO → commitment → config |
| Financial closeout | WO → commitment |
| Generic approve, unlinked | invoice (re-check unlinked, else 409 `INVOICE_LINK_CHANGED`) → config |
| Generic approve, linked | unlocked read → delegate to WO approve |
| Payment record / allocate | invoices (ascending id) → payment → config |
| Allocation reversal | invoice → payment → config |

| Client §8 requirement | Mechanism | Evidence |
|---|---|---|
| Duplicate consumption | Event unique `(commitment, SUPPLIER_INVOICE, invoiceId, 1)` + `DRAFT` check under the invoice lock | live [18-DUP]: 1 `CONSUMED` |
| Duplicate journals | Journal unique `(property, SUPPLIER_INVOICE, invoiceId, 1)` (ADR-021) | live: 1 journal after replay |
| Retry semantics | Same `Idempotency-Key` → 200 `replayed: true`; another key → 409 `INVOICE_ALREADY_APPROVED`; key reused for another invoice → 409 `IDEMPOTENCY_KEY_REUSED` | `m7-invoice-approval-atomicity`; live §17 step 16 |
| Concurrent approvals over authority | Both take the WO lock; the second recomputes | live 2 × 3,000 vs 5,000 → one 201, one 409 `EXCEEDS_REMAINING_AUTHORITY`; `m7-invoice-concurrency` |
| Approval racing cancellation | WO lock; cancellation's stale release amount → 409 | live [18-RACE-CANCEL]: consumed + released ≤ committed |
| Approval racing variation | WO lock; approval reads committed variations only | live: approve 409 `DEPENDS_ON_PENDING_VARIATION`, variation 200, re-approve 201 |
| Posting fails → no consumption | One `$transaction`; dev fault `supplier-invoice-posting` | live: 500 `DEV_FAULT_INJECTED`, invoice `DRAFT`, 0 journals, 0 `CONSUMED` |
| Consumption fails → no journal | Dev fault `commitment-consumption` | live: 0 journals, 0 `CONSUMED`; recovery approve 201 |
| Manual consumption bypass | Manual `consume` refuses lifecycle commitments; no new public consume route | M6 governance tests |
| Generic approve bypass | Delegation with the same acknowledgement rule; generic void refuses linked invoices | live [18-DUP] via the AP route |
| Concurrent over-payment | D2 locks | `m7-payments-locking` |
| Concurrent closeout and approval | WO lock + optimistic `expectedReleaseAmount` → 409 `CLOSEOUT_RELEASE_AMOUNT_CHANGED` | `m7-financial-closeout` |

**Notifications** are written inside the state-changing transaction after its status guard, so a
replay returns before the write and each state change notifies exactly once (design §20).

---

## 8. Commitment consumption and release behaviour

| Event | When | Source |
|---|---|---|
| `CREATED` | Issuance (M6), on the issuance basis | WO issuance |
| `ADJUSTED` | Authorised variation (basis delta); obligation exception; basis correction | variation / `OBLIGATION_EXCEPTION` / `VALUATION_BASIS_CORRECTION` |
| `CONSUMED` | **Only** at invoice approval, in the journal's transaction; amount = basis amount | `SUPPLIER_INVOICE`, invoice id |
| `CONSUMPTION_REVERSED` | Invoice reversal **before** closeout, same transaction | `SUPPLIER_INVOICE_REVERSAL`, invoice id |
| `RELEASED` | Cancellation assessment (M6), or financial closeout | assessment / `WORK_ORDER_FINANCIAL_CLOSEOUT` |
| `REOPENED` | Obligation exception on a commitment the cancellation had closed | exception id |

**Rules.** Receiving, matching, extracting and acknowledging an invoice never consume. Payment
never consumes, releases or posts expense. Lifecycle-managed commitments **stay `OPEN` at zero
outstanding** until closeout, so "fully invoiced" stays distinct from "closed out"; manual
commitments keep the M2 auto-close. **No automatic release** happens on `COMPLETED`, on invoice
receipt or approval, or on payment: release happens only through the cancellation assessment (M6)
or financial closeout.

**Reversal** (ADR-036) is allowed only for an `APPROVED` invoice with no applied payments (409
`INVOICE_HAS_PAYMENTS`; reverse the allocations first). Before closeout, actual falls and
outstanding rises by the same amount, so available is unchanged. After closeout, the GL reversal
proceeds but the commitment is **not** restored (`consumptionRestored = false`, "Adjusted after
closeout" flag). A credit note is a full reversal plus a replacement invoice; partial credit notes
are deferred.

**Financial closeout** (`POST /work-orders/:id/financial-closeout`):
- Needs `financials.manage` + `financials.approve`, else 403
  `CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL`.
- Checks: `COMPLETION_ACCEPTED` (or cancellation assessed), `EVIDENCE_SATISFIED`,
  `NO_DRAFT_INVOICES`, `NO_UNPROCESSED_INVOICE_SUBMISSIONS`, `NO_PENDING_VARIATIONS`, both
  confirmations, and the release amount still current.
- Effects: releases the outstanding and closes the commitment; inserts the closeout with a
  checklist snapshot; revokes submission links; freezes the WO against new invoices, variations,
  cost edits, contractor change, evidence and links.
- Payments and reversals stay possible after closeout. No journal is modified.
- Unpaid approved invoices do not block closeout (they are AP, not encumbrance). The
  `FINANCIALLY_CLOSED` stage is shown only once they are paid.

**Live (§17 step 20):** 1,000 released; commitment `CLOSED` with
`RELEASED`/`WORK_ORDER_FINANCIAL_CLOSEOUT` −1,000; a second closeout → 409
`CLOSEOUT_ALREADY_RECORDED`; a new invoice → 409 `WORK_ORDER_FINANCIALLY_CLOSED`; the link
auto-revoked. Final commitment: 10,000 committed / 9,000 consumed / 1,000 released / 0
outstanding.

---

## 9. Cancellation invoice matching

Built on M6's `WorkOrderCancellationAssessment` and `retainedForInvoiceMatching`. Live work order
WO-KQ6SUE (scheme D), authorised 10,000:

| Step | Result |
|---|---|
| Cancel with assessment | retained 3,500, released 6,500; commitment `OPEN` 3,500; contractor link auto-revoked (`CANCELLED`) |
| `FINAL` invoice | `BLOCKED` `COMPLETION_NOT_ACCEPTED` (retained-obligation invoices use `CANCELLATION_CHARGE` / `RETAINED_OBLIGATION`) |
| `CANCELLATION_CHARGE` 3,000 | approved, consumed atomically; **500 stays retained** (not auto-released) |
| Invoice 800 | `BLOCKED` `EXCEEDS_RETAINED_OBLIGATION` |
| Obligation exception with a stale amount 250 | 409 `OBLIGATION_EXCEPTION_AMOUNT_CHANGED` (server shortfall 300) |
| Obligation exception 300 | 201 (`financials.approve` + `work_orders.issue`; M2 over-budget gate) |
| Invoice 800 | approved |
| Closeout | without confirmations 422 → with confirmations 201; **WO stays `CANCELLED`** |
| Nothing-retained variant | `BLOCKED` `CANCELLED_WITHOUT_RETAINED_OBLIGATION`; the exception path reopens the commitment (`REOPENED`) |

Released amounts can never be consumed, because outstanding excludes released by construction. In
RESTRICT mode an obligation exception over budget needs an override reason (409
`BUDGET_OVERRIDE_REASON_REQUIRED`), which the UI reveals on that code. Evidence:
`m7-cancelled-retained.test.ts`; a23 (retained 3,500, consumed 3,800 with exception).

---

## 10. Permission matrix

No new capability names; existing capabilities are composed, and no default grants changed.

| Authority | Capability |
|---|---|
| Operational completion (feedback request, progress, evidence, accept, request changes) | `work_orders.manage` |
| Evidence requirement exception | `work_orders.issue` |
| Completion policy | org `OWNER` / `ADMIN` |
| Invoice intake, link, edit, reject, extraction, contractor↔supplier link, invoice-purpose link | `financials.manage` (+ `work_orders.manage` for links) |
| Approve, reverse, basis correction, GST declaration, payments | `financials.approve` |
| Obligation exception | `financials.approve` + `work_orders.issue` |
| Financial closeout | `financials.manage` + `financials.approve` |
| Read invoices, summary, closeout readiness, financial status | `work_orders.view` + `financials.view` |

Asserted in `test/integration/m7-permission-matrix.test.ts` (design §18.2). 404 = other
organisation or invalid token.

| Operation | Owner / Admin | PM | FM | Committee | Lot owner | Resident | Other-scheme PM | Other org |
|---|---|---|---|---|---|---|---|---|
| Completion read | 200 | 200 | 200 | 200 (notes stripped) | 403 | 403 | 403 | 404 |
| Accept / changes / progress / evidence | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 404 |
| Requirement exception | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 404 |
| Submission link (completion) | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 404 |
| Submission link (invoice) | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Invoice list / match / closeout readiness | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 404 |
| Invoice create / link / edit / extraction | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Invoice approve / reverse (incl. generic route) | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Obligation exception | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Financial closeout | 200 | 403 `CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL` | 403 | 403 | 403 | 403 | 403 | 404 |
| Cancellation assessment (tightened) | 200 | 200 | 403 | 403 | **403** (was 200) | 403 | 403 | 404 |
| Invoice document download | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 404 |
| History | 200 | 200 | 200 (no financial entries) | 200 (filtered, descriptions null) | 403 | 403 | 403 | 404 |
| Resident completion feedback (own request) | — | — | — | — | — | 201 | — | 404 |

**Contractor token.** Cross-WO, cross-contractor, cross-org, expired, revoked, closed-WO and
reassigned-contractor access all return 404. An ungranted purpose returns 403
`SUBMISSION_PURPOSE_NOT_GRANTED`, and only after the token is otherwise valid and verified.

**Data isolation.** Operational notes (`cancellationReason`, `acknowledgedMethod`, submission and
review notes, acceptance notes, exception reasons, evidence rejection reasons) are stripped for
callers without `work_orders.manage`. `WORK_ORDER_CANCELLED` descriptions no longer carry
assessment amounts. Residents receive only status, completion date and their own feedback.

**Live checks** ([18-PERM] [18-XPROP]): other org → 404 on WO, invoices, approve, closeout,
attachment, history, GST and extraction; the owner using B's AP route for A's invoice → 404; a PM
assigned to A and D, on B's WO → 403 on WO, invoices, financial status, history, closeout and
budget; an FM on D → 403; PM approve/reverse → 403; lot owner and committee views restricted.

The permission matrix test also found and fixed one real bug: the extraction AI gate ran before
the tenancy check, so another organisation got 503 instead of 404.

---

## 11. API changes

All routes are in OpenAPI (`src/openapi/paths/*`, enforced by the route-coverage test). Money is
returned as 2-dp strings, and errors use `{ error: { code, message, details? } }`.

**New staff routes under `/api/v1/work-orders/:id`:**

| Group | Routes |
|---|---|
| Completion | `GET /completion`; `POST /progress-updates`; `POST /attachments/presign`, `POST /attachments`, `GET /attachments/:attachmentId/download`, `POST /attachments/:attachmentId/reject`; `POST /completion/submissions`, `POST /completion/submissions/:submissionId/request-changes`, `POST /completion/accept`, `POST /completion/requirement-exceptions` |
| Submission links | `POST`/`GET /submission-links`, `POST /submission-links/revoke` |
| Invoices | `GET`/`POST /invoices`, `POST /invoices/link`, `PATCH /invoices/:invoiceId`, `POST /invoices/:invoiceId/unlink`, `/reject`, `GET /invoices/:invoiceId/match`, `POST /invoices/:invoiceId/approve` (`Idempotency-Key`), `POST /invoices/:invoiceId/reverse`, `POST /invoice-submissions/:submissionId/reject` |
| Exceptions / basis | `POST /obligation-exceptions`, `POST /commitment/valuation-basis-correction` |
| Status / closeout / history | `GET /financial-status`, `GET`/`POST /financial-closeout`, `GET /history` |
| Extraction | `POST`/`GET /invoice-documents/:attachmentId/extraction`, `PATCH …/extraction/fields/:fieldId`, `POST …/fields/:fieldId/accept`, `POST /invoices/:invoiceId/apply-extraction` |

**Other new routes:**

| Scope | Routes |
|---|---|
| Public (no auth, uniform 404) | `/api/v1/work-order-submissions/:token`: `GET /`, `POST /request-otp`, `POST /verify-otp`, `GET /details` (`X-Submission-Session`), `POST /attachments/presign`, `POST /attachments`, `POST /progress`, `POST /completion`, `POST /invoices`. Writes need a session + `Idempotency-Key` |
| Property | `GET`/`POST /properties/:pid/financials/gst-registration`; `GET`/`POST …/accounts-payable/contractor-supplier-links`, `POST …/:linkId/end`; `POST …/accounts-payable/invoices/:invoiceId/reverse` |
| Organisation | `GET`/`PUT /completion-policies/organisation`; `GET`/`PUT`/`DELETE /completion-policies/properties/:propertyId` |
| Resident | `POST /maintenance-requests/:id/completion-feedback` |

**Changed contracts:** `PATCH /work-orders/:id/status` refuses `COMPLETED` (409
`COMPLETION_ACCEPTANCE_REQUIRED`); `PATCH /work-orders/:id/cost` is frozen (D4);
`GET …/cancellation-assessment` requires `work_orders.manage` + `financials.view`; the issuance
preview adds `gstRegistrationStatus`, `valuationBasis`, warnings, `commitmentAmount` and the
`GST_BREAKOUT` item; the commercial summary adds ex-GST fields; variation create accepts the GST
breakout; generic AP approve accepts `acknowledgedWarningCodes` + `Idempotency-Key` and delegates
linked invoices, and generic void refuses them; supplier invoice views add `workOrder`,
`gstTreatment`, `recognisedExpenseAmount` and the reversal fields; activity endpoints are
filtered; issuance can return `OVER_BUDGET_COMMITTEE_APPROVAL_STALE`.

**Error codes** are added to `GovernanceErrorCode` in `src/errors/AppError.ts` and documented per
route in OpenAPI. Families: completion (`COMPLETION_*`, `REQUIREMENT_EXCEPTION_NOT_PERMITTED`,
`EVIDENCE_FILE_INVALID`); submission (`SUBMISSION_*`, `IDEMPOTENCY_KEY_REUSED`); invoices
(`DUPLICATE_*`, `INVOICE_*`, `MATCH_WARNINGS_NOT_ACKNOWLEDGED`, `ALLOCATION_MISMATCH`); GST and
basis (`GST_REGISTRATION_*`, `VALUATION_BASIS_*`, `VARIATION_GST_BREAKOUT_REQUIRED`); obligations
and closeout (`OBLIGATION_EXCEPTION_*`, `FINANCIAL_CLOSEOUT_BLOCKED`, `CLOSEOUT_*`); other
(`AUTHORISED_AMOUNT_FROZEN`, `ACTUAL_COST_DERIVED`, `WORK_ORDER_FINANCIALLY_CLOSED`,
`AI_UNAVAILABLE`). Matching finding codes (§5) travel in `details.findings`, not as HTTP codes.

---

## 12. Browser screenshots

Captured during live acceptance on `:5174` with synthetic data
([`m7-screenshots/`](m7-screenshots/)).

| # | Screenshot | Caption |
|---|---|---|
| a01 | [a01](m7-screenshots/a01-s6-issued-variation-authorised-10000-stage-badges.jpg) | §17 step 6: issued WO with the variation authorised, total 10,000; operational and financial stage badges |
| a02 | [a02](m7-screenshots/a02-s6-budget-15000-authorised-expenditure-10000.jpg) | Step 6: budget card available 15,000 against authorised expenditure 10,000 |
| a03 | [a03](m7-screenshots/a03-s7-completion-submitted-evidence-satisfied-exception.jpg) | Step 7: completion submitted; evidence satisfied, certificate via exception |
| a04 | [a04](m7-screenshots/a04-s8-invoice-review-matched-remaining-6000.jpg) | Step 8: 4,000 invoice review MATCHED, remaining 6,000 |
| a05 | [a05](m7-screenshots/a05-s10-13-approved-actual-19000-commitments-16000-available-15000.jpg) | Steps 10–13: approved; actual 19,000, commitments 16,000, available 15,000 |
| a06 | [a06](m7-screenshots/a06-s14-partial-payment-modal-1500-of-4000.jpg) | Step 14: partial payment modal, 1,500 of 4,000 |
| a07 | [a07](m7-screenshots/a07-s14-stage-badges-partially-paid-1500-of-4000.jpg) | Step 14: stage badges show Partially paid |
| a08 | [a08](m7-screenshots/a08-s16-completion-accepted-browser.jpg) | Step 16: completion accepted in the browser |
| a09 | [a09](m7-screenshots/a09-ai-off-manual-invoice-entry-no-extract-button.jpg) | AI off: manual invoice entry, no extract button |
| a10 | [a10](m7-screenshots/a10-ai-on-extraction-review-needs-review-redaction-placeholder.jpg) | AI on: extraction review needing review; redaction placeholder visible (R-03) |
| a11 | [a11](m7-screenshots/a11-s20-closeout-panel-before-release-1000.jpg) | Step 20: closeout panel before releasing 1,000 |
| a12 | [a12](m7-screenshots/a12-s20-closeout-recorded-released-1000-partially-paid.jpg) | Step 20: closeout recorded, 1,000 released, still partially paid |
| a13 | [a13](m7-screenshots/a13-s24-completed-financially-closed-fully-paid-9000.jpg) | Step 24: Completed / Financially closed / Fully paid 9,000 |
| a14 | [a14](m7-screenshots/a14-s22-final-budget-actual-24000-commitments-10000-available-16000.jpg) | Step 22: final budget, actual 24,000, commitments 10,000, available 16,000 |
| a15 | [a15](m7-screenshots/a15-s25-full-history-tab-start.jpg) | Step 25: Full history tab (start) |
| a16 | [a16](m7-screenshots/a16-s25-full-history-ledger-commitment-payment-closeout.jpg) | Step 25: history with ledger, commitment, payment and closeout entries |
| a17 | [a17](m7-screenshots/a17-g3-gst-registration-card-registered-from-21-dec.jpg) | G3: GST registration card, registered from 21 Dec |
| a18 | [a18](m7-screenshots/a18-g3-after-correction-gross-11000-basis-10000-gst-recoverable.jpg) | G3: after basis correction, gross 11,000 / basis 10,000, GST recoverable |
| a19 | [a19](m7-screenshots/a19-variation-gst-breakout-required-registered-scheme-not-submitted.jpg) | G1: variation refused without a GST breakout on a registered scheme |
| a20 | [a20](m7-screenshots/a20-s18-match-review-blocked-exceeds-remaining-authority.jpg) | §18: match review blocked, exceeds remaining authority |
| a21 | [a21](m7-screenshots/a21-s18-match-review-warnings-acknowledgement-required.jpg) | §18: warnings requiring acknowledgement |
| a22 | [a22](m7-screenshots/a22-s18-accept-completion-blocked-missing-mandatory-evidence.jpg) | §18: accept completion blocked, missing mandatory evidence |
| a23 | [a23](m7-screenshots/a23-s18-cancelled-wo-retained-3500-consumed-3800-with-exception.jpg) | §18: cancelled WO, retained 3,500, consumed 3,800 with an obligation exception |
| a24 | [a24](m7-screenshots/a24-ext-contractor-link-otp-email-disabled-notice.jpg) | Contractor link: OTP step with email-disabled notice |
| a25 | [a25](m7-screenshots/a25-ext-contractor-progress-submitted-browser.jpg) | Contractor link: progress submitted |
| a26 | [a26](m7-screenshots/a26-ext-contractor-my-submissions-received.jpg) | Contractor link: My submissions shows Received |
| a27 | [a27](m7-screenshots/a27-ext-contractor-link-revoked-cannot-open.jpg) | Contractor link revoked: cannot be opened |
| a28 | [a28](m7-screenshots/a28-regression-nonfinancial-wo-completed-financial-not-applicable.jpg) | Regression: non-financial WO completed, Financial "Not applicable" |
| a29 | [a29](m7-screenshots/a29-s19-issuance-refused-committee-approval-stale-over-budget.jpg) | §19: issuance refused, committee approval stale for the current over-budget position |

---

## 13. Financial acceptance balances

### 13.1 Set-up

Synthetic organisation "M7 Acceptance Org" plus a cross-organisation probe organisation. All
personas and contractors use `@example.com` addresses.

| Scheme | Purpose | GST | Budget line |
|---|---|---|---|
| A Harbour View Strata | §17 main scenario | `NOT_REGISTERED` | 50,000; baseline actual 15,000 (manual journal) + unrelated 10,000 commitment |
| B Bondi Terraces | G1 | `REGISTERED` | 50,000, same baseline |
| C Coogee Court | G3 / G4 | `NOT_DECLARED` (→ `REGISTERED` from 2026-12-21 in G3) | 50,000 |
| D Darling Point | §18 lab | `NOT_REGISTERED` | 50,000 |
| E Elizabeth Bay | §19 committee relevance | `NOT_REGISTERED` | 10,000; committee always + `overBudgetRequiresCommittee` |
| F Freshwater Cottage | non-financial regression | — | — |

**Harness substitutions** (not product behaviour): committee OTPs are not dev-captured (R-10), so
the token and OTP hashes were set on the synthetic token row before driving the real public API
(the M5/M6 precedent); the direct-work quote's GST breakout (7,272.73 + 727.27) was set on the row
(no API field on `PATCH /cost`); the expiry demo moved `expiresAt` one minute into the past; two
non-maintenance work orders were seeded to carry the unrelated manual commitments.

### 13.2 §17 mandatory scenario: all 25 steps PASS (scheme A, committee path)

| Step | Expected | Actual |
|---|---|---|
| 1 | 8,000 quote, mandatory committee | Direct approve 409 "requires committee approval"; committee via external token + OTP (email `SUPPRESSED`) → `QUOTE_APPROVED` |
| 2 | No commitment on approval | WO `READY`, 0 commitments, available 25,000 |
| 3 | Issue | Preview `NOT_REGISTERED` / `GST_INCLUSIVE` / 8,000; commitment 8,000 `GST_INCLUSIVE` |
| 4 | Available 17,000 | 17,000 (commitments 18,000) |
| 5 | 2,000 variation via committee | Single actor 409, then `VARIATION_APPROVED`; pending shown separately |
| 6 | Authorised 10,000, available 15,000 | Events `CREATED` 8,000 + `ADJUSTED` 2,000; v1 + v2 documents generated (a01, a02) |
| 7 | Progress, completion, evidence | Staff progress; link `ACTIVE`/`SUPPRESSED`; photo uploaded; certificate exception 201; photo exception 409; stage `COMPLETION_SUBMITTED` (a03) |
| 8 | 4,000 invoice matched | HLS-1001 `DRAFT` 4,000 (GST 363.64), `MATCHED`, basis 4,000, `NOT_RECOVERABLE`, remainingAfter 6,000 (a04) |
| 9 | Receive/match change nothing | 0 journals, 0 `CONSUMED`; 15,000 / 20,000 / 15,000; `INVOICE_REVIEW` |
| 10 | Approve (browser) | Journal Dr 500000 4,000 / Cr 200000 4,000; `CONSUMED` −4,000 sourced to the invoice (a05) |
| 11–13 | 19,000 / 16,000 / 15,000 | 19,000 / 16,000 / 15,000 |
| 14 | Partial payments | 1,500 (browser) + 2,500: `PARTIALLY_PAID` → `FULLY_PAID`; +10 over-payment → 409 (a06, a07) |
| 15 | Payment changes no budget figure | 19,000 / 15,000 unchanged |
| 16 | Final 5,000, approved once | Completion accepted (browser, a08); HLS-1002 4,545.45 + 454.55 approved; same-key replay 200 replayed; 1 journal |
| 17–19 | 24,000 / 11,000 / 15,000 | 24,000 / 11,000 / 15,000 |
| 20 | Release 1,000 (browser) | Released 1,000; commitment `CLOSED`; second closeout 409; new invoice 409; link auto-revoked (a11, a12) |
| 21–22 | 10,000 / 16,000 | 10,000 / 16,000 (a14) |
| 23 | Pay final | 5,000 paid; 24,000 / 10,000 / 16,000 |
| 24 | Complete, fully paid, closed | `COMPLETED` / `FULLY_PAID` / `FINANCIALLY_CLOSED`; commitment 10,000 / 9,000 / 1,000 / 0 (a13) |
| 25 | Full history | 64 entries (ACTIVITY 49, DOCUMENT 5, COMMITMENT_EVENT 5, LEDGER 2, PAYMENT 3), none missing, ascending (a15, a16) |

**Balance trail (scheme A):**

| Point | Planned | Actual | Commitments | Available |
|---|---|---|---|---|
| Initial | 50,000 | 15,000 | 10,000 | 25,000 |
| Step 2 (committee approved) | 50,000 | 15,000 | 10,000 | 25,000 |
| Step 4 (issued 8,000) | 50,000 | 15,000 | 18,000 | 17,000 |
| Step 6 (variation 2,000) | 50,000 | 15,000 | 20,000 | 15,000 |
| Steps 7–9 | 50,000 | 15,000 | 20,000 | 15,000 |
| Steps 10–13 | 50,000 | 19,000 | 16,000 | 15,000 |
| Steps 14–15 | 50,000 | 19,000 | 16,000 | 15,000 |
| Steps 16–19 | 50,000 | 24,000 | 11,000 | 15,000 |
| Steps 20–22 | 50,000 | 24,000 | 10,000 | 16,000 |
| Steps 23–24 | 50,000 | 24,000 | 10,000 | 16,000 |

Ledger on A after the run: 110000 −24,000; 200000 0; 500000 24,000.

The GST variants are in §6, and the same figures hold on the ex-GST basis in G1.

### 13.3 Additional §18 scenarios (live)

| Bullet | Result |
|---|---|
| Cancelled WO with retained obligations | §9 table (a23) |
| Partial invoice payments | 1,500 + 2,500; over-payment 409 |
| Duplicate approval retry | New key → 409 `INVOICE_ALREADY_APPROVED` (WO and generic AP routes); same key → 200 replayed; 1 journal, 1 `CONSUMED` |
| Concurrent approvals over authority | 2 × 3,000 vs 5,000 → one 201, one 409 `EXCEEDS_REMAINING_AUTHORITY`; consumed 3,000 |
| Approval racing cancellation | Approve 201, cancel 409 (stale release amount) |
| Approval racing variation | Approve 409 `DEPENDS_ON_PENDING_VARIATION`; after the variation, 201 on the fresh total |
| Ledger failure rolls back consumption | Fault → 500; invoice `DRAFT`, 0 journals, 0 `CONSUMED` |
| Consumption failure rolls back ledger | Fault → 500; 0 journals, 0 `CONSUMED`; recovery 201; `.dev-faults/` empty at the end |
| Missing mandatory evidence | 422 `COMPLETION_REQUIREMENTS_UNSATISFIED` with missing list; UI blocks Accept (a22) |
| Incorrect supplier or currency | `SUPPLIER_CONTRACTOR_MISMATCH`; `CURRENCY_MISMATCH` (both BLOCKING) |
| Exceeding authority | 4,500 vs 4,000 → `EXCEEDS_REMAINING_AUTHORITY`, approve 409; duplicate number 409 (a20, a21) |
| Pending variation | `DEPENDS_ON_PENDING_VARIATION` |
| Closed accounting period | `ACCOUNTING_PERIOD_CLOSED`, approve 409, 0 journals; period reopened afterwards |
| Credit and reversal | Reverse unpaid → 200, consumption restored, reversal journal; second reverse 409 `INVOICE_NOT_REVERSIBLE`; partially paid → 409 `INVOICE_HAS_PAYMENTS`; generic void 409; paying a reversed invoice 409. After-closeout reversal cited from `m7-credits-reversals` |
| Unauthorised closeout | PM → 403 `CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL`; FM → 403 |
| Cross-org / cross-property | §10 live checks |
| Non-financial maintenance | F: MR → WO → contractor → issue → progress → accepted → `COMPLETED`; `applicable=false`; 0 commitments (a28) |
| AI disabled + manual | AI off: `aiAvailable=false`, POST 503 `AI_UNAVAILABLE`, manual entry and match work. One AI-on extraction: `REQUIRES_REVIEW`, 8 corrected / 3 accepted, applied, `MATCHED`; no invoice or consumption created by AI; org AI back off (a09, a10) |
| Contractor token expiry / revocation / replay | API: no session 401; wrong OTP 401; no key 422; same key 200 replayed; same key, different body 409 `IDEMPOTENCY_KEY_REUSED`. Browser: OTP → progress → "Received". Revoke → 404, tampered 404. Expiry → 404, staff state `EXPIRED`. Auto-revocation on cancel and closeout (a24–a27) |
| CORS (external page) | Preflight from `:5174` → 204 with the custom headers allowed; a disallowed origin gets no ACAO header |

### 13.4 §19 (live)

- **Fail-closed dev switches** (boot check; no server started): production + flags → exit 1;
  development + `DEPLOYMENT_HOSTED`, `COOKIE_SECURE` or an https `FRONTEND_URL` → exit 1;
  loopback development → boots.
- **Committee relevance** (scheme E). The committee approved the 6,000 quote while 10,000 was
  available. An unrelated 6,000 commitment then landed. Issuance → 409
  `OVER_BUDGET_COMMITTEE_APPROVAL_STALE` (packShortfall 0.00, currentShortfall 2000.00), with 0
  commitments and 0 documents. The browser shows the committee-specific message (a29). The
  positive and other-terms cases are cited from `m7-over-budget-committee-relevance` (4 cases).

### 13.5 Acceptance hygiene

- **Email.** `EMAIL_SEND_DISABLED=true` throughout. 14 issuance delivery attempts and 4
  submission links, all `SUPPRESSED` to `example.*`; submission OTP responses
  `{sent:false, emailStatus:SUPPRESSED}`; 6 "Outbound email suppressed" log lines, 0 sent.
- **S3.** 17 objects created (14 issuance PDFs, 3 WO attachments), all 17 deleted by exact key and
  verified through the app's own download (200 before, 403 after; no `ListBucket`). The two
  refused §19 issuances deleted their transient PDFs themselves.
- **Data.** Synthetic orgs left in place; protected M5/M6 orgs untouched; org AI switched back
  off. No application code changed during acceptance.

---

## 14. Regression results

### 14.1 Final full suites

Run 2 was on 2026-12-29, after live acceptance. No application code changed between the acceptance run and these suites.

| Check | Result |
|---|---|
| Backend `npx tsc --noEmit` | clean |
| Backend `eslint . --quiet` | clean |
| Backend full suite (run 2) | 122 files, 1,549 tests: **1,540 passed, 8 failed (5 files), 1 skipped** |
| Frontend `tsc -b` | clean |
| Frontend `eslint . --quiet` | clean |
| Frontend full suite | **77 files, 528 tests: all passed** |
| Frontend `pnpm build` | succeeded (only the existing chunk-size warning) |

Backend run 2 did **not** pass as a whole. The 8 failures were all infrastructure errors: `ECONNRESET`, a 5 s test timeout, a Prisma request error, and 404s or `undefined` records caused by cross-file test-DB contention. None of them was an assertion about M7 behaviour.

The failing set was entirely different from run 1's: run 1 failed on 7 files, run 2 on 5, and no file failed in both runs.

Isolated reruns:

| File (run 2 failures) | Isolated rerun |
|---|---|
| `committee-external-access.test.ts` (1) | 17/17 |
| `financial-accounts.test.ts` (2) | 24/24 |
| `financial-levies.test.ts` (2) | 32/32 |
| `work-order-permission-matrix.test.ts` (1) | 9/9 |
| `financial-banking.test.ts` (2) | 5-file group rerun: 28/29, with 1 `ECONNRESET` on a *different* banking test (CSV date parsing). Then 2 solo runs: 29/29 and 29/29 |

**Conclusion.** Every backend test passes when its file runs alone. A whole-suite run has not been green in either run, because of the cross-file Postgres pool contention flake. That flake is carried forward from M6 (register R-33) and is an M8 priority: no milestone can show a single clean full-suite run until it is fixed.

The frontend run also prints about 960 lines of jsdom network stack traces. These come from tests that make real HTTP requests to the dev backend URL. The tests still pass. This is register R-35.

### 14.2 History: backend full run 1 (after B3b; not the final result)

| Metric | Value |
|---|---|
| Files | 122 (7 failed, 114 passed, 1 skipped) |
| Tests | 1,549: 1,537 passed, **11 failed**, 1 skipped |

The full suite did **not** pass in run 1. Isolated reruns of every failing file passed:

| File | Isolated rerun |
|---|---|
| `communications.test.ts` | 21/21 |
| `financial-receipts.test.ts` | 29/29 |
| `m7-commitment-locking.test.ts` | 6/6 |
| `m7-external-submissions.test.ts` | 8/8 |
| `openapi-contract.test.ts` | 8/8 |
| `quote-approval-policy-revision.test.ts` | 11/11 |
| `financial-budgets.test.ts` | intermittent, pre-existing flake: 1 solo failure on a different test ("rejects assigning an inactive account"); then 3 full solo runs 43/43 and 4 targeted runs passed. M7 made no change to budget code or tests |

This matches the known cross-file Postgres pool-contention flake: files that fail in a group pass
alone.

### 14.3 Phase-level validation (history)

| Phase | Result |
|---|---|
| B1 | tsc + eslint clean. New M7 tests 63/63 (one grouped run had 2 intermittent failures; both files pass alone). Targeted group 531: 527 pass, 4 pool flakes pass alone |
| B2 | 5 new files / 28 tests. Targeted group 259: 256 pass, 3 pool flakes pass alone. `test/unit` 204/204 |
| B3a | 6 new files / 31 tests. Targeted 32 files / 282: 279 pass, 3 pool flakes pass alone. No migration; no existing test changed |
| B3b | 5 new files (closeout 6, extraction 4, AI guarantees 5, acceptance scenario 4, permission matrix 6). Grouped 42 files / 387: 383 pass, 4 flakes pass alone. Gaps follow-up: OpenAPI typing only, 4 files / 19 pass |
| F1 | `tsc -b` + eslint clean; vitest 70 files / 467 (baseline 67 / 428); build OK |
| F2a | 74 files / 495: 494 pass. The 1 failure (`product-overview`) came from another session's concurrent marketing edits; an isolated copy at HEAD passed 74 / 495 |
| F2b | `tsc -b` + eslint clean; vitest 77 files / 528 all pass; build OK |

Frontend: 10 new test files and 100 new tests over the baseline (67 / 428 → 77 / 528).

### 14.4 Tests intentionally changed

- **Backend `work-order-permission-matrix.test.ts`:** lot owner cancellation-assessment 200 → 403
  (design §18.3).
- **Backend `work-orders.test.ts`, `dashboard.test.ts`:** `PATCH status COMPLETED` → `POST
  /completion/accept`; the activity list ends with `WORK_ORDER_COMPLETION_ACCEPTED`.
- **Backend `env-validation.test.ts`:** extended with the M7 development-switch block. `.env.test`
  pins the dev flags to `false`.
- **Frontend `work-order-detail.test.tsx`:** "only offers legal next statuses" now uses
  `SCHEDULED`, because Completed is no longer a generic option; additive never-resolving mocks for
  the new APIs; 3 tests appended.
- **Frontend `approval-policy-settings.test.tsx`, `resident-request-detail.test.tsx`:** additive
  mocks only.

---

## 15. Remaining limitations

- **Stitch.** Stitch MCP was unavailable throughout M7. The UI is functional and built on the
  established design system, but **no Stitch design pass exists for any M7 screen** (§17.E).
- **Credit notes.** Credits are handled only as a full reversal plus a replacement invoice.
  Partial credit notes, as their own document type, are deferred.
- **Reversal after closeout** adjusts the GL but never restores the commitment. Any replacement
  cost is new expenditure.
- **GST scope.** No partial input-tax-credit apportionment and no BAS; no automatic conversion of
  a `GST_EXCLUSIVE` commitment after deregistration; legacy and `NOT_DECLARED` commitments are
  corrected one at a time.
- **No FX** (non-AUD invoices are blocked) and **no invoice tolerance** (by design, pending client
  confirmation). **Deposits** are off by default and, when permitted, expensed at approval.
- **No generic AP invoice screen** in the frontend. Acknowledgement, reverse and void messaging for
  unlinked invoices exists at the API and hook level only (F2a gap 7).
- **Contractor invoice submissions** carry no declared supplier or ABN. Conversion defaults to the
  contractor's linked supplier and otherwise returns 422.
- **AI extraction quality** on single-line PDFs is limited by the M5 redaction trade-off (R-03).
  Review status does not advance after full review (R-04).
- **Presigned uploads never registered** leave inert orphan objects. The IAM role cannot list
  keys, the same residual as M6.
- **Not live-verifiable:** natural 24-hour link expiry; hosted behaviour beyond boot validation;
  after-closeout reversal and the positive committee-relevance cases (cited from tests).
- **Public website.** The marketing site (`feature/website-expansion`) keeps M7 content gated
  until M7 is approved. Its Help Centre text must then be aligned with the M7 UI labels as
  rendered (closeout panel, History tab, stage labels, "Extract with AI", supplier link card,
  payment reversal).

---

## 16. Client decisions requiring confirmation

Each is a documented working default (ADR-035, ADR-036, design §26). None blocked the build.
"V*n*" means item *n* of that ADR's "Needs accountant / client validation" list; "§26.*n*" means
item *n* of design §26.

| # | Decision (current default) | Confirm with | Source |
|---|---|---|---|
| C-01 | **Valuation basis** = amount recognised in the expense account. Budgets prepared ex-GST for registered schemes and GST-inclusive for unregistered ones (UI copy only, not enforced) | Accountant | ADR-035 V1; §26.1 |
| C-02 | **Non-recoverable GST is expensed** on a `NOT_REGISTERED` scheme. This changes generic AP posting only where a scheme declares `NOT_REGISTERED` | Accountant | ADR-035 §3 |
| C-03 | **`NOT_DECLARED` default:** legacy posting for unlinked invoices; WO-linked invoices with GST blocked until declared | Accountant + client | ADR-035 V2; §26.2 |
| C-04 | **GstRegistrationPeriod backdating rule:** a period may not start on or before the latest approved invoice date on the property. Mid-year changes are recorded, but there is no BAS cycle handling | Accountant | ADR-035 §2, V4 |
| C-05 | **Partial input-tax-credit apportionment** unsupported; a scheme is fully recoverable or not, by date | Accountant | ADR-035 V3 |
| C-06 | **Tax-invoice warning threshold** AUD 82.50 incl. GST (warning only); GST-rate warning at ±0.01 | Accountant | ADR-035 §6, V5 |
| C-07 | **Legacy commitment correction:** one at a time, only while unconsumed, within `[gross/1.1, gross]`, versus an accountant-run bulk script | Accountant | ADR-035 §5, V6; §26.3 |
| C-08 | **Zero invoice tolerance;** none configurable in M7 | Client | ADR-036 V3; §26.4 |
| C-09 | **Credit notes** = full reversal + replacement; partial credit notes deferred | Accountant | ADR-036 V1; §26.5 |
| C-10 | **Deposits** blocked by default; when permitted, expensed at approval rather than recorded as a prepayment | Accountant + client | ADR-036 V2; §26.6 |
| C-11 | **Closeout rules:** closeout is allowed while approved invoices are unpaid; "Financially closed" is shown only once they are paid; both confirmations are required | Client + accountant | ADR-036 §6, V4; §26.7 |
| C-12 | **After-closeout reversal does not restore the commitment;** replacement cost is new expenditure | Accountant | ADR-036 §5, V5; §26.8 |
| C-13 | **Retained-obligation handling:** a residual retained amount is never auto-released; `FINAL` invoices are refused on cancelled WOs; excess needs an obligation exception (`financials.approve` + `work_orders.issue`) that may reopen a closed commitment | Client + accountant | ADR-036 §2, V6; §26.9 |
| C-14 | **Invoice entry by PMs:** not by default (`financials.manage` is org-level); grant by override | Client | §26.10 |
| C-15 | **No maker-checker** between invoice entry and approval (ADR-031 model kept) | Client + accountant | ADR-036 V7; §26.11 |
| C-16 | **Already-approved invoices cannot be linked** to a WO; the remedy is reverse and re-enter | Client | §26.12 |
| C-17 | **Completion acceptance authority** `work_orders.manage` (includes facility managers); evidence exceptions need `work_orders.issue`; expired contractor credentials at acceptance warn, not block | Client | §26.13, §26.19 |
| C-18 | **Contractor link policy:** OTP to `Contractor.email`; link lifetime 14 days (max 30); 20 submissions and 50 uploads per link | Client | §26.14 |
| C-19 | **Cross-financial-year invoices:** warning only; carry-forward policy | Accountant | §26.15 |
| C-20 | **Committee relevance rule:** the approval counts only if the committee saw a shortfall at least as large as the current one, on the same quote terms and budget line | Client | §26.16; design §23.2 |
| C-21 | **Visibility tiers:** facility managers no longer see `WORK_ORDER_CANCELLED`; lot owners lose the cancellation-assessment detail (owner financial reporting unchanged) | Client | §26.17; §18.3 |
| C-22 | **Reporter notification** on acceptance on by default; feedback request off by default | Client | §26.18 |
| C-23 | **Hosted-environment signal:** `DEPLOYMENT_HOSTED`, `COOKIE_SECURE` or any non-loopback `FRONTEND_URL` / `BACKEND_PUBLIC_URL` | Client (ops) | §26.20 |
| C-24 | **Approval-policy thresholds** keep evaluating the gross amount while budgets use the basis amount | Client | ADR-035 §4 |

---

## 17. Consolidated M8 readiness register

Owners: **client**, **accountant**, **dev**. Severity: **High** = resolve before production use;
**Medium** = resolve in M8; **Low** = polish or hygiene. Client and accountant confirmations are in
§16 and are not repeated here.

### 17.A Live acceptance observations

| ID | Item | Owner | Severity |
|---|---|---|---|
| R-01 | A disallowed CORS origin gets HTTP 500 (the `app.ts` cors callback throws) instead of 403. The browser still blocks it. Pre-existing | dev | Low |
| R-02 | Issuance with the storage fault armed returns a generic 500 `INTERNAL_ERROR`, not a coded error (M6 behaviour). It is atomic | dev | Low |
| R-03 | The redaction placeholder leaked into the extracted `invoiceNumber` ("HLS-[REDACTED-NUMBER]", HIGH confidence): an ABN label on the same line redacts numbers and amounts (M5 redaction trade-off) | dev | Medium |
| R-04 | Null AI fields are labelled "User entered" by the shared provenance component; extraction status stays `REQUIRES_REVIEW` after every field is reviewed | dev | Low |
| R-05 | Activity feed icons show "?" for M7 event types | dev | Low |
| R-06 | Controls stay offered after the backend would refuse them: "+ Record variation" after closeout; "Record quote" / "+ Record variation" on a completed non-financial WO | dev | Medium |
| R-07 | The commercial summary says "Required by organisation policy: Approval only" for a property-policy committee variation | dev | Medium |
| R-08 | Workflow-NONE quotes show a "Submitted" badge on an issued WO | dev | Low |
| R-09 | A financially managed WO before issuance shows "Financial: Not applicable" | dev | Low |
| R-10 | Committee OTPs are not dev-captured (unlike M7 submission OTPs), so external committee acceptance needs hash substitution | dev | Low |
| R-11 | The §19 issuance preview shows only a generic override-reason prompt; the stale committee approval is reported only on Issue (a29). Merges with M6 §19 "committee-specific issuance refusal messaging" (`COMMITTEE_APPROVAL_PENDING`) | dev | Medium |
| R-12 | A refused issuance (stale committee or budget) renders and uploads the PDF before the in-transaction check and then deletes it: one S3 put and delete per refused attempt | dev | Low |
| R-13 | An invoice attempt on a non-financial WO returns a generic 422 `VALIDATION_ERROR` rather than a coded M7 error | dev | Low |

### 17.B Frontend and contract gaps (F1, F2a, F2b)

F2b closed F2a gaps 1 (financial status), 2 (rejection reason from history), 3 (override reason on
`BUDGET_OVERRIDE_REASON_REQUIRED`), 5 (match read only for drafts) and 9 (supplier link card).
B3b closed gap 4 (OpenAPI typing). Acceptance verified F1 gap 6 (CORS) live. Remaining:

| ID | Item | Owner | Severity |
|---|---|---|---|
| R-14 | No generic AP invoice screen; acknowledgement, reverse and void messaging for unlinked invoices is API/hook-level only (F2a 7) | dev | Medium |
| R-15 | Whether a variation GST breakout is required is known only to `financials.view` holders; others see the 422 (F2a 6) | dev | Low |
| R-16 | Contractor invoice submissions carry no declared supplier/ABN; conversion falls back to the linked supplier or a picker (F2a 8) | client + dev | Low |
| R-17 | No "resend email" for a submission link; staff revoke and create a new link (F1 1) | dev | Low |
| R-18 | Staff cannot remove their own unclaimed upload; it counts as evidence until rejected (F1 2) | dev | Low |
| R-19 | `requirement.exception` carries only `grantedByUserId`; the name comes from `exceptions[]` (F1 3) | dev | Low |
| R-20 | A public-page 401 goes through the apiClient interceptor and triggers an extra `/auth/refresh` call (F1 4; same as the committee page) | dev | Low |
| R-21 | `pendingAttachments` lacks a purpose; the UI splits by kind (F1 5) | dev | Low |
| R-22 | The "Reverse / credit in full" label in design §14 is rendered as "Reverse"; align copy and Help Centre | dev | Low |

### 17.C M6 §19 carry-forward and deferred backend items

| ID | Item | Owner | Severity |
|---|---|---|---|
| R-23 | Fail-closed dev switches: **done in M7**; verify the `DEPLOYMENT_HOSTED`/`COOKIE_SECURE` settings in each hosted environment before release | dev (ops) | High |
| R-24 | Automatic document delivery crash window (M6 §20.4 residual) | dev | Medium |
| R-25 | Clearer variation budget wording | dev | Low |
| R-26 | Cancellation modal UX (hint, "retain all") | dev | Low |
| R-27 | Historical document integrity (pre-remediation null hashes) | dev | Low |
| R-28 | Unregistered presigned-upload orphan sweep (IAM cannot list keys) | dev | Low |
| R-29 | Partial credit notes as their own document type | accountant + dev | Medium |
| R-30 | Invoice bank-detail change detection | dev | Medium |
| R-31 | `JournalLineInput` number typing (2-dp Decimals converted at the boundary; not a defect today) | dev | Low |
| R-32 | Design doc lacks "Adjusted (F1/F2)" notes for the frontend deviations listed in §3.4 | dev | Low |

### 17.D Test infrastructure

| ID | Item | Owner | Severity |
|---|---|---|---|
| R-33 | Backend cross-file Postgres pool-contention flake: files fail in a full run and pass alone (run 1: 6 files) (`test-infrastructure-connection-pool-debt.md`) | dev | Medium |
| R-34 | `financial-budgets.test.ts` intermittent failure, pre-existing (3 solo full runs 43/43); no M7 change to budget code | dev | Low |
| R-35 | Frontend jsdom tests make real XHRs to `localhost:4100`: notifications, people/me, comparison-summary. Pre-existing; they should be mocked | dev | Low |

### 17.E Stitch register: screens needing a Stitch design pass

No Stitch design exists for any of these; each was built functionally with `src/components/ui/*`,
purple `#662A6F`, Inter and the 5-bucket badges. Owner: dev (with client design review).
Severity: Medium, because CLAUDE.md requires a Stitch pass before the UI is considered final.

| ID | Screen / panel | Kind |
|---|---|---|
| S-01 | Work progress & completion section (stage badge, submissions timeline) | new |
| S-02 | Completion evidence checklist (2-column requirement rows, not a table) | new |
| S-03 | Accept completion modal (missing-requirements list) | new |
| S-04 | Request feedback / submission link modal | new |
| S-05 | Submission links card | new |
| S-06 | Reason and record modals (request changes, record progress, record completion, exception) | new |
| S-07 | External contractor submission page (`/external/work-order-submissions/:token`): OTP, tabs, My submissions | new page |
| S-08 | Completion policy editor (organisation and property policy pages) | new section |
| S-09 | Resident "Work completed" card and star-rating feedback (custom radio group) | new |
| S-10 | Invoices & matching section and invoice table | new |
| S-11 | Authorised expenditure summary (gross vs basis columns) | new |
| S-12 | Invoice form modal (supplier selection, convert from submission) | new |
| S-13 | Invoice match review (findings, acknowledgements, approve) | new |
| S-14 | AI invoice extraction review panel | new |
| S-15 | Invoice payments modal + record supplier payment modal + payment reversal | new |
| S-16 | Reverse invoice modal | new |
| S-17 | Obligation exception modal (override-reason reveal) | new |
| S-18 | Valuation basis correction modal | new |
| S-19 | Financial closeout panel and closed banner | new |
| S-20 | Full history tab with filters | new |
| S-21 | Operational / financial / payment stage badges in the WO header | new |
| S-22 | GST registration card (General Ledger settings) | new |
| S-23 | Contractor "Supplier for payments" link card | new |
| S-24 | Purchase commitment panel (valuation basis, new event types) | changed |
| S-25 | Cancellation assessment card (retained obligations) | changed |
| S-26 | Issue work order modal (GST status, basis, `GST_BREAKOUT`, committee-stale message) | changed |
| S-27 | Record variation panel (GST breakout inputs) | changed |
| S-28 | Commercial summary section (ex-GST figures) | changed |
| S-29 | M6 pages carried forward from the M6 Stitch refinement item | carried |

Design-system note for the Stitch pass: there is no "info" badge tone, so design §24's Info
bucket renders as `primary`.
