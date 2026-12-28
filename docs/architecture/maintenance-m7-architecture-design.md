# WaslProp Maintenance Workflow M7 — Completion, Invoice Matching and Financial Closeout: Architecture Design

Status: **DESIGN, written before implementation (phase D).** No application code, Prisma
migration, or schema change was applied with this document. The approved baselines are backend
`c2b95ef` and frontend `afbe978`. Per client M7 §1, implementation proceeds without an intermediate
approval gate; nothing in this document needed one (§26).

Accounting-rule decisions are recorded in
[ADR-035](adr/ADR-035-maintenance-budget-valuation-basis-and-gst-registration.md) (valuation
basis and GST registration) and
[ADR-036](adr/ADR-036-work-order-invoice-consumption-reversal-and-closeout.md) (consumption,
reversal, exceptions and closeout). The implementation contract for the build agents is kept
alongside the M7 working notes. This document is the source of truth wherever the two differ.

Stitch MCP is unavailable in this session (it was checked at the start of M7). Per `CLAUDE.md` and
client §16, the UI requirements are documented here (§24) and built as additions to existing
pages using the established design system. Every refinement is recorded for M8.

---

## 1. Executive summary — key decisions

1. **Lifecycle.** `WorkOrderStatus` is reused unchanged: no new enum values.
   - Manager **completion acceptance** becomes the *only* way to reach `COMPLETED`. The generic
     `PATCH /status` refuses `COMPLETED`, as M6 already does for `ISSUED` and `CANCELLED`.
   - Contractor progress and completion reports are stored as **submissions**, never as a status.
   - Every financial stage ("awaiting invoices", "partially paid", "financially closed" and so
     on) is **derived** from invoice, allocation, commitment and closeout rows. No editable flag
     exists (§3).
2. **Budget valuation basis.** M6 commits the **GST-inclusive** quote total, but budget actual is
   **net of GST**. These are inconsistent for a GST-recovering scheme.
   - M7 introduces dated scheme GST registration (`GstRegistrationPeriod`) and a per-commitment
     `valuationBasis`.
   - Approval posts according to the registration status on the invoice date.
   - Consumption equals the amount debited to the expense account.
   - Existing commitments keep their basis (`GST_INCLUSIVE`). A mismatch blocks approval until an
     explicit, audited correction is made (ADR-035).
3. **Atomic approval.** One transaction revalidates matching, the period and the allocation;
   posts the existing `SUPPLIER_INVOICE` journal; consumes the commitment (keyed by invoice id);
   writes the match approval snapshot and audit; and updates derived state.
   - The generic accounts payable approve endpoint delegates work-order-linked invoices to the
     same path, so it cannot bypass matching.
   - A single **lock order** is used on every path: `work_orders` → `work_order_submission_tokens`
     → `supplier_invoices` (by id) → `supplier_payments` → `purchase_commitments` →
     `financial_configurations` (§7).
4. **Over-authority** is always blocked, with no tolerance. The remedy is a variation, or for a
   cancelled work order an explicit **obligation exception** (`financials.approve` +
   `work_orders.issue`).
5. **Credits and reversals.** M7 adds the minimum reusable accounts payable reversal (`REVERSED`
   status, reversal journal through the ledger service, subledger guard). Before closeout, the
   consumption is reversed in the same transaction. After closeout it is never restored. A credit
   note is handled as reversal plus a replacement invoice (ADR-036).
6. **Financial closeout** is an explicit, insert-only event. It confirms that no further
   obligations exist, releases the unused commitment through the existing commitment service,
   closes the commitment and freezes the work order. "Financially closed" is shown only once
   every approved invoice is also fully paid.
7. **External submissions** use a new purpose-scoped `WorkOrderSubmissionToken`, separate from the
   M6 read-only document token.
   - Its purposes are `COMPLETION_FEEDBACK` and `INVOICE`, each granted separately.
   - The token is expiring and revocable.
   - Every write is behind an OTP sent to the contractor's email plus a per-browser verification
     session (the committee pattern).
   - Every write needs an `Idempotency-Key`, which gives replay protection.
   - Routes are rate-limited by IP and by token.
   - Submissions never create financial records directly. A staff member converts an invoice
     submission into a `DRAFT` supplier invoice.
8. **Contractor ↔ supplier.** A new explicit `ContractorSupplierLink` connects an
   organisation-scoped contractor to a property-scoped supplier. It is created only by staff
   holding `financials.manage`, and is never inferred from name, email or ABN.
9. **AI.** Invoice extraction reuses the M5 pipeline: OCR provider, interpreter, ABN pre-pass,
   redaction, the ProcessingJob runner, budget limits and the review/correct/accept shape. It
   writes only its own extraction tables. Matching is deterministic and works fully with AI off.
10. **M6 follow-ups.**
    - Dev link and OTP capture and fault injection now require explicit env flags together with
      `NODE_ENV=development`, and boot is refused in a hosted environment.
    - Over-budget committee approval at issuance now counts only if the committee saw a shortfall
      at least as large as the current one, on the same quote revision and budget line.
    - Detailed cancellation assessments and operational notes are restricted to internal staff,
      and the property activity feed is filtered by capability (§18).
11. **Baseline defects fixed as part of M7** (all are on M7's critical path; §2.3):
    - commitment `*WithinTransaction` methods that read before locking;
    - the supplier-payment over-payment race;
    - supplier-invoice journals reversible through the generic journal reversal;
    - `estimatedCost` (the authorised original amount) being editable after issuance;
    - the unfiltered activity feed.

---

## 2. Baseline audit (against client §1)

### 2.1 What exists and is reused

| Area | File:line | State |
|---|---|---|
| Work order lifecycle | `work-orders.service.ts:96-104` (`VALID_TRANSITIONS`), `:689-789` (`updateStatus`) | `IN_PROGRESS → COMPLETED` is reachable through the generic `PATCH /:id/status` (`work_orders.manage`) with **no row lock**, no evidence and no acceptance concept. It sets `completedAt` and notifies the reporter. |
| Cancellation | `work-orders.service.ts:2088-2200` | Work-order row lock first, then the commitment row lock with a re-read (correct). It writes `WorkOrderCancellationAssessment` (`schema.prisma:6989`) with `retainedForInvoiceMatching`. |
| Commercial summary | `work-order-variations.service.ts:149-190` | `authorisedTotal = estimatedCost + Σ APPROVED amountDelta`. `estimatedCost` = `quote.amount` (gross, `quote-rounds.service.ts:785`). |
| Variation authorisation | `work-order-variations.service.ts:808-889` (`recordAuthorised`) | Updates the variation **before** taking the `work_orders` lock (`:857`), then adjusts the commitment through `applyAuthorisedAdjustmentWithinTransaction`. |
| Commitments | `purchase-commitment.service.ts` | Has tx-composable create, adjust, release and cancel. `consumeCommitment` (`:711-785`) is **public-only** (no `WithinTransaction` sibling) and refuses lifecycle-managed commitments (`:726`, M6 §20.2). It auto-closes at zero outstanding (`:756`). |
| Supplier invoice | `supplier-invoices.service.ts:170-288` | `create` (DRAFT, `financials.manage`) and `approve` (`financials.approve`). `approve` posts Dr expense `amount` [+ Dr GST_RECEIVABLE] / Cr AP `totalAmount` through `postWithinTransaction`, with `sourceType 'SUPPLIER_INVOICE'` and `sourceId = invoice.id`. **No invoice row lock**: status is checked from an unlocked read (`:234-238`). `void` works only on `DRAFT` (`:476-502`). No reversal, no credit note, no work-order reference, no duplicate check, no document. |
| Supplier payment | `supplier-payments.service.ts:179-270` | Explicit allocation, Dr AP / Cr FUND_CASH, status derived to `PART_PAID`/`PAID` (`:163-173`). Allocation reversal exists (`:367-410`). |
| Ledger | `ledger-posting.service.ts:168-334` | Locks `financial_configurations` FOR UPDATE (`:183`). Idempotent on `(propertyId, sourceType, sourceId, version)` (`:186-199`). Closed-period refusal (`:262-266`). Reversal is guarded for levy and receipt sources (`:439-454`). |
| Budget availability | `budget-availability.service.ts:57-112` | `actual` = net debit movement on the budget line's expense account. `outstanding` = Σ OPEN `(committed − consumed − released)`. |
| GST registration | — | **None.** `GST_RECEIVABLE` is provisioned by default (`default-account-template.ts:53`). |
| Contractor / Supplier | `schema.prisma:4358` (Contractor, org-scoped, `businessNumber`) and `:2267` (Supplier, property-scoped, masked bank details, `@@unique([propertyId, name])`) | No relationship between them. |
| External access | `committee-external-access.service.ts` (OTP + verification session, `:199-250`, `:340-349`), `rfq-public.routes.ts` (public presign and register attachments), `work-order-document-access.service.ts` (M6 read-only token) | Reused as patterns. |
| AI extraction | `quote-extraction.service.ts`, `quote-extraction-worker.ts` (OCR provider, `interpretDocument`, ABN pre-pass on raw text), `quote-extraction.budget.ts` (AiAuditEvent-counted budget), `onboarding-job-scheduler.ts:40` (job registration), frontend `QuoteExtractionReviewPanel.tsx` | Reused (§17). |
| Jobs | `ProcessingJob` (`schema.prisma:6786`), `enqueueJob(tx, …)` (`job-runner.ts:54`) | Reused. |
| Notifications | `notifications.ts:20-66` (`notifyUser`, `notifyUsers`, `notifyOrgStaff`). No dedup table. | Reused. Dedup comes from writing inside the state-changing transaction behind a status guard (§20). |
| Activity | `activity.service.ts:12-67` | **Unfiltered**: any `activity.view` holder (lot owner, committee member, agent) sees every event on the property, including cancellation-assessment amounts in descriptions. |
| Env safety | `env.ts:325-385`; `devFaultInjection.ts:23-28`; M6 dev link capture `work-orders.service.ts:1812` | Gated only on `NODE_ENV === 'development'`. |

### 2.2 Valuation basis finding

M6 is consistent only for a scheme that does not recover GST, and `approve()` cannot even post
that case. See ADR-035 for the analysis and decision.

### 2.3 Baseline defects that M7 fixes (all on M7's critical path)

| # | Defect | Where | Why M7 must fix it |
|---|---|---|---|
| D1 | `adjust`/`release`/`cancel`/`applyAuthorisedAdjustment`/`consume` read the commitment, **then** lock it, then compute from the stale read. | `purchase-commitment.service.ts:624-629`, `:830-832`, `:919-924`, `:993-998`, `:727-729` | Client §8 "concurrent consumption and cancellation releasing the same amount". Today the work-order lock masks this on lifecycle paths, but the service contract must be correct on its own. Fix: lock with `SELECT … FOR UPDATE`, then `findUniqueOrThrow` (lock-then-read). |
| D2 | Payment allocation checks invoice outstanding and payment unapplied **before** any lock; the posting lock comes later. | `supplier-payments.service.ts:191-219` | Two concurrent partial payments can over-pay an invoice (client §10). Fix: lock the invoices (sorted by id), then the payment, before reading. |
| D3 | `SUPPLIER_INVOICE` and `SUPPLIER_PAYMENT_ALLOCATION` journals can be reversed through the generic manual journal reversal, leaving the subledger status unchanged. | `ledger-posting.service.ts:439-449` | Reversal must go through the subledger so the consumption is reversed too (§14). Add both to the guard. |
| D4 | `PATCH /work-orders/:id/cost` lets `work_orders.manage` change `estimatedCost` at any status. That changes `authorisedTotal` without a variation. | `work-orders.service.ts:855-862`, `work-orders.schemas.ts:24-27` | Client §6: "authorised total must come from the commercial summary, not an editable duplicate". Fix: refuse `estimatedCost` changes from `ISSUED` onward and on `CANCELLED` (`AUTHORISED_AMOUNT_FROZEN`). Refuse `actualCost` edits for a work order that has a commitment or linked invoices (`ACTUAL_COST_DERIVED`); the API exposes the derived approved-invoice total instead. |
| D5 | The property and organisation activity feed is unfiltered. | `activity.service.ts` | Client §15 isolation (§18.4). |
| D6 | Supplier invoice `approve()` has no row lock, so concurrent approvals both pass the `DRAFT` check. The journal is deduplicated by idempotency, but the activity is duplicated. | `supplier-invoices.service.ts:234-238` | Fixed by the invoice row lock (§7). |
| D7 | `updateStatus` has no row lock. | `work-orders.service.ts:744` | `COMPLETED` moves to the locked acceptance path. The other generic transitions gain the work-order lock (one statement). |

Out of scope and recorded for M8: `JournalLineInput` uses JS numbers (`supplier-invoices.service.ts:247-259`,
`ledger-posting.service.ts:465-469`). Amounts are 2-dp Decimals converted at the boundary, so this
is not a correctness defect today. New M7 code computes in `Prisma.Decimal` and converts only at
that existing boundary.

---

## 3. Lifecycle

### 3.1 Operational status: stored

`WorkOrderStatus` is unchanged: `DRAFT → READY → ISSUED → SCHEDULED → IN_PROGRESS → COMPLETED`,
plus `CANCELLED`.

`VALID_TRANSITIONS` gains the edges `ISSUED → COMPLETED` and `SCHEDULED → COMPLETED`. They are
reachable **only** through `acceptCompletion`, because a contractor can finish without a manager
ever pressing "In progress". The generic `PATCH /status` refuses `COMPLETED` with 409
`COMPLETION_ACCEPTANCE_REQUIRED`.

**What reaching `COMPLETED` means now.** Before M7, `COMPLETED` meant "a manager moved the status".
From M7 it means a manager with `work_orders.manage` **verified and accepted** the work under the
work-order row lock, and every applicable mandatory completion requirement was satisfied or
excepted. The acceptance is recorded as an insert-only `WorkOrderCompletionAcceptance` with a
frozen requirements snapshot.

`COMPLETED` never implies invoice approval, payment, commitment release or closeout.

| Stored fact | Model |
|---|---|
| Work order status, `completedAt` | `WorkOrder` (existing) |
| Contractor or staff progress update, completion report, invoice submission | `WorkOrderSubmission` (new, §4) |
| Evidence files | `WorkOrderAttachment` (new) |
| Manager acceptance | `WorkOrderCompletionAcceptance` (new, one per work order) |
| Requirement exception | `WorkOrderRequirementException` (new) |
| Financial closeout | `WorkOrderFinancialCloseout` (new, one per work order) |

### 3.2 Derived operational stage (`GET /work-orders/:id/completion` → `operationalStage`)

Rules are evaluated in order; the first match wins.

1. `CANCELLED` → `CANCELLED`
2. `COMPLETED` → `COMPLETION_ACCEPTED`
3. `DRAFT` / `READY` → `NOT_ISSUED`
4. The latest non-superseded `COMPLETION_REPORT` submission is `RECEIVED` → `COMPLETION_SUBMITTED`
5. The latest non-superseded `COMPLETION_REPORT` submission is `CHANGES_REQUESTED` → `CHANGES_REQUESTED`
6. An active (not expired, not revoked) submission token with the `COMPLETION_FEEDBACK` purpose
   was created after the latest submission → `FEEDBACK_REQUESTED`
7. Otherwise → `WORK_IN_PROGRESS`

### 3.3 Derived financial facets (`GET /work-orders/:id/financial-status`)

Computed fresh on every call. Nothing is cached. The response is:

```
{
  applicable: boolean,          // a commitment exists OR any linked invoice exists
  invoiceCounts: { received, awaitingReview, approved, partPaid, paid, reversed, rejected },
  paymentStatus: 'NONE' | 'UNPAID' | 'PARTIALLY_PAID' | 'FULLY_PAID',
  commitment: { id, status, valuationBasis, committed, consumed, released, outstanding } | null,
  closeout: { id, closedAt, closedByUserId, releasedAmount } | null,
  postCloseoutAdjustments: boolean,   // a linked invoice reversed after closeout
  financialStage: …
}
```

- `invoiceCounts.received` counts `RECEIVED` invoice submissions. `awaitingReview` counts `DRAFT`
  linked invoices.
- `paymentStatus` aggregates over approved (`APPROVED`/`PART_PAID`/`PAID`, not `REVERSED`)
  linked invoices. With `T` = Σ `totalAmount` and `P` = Σ `APPLIED` allocations:
  - `NONE` when there are no approved invoices;
  - `UNPAID` when `P = 0`;
  - `PARTIALLY_PAID` when `0 < P < T`;
  - `FULLY_PAID` when `P = T`.

`financialStage` is the first rule that applies:

| Stage | Rule |
|---|---|
| `NOT_APPLICABLE` | `applicable = false` |
| `FINANCIALLY_CLOSED` | closeout exists AND no `DRAFT` linked invoices AND `paymentStatus ∈ {NONE, FULLY_PAID}` |
| `INVOICE_REVIEW` | any `DRAFT` linked invoice OR any `RECEIVED` invoice submission |
| `PARTIALLY_PAID` | `paymentStatus = PARTIALLY_PAID` |
| `OUTSTANDING_OBLIGATIONS` | `paymentStatus = UNPAID` (approved liabilities outstanding) |
| `AWAITING_INVOICES` | commitment OPEN with outstanding > 0 (live work order, or cancelled with retained) |
| `FULLY_PAID` | `paymentStatus = FULLY_PAID`, commitment outstanding = 0, no closeout yet |
| `WORK_IN_PROGRESS` | otherwise (commitment outstanding = 0 and nothing invoiced — e.g. zero-cost) |

The client §12 list is covered by `operationalStage` (work in progress, completion submitted,
completion accepted) together with `financialStage`. A cancelled work order never becomes
`COMPLETED`; its financial stage still progresses to `FINANCIALLY_CLOSED` (client §11).

### 3.4 Invoice-level lifecycle (client §10)

| Client label | Derived from |
|---|---|
| Invoice received | `WorkOrderSubmission{kind: INVOICE, status: RECEIVED}` (contractor channel), or a `DRAFT` linked invoice before its first evaluation |
| Awaiting review | `SupplierInvoice.status = DRAFT` with a `WorkOrderInvoiceMatch` |
| Approved | `APPROVED` |
| Partially paid | `PART_PAID` (existing, from allocations) |
| Fully paid | `PAID` |
| Credited or reversed | `REVERSED` (new enum value) |
| Rejected | match `REJECTED` + invoice `VOID` |

---

## 4. Data model

One migration in phase B1 (§27), named `m7_completion_invoice_matching`. Its folder timestamp must
sort after `20261228120000_m6_final_remediation_documents`. `test/helpers/db.ts` `resetDb` gains
every new table, children first.

### 4.1 New enums

```prisma
enum GstRegistrationStatus { REGISTERED NOT_REGISTERED }
enum SupplierInvoiceGstTreatment { RECOVERABLE NOT_RECOVERABLE NO_GST }
enum PurchaseCommitmentValuationBasis { GST_INCLUSIVE GST_EXCLUSIVE }
enum WorkOrderInvoiceKind { DEPOSIT PROGRESS FINAL CANCELLATION_CHARGE RETAINED_OBLIGATION }
enum WorkOrderInvoiceIntakeChannel { STAFF_ENTRY CONTRACTOR_SUBMISSION LINKED_EXISTING }
enum WorkOrderInvoiceMatchStatus { DRAFT APPROVED REJECTED REVERSED UNLINKED }
enum WorkOrderAttachmentKind {
  PROGRESS_PHOTO COMPLETION_PHOTO COMPLIANCE_CERTIFICATE WARRANTY INSPECTION_REPORT
  COMPLETION_REPORT OTHER_SUPPORTING SUPPLIER_INVOICE
}
enum WorkOrderAttachmentStatus { ACTIVE REJECTED }
enum WorkOrderSubmissionKind { PROGRESS_UPDATE COMPLETION_REPORT INVOICE }
enum WorkOrderSubmissionChannel { CONTRACTOR_LINK STAFF_RECORDED }
enum WorkOrderSubmissionStatus { RECEIVED CHANGES_REQUESTED ACCEPTED SUPERSEDED CONVERTED REJECTED }
enum WorkOrderSubmissionPurpose { COMPLETION_FEEDBACK INVOICE }
enum CompletionRequirementExceptionPolicy { NOT_ALLOWED ALLOWED_WITH_AUTHORITY }
```

Enum extensions:

- `SupplierInvoiceStatus` + `REVERSED`.
- `PurchaseCommitmentEventType` + `CONSUMPTION_REVERSED` + `REOPENED`.
- `ProcessingJobType` + `WORK_ORDER_INVOICE_EXTRACTION`.
- `ActivityEventType`, new values:
  - completion: `WORK_ORDER_PROGRESS_RECORDED`, `WORK_ORDER_FEEDBACK_REQUESTED`,
    `WORK_ORDER_SUBMISSION_LINK_REVOKED`, `WORK_ORDER_COMPLETION_SUBMITTED`,
    `WORK_ORDER_COMPLETION_CHANGES_REQUESTED`, `WORK_ORDER_COMPLETION_ACCEPTED`;
  - evidence: `WORK_ORDER_EVIDENCE_ADDED`, `WORK_ORDER_EVIDENCE_REJECTED`,
    `WORK_ORDER_REQUIREMENT_EXCEPTION_GRANTED`;
  - invoices: `WORK_ORDER_INVOICE_RECEIVED`, `WORK_ORDER_INVOICE_LINKED`,
    `WORK_ORDER_INVOICE_UNLINKED`, `WORK_ORDER_INVOICE_MATCH_EVALUATED`,
    `WORK_ORDER_INVOICE_APPROVED`, `WORK_ORDER_INVOICE_REJECTED`, `WORK_ORDER_INVOICE_REVERSED`;
  - exceptions and corrections: `WORK_ORDER_OBLIGATION_EXCEPTION_APPROVED`,
    `PURCHASE_COMMITMENT_VALUATION_CORRECTED`, `PURCHASE_COMMITMENT_REOPENED`;
  - closeout: `WORK_ORDER_FINANCIAL_CLOSEOUT`;
  - accounts payable and settings: `SUPPLIER_INVOICE_REVERSED`, `CONTRACTOR_SUPPLIER_LINKED`,
    `CONTRACTOR_SUPPLIER_UNLINKED`, `GST_REGISTRATION_DECLARED`;
  - AI and resident: `WORK_ORDER_INVOICE_EXTRACTION_STARTED`,
    `WORK_ORDER_INVOICE_EXTRACTION_COMPLETED`, `WORK_ORDER_INVOICE_EXTRACTION_FAILED`,
    `MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED`.

  The existing `QUOTE_EXTRACTION_*` naming is followed.

### 4.2 New and changed fields on existing models

```prisma
model PurchaseCommitment {
  // + (migration backfills every existing row GST_INCLUSIVE — what M6 actually committed)
  valuationBasis PurchaseCommitmentValuationBasis @default(GST_INCLUSIVE)
}
model WorkOrderVariation {
  // + optional GST breakout; when both set, amountDeltaExclGst + gstAmountDelta = amountDelta (schema-validated)
  amountDeltaExclGst Decimal? @db.Decimal(10, 2)
  gstAmountDelta     Decimal? @db.Decimal(10, 2)
}
model SupplierInvoice {
  // + uppercased, non-alphanumerics stripped; set on every create; migration backfills via
  //   upper(regexp_replace("invoiceNumber", '[^A-Za-z0-9]', '', 'g'))
  invoiceNumberNormalised String?
  // + set at approval (null for pre-M7 approvals — never backfilled)
  gstTreatment            SupplierInvoiceGstTreatment?
  recognisedExpenseAmount Decimal? @db.Decimal(12, 2)
  // + reversal (ADR-036)
  reversalJournalEntryId  String?  @unique
  reversedAt              DateTime?
  reversedByUserId        String?
  reversalReason          String?
  @@index([propertyId, supplierId, invoiceNumberNormalised])
}
```

`WorkOrder` gains no new columns. Acceptance and closeout are child rows (§4.3).

### 4.3 New models

All carry `organisationId` (and `propertyId` where queried by property), `createdAt`, the indexes
listed, and `@@map` snake_case plural. "Insert-only" means no update path exists in any service;
the exceptions listed in the model comments are write-once fields.

```prisma
/// ADR-035 — dated scheme GST registration. Insert-only except effectiveTo (set once when a
/// later period supersedes it). Non-overlap enforced under the financial_configurations lock.
model GstRegistrationPeriod {
  id String @id @default(cuid())
  organisationId String
  propertyId String
  financialConfigurationId String
  status GstRegistrationStatus
  effectiveFrom DateTime @db.Date
  effectiveTo DateTime? @db.Date
  reason String?
  recordedByUserId String
  createdAt DateTime @default(now())
  @@index([propertyId, effectiveFrom])
}

/// §5 — the reusable contractor (org) ↔ supplier (property) payment relationship. At most one
/// ACTIVE link per (contractorId, propertyId): partial unique index
/// WHERE "endedAt" IS NULL, created in raw SQL in the migration.
model ContractorSupplierLink {
  id String @id @default(cuid())
  organisationId String
  propertyId String
  contractorId String
  supplierId String
  linkedByUserId String
  linkedAt DateTime @default(now())
  endedAt DateTime?
  endedByUserId String?
  endReason String?
  @@index([contractorId]) @@index([supplierId]) @@index([propertyId])
}

/// §6 — completion policy. Exactly one org-level row (propertyId null) and at most one per property
/// (unique (organisationId, propertyId) — use a partial unique index for the org row).
/// A property row, when present, REPLACES the org row entirely (same convention as approval policy).
model MaintenanceCompletionPolicy {
  id String @id @default(cuid())
  organisationId String
  propertyId String?
  notifyReporterOnAcceptance Boolean @default(true)
  requestReporterFeedback   Boolean @default(false)
  depositInvoicesPermitted  Boolean @default(false)
  updatedByUserId String
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  requirements MaintenanceCompletionRequirement[]
}

model MaintenanceCompletionRequirement {
  id String @id @default(cuid())
  organisationId String
  policyId String
  /// null = every category
  category MaintenanceCategory?
  kind WorkOrderAttachmentKind     // SUPPLIER_INVOICE and PROGRESS_PHOTO are refused (422)
  minimumCount Int @default(1)
  mandatory Boolean @default(true)
  exceptionPolicy CompletionRequirementExceptionPolicy @default(NOT_ALLOWED)
  description String?
  @@unique([policyId, category, kind])
}

/// Evidence and invoice documents. Storage reuses lib/s3 presignPut/presignGet; the server
/// reads the object back at registration (getObjectBytes) to verify size and magic bytes and to
/// compute sha256. Key: organisations/<org>/work-orders/<wo>/attachments/<uuid>.<ext>
model WorkOrderAttachment {
  id String @id @default(cuid())
  organisationId String
  propertyId String
  workOrderId String
  kind WorkOrderAttachmentKind
  status WorkOrderAttachmentStatus @default(ACTIVE)
  storageKey String @unique
  fileName String
  contentType String           // image/jpeg|png|webp, application/pdf
  fileSize Int
  sha256 String
  description String?
  submissionId String?         // set when claimed by a submission
  uploadedByUserId String?     // staff
  uploadedViaTokenId String?   // contractor link (exactly one of the two is set)
  rejectedAt DateTime?  rejectedByUserId String?  rejectionReason String?   // write-once
  @@index([workOrderId]) @@index([organisationId, sha256]) @@index([submissionId])
}

/// Contractor (link) or staff-recorded progress / completion / invoice submissions.
model WorkOrderSubmission {
  id String @id @default(cuid())
  organisationId String
  propertyId String
  workOrderId String
  contractorId String?
  kind WorkOrderSubmissionKind
  channel WorkOrderSubmissionChannel
  status WorkOrderSubmissionStatus @default(RECEIVED)
  notes String?
  reportedCompletedOn DateTime? @db.Date          // COMPLETION_REPORT
  // INVOICE kind — contractor-declared, UNVERIFIED values (never posted)
  declaredInvoiceNumber String?
  declaredInvoiceDate DateTime? @db.Date
  declaredTotalAmount Decimal? @db.Decimal(12, 2)
  declaredGstAmount Decimal? @db.Decimal(12, 2)
  declaredCurrencyCode String?
  declaredInvoiceKind WorkOrderInvoiceKind?
  submittedViaTokenId String?
  submittedByUserId String?
  idempotencyKey String?
  requestFingerprint String?                       // sha256 of the canonical JSON body (replay check)
  reviewedByUserId String?  reviewedAt DateTime?  reviewNotes String?   // write-once per status change
  convertedSupplierInvoiceId String? @unique
  createdAt DateTime @default(now())
  @@unique([submittedViaTokenId, idempotencyKey])
  @@index([workOrderId, kind, createdAt])
}

/// §8 — purpose-scoped external submission authority. Separate from WorkOrderDocumentAccessToken.
model WorkOrderSubmissionToken {
  id String @id @default(cuid())
  organisationId String
  workOrderId String
  contractorId String
  tokenHash String @unique                 // sha256 of 32 random bytes; raw value never stored
  purposes WorkOrderSubmissionPurpose[]
  message String?                          // manager's request text, shown to the contractor
  expiresAt DateTime
  revokedAt DateTime?  revokedReason String?  revokedByUserId String?
  otpCodeHash String?  otpExpiresAt DateTime?  otpAttempts Int @default(0)  otpRequestedAt DateTime?
  otpVerifiedAt DateTime?
  verifiedSessionHash String?  verifiedSessionExpiresAt DateTime?
  submissionCount Int @default(0)
  uploadCount Int @default(0)
  lastUsedAt DateTime?
  emailStatus DeliveryAttemptStatus?       // SENT | FAILED | SUPPRESSED (reused M6 enum) — truthful
  emailAttemptedAt DateTime?  emailError String?
  createdByUserId String
  createdAt DateTime @default(now())
  @@index([workOrderId]) @@index([organisationId])
}

model WorkOrderCompletionAcceptance {
  id String @id @default(cuid())
  organisationId String
  propertyId String
  workOrderId String @unique
  submissionId String?
  acceptedByUserId String
  acceptedAt DateTime @default(now())
  notes String?
  /// [{requirementId, kind, category, minimumCount, mandatory, satisfiedAttachmentIds[], exceptionId|null}]
  requirementsSnapshot Json
  policySource String      // 'PROPERTY' | 'ORGANISATION' | 'NONE'
  contractorEligibilitySnapshot Json?   // ContractorEligibilityService.evaluateForWorkOrder at acceptance (info)
}

model WorkOrderRequirementException {
  id String @id @default(cuid())
  organisationId String
  workOrderId String
  requirementId String
  kind WorkOrderAttachmentKind
  reason String
  grantedByUserId String
  grantedAt DateTime @default(now())
  @@unique([workOrderId, requirementId])
}

/// §9–§11 — the invoice ↔ work order relationship. One row per linked invoice (unique).
model WorkOrderInvoiceMatch {
  id String @id @default(cuid())
  organisationId String
  propertyId String
  workOrderId String
  supplierInvoiceId String @unique
  invoiceKind WorkOrderInvoiceKind
  intakeChannel WorkOrderInvoiceIntakeChannel
  submissionId String? @unique
  invoiceDocumentId String?              // WorkOrderAttachment (kind SUPPLIER_INVOICE)
  declaredCurrencyCode String
  status WorkOrderInvoiceMatchStatus @default(DRAFT)
  lastEvaluatedAt DateTime?
  lastEvaluation Json?                   // {status, findings[], summary} — informational cache, re-run on approve
  linkedByUserId String
  linkedAt DateTime @default(now())
  unlinkedAt DateTime?  unlinkedByUserId String?  unlinkReason String?
  // --- write-once at approval ---
  approvalIdempotencyKey String? @unique
  approvedAt DateTime?
  approvedByUserId String?
  approvedBasisAmount Decimal? @db.Decimal(14, 2)
  approvedValuationBasis PurchaseCommitmentValuationBasis?
  commitmentConsumptionEventId String? @unique
  acknowledgedWarnings Json?             // [{code, message}] acknowledged by approver
  acknowledgementNote String?
  approvalSnapshot Json?                 // authorised summary + findings + gstTreatment at approval
  // --- write-once at reversal ---
  reversedAt DateTime?
  consumptionRestored Boolean?
  consumptionReversalEventId String? @unique
  @@index([workOrderId, status])
}

/// ADR-036 §2 — cancelled work order: authorised additional obligation for one invoice.
model WorkOrderObligationException {
  id String @id @default(cuid())
  organisationId String
  propertyId String
  workOrderId String
  supplierInvoiceId String @unique
  amount Decimal @db.Decimal(14, 2)      // server-computed shortfall
  reason String
  overrideReason String?
  approvedByUserId String
  approvedAt DateTime @default(now())
  commitmentEventId String @unique
}

/// ADR-036 §6 — insert-only.
model WorkOrderFinancialCloseout {
  id String @id @default(cuid())
  organisationId String
  propertyId String
  workOrderId String @unique
  purchaseCommitmentId String?
  releasedAmount Decimal @db.Decimal(14, 2)
  releaseEventId String? @unique
  noFurtherObligationsConfirmed Boolean
  noFurtherInvoicesExpected Boolean
  checklistSnapshot Json                 // every check with its value at closeout
  notes String?
  closedByUserId String
  closedAt DateTime @default(now())
}

/// §17 — mirrors ContractorQuoteExtraction / ExtractedField / FieldCorrection exactly.
model WorkOrderInvoiceExtraction {
  id String @id @default(cuid())
  organisationId String
  workOrderId String
  attachmentId String @unique            // WorkOrderAttachment (kind SUPPLIER_INVOICE)
  status ContractorQuoteExtractionStatus @default(PENDING)   // reused enum
  requestedByUserId String  requestedAt DateTime @default(now())
  completedAt DateTime?  failureReason String?  processingJobId String?
  fields WorkOrderInvoiceExtractedField[]
}
model WorkOrderInvoiceExtractedField { /* same columns as ContractorQuoteExtractedField */ }
model WorkOrderInvoiceFieldCorrection { /* same columns as ContractorQuoteFieldCorrection */ }

model MaintenanceCompletionFeedback {
  id String @id @default(cuid())
  organisationId String
  maintenanceRequestId String
  workOrderId String
  userId String
  rating Int            // 1–5
  comment String?
  createdAt DateTime @default(now())
  @@unique([maintenanceRequestId, userId])
}
```

Relations: back-relations are added on `Organisation`, `Property`, `WorkOrder`, `Contractor`,
`Supplier`, `SupplierInvoice`, `User` (named relations, following the existing naming) and
`MaintenanceRequest`.

**Adjusted (B1, migration `20261228130000_m7_completion_invoice_matching`):**
- One extra partial unique index beyond the contract: `maintenance_completion_requirements_all_categories_key`
  on `(policyId, kind) WHERE category IS NULL`, because the composite `@@unique([policyId, category, kind])`
  does not stop duplicate all-category rows (NULLs are distinct in PostgreSQL).
- CHECK constraints `gst_registration_periods_effective_range_check` (`effectiveTo >= effectiveFrom`) and
  `maintenance_completion_feedback_rating_check` (1–5).
- `WorkOrderAttachment` and `WorkOrderInvoiceMatch` carry a `createdAt` column.
- `WorkOrderCompletionAcceptance.submissionId` is not unique (a submission can be referenced by a later
  re-acceptance after a reopen); `workOrderId` is unique.
- `JournalEntry` also gains the back-relation for `SupplierInvoice.reversalJournalEntryId`.
- The migration SQL was produced with `prisma migrate diff` (the non-interactive `migrate dev --create-only`
  refuses on the unique-constraint warning) and applied with `migrate dev` / `migrate deploy`.

---

## 5. Contractor ↔ supplier relationship (client §4)

- `ContractorSupplierLink` is explicit and per property, because suppliers are property-scoped
  (ADR-031).
- **Create:** `POST /properties/:propertyId/financials/accounts-payable/contractor-supplier-links
  { contractorId, supplierId }`, `financials.manage`. The service validates that:
  - the contractor belongs to the organisation and is `ACTIVE`;
  - the supplier belongs to the organisation and property and is `ACTIVE`;
  - no active link exists for `(contractor, property)` (409 `CONTRACTOR_SUPPLIER_LINK_EXISTS`).
- **No inference.** The UI may *suggest* candidate suppliers by ABN or name similarity for staff
  to choose from. The server never creates a link from a suggestion.
- **New supplier.** Staff create it through the existing `POST …/suppliers` (`financials.manage`),
  then link it. Bank details stay on the supplier endpoints, which are unchanged. No M7 path
  (link, submission, extraction, matching) reads or writes supplier bank fields.
- **End a link:** `POST …/contractor-supplier-links/:linkId/end { reason }`. Refused (409
  `CONTRACTOR_SUPPLIER_LINK_IN_USE`) while any `DRAFT` work-order invoice on the property uses
  that supplier for that contractor's work orders. Historical approved invoices keep their own
  `supplierId`.
- **Matching use.** For an invoice on work order W, the expected supplier is the active link for
  `(W.contractorId, W.propertyId)` (§9).

**Adjusted (B2):**

- The link OpenAPI lives in a new `src/openapi/paths/financial-contractor-supplier-links.paths.ts`,
  not in `financial-accounts-payable.paths.ts`, so that B3's edits to that file do not collide.
- Another organisation's property returns 404 on list and create, not an empty list.
- The link view carries the supplier's `legalIdentityType`/`legalIdentityValue`, never bank
  fields.

---

## 6. Completion evidence and requirements (client §3)

- **Resolution.**
  - The applicable policy is the property policy if one exists, else the organisation policy,
    else none.
  - The applicable requirements are the policy's requirements where `category IS NULL OR category
    = maintenanceRequest.category`.
  - When both a category-specific and a category-null row exist for the same `kind`, the
    category-specific row wins.
  - Default (no policy): **no requirements**. Nothing is hardcoded as mandatory.
- **Satisfaction.** A requirement is satisfied when the count of `ACTIVE` `WorkOrderAttachment`
  rows of that `kind` on the work order is at least `minimumCount`, or when a
  `WorkOrderRequirementException` exists for it.
- **Exceptions.**
  - A rule with `exceptionPolicy = NOT_ALLOWED` refuses with 409
    `REQUIREMENT_EXCEPTION_NOT_PERMITTED`.
  - An exception requires `work_orders.issue` (the senior operational authority; facility
    managers do not hold it), a mandatory reason and an activity record.
- **Acceptance gate.** `acceptCompletion` refuses with 422 `COMPLETION_REQUIREMENTS_UNSATISFIED`
  (`details.missing[{requirementId, kind, label, minimumCount, satisfiedCount, exceptionAllowed}]`)
  while any mandatory requirement is unsatisfied. Closeout re-checks this for non-cancelled work
  orders.
- **Display.** `GET /work-orders/:id/completion` returns the checklist, with each item's
  satisfied/missing state and its attachments.
- **Config API.** `GET`/`PUT /completion-policies/organisation`, and
  `GET`/`PUT`/`DELETE /completion-policies/properties/:propertyId`. Both use
  `requireOrgRole(['OWNER','ADMIN'])`, identical to `approval-policy.routes.ts:19`. `PUT` replaces
  the policy and its requirements atomically.
- **Compliance reuse.** Acceptance snapshots `ContractorEligibilityService.evaluateForWorkOrder`
  (the existing service) into the acceptance row. Expired credentials produce a **warning** in the
  acceptance response; they do not block, because the work is already done. Job-specific
  certificates (for example an electrical certificate of compliance) are evidence uploads of kind
  `COMPLIANCE_CERTIFICATE`.
- **Evidence rejection.** `POST /work-orders/:id/evidence/:attachmentId/reject { reason }`
  (`work_orders.manage`) sets `status = REJECTED`. The file is not deleted (immutable history) and
  no longer counts towards satisfaction.

**Adjusted (B2):**

- **Rejection route.** Evidence rejection is `POST /work-orders/:id/attachments/:attachmentId/reject`,
  as in §19, not `/evidence/…`. It is write-once (a second reject is 409). It is refused for an
  invoice document that is the source of an invoice match.
- **Retiring requirements.**
  - A requirement that a `WorkOrderRequirementException` references (FK RESTRICT) is *retired* in
    place when a `PUT` drops it: `mandatory = false`, `minimumCount = 0`. It is never deleted.
  - Retired rows are excluded from evaluation and from the policy view.
  - Re-adding the same `(category, kind)` revives the same row.
  - `DELETE` of a property policy with referenced requirements returns 409.
  - Unreferenced dropped rows are deleted, and kept rows are updated in place by `(category, kind)`.
- **What counts as evidence.**
  - Satisfaction counts `ACTIVE` attachments uploaded by staff, or claimed by a submission.
  - A contractor's unclaimed upload is a draft: it does not count and staff do not see it until a
    submission claims it.
  - Staff submissions may claim only staff uploads. A link submission may claim only that link's
    uploads.
- **Acceptance audit.** Acceptance records one `WORK_ORDER_COMPLETION_ACCEPTED` activity, not an
  additional `WORK_ORDER_STATUS_CHANGED`.
- **Actor notification.** On a 422 refusal, the accepting user also receives an in-app
  notification listing what is missing.

---

## 7. Transaction boundaries and lock order

### 7.1 The canonical order

Every M7 transaction, and every existing path that M7 touches, acquires row locks in this order.
Each table is skipped when it is not needed, and never revisited out of order.

```
1. work_orders                       (SELECT id FROM "work_orders" WHERE id=$1 FOR UPDATE)
2. work_order_submission_tokens      (external writes only)
3. supplier_invoices                 (ascending id when several)
4. supplier_payments
5. purchase_commitments
6. financial_configurations          (explicit, before any budget/period/idempotency read;
                                      postInTransaction re-acquires it harmlessly, ledger-posting.service.ts:183)
```

Each lock is followed by a **re-read** of the locked row. Values read before the lock are never
used for a decision (D1).

### 7.2 Per path — current state (cited) and M7 requirement

| Path | Today | M7 |
|---|---|---|
| Issuance | WO (`work-orders.service.ts` issue tx) → commitment create: `financial_configurations` (`purchase-commitment.service.ts:494`); legacy reconcile: commitment (`:629`) → config (`:633`) | Unchanged order. The basis amount comes from the commercial summary (§13). D1 fix in `adjustCommitmentWithinTransaction`. |
| Variation authorisation (4 paths) | Variation row updated **before** the WO lock (`work-order-variations.service.ts:857`), then commitment (`:832`) | **Take the WO lock as the first statement** of every authorising transaction (`approve`, `approveViaCommitteeDecision`, `handleWaslSignCallback`; the `recordAuthorised` re-lock is then a no-op), then commitment (lock-then-read). Order: WO → commitment. |
| Cancellation | WO (`:2105`) → commitment (`:2113`) with re-read | Unchanged. It also revokes submission tokens (no lock needed: plain update after the WO lock). |
| Generic status change | none | WO lock (D7). |
| Completion acceptance / request changes / exception | — | WO only. |
| External submission write | — | WO → token (re-read: not revoked, not expired, counters below caps) → insert. |
| Invoice create / link / update / unlink / reject (work order) | — | WO → invoice (new rows need no lock). WO-first serialises against closeout and approval. |
| **Invoice approval (work order)** | — | WO → invoice → commitment → config → post journal → consume → write match. §11. |
| Generic invoice approve (unlinked) | No invoice lock; config via posting (`supplier-invoices.service.ts:233-285`) | invoice → (re-check: still unlinked) → config → post. |
| Generic invoice approve on a work-order-linked invoice | — | Read the match **without a lock** → delegate to work-order approval (which locks WO first). If the unlocked read said "unlinked", then after taking the invoice lock re-read the match. If it is now linked, return 409 `INVOICE_LINK_CHANGED` and the client retries. A link always takes the WO lock and then the invoice lock, so it cannot interleave. |
| Invoice reversal (work order) | — | WO → invoice → commitment → config. |
| Generic invoice reversal (unlinked) | — | invoice → config. |
| Payment record / allocate | config via posting only (D2) | invoices (ascending id) → payment → config. |
| Allocation reversal | allocation → config | invoice → payment → config. |
| Obligation exception | — | WO → invoice → commitment → config (over-budget gate). |
| Valuation basis correction | — | WO → commitment → config. |
| Financial closeout | — | WO → commitment → (release) → done. |
| GST registration declare | — | config (and reads approved invoice dates under it). |

No path takes `financial_configurations` and then any lock earlier in the order. Checked:

- `FinancialBudgetsService.activate` takes config only.
- Levy, receipt, period close and journal reversal take config first and then only rows outside
  this list.

### 7.3 Guarantees mapped to client §8

| Requirement | Mechanism |
|---|---|
| Duplicate consumption | Event unique `(commitmentId, 'SUPPLIER_INVOICE', invoiceId, 1)` + invoice `DRAFT` check under the invoice lock |
| Duplicate journals | Journal unique `(propertyId, 'SUPPLIER_INVOICE', invoiceId, 1)` (ADR-021) |
| Concurrent invoices exceeding authority | Both take the WO lock; the second recomputes the remaining authority after the first commits |
| Concurrent consumption and cancellation | Both take the WO lock. Cancellation's outstanding is read after the lock, and `expectedReleaseAmount` returns 409 when it changed. Approval on a now-cancelled work order uses the retained outstanding. |
| Concurrent variation and approval | Both take the WO lock first. Approval reads only committed `APPROVED` variations, so a not-yet-committed variation is conservatively excluded, and the commitment adjustment is serialised. |
| Manual consumption bypass | Manual `consume` still refuses lifecycle commitments (`purchase-commitment.service.ts:726`). No new public consume route exists. |
| Generic approve bypass | Delegation (§7.2), with the same warning acknowledgement required |
| Posting and consumption succeed or fail together | One `$transaction`. Fault-injection tests in both directions (§25). |

**Adjusted (B1):** `consumeForInvoiceWithinTransaction` refuses an amount above the outstanding with a
plain 409 (`CONFLICT`); the invoice-matching caller (B3) is expected to have computed the consumable
amount from the locked commitment first. `reverseInvoiceConsumptionWithinTransaction` writes the
`CONSUMPTION_REVERSED` event but no activity event — the invoice-reversal flow (B3) records the
user-visible `SUPPLIER_INVOICE_REVERSED` / work-order activity itself.

---

## 8. External contractor submissions (client §2, §5)

### 8.1 Token issuance (staff)

`POST /work-orders/:id/submission-links { purposes[], message?, expiresInDays? }`

- **Capabilities:** `work_orders.manage`. The `INVOICE` purpose additionally needs
  `financials.manage`.
- **Preconditions:**
  - the work order is issued (`ISSUED`/`SCHEDULED`/`IN_PROGRESS`/`COMPLETED`, or `CANCELLED` for
    the `INVOICE` purpose only);
  - a contractor is assigned and `ACTIVE`;
  - the work order is not financially closed;
  - the `COMPLETION_FEEDBACK` purpose is refused on `COMPLETED` and `CANCELLED`;
  - the `INVOICE` purpose on a cancelled work order requires an `OPEN` commitment with outstanding
    above 0.
- **Expiry:** `expiresInDays` defaults to `env.WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS` (14), with
  a maximum of 30.
- **Token:** 32 random bytes; only the sha256 is stored.
- **Email** to `contractor.email`: link `${FRONTEND_URL}/external/work-order-submissions/<raw>`,
  no amounts, sent after commit with the existing provider. `emailStatus` records `SENT`,
  `FAILED` or `SUPPRESSED` (kill switch) truthfully.
- **Response:** the link view (`id`, `purposes`, `expiresAt`, `emailStatus`, `createdAt`). The raw
  token is **never** in the response.
- **Dev capture:** when `isDevLinkCaptureEnabled()` (§23.1), the raw link is logged as
  `devCapturedSubmissionLink`.
- **Audit:** activity `WORK_ORDER_FEEDBACK_REQUESTED` (completion purpose), which records the
  "feedback requested" lifecycle event.

`GET /work-orders/:id/submission-links` (`work_orders.manage`) lists the links with their state.
`POST /work-orders/:id/submission-links/revoke { linkId? }` revokes them, with activity.

**Automatic revocation** happens in the same transaction on:

- cancellation (`CANCELLED`): every link. Staff may then issue an invoice-only link for retained
  obligations;
- a contractor change in `assignContractor` (`CONTRACTOR_CHANGED`);
- financial closeout (`FINANCIALLY_CLOSED`).

A completion-purpose link stops working on acceptance through the liveness check below.

### 8.2 Public API: `/api/v1/work-order-submissions/:token`

No authentication, same posture as the committee and RFQ public routers. It is mounted in `app.ts`.

| Route | Verification | Purpose | Returns |
|---|---|---|---|
| `GET /` | none | any | `{ organisationName, propertyName, workOrderReference, workOrderTitle, contractorName, purposes, message, expiresAt, verified, sessionValid:false }` — no amounts, no site details |
| `POST /request-otp` | none | any | 202 `{ sent: true, emailStatus }`. 6-digit OTP, 10 min, 5 attempts, single active code (committee constants). Dev capture logs `devCapturedOtp` when enabled. |
| `POST /verify-otp { otp }` | OTP | any | `{ verified: true, sessionToken, sessionExpiresAt }` (30 min, per browser, hashed at rest) |
| `GET /details` | session (`X-Submission-Session` header) | any | Contractor-facing details: scope, current issued document version label, contractor-facing commercial summary (original quotation, approved variations, total authorised — **gross**, as printed on the issued document; no budget data), their own submissions `[{kind, createdAt, status, reviewNotes}]` |
| `POST /attachments/presign { kind, fileName, contentType, fileSize }` | session | `kind = SUPPLIER_INVOICE` needs `INVOICE`; others need `COMPLETION_FEEDBACK` | `{ storageKey, uploadUrl }` (key under the work order's prefix; size ≤ `CREDENTIAL_DOCUMENT_MAX_SIZE_MB`) |
| `POST /attachments { storageKey, fileName, contentType, fileSize, kind }` | session | as above | `{ attachmentId }`. The server reads the object, checks size, magic bytes and sha256, and deletes and refuses on mismatch (422 `EVIDENCE_FILE_INVALID`). `uploadCount` cap is 50. |
| `POST /progress { notes, attachmentIds[] }` | session + `Idempotency-Key` | `COMPLETION_FEEDBACK` | submission view |
| `POST /completion { notes, completedOn, attachmentIds[] }` | session + `Idempotency-Key` | `COMPLETION_FEEDBACK` | submission view. Supersedes the previous `RECEIVED`/`CHANGES_REQUESTED` report. |
| `POST /invoices { invoiceNumber, invoiceDate, totalAmount, gstAmount, currencyCode, invoiceKind, notes?, attachmentId }` | session + `Idempotency-Key` | `INVOICE` | submission view. A duplicate sha256 of a non-rejected invoice document in the organisation returns 409 `DUPLICATE_INVOICE_DOCUMENT`. |

**Liveness check on every call.** All of the following must hold; any failure returns the same
**404**, as in M6:

- the token is not revoked or expired;
- the work order belongs to the token's organisation;
- `WO.contractorId === token.contractorId`;
- the contractor is `ACTIVE`;
- the work order is not financially closed;
- the purpose is allowed in the work order's current status (§8.1).

**Replay protection.**

- `Idempotency-Key` (UUID) is required on every submission write (422
  `SUBMISSION_IDEMPOTENCY_KEY_REQUIRED`).
- `@@unique([submittedViaTokenId, idempotencyKey])`.
  - The same key with the same `requestFingerprint` returns 200 with the original submission.
  - The same key with a different body returns 409 `IDEMPOTENCY_KEY_REUSED`.
- `submissionCount` is capped at 20 per token (409 `SUBMISSION_LIMIT_REACHED`).
- An attachment can be claimed by only one submission. A claimed or foreign attachment id returns
  422.
- The verification session is browser-bound. A second browser with only the link gets 401
  `SUBMISSION_VERIFICATION_REQUIRED`.

**Rate limits.** These are new limiters in `authRateLimit.ts`, cloning the existing shapes:

- IP limiter, 30 per 15 min, on every route;
- OTP request limiter on `/request-otp` (committee OTP limiter shape);
- upload limiter, 20 per hour per token, on presign.

A contractor submission is **never** acceptance, an invoice, approval, payment or closeout. It
creates a `WorkOrderSubmission` (plus claimed attachments), records activity and notifies staff.

### 8.3 Staff review of submissions

- `POST /work-orders/:id/completion/submissions/:submissionId/request-changes { reason }`
  (`work_orders.manage`) moves `RECEIVED` to `CHANGES_REQUESTED`. The contractor is emailed with
  the reason (the existing link stays valid; no amounts) and the action is recorded as activity.
- **Staff-recorded completion:** `POST /work-orders/:id/completion/submissions { notes,
  completedOn, attachmentIds[] }` (`work_orders.manage`, channel `STAFF_RECORDED`) covers
  phone and email reports.
- **Staff progress:** `POST /work-orders/:id/progress-updates { notes, attachmentIds[] }`.
- **Invoice submission review:**
  - convert with `POST /work-orders/:id/invoices` and `fromSubmissionId` (§10);
  - reject with `POST /work-orders/:id/invoice-submissions/:submissionId/reject { reason }`
    (`financials.manage`), which emails the contractor the reason.

**Adjusted (B2):**

- **Mount point.** The public router is mounted in `src/routes/v1/index.ts`, where every v1
  router is mounted, not in `app.ts`.
- **`request-otp` response.** It returns 202 `{ sent, emailStatus }` truthfully: `sent` is
  `false` when email is `SUPPRESSED`.
- **Dev capture.** The raw link (`devCapturedSubmissionLink`) and the OTP (`devCapturedOtp`) are
  logged only when `isDevLinkCaptureEnabled()` holds **and** the email was suppressed. A
  delivered email never also logs the secret.
- **Purposes.**
  - The envelope's `purposes` lists only the purposes that are *currently active*.
  - A purpose that was granted but is inactive (for example `COMPLETION_FEEDBACK` after
    acceptance) returns the uniform 404.
  - A purpose that was never granted returns 403 `SUBMISSION_PURPOSE_NOT_GRANTED`.
- **Invoice-only links.** An `INVOICE`-only link also records `WORK_ORDER_FEEDBACK_REQUESTED`,
  titled "Invoice submission requested". The activity enum has no separate type for it.
- **New report supersedes.** A new completion report supersedes an earlier `CHANGES_REQUESTED`
  report as well as a `RECEIVED` one.
- **Commercial summary.** `/details` returns the contractor's own commercial summary (as printed
  on the issued document), never budget, fund or commitment data.

---

## 9. Invoice matching rules (client §6)

`evaluateInvoiceMatch(client, { workOrderId, invoiceId })` is a **pure deterministic** function
over fresh reads. It lives in `src/modules/work-orders/invoice-matching.ts`.

- It runs on intake, on every `DRAFT` edit, through `GET …/match`, and **again inside the approval
  transaction under the locks**.
- Its output is `{ status: 'MATCHED' | 'MATCHED_WITH_WARNINGS' | 'BLOCKED', findings[], summary,
  basisAmount, gstTreatment }`.
- Each finding is `{ code, severity: 'BLOCKING' | 'WARNING' | 'INFO', message, explanation,
  remedy, data }`.
- `BLOCKING` prevents approval.
- Every `WARNING` must appear in the approver's `acknowledgedWarningCodes`, otherwise approval
  returns 409 `MATCH_WARNINGS_NOT_ACKNOWLEDGED`. The acknowledgements are stored on the match row.
- **No tolerance exists anywhere.**

Definitions:

- `basisAmount(invoice)` is defined in ADR-035 §3.
- `authorisedBasisTotal` is the commercial summary on the commitment's basis (§13.3).
- `approvedBasisTotal` = Σ `approvedBasisAmount` of this work order's matches in status `APPROVED`.
- `remaining`:
  - live work order: `authorisedBasisTotal − approvedBasisTotal`, capped by the commitment's
    outstanding when a commitment exists;
  - cancelled work order: the commitment's outstanding.

| Client §6 detection | Code | Severity | Rule | Remedy text |
|---|---|---|---|---|
| Duplicate invoice | `DUPLICATE_INVOICE_NUMBER` | BLOCKING | Another non-`VOID`, non-`REVERSED` invoice exists on the property with the same `supplierId` + `invoiceNumberNormalised` | Void this entry; the invoice is already recorded as SINV-… |
| | `DUPLICATE_INVOICE_DOCUMENT` | BLOCKING | The invoice document's sha256 equals another `ACTIVE` `SUPPLIER_INVOICE` attachment in the organisation linked to a non-voided invoice or a non-rejected submission | Same |
| | `POSSIBLE_DUPLICATE` | WARNING | Same supplier, same `totalAmount`, invoice date within ±7 days, different number | Confirm this is a separate charge |
| Supplier/contractor mismatch | `SUPPLIER_LINK_MISSING` | BLOCKING | No active `ContractorSupplierLink` for (WO contractor, property) | Link the contractor to a supplier |
| | `SUPPLIER_CONTRACTOR_MISMATCH` | BLOCKING | `invoice.supplierId ≠ link.supplierId` | Invoice must be from the contractor's linked supplier |
| | `SUPPLIER_INACTIVE` | BLOCKING | Supplier `INACTIVE` | Reactivate through the supplier workflow |
| | `ABN_MISMATCH` | WARNING | The ABN in the accepted extraction (or supplier record) differs from the other of `supplier.legalIdentityValue` and `contractor.businessNumber` (digits compared) | Verify the supplier identity before approving |
| Work order reference | `WORK_ORDER_REFERENCE_MISMATCH` | WARNING | The extracted or declared reference is present and ≠ `WO.publicReference` | Confirm the invoice relates to this work order |
| | `WORK_ORDER_NOT_ISSUED` | BLOCKING | WO status `DRAFT`/`READY` | Issue the work order first |
| | `WORK_ORDER_FINANCIALLY_CLOSED` | BLOCKING | Closeout exists | Use a new work order |
| Issued document version | `REVISED_WORK_ORDER_DOCUMENT_PENDING` | WARNING | A newer document version is `PENDING`/`FAILED` (M6 §20.4) | Contractor may not hold the current terms |
| | `INVOICE_DATE_BEFORE_ISSUANCE` | WARNING | `invoiceDate < issuedAt` (date) | Work may predate authorisation |
| Exceeding authority | `EXCEEDS_REMAINING_AUTHORITY` | BLOCKING | `basisAmount > remaining` (live WO) and the excess is not covered by pending variations | Authorise a variation for the additional amount |
| Unapproved variations | `DEPENDS_ON_PENDING_VARIATION` | BLOCKING | `basisAmount > remaining` but `≤ remaining + pendingVariationsBasisTotal` | Complete the pending variation's approval first |
| | `PENDING_VARIATION_EXISTS` | INFO | Pending variations exist and the invoice fits within `remaining` | — |
| Unauthorised additional charges | `UNAUTHORISED_ADDITIONAL_CHARGES` | BLOCKING | Any invoice line (accepted extraction or manual) flagged `outsideAuthorisedScope = true` without a `variationId` of an `APPROVED` variation | Remove the charge or authorise a variation |
| Incorrect currency | `CURRENCY_MISMATCH` | BLOCKING | `declaredCurrencyCode ≠ WO.currencyCode` or `≠ FinancialConfiguration.currencyCode` | No FX in M7: obtain an invoice in AUD |
| GST discrepancies | `GST_ARITHMETIC_MISMATCH` | BLOCKING | Declared or extracted `subtotal + gst ≠ total` (exact cents), or contractor-declared total ≠ entered `totalAmount` | Correct the entered figures |
| | `GST_RATE_UNUSUAL` | WARNING | `gst ≠ 0` and `abs(gst − round(amount × 0.10, 2)) > 0.01` | Check for GST-free lines |
| | `GST_TREATMENT_DIFFERS_FROM_QUOTE` | WARNING | Quote had GST > 0 and invoice GST = 0, or vice versa | Confirm the contractor's GST status |
| | `GST_REGISTRATION_NOT_DECLARED` | BLOCKING | Invoice GST > 0 and the scheme status on the invoice date is `NOT_DECLARED` | Declare the scheme's GST registration (financial settings) |
| | `COMMITMENT_VALUATION_BASIS_MISMATCH` | BLOCKING | `RECOVERABLE` invoice on a `GST_INCLUSIVE` commitment, or `NOT_RECOVERABLE` on `GST_EXCLUSIVE` | Correct the commitment basis (ADR-035 §5) or refer to the accountant |
| | `TAX_INVOICE_DETAILS_MISSING` | WARNING | `RECOVERABLE`, total > 82.50, supplier has no ABN | Obtain a valid tax invoice before claiming GST |
| Missing supporting evidence | `COMPLETION_NOT_ACCEPTED` | BLOCKING | `invoiceKind = FINAL` and the WO is not `COMPLETED` | Accept completion first |
| | `COMPLETION_EVIDENCE_OUTSTANDING` | WARNING | `PROGRESS` invoice and no progress update or evidence recorded yet | — |
| | `INVOICE_DOCUMENT_MISSING` | WARNING | No `invoiceDocumentId` | Attach the original invoice |
| Allocation mismatch | `ALLOCATION_MISMATCH` | BLOCKING | `invoice.financialFundId ≠ commitment.financialFundId`, or `expenseAccountId ≠ MR.expenseAccountId` (or the budget line's account), or the MR allocation changed since the commitment (`MR.financialBudgetLineId ≠ commitment.financialBudgetLineId`) | Invoice must post to the work order's allocation |
| | `COMMITMENT_OUT_OF_SYNC` | BLOCKING | Live lifecycle WO: `commitment.committedAmount ≠ authorisedBasisTotal` | Refer to support. Never auto-fixed. |
| | `ACCOUNTING_PERIOD_CLOSED` | BLOCKING | No `OPEN` period covers `invoiceDate` | Reopen the period (`financials.approve`) or re-date per accounting policy |
| | `INVOICE_DATE_OUTSIDE_COMMITMENT_YEAR` | WARNING | The budget line's financial year does not cover `invoiceDate` | Actual will fall in another financial year (accountant confirmation, §26) |
| Cancelled WO | `CANCELLED_WITHOUT_RETAINED_OBLIGATION` | BLOCKING | WO `CANCELLED` and (no commitment, or commitment not `OPEN`, or outstanding = 0) and no obligation exception | Record an obligation exception (§15) |
| | `EXCEEDS_RETAINED_OBLIGATION` | BLOCKING | WO `CANCELLED`, `basisAmount > outstanding` | Same |
| | `INVOICE_KIND_INVALID` | BLOCKING | `DEPOSIT` on a cancelled WO, or `CANCELLATION_CHARGE` on a live WO, or a second approved `FINAL` | Change the invoice kind |
| Deposits | `DEPOSIT_NOT_PERMITTED` | BLOCKING | `DEPOSIT` and the completion policy `depositInvoicesPermitted = false` | — |

`summary` is the authorised expenditure summary (§10.3), including `currentInvoice` and
`remainingAfter`. Each `explanation` is deterministic template text built from the numbers, so
explanations need no AI.

**Adjusted (B3a):**
- Rules fed by AI extraction (`ABN_MISMATCH` invoice ABN, `WORK_ORDER_REFERENCE_MISMATCH`,
  `UNAUTHORISED_ADDITIONAL_CHARGES`, `GST_ARITHMETIC_MISMATCH` extracted figures) read the
  invoice document's *accepted* `WorkOrderInvoiceExtractedField` rows by the flat field paths
  `workOrderReference`, `supplierAbn`, `subtotal`, `gstAmount`, `totalAmount` and `lineItems`
  (an array of `{ description, amount, outsideAuthorisedScope, variationId }`). B3b's extraction
  must write those paths; `evaluateInvoiceMatch(..., { overrides: { extracted } })` takes the same
  shape. With no accepted extraction those rules simply do not fire.
- A `GST_EXCLUSIVE` commitment that was corrected through `VALUATION_BASIS_CORRECTION`
  (ADR-035 §5) where the governing quotation has no ex-GST breakout uses the commitment's
  `committedAmount` as the authorised basis, and `COMMITMENT_OUT_OF_SYNC` is not raised for it:
  the correction itself is the audited statement of the ex-GST authorised total.
- `COMMITMENT_VALUATION_BASIS_MISMATCH` is evaluated only once the scheme's GST status is declared;
  while it is `NOT_DECLARED`, `GST_REGISTRATION_NOT_DECLARED` is the (single) blocking finding.
- `DUPLICATE_INVOICE_NUMBER` ignores `VOID` and `REVERSED` invoices, so a replacement invoice may
  reuse the number of a reversed one (§14). The staff create/link API refuses the duplicate
  outright with 409 `DUPLICATE_INVOICE_NUMBER`; the finding remains for invoices that collide later.
- The staff SUPPLIER_INVOICE upload (`POST /work-orders/:id/attachments`) refuses a document whose
  SHA-256 equals an ACTIVE invoice document in the organisation that is in use (linked to a
  non-VOID invoice, part of a non-REJECTED submission, or an unattached staff upload) with 409
  `DUPLICATE_INVOICE_DOCUMENT` (`details.duplicateAttachmentId`) and deletes the uploaded object.

---

## 10. Invoice intake and API shapes (client §5, §6)

### 10.1 Channels

| Channel | Route | Notes |
|---|---|---|
| Staff entry | `POST /work-orders/:id/invoices` | Creates a `DRAFT` `SupplierInvoice` through `SupplierInvoiceService.createWithinTransaction`, which is the existing create body extracted, plus a `WorkOrderInvoiceMatch` (`STAFF_ENTRY`). |
| From a contractor submission | same route with `fromSubmissionId` | Defaults come from the submission's declared values. The submission moves to `CONVERTED`. The match records `intakeChannel CONTRACTOR_SUBMISSION`, `submissionId` and `invoiceDocumentId` (provenance). |
| Link an existing invoice | `POST /work-orders/:id/invoices/link { supplierInvoiceId, invoiceKind, declaredCurrencyCode, invoiceDocumentId? }` | **`DRAFT` invoices only** (409 `INVOICE_NOT_DRAFT`). An approved invoice already recognised actual without consumption: the remedy is reversal and re-entry. Fund and account must match the work order allocation, else 422 `ALLOCATION_MISMATCH`. |

**Create body.** `{ supplierId, invoiceNumber, invoiceDate, dueDate, amount, gstAmount,
declaredCurrencyCode, invoiceKind, description?, invoiceDocumentId?, fromSubmissionId? }`.
`financialFundId` and `expenseAccountId` are **taken from the maintenance request allocation**
and are not client-supplied. For a work order without an allocation (financial configuration not
`ACTIVE`), they are required in the body and validated as before.

**Duplicates at create.** `DUPLICATE_INVOICE_NUMBER` and `DUPLICATE_INVOICE_DOCUMENT` are
refused with 409 at create or link time as well as in matching.

**Capability.** `financials.manage`, plus `work_orders.view` on the work order's property.

### 10.2 Editing, unlinking, rejecting

- `PATCH /work-orders/:id/invoices/:invoiceId` (`financials.manage`) edits a `DRAFT` invoice's
  fields: number, dates, amount, GST, kind, currency, document and description. Matching is
  re-run.
- `POST …/:invoiceId/unlink { reason }` (`financials.manage`, `DRAFT` only) sets the invoice to
  **`VOID`** and the match to `UNLINKED`, in one transaction. A previously linked invoice can
  therefore never be approved through the generic path.
- `POST …/:invoiceId/reject { reason }` (`financials.manage`) sets the invoice to `VOID` and the
  match to `REJECTED`. A source submission moves to `REJECTED` and the contractor is emailed the
  reason.

### 10.3 Read models

`GET /work-orders/:id/invoices` requires `work_orders.view` + `financials.view`:

```json
{
  "summary": {
    "currencyCode": "AUD",
    "gstRegistrationStatus": "REGISTERED|NOT_REGISTERED|NOT_DECLARED",
    "valuationBasis": "GST_INCLUSIVE|GST_EXCLUSIVE|null",
    "originalQuotation": { "gross": "8000.00", "exclGst": "7272.73|null", "gst": "727.27|null" },
    "approvedVariations": { "gross": "2000.00", "exclGst": "…|null", "count": 1 },
    "pendingVariations":  { "gross": "0.00", "exclGst": "…|null", "count": 0 },
    "authorisedTotal":    { "gross": "10000.00", "basis": "10000.00" },
    "previouslyApproved": { "gross": "4000.00", "basis": "4000.00", "count": 1 },
    "remainingAuthority": { "basis": "6000.00" },
    "commitment": { "id": "…", "status": "OPEN", "valuationBasis": "GST_INCLUSIVE",
                    "committed": "10000.00", "consumed": "4000.00", "released": "0.00", "outstanding": "6000.00" },
    "cancellation": { "retainedAmount": "…", "releasedAmount": "…", "retainedOutstanding": "…" } ,
    "budgetLine": { "planned": "…", "actual": "…", "outstandingCommitments": "…", "available": "…" }
  },
  "invoices": [ {
    "invoice": "<SupplierInvoiceView + gstTreatment, recognisedExpenseAmount, reversal fields>",
    "match": { "id": "…", "invoiceKind": "PROGRESS", "intakeChannel": "…", "status": "DRAFT",
               "declaredCurrencyCode": "AUD", "invoiceDocumentId": "…|null",
               "lastEvaluation": { "status": "…", "findings": [] },
               "approvedBasisAmount": "…|null", "acknowledgedWarnings": [] }
  } ],
  "pendingSubmissions": [ { "id": "…", "declaredInvoiceNumber": "…", "declaredTotalAmount": "…", "createdAt": "…" } ]
}
```

Notes on the summary:

- `cancellation` is null unless the work order is cancelled.
- `budgetLine` is null when there is no line. It uses `BudgetAvailabilityService` unchanged.
- The summary is always computed from `getCommercialSummary(client)`, extended (§13.3). No amount
  is stored on the match except the write-once approval snapshot.

`GET /work-orders/:id/invoices/:invoiceId/match` returns a fresh evaluation, including `summary`
with `currentInvoice` and `remainingAfter`.

`SupplierInvoiceView` (generic accounts payable) gains `workOrder: { id, publicReference } | null`,
`gstTreatment`, `recognisedExpenseAmount`, `reversedAt` and `reversalReason`. `status` gains
`REVERSED`.

---

## 11. Atomic approval (client §8)

`WorkOrderInvoiceService.approve(organisationId, auth, workOrderId, invoiceId, { acknowledgedWarningCodes: string[], acknowledgementNote?: string }, idempotencyKey?: string)`

The route is `POST /work-orders/:id/invoices/:invoiceId/approve` (`financials.approve`), with an
`Idempotency-Key` header that is recommended and that the UI always sends. The work is one
`prisma.$transaction`:

1. `lockWorkOrder` and re-read it (status, contractor, property, `maintenanceRequestId`). If the
   organisation does not match, return 404.
2. Lock the invoice and re-read it, and read the match.
   - The match must exist with this `workOrderId`, else 404.
   - If `invoice.status ≠ DRAFT`:
     - when `idempotencyKey` equals `match.approvalIdempotencyKey`, return the stored result (200
       replay, nothing written);
     - otherwise return 409 `INVOICE_ALREADY_APPROVED` (or `INVOICE_NOT_DRAFT`).
3. Read the commitment by `workOrderId`. If it exists, lock it and re-read it.
4. Lock `financial_configurations` for the property.
5. Run `evaluateInvoiceMatch(tx, …)` on fresh reads under these locks. This revalidates the
   period, allocation, currency, GST status, authority and duplicates.
   - Any `BLOCKING` finding returns 409 `INVOICE_MATCH_BLOCKED` with `details.findings`.
   - Any warning not in `acknowledgedWarningCodes` returns 409 `MATCH_WARNINGS_NOT_ACKNOWLEDGED`
     with `details.unacknowledged`.
6. `gst = resolveGstTreatment(tx, propertyId, invoiceDate, invoice.gstAmount)` (ADR-035 §3).
   `basisAmount` = `recognisedExpenseAmount`.
7. `journal = supplierInvoices.postApprovalWithinTransaction(tx, organisationId, actorUserId, invoice, gst)`.
   This is the **existing** `approve()` posting body, extracted and extended only by the
   `NOT_RECOVERABLE`/`NO_GST` branch. It keeps `sourceType 'SUPPLIER_INVOICE'`,
   `sourceId invoice.id` and version 1.
8. Assert that the journal's expense-account debit equals `basisAmount` and that
   Σ debits = `totalAmount`. Otherwise throw, which rolls back everything.
9. If a commitment exists, call
   `purchaseCommitments.consumeForInvoiceWithinTransaction(tx, organisationId, commitment.id, basisAmount, invoice.id, actorUserId)`:
   - lock-then-read;
   - idempotent on `(SUPPLIER_INVOICE, invoiceId, 1)`;
   - requires `OPEN` and `amount ≤ outstanding`;
   - a **lifecycle** commitment is not closed at zero.

   A work order without a commitment records `consumption: NOT_APPLICABLE` in the snapshot.
10. Update the invoice: `APPROVED`, `approvedByUserId`, `approvedAt`, `journalEntryId`,
    `gstTreatment`, `recognisedExpenseAmount`.
11. Update the match (write-once fields): `APPROVED`, `approvalIdempotencyKey`, `approvedAt/By`,
    `approvedBasisAmount`, `approvedValuationBasis`, `commitmentConsumptionEventId`,
    `acknowledgedWarnings` (code + message), `acknowledgementNote`, and `approvalSnapshot`
    (summary before and after, findings, gst, journal id and public reference).
12. Record activity: `SUPPLIER_INVOICE_APPROVED` (existing, on SupplierInvoice) and
    `WORK_ORDER_INVOICE_APPROVED` (on WorkOrder, metadata `{ invoiceId, journalEntryId,
    commitmentEventId, basisAmount }`). Send in-app notifications (§20).
13. `invalidateFinancialApprovalForProperty(tx, propertyId)` (existing).

Derived closeout information (client §8 step 7) is not stored; it is recomputed from these rows.

**Generic route.** `POST /properties/:propertyId/financials/accounts-payable/invoices/:invoiceId/approve`
(unchanged capability) accepts an optional `{ acknowledgedWarningCodes }` body. It delegates as in
§7.2. Unlinked invoices follow today's code path plus the invoice row lock (D6) and the ADR-035
GST treatment.

**AI.** No AI service, job or tool calls any step of this method (§17.3).

**Adjusted (B3a):**
- `POST /work-orders/:id/invoices/:invoiceId/approve` returns **201** on the approving call and
  **200** with `replayed: true` when the same `Idempotency-Key` is replayed. A different (or no) key
  on an approved invoice is 409 `INVOICE_ALREADY_APPROVED`; a key already used for another invoice
  is 409 `IDEMPOTENCY_KEY_REUSED`. The generic AP approve keeps its 201 and accepts the same header.
- The two dev faults are wired: `supplier-invoice-posting` throws inside
  `SupplierInvoiceService.postApprovalWithinTransaction`; `commitment-consumption` throws after the
  journal is written and before `consumeForInvoiceWithinTransaction`. Both roll the whole
  transaction back (proved by tests that let the real write happen and then throw).
- After posting, `assertApprovalJournalReconciles` checks the journal's expense debit equals the
  basis amount and its total debit equals the invoice total; a mismatch is a 500
  `APPROVAL_JOURNAL_MISMATCH` and rolls back (defence in depth; never expected).
- The generic `POST .../accounts-payable/invoices/:id/void` refuses a work-order-linked invoice
  (409 `INVOICE_LINK_CHANGED`, "unlink or reject it from the work order instead"), so a linked
  invoice can never be voided without its match being closed.

---

## 12. Payments (client §10)

- The existing `record` and `createAllocation` are reused unchanged in contract, with the D2 lock
  fix.
- The work order UI calls `POST /properties/:pid/financials/accounts-payable/payments` with
  `allocations: [{ supplierInvoiceId, amount }]`. Partial payments are multiple allocations, and
  the status moves `APPROVED → PART_PAID → PAID` (existing `updateInvoiceStatus`).
- Payment never posts expense and never touches commitments.
- `REVERSED` invoices refuse allocation (409, alongside the existing `VOID`/`DRAFT` guards).
- Allocation reversal is the existing `POST …/payment-allocations/:allocationId/reverse`.

---

## 13. Financial treatment (client §9)

### 13.1 GST registration

See ADR-035. The routes are:

- `GET /properties/:propertyId/financials/gst-registration` (`financials.view`) returns
  `{ currentStatus, periods[] }`;
- `POST` with `{ status, effectiveFrom, reason? }` (`financials.approve`). It closes the open
  period's `effectiveTo` at `effectiveFrom − 1 day`. It returns 409 `GST_REGISTRATION_BACKDATED`
  when `effectiveFrom ≤` the latest invoice date of any `APPROVED`/`PART_PAID`/`PAID`/`REVERSED`
  `CREATED` invoice on the property, and 409 `GST_REGISTRATION_OVERLAP` when it does not start
  after the start of the open period.

`resolveGstStatus(client, propertyId, date)` returns `REGISTERED`, `NOT_REGISTERED` or
`NOT_DECLARED`.

### 13.2 Posting matrix

Postings follow ADR-035 §3. Liability, expense and GST always reconcile:
`totalAmount (AP) = recognisedExpenseAmount + (RECOVERABLE ? gstAmount : 0)`.

### 13.3 Commercial summary extension (single source of authority)

`getCommercialSummary(organisationId, workOrderId, client)` keeps its fields and adds:

- `originalAmountExclGst`: the governing quote's `amountExclGst`, or null;
- `approvedVariationsExclGst`: null if any approved variation lacks a breakout;
- `authorisedTotalExclGst`: null if either part is null;
- `pendingVariationsExclGst`;
- `basisAuthorisedTotal(basis)`: a helper that throws `GST_BREAKOUT` for `GST_EXCLUSIVE` when the
  ex-GST total is null.

The commercial summary still returns JS numbers for its existing fields, an existing contract
kept unchanged. All M7 arithmetic re-derives Decimals from the rows. The helper returns
`Prisma.Decimal`.

**Adjusted (B1):** the governing quote is resolved exactly as `WorkOrdersService` does at issuance
(the newest quote on the work order that is not `REJECTED`/`EXPIRED` — `selectedQuoteId` is only set
by the RFQ award flow), and its `amountExclGst` is used only while that quote's gross `amount` still
equals `workOrder.estimatedCost`. A pre-issuance `PATCH /cost` that changed the figure makes the
breakout describe a different amount, so it is treated as missing (`GST_BREAKOUT`). The ex-GST
fields are strings (`toFixed(2)`) or null. `basisAuthorisedTotal` throws 422
`FINANCIAL_ALLOCATION_INCOMPLETE` with `details.missing = ['GST_BREAKOUT']`.

### 13.4 Issuance and variation changes

- **Issuance** (`issueWorkOrder`). The basis comes from `resolveGstStatus(issuanceDate)`:
  `REGISTERED` gives `GST_EXCLUSIVE`, and anything else gives `GST_INCLUSIVE`, which is M6
  behaviour.
  - The commitment amount is `basisAuthorisedTotal(basis)`.
  - For `GST_EXCLUSIVE`, the allocation checklist gains `GST_BREAKOUT`.
  - The preview shows `gstRegistrationStatus` and `valuationBasis`, plus a warning
    `GST_REGISTRATION_NOT_DECLARED` (informational).
  - The §20.5 assertion compares `committedAmount` to the basis total.
- **Variations.**
  - `createVariationSchema` accepts `amountDeltaExclGst` and `gstAmountDelta`, which must sum to
    `amountDelta` exactly.
  - When the work order's commitment is `GST_EXCLUSIVE`, or the property status today is
    `REGISTERED`, the breakout is required (422 `VARIATION_GST_BREAKOUT_REQUIRED`).
  - `recordAuthorised` adjusts the commitment by the delta on the commitment's basis.
  - Variations are refused after closeout (409 `WORK_ORDER_FINANCIALLY_CLOSED`).
- **Cost freeze (D4).** `PATCH /cost` refuses `estimatedCost` when the status is `ISSUED` or later,
  or `CANCELLED` (409 `AUTHORISED_AMOUNT_FROZEN`). It refuses `actualCost` when a commitment or a
  linked invoice exists (409 `ACTUAL_COST_DERIVED`).

**Adjusted (B1):**
- Legacy reconciliation at issuance (a pre-M6 manual commitment) reconciles to the basis total and
  also sets the commitment's `valuationBasis` to the issuance basis when it differs; the
  reconciliation reason records the GST-exclusive valuation.
- A WaslSign variation callback (`handleWaslSignCallback`) that finalises a variation without a GST
  breakout against a `GST_EXCLUSIVE` commitment fails with 422 `VARIATION_GST_BREAKOUT_REQUIRED`
  (the breakout is required at creation, so this only affects variations created before the
  scheme's commitment became `GST_EXCLUSIVE`).
- Cost freeze also refuses any cost change once a financial closeout exists (409
  `WORK_ORDER_FINANCIALLY_CLOSED`), checked first under the work-order lock.

### 13.5 Basis correction

`POST /work-orders/:id/commitment/valuation-basis-correction { authorisedTotalExclGst, reason }`
(`financials.approve`). Lock order: WO → commitment → config. The rules are in ADR-035 §5. It
returns 409 `VALUATION_BASIS_CORRECTION_NOT_POSSIBLE` when `consumedAmount > 0` or the basis is
already `GST_EXCLUSIVE`, and 422 when the value falls outside `[floor(gross/1.1), gross]`.

### 13.6 Invariants preserved

- Commitments never post journals.
- Payment does not post expense.
- Closed periods are refused by the posting engine (unchanged).
- Fund segregation: the invoice fund must equal the commitment fund (`ALLOCATION_MISMATCH`), and
  the posting is per-fund balanced (unchanged).
- Financial year: actual is taken from the invoice date. A cross-year invoice raises a warning
  (§9).

---

## 14. Credits and reversals (client §10)

- **Generic** `POST /properties/:pid/financials/accounts-payable/invoices/:invoiceId/reverse
  { reason, effectiveDate? }` (`financials.approve`).
  - It refuses `DRAFT`/`VOID`/`REVERSED` (409 `INVOICE_NOT_REVERSIBLE`), and refuses an invoice
    with any `APPLIED` allocation (409 `INVOICE_HAS_PAYMENTS`; reverse the allocations first).
  - `MIGRATED_OPENING_BALANCE` invoices are refused (409; out of scope).
  - It calls `ledger.reverseWithinTransaction(tx, …, journalId, { reason, effectiveDate },
    { allowLevySourced: true })`, the existing subledger escape hatch. The parameter name is
    historical; renaming it is out of scope.
  - It sets `REVERSED` and the reversal fields, with activity `SUPPLIER_INVOICE_REVERSED`.
  - A work-order-linked invoice delegates to the work order path below.
- **Work order** `POST /work-orders/:id/invoices/:invoiceId/reverse { reason, effectiveDate? }`
  (`financials.approve`). Lock order: WO → invoice → commitment → config. It performs the generic
  reversal, then:
  - **before closeout:** `purchaseCommitments.reverseInvoiceConsumptionWithinTransaction(tx, …,
    invoiceId)` writes `CONSUMPTION_REVERSED` (+`approvedBasisAmount`,
    `'SUPPLIER_INVOICE_REVERSAL'`, invoiceId, v1; idempotent) and decrements `consumedAmount`.
    The match is set to `REVERSED` with `consumptionRestored = true`;
  - **after closeout:** there is no commitment change. The match is set to `REVERSED` with
    `consumptionRestored = false`, and `postCloseoutAdjustments` becomes true (§3.3).
- **Subledger guard (D3).** `'SUPPLIER_INVOICE'` and `'SUPPLIER_PAYMENT_ALLOCATION'` are added to
  `SUBLEDGER_SOURCE_TYPES`.
- **Double counting.**
  - Actual is reduced exactly once, by the reversal journal.
  - The consumption is reversed at most once (unique event).
  - Approved totals exclude `REVERSED` matches.
  - A replacement invoice is a new invoice with its own id and its own idempotency keys.
  - Partial payments are distinct allocations.
- **Credit notes** are handled as reversal plus a replacement invoice (ADR-036 §4). The UI labels
  the reverse action "Reverse / credit in full".

**Adjusted (B3a):** both reverse routes (`POST /work-orders/:id/invoices/:invoiceId/reverse` and the
generic `POST .../accounts-payable/invoices/:invoiceId/reverse`) return **200**. The work order route
returns `{ invoice, match, summary }`; the generic route returns the supplier invoice view and
delegates to the work order path for a linked invoice. A paid invoice is refused with 409
`INVOICE_HAS_PAYMENTS` (`details.appliedAllocations` = count of APPLIED allocations); a non-approved
or opening-position invoice with 409 `INVOICE_NOT_REVERSIBLE`. The generic ledger journal reversal
already refuses `SUPPLIER_INVOICE` journals (subledger guard), so the AP route is the only path.

---

## 15. Cancelled work orders and retained obligations (client §11)

Worked example: authorised 10,000; assessment retained 3,500, released 6,500 (M6).

1. An invoice of 3,000 (`CANCELLATION_CHARGE` or `RETAINED_OBLIGATION`) gives remaining =
   commitment outstanding = 3,500, so it is matched. Approval consumes 3,000 atomically and the
   outstanding becomes 500.
2. The commitment stays `OPEN` with 500. Nothing auto-releases.
3. The final release goes through financial closeout (§16): the manager confirms no further
   obligations, 500 is released (`WORK_ORDER_FINANCIAL_CLOSEOUT`) and the commitment is `CLOSED`.
   The work order stays `CANCELLED` permanently.
4. An invoice of 4,000 instead gives `EXCEEDS_RETAINED_OBLIGATION`. The remedy is
   `POST /work-orders/:id/obligation-exceptions { supplierInvoiceId, reason,
   expectedAdditionalAmount, overrideReason? }`, which requires `financials.approve` +
   `work_orders.issue`. Lock order: WO → invoice → commitment → config.
   - The amount is computed by the server as `basisAmount − outstanding`. A mismatch with
     `expectedAdditionalAmount` returns 409 `OBLIGATION_EXCEPTION_AMOUNT_CHANGED`.
   - The exception is refused when the work order is not `CANCELLED`, is financially closed, the
     invoice is not a `DRAFT` linked to it, or the commitment is `CANCELLED`
     (`OBLIGATION_EXCEPTION_NOT_APPLICABLE`).
   - When the commitment is `CLOSED`, it writes `REOPENED` and sets `OPEN`.
   - It writes `ADJUSTED` (+amount, `'OBLIGATION_EXCEPTION'`, exception id) and runs the M2
     over-budget gate (`authorizeAgainstBudget`/`decideOverBudget`; RESTRICT requires
     `overrideReason` + `financials.approve`, which the actor already holds).
   - It inserts the `WorkOrderObligationException` and records activity.

   The invoice is then approved normally.
5. Released amounts can never be consumed, because outstanding excludes `releasedAmount` by
   construction.

**Adjusted (B3a):** an obligation exception on a financially closed work order is refused with
409 `WORK_ORDER_FINANCIALLY_CLOSED`; on a live work order, a non-DRAFT invoice, a shortfall ≤ 0, an
invoice whose GST cannot be valued (`NOT_DECLARED` with GST) or whose treatment mismatches the
commitment basis, it is 409 `OBLIGATION_EXCEPTION_NOT_APPLICABLE`. The confirmed
`expectedAdditionalAmount` must equal the server-computed shortfall or the call is 409
`OBLIGATION_EXCEPTION_AMOUNT_CHANGED` with `details.amount`. A `FINAL` invoice on a cancelled work
order is blocked by `COMPLETION_NOT_ACCEPTED` exactly as §9 states, so invoices against retained
obligations use `CANCELLATION_CHARGE` or `RETAINED_OBLIGATION`.

---

## 16. Financial closeout (client §12)

`GET /work-orders/:id/financial-closeout` (`work_orders.view` + `financials.view`) returns
`{ applicable, checks: [{ code, satisfied, message, data }], releasableAmount, canClose }`.

`POST /work-orders/:id/financial-closeout { noFurtherObligationsConfirmed: true,
noFurtherInvoicesExpected: true, expectedReleaseAmount, notes? }` needs `financials.manage` **and**
`financials.approve`. Otherwise it returns 403 `CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL`, the same
authority as an M6 release.

**Transaction.** Lock order is WO → commitment. Under the locks, re-check every item:

| Check code | Rule |
|---|---|
| `COMPLETION_ACCEPTED` | Live WO: status `COMPLETED`. Cancelled WO: assessment exists or no commitment. |
| `EVIDENCE_SATISFIED` | Live WO: every applicable mandatory requirement satisfied or excepted (re-evaluated) |
| `NO_DRAFT_INVOICES` | No `DRAFT` linked invoices (no unresolved discrepancies) |
| `NO_UNPROCESSED_INVOICE_SUBMISSIONS` | No `RECEIVED` invoice submissions |
| `NO_PENDING_VARIATIONS` | No `PENDING_APPROVAL` variations |
| `OBLIGATIONS_CONFIRMED` | Both confirmation booleans are true |
| `RELEASE_AMOUNT_CURRENT` | `expectedReleaseAmount` equals the outstanding under the lock, else 409 `CLOSEOUT_RELEASE_AMOUNT_CHANGED` |

- Any failed check returns 422 `FINANCIAL_CLOSEOUT_BLOCKED` with `details.checks`.
- An existing closeout returns 409 `CLOSEOUT_ALREADY_RECORDED`.
- A work order with no commitment and no linked invoices returns 409 `CLOSEOUT_NOT_APPLICABLE`.

**Effects.**

1. If outstanding > 0, call `releaseCommitmentWithinTransaction(…, { amount: outstanding,
   reason }, { source: { sourceType: 'WORK_ORDER_FINANCIAL_CLOSEOUT', sourceId: closeoutId } })`.
   The closeout id is pre-generated.
2. Set the commitment `CLOSED` (new `closeLifecycleCommitmentWithinTransaction`).
3. Insert the `WorkOrderFinancialCloseout` with `checklistSnapshot`.
4. Revoke every submission token.
5. Record activity `WORK_ORDER_FINANCIAL_CLOSEOUT` and `PURCHASE_COMMITMENT_RELEASED` (existing),
   and notify.

**Freeze after closeout** (409 `WORK_ORDER_FINANCIALLY_CLOSED`) applies to: invoice create, link
and edit; obligation exceptions; variation create; cost edits; contractor change; evidence
registration; submission links; and acceptance changes. Payments and reversals remain possible
(§14). Closeout never modifies any journal.

**No automatic release** happens on `COMPLETED`, on invoice receipt or approval, or on payment.

**Adjusted (B3b):**

- The POST route gate is `work_orders.view` (keeps the uniform 404 for another organisation);
  `financials.manage` + `financials.approve` is checked first in the service, so PM/FM/committee
  get 403 `CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL` rather than a generic 403.
- The release and the `CLOSED` status are one call: `closeLifecycleCommitmentWithinTransaction`
  (M6) releases the outstanding (source `WORK_ORDER_FINANCIAL_CLOSEOUT`/closeout id) and closes.
  A `CANCELLED` commitment is not touched.
- `GET` also returns `alreadyClosed`, `closeout` (the recorded row or null), `commitment`,
  `requiredConfirmations` and `viewer.canRecordCloseout`. It reports the structural checks only;
  `OBLIGATIONS_CONFIRMED` and `RELEASE_AMOUNT_CURRENT` depend on the POST body and are evaluated
  there (stale amount: 409 with `details.expectedReleaseAmount` / `currentReleaseAmount`).
- `POST` returns `{ closeout, financialStatus }`. The financial-status read
  (`GET /work-orders/:id/financial-status`, `work-order-financial-status.ts`) also returns
  `workOrderStatus`, `totals { approvedGross, paid, outstandingLiability }`, `invoiceCounts`,
  `commitment`, `closeout`, `postCloseoutAdjustments` and `financiallyClosed` beside
  `financialStage`/`paymentStatus`. It is derived on every read; nothing is stored.

---

## 17. AI-assisted invoice extraction (client §7)

### 17.1 Reuse map

| Concern | Reused | New |
|---|---|---|
| Provider/OCR | `PdfOcrExtractionProvider`, `interpretDocument` (`quote-extraction-worker.ts:1-12`) | `invoiceAiInterpreterContract`: Zod schema + prompt hints, beside `quote-extraction.contract.ts` |
| ABN | `findAbnCandidates` on raw text (deterministic, pre-redaction) | — |
| Redaction / privacy | Same `interpretDocument` path (the AI prompt only sees redacted text) | — |
| Enablement | `AI_ENABLED`; organisation AI settings as used by quote extraction | — |
| Budget | AiAuditEvent-counted pattern (`quote-extraction.budget.ts`) | `INVOICE_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT` (default 2) and `…_PER_WORK_ORDER` (default 10) |
| Job runner | `ProcessingJob` + `onboarding-job-scheduler.ts` registration | `WORK_ORDER_INVOICE_EXTRACTION` handler, idempotency `wo-invoice-extraction:<attachmentId>:<requestedAtMs>`, maxAttempts 3, `onFinalFailure` sets `FAILED` and records activity |
| Review model | `ContractorQuoteExtraction`/`Field`/`Correction` shape and `isFieldReviewed` rule | `WorkOrderInvoiceExtraction`/`Field`/`Correction` tables |
| Review UI | `QuoteExtractionReviewPanel.tsx` field rows, confidence and evidence display | Shared presentational pieces extracted (§24) |

**Fields:** `invoiceNumber`, `invoiceDate`, `dueDate`, `paymentTerms`, `supplierName`,
`supplierAbn` (deterministic), `workOrderReference`, `lineItems[{ description, quantity?,
amountExclGst?, gstAmount?, amount? }]`, `subtotal`, `gstAmount`, `totalAmount` and
`currencyCode`. Each field keeps `confidence`, `sourcePage` and `evidence`. Bank details are
**never** extracted.

### 17.2 Routes (`financials.manage`; reads need `financials.view`)

- `POST /work-orders/:id/invoice-documents/:attachmentId/extraction` (request). It returns 409
  when an extraction is in progress or already reviewed (the quote rule).
  - **When AI is off** (`isAiPlatformAvailable()` from `ai/providers/provider-factory.ts:19`, or
    the organisation's `aiEnabled` is false), the route behaves exactly as quote extraction does
    in the same state. If quote extraction degrades to OCR-only, so does this route. If it
    refuses, this route refuses with 503 `AI_UNAVAILABLE`.
  - The manual path is unaffected either way.
- `GET …/extraction`
- `PATCH …/extraction/fields/:fieldId { value, reason? }` (correct)
- `POST …/extraction/fields/:fieldId/accept`
- `POST /work-orders/:id/invoices/:invoiceId/apply-extraction { extractionId }` copies the
  **accepted or corrected** values into the `DRAFT` invoice (only fields the human accepted). It
  sets line items as match input and re-runs matching. It is refused when the invoice is not
  `DRAFT`.
- **Suggested match:** `GET …/match` already returns the deterministic findings. The extraction
  view returns `suggestedMatch`, which is the same evaluation run on the extracted values. Its
  explanations are template text.

### 17.3 Guarantees (by construction, each with a test)

AI never approves invoices, authorises expenditure, changes supplier banking details, creates
ledger entries, consumes or releases commitments, or initiates payments.

- The extraction worker imports only the extraction repository functions.
- No AI tool in `src/modules/ai/` is registered for any accounts payable, commitment, payment or
  M7 mutation.
- `apply-extraction` and every financial action require an authenticated human holding the
  route capability.

A static test asserts that the AI tool registry has no tool whose handler imports
`supplier-invoices`, `supplier-payments`, `purchase-commitment` or `work-order-invoices`.

**AI disabled** (`AI_ENABLED=false`): intake, matching, approval and closeout are fully
functional. The UI hides the "Extract with AI" action and shows "AI extraction unavailable".

**Adjusted (B3b):**

- Availability uses `AiService.getAvailability` (platform `AI_ENABLED`, organisation `aiEnabled`,
  caller `ai.use`). Platform or organisation off → 503 `AI_UNAVAILABLE` with `details.reason`;
  a caller without `ai.use` → 403 (as quote extraction). The gate runs after the work order and
  document are proven to belong to the caller's organisation (another organisation gets 404).
  Nothing is enqueued when refused.
- `GET …/extraction` is keyed by the attachment and returns `{ attachmentId, invoiceId,
  extraction | null, suggestedMatch | null, aiAvailable, aiUnavailableReason }`, so the UI can
  render the "unavailable" state without a second call.
- Line items are stored as one `lineItems` field (an array value with per-item `pageNumber`), not
  one field row per item; it is review evidence only and is not copied by `apply-extraction`.
- `supplierAbn` comes from `findAbnCandidates` on the raw OCR text (the M5 `extractAbnFields`
  helper, now exported with a `fieldPath` parameter); more than one ABN, or no total, marks the
  extraction `REQUIRES_REVIEW`.
- The budget counts `AiAuditEvent` rows with resource type `WorkOrderAttachment`.
- A correction also marks the field accepted (the human typed the value), so it can be applied
  without a separate accept.
- `apply-extraction` copies accepted `invoiceNumber`, `invoiceDate`, `dueDate`, `subtotal` (as the
  ex-GST amount), `gstAmount` and `currencyCode` (as `declaredCurrencyCode`), plus the document
  as `invoiceDocumentId` when none is set, through the normal DRAFT edit path
  (`WorkOrderInvoicesService.update`, which re-evaluates the match). It returns the entry, the
  evaluation and `appliedFields`.
- Extraction is refused (409 `WORK_ORDER_FINANCIALLY_CLOSED`) after financial closeout.

---

## 18. Permissions and data isolation (client §15)

### 18.1 Capability model

No new capability names are introduced. Existing capabilities are composed, which keeps RBAC
admin and overrides unchanged. Each authority is distinct:

| Authority | Capability (backend-enforced) | Default holders |
|---|---|---|
| Operational completion: request feedback, record progress, review and accept completion, request changes, upload evidence | `work_orders.manage` | PM, FM, org OWNER/ADMIN |
| Evidence requirement exception | `work_orders.issue` | PM, org OWNER/ADMIN |
| Completion policy config | org role OWNER/ADMIN | — |
| Invoice intake, link, edit, reject, extraction, contractor↔supplier link, invoice submission link | `financials.manage` (+ `work_orders.manage` for links) | org OWNER/ADMIN (no property role by default) |
| Invoice approval, reversal, valuation correction, GST registration | `financials.approve` | org OWNER/ADMIN |
| Obligation exception | `financials.approve` + `work_orders.issue` | org OWNER/ADMIN |
| Financial closeout | `financials.manage` + `financials.approve` | org OWNER/ADMIN |
| Payment and allocation (existing) | `financials.approve` | org OWNER/ADMIN |
| Read the invoice section, summary, closeout readiness and financial status | `work_orders.view` + `financials.view` | PM, org OWNER/ADMIN |
| Read completion, evidence and submissions | `work_orders.view`. Operational notes need `work_orders.manage` (§18.3). Invoice-document downloads need `financials.view`. | |

Property managers by default can accept completion but cannot enter or approve invoices. This
mirrors ADR-031, and an organisation can grant `financials.manage` to PMs by override (client
confirmation §26).

### 18.2 Permission matrix (asserted in `test/integration/m7-permission-matrix.test.ts`)

Personas follow the M6 matrix (§20.9 of the M6 design), plus the contractor token. 403 means the
capability was refused; 404 means another organisation or an invalid token.

| Operation | Org owner | Org admin | PM | FM | Committee | Lot owner | Resident (reporter) | Other-scheme PM | Other org |
|---|---|---|---|---|---|---|---|---|---|
| Completion read | 200 | 200 | 200 | 200 | 200 ¹ | 403 | 403 | 403 | 404 |
| Accept completion / request changes / progress / evidence upload | 200 | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 404 |
| Requirement exception | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 404 |
| Submission link (completion) | 200 | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 404 |
| Submission link (invoice) | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Invoice list / match / closeout readiness | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 404 |
| Invoice create / link / edit / extraction | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Invoice approve / reverse | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Generic approve on a linked invoice | 200 (same rules) | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Obligation exception | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Financial closeout | 200 | 200 | 403 `CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL` | 403 | 403 | 403 | 403 | 403 | 404 |
| Cancellation-assessment read (tightened) | 200 | 200 | 200 | 403 | 403 | **403** (was 200) | 403 | 403 | 404 |
| Invoice document download | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 404 |
| Resident completion feedback (own request) | — | — | — | — | — | — | 201 | — | 404 |

¹ Committee members hold `work_orders.view`. They see the checklist and evidence list, but with
operational notes stripped (§18.3).

External token: cross-work-order, cross-contractor, cross-organisation, expired, revoked, wrong
purpose, a closed work order and a reassigned contractor all return 404 (purpose returns 403
`SUBMISSION_PURPOSE_NOT_GRANTED` only after the token is otherwise valid and verified).

### 18.3 M6 follow-up: cancellation assessment and operational notes (client §15)

- `GET /work-orders/:id/cancellation-assessment` changes from `financials.view` to
  **`work_orders.manage` + `financials.view`**. Lot owners (`financials.view` only), committee
  members and facility managers (no `financials.view`) get 403. Owner financial reporting (budgets,
  ledgers, reports) is unchanged.
- **Operational notes** are stripped from every work order and maintenance request response for
  callers without `work_orders.manage`. They are:
  - `WorkOrder.cancellationReason` and `acknowledgedMethod`;
  - submission `notes` and `reviewNotes`;
  - acceptance `notes`;
  - requirement exception `reason`;
  - evidence `rejectionReason`.

  This uses the same helper pattern as M6 `stripFinancialAllocation`.
- `WORK_ORDER_CANCELLED` activity descriptions no longer include assessment amounts from M7
  onward. The amounts remain on `PURCHASE_COMMITMENT_RELEASED`. Historical rows are hidden by the
  filter below rather than rewritten.

### 18.4 Activity visibility filter (D5)

`ActivityService.listForProperty`, `listForSpace` and `listForOrganisation` take the caller's
`AuthContext`. They exclude event types the caller is not entitled to on that property, using a
static map `ACTIVITY_EVENT_VISIBILITY: Partial<Record<ActivityEventType, Capability[]>>` (all
listed capabilities required):

| Event types | Required capabilities |
|---|---|
| `SUPPLIER_*`, `PURCHASE_COMMITMENT_*`, `FINANCIAL_JOURNAL_*`, `GST_REGISTRATION_DECLARED`, `CONTRACTOR_SUPPLIER_*` | `financials.view` |
| `WORK_ORDER_INVOICE_*`, `WORK_ORDER_OBLIGATION_EXCEPTION_APPROVED`, `WORK_ORDER_FINANCIAL_CLOSEOUT`, `WORK_ORDER_INVOICE_EXTRACTION_*` | `work_orders.view` + `financials.view` |
| `WORK_ORDER_CANCELLED` | `work_orders.manage` + `financials.view` |
| `WORK_ORDER_COMPLETION_*`, `WORK_ORDER_PROGRESS_RECORDED`, `WORK_ORDER_EVIDENCE_*`, `WORK_ORDER_REQUIREMENT_EXCEPTION_GRANTED`, `WORK_ORDER_FEEDBACK_REQUESTED`, `WORK_ORDER_SUBMISSION_LINK_REVOKED`, `WORK_ORDER_ACKNOWLEDGED`, `WORK_ORDER_DOCUMENT_ACCESSED` | `work_orders.manage` |
| Other `WORK_ORDER_*` | `work_orders.view` |
| Anything else | unchanged (route's `activity.view`) |

- For the organisation feed, the filter is applied per property:
  `OR [{ propertyId: p, eventType: { notIn: hidden(p) } }]`.
- Org OWNER/ADMIN get no filter.
- `MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED` requires `maintenance.manage`.

### 18.5 Residents and reporters

- The resident request detail returns only `workOrderStatusLabel`, `completedAt`,
  `completionFeedbackRequested` and the caller's own `completionFeedback`. It never returns
  contractor financials, invoices, payments, evidence or committee content.
- **Feedback:** `POST /maintenance-requests/:id/completion-feedback { rating: 1..5, comment? }`.
  Only the reporter may submit, once, after acceptance, when the policy has
  `requestReporterFeedback`. It is stored in `MaintenanceCompletionFeedback` and recorded as
  activity. Anyone else gets 404.

**Adjusted (B2):**

- The resident fields are `workOrderCompletedAt`, `completionFeedbackRequested` and
  `completionFeedback`. They sit alongside the existing `residentWorkOrderStatus` (the plain
  label), which is not renamed to `workOrderStatusLabel`.
- They are populated only on the caller's own report. Otherwise they are null or false.

---

## 19. API summary

All new staff routes live on `workOrdersRouter` (`resolveWorkOrderReference('id')` +
`requireCapability(..., fromWorkOrderParam('id'))`, matching the existing routes) unless noted.
Every route is added to `src/openapi/paths/*`, which the route-coverage test enforces.

| Method + path | Capability | Body → response |
|---|---|---|
| GET `/work-orders/:id/completion` | `work_orders.view` | → `{ operationalStage, requirements{policySource, items[], allMandatorySatisfied}, submissions[], attachments[], acceptance, links? }` |
| POST `/work-orders/:id/progress-updates` | `work_orders.manage` | `{notes, attachmentIds[]}` → submission |
| POST `/work-orders/:id/attachments/presign` | `work_orders.manage` (`SUPPLIER_INVOICE` kind: `financials.manage`) | `{kind, fileName, contentType, fileSize}` → `{storageKey, uploadUrl}` |
| POST `/work-orders/:id/attachments` | as above | `{kind, storageKey, fileName, contentType, fileSize, description?}` → attachment |
| GET `/work-orders/:id/attachments/:attachmentId/download` | `work_orders.view` (+ `financials.view` for `SUPPLIER_INVOICE`) | → `{url}` (60 s) |
| POST `/work-orders/:id/attachments/:attachmentId/reject` | `work_orders.manage` | `{reason}` → attachment |
| POST `/work-orders/:id/completion/submissions` | `work_orders.manage` | `{notes, completedOn, attachmentIds[]}` → submission |
| POST `/work-orders/:id/completion/submissions/:submissionId/request-changes` | `work_orders.manage` | `{reason}` → submission |
| POST `/work-orders/:id/completion/accept` | `work_orders.manage` | `{submissionId?, notes?}` → `{workOrder, acceptance, warnings[]}`. Errors: 422 `COMPLETION_REQUIREMENTS_UNSATISFIED`, 409 `COMPLETION_NOT_ALLOWED_IN_STATUS` |
| POST `/work-orders/:id/completion/requirement-exceptions` | `work_orders.issue` | `{requirementId, reason}` → exception |
| POST/GET `/work-orders/:id/submission-links`, POST `…/revoke` | §8.1 | §8.1 |
| GET `/work-orders/:id/financial-status` | `work_orders.view` + `financials.view` | §3.3 |
| GET `/work-orders/:id/invoices` | `work_orders.view` + `financials.view` | §10.3 |
| POST `/work-orders/:id/invoices` | `financials.manage` | §10.1 → `{invoice, match}` |
| POST `/work-orders/:id/invoices/link` | `financials.manage` | §10.1 |
| PATCH `/work-orders/:id/invoices/:invoiceId` | `financials.manage` | partial create body |
| POST `/work-orders/:id/invoices/:invoiceId/unlink` / `reject` | `financials.manage` | `{reason}` |
| GET `/work-orders/:id/invoices/:invoiceId/match` | `work_orders.view` + `financials.view` | evaluation |
| POST `/work-orders/:id/invoices/:invoiceId/approve` | `financials.approve` | header `Idempotency-Key`; `{acknowledgedWarningCodes[], acknowledgementNote?}` → `{invoice, match, summary}` |
| POST `/work-orders/:id/invoices/:invoiceId/reverse` | `financials.approve` | `{reason, effectiveDate?}` |
| POST `/work-orders/:id/invoice-submissions/:submissionId/reject` | `financials.manage` | `{reason}` |
| POST `/work-orders/:id/obligation-exceptions` | `financials.approve` + `work_orders.issue` | §15 |
| POST `/work-orders/:id/commitment/valuation-basis-correction` | `financials.approve` | §13.5 |
| GET/POST `/work-orders/:id/financial-closeout` | §16 | §16 |
| GET `/work-orders/:id/history` | `work_orders.view` (entries filtered, §21) | `{entries[]}` |
| Extraction routes | §17.2 | §17.2 |
| `/api/v1/work-order-submissions/:token/*` | public | §8.2 |
| GET/POST `/properties/:pid/financials/gst-registration` | `financials.view` / `financials.approve` | §13.1 |
| GET/POST `/properties/:pid/financials/accounts-payable/contractor-supplier-links`, POST `…/:linkId/end` | `financials.view` / `financials.manage` | §5 |
| POST `/properties/:pid/financials/accounts-payable/invoices/:invoiceId/reverse` | `financials.approve` | §14 |
| GET/PUT `/completion-policies/organisation`, GET/PUT/DELETE `/completion-policies/properties/:propertyId` | org OWNER/ADMIN | `{notifyReporterOnAcceptance, requestReporterFeedback, depositInvoicesPermitted, requirements[{category?, kind, minimumCount, mandatory, exceptionPolicy, description?}]}` |
| POST `/maintenance-requests/:id/completion-feedback` | reporter | `{rating, comment?}` |

Changed:

- `PATCH /work-orders/:id/status` refuses `COMPLETED`.
- `PATCH /work-orders/:id/cost` freezes as in §13.4.
- `GET /work-orders/:id/cancellation-assessment` requires `work_orders.manage` + `financials.view`.
- Generic invoice approve delegates.
- The issuance preview gains `gstRegistrationStatus`, `valuationBasis` and the `GST_BREAKOUT`
  item.
- The variation create schema gains the GST breakout.
- The activity endpoints are filtered.

**Error codes** are added to `GovernanceErrorCode` in `src/errors/AppError.ts`; the full list is in
the implementation contract. Matching finding codes (§9) travel in `details.findings` and are not
HTTP codes.

**Adjusted (B2):**

- **Response codes.**
  - Create-style writes return 201, and replays return 200: `progress-updates`,
    `completion/submissions`, `attachments`, `submission-links`, `requirement-exceptions`, the
    public `progress`/`completion`/`invoices`, and `attachments`.
  - `DELETE /completion-policies/properties/:propertyId` returns 204.
- **Generic status `PATCH`.** It refuses `COMPLETED` with 409 `COMPLETION_ACCEPTANCE_REQUIRED`.
  `VALID_TRANSITIONS` keeps `COMPLETED` as a target of `ISSUED`, `SCHEDULED` and `IN_PROGRESS`
  for the acceptance path only.
- **`.env.test` flags.** `.env.test` now pins `DEV_EXTERNAL_LINK_CAPTURE=false` and
  `DEV_FAULT_INJECTION=false`. Without them, `dotenv/config` backfilled the developer's
  `.env` values into test runs, and env validation refused them under `NODE_ENV=test`.

---

## 20. Notifications (client §13)

All in-app notifications use the existing `notifyUser`/`notifyUsers`/`notifyOrgStaff`, written
**inside** the state-changing transaction after its status guard. A retried or replayed request
returns before the write, so each state change notifies exactly once. That is the dedup; no new
table is needed.

Emails use the existing `EmailProvider` with the `EMAIL_SEND_DISABLED`/`NODE_ENV=test` kill
switch. Status is recorded truthfully (`SENT`/`FAILED`/`SUPPRESSED`); a suppressed email is never
reported as sent.

| Event | Channel and recipients | Content rule |
|---|---|---|
| Completion feedback requested | Email to contractor (link) | No amounts |
| Contractor completion submitted | In-app: org staff (`notifyOrgStaff`) + WO creator | Includes the count of missing mandatory evidence |
| Missing completion evidence | In-app: staff, when a completion submission arrives with mandatory requirements unmet, and on a 422 acceptance attempt (actor only) | List of missing kinds |
| Changes requested | Email to contractor | Reason only |
| Invoice received (submission or staff entry) | In-app: org staff | Invoice number, total |
| Invoice discrepancy requiring action | In-app: org staff, when an intake evaluation is `BLOCKED` | Finding codes and messages |
| Invoice approved / rejected | In-app: org staff. Rejection also emails the contractor (if submitted by link). | Rejection email carries the reason only |
| Outstanding obligations | In-app: org staff, on acceptance when commitment outstanding > 0 and no invoices, and on cancellation with retained > 0 | Amount |
| WO completion | In-app `notifyUser` to the MR reporter when the policy has `notifyReporterOnAcceptance` (default true) | Existing `residentWorkOrderStatusLabel` text. **No** contractor, cost or invoice data. Feedback invitation if `requestReporterFeedback`. |
| Financial closeout | In-app: org staff | Released amount |

**Adjusted (B3b):** the cancellation retained-obligation notification (in-app, org staff, actor
excluded, retained amount) is sent from `cancelWorkOrder` when the assessment retains an amount.
The financial-closeout notification excludes the actor. Every other row was already sent by B2/B3a.

---

## 21. Audit trail and history (client §14)

`GET /work-orders/:id/history` is a **read-time merge**. It stores nothing new, so there is no
separate archive. It returns:

- `ActivityEvent` rows whose `entityId` is in the set: WO, MR, quote ids (all revisions), quote
  round, variation ids, committee request ids, commitment id, linked invoice ids, allocation ids
  for those invoices, closeout id and extraction ids. The set is gathered by id from FKs, then
  passed through the §18.4 visibility filter.
- Document references (not copies), each pointing at its existing authorised download route:
  - quote attachments;
  - issuance document versions;
  - variation attachments;
  - WO attachments (evidence and invoices, the latter only with `financials.view`).
- Ledger references, with `financials.view`: journal ids and public references from
  `SupplierInvoice.journalEntryId`, `reversalJournalEntryId` and allocation `journalEntryId`.
- `PurchaseCommitmentEvent` rows, with `financials.view`.

Entries are sorted by time. Each entry is `{ at, kind, title, description?, actor?, refs:
{ entityType, entityId, downloadPath?, journalPublicReference? } }`. Every underlying record is
already immutable (insert-only or status-flipped), and nothing in M7 deletes a row.

**Adjusted (B3b):** the response is `{ workOrderId, publicReference, viewer { financialDetails,
operationalNotes }, entries }`, and each entry also carries `eventType` (the activity or
commitment-event type). Further filtering beyond §18.4:

- Committee discussion events (submission pack, approval requested/decided/resolved/superseded)
  need `committee.view` or `maintenance.manage`.
- Unmapped activity types need `activity.view`.
- Activity descriptions (free-text notes) are returned only with `work_orders.manage`; others get
  `description: null`.
- Quote attachments need `quotes.view`.
- Quote and variation attachment references point at their existing list routes (no
  per-attachment download route exists).

Lot owners and residents have no `work_orders.view`, so they get 403. Their view stays the M6
resident status label on the maintenance request.

---

## 22. Failure recovery

| Failure | Behaviour |
|---|---|
| Any error in approval, reversal, exception, closeout or submission | One transaction rolls everything back. The client retries with the same `Idempotency-Key` (approval) or simply retries (the others are guarded by status and unique constraints). |
| Duplicate approval request | Under the WO and invoice locks the second request sees `APPROVED`: a replay with the same key returns 200, otherwise 409. The journal and event unique keys are the backstop. |
| Ledger posting fails (closed period, missing GST_RECEIVABLE profile) | The transaction rolls back and no consumption is written. Tested by fault injection. |
| Consumption fails | The journal insert rolls back. Tested by fault injection. |
| Extraction job | The runner retries (3). After that the extraction is `FAILED` with activity, and staff can re-request. Manual entry is always available. |
| Contractor email failure | `emailStatus = FAILED` is recorded. Staff revoke and issue a new link ("Resend"). The link view shows the truthful status. |
| Upload registered with a bad file | The object is deleted (`deleteObjectBestEffort`) and the request refused. |
| Presigned upload never registered | The object is orphaned and inert (never referenced). The IAM role cannot list keys, so the residual is the same as M6 §20.3 and is recorded in the M8 register (key prefix is per WO). |
| Process dies after commit, before email | The link exists with `emailStatus` null, shown as "Not sent". Staff resend. |
| Concurrent closeout and approval | Both take the WO lock. Closeout then sees the approved invoice and the reduced outstanding, and `expectedReleaseAmount` returns 409. |

---

## 23. M6 §19 follow-ups

### 23.1 Fail-closed development switches

`src/config/env.ts` gains:

```ts
DEV_EXTERNAL_LINK_CAPTURE: z.string().default('false').transform((v) => v === 'true'),
DEV_FAULT_INJECTION:       z.string().default('false').transform((v) => v === 'true'),
DEPLOYMENT_HOSTED:         z.string().default('false').transform((v) => v === 'true'),
WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS: z.coerce.number().int().min(1).max(30).default(14),
INVOICE_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT: z.coerce.number().default(2),
INVOICE_EXTRACTION_MAX_AI_CALLS_PER_WORK_ORDER: z.coerce.number().default(10),
```

**The hosted signal** is `isHostedDeployment(data)`, true when any of these holds:

- `DEPLOYMENT_HOSTED === true`;
- `COOKIE_SECURE === true`;
- any comma-separated `FRONTEND_URL` origin, or the `BACKEND_PUBLIC_URL` host, is not loopback
  (`localhost`, `127.0.0.1`, `::1`, `*.localhost`).

`superRefine` adds an issue for each enabled dev flag (so boot **exits**) when:

- `NODE_ENV !== 'development'`, with the message "`<FLAG>` may only be enabled with
  NODE_ENV=development"; or
- the deployment is hosted, with the message "`<FLAG>` must never be enabled in a hosted
  environment".

Startup logs a warning when `NODE_ENV=development` and the deployment is hosted.

**Runtime helpers** live in a new `src/lib/devSafety.ts`:

- `isDevLinkCaptureEnabled()` = `NODE_ENV === 'development' && DEV_EXTERNAL_LINK_CAPTURE`;
- `isDevFaultActive(name)` additionally requires `DEV_FAULT_INJECTION`. It is moved from
  `devFaultInjection.ts`, which re-exports it.

**Call sites.** These switch from `env.NODE_ENV === 'development'` to the helpers:

- M6 `devCapturedAccessLink` (`work-orders.service.ts:1812`);
- M6 fault injection (`issuance-document-storage.ts:53`);
- the M7 link and OTP capture;
- the M7 faults `supplier-invoice-posting` and `commitment-consumption`, which are marker files,
  thrown inside the approval transaction after the journal and before consumption, and at the
  consumption step.

**Tests** extend `test/unit/env-validation.test.ts`. Each flag is refused with `production`, with
`test`, with `development` + `DEPLOYMENT_HOSTED`, with `development` + `COOKIE_SECURE`, and with
`development` + a non-loopback `FRONTEND_URL`. Each is accepted with loopback development.

**Coordinator note.** The live dev backend needs `DEV_EXTERNAL_LINK_CAPTURE=true` (and
`DEV_FAULT_INJECTION=true` for fault demos) added to its local `.env`, followed by a **restart**,
because `tsx watch` does not reload `.env`. Without them, dev capture is off, which is the safe
default.

### 23.2 Over-budget committee approval relevance at issuance

**Today.** `work-orders.service.ts:1386-1420` accepts **any** `APPROVED` committee request for the
maintenance request whose pack's `selectedQuoteId` is the governing quote. It does not check that
the committee saw the over-budget position. A committee that approved the quote while it was
within budget therefore satisfies the "over-budget requires committee" rule after the budget
deteriorates.

**M7 rule.** Inside the same hook, under the financial configuration lock, take the
latest-decided `APPROVED` request with `pack.variationId = null` and `pack.selectedQuoteId =
governingQuote.id`. It counts only when **all** of these hold:

1. `pack.quotesSnapshot[governingQuote.id].amount` equals the quote's current `amount`. The
   committee approved these exact terms.
2. `pack.financialAllocationSnapshot.financialBudgetLineId` equals the commitment's budget line.
3. `pack.budgetAvailabilitySnapshot` is a real availability, not `noApprovedBudget` or
   `noBudgetLineAllocated`.
4. Let `packShortfall = max(0, packQuoteBasis − pack.available)` and `currentShortfall =
   authorisedBasisTotal − available(now)`. The rule requires `currentShortfall ≤ packShortfall`:
   the committee knowingly approved a shortfall at least as large as the current one.
   `packQuoteBasis` is the quote's amount on the commitment's valuation basis.

Otherwise the hook refuses with 409 **`OVER_BUDGET_COMMITTEE_APPROVAL_STALE`**. Its details are
`{ committeeRequestId, packShortfall, currentShortfall }` and its message is "resubmit the
quotation to the committee with the current budget position". The existing
`OVER_BUDGET_REQUIRES_COMMITTEE` stays for the no-approval case.

**Tests.** Four cases:

- approved within budget, now over budget → refused;
- approved knowingly over budget by 2,000, now over by 1,500 → issues;
- now over by 2,500 → refused;
- approval for a different quote revision → refused.

### 23.3 Carried into the M7/M8 acceptance register (not re-implemented)

The following are recorded in the M7 completion report's M8 readiness register:

- automatic document delivery crash window (M6 §20.4 residual);
- Stitch refinement (M6 pages and all M7 UI);
- committee-specific issuance refusal code (`COMMITTEE_APPROVAL_PENDING`, M6 §20.11);
- variation budget wording;
- cancellation modal UX (hint and "retain all");
- historical document integrity (pre-remediation null hashes);
- connection-pool test flakiness (`test-infrastructure-connection-pool-debt.md`);
- unregistered-upload orphan sweep;
- partial credit notes;
- invoice bank-detail change detection;
- `JournalLineInput` number typing.

---

## 24. UI changes (client §16)

**Stitch blocker.** The Stitch MCP server is unavailable this session. Per `CLAUDE.md`, this is
reported, and the UI below is built from existing shared components (`src/components/ui/*`:
`card`, `badge`, `button`, `form-modal`, `confirm-modal`, `tabs`, `stat-tile`, `metric-card`,
`progress-bar`, `step-indicator`, `empty-state`, `select`, `input`, `textarea`). It uses existing
tokens (purple `#662A6F`, Inter, the 5-bucket status badges) and is added to existing pages only.
The one new page reuses `ExternalPageShell`. Every screen is listed for the M8 Stitch pass.

**Status badge mapping (5 buckets):**

| Bucket | Stages |
|---|---|
| Neutral | `NOT_ISSUED`, `WORK_IN_PROGRESS`, `NOT_APPLICABLE` |
| Info | `FEEDBACK_REQUESTED`, `COMPLETION_SUBMITTED`, `AWAITING_INVOICES`, `INVOICE_REVIEW` |
| Warning | `CHANGES_REQUESTED`, `OUTSTANDING_OBLIGATIONS`, `PARTIALLY_PAID` |
| Success | `COMPLETION_ACCEPTED`, `FULLY_PAID`, `FINANCIALLY_CLOSED` |
| Danger | `CANCELLED`, blocking findings |

**`WorkOrderDetailPage.tsx` (`src/routes/operations/`).**

Phase F1 adds:

- **Work progress & completion** section (`modules/work-orders/completion/WorkOrderCompletionSection.tsx`),
  inserted after `WorkOrderIssuanceSection`. It contains:
  - the stage badge;
  - the submissions timeline;
  - "Request feedback" (link modal with purposes, message and expiry; shows email status);
  - "Record progress" and "Record completion on contractor's behalf";
  - the evidence checklist (`CompletionChecklist.tsx`): requirement rows with satisfied/missing
    state, upload per kind, reject, and grant exception for `work_orders.issue` holders;
  - an **Accept completion** modal that lists anything missing and refuses with the missing list;
  - "Request changes".

  The "Update status" card stops offering Completed.
- **Submission links card**: list and revoke.

Phase F2 adds:

- **Invoices & matching** section (`modules/work-orders/invoices/WorkOrderInvoicesSection.tsx`),
  shown for `financials.view` holders. It contains:
  - the **Authorised expenditure summary**: original quotation, approved variations, total
    authorised, previously invoiced, current invoice, remaining. Gross and budget-basis columns
    are shown when they differ, with the basis labelled.
  - commitment vs actual (reusing `WorkOrderBudgetCard` figures);
  - the invoice table: status badge, kind, paid/outstanding, and actions (review, approve, reject,
    reverse, record payment);
  - pending contractor submissions with "Convert to invoice";
  - "Add invoice" (`InvoiceFormModal`: supplier select, which offers the linked supplier first,
    plus "Link supplier" and "Create supplier");
  - **Invoice review drawer/modal** (`InvoiceMatchReview.tsx`): extracted vs entered vs authorised
    comparison; findings grouped Blocking/Warnings/Info, each with its explanation and remedy;
    warning acknowledgement checkboxes plus a note; the approve button is disabled while blocked.
    "Extract with AI" opens `InvoiceExtractionReviewPanel`, built from shared pieces extracted from
    `QuoteExtractionReviewPanel` (field row, confidence pill, evidence snippet). It is hidden when
    AI is off.
  - `RecordSupplierPaymentModal` (partial amounts; existing payments API);
  - **Retained obligations** card for cancelled work orders (`CancellationAssessmentCard` extended
    with retained outstanding, matched invoices and "Record obligation exception").
  - **Financial closeout** panel: checklist from `GET …/financial-closeout`, releasable amount,
    two confirmations and the close button, shown only to holders of `financials.manage` and
    `financials.approve`. After closeout it shows a "Financially closed" banner.
  - **History** tab: `GET …/history` rendered with the existing `ActivityTimeline` styling and
    document and journal links.
- `PurchaseCommitmentPanel` shows `valuationBasis` and the new event types (`CONSUMED`,
  `CONSUMPTION_REVERSED`, `REOPENED`). For a basis mismatch, a `financials.approve` holder sees
  a "Correct valuation basis" modal.

**Other existing pages.**

- `GeneralLedgerSettingsPage.tsx` gains a **GST registration** card (F2): periods table plus
  "Declare status" modal, with copy explaining the budget basis.
- `ApprovalPolicySettingsPage.tsx` and `PropertyApprovalPolicyPage.tsx` gain a **Completion
  requirements** section (F1), `CompletionPolicyEditor.tsx`.
- `ResidentRequestDetailPage.tsx` (F1) gains completion status and a feedback form with a 1–5
  rating and comment.
- `IssueWorkOrderModal` (F2) shows GST status and basis plus the `GST_BREAKOUT` checklist item.
- `RecordVariationPanel` (F2) gains GST breakout inputs.
- `WorkOrderRow` (F2): optional financial stage badge when it is in the list payload; not
  required.

**New page (F1).** `src/routes/external/ExternalWorkOrderSubmissionPage.tsx` at
`/external/work-order-submissions/:token`, inside `ExternalPageShell`. Steps:

1. Envelope.
2. Request and verify the code (session kept in memory only).
3. Tabs, per granted purpose:
   - **Progress / Completion**: notes, completed-on date, photo and document uploads with kind,
     submit;
   - **Invoice**: number, date, total, GST, kind, PDF upload, submit.
4. "My submissions" list with status and the reviewer note.

The page sends an `Idempotency-Key` (`crypto.randomUUID()` per form instance, reused on retry). It
uses a mobile-first single column with sticky submit at narrow widths.

**Responsive.** All new sections use the existing responsive grid (single column below `md`).
Tables collapse to card lists on mobile, as `WorkOrderRow` already does.

---

## 25. Test strategy

### 25.1 Main §17 scenario: configuration and figures

The scheme is declared **`NOT_REGISTERED`** from the start of the financial year, so every
commitment is `GST_INCLUSIVE` and gross equals recognised expense. Invoices carry GST from a
GST-registered contractor, to prove it is expensed rather than claimed.

- **Budget line:** R&M 5000, Admin Fund, planned 50,000.
- **Existing actual 15,000:** an unlinked supplier invoice, approved, total 15,000.
- **Unrelated commitment 10,000:** another issued work order on the same line.
- **Policy:** committee required at 5,000 or more; `budgetControlMode` RESTRICT.

| Step | Action | Expected |
|---|---|---|
| 1–2 | 8,000 quote (727.27 GST), committee approval | No commitment. Available 25,000. |
| 3–4 | Issue | Commitment 8,000 `GST_INCLUSIVE`. Available 17,000. |
| 5–6 | Variation +2,000 (181.82 GST) authorised | Authorised 10,000. Commitment 10,000. Available 15,000. |
| 7 | Progress + completion evidence (no requirements configured, or the photo requirement satisfied) | Stage `COMPLETION_SUBMITTED` → accepted before step 16 (FINAL requires acceptance) |
| 8–9 | Invoice 1, `PROGRESS`, 3,636.36 + 363.64 = 4,000.00; intake + match | Status `MATCHED`. Actual 15,000. Outstanding 20,000. No journal. |
| 10–13 | Approve | Journal Dr R&M 4,000.00 / Cr AP 4,000.00 (no GST line). Actual 19,000. Outstanding 16,000 (incl. unrelated 10,000). Available 15,000. |
| 14–15 | Pay 4,000 | Dr AP / Cr cash. Actual 19,000. Available 15,000. |
| 16–19 | Accept completion; invoice 2, `FINAL`, 4,545.45 + 454.55 = 5,000.00; approve | Actual 24,000. Outstanding 11,000. Available 15,000. |
| 20–22 | Closeout: confirm, release 1,000 | Outstanding 10,000. Available 16,000. Commitment `CLOSED`. Stage `PARTIALLY_PAID` (4,000 of 9,000 paid). Earlier stages: after step 10 `OUTSTANDING_OBLIGATIONS`; after step 14 `AWAITING_INVOICES`. |
| 23 | Pay 5,000 | — |
| 24 | — | WO `COMPLETED`, `paymentStatus FULLY_PAID`, stage `FINANCIALLY_CLOSED` |
| 25 | History | Contains the request, quotes, committee, issuance, variation, submissions, evidence, invoices, matches, journals, payments, commitment events and closeout |

This scenario is automated in `test/integration/m7-acceptance-scenario.test.ts` at the API level,
and run live in the browser.

### 25.2 GST scenarios (automated; G1 also live)

**G1 — `REGISTERED` scheme, same budget figures.**

- **Setup:** same budget, actual and unrelated commitment. Quote 8,800 (8,000 + 800); committee
  approval; issue gives a commitment of **8,000** `GST_EXCLUSIVE` and available 17,000.
- **Variation:** 2,200 (2,000 + 200) gives a commitment of 10,000 and available 15,000.
- **Invoice 1:** 4,000 + 400 = 4,400.
  - Journal: Dr R&M 4,000 / Dr GST receivable 400 / Cr AP 4,400.
  - Actual 19,000; outstanding 16,000; available 15,000; AP +4,400; `recognisedExpenseAmount`
    4,000; consumed 4,000.
- **Pay 4,400:** AP back to 0; actual unchanged.
- **Final invoice:** 5,000 + 500 = 5,500. Actual 24,000; outstanding 11,000; GST receivable 900.
- **Release:** 1,000. Available 16,000.
- **Pay 5,500:** stage `FINANCIALLY_CLOSED`.
- **Check:** at each step, AP = Σ gross unpaid, and gross = expense + GST receivable.

**G2 — `NOT_REGISTERED` with GST.** Covered by the main scenario: GST is expensed and the
`GST_RECEIVABLE` balance is unchanged.

**G3 — Basis mismatch correction.**

- Issue while `NOT_DECLARED`: quote 11,000 (10,000 + 1,000) gives a commitment of 11,000
  `GST_INCLUSIVE`.
- Declare `REGISTERED`. Invoice 4,400 (4,000 + 400) is blocked with
  `COMMITMENT_VALUATION_BASIS_MISMATCH`.
- A correction with `authorisedTotalExclGst` 10,000 writes `ADJUSTED −1,000`
  (`VALUATION_BASIS_CORRECTION`) and sets the basis to `GST_EXCLUSIVE`.
- Approval then consumes 4,000.
- A correction attempted after consumption is refused with
  `VALUATION_BASIS_CORRECTION_NOT_POSSIBLE`.
- A value of 9,999.00 for a gross of 11,000 is refused with 422; the floor is 10,000.00.

**G4 — `NOT_DECLARED`.**

- A linked invoice with GST 400 is blocked with `GST_REGISTRATION_NOT_DECLARED`.
- A linked invoice with GST 0 is approved and expenses the total.
- An unlinked generic invoice with GST still posts GST_RECEIVABLE, exactly as before (regression).

### 25.3 §18 mapping

| §18 scenario | Automated test (file) | Live |
|---|---|---|
| Cancelled WO with retained obligations + invoice | `m7-cancelled-retained.test.ts`: 10,000 / 3,500 retained / 3,000 invoice / 500 remains OPEN, then closeout releases 500, and WO stays `CANCELLED`. A 4,000 invoice is blocked, then an exception allows it. Retained 0 gives `CANCELLED_WITHOUT_RETAINED_OBLIGATION`. | yes |
| Partial invoice payments | `m7-payments.test.ts`: 2 allocations; `PART_PAID` → `PAID`; concurrent over-payment (D2) refused | yes (1 partial) |
| Duplicate approval retry | `m7-invoice-approval-atomicity.test.ts`: same key gives 200 replay with 1 journal and 1 event; different key gives 409 | yes (double-click) |
| Concurrent approvals exceeding authorisation | `m7-invoice-concurrency.test.ts`: 2 × 6,000 against 10,000 via `Promise.all`; exactly one succeeds | no |
| Approval racing cancellation | same file, both orders | no |
| Approval racing variation authorisation | same file | no |
| Ledger posting failure rolls back consumption | atomicity file (spy on `postWithinTransaction` throwing, plus a closed-period variant) | yes (dev fault `supplier-invoice-posting`) |
| Consumption failure rolls back posting | atomicity file (spy on `consumeForInvoiceWithinTransaction`) | yes (dev fault `commitment-consumption`) |
| Missing mandatory evidence | `m7-completion-requirements.test.ts` | yes |
| Incorrect supplier or currency | `m7-invoice-matching.test.ts` | yes |
| Exceeding authorised expenditure | matching + approval | yes |
| Invoice against a pending variation | matching (`DEPENDS_ON_PENDING_VARIATION`) | yes |
| Closed accounting period | matching + approval (409; nothing written) | no |
| Credit and reversal | `m7-credits-reversals.test.ts`: reverse before closeout restores outstanding (available unchanged, actual −X); after closeout, no restore; `INVOICE_HAS_PAYMENTS`; generic journal reversal of `SUPPLIER_INVOICE` refused | yes (one reversal) |
| Unauthorised closeout | permission matrix + `m7-financial-closeout.test.ts` | yes (PM sees no button; direct API 403) |
| Cross-organisation and cross-property | permission matrix, external token tests, document downloads | partly |
| General non-financial maintenance | `m7-completion-lifecycle.test.ts`: WO on a property without financial configuration; accept with no requirements; no invoice section; `financialStage NOT_APPLICABLE` | yes |
| AI disabled, manual matching | `m7-invoice-extraction.test.ts` (AI mocked; `AI_ENABLED=false` gives 503 on extract while every manual route passes) | yes (AI off), plus at most 2 real DeepSeek calls on one tiny synthetic PDF |
| Token expiry, revocation, replay | `m7-external-submissions.test.ts`: expired, revoked, cancel auto-revoke, contractor change, closeout, OTP attempts, session per browser, `Idempotency-Key` replay and reuse, attachment claim reuse, rate limit (limiter unit) | yes (revocation + replay) |

Additional automated tests:

- `m7-commitment-locking.test.ts` (D1, lock-then-read under interleaving);
- `m7-gst-registration.test.ts`;
- `m7-over-budget-committee-relevance.test.ts` (§23.2);
- `m7-activity-visibility.test.ts`;
- `m7-cost-freeze.test.ts`;
- `m7-contractor-supplier-link.test.ts`;
- `env-validation.test.ts` extension;
- AI tool registry static test;
- existing suites (`financial-accounts-payable`, `purchase-commitments`, `work-order-*`,
  `work-orders`, `activity`), which must pass unchanged except where this design deliberately
  changes a contract (COMPLETED via PATCH, cost edit after issuance, cancellation-assessment
  capability, activity filtering). Those assertions are updated with a comment citing this
  section.

Frontend tests (Vitest + RTL, mocked API): completion section states, checklist, accept-modal
refusal, external submission page (verify → submit → replay), invoice review
(blocked/warnings/ack), closeout panel gating, GST card and payment modal.

Live acceptance limits (brief): synthetic orgs only; at most about 4 S3 objects with their keys
logged and deleted; email suppressed; at most 2 DeepSeek calls.

---

## 26. Ambiguities resolved by documented default (client and accountant confirmation)

None of these blocks implementation. ADR-035 and ADR-036 carry the accounting items.

1. **Valuation basis:** expense-account basis; budgets prepared ex-GST for registered schemes and
   GST-inclusive for unregistered ones (ADR-035).
2. **`NOT_DECLARED` behaviour:** legacy posting for unlinked invoices; block for linked invoices
   with GST (ADR-035).
3. **Legacy commitment correction:** one at a time, explicit, only while unconsumed (ADR-035 §5).
4. **Zero tolerance**, with no configurable tolerance in M7.
5. **Credit notes** handled as full reversal plus a replacement; partial credit notes deferred
   (ADR-036).
6. **Deposits** blocked by default; when permitted, expensed at approval rather than recorded as
   a prepayment.
7. **Closeout before final payment** allowed; "financially closed" displayed only once paid.
8. **No commitment restore after closeout**; the replacement cost is new expenditure.
9. **Obligation exception authority:** `financials.approve` + `work_orders.issue`; reopening a
   commitment the cancellation had closed.
10. **Invoice entry by PMs:** not by default (`financials.manage` is org-level only). Grant it by
    override if PMs enter invoices.
11. **No maker-checker separation** between invoice entry and approval (existing ADR-031 model).
12. **Linking already-approved invoices** is refused; the remedy is reverse and re-enter.
13. **Completion acceptance authority:** `work_orders.manage`, which includes facility managers.
    Evidence exceptions need `work_orders.issue`.
14. **Contractor OTP** goes to `Contractor.email`; link lifetime 14 days (max 30); 20 submissions
    and 50 uploads per link.
15. **Cross-financial-year invoices:** warning only; carry-forward policy for the accountant.
16. **Committee relevance rule** (shortfall comparison, §23.2).
17. **Activity visibility tiers**, including facility managers no longer seeing
    `WORK_ORDER_CANCELLED` events.
18. **Reporter notification on acceptance** on by default; feedback request off by default.
19. **Expired contractor credentials at acceptance:** warning, not a block.
20. **Hosted-environment signal** (`DEPLOYMENT_HOSTED` / `COOKIE_SECURE` / non-loopback URLs).

**Blockers:** none. Stitch's unavailability is a documented process blocker with the sanctioned
fallback, not an architectural one.

---

## 27. Implementation phases

Three backend phases (B1 foundations and accounting integrity; B2 completion, evidence, external
submissions and contractor↔supplier links; B3 invoices, matching, approval, reversal, exceptions,
closeout, extraction and history) and two frontend phases (F1 completion, external page,
policies and resident; F2 invoices, matching, closeout, GST, payments and history). File ownership
per phase and the test list per phase are in the implementation contract. B1 owns the single
schema migration, so later phases add no migration unless one is unavoidable, in which case it
gets its own later timestamp.
