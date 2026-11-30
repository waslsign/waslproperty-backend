# Intelligent End-to-End Scheme Onboarding — Phase 0 Assessment

**Status:** Approved by product owner. §15's seven decisions are resolved — see "Product owner decisions" below.
Phase 1 implementation is now proceeding under a separate backlog document
(`onboarding-implementation-backlog.md`). This document is retained as the historical Phase 0 record; where a
decision below supersedes something stated in the original §1–14 sections, the decision wins.

## Product owner decisions (resolves §15)

1. **AP/Creditor model — approved, broader than the minimal recommendation.** Build a full reusable operational
   AP foundation (supplier register, supplier invoices, invoice-level outstanding balances where evidence
   exists, fund/expense-account allocation, dates, payment recording/allocation, aged payables, migrated opening
   payable balances, GL integration, duplicate-liability prevention) — not just an aggregate opening balance.
   Split into **Phase 4A — Accounts Payable Foundation** and **Phase 4B — Financial Onboarding**. Post-onboarding,
   the strata manager must be able to manage/settle migrated creditor balances through normal operations. Where
   invoice-level evidence is unavailable, support explicitly-identified migrated payable balances without
   fabricating invoices. Advanced payment automation and unrelated procurement are out of scope.
2. **Ownership percentages — approved.** Add an optional ownership-share field to `PropertyMembership`. Support
   joint ownership with unknown shares (never assume equal). Validate percentages only when explicitly provided;
   never conflate with registered unit entitlements or let them alter levy calculations.
3. **Interest on arrears — approved for migrated-balance support only.** No automatic ongoing interest
   calculation in this milestone. Keep recognised interest receivables distinct from accrued-but-unrecognised
   interest — SP98390's $92.54 must not inflate recognised balance-sheet assets. Ongoing interest calculation
   stays on the financial roadmap (ADR-027), unresolved by this feature.
4. **Maker-checker — approved, genuine enforcement.** The user who submits a financial migration for approval
   must not be able to approve their own submission. Reuse existing roles/capabilities wherever possible. Keep
   non-financial onboarding verification simple — no per-field approval theater. Any change to previously
   approved financial information invalidates that approval.
5. **Missing documents — do not delay development.** Proceed with available documents. Missing strata
   roll/lot roll/accounting evidence must be explicitly surfaced in the onboarding checklist, not hidden.
   Provisional ownership data stays reviewable and correctable later — never marked complete, never permanently
   locked. Distinguish activation-blocking gaps from optional-later gaps.
6. **Document-type coverage — prioritized to the 14 types needed for SP98390 end to end** (registered strata
   plan; lot entitlement CSV; strata roll/lot roll; non-financial and financial intake forms; balance sheet;
   income & expenditure; fund balances; cash management; approved budgets/levy schedules; levy & arrears;
   creditors/aged payables; bank statements/reconciliation; trial balance/GL). Extend the existing M15 pipeline
   — no parallel document-intelligence architecture. Deterministic extraction preferred for structured documents;
   AI only where interpretation/classification/ambiguity resolution is genuinely needed. Support PDF, scanned
   PDF, CSV, and XLSX (XLSX parsing is new — no existing dependency).
7. **Background processing — approved: durable, database-backed.** No Redis/SQS/new infrastructure without a
   concrete justified need. Must support persistent job status, batch + per-document progress, safe retries,
   restart recovery, concurrency limits, idempotency, timeouts, AI execution budgets, audit logging, and
   duplicate-extraction/activation prevention. A batch-status row alone is explicitly rejected as insufficient —
   individual jobs must recover safely after a server restart.

**Financial migration strategy**: cut-off-based migration (§8's original recommendation) approved in principle,
with an explicit requirement to preserve pre-cutover current-financial-year income/expenditure alongside the
migration-date opening position, so a scheme onboarded mid-year can still produce meaningful full-year and YTD
statements. Worked debit/credit examples are required before Phase 4B implementation — see the backlog document.
For SP98390, the test baseline cut-off is **20 November 2026** (subject to verification); the $599.50 of
creditor invoices dated 22–27 November 2026 are treated as post-cutover activity, not part of the opening
balance.

**UX**: one unified eight-stage journey (Getting started → Bulk document upload → Automated extraction → Scheme
and lots → People and ownership → Financial setup → Reconciliation and exceptions → Final approval and
activation) — not three wizards bolted together. Document-first, exception-driven, autosave/resume, source
previews, field-level provenance, Stitch-first design (brand purple `#662A6F`, Inter).

**Security**: document-processing security (storage, file validation, malware-scanning strategy, tenant
isolation, AI data handling, audit logging, processing limits) is foundation-level work, not a later pass. Real
customer documents/PII never committed to either repo; tests use sanitised fixtures only.

**Status:** Phase 1 scope (approved) — persistent onboarding sessions, draft lifecycle, unified wizard shell, new
scheme + existing-scheme-migration paths, autosave/resume, permissions, secure multi-document upload, document
checklist, durable processing foundation, draft isolation from operational records. Everything else (documents
intelligence for the remaining 12 document types, scheme/lots/people population, AP foundation, financial
onboarding, reconciliation, maker-checker-enforced activation) is Phase 2 onward, out of scope for this round.

---
**Scope:** Audit only. Backend and frontend inspected read-only; no code was written or modified for this document.
**Acceptance scenario:** SP98390 (real customer scheme, NSW, 8 lots) — see §14. The scheme's underlying source
documents live only in `~/Downloads/` on the author's machine; this document reproduces figures and dates needed
to illustrate findings but **omits the scheme's TFN, both real bank account/BSB numbers, and individual owner
names** (referred to by lot number instead) per the brief's own data-handling rules (§14 "Security and privacy").

---

## 1. What WaslProp already supports

WaslProp's financial/strata core is mature (M11–M16.8 shipped) and directly relevant, not a blank slate:

| Capability | Status | Backing |
|---|---|---|
| Scheme/property creation, strata classification | Full | `Property` model, `strata.service.ts` |
| Lots + unit entitlements | Full | `Space` model, `strata.calculations.ts` (reconciliation) |
| Owners/joint owners/tenants (multiple per lot, one person/multiple lots) | Full *except ownership %* | `PropertyContact`/`PropertyMembership` |
| Property managers, agents, committee members | Full | `PropertyRole` enum + capability catalogue |
| Financial years/accounting periods (never hardcoded FY) | Full | `FinancialConfiguration`, `AccountingPeriod` |
| Chart of accounts, CSV import | Full | `AccountingAccount`, `account-import.service.ts` (dry-run→apply) |
| Funds (Admin/Capital Works/Other) | Full | `FinancialFund` |
| Opening balances (fund- and lot-level) | Full, immutable once active | `FinancialOpeningBalance`, `LotOpeningPosition`, `OpeningJournalService` |
| General ledger/journals | Full, strong idempotency | `JournalEntry`/`JournalLine`, `@@unique([propertyId, sourceType, sourceId, sourceEventVersion])` |
| Bank accounts/reconciliation (CSV import, matching, reconciliation) | Full (M16.7) | `BankAccount`/`BankTransaction`/`BankReconciliation` |
| Budgets (draft→approved→active→superseded, CREATED vs IMPORTED) | Full | `FinancialBudget` |
| Levies, largest-remainder rounding (guaranteed exact sum) | Full | `LevySchedule`/`LevyInstallment`, `levy-allocation.ts` (ADR-022) |
| Arrears/ageing (computed live, never cached) | Partial — **no interest calculation** | `arrears.service.ts` |
| Financial statements (I&E, Balance Sheet, Property Summary, Owner Statement) | Scoped/implemented (FIN-021) | `financial-reports.service.ts` |
| Document storage, generic by design | Full | `PropertyDocument`, S3 presigned |
| **AI document intelligence pipeline (OCR → classify → extract → vision-fallback → validate → draft → confirm)** | **Full, working, tested — one document type** | `property-documents/nsw-strata-plan/*` (internally "M15") |
| Org permissions/tenant isolation (404-not-403, capability catalogue) | Full, consistent | `requireCapability`, `getOwnedProperty` pattern everywhere |
| Masking pattern for sensitive fields (bank identifiers never persisted raw) | Full, reusable | `maskAccountIdentifier`, `src/platform/privacy-policy.ts` |
| CSV import discipline (preview→apply, SHA-256 dedup, all-or-nothing transaction) | Full, reusable template | `bank-import.service.ts`, `account-import.service.ts` |
| Three separate onboarding precedents (strata-enable wizard, AI document pipeline, financial-setup wizard) | Each full on its own | `strata.service.ts`, `property-documents.service.ts`, `financials.service.ts` |

**Frontend**: matching wizard pattern (`useState<Step>` + `StepIndicator`, one real mutation per step, no
client-only draft) used identically by `StrataSetupWizardPage` and `FinancialSetupWizardPage`; a near-complete
analog for the new feature's document-upload-and-review steps already exists end-to-end in
`StrataPlanOnboardingPage.tsx` (upload → AI review with per-field provenance pills + "view source page" link →
editable reconciliation table → atomic confirm).

**The single most important finding**: this is not a greenfield build. The hardest parts — bulk document
intelligence with human-in-the-loop review — already have a proven, tested reference implementation for one
document type. The job is to **extend that pipeline** to more document types and **compose** the three existing
wizards into one guided flow, not build a parallel system.

## 2. What is missing

Three genuine, confirmed gaps with real design impact on this feature:

1. **Supplier/Creditor/Accounts Payable — no model exists at all.** No `Supplier`, `Invoice`, or `AccountsPayable`
   table anywhere in the schema. `PostingRole.ACCOUNTS_PAYABLE` is a reserved enum value with zero producers.
   Confirmed in `docs/architecture/financial-requirements-traceability.md`: FIN-016 (supplier invoices/AP) is
   "Planned," bucketed in the open-ended backlog. **SP98390 has $9,331.30 in real outstanding creditor invoices**
   (§14) — there is nowhere in the current data model to migrate that into beyond the undifferentiated
   `LotOpeningPosition`/opening-balance mechanism, which is lot-receivable-shaped, not supplier-payable-shaped.
2. **Ownership-percentage / split ownership is not modelled.** `Space.entitlementValue` is one number; joint
   owners co-hold it undivided via multiple `PropertyMembership` rows, with no field for "Owner A: 60%, Owner B:
   40%." SP98390 has 7 of 8 lots with joint owners — none of the source documents state a split percentage either
   (a genuine information gap, not just a schema gap — see §7).
3. **No interest calculation on arrears.** Confirmed via code search — `arrears.service.ts` has zero
   references to interest/principal distinction; the traceability doc marks it explicitly Deferred pending a
   confirmed NSW rate/schedule (ADR-027). SP98390's own Levy & Arrears Position Report **already computes**
   $92.54 of accrued interest per lot — migrating that figure requires a place to record it as interest
   specifically, not folded into principal.

Secondary, lower-impact gaps:
- No generic multi-file/batch upload UI component anywhere in the frontend (both existing upload patterns are
  single-file).
- No bulk/CSV import for properties, lots, or people (manual one-at-a-time forms only) outside the single-document
  AI pipeline's atomic lot creation.
- No true maker-checker (enforced-distinct-approver) pattern anywhere — only capability-gated workflow stages
  (`financials.manage` vs `financials.approve`) that a role config *could* split across two people, but nothing
  enforces that the approver isn't the same person as the submitter.
- No job queue — background work is in-process `setInterval(...).unref()` polling with a self-heal-on-read
  fallback for stuck document analysis, not real job recovery. A bulk multi-document onboarding batch will
  outgrow this.
- No audit trail or rate limiting on the document-AI pipeline's own calls (only conversational AI is audited).
- No XLSX parsing capability anywhere (no `xlsx`/`exceljs` dependency) — CSV only.
- No virus/malware scanning anywhere in the codebase.
- No committed design-system doc — only CLAUDE.md's "Stitch-first" policy (purple `#662A6F`, Inter, 5-bucket
  badge-tone vocabulary). The new wizard must go through Stitch before implementation, not be designed ad hoc.

## 3. What requires enhancement

- **`PropertyDocumentType` enum**: currently exactly one value (`NSW_STRATA_PLAN`). Needs new entries per new
  document type the onboarding wizard accepts (balance sheet, levy/arrears report, creditors report, budget,
  bank statement, etc.), each with its own classifier marker set and interpreter prompt/schema — the *pipeline
  shape* is reusable, the classification markers and extraction schemas are not.
- **`PropertyMembership`**: needs an optional ownership-share field (and a validation rule for "shares should
  sum to 100% when known, but may be legitimately unknown") to support migrated schemes with joint owners.
- **`LotOpeningPosition`/opening-balance flow**: needs to be extended or paired with a new AP-equivalent
  mechanism once creditors/suppliers exist (see §2.1) — the *existing pattern* (immutable snapshot while
  SETUP_IN_PROGRESS, frozen once ACTIVE, bridged into a real ledger via an idempotent opening journal) should be
  replicated for AP, not reinvented.
- **Document-AI audit/rate-limiting**: extending the pipeline to handle a migrating scheme's full document set
  (potentially dozens of documents, several AI calls each) means the existing `ExecutionBudget` class (built for
  the conversational AI orchestrator but unused by the document pipeline) should be wired in, and `AiAuditEvent`
  coverage should be extended to document-analysis calls.
- **Background processing**: the in-process fire-and-forget pattern needs a real durable-state story for bulk
  multi-document batches — not necessarily a full queue system, but at minimum a batch-level status row that
  survives a restart mid-run (the existing single-document self-heal-on-read is not sufficient at batch scale).

## 4. What can be automated

- Document classification (extending the existing evidence-based regex-marker classifier pattern per new type).
- Structured field extraction from clean, text-based PDFs/CSVs (deterministic parsing preferred; AI only for
  OCR'd/scanned or free-text documents — matches the brief's own "prefer deterministic parsers" instruction and
  the existing codebase's established preference).
- Cross-document consistency checks that are purely arithmetic (totals reconciling, aggregate entitlement
  matching, fund-balance ties) — these are mechanical and were independently re-derivable by hand in §14 below.
- CSV column-duplicate detection and safe-default handling (the entitlement CSV's duplicate "Unit No" header is
  exactly the kind of structural issue the CSV importer's existing RFC4180 parser + explicit-mapping discipline
  already handles well in the bank/CoA importers).
- Draft-to-record assembly once a human has confirmed the draft (the existing `confirm()` pattern — atomic,
  idempotent, transaction-wrapped).

## 5. What requires human verification

- Final confirmation of scheme identity and the entitlement schedule (brief's own requirement, already matched
  by the existing wizard pattern's explicit confirm step).
- Any field where source documents disagree or where the document itself flags a correction (e.g. SP98390's
  Creditors Report self-correcting an invoice date typo from its own source Excel register — a human should see
  and confirm that kind of correction, not have it silently applied).
- Ownership splits/percentages whenever not explicitly stated (never infer equal shares — brief's own rule, and
  there is genuinely no data to infer from for 7 of SP98390's 8 lots).
- The "which 'ACG reported' figure is the real opening balance" kind of ambiguity found in §14 — three different
  documents each expose a differently-scoped number under similar labels; a human must pick the right one for
  each onboarding field, not a heuristic.
- Any value requiring jurisdiction-specific legal/accounting judgment (arrears interest rate/methodology,
  whether a disputed invoice is excluded, whether a rescinded special levy is truly moot) — the brief is explicit
  that the Stratafy intake form's own values (e.g. "10% p.a., 45 days from levy creation") are not proof of
  statutory compliance and must not be treated as authoritative without validation.
- The maker-checker sign-off this brief requires for financial activation — since no enforced distinct-approver
  mechanism exists today (§2), a reviewer-assignment UI alone does not guarantee separation of duties; that
  needs explicit product-owner direction on whether to build real enforcement or accept today's capability-gated
  convention as "good enough."

## 6. Information extractable from each SP98390 document

(Full per-document detail is in the working audit notes; summarized here by document → target field, matching the
customer's own `Onbarding_Steps.xlsx` taxonomy — Plan setup / Lot Owners setup / Financial Setup / Data Entry.)

| Document | Primary fields it can populate |
|---|---|
| Strata Plan PDF (NSW LRS-registered) | Scheme number, address, LGA, registration date, freehold/leasehold status, full entitlement schedule (aggregate 1000, 8 lots) — this is the **authoritative** source for Plan setup |
| Lot Entitlements CSV | Cross-check of the Strata Plan's entitlement schedule (matches exactly) |
| Stratafy NonFinancial intake form | Company/manager contact details; references two attachments **not actually provided** (strata roll, lot roll CSV) — see §7 |
| Stratafy Financial intake form | Financial year start date, ABN/TFN, opening equity per fund, links to the other financial reports — but its own "cash at bank" field is **mislabeled** (see §7) |
| Agreed Building Budget & Levy Schedule | Approved budget line items, per-lot quarterly levy schedule with current owner names, full governance history of subsequent (mostly rescinded) motions |
| Cash Management Report | True physical bank balance, fund-level cash split, historical cash-outflow categories, near-term liquidity gap |
| Fund Balances Statement (both versions) | Opening/closing equity per fund, reconciliation ladder back to the managing agent's own reported figures |
| Levy & Arrears Position Report | Billed/paid/arrears/interest, split by fund and by lot |
| Reconciled Balance Sheet | The authoritative consolidated financial position — assets, liabilities, receivables, net equity, all tying to the other reports |
| Creditors Report & Aged Payables | Supplier identity, 54-invoice aged schedule, reconciliation ladder to the balance sheet's liability line |
| `Onbarding_Steps.xlsx` | Not scheme data — it's WaslProp's own target-field taxonomy, used as the mapping key above |

## 7. What information is missing or inconsistent

**Referenced but genuinely not provided** (do not assume contents, per the brief's own instruction):
- A separate strata roll PDF and lot-roll CSV, both explicitly referenced as attachments in the customer's own
  intake form but not among the files supplied — these would most plausibly carry the actual owner mailing/contact
  detail and a second, independent entitlement source; without them, ownership data below is **provisional**.
- A general ledger / trial balance extract — the intake form has an explicit field for it, left blank.
- Scheme "SP38591," referenced only as a "clone settings from" source in the intake form — no data on what was
  actually cloned.

**Independently discovered discrepancies** (not told in advance, found by re-deriving every total):
1. The Stratafy Financial intake form's "Current Cash at bank amount" field (Admin −$388.76, Capital Works $250)
   is **not actually cash** — it exactly matches the FY27 YTD operating *surplus/deficit* figure from one of the
   two Fund Balances Statement versions, not the real physical cash position (Admin −$1,549.44, Capital Works
   $1,909.68, per the Cash Management Report and Reconciled Balance Sheet, which agree with each other). This is
   exactly the kind of mislabeled-field risk the brief's own worked example anticipates, and it's real, not
   hypothetical — if ingested literally, every fund's opening cash would be wrong by roughly $1,100–$1,700.
2. Two near-duplicate "Fund Balances Statement" files exist, differing only by one added column — a genuine
   version-conflict pattern, not a data error, but exactly the kind of "duplicate or near-duplicate reports" the
   brief asks the system to detect on its own.
3. The two "Strata Plan.pdf" files (differently spaced filenames) are byte-for-byte identical — confirmed via
   checksum.
4. Three different documents each surface a differently-scoped "managing agent reported" figure under similar
   labels (a cash-only number, an equity/ledger number, and the final reconciled number) — each is individually
   correct for what it measures, but collapsing them into one onboarding field without checking which is which
   would silently corrupt the opening position.
5. A special-levy motion recorded at $7,800 for a disputed CCTV invoice doesn't match the invoice's own actual
   amount ($7,793.78) by $6.22 — unexplained in the source documents.
6. One supplier appears split across two differently-named expense categories in the cash-outflow report, making
   it impossible to independently re-derive that supplier's lifetime total from that report alone (the creditors
   report's own total is authoritative, but doesn't reconcile cleanly against the cash-management categorization).
7. The approved annual budget's effective period starts 1 September 2024, but the levy billing report's own
   billed-period range starts four months later (1 January 2025) — the gap is never explained in any source
   document, and is a plausible contributor to the fund's existing opening deficit.
8. The entitlement CSV has a duplicate "Unit No" column header — harmless here (both copies hold the same value)
   but an ambiguous schema.
9. One invoice-count figure in the creditors report's own reconciliation ladder is internally inconsistent with
   how later rows in the same ladder count invoices (a presentation bug in the source document, not a WaslProp
   data problem).

**Positive finding**: the scheme's core numbers are genuinely well cross-validated across documents — total
entitlements, opening equity, closing balances, and total outstanding creditors all tie out exactly across
every document that states them, including three-decimal-precision reconciliation ladders that independently
re-sum correctly. This is a real, largely self-consistent dataset once the mislabeled/ambiguous fields above are
corrected by a human reviewer — not a dataset requiring fabrication to make work.

## 8. Recommended financial migration architecture

Of the four approaches the brief lists, **"opening balances at a selected migration cut-off" (approach 2),
combined with the existing fund/lot opening-balance mechanism**, is the right fit for SP98390 and for WaslProp's
current capabilities — for concrete reasons, not a default preference:

- WaslProp's own `FinancialConfiguration.cutoverDate` concept already means exactly this: "authoritative records
  begin here," with no fabrication of pre-cutover transaction history. This is a first-class, already-shipped
  mechanism (`OpeningJournalService` turns the snapshot into a real, idempotent, balanced GL opening journal) —
  reuse it directly rather than building a new one.
- SP98390's source documents are themselves summary-level for history (fund balances, a levy/arrears *position*,
  a creditors *aged schedule*) — not a transaction-by-transaction ledger. Attempting full historical transaction
  migration (approach 1) would require fabricating invoice-level and payment-level detail that doesn't exist in
  the supplied documents (the brief explicitly forbids this), so approach 1 is not viable for this scheme without
  the missing general-ledger extract.
- The existing receivable/payable distinction in WaslProp's opening-balance model (`amountOwing`/`creditBalance`
  as separate non-negative columns, never one signed number) already matches exactly what this scheme's own
  reports need to carry forward: principal arrears, separately disclosed accrued interest, and (once an AP model
  exists — see §2) a supplier-payable opening balance.

**What this recommendation does NOT solve, and needs explicit product-owner direction (see §15)**:
- There is no AP-equivalent opening-balance mechanism today. Either (a) build a minimal AP opening-balance
  record as a prerequisite for this feature, or (b) migrate SP98390's creditor balance as an undifferentiated
  lump adjustment against the relevant expense accounts via the existing opening journal, accepting that
  individual invoice-level creditor tracking won't exist until AP is built. Recommendation: (a), scoped narrowly
  (an opening AP balance per fund, not a full supplier/invoice subsystem), because the brief's own acceptance
  criteria require the *option* to track invoice-level creditor data where evidence supports it, and SP98390's
  Creditors Report does supply invoice-level detail for 54 invoices.
- Accrued arrears interest has nowhere accounting-correct to land until interest-on-arrears exists in some form.
  Recommendation: record it as a separate, explicitly-labelled "migrated accrued interest" line within the
  existing opening-balance mechanism (not combined with principal), without implying WaslProp will continue
  accruing interest automatically post-migration unless/until that capability is separately built and approved.
- Ownership percentage: migrate joint owners as currently modelled (undivided co-holding of the lot's full
  entitlement) and record the *absence* of a verified split as an explicit, visible gap on the scheme's record —
  never infer a default 50/50 or proportional split.

## 9. Proposed onboarding UI/UX

Compose the three existing wizards and the existing document-AI review pattern, rather than designing new
interaction patterns:

- **Entry point**: follow `StrataPlanOnboardingPage`'s exact precedent — an unscoped route
  (`/properties/new/onboarding` or similar) for "create a new scheme via document upload," since the property
  doesn't exist yet at the start of this flow. A property-scoped `/properties/:propertyId/onboarding` variant
  for the "migrate into an existing property" path, following the same single-route-with-internal-step-state
  convention every existing wizard in this app uses (no route-per-step).
- **Shape**: `useState<Step>` + the shared `StepIndicator` component, one real backend mutation per step (no
  client-only draft that can be lost), a final step with an explicit "I confirm this is accurate" checkbox before
  the irreversible activation call — exactly `FinancialSetupWizardPage`'s pattern.
- **Document upload step**: new ground (no existing multi-file batch upload component), but should reuse the
  established idioms from the two existing single-file patterns: drag/drop zone, per-file status badges using
  the existing `Badge`/tone vocabulary (READY/DUPLICATE/ERROR, matching `ImportBankStatementPage`'s convention),
  and the existing document-checklist concept the brief itself asks for.
- **Document review step**: directly reuse `StrataPlanOnboardingPage`'s provenance-pill pattern (EXTRACTED /
  NEEDS_REVIEW / USER_ENTERED badges next to every field, each linking back to the source PDF page) — this is
  the single strongest piece of reusable UI in the whole audit.
- **Editable lot/entitlement and ownership tables**: follow the established `<table>` + inline `<Input>` cells +
  local-array-state idiom (not a modal editor) used by both `LotsReviewStep` and `FinancialSetupWizardPage`'s lot
  table, including the warning-highlight-on-edited-cell and live declared-vs-calculated-total reconciliation
  already built there.
- **Financial reconciliation review**: match the FIN-021 visual vocabulary exactly — `Badge tone="warning"` for
  "provisional, period still open," the plain labeled-row convention for showing a balance-check difference
  rather than a special component, `StatTile` for glance figures.
- **Exception/discrepancy workspace**: new ground, but should be built on the existing `Badge`/severity
  (INFO/REVIEW/BLOCKING) vocabulary already used by the strata-plan validation step, grouped by the brief's own
  taxonomy (blocking / needs-review / warnings / missing-optional / reconciled).
- **Design process**: per CLAUDE.md's standing policy, every new screen must be designed in the existing Stitch
  project before implementation — this applies to this feature like any other, no exception for its size.

## 10. Database and API changes

Expected schema additions (illustrative, not final — to be designed in detail only after this assessment is
approved):

- `PropertyDocumentType` enum: new values per accepted onboarding document type.
- `PropertyMembership`: optional ownership-share field + a "share unknown" flag (never defaulted).
- A new onboarding-session/draft entity (per the brief's §11 lifecycle: Draft → Processing → Ready for review →
  Requires attention → Awaiting financial approval → Ready to activate → Activating → Active → Activation
  failed → Cancelled), isolated from operational tables until activation — following the existing
  `PropertyDocument`/`DocumentAnalysis` append-only-snapshot pattern for how extracted data is stored before
  confirmation.
- If approved per §8: a minimal Supplier/Creditor model and an AP opening-balance mechanism mirroring
  `LotOpeningPosition`'s existing shape (immutable while setup-in-progress, frozen once active, bridged into the
  ledger via an extension of `OpeningJournalService`).
- New capability names for the onboarding feature itself (e.g. an `onboarding.manage`/`onboarding.approve` pair,
  or reuse of `strata.manage`+`financials.manage`/`financials.approve` depending on the product-owner decision
  on maker-checker in §15) — capabilities are currently hand-mirrored between backend and frontend with no
  shared package, so whichever names are chosen need to be added in both places.

API surface: new endpoints for session creation, per-document upload/classification/extraction status, draft
field correction, reconciliation/exception listing, reviewer assignment, and the atomic confirm/activate
endpoint — following the existing `property-documents` controller's shape (presign → register → poll status →
confirm) as the template, extended to a multi-document, multi-stage session rather than a single document.

## 11. Implementation phases and dependencies

Broadly matching the brief's own proposed phases, annotated with what's already available to shorten each:

- **Phase 1 (Foundation)**: onboarding session entity, draft lifecycle, wizard shell — mostly new, but the wizard
  shell pattern itself is a direct copy of existing conventions (fast).
- **Phase 2 (Document processing)**: extend the existing M15 pipeline's classifier/interpreter/validation shape
  to new document types — faster than building from scratch, but each new document type still needs its own
  classification markers and extraction schema (real, per-type work, not a one-time generalization).
- **Phase 3 (Scheme/lots/people)**: mostly composes the existing strata-enable service + the AI pipeline's
  lot-creation logic; ownership-percentage gap (§2) needs its own small schema/validation change first.
- **Phase 4 (Financial onboarding)**: largest phase. Depends on the AP decision in §8/§15 being made before this
  phase can be scoped precisely — building it against the wrong assumption here would be the most expensive
  mistake to unwind later.
- **Phase 5 (Reconciliation/approvals)**: depends on the maker-checker decision in §15.
- **Phase 6 (Activation)**: extends the existing atomic-confirm pattern; needs the batch-level durable-state
  improvement noted in §3 before it can be trusted at multi-document scale.
- **Phase 7 (SP98390 acceptance)**: depends on obtaining the two missing attachments (§7) or an explicit
  product-owner decision to proceed without them and flag ownership data as provisional indefinitely.

Hard dependency ordering: the AP data-model decision (§8/§15) blocks Phase 4 design; the ownership-share schema
change blocks Phase 3's "verified ownership" step; ADR-018's unresolved GST/year-end-close decisions (unrelated
to this feature, already flagged in prior financial-architecture work) should remain untouched and unresolved
by this feature, exactly as this session's standing financial-program convention requires.

## 12. Estimated development effort

Given the significant head start (§1) versus the genuine new-ground items (§2), this is a large feature but not
a from-scratch one. A rough order-of-magnitude, to be refined once §15's decisions are made (effort for Phase 4
in particular is highly sensitive to the AP-model decision):

- Phase 1 (Foundation): small-to-medium — mostly composing existing patterns.
- Phase 2 (Document processing, per new document type): medium per type, several types needed — this is the
  single largest multiplier in the whole project, since each new document type is real, non-generalizable work.
- Phase 3 (Scheme/lots/people): small-to-medium.
- Phase 4 (Financial onboarding): large — the biggest single phase, and its size depends directly on the AP
  decision.
- Phase 5 (Reconciliation/approvals): medium, larger if real maker-checker enforcement is required.
- Phase 6 (Activation): small-to-medium, assuming the existing atomic-confirm pattern is extended rather than
  replaced.
- Phase 7 (SP98390 acceptance + customer demo): small, assuming the missing attachments are obtained promptly.

This document deliberately does not convert the above into calendar time or headcount — that depends on team
composition and parallelization choices the product owner is better placed to make than this audit.

## 13. Risks and blockers

- **Blocker**: the AP/Creditor data-model gap must be resolved by decision before Phase 4 can be scoped —
  building it against a wrong assumption here is the costliest possible mistake to make early.
- **Blocker**: the two referenced-but-missing attachments (strata roll, lot roll CSV) mean SP98390's ownership
  data is currently provisional; Phase 7 acceptance cannot fully close out without them or an explicit decision
  to proceed with provisional ownership data flagged indefinitely.
- **Risk**: the in-process, no-queue background-processing pattern is already a known, documented limitation for
  the single-document case; a bulk multi-document onboarding batch will stress it harder — needs a (modest, not
  necessarily a full queue system) durability improvement before Phase 6, or batch processing will be fragile
  across server restarts.
- **Risk**: no true maker-checker exists today; if the business genuinely needs enforced separation of duties for
  financial activation (not just capability-gated stages), that's new security-relevant design work, not a reuse
  of anything existing — likely to expand Phase 5's scope if required.
- **Risk**: extending AI document extraction to new document types multiplies classifier/prompt work per type
  (not a one-time generalization) — document-type coverage should be prioritized deliberately (most-common
  documents first) rather than attempted exhaustively up front.
- **Risk**: real customer PII/financial data (this scheme's TFN, bank details, owner names) must never reach
  committed fixtures, public demos, or logs — the existing masking pattern (`maskAccountIdentifier`,
  `privacy-policy.ts`) is reusable, but this discipline needs to be actively enforced throughout implementation,
  not assumed.
- **Not a blocker, but worth tracking**: `docs/architecture/financial-requirements-traceability.md`'s summary
  table has at least two stale rows (bank reconciliation and arrears-reminder dispatch both show "Planned"/
  "Deferred" despite being fully shipped) — a documentation-hygiene item independent of this feature, flagged so
  it isn't mistaken for a real capability gap during Phase 4/5 planning.

## 14. SP98390 acceptance criteria

Acceptance for the SP98390 scenario should require, at minimum:

1. All eight lots and the exact 1,000-aggregate entitlement schedule imported and verified against the
   registered Strata Plan (the authoritative source), with the entitlement CSV's duplicate-column issue handled
   without silently dropping data.
2. The byte-identical duplicate Strata Plan file pair detected and surfaced, not imported twice.
3. Opening fund equity (Administrative and Capital Works) imported from the correct source (the Fund Balances
   Statement / Reconciled Balance Sheet — **not** the Stratafy intake form's mislabeled "cash at bank" field,
   which this assessment independently discovered does not actually represent cash).
4. The true physical bank cash position and the inter-fund borrowing relationship between the two funds
   represented distinctly from fund equity (three numerically different "ACG reported" figures must not be
   conflated — see §7).
5. Outstanding creditor balance ($9,331.30 across 54 invoices as of the later cut-off) represented without
   double-counting against the booked-accrued-expense portion already reflected in the balance sheet — contingent
   on the AP data-model decision in §8/§15.
6. Levy arrears represented with principal and interest kept separate, and the excluded disputed invoice and
   excluded accrued interest treated exactly as the source documents themselves treat them (excluded from
   recognised liabilities/assets), not silently included.
7. The rescinded special-levy motions and the one passed special levy reflected with their correct legal status
   — no rescinded amount treated as active.
8. Ownership recorded as provisional (joint owners, no verified split) with the two missing source attachments
   explicitly flagged as not obtained, not silently treated as complete.
9. A reconciliation report that independently re-derives (not just restates) the scheme's own cross-document
   totals and surfaces every discrepancy found in §7 of this document, plus any the system discovers on its own
   that this audit didn't.
10. Post-activation, the scheme's own generated financial statements (via WaslProp's real `financial-reports`
    engine) reconcile to the approved migration position — not to a hardcoded import of the source PDFs' numbers.
11. No fabricated data anywhere: no invented ownership split, no invented general-ledger transaction detail, no
    assumed contents for either missing attachment.

## 15. Decisions requiring product-owner approval

1. **AP/Creditor model**: build a minimal Supplier/Creditor + AP-opening-balance mechanism now (recommended,
   §8), or migrate SP98390's creditor balance as an undifferentiated opening adjustment and defer real AP
   indefinitely? This decision gates Phase 4's scope and effort most directly of anything in this document.
2. **Ownership-percentage schema**: add an optional share field to `PropertyMembership` now, even though no
   source data currently populates it for SP98390? (Recommended — it's a small, additive schema change, and the
   absence of data for this scheme doesn't mean future migrated schemes won't have it.)
3. **Interest-on-arrears treatment**: record SP98390's already-computed $92.54 accrued interest as a distinctly
   labelled migrated balance without building ongoing automatic interest calculation (recommended, scoped
   narrowly), or treat this feature as the trigger to finally resolve ADR-027's deferred interest-calculation
   design? The latter would expand scope significantly beyond onboarding.
4. **Maker-checker enforcement**: accept today's capability-gated-stage convention (`financials.manage` vs
   `financials.approve`, assignable to different people but not enforced as such) as sufficient for this
   feature's reviewer-assignment requirement, or build genuine enforced separation of duties? This materially
   changes Phase 5's size.
5. **Missing attachments**: should implementation/acceptance wait on obtaining the strata roll PDF and lot-roll
   CSV from the customer, or proceed with ownership data explicitly and permanently flagged as provisional for
   this scheme?
6. **Document-type coverage priority for Phase 2**: which document types should the extraction pipeline support
   first, given that each is non-generalizable, dedicated work? (This document's own §6 table is a reasonable
   starting prioritization based on which document types actually populate the most target fields for SP98390,
   but other migrating schemes may have a different document mix.)
7. **Background-processing durability**: is a modest batch-level durability improvement (short of a full job
   queue) sufficient for Phase 6, or does the business want to invest in real queue infrastructure as part of
   this feature rather than as a separate future initiative?

---

*Stop point: per the Phase 0 brief, implementation does not begin until the architecture, financial migration
strategy, and user experience proposed above — and the seven decisions in §15 — have been reviewed and approved.*
