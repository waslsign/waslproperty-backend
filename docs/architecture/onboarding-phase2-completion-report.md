# Intelligent Scheme Onboarding — Phase 2 Completion Report

Companion to `onboarding-implementation-backlog.md`'s Phase 2 summary. This is the completion-gate deliverable:
implementation summary, extraction coverage matrix, actual SP98390 validation results (accuracy + discrepancies),
security review, known limitations, and Phase 3 readiness. Written at the Phase 2 completion gate — work stops
here pending separate approval to begin Phase 3.

No real customer document content (TFN, ABN, bank BSB/account numbers, or any other personal identifier) is
reproduced anywhere in this report — only scheme-level financial facts (totals, counts, categories), which are
not personal identifiers.

## 0. Screenshots

`docs/architecture/screenshots/phase2/` — captured live against the running app:

- `01-create-property-two-entry-points.jpg` — the consolidated Add Property page (two entry points only).
- `02-migrate-pathway-property-picker.jpg` — the now-reachable "Migrate an existing scheme" pathway with its new
  property picker, and the redesigned compact single-line step indicator (9 steps, no wrapping).
- `03-extraction-review-step.jpg` — the new Step 3 workspace: blocking-issue banner, exception-driven "Needs
  your review" cards with inline correction, collapsed "everything else looks good" section. Seeded with
  generic placeholder figures for this screenshot — no real document content.

## 1. Implementation summary

Extended the existing M15 pipeline (classify → interpret → vision-fallback → validate) across all 14 onboarding
document categories, via a new, reusable `CategoryExtractionContract` abstraction
(`src/modules/onboarding/processing/extraction/`) rather than a parallel architecture:

- **`REGISTERED_STRATA_PLAN`** — calls directly into the existing, already-complete
  `property-documents/nsw-strata-plan` pipeline (OCR, AI interpretation, vision fallback, deterministic
  lot/UOE reconciliation). Not reimplemented.
- **`LOT_ENTITLEMENT_SCHEDULE`, `TRIAL_BALANCE_OR_GENERAL_LEDGER`** — deterministic CSV/XLSX parsers (no AI
  call; confidence is always HIGH, since a structured cell read has no OCR-style uncertainty).
- **The remaining 11 categories** — a shared, generic AI interpreter (`ai-interpreter.ts`) parameterised by a
  per-category zod schema + prompt, never a hardcoded SP98390 value. Every contract's prompt is written to
  describe the GENERAL shape of that document type (e.g. "a balance sheet has fund balances, assets,
  liabilities"), never one customer's specific layout.

New infrastructure this required: XLSX reading (vendored official SheetJS CDN build, `vendor/xlsx-0.20.3.tgz`),
AI-call auditing for document extraction (previously zero coverage), a fail-closed per-session/per-document AI
budget guard, a PII-redaction layer run before any document text reaches the AI provider, near-duplicate/
possible-newer-version detection across documents in a session, a correction-history data model, and a new
API surface + frontend Step 3 "Extraction Review" workspace. Full detail in the backlog doc's Phase 2 section.

## 2. Extraction coverage matrix

All 14 categories now have either a deterministic parser or an AI interpreter contract. "Validated against real
data" means actually run against the real local SP98390 document set (§3), not just unit-tested against
synthetic input.

| Category | Method | Validated against real data | Notes |
|---|---|---|---|
| `REGISTERED_STRATA_PLAN` | Reused M15 pipeline (OCR + AI + vision) | Yes | See §3 — found and fixed a real extraction-completeness bug |
| `LOT_ENTITLEMENT_SCHEDULE` | Deterministic CSV/XLSX | Yes | Exact match against the real CSV |
| `BALANCE_SHEET` | AI interpreter | Yes | Balances; cash/equity/surplus kept distinct |
| `CASH_MANAGEMENT_REPORT` | AI interpreter | Yes | |
| `FUND_BALANCE_STATEMENT` | AI interpreter | Yes (×2, a near-duplicate pair) | Near-duplicate detection confirmed |
| `LEVY_AND_ARREARS_REPORT` | AI interpreter | Yes | Principal vs interest kept separate per lot |
| `APPROVED_BUDGET_OR_LEVY_SCHEDULE` | AI interpreter | Yes | Levy instalment due dates not reliably extracted — known limitation, §5 |
| `CREDITORS_AND_AGED_PAYABLES` | AI interpreter | Yes | All 4 aging buckets + total correctly extracted |
| `NON_FINANCIAL_INTAKE_FORM` | AI interpreter | Yes | Required a classifier marker-weighting fix (§3) |
| `FINANCIAL_INTAKE_FORM` | AI interpreter | Yes | Required a PII-redaction fix (§3) and a per-contract output-token increase |
| `STRATA_ROLL_OR_LOT_ROLL` | AI interpreter | Attempted — no real roll-shaped document in the supplied set | The document the classifier initially (incorrectly) matched to this category was in fact the non-financial intake form (§3's marker fix); no genuine strata-roll/lot-roll document was in the local SP98390 set to validate this contract's happy path against |
| `TRIAL_BALANCE_OR_GENERAL_LEDGER` | Deterministic CSV/XLSX + AI fallback | Not exercised — no trial balance/GL document in the supplied set | Contract and parser exist; schema-tested only |
| `BANK_STATEMENT_OR_RECONCILIATION` | AI interpreter | Not exercised — no bank statement document in the supplied set | Contract exists; schema-tested only |
| `UNCLASSIFIED` | No extraction (by design) | N/A | A legitimate, visible outcome requiring human reclassification — never guessed at |

## 3. Real SP98390 validation results

Ran the actual pipeline (not a mock) against every document in the locally-held SP98390 sample set, through a
throwaway test harness (never committed) that mocked S3 to read the local files directly and used the real
DeepSeek API key, against the Postgres test database. All test rows and any extracted PII were purged
immediately after each run; nothing from this validation is persisted anywhere in this repo.

**Findings the extraction pipeline itself surfaced, independently (not hardcoded to expect them):**

- The lot entitlement CSV: all 8 lots, unit entitlements summing to exactly 1000 — correct.
- The registered strata plan (a scanned PDF): the OCR-only pass initially recovered only 3 of 8 lots from the
  entitlement schedule, correctly flagged as a BLOCKING `UOE_MISMATCH` issue (1000 declared vs 381 calculated)
  rather than silently accepted. Investigating this (per explicit instruction not to assume it was a genuine
  source discrepancy) found a real bug in the shared vision-fallback page-selection logic (§ below) — once
  fixed, the same document reconciles correctly (1000 vs 1000, all 8 lots recovered via the vision fallback,
  confirmed against the real document, not assumed).
- The balance sheet: cash-at-bank, owners' equity, and surplus/deficit were extracted as three distinct figures
  (never conflated), and the sheet balances (assets = liabilities + equity) — the specific risk the brief
  flagged for this document type.
- The levy & arrears report: all 8 lots × 2 funds, with principal and interest kept as separate figures per lot
  — the specific principal-vs-interest distinction the brief flagged.
- The two "Fund Balances" documents (a genuine near-duplicate pair in the supplied set): extracted figures were
  identical between the two, and the near-duplicate detector correctly flagged the pair — even though the two
  documents format their "as of" date differently, which is exactly the kind of same-content-different-
  formatting case a byte-level duplicate check would miss.
- The creditors & aged payables report: all 4 aging buckets and the total extracted correctly.
- The non-financial intake form: initially misclassified as `STRATA_ROLL_OR_LOT_ROLL` because that category's
  single content marker ("strata roll"/"lot roll") matched a mere file-attachment label on the form, while the
  non-financial form's own two genuine content signals had been bundled into one OR-pattern instead of being
  scored independently. Fixed generically (every independent signal now scores on its own, the way every other
  multi-signal category in the classifier already works) — re-run, classified correctly, extracted ~38 named
  and catch-all fields.
- The financial intake form: extraction initially transmitted (and would have persisted) the scheme's real TFN,
  ABN, and bank BSB/account number in plain text as part of its open-ended "capture every other labelled field"
  catch-all. Built a PII-redaction layer (§ security review below) that strips these before the AI call ever
  happens; re-run, the same fields now come back as labelled redaction placeholders, never the real digits. A
  two-column "labels on one line, values on the next" form layout broke the first version of this redaction
  (grabbed the wrong column's number) — found and fixed via direct verification against the real OCR text, not
  assumed correct.

## 4. Security review

- **Prompt injection**: document text is explicitly framed as data, never instructions, in every interpreter's
  system prompt (`ai-interpreter.ts`, and the pre-existing `nsw-strata-plan/interpreter.ts`) — a document
  containing text that looks like an instruction to the model is to be treated as document noise. No
  AI-interpretation call in this pipeline has tool/function-calling access, so even a successful injection has
  no action to hijack into — a structural mitigation, not just a prompt-level one.
- **PII transmitted to the AI provider**: addressed per §3 — AU TFN/ABN (real ATO/ABR checksum validation) and
  BSB/bank-account numbers (label-adjacency, since neither has a public checksum) are redacted from document
  text before it is sent to DeepSeek, with a second redaction pass as defense-in-depth on persisted field
  values. A redaction event is recorded on the AI audit row as which identifier TYPES were found (never the
  values) — this is deliberately NOT exhaustive PII coverage (e.g. full names, physical addresses, and email
  addresses on an intake form are not redacted, since a strata scheme's financial records legitimately need to
  carry some of this, e.g. a strata manager's contact details) — it specifically targets the small set of
  high-sensitivity financial/tax identifiers the brief raised.
- **AI audit coverage**: every document-extraction AI call (previously none) now writes an `AiAuditEvent` row
  (provider/model/latency/token usage/success/guardrail event — never raw content, consistent with this
  model's existing metadata-only design).
- **Execution budget**: fail-closed per-document and per-session AI-call caps (`budget.ts`), backed by real
  persisted audit rows so the limit holds across a job retrying after a process restart, not an in-memory
  counter that would reset.
- **File handling**: existing Phase 1 controls retained and unchanged — file-size cap at upload, content-type
  allowlist, SHA-256-based exact-duplicate detection scoped per session, organisation-scoped S3 key prefixes.
  New in Phase 2: XLSX parsing is bounded by a wall-clock timeout and a per-sheet row cap
  (`env.ONBOARDING_XLSX_*`), and only ever reads cell VALUES, never formula strings — it cannot execute a
  formula, since this pipeline never asks for one.
- **Malware scanning**: explicitly deferred to post-MVP, per standing instruction. `OnboardingDocumentStatus`'s
  `SCANNING` value remains a defined-but-never-set enum member — nothing in this phase marks an unscanned
  document as scanned or clean. Documented here as a known limitation (§5), not hidden or treated as mitigated.
- **XLSX library choice**: evaluated and explicitly NOT using exceljs (4.4.0 has ~13 open, unpatched advisories
  including prototype pollution and arbitrary file read) or the npm `xlsx` package (unmaintained; fixed builds
  exist only on the vendor's own CDN). Uses the official SheetJS CDN build, vendored into this repo
  (`vendor/xlsx-0.20.3.tgz`), which patches the two CVEs that affect the stale npm release.

## 5. Known limitations (honest, not hidden)

- **Malware scanning is not implemented.** Deferred to post-MVP per explicit instruction. Basic file-type/
  content-signature/size validation, storage isolation, and processing timeouts/limits are in place as a
  partial mitigation, but an unscanned document is never marked as scanned or safe.
- **`TRIAL_BALANCE_OR_GENERAL_LEDGER` and `BANK_STATEMENT_OR_RECONCILIATION` contracts are schema-complete but
  not validated against a real document** — no document of either shape existed in the local SP98390 sample
  set. Both follow the same reusable pattern as every validated contract; risk is believed low but unproven.
- **`STRATA_ROLL_OR_LOT_ROLL`'s AI-interpreter happy path is unvalidated** for the same reason (no genuine
  roll-shaped document in the supplied set) — only its classifier-collision bug (fixed) was exercised.
- **Levy instalment due dates** are not reliably extracted from the approved-budget-and-levy-schedule category
  — amounts and fund attribution extract correctly, but due dates frequently come back null. Not investigated
  further this phase; worth a follow-up prompt/schema refinement.
- **AI extraction has observed run-to-run variance** on some fields (e.g. one run on the cash management report
  extracted a `totalCash` figure the model found; an earlier run on the same document returned null for the
  same field) — inherent to AI-based extraction, mitigated by the retry-on-malformed-output logic already in
  place and by every field carrying its own confidence/review state, never silently trusted.
- **Vision fallback is bounded to a small number of pages per document** (`DOCUMENT_ANALYSIS_VISION_MAX_PAGES`)
  — the page-selection fix in this phase makes the entitlement schedule's own page(s) win that budget over a
  scalar field's page, but a document with the schedule split across more pages than the budget allows could
  still see a partial vision re-read.
- **PII redaction targets a specific, named set of identifiers** (TFN, ABN, BSB, bank account number, credit
  card numbers) — it is not a general-purpose PII scrubber. Names, physical addresses, email addresses, and
  phone numbers on intake forms are not redacted (and some are legitimately needed for the scheme record).
- **Near-duplicate/version detection** compares extracted field VALUES, not raw document text, and reduces a
  row-array field to its bare values (dropping which row/column it came from) for order-insensitivity — this
  means it cannot distinguish "genuinely identical content" from "same values that happen to appear in both
  documents for unrelated reasons" within one comparison; it is a review hint, never acted on automatically.
- **Reconciliation conflicts are grouped by (category, fieldPath)** — a figure that means the same thing across
  two DIFFERENT categories (e.g. "total cash" on a cash management report vs a balance sheet) is not currently
  cross-checked against each other, only documents sharing the same category.

## 5a. Test suite status

`npx tsc --noEmit` and `npx eslint src` are clean on both repos. The full backend test suite was run multiple
times at this gate. One genuine, deterministic failure caused by this phase's own changes was found and fixed:
`test/unit/openapi-route-coverage.test.ts` correctly flagged the 5 new Phase 2 routes as undocumented — all 5
now have full OpenAPI path registrations (`src/openapi/paths/onboarding.paths.ts`). A regression test was added
for the vision-fallback page-selection fix (§3) and confirmed to fail without the fix and pass with it.

The suite also shows a small number (6-9 of ~1055) of non-deterministic failures across full runs — a different
set of tests fails each time, always with the same `expected 404/422 to be 201` or `socket hang up` shape, never
the same test twice. This is a pre-existing issue, already identified and investigated earlier in this session
(before Phase 2 began) as most likely system-resource contention on this shared local machine, not a code defect
in any specific test or in this phase's changes — confirmed by the fact that entirely unrelated test files
(financial receipts, quote procurement, work order variations) fail interchangeably run to run, and that every
individual test passes reliably in isolation. Not re-investigated further at this gate, per the standing
decision to set it aside as a separate, pre-existing concern.

## 6. Phase 3 readiness

Phase 2 is deliberately draft-only end to end — nothing in this phase creates, updates, or deletes an
operational `Property`, `Space`, `PropertyMembership`, or financial record. Every extracted field, correction,
and validation issue lives on `OnboardingSession`/`OnboardingDocument` and its new Phase 2 tables, scoped to the
draft, exactly as instructed ("keep all extracted information isolated within the onboarding draft").

What Phase 3 ("Scheme, lots, people") can build on directly:
- A real, reviewed, corrected set of `OnboardingExtractedField` rows per document — the lot/entitlement schedule
  and strata-roll data Phase 3 needs to seed `Space`/`PropertyMembership` records already exists in a
  structured, provenance-tracked form once a session reaches this point.
- The `OnboardingFieldCorrection` history gives Phase 3 an audit trail of every value a human actually
  confirmed or changed, not just what the AI originally guessed.
- The reconciliation endpoint's conflict-grouping pattern (by category+fieldPath across documents) generalises
  directly to whatever Phase 3's own cross-document checks need.
- The migration pathway is now actually reachable end to end through Steps 1–3 (getting started → upload →
  extraction review) for an existing property — Phase 3 inherits a working pathway rather than having to build
  the property-selection UX itself.

What Phase 3 should NOT assume is already done: no `Space`/lot records exist yet from any Phase 2 extraction —
Phase 3 still owns composing the existing `StrataService.enable/bulkSetLots/classifySpaces/completeSetup`
sequence against the reviewed draft data, per the backlog's own Phase 3 section. The ownership-share schema
change (`PropertyMembership.ownershipSharePercent`) is also still entirely Phase 3's to do.

**Stop here — this is the Phase 2 completion gate. Do not begin Phase 3 without separate explicit approval.**
