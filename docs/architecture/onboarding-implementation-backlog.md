# Intelligent End-to-End Scheme Onboarding — Implementation Backlog

Companion to `onboarding-phase0-assessment.md`. Reflects the product owner's approval and the seven decisions
recorded there. This document is the live backlog; update it as phases complete rather than creating new ones.

## Phase ordering and hard dependencies

```
Phase 1 — Foundation (THIS ROUND)
   │
   ├──▶ Phase 2 — Document intelligence (12 more document types, extraction, not just classification)
   │        │
   ├──▶ Phase 3 — Scheme, lots, people (depends on Phase 2 for auto-populated drafts; ownership-share
   │        │       schema change ships here)
   │        │
   ├──▶ Phase 4A — Accounts Payable Foundation (schema + operational AP, independent of 4B's UI)
   │        │
   │        ▼
   │    Phase 4B — Financial Onboarding (depends on 4A existing; depends on the worked
   │        │       debit/credit migration-accounting design below being signed off first)
   │        ▼
   ├──▶ Phase 5 — Reconciliation & maker-checker-enforced approval (depends on 4B)
   │        ▼
   └──▶ Phase 6 — Activation (depends on 5; extends the existing atomic-confirm pattern)
            ▼
        Phase 7 — SP98390 acceptance + customer demo
```

Phase 1 is scoped so none of it needs to be redone when Phases 2–7 land — see "Forward-compatibility checks" at
the end of each Phase 1 item below.

---

## Phase 1 — Foundation (complete)

### 1.1 `OnboardingSession` — persistent draft lifecycle

**Schema** (`prisma/schema.prisma`):

```prisma
enum OnboardingType {
  NEW_SCHEME
  EXISTING_SCHEME_MIGRATION
}

enum OnboardingStatus {
  DRAFT
  PROCESSING_DOCUMENTS
  READY_FOR_REVIEW
  REQUIRES_ATTENTION
  AWAITING_FINANCIAL_APPROVAL
  READY_TO_ACTIVATE
  ACTIVATING
  ACTIVE
  ACTIVATION_FAILED
  CANCELLED
}

model OnboardingSession {
  id             String           @id @default(cuid())
  organisationId String
  createdByUserId String

  type   OnboardingType
  status OnboardingStatus @default(DRAFT)

  // Step 1 "Getting started" fields — all optional until that step is saved.
  stateJurisdiction            String?
  schemeType                   PropertyType?
  previousManagementProvider   String?
  managementCommencementDate   DateTime?
  financialMigrationCutoverDate DateTime?
  assignedStrataManagerUserId   String?
  assignedFinancialReviewerUserId String?

  // Set once scheme identity is resolved — immediately for
  // EXISTING_SCHEME_MIGRATION onto an existing Property (link, don't
  // duplicate data entry per the brief's "upload once" principle), or once
  // Phase 3 confirms a NEW_SCHEME's draft into a real Property.
  propertyId String?

  // Maker-checker (Phase 5 uses this; present now so the schema never
  // needs a breaking change later — see decision #4).
  financialApprovalSubmittedByUserId String?
  financialApprovalSubmittedAt       DateTime?
  financialApprovalApprovedByUserId  String?
  financialApprovalApprovedAt        DateTime?
  financialApprovalInvalidatedAt     DateTime?

  cancelledAt DateTime?

  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  organisation           Organisation @relation(fields: [organisationId], references: [id])
  createdBy              User         @relation("OnboardingSessionCreatedBy", fields: [createdByUserId], references: [id])
  assignedStrataManager  User?        @relation("OnboardingSessionStrataManager", fields: [assignedStrataManagerUserId], references: [id])
  assignedFinancialReviewer User?     @relation("OnboardingSessionFinancialReviewer", fields: [assignedFinancialReviewerUserId], references: [id])
  property               Property?   @relation(fields: [propertyId], references: [id])
  documents              OnboardingDocument[]

  @@index([organisationId, status])
  @@map("onboarding_sessions")
}
```

**Service** (`src/modules/onboarding/onboarding-session.service.ts`): `create`, `updateGettingStarted`,
`getById` (via `getOwnedOnboardingSession(organisationId, id)` — same 404-not-403 pattern as every other
module), `cancel`. No "complete getting-started" gate yet beyond requiring `type` to be set — later phases add
their own step-completion gates exactly like `FinancialSetupWizardPage`'s pattern.

**Draft isolation**: enforced structurally, not by convention — nothing outside `src/modules/onboarding/` ever
reads an `OnboardingSession` or its documents; no financial/operational query joins against it. A session only
touches operational tables once Phase 3/6 explicitly promotes confirmed data across, exactly like
`PropertyDocument.confirm()` already does for the single-document flow.

**Autosave/resume**: no new mechanism — the existing wizard convention (one real mutation per step, session
state reloaded by id on revisit) already gives this for free. No client-only draft that can be lost.

**Acceptance criteria**:
- Creating a session requires `property.manage` (reuses the existing capability — matches
  `StrataPlanOnboardingPage`'s precedent of gating the pre-property-exists entry point on this capability).
- `EXISTING_SCHEME_MIGRATION` requires a valid `propertyId` owned by the caller's organisation (404 if not).
- A cancelled or active session cannot be edited further (service-level guard, tested).
- Reloading a session by id returns exactly what was last saved — no field silently reset.

### 1.2 `OnboardingDocument` + secure multi-document upload

**Schema**:

```prisma
enum OnboardingDocumentCategory {
  REGISTERED_STRATA_PLAN
  LOT_ENTITLEMENT_SCHEDULE
  STRATA_ROLL_OR_LOT_ROLL
  NON_FINANCIAL_INTAKE_FORM
  FINANCIAL_INTAKE_FORM
  BALANCE_SHEET
  INCOME_AND_EXPENDITURE_STATEMENT
  FUND_BALANCE_STATEMENT
  CASH_MANAGEMENT_REPORT
  APPROVED_BUDGET_OR_LEVY_SCHEDULE
  LEVY_AND_ARREARS_REPORT
  CREDITORS_AND_AGED_PAYABLES
  BANK_STATEMENT_OR_RECONCILIATION
  TRIAL_BALANCE_OR_GENERAL_LEDGER
  UNCLASSIFIED
}

enum OnboardingDocumentStatus {
  UPLOADED
  SCANNING
  QUEUED_FOR_CLASSIFICATION
  CLASSIFYING
  CLASSIFIED
  NEEDS_REVIEW
  FAILED
}

model OnboardingDocument {
  id                  String @id @default(cuid())
  onboardingSessionId String
  organisationId      String
  uploadedByUserId    String

  storageKey  String
  fileName    String
  contentType String
  fileSize    Int
  fileHash    String // SHA-256, for the same duplicate-detection convention as bank-import.service.ts

  category           OnboardingDocumentCategory @default(UNCLASSIFIED)
  categoryConfidence Decimal?                    @db.Decimal(3, 2)
  status             OnboardingDocumentStatus    @default(UPLOADED)
  lastError          String?

  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  session      OnboardingSession @relation(fields: [onboardingSessionId], references: [id])
  uploadedBy   User              @relation(fields: [uploadedByUserId], references: [id])

  @@unique([onboardingSessionId, fileHash]) // reject exact re-upload within one session
  @@index([onboardingSessionId])
  @@map("onboarding_documents")
}
```

**Upload flow**: same presigned-PUT pattern as `property-documents` (`lib/s3.ts`'s `presignPut`) — bytes never
pass through the backend except where `getObjectBytes` is genuinely needed for processing, exactly as today.
File-type allowlist extended to `application/pdf`, `text/csv`,
`application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` (XLSX — new), and the existing
image types for scanned-page cases. Server-side size limit enforced the same way as
`assertWithinFileLimits` (reuse the pattern, new constant e.g. `ONBOARDING_DOCUMENT_MAX_FILE_SIZE_MB`).

**Security (addressed now, not deferred)**:
- Tenant isolation: every query scoped through `getOwnedOnboardingSession`, matching the established
  `getOwnedProperty` convention exactly.
- Malware scanning: **no AV engine exists anywhere in this codebase today, and introducing one is an
  infrastructure decision beyond this phase's scope.** The job pipeline reserves an explicit `SCANNING` status
  between `UPLOADED` and `QUEUED_FOR_CLASSIFICATION` so a real scanner can be inserted later without a schema
  change; for now that status is a no-op pass-through. **This is a disclosed limitation, not a silent gap** — see
  the Phase 1 report's "Known limitations."
- AI data handling: Phase 1 does no AI calls (classification is deterministic — see 1.3), so there is nothing to
  disclose here yet; Phase 2's extraction work inherits the existing M15 prompt-injection-defense pattern
  (treat document content as data, never instructions) as a hard requirement, recorded here so it isn't
  forgotten when that phase starts.
- Audit logging: every upload/classification/retry/delete recorded via the existing `recordActivity`
  (`ActivityEvent`) convention, plus a durable job-level audit row (see 1.3).

**Acceptance criteria**:
- Uploading to a session the caller doesn't own returns 404.
- Re-uploading byte-identical content within the same session is rejected with a clear duplicate message (not
  silently re-processed) — matches the brief's own duplicate-detection requirement and the confirmed
  byte-identical Strata Plan pair found in SP98390's own documents.
- An unsupported file type or oversized file is rejected server-side, not just hidden client-side.

### 1.3 Durable, database-backed processing foundation

**Schema**:

```prisma
enum ProcessingJobType {
  ONBOARDING_DOCUMENT_CLASSIFICATION
}

enum ProcessingJobStatus {
  PENDING
  CLAIMED
  RUNNING
  SUCCEEDED
  FAILED
  DEAD_LETTER
}

model ProcessingJob {
  id             String            @id @default(cuid())
  organisationId String
  jobType        ProcessingJobType
  status         ProcessingJobStatus @default(PENDING)

  // Exactly one job per (jobType, subject) may ever exist — this is what
  // "prevention of duplicate extraction" means mechanically: a second
  // enqueue attempt for the same document is a no-op, not a second row.
  idempotencyKey String @unique

  payload    Json
  resultJson Json?
  lastError  String?

  attempts    Int @default(0)
  maxAttempts Int @default(3)

  claimedByWorkerId String?
  claimedAt         DateTime?
  leaseExpiresAt    DateTime? // restart recovery: a CLAIMED/RUNNING job whose
                               // lease has expired is reclaimable by any worker

  startedAt   DateTime?
  completedAt DateTime?

  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@index([status, leaseExpiresAt])
  @@index([organisationId])
  @@map("processing_jobs")
}
```

**Worker** (`src/modules/onboarding/processing/job-runner.ts`): the existing in-process
`setInterval(...).unref()` scheduler pattern (`reminder-scheduler.ts`'s shape), polling on a short interval,
claiming via the same atomic compare-and-swap `updateMany` the reminder/compliance schedulers already use:

```ts
await prisma.processingJob.updateMany({
  where: {
    status: { in: ['PENDING', 'CLAIMED', 'RUNNING'] },
    OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: new Date() } }],
  },
  data: { status: 'CLAIMED', claimedByWorkerId: workerId, claimedAt: now, leaseExpiresAt: now + LEASE_MS },
});
```
then `findFirst` the just-claimed row by worker id to actually run it. **This is the restart-recovery
mechanism the product owner required**: if the process dies mid-job, the lease simply expires and the next
poll (on this or another instance) reclaims it — no separate recovery code path, no batch-status-row-only
illusion of durability.

- **Idempotency**: enforced by the `idempotencyKey` unique constraint at enqueue time.
- **Timeouts**: the job runner wraps execution in the existing `withTimeout` helper already used by the M15
  pipeline.
- **Concurrency limits**: a `maxConcurrentJobs` constant caps how many rows this worker claims per poll tick.
- **Retries**: on failure, `attempts++`; if `attempts < maxAttempts`, status returns to `PENDING` with a short
  backoff (via `leaseExpiresAt` set a little into the future); otherwise `DEAD_LETTER` (surfaced on the
  document as `FAILED`, matching the Stitch design's red "Failed — retry" row, with a manual retry action that
  re-enqueues with a fresh idempotency key suffix).
- **AI execution budgets**: not exercised by Phase 1's deterministic classifier, but the job runner accepts an
  optional `ExecutionBudget` (`src/modules/ai/budget/execution-budget.ts`, already built, currently unused by
  the document pipeline) per job type — wired in starting Phase 2, when classification/extraction starts using
  AI for scanned/ambiguous documents.
- **Audit logging**: every claim/success/failure writes one `ActivityEvent`, plus the job row itself is the
  durable record of attempts/errors — satisfies "who/when/outcome" without a separate audit table.

**Classifier** (`src/modules/onboarding/processing/classify-document.ts`): Phase 1 scope is **deterministic
classification only** (file extension/MIME + filename-keyword heuristics +, for PDFs, the existing native-text
extraction utility already in `pdf-ocr-extraction.provider.ts` to check for the same evidence-based regex
markers pattern the M15 classifier already uses — extended with a small marker set per category instead of
just `NSW_STRATA_PLAN`). **No AI call, no OCR of scanned pages, no field extraction** in Phase 1 — a document
that can't be deterministically classified lands in `NEEDS_REVIEW` with category `UNCLASSIFIED`, exactly like
the Stitch design's amber row, for a human to pick a category manually. Full AI-assisted extraction into
structured fields for all 14 document types is Phase 2, explicitly deferred — building it now would be the
"per-type work" the Phase 0 assessment already flagged as the single largest effort multiplier, and Phase 1's
job is to prove the durable-processing foundation works, not to front-load Phase 2.

**Acceptance criteria**:
- Killing the backend process mid-classification and restarting it results in the job being reclaimed and
  completed, not stuck — tested by simulating an expired lease directly (no need to actually kill the process
  in a test; set `leaseExpiresAt` in the past and assert a second claim succeeds).
- Enqueuing the same document for classification twice never produces two job rows.
- A job that fails `maxAttempts` times lands in `DEAD_LETTER` and the document shows `FAILED` with a working
  manual retry.
- The document checklist (frontend) reflects real job status, not a cosmetic fake progress bar (the one thing
  explicitly called out as **not** to copy from `StrataPlanOnboardingPage`'s existing `AnalysingPanel`, which
  today uses a fake cycling-label animation — Phase 1's version must poll real status).

**Forward-compatibility checks for all of 1.1–1.3**: `OnboardingStatus` already has every state Phase 5/6 need;
`OnboardingSession` already has the maker-checker fields Phase 5 needs; `ProcessingJobType` is an enum
specifically so Phase 2 adds `ONBOARDING_DOCUMENT_EXTRACTION` etc. without touching the job-runner mechanics;
`OnboardingDocumentCategory` already lists all 14 target types so Phase 2's extraction work has a stable
target to classify into.

### 1.4 Permissions

New capability `onboarding.manage` added to the catalogue (`src/modules/authorization/capabilities.ts`) rather
than overloading `strata.manage`/`financials.manage`, because onboarding sessions span both domains and
because Phase 5's maker-checker needs a capability that isn't already overloaded with unrelated meanings.
Default grant: `PROPERTY_MANAGER` only (mirrors who can already reach `/properties/new/strata-plan` today).
`financials.approve`-equivalent enforcement for the actual approval action is Phase 5's job, not Phase 1's —
Phase 1 only needs `onboarding.manage` to gate session/document CRUD.

### 1.5 Frontend: unified wizard shell

- Route: `/properties/new/onboarding` (new-scheme path) per the frontend audit's recommendation — matches
  `StrataPlanOnboardingPage`'s exact precedent for a pre-property-exists entry point, gated on `onboarding.manage`.
  `/properties/:propertyId/onboarding` for the existing-scheme-migration path once a property is selected.
- Shape: `useState<Step>` + the shared `StepIndicator` (extended to render a locked/muted state for steps whose
  prerequisite isn't met yet — a small, additive change to `step-indicator.tsx`, not a new component).
- Step 1 "Getting started": implements the Stitch design — new-vs-migrate choice, scheme-context form, one real
  `useCreateOnboardingSession`/`useUpdateOnboardingSessionGettingStarted` mutation, autosave on blur per field
  group (not per keystroke) matching the house convention of "a real API call, not a client-only draft."
- Step 2 "Upload documents": implements the Stitch design — drag/drop multi-file zone (new component, since
  no existing one is multi-file; built on the established `Badge`-tone vocabulary for per-file status), the
  document checklist table polling real job status via `useOnboardingDocuments` (TanStack Query with a short
  poll interval while any document is non-terminal), retry/reclassify/remove actions wired to real mutations.
- Steps 3–8: rendered as locked/placeholder stepper entries only — no functional content yet (Phase 2 onward),
  exactly as both Stitch screens show them.
- Design: both screens generated in the existing Stitch project (`17365736688974073408`, "Wasl Property" design
  system) before this frontend work started, per the standing Stitch-first policy — "Wasl Property — Add Scheme
  (Step 1: Getting Started)" and "(Step 2: Upload Documents)".

---

## Phase 2 — Document intelligence (complete, at the Phase 2 completion gate)

Full deliverable report: `docs/architecture/onboarding-phase2-completion-report.md` (extraction coverage matrix,
real SP98390 results/accuracy, security review, known limitations, Phase 3 readiness). Summary:

- Extended the M15 pipeline (classify → interpret → vision-fallback → validate) to all 14 document categories —
  reused, never duplicated: `REGISTERED_STRATA_PLAN` calls directly into the existing
  `property-documents/nsw-strata-plan` pipeline; the other 13 use a new generic, reusable
  `CategoryExtractionContract` abstraction (`src/modules/onboarding/processing/extraction/`) — one contract per
  category, never a hardcoded SP98390 value or layout. `LOT_ENTITLEMENT_SCHEDULE` and
  `TRIAL_BALANCE_OR_GENERAL_LEDGER` get a deterministic CSV/XLSX parser path; everything else uses the generic AI
  interpreter, with a shared prompt-injection defence (document text is always treated as data, never
  instructions — see `ai-interpreter.ts`).
- XLSX parsing: neither `exceljs` nor npm's `xlsx` package had a clean untrusted-input security record at
  evaluation time (`exceljs` 4.4.0 had ~13 open unpatched advisories; npm's `xlsx` is unmaintained, fixed builds
  exist only on SheetJS's own CDN) — the user's explicit decision was the vendored official SheetJS CDN build
  (`vendor/xlsx-0.20.3.tgz`, patches the two known CVEs), with its own size/row-count/timeout caps layered on top
  (`xlsx-reader.ts`, `env.ONBOARDING_XLSX_*`).
- `AiAuditEvent` coverage: every interpretation call is now audited (previously zero coverage for document
  extraction) — added a `BACKGROUND_JOB` `AiChannel` value and widened `AiAuditService`'s `targetResource` to a
  plain string pair rather than reusing the M14 conversational `AiResourceType` union.
- `ExecutionBudget` was evaluated and NOT reused as-is — its turn/tool-call accounting is shaped for a multi-turn
  conversation, not a one-shot call from inside a durable background job that can retry across restarts. Built a
  smaller, fail-closed `assertWithinExtractionBudget` instead (`budget.ts`), counting real persisted
  `AiAuditEvent` rows so the budget holds across retries, reusing `AiBudgetExceededError`.
- PII protection (new, user-raised finding): a dedicated `pii-redaction.ts` strips AU TFN/ABN/BSB/bank-account-
  number patterns out of document text BEFORE it is ever sent to the AI provider — not redacted after the fact.
  TFN/ABN use the real ATO/ABR checksum algorithms (not just digit-count) to keep false positives low; BSB/
  account numbers (no public checksum) are caught via a label-line sweep, found necessary after a real SP98390
  form's two-column "label row, then a value row below it" layout (both the BSB and account-number labels on
  one line, both values on the next) broke a simpler same-line-proximity regex — rewritten to redact every digit
  run on a labelled line and the line after it, erring toward over-redaction rather than risk a missed number.
  Applied again as defense-in-depth on persisted field values. (No real identifier from that document is
  reproduced anywhere in this repo or its docs — only the layout pattern that broke the first regex.)
- Root-caused (not just documented) why a scanned strata plan's entitlement schedule extracted incomplete
  (3 of 8 lots): `nsw-strata-plan/vision-fallback.ts`'s page-selection picked whichever weak-field page sorted
  lowest numerically, so a scalar field's page (e.g. the address) could starve the entitlement schedule's own
  page out of the single-page vision budget. Fixed by prioritising the schedule's own page(s) first — confirmed
  against the real document: reconciliation went from MISMATCH (381 vs 1000) to RECONCILED (1000 vs 1000, all 8
  lots recovered via vision).
- Classification: added the OCR fallback Phase 1 explicitly deferred (scanned PDFs with no native text layer
  are now OCR'd before falling back to filename-only) and real XLSX content classification — both confirmed
  necessary, not speculative, against the real SP98390 sample set (every PDF that fell back to filename-only
  under Phase 1 turned out to be genuinely scanned). Fixed a marker-weighting bug that misclassified a real
  intake form (two independent content signals had been bundled into one OR-pattern instead of scored
  separately) — fixed generically (score every independent signal on its own), not by hardcoding this
  customer's document.
- New provenance/review data model: `OnboardingExtractedField` (generalises nsw-strata-plan's own
  `ExtractedField<T>` shape across all 14 categories), `OnboardingFieldCorrection` (append-only correction
  history), `OnboardingValidationIssue` (generalises the existing severity-tagged `issues[]` pattern),
  `OnboardingDocumentSimilarity` (exact dedup already existed via `fileHash`; this adds near-duplicate/possible-
  newer-version detection via an order-insensitive Jaccard signature over extracted field values — confirmed
  against the real two "Fund Balances" PDFs, correctly flagged despite differing date-string formatting).
- New API surface: `GET .../documents/:id/extraction`, `GET .../documents/:id/source-url`,
  `PATCH .../documents/:id/fields/:fieldId` (correction), `POST .../documents/:id/extraction/retry`,
  `GET .../reconciliation` (session-wide cross-document conflict view, grouped by category+fieldPath — flags
  disagreement, never merges it).
- Frontend: a new Step 3 "Extraction Review" in `SchemeOnboardingWizardPage.tsx` — exception-driven (a
  collapsed-by-default "everything else looks good" section, "needs your review" cards showing source evidence
  inline with an immediate inline-correction control, a blocking-issue banner, a session-level cross-document
  banner), document preview via the new source-url endpoint, per-document extraction retry. Stitch design: "Wasl
  Property — Scheme Onboarding (Step 3: Extraction Review)", project `17365736688974073408`.
- **Consolidation** (added to this phase's scope by explicit instruction): `CreatePropertyPage` now shows only
  two entry points (Intelligent Onboarding, Manual) — the separate "Have a Strata Plan?" card is gone, but its
  route (`/properties/new/strata-plan`) and `StrataPlanOnboardingPage` are untouched for backward compatibility
  with any in-progress session using it. `StepIndicator` was redesigned compact/single-line (only the current
  step's label renders in full; others are bare circles with a hover title) so the now-9-step wizard never wraps
  — shared by this wizard, `StrataSetupWizardPage`, and `StrataPlanOnboardingPage`, all three get the fix.
  Enabled the "Migrate an existing scheme" pathway, confirmed by research to be completely unreachable before
  this phase (its button was `disabled={!routePropertyId}` with no property-picker UI anywhere and no route that
  ever supplied one) — added an in-wizard property picker reusing the existing `GET /properties?search=`
  endpoint (zero new backend work). A session's document/category requirements are now pathway-aware guidance
  text only, never a hard gate (confirmed: the backend enforces no minimum document count or category mix, and
  the Upload Documents step's own "Continue" was never gated on a count either) — a scheme with only a strata
  plan can reach Step 3 exactly like one with a full financial handover set. Phase 3+'s actual financial
  migration/activation logic was deliberately NOT front-loaded here — the migration pathway's later steps
  (scheme-lots onward) remain the same "not built yet" placeholder as the new-scheme pathway.

## Phase 3 — Scheme, lots, people (done)

Ownership-share schema change ships here: add `ownershipSharePercent Decimal? @db.Decimal(5,2)` to
`PropertyMembership`, with a service-level validation that shares sum to ≤100% *only when every membership for
that space has a non-null share* — partial/unknown shares are left unenforced, never defaulted. Compose the
existing `StrataService.enable/bulkSetLots/classifySpaces/completeSetup` sequence against the onboarding
session's extracted/corrected draft instead of a human re-typing it field by field.

## Phase 4A — Accounts Payable Foundation (done, 9 December 2026 — see ADR-031)

New models: `Supplier` (name, ABN/legal identity, bank details — masked at rest using the existing
`maskAccountIdentifier` pattern, never persisted raw), `SupplierInvoice` (supplier, fund, expense account,
invoice date, due date, amount, GST, status, source: `CREATED` vs `MIGRATED_OPENING_BALANCE` — mirroring
`FinancialBudgetSource`'s CREATED/IMPORTED distinction exactly, so a migrated balance is never mistaken for a
WaslProp-native transaction), `SupplierPayment`/`SupplierPaymentAllocation` (payment recording, invoice-level
allocation). `PostingRole.ACCOUNTS_PAYABLE` (already reserved, zero producers today) gets its first real
producer here. An AP opening-balance mechanism mirrors `LotOpeningPosition`'s existing shape exactly: editable
only while the owning onboarding session is in a pre-approval status, frozen once approved, bridged into the
GL via an extension of `OpeningJournalService`. Where SP98390's own Creditors Report supplies invoice-level
detail (54 invoices), migrate at invoice level; where only an aggregate is known, support an explicitly-labelled
migrated lump balance against the relevant expense account — never fabricate invoice numbers/dates to fill the
gap.

## Phase 4B — Financial Onboarding (done, 10 December 2026 — see ADR-032)

**Approved, 10 December 2026:** the worked example below is the product owner's sign-off basis.
Implementing it surfaced two gaps the prose didn't resolve on its own, both closed in ADR-032:

1. `OpeningJournalService.generate()` posted fund equity and lot receivables as one combined
   journal at one date. Fixed via a new optional `fundOpeningEffectiveDate` input — omitted (the
   default), behaviour is unchanged; supplied and genuinely distinct from the lot effective date,
   fund lines post as their own journal (`OPENING_BALANCE_FUNDS`) dated at the financial-year
   start, while lot lines keep posting under the existing `OPENING_BALANCE` key at the cutover
   date.
2. Step 4's "51 invoices, one lump GL entry" needed invoice-level records without 51 individual
   GL postings — `createMigrated()` always posted its own journal per call. Fixed with a new
   `SupplierInvoiceService.bulkRecordMigratedInvoices()` method that records invoices for later
   settlement/audit with no GL posting at all, leaving the GL effect to the existing aggregate
   `SupplierOpeningPosition` lump mechanism. A new guard rejects representing the same
   supplier+fund balance through both the lump and an individually-posted migrated invoice at
   once (a real double-posting gap, not hypothetical — closed in both directions).

Step 2's "pre-cutover period summary" journal is new: `generateMigratedPeriodSummaryJournal()`
reads operator-entered `MigratedPeriodSummaryLine` rows (`LEVY_INCOME`/`EXPENSE`, never inferred),
resolves `PostingRole.LEVY_INCOME` for income (its first real producer) and each line's own
`expenseAccountId` for expense, and balances each fund's net automatically against
`OPENING_BALANCE_EQUITY` — the same mechanic `generate()` already uses, not new fabrication.
Steps 3 (lot receivables) and 4's lump path (aggregate supplier payable) needed no change —
confirmed unchanged from Phases 4A/6.

`OnboardingSessionService.activate()` composes the new methods the same way Phase 6 composed the
originals: conditional on there being something to post, idempotent, resumable-not-atomic. Full
test/verification detail: 10 integration tests in `financial-migration-period-summary.test.ts`,
1 combined-journals case in `onboarding-activation.test.ts`; full backend suite reconfirmed
green. Not delivered this phase: any frontend screens, and the customer-demo UI gap flagged in
Phase 7 below.

### Worked debit/credit example — SP98390, cut-off 20 November 2026

This is the illustrative worked example the product owner required before this phase starts. Figures are the
scheme's own reconciled totals (TFN and bank account numbers omitted per the data-handling rule already in
force for this feature).

**Problem this must solve**: the scheme's financial year runs 1 September 2026 – 31 August 2027. The migration
cut-off (20 Nov 2026) falls 81 days into that year. WaslProp needs to show *both* (a) a correct balance sheet
at the cut-off and (b) a correct full-year income & expense statement once the year ends — without double
counting the pre-cutover income/expense that's only known as a summary total, not as individual transactions.

**Step 1 — Opening financial-year equity journal** (posted once, dated to the financial year start, 1 Sep 2026):

| Account | Debit | Credit |
|---|---:|---:|
| Administrative Fund — Opening Balance Equity | 6,640.74 | |
| Capital Works Fund — Opening Balance Equity | | 2,021.62 |
| *(balancing suspense/equity-bridge, per existing `OpeningJournalService` convention)* | | 4,619.12 |

This is exactly the existing opening-balance mechanism (`FinancialOpeningBalance` per fund) — no new accounting
concept, just posted at the financial-year start date rather than the cut-off date, which is the change this
phase needs to make to the existing service (today it always posts at `cutoverDate`; it needs to optionally
post at a separate, earlier "financial year start" date when the two differ).

**Step 2 — Pre-cutover current-year activity, posted as one summary journal per fund** (dated to the cutover
date, 20 Nov 2026, tagged `source: MIGRATED_PERIOD_SUMMARY` so it is visibly distinguishable from a real posted
transaction forever):

| Account | Debit | Credit |
|---|---:|---:|
| Administrative Fund — Levy Income (migrated summary) | | 2,000.00 |
| Administrative Fund — Supplier Expense (migrated summary) | 2,388.76 | |
| Capital Works Fund — Levy Income (migrated summary) | | 250.00 |
| *(balancing against the opening-equity bridge from Step 1)* | 138.76 | |

This single journal is what makes a **full-year** income statement possible later: Step 1 handles the balance
sheet's opening position, Step 2 carries the *activity* that happened before WaslProp existed for this scheme,
so a report spanning 1 Sep 2026 – 31 Aug 2027 sums correctly without needing transaction-level detail for the
pre-cutover period. Post-cutover activity (from 21 Nov 2026 onward) posts as ordinary, real, individually-dated
journals exactly as WaslProp already does for every other scheme — nothing new there.

**Step 3 — Owner receivables (migrated opening balance, existing mechanism, unchanged)**:

| Lot | Admin principal arrears | Admin accrued interest (unrecognised) | CW principal arrears | CW accrued interest (unrecognised) |
|---|---:|---:|---:|---:|
| (per-lot, from the Levy & Arrears Position Report) | → `LotOpeningPosition.amountOwing` | → **not posted** (decision #3 — disclosed separately, never inflates recognised receivables) | → `LotOpeningPosition.amountOwing` (separate fund) | → **not posted** |

**Step 4 — Supplier payables (migrated opening balance, new Phase 4A mechanism)**:

| Account | Debit | Credit |
|---|---:|---:|
| Administrative Fund — Opening Balance Equity (further reduction) | 8,731.80 | |
| Accounts Payable — Migrated Opening Balance (Sokos Handyman, 51 invoices, invoice-level) | | 8,731.80 |

Posted at the cut-off date (20 Nov 2026). The 3 invoices dated 22–27 Nov 2026 ($599.50) are **not** included
here — they post later as ordinary new supplier invoices once Phase 4A exists operationally, exactly matching
the product owner's instruction to treat them as post-cutover activity.

**Double-counting check** (the specific risk the brief calls out): Step 1's opening-equity figure
(−$6,640.74 / $2,021.62) already reflects the scheme's position *before* any of Steps 2–4's adjustments are
layered on — it is not re-derived from the balance sheet's final figures, which already include those
adjustments. Posting Steps 1–4 in this order and verifying the resulting trial balance matches the Reconciled
Balance Sheet's final consolidated figures ($7,029.50 debit-normal Admin deficit / $2,271.62 credit-normal CW
equity) is the acceptance check for this phase — not a new reconciliation engine, just running the existing
`trialBalance()` against the posted migration journals and diffing it against the source document.

**What this explicitly does not do**: no transaction-level history before the cutover (none exists in the
source documents), no automatic interest accrual going forward (decision #3), no AP operational invoice
creation for pre-cutover invoices beyond the single migrated-balance posting in Step 4 (invoice-level detail is
recorded on the new `SupplierInvoice` rows from Phase 4A as `MIGRATED_OPENING_BALANCE` source, settleable
through normal operations afterward, but the *GL* posting is the one lump entry above — not 51 separate GL
postings, which would be real transaction fabrication the brief forbids).

## Phase 5 — Reconciliation & Financial Approval Checkpoint (done, 10 December 2026)

**Confirmed deviation from this entry's original framing, by explicit client decision**: this
phase does **not** implement a different-person requirement. The single onboarding operator —
who already manually cross-verifies the AI's extraction against the source documents through the
Phase 2/3 correction workflow — may submit *and* approve themselves;
`financialApprovalSubmittedByUserId !== financialApprovalApprovedByUserId` is **not** enforced.
`onboarding.approve` still exists as a capability independent of `onboarding.manage` (gating *who*
may perform the approval action, should an organisation want to restrict that), but it is not an
identity-based separation-of-duties check — no genuine maker-checker enforcement shipped this
phase, matching every other `*.approve` capability already in this codebase (`financials.approve`,
`quotes.approve`), which are likewise purely capability-gated, never identity-gated.

What did ship, exactly as originally scoped: the **reconciliation gate** at submit/approve time
(`OnboardingSessionService.submitForFinancialApproval`/`approveFinancialApproval`, reusing
`FinancialsService.getReconciliation` verbatim — reject 422 with the real errors if not
`readyToActivate`), and **broad invalidation-on-correction**
(`invalidateFinancialApprovalForProperty`, wired into every pre-activation financial-data mutator
across both `FinancialsService` and every Accounts Payable service from Phase 4A — not just the
onboarding module's own `confirmScheme`/`confirmPeople`): any correction to previously-*approved*
(not merely submitted) financial data clears `financialApprovalApprovedByUserId`/`At` and reopens
the session at `AWAITING_FINANCIAL_APPROVAL`, tested explicitly, including a case proving the hook
reaches the AP module, not just `FinancialsService`.

**Resolved in Phase 6 (10 December 2026)** — see that entry below for the fix: the cross-phase
sequencing gap flagged above (a `NEW_SCHEME` session couldn't reach financial/AP setup at all,
since `FinancialsService.startSetup` required `Property.status === 'ACTIVE'`, which nothing set
before this phase's own activation) was resolved by getting an onboarding-created property's
`strataStatus` (the scheme itself finalized) to `ACTIVE` immediately at `confirm-scheme` time and
widening `startSetup`'s gate to accept either that or the pre-existing `Property.status ===
'ACTIVE'` case.

## Phase 6 — Activation (done, 10 December 2026)

**The sequencing fix**: `OnboardingPromotionService.confirmScheme` now also calls
`StrataService.completeSetup()` immediately after `bulkSetLots` (best-effort — a missing
`strataPlanNumber`, which the API leaves optional, never breaks an otherwise-successful
confirm-scheme call; idempotent to retry). `FinancialsService.startSetup`'s precondition widened
from `property.status !== 'ACTIVE'` to `property.status !== 'ACTIVE' && property.strataStatus
!== 'ACTIVE'` (an OR, not a replacement) — a manually-created property (`status: ACTIVE` by
default, `strataStatus` irrelevant) could always start financial setup regardless of strata
completion, confirmed by the existing `financials.test.ts` suite, which exercises exactly that
and broke when an earlier version of this fix replaced the check outright instead of widening it.
An onboarding-created property (`status: INACTIVE` until this phase's own activation) now
satisfies the `strataStatus` half instead. `Property.status` itself still stays `INACTIVE` through
financial/AP setup and Phase 5 approval, exactly as Phase 3 intended — only this phase's
`activate()` flips it.

**`OnboardingSessionService.activate()`**: requires `status === 'READY_TO_ACTIVATE'` (409
otherwise; idempotent return if already `ACTIVE`), re-validates `FinancialsService.
getReconciliation` (422 if it's since broken), then composes — never reimplements —
`StrataService.completeSetup` (idempotent no-op in the normal case),
`FinancialsService.activate`, and `OpeningJournalService.generate`/
`generateSupplierOpeningJournal` (each called only when the property actually has a nonzero
opening position to post; `lotFundSplits` is a genuine caller-supplied input, never fabricated —
surfaces the existing `unresolvedLots` 422 if omitted when needed). A final small transaction
(session row locked first) flips `Property.status` and the session itself to `ACTIVE`.
Deliberately **not** one giant outer transaction across every composed step — each one is already
independently idempotent and transactional on its own (confirmed), so `activate()` follows the
same "resumable, not monolithically atomic" discipline `confirmScheme` already established: a
failure partway (e.g. missing `lotFundSplits`) leaves the session safely retryable at
`READY_TO_ACTIVATE`, re-running already-done steps as no-ops.

**Not applicable, confirmed not silently dropped**: the backlog's original wording above also
named "budgets/levy schedules" among what gets activated — nothing in Phases 1–5 ever creates a
`FinancialBudget` or `LevySchedule` during onboarding, so there is nothing of either kind for this
phase to activate.

No new capability — `/:id/activate` sits under the same `onboarding.manage` gate as
`confirm-scheme`/`confirm-people`/`submit-financial-approval` (activation is the mechanical
execution of a decision already approved via the separate `onboarding.approve`-gated action, not
a second approval tier).

**Migration**: one new `ActivityEventType` value, `ONBOARDING_ACTIVATED`. Full test/verification
detail (8 integration tests in `onboarding-activation.test.ts`, covering the sequencing fix
directly, the 409/422 gates, zero-opening-position and nonzero-lot/nonzero-AP-opening-position
activation, idempotent re-call, post-activation visibility across `GET /properties`/dashboard, and
cross-organisation isolation; full backend suite green aside from the already-documented
connection-pressure flakiness in unrelated files, reconfirmed passing in isolation).

## Phase 7 — SP98390 acceptance + customer demo (backend scope done, 10 December 2026)

Run the real scenario end-to-end in an isolated environment once Phases 1–6 exist; produce the extraction
accuracy / manual-intervention / discrepancy / reconciliation / post-activation-validation reports the brief's
§13 requires, using the Phase 0 assessment's §6/§7 findings as the starting discrepancy list (independently
re-verify rather than just replaying them).

**Done this round:** a new `GET /onboarding-sessions/:id/acceptance-report` composes the existing
cross-document reconciliation and financial-setup reconciliation checks, plus a small number of
genuinely new ones (document-category coverage against the 14 expected types; joint-ownership
provisionality; a human-verification checklist for the two criteria — rescinded-motion legal
status, accrued-interest exclusion — that aren't automatable from structured data alone). A new
sanitised, SP98390-shaped fixture scenario (`test/integration/onboarding-acceptance-sp98390.test.ts`)
exercises all 11 of §14's criteria programmatically where feasible. Full results:
`docs/architecture/onboarding-phase7-acceptance-report.md`.

**Not done this round, flagged not dropped:**
- The **real-document pass**: the actual SP98390 source files were found to still exist locally
  (same path Phase 2's completion report used), but running the live upload→AI-extraction
  pipeline against them is a consequential action (real customer PII, live AI calls) deliberately
  left for an explicit decision rather than run silently — see the acceptance report's own
  "Real-document pass" section.
- The **customer-demo UI**: the onboarding wizard (`waslproperty-frontend`) has screens only
  through Phase 3 (scheme/lots, people) — financial setup, reconciliation/exceptions, and
  approval/activation have no UI yet. A real customer demo needs those three wizard steps built
  first, Stitch-first per `waslproperty/CLAUDE.md` — separate frontend-repo work, not performed
  this round.
