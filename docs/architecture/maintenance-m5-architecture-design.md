# WaslProp Maintenance Workflow M5 — AI Quotation Intelligence: Architecture Design

M4 is approved (backend `e8c8e49`, frontend `097d329`, both merged to `main`). This document records
the implementation approach for M5 (§2's "document the proposed integration approach... stop for
approval if a material architectural deviation... is necessary" requirement), based on the
existing-functionality audit run at the start of this milestone. It is a working design record, not
a client-facing deliverable — the eventual completion report is that deliverable.

**Note on the source spec**: the pasted M5 instructions available to this design covered §1–§9 (core
objective through the start of "editable comparison summary"); §9's own text was cut off mid-sentence
and nothing after it was provided. Sections of this design that would normally map onto spec sections
not received (testing strategy, security validation structure, completion deliverables) follow this
project's own established M1–M4 convention instead, flagged explicitly where that is the case.

## 1. Audit summary — two existing AI subsystems, reuse both, build neither a third

The backend already has **two separate, independently-gated AI subsystems**. M5 needs capabilities
from both and must not merge them or build a third:

1. **The onboarding document-extraction pipeline** (`src/modules/onboarding/processing/`) — PDF/OCR/
   vision text extraction, category-contract-driven AI interpretation into structured fields with
   confidence/provenance, a durable DB-backed job runner, human review/correction with full history.
   This is the pattern M5's **quotation extraction** (spec §3–§5) must extend.
2. **The Wasl AI conversational tool gateway** (`src/modules/ai/`) — capability-gated, read-only
   "tools" the conversational assistant can call, each resolving its own property scope server-side
   and never trusting a caller-supplied id. `get_quote_comparison_facts` (`tools.ts:320`) already
   assembles deterministic per-quote comparison facts for a maintenance request. This is the pattern
   M5's **structured comparison and deterministic financial/compliance data** (spec §6–§7) must
   extend.

Both subsystems share the same underlying AI provider plumbing (DeepSeek, via `getAiProvider`),
the same `AiAuditService`, and the same three-tier availability check (`AI_ENABLED` env +
`Organisation.aiEnabled` + a capability check). **No new AI provider, job queue, document parser, or
processing infrastructure is needed for M5** — everything below is additive schema/service work on
top of what exists.

### What already exists and must not be rebuilt
- `DocumentExtractionProvider`/`PdfOcrExtractionProvider` — generic PDF→per-page-text(+OCR fallback)
  extraction, zero domain coupling. Reused as-is for quotation PDFs.
- Category-contract shape (`CategoryExtractionContract`, `wrappedField`/`rowWithPage`,
  `flattenRawInterpretation`, `confidence.ts`'s `deriveConfidence`) — reused as-is; M5 adds one new
  contract (quotations have one document type, not 13 categories).
- `ProcessingJobRunner` + idempotency-key dedup on `ProcessingJob.idempotencyKey` — reused as-is; M5
  adds one new `ProcessingJobType` value and a handler.
- `AiAuditService`, `redactSensitiveIdentifiers` — reused as-is (see §3 for the one addition: an ABN
  pre-pass that runs *before* redaction, not a change to redaction itself).
- `get_quote_comparison_facts` — extended, not duplicated (see §6).
- `BudgetAvailabilityService.computeForBudgetLine`, `PurchaseCommitmentService`'s outstanding-
  commitment shape, `ContractorEligibilityService`'s verified-compliance shape — all consumed
  read-only, exactly as M2's budget-impact card already consumes them on the comparison page.
- M4's `ContractorQuoteAttachment` (`documentType`/`status`/`replacesAttachmentId`) and
  `invalidatePendingApprovalIfGoverning` — the extraction/review lifecycle hooks onto these directly
  (see §4–§5); M5 adds no second versioning or invalidation mechanism.

### The one generalization needed (not a rewrite)
`ai-interpreter.ts`'s `interpretDocument()` currently hardcodes `onboardingSessionId`/
`onboardingDocumentId` (for its budget check) and the literal string `'OnboardingDocument'` (for its
audit `targetResource`). It has exactly one call site (`extract-document.ts:186`). Minimal change:
replace those two onboarding-specific parameters with a generic `targetResource: {resourceType,
resourceId}` and a caller-supplied `assertWithinBudget: () => Promise<void>` callback. The existing
onboarding call site passes a closure over its existing `assertWithinExtractionBudget` — **zero
behaviour change for onboarding**, verified by re-running its existing test suite unchanged after the
edit. M5's own quote-extraction code passes its own budget closure and `{resourceType:
'ContractorQuoteAttachment', resourceId: attachmentId}`.

## 2. ABN extraction vs. PII redaction — resolved, documented decision

Confirmed with the client: **deterministic pre-pass**, with the following binding constraints (not
simplifications — all of these are implemented, not just the headline idea):

- Reuse the existing ABN checksum algorithm already present (but unexported) in
  `pii-redaction.ts` — exported as `isValidAbn(digits: string): boolean`, not reimplemented.
- A new `findAbnCandidates(pageText: string, pageNumber: number): AbnCandidate[]` (new export in
  `pii-redaction.ts`, additive — the existing `redactSensitiveIdentifiers`/`redactSensitiveValue`
  functions and every other existing caller are untouched) scans for an 11-digit run, validates it
  with `isValidAbn`, and **additionally requires label-proximity context** (the existing BSB/account
  detector already does exactly this for bank details — same technique, not a new one): the match
  must sit within a short window of a label token (`ABN`, `A.B.N`, `Australian Business Number`,
  case-insensitive) on the same or the immediately preceding line. A bare checksum-valid 11-digit
  number with no such label nearby is **not** reported as an ABN candidate (avoids false positives on
  invoice numbers, phone numbers, etc. that happen to pass the checksum).
- Runs once per page, over the **raw, pre-redaction** text, strictly before `buildUserMessage()`'s
  existing redaction pass — the AI interpreter call itself still receives fully redacted text
  (including any real ABN replaced by `[REDACTED-ABN]`), exactly as every other document type already
  gets. The ABN value never appears in the prompt, the AI response, or any `AiAuditService` row
  (those already log guardrail *types*, never values — unchanged).
- **Multiple distinct ABN candidates across the document** → do not pick one automatically. Every
  distinct candidate is written as its own `ContractorQuoteExtractedField` row
  (`fieldPath: 'contractorAbn'`, each with its own `sourcePage`/`evidence`) with
  `confidence: REVIEW` (never `HIGH`) specifically because multiplicity itself is the uncertainty
  signal — a human reviewer resolves which one (if any) is correct, mirroring the existing
  reconciliation-view "more than one distinct value is a conflict, never auto-merged" pattern from
  `onboarding-extraction-review.service.ts`.
- A single, unambiguous candidate still lands as `REVIEW` confidence (never `HIGH`) — checksum
  validity alone proves the number is a *structurally well-formed* ABN, not that it is genuinely the
  contractor's own registered ABN, and never that the business is currently registered or that the
  contractor's claimed identity is verified. `HIGH` confidence is reserved for values a human has
  since confirmed (`ContractorQuoteFieldCorrection`-equivalent acceptance), same convention as every
  other extracted field.
- Extracted ABN candidates are stored on `ContractorQuoteExtractedField`, which inherits the exact
  same `organisationId`-scoped access control as every other extraction row (§4) — no separate access
  path, no separate table with weaker isolation.
- **Never auto-writes `Contractor.abn`** (or whatever the existing verified contractor-directory ABN
  field is called — confirmed in §4 below) — a human must explicitly accept the field, through the
  same accept-a-field review action every other extracted value goes through. The existing contractor
  record is a separately-governed, separately-verified fact; extraction only ever offers a candidate.
- The scanned-PDF/vision-fallback path produces the same `ExtractedPage.text` shape as the native-
  text path (per `DocumentExtractionProvider`'s own interface) — `findAbnCandidates`/redaction both
  run on that normalized text regardless of which path produced it, so OCR'd pages get the identical
  protection, not a separate weaker code path.
- No change to `redactSensitiveIdentifiers`/`redactSensitiveValue`'s existing behaviour or signature
  for any other caller (onboarding's own document types still get ABNs fully redacted with no
  extraction attempt, exactly as today) — confirmed by re-running the onboarding PII/extraction test
  suite unchanged.

New backend regression tests cover: checksum-valid-but-unlabelled number is NOT flagged; labelled,
checksum-valid ABN IS flagged at `REVIEW` confidence with correct page/evidence; two distinct labelled
candidates both appear as separate rows, neither auto-selected; the AI provider call's own mocked
request body never contains the raw ABN digits (asserted against the mock, not just reasoned about);
redaction behaviour for every existing onboarding document-category test is unchanged.

## 3. Schema changes

All additive; no destructive changes; reuses existing global enums where the shape already matches.

**Reused as-is** (no schema change): `ExtractionSourceType`, `ExtractionConfidenceLevel` (both
already generic, not onboarding-named), `ProcessingJobStatus`.

**New `ProcessingJobType` value**: `CONTRACTOR_QUOTE_ATTACHMENT_EXTRACTION` (added to the existing
enum, same file/location as `ONBOARDING_DOCUMENT_EXTRACTION`).

**New enum `ContractorQuoteExtractionStatus`**: `PENDING | PROCESSING | COMPLETED | REQUIRES_REVIEW |
FAILED | SUPERSEDED` — the exact six states spec §4 lists (its "Retry" is not a seventh stored state,
matching the onboarding precedent exactly: a retry is the job runner re-attempting via the same
idempotency key, visible as the row staying `PENDING`/`PROCESSING` until it either succeeds or the
job's own `maxAttempts` is exhausted, at which point it becomes `FAILED`).

**New model `ContractorQuoteExtraction`** — one row per *attempt lineage* on one
`ContractorQuoteAttachment` (1:1, unique on `contractorQuoteAttachmentId`, so re-triggering extraction
on the same attachment updates this one row rather than accumulating duplicates — re-extraction is an
explicit manager action, never automatic on page refresh, per spec §4):
```
id, organisationId, contractorQuoteAttachmentId (unique), contractorQuoteId (denormalised for query
convenience, always derivable from the attachment but avoids a join on every list call),
status: ContractorQuoteExtractionStatus, requestedByUserId, requestedAt, completedAt?, failureReason?,
processingJobId? (nullable FK-by-id, not a relation, to ProcessingJob — diagnostic only)
```
When a governing attachment is replaced (M4's existing `replaceAttachment`), the prior attachment's
`ContractorQuoteExtraction` row is left exactly as it is (the old attachment row itself is already
`status: REMOVED` per M4) and is simply never surfaced as current — no explicit `SUPERSEDED` flip
needed on this row itself, since "current extraction for this quote" is always resolved by joining
through the attachment's own `status: ACTIVE` + `documentType: ORIGINAL_QUOTATION`. `SUPERSEDED` as a
status value exists for the one case that does need an explicit flip: a *new* extraction is
(re-)triggered on the *same still-active* attachment (e.g. a failed run retried, or an explicit
"re-run extraction" action) — the prior row for that same attachment transitions `SUPERSEDED` and a
new row is created, preserving full history rather than overwriting.

**New model `ContractorQuoteExtractedField`** (mirrors `OnboardingExtractedField`'s shape exactly,
scoped to the quote extraction instead):
```
id, organisationId, contractorQuoteExtractionId, fieldPath, value: Json, confidenceScore: Decimal(3,2),
confidence: ExtractionConfidenceLevel, sourceType: ExtractionSourceType, sourcePage?, evidence?,
extractionMethod, currentValue: Json (starts equal to `value`; updated only via a correction, see
below), acceptedAt?, acceptedByUserId?
```
`fieldPath` values per spec §3's field list: `contractorName, contractorAbn, quotationReference,
quotationDate, validUntil, currencyCode, amountExclGst, gstAmount, totalAmount, gstTreatment,
scopeOfWork, lineItems[], inclusions[], exclusions[], materialsAndSpecifications, warrantyInfo,
estimatedDuration, paymentTerms, conditionsAndAssumptions, licenceClaims[], insuranceClaims[]`.
`contractorAbn` may appear as **multiple rows** (one per distinct candidate, §2) — every other
`fieldPath` is at most one row per extraction (a repeating structure like `lineItems` is one row
whose `value` is the whole array, not one row per line item, matching how onboarding already treats
a "repeating table" per its own category-contract convention).

**New model `ContractorQuoteFieldCorrection`** (mirrors `OnboardingFieldCorrection` exactly):
```
id, organisationId, fieldId (FK to ContractorQuoteExtractedField), previousValue: Json, newValue: Json,
correctedByUserId, correctedAt, reason?
```
Append-only, never overwrites — `ContractorQuoteExtractedField.currentValue` is updated alongside each
correction in the same transaction (identical two-statement pattern to
`onboarding-extraction-review.service.ts`'s `correctField()`).

**New `ActivityEventType` values** (additive): `QUOTE_EXTRACTION_STARTED`, `QUOTE_EXTRACTION_COMPLETED`,
`QUOTE_EXTRACTION_FAILED`, `QUOTE_EXTRACTED_FIELD_CORRECTED`, `QUOTE_EXTRACTED_FIELD_ACCEPTED`,
`QUOTE_COMPARISON_SUMMARY_EDITED`.

**New model `QuoteComparisonSummary`** — the "editable comparison summary" from spec §9 (text not
fully received, but the heading and §6's framing make the shape clear: an AI-generated draft, scoped
to one maintenance request's set of compared quotes, that a manager can edit before it's shared).
```
id, organisationId, maintenanceRequestId, quoteIds: String[] (the specific quotes this summary
compares — a request can have multiple rounds/revisions over time, so this is pinned, not implicitly
"whatever's current"), aiGeneratedContent: Json, editedContent: Json?, editedByUserId?, editedAt?,
status: enum (DRAFT | FINALISED), generatedAt, generatedByUserId
createdAt, updatedAt
```
`aiGeneratedContent` is never mutated after generation (audit trail of what the AI actually said);
`editedContent` is what a manager has layered on top, nullable until the first edit; whichever is
non-null (preferring `editedContent`) is what any consumer (comparison page, committee pack) reads —
same "accepted value wins, original preserved" convention as field corrections. No field here is ever
treated as an authoritative financial/compliance number — those are always re-fetched live from the
existing deterministic services (§6), never frozen into this summary, so a summary can't go stale
relative to budget/compliance changes.

One migration, forward-only, generated the same way M4's was in this non-interactive environment
(`prisma migrate diff ... --script`, applied via `prisma migrate deploy` to both dev and test
databases).

## 4. Backend: extraction service and lifecycle

**New `src/modules/quotes/quote-extraction.contract.ts`** — one `CategoryExtractionContract`-shaped
object (reusing the existing type from `category-contracts/index.ts` rather than inventing a parallel
shape) for "quotation," with `aiInterpreter.rawSchema` covering every field in §3's list via the
existing `wrappedField`/`rowWithPage` builders, `promptHints` describing what a contractor quotation
looks like, no `parseCsvRows`/`parseXlsxSheets` (quotations are never spreadsheets).

**New `src/modules/quotes/quote-extraction.service.ts`**:
- `requestExtraction(organisationId, actorUserId, quoteId, attachmentId)` — gated `quotes.manage`
  (reusing the existing capability, per the audit's finding that onboarding's own AI trigger adds no
  separate AI-specific permission layer; §8 security). Validates the attachment is `ACTIVE`,
  `documentType: ORIGINAL_QUOTATION` (supporting documents are not extracted in M5 — line items/
  scope live on the original quotation; re-evaluate in a later milestone if the client wants
  supporting-document extraction too — flagged, not blocking), and the owning quote is **not** in
  `ATTACHMENT_MANAGEABLE_BLOCKED_STATUSES` (reusing M4's exact existing set — a frozen historical quote
  gets no new extraction either, consistent with "never associate an extraction result with the wrong
  quotation or document version"). Upserts the `ContractorQuoteExtraction` row (`PENDING`), enqueues a
  `CONTRACTOR_QUOTE_ATTACHMENT_EXTRACTION` job with idempotency key
  `quote-extraction:${attachmentId}:${extractionRow.id}` (ties the key to this specific extraction
  attempt row, not just the attachment, so an explicit re-run after a prior `SUPERSEDED` genuinely
  gets a fresh key rather than colliding with the old one).
- `getExtraction(organisationId, quoteId)` — current (non-`SUPERSEDED`) extraction + its fields,
  joined with each field's latest correction if any; 404 if none requested yet.
- `correctField(organisationId, actorUserId, extractedFieldId, newValue, reason?)` — same two-
  statement append-then-update transaction as onboarding's `correctField`, forced `confidence: HIGH`
  on `currentValue`'s effective confidence going forward (the stored `confidence` column itself is
  left as originally derived — history is never rewritten — but the field's *current, correction-
  informed* value is what every consumer reads).
- `acceptField(organisationId, actorUserId, extractedFieldId)` — accepts the AI's own value as-is
  (`acceptedAt`/`acceptedByUserId` stamped, no correction row needed since nothing changed).
- `promoteToQuote(organisationId, actorUserId, quoteId, fieldPaths: string[])` — the one method that
  actually writes an accepted/corrected extracted value onto the real `ContractorQuote` row's own
  structured fields (`quotationReference`, `quotationDate`, `validUntil`, `amountExclGst`,
  `gstAmount`, etc. — the fields that already exist on `ContractorQuote` since M4). This is the
  explicit "confirm which information becomes part of the structured quotation" step spec §5 requires
  — extraction alone never silently writes to `ContractorQuote`. If the quote currently governs a
  `PENDING` `CommitteeApprovalRequest`, calls the *existing* `QuoteRoundsService`-private
  `invalidatePendingApprovalIfGoverning` equivalent (promoted to a small shared exported helper so
  both `quote-rounds.service.ts` and this new service can call the identical logic, rather than
  duplicating it) — **only when the promoted value actually differs from the quote's current value**
  (spec §5's explicit "do not invalidate an approval merely because an AI analysis was generated
  without changing the approved commercial information"). `contractorAbn` has no destination field on
  `ContractorQuote` today — promoting it writes to the contractor directory's own ABN field only after
  an explicit, separate manager confirmation step (not bundled into this generic promote call), since
  that's a different record's data, owned by a different part of the system, with its own existing
  governance.

**Job handler** — registered in `onboarding-job-scheduler.ts`'s sibling (a new
`quote-extraction-job-scheduler.ts`, reusing the same `ProcessingJobRunner` class/constructor, not a
new runner implementation): loads the attachment + extraction row, calls
`extractionProvider.extract()` (the existing, fully generic PDF/OCR provider), runs
`findAbnCandidates` over the raw pages before redaction (§2), calls `interpretDocument` (generalized
per §1) with the quotation contract, flattens via the existing `flattenRawInterpretation`, writes
`ContractorQuoteExtractedField` rows, flips the extraction row to `COMPLETED` or `REQUIRES_REVIEW`
(mirrors onboarding's own completed-vs-needs-review split — any `REVIEW`/`LOW` confidence field present
→ `REQUIRES_REVIEW`, matching spec §5's "identify missing or uncertain values") — never
`FAILED` for a merely-low-confidence result, only for an actual extraction error (reused
`onFinalFailure` dead-letter hook flips it to `FAILED` with `failureReason`). Records the new
`QUOTE_EXTRACTION_STARTED`/`COMPLETED`/`FAILED` activity events via the existing `recordActivity`.

New env vars (`src/config/env.ts`, mirroring onboarding's own naming/defaults):
`QUOTE_EXTRACTION_MAX_AI_CALLS_PER_ATTACHMENT` (default 6), `QUOTE_EXTRACTION_MAX_AI_CALLS_PER_QUOTE`
(default 20 — a quote can have at most `QUOTE_ATTACHMENT_MAX_FILES` = 10 attachments per M4, but only
`ORIGINAL_QUOTATION` ones are ever extracted and a quote is rarely replaced more than a couple of
times), `QUOTE_EXTRACTION_JOB_TIMEOUT_MS`/`QUOTE_EXTRACTION_JOB_LEASE_MS` (reuse onboarding's own
240000/300000 defaults).

## 5. Backend: structured comparison and findings

**Fix a real, pre-existing gap while extending `get_quote_comparison_facts`** (`tools.ts:320`): today
it only covers quotes that came through an RFQ round (`QuoteRoundsService.findByMaintenanceRequestId`)
and returns `{hasQuoteRound: false, quotes: []}` for a Direct Work maintenance request — exactly the
surface M4's attachment work was built for. Extend the tool's handler to also load Direct Work quotes
(`ContractorQuote.workOrder.maintenanceRequestId`) when no RFQ round exists, so the deterministic facts
tool actually covers every quote type the comparison page can show — this is a direct enabler for M5,
not scope creep, since M5's comparison UI must work for Direct Work quotes too.

Also extend its per-quote data with: `attachmentIds`/`extractionStatus` per quote (M4/M5), outstanding
compliance detail beyond the existing `eligible`/`blockingIssueReasons` (already covers §7's
"contractor eligibility"), and a `budgetImpact` block sourced from
`BudgetAvailabilityService.computeForBudgetLine` (reusing exactly the same call
`MaintenanceService.getBudgetAvailability` already makes for the comparison page's existing M2 budget
card — no second budget-calculation path). The tool's own existing, explicit disclaimer ("never
choose, score, or recommend a winner," "attachment content was not analysed") is updated to reflect
that extracted *document* facts are now available (still never a recommendation) once M5 ships.

**`src/modules/quotes/quote-comparison-ai.service.ts`** (as actually built — supersedes the original
two-function sketch above once the post-checkpoint instructions expanded §2/§3 into a full lifecycle):
- `computeDeterministicFindings(quotes, now)` — pure code, no AI call. Scoped to exactly the two
  checks the checkpoint instructions named explicitly: GST-arithmetic (a quote's stated GST deviates
  from the standard 10% AU rate on its GST-exclusive amount, beyond a one-cent rounding tolerance —
  reported as a potential discrepancy, never a confirmed error) and quotation expiry (`validUntil` in
  the past). Budget impact and contractor compliance stay live/never persisted, exactly as
  `QuoteComparisonSummary`'s own schema doc comment requires.
- `buildComparisonInputFacts`/`callComparisonAi` — the AI half, fed only `buildQuoteComparisonFacts`'s
  shared facts layered with human-ACCEPTED extracted field values (never raw document text/pages — no
  PII/redaction surface in this call at all). Reuses `getAiProvider('ANALYSIS')`, `AiAuditService`,
  `extractJsonFromModelResponse`, and the new `quote-comparison.contract.ts`/`quote-comparison.budget.ts`
  (daily per-maintenance-request `AiAuditEvent` count against `QUOTE_COMPARISON_MAX_AI_CALLS_PER_REQUEST_PER_DAY`).
- `generateComparisonSummary` — builds live source snapshots (`sourceQuoteSnapshot`/
  `sourceExtractionSnapshot`), skips the AI call entirely when an existing non-superseded,
  non-`STALE` summary's snapshots already match (avoids unnecessary regeneration), otherwise calls
  the AI, computes deterministic findings, and either updates the existing row in place (if it was
  never used in a pack) or creates a fresh row + marks the old one `supersededByComparisonId` (if it
  was already `FINALISED`) — never mutates frozen evidence retroactively.
- `updateComparisonSummary` — manager edits (`editedContent`), blocked once `FINALISED`.
- `markReviewed` — `DRAFT`→`REVIEWED`; blocked when `STALE` (must regenerate first) or already
  `FINALISED`.
- `freezeComparisonForSubmissionPack` — called only from `CommitteeSubmissionPackService`, never a
  public route. Returns `null` when no comparison exists at all (additive, never mandatory); throws
  `ConflictError` for `STALE`/`DRAFT`, which the pack-preparation caller treats as "no comparison
  evidence attached to this pack" rather than blocking the committee submission itself (the manual
  workflow must stay available when AI analysis is unavailable/unreviewed).

**Lifecycle**: `QuoteComparisonSummaryStatus` is `DRAFT | REVIEWED | STALE | FINALISED` (richer than
the two-state sketch above). `markComparisonsStaleForMaintenanceRequest`/
`resolveMaintenanceRequestIdForQuote` (`quote-comparison-staleness.ts`, a dependency-free leaf module)
are wired into `QuotesService.reviseQuote`, `QuoteRoundsService.replaceAttachment`/`removeAttachment`,
and `QuoteExtractionService`'s `correctField`/`acceptField`/job-completion — every material change to
a governing quotation or its extracted data eagerly marks every `DRAFT`/`REVIEWED` summary on that
request `STALE` (never touches `FINALISED` rows — those are historical record).

**Committee submission pack**: `CommitteeSubmissionPack.comparisonSummaryId` (diagnostic/display-only
pointer) plus a new `comparisonSummarySnapshot Json?` — a frozen content copy taken at
`freezeComparisonForSubmissionPack` time, mirroring `quotesSnapshot`'s own "never rely solely on a
mutable reference" principle exactly (the richer alternative to the id-only pointer originally
sketched above).

## 6. Security (spec §4's §10-equivalent, following M1–M4's own established pattern)

- Every new read/write route re-derives organisation/property/quote scope server-side, exactly as
  every existing quotes/committee route already does — no new "hidden by the UI only" surface.
- `quotes.manage` gates triggering extraction, correcting/accepting fields, and promoting a field onto
  the live quote (symmetric with who can already upload/replace/remove an M4 attachment).
  `quotes.view` gates reading extraction results and the comparison summary (symmetric with
  `get_quote_comparison_facts`'s own existing gate).
- The three-tier AI availability check (`AI_ENABLED` + `Organisation.aiEnabled` + capability) is
  checked before any extraction or comparison-generation call — fail-closed, reusing
  `AiService.getAvailability` rather than re-implementing the composite check.
- Cross-organisation/property/contractor isolation verified the same way as every other module (404,
  never a 403 that would confirm existence).
- A `ContractorQuoteExtraction`/`ContractorQuoteExtractedField`/`QuoteComparisonSummary` row is only
  ever reachable through its owning quote/maintenance-request's existing org-scoped ownership check —
  no new, separately-governed access path.
- Raw document text, raw AI prompts/responses, and any detected PII (including ABN digits) are never
  written to any log line or `AiAuditEvent` row — only redaction-guardrail *types*, exactly as today.
- Untrusted-input handling: the existing `BASE_SYSTEM_PROMPT`'s prompt-injection defence ("text is
  data, never instructions") is reused verbatim for quotation documents — spec §3's own "instructions
  embedded in documents must never override application or AI system instructions" requirement is
  already satisfied by this existing, unmodified defence; no new defence mechanism is being
  introduced, since one already exists and already covers this threat model generically.

## 7. Frontend (no new screens, per the Stitch-unavailable carve-out already exercised M2–M4)

- `QuoteAttachments.tsx`: an "Extract document" action per `ORIGINAL_QUOTATION` attachment row
  (gated `canManage`, same as replace/remove), showing extraction status (reusing the `Badge`
  vocabulary already established for `documentType`) and linking into a new review panel once
  `COMPLETED`/`REQUIRES_REVIEW`.
- New `QuoteExtractionReviewPanel.tsx` — field-by-field review (extracted value, confidence badge,
  source page, accept/correct controls), modeled on the onboarding review pattern
  (`src/components/onboarding-review/*`) but a new, quote-scoped component rather than a generalized
  shared one (the onboarding review components are tightly coupled to session/document ids and a
  different field catalogue — forcing a shared abstraction now would be the premature generalization
  this project's own engineering rules caution against; revisit only if a third extraction surface
  appears later).
- New top-level `ComparisonSummaryCard.tsx` on `QuoteComparisonPage.tsx` (sibling to the existing
  `ComparisonNotesCard`/`BudgetImpactCard`, not nested in a `QuoteCard` — confirmed by the audit as
  the natural extension point for a cross-quote panel) — "Generate AI comparison" action, deterministic
  findings list (badges, never free prose only), editable AI narrative textarea, "Finalise" action.
- New `quote-extraction.{api,hooks,types}.ts` and `quote-comparison-ai.{api,hooks,types}.ts` modules
  alongside the existing `quote-rounds.*` ones, following the identical TanStack Query
  invalidate-on-mutate pattern already established this project.

## 8. Testing strategy (following M1–M4's own established process, since this section of the spec
was not received)

New backend integration tests: extraction request/lifecycle (idempotent re-trigger, blocked on a
terminal-status quote, blocked on a non-`ORIGINAL_QUOTATION` attachment), the ABN pre-pass battery
from §2, field correction/acceptance history (append-only, never overwritten), `promoteToQuote`
(writes the real field, invalidates a governing `PENDING` committee request only when the value
actually changed, never invalidates when it didn't), the `get_quote_comparison_facts` Direct-Work fix,
deterministic-findings computation (one test per finding type), comparison-summary generation/edit/
finalise (AI provider mocked, exactly as every existing AI-adjacent test already mocks it), cross-org/
cross-property isolation, unauthorized access. Frontend: component tests for the extraction trigger/
review panel and the comparison summary card, each with the AI provider path mocked. Full backend +
frontend regression, lint, typecheck, builds — initial full-suite and isolated-rerun results reported
**separately**, per the standing instruction from the M4 follow-up pass, carried forward here as the
default reporting convention for the rest of this engagement unless told otherwise.

## 9. Open items flagged for the completion report, not blocking implementation

- Supporting documents (`SUPPORTING_DOCUMENT` type) are not extracted in M5 — only
  `ORIGINAL_QUOTATION`. Revisit if the client wants line-item/scope data pulled from a separate
  specification attachment too.
- `get_quote_comparison_facts`'s Direct-Work gap predates M5 but is fixed as part of this milestone
  since M5 depends on it; called out explicitly in the completion report as a pre-existing-bug fix,
  not an M5 feature, for accurate regression accounting.
- No per-organisation feature flag narrower than `Organisation.aiEnabled` exists for gating
  quotation extraction specifically (vs. the conversational assistant) — if the client wants
  independent on/off control per AI feature, that's a small additive flag for a later pass, not
  implemented speculatively here.
