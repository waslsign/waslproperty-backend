# Maintenance Workflow — M5 Completion Report: AI Quotation Intelligence

M4 is approved (backend `e8c8e49`, frontend `097d329`). This report covers M5 in full — AI-assisted
quotation document extraction, structured cross-quote comparison, comparison lifecycle/versioning,
committee submission-pack integration, contractor clarification drafting, the extraction
concurrency fix, the external-committee document-access gap closure, and the complete frontend
implementation — per `docs/architecture/maintenance-m5-architecture-design.md` and the backend
extraction checkpoint's 9-section follow-up instruction, as actually implemented and as validated
by this pass's own live acceptance testing.

## 1. Executive summary

M5 adds an opt-in AI layer on top of the existing manual quotation workflow, built entirely from
two already-existing AI subsystems (the document-interpretation pipeline used by onboarding, and
the conversational-assistant tool-calling framework) — no new AI provider integration, no second
PII-redaction path, no separate "AI procurement" surface. A manager can trigger per-document field
extraction with full provenance and human accept/correct review before anything is promoted onto a
quote; and, independently, a structured AI comparison across a request's quotes that separates
authoritative facts, deterministic findings (GST arithmetic, expiry), AI observations (scope/
inclusions/exclusions/warranty/ambiguity), and human edits — never ranking or selecting a
contractor. Both features work for RFQ-round and Direct Work quotations, degrade cleanly to the
existing manual workflow when AI is disabled or unavailable, and are additive to existing screens
(no new screen, so the Stitch-unavailable fallback documented in M2–M4 applies again here).

Beyond the two headline features, this milestone closed three items the architecture design
flagged as open:

1. **Extraction/document-replacement race condition** — a concurrent document replacement
   completing while an extraction job is still mid-flight could previously have attached stale
   fields to a quote after the document it was extracted from no longer exists. Fixed with an
   atomic guarded `updateMany` (`status != SUPERSEDED`) around the job's completion write, so a
   superseded extraction's completion is silently discarded rather than racing the replacement.
   Verified with a dedicated white-box concurrency test that deliberately interleaves the two
   operations via a manually-deferred mock AI response.
2. **External committee document access** — M3/M4 left viewing a submission pack's own documents
   through the unauthenticated, OTP-gated contractor/committee link as a documented limitation.
   Closed by reusing — not reinventing — the exact same `otpVerifiedAt` gate and frozen
   `quotesSnapshot[].attachmentIds` allow-list the authenticated portal's own `getAttachment` already
   enforced, via one new method and one new route.
3. **`get_quote_comparison_facts` had no Direct Work branch** — a pre-existing gap (not an M5
   regression) that M5's own comparison feature depends on for Direct Work quotes; fixed as part of
   this milestone and called out here for accurate regression accounting, consistent with the
   architecture design's own §9 note.

## 2. Implemented requirements

Against the backend extraction checkpoint's 9 sections:

| § | Requirement | M5 status |
|---|---|---|
| 1 | Structured comparison service, deterministic/AI split, never ranks | **Implemented** — `quote-comparison-ai.service.ts`, `quote-comparison.contract.ts` |
| 2 | Comparison lifecycle/versioning, draft/reviewed/stale, avoid unnecessary regeneration | **Implemented** — `QuoteComparisonSummaryStatus`, snapshot-diff dedup in `generateComparisonSummary` |
| 3 | Committee pack integration, frozen snapshot, never silently altered | **Implemented** — `freezeComparisonForSubmissionPack`, wired into `preparePack`/`prepareVariationPack` as best-effort (never blocks pack preparation) |
| 4 | Clarification drafting through existing M4 threads, explicit send only | **Implemented** — `ComparisonSummaryCard`'s "Ask" action pre-fills `ClarificationPanel`'s existing textarea; sending is still the existing explicit M4 action. Direct Work quotes have no thread yet (no `QuoteRoundInvitation`) — documented limitation, "Ask" is hidden rather than attempted |
| 5 | Extraction security verification, concurrency safety | **Implemented** — PII-redaction/ABN-pre-pass paths unchanged from the already-approved extraction checkpoint; concurrency race fixed (§1 above) and regression-tested |
| 6 | Complete frontend implementation | **Implemented** — see §6 below |
| 7 | External committee document access | **Implemented** — see §1 above |
| 8 | Testing and acceptance | **Implemented** — see §7 below |
| 9 | Completion report, local commits only | **This document; see §8** |

## 3. Architecture and schema changes

Three forward-only migrations, no destructive changes:
`20261227120000_m5_quote_extraction_and_comparison_summary`,
`20261227150000_m5_comparison_lifecycle`, `20261227160000_m5_comparison_activity_events`.
`npx prisma validate`/`npx prisma format` both clean; both `wasl_property_dev` and
`wasl_property_test` are up to date with no drift.

New models: `ContractorQuoteExtraction` (`status: PENDING|PROCESSING|COMPLETED|REQUIRES_REVIEW|
FAILED|SUPERSEDED`), `ContractorQuoteExtractedField` (value/currentValue split, confidence,
sourceType, sourcePage, evidence, acceptance), `ContractorQuoteFieldCorrection` (append-only
correction audit), `QuoteComparisonSummary` (`status: DRAFT|REVIEWED|STALE|FINALISED`,
`aiGeneratedContent`/`editedContent` kept separate, `deterministicFindings`, snapshot columns,
`supersededByComparisonId`). New `ActivityEventType` values:
`QUOTE_EXTRACTION_REQUESTED/COMPLETED/FAILED`, `QUOTE_COMPARISON_SUMMARY_GENERATED/EDITED/
REVIEWED/FINALISED`. All additive; no existing column types or enum values changed.

## 4. Backend services

- **`quote-extraction.service.ts`** — `requestExtraction`/`getExtraction`/`correctField`/
  `acceptField`/`promoteToQuote`, reusing the existing AI provider/PII-redaction pipeline one-shot
  per attachment. `promoteToQuote` reuses `QuotesService.reviseQuote` wholesale (never mutates a
  quote in place), so a promotion carries the exact same supersede/repoint/approval-invalidation
  behaviour as a manual revision. A no-op when accepted fields already match the quote. Rejects
  (409) promoting a `SUPERSEDED` extraction.
- **`quote-comparison-ai.service.ts`** — `computeDeterministicFindings` (GST-arithmetic mismatch
  against the standard 10% AU rate with a 1-cent tolerance, quotation expiry — both reported as
  "potential discrepancy," never a confirmed error); `generateComparisonSummary` (skips the AI call
  entirely when the quote-id set and both source snapshots are unchanged since the last generation);
  `updateComparisonSummary`/`markReviewed` (scoped by `{id, organisationId, maintenanceRequestId}` —
  closes a cross-property-within-same-org authorization gap the original signatures would have
  allowed); `freezeComparisonForSubmissionPack` (transitions to `FINALISED`, or creates a fresh row +
  sets `supersededByComparisonId` on the old one if it was already `FINALISED` — a row already used
  in a committee pack is never mutated retroactively).
- **`quote-extraction.service.ts`'s job handler** — completion write changed from an unconditional
  transaction to a guarded `updateMany` (`where: {id, status: {not: 'SUPERSEDED'}}`) followed by
  field writes only if it matched a row; returns `{status: 'SUPERSEDED', skipped: true}` otherwise.
- **`committee-external-access.service.ts`** — new `getVerifiedAttachment(rawToken, attachmentId)`,
  gated by the same `otpVerifiedAt` check as `getVerifiedPack` and the same frozen
  `quotesSnapshot[].attachmentIds` allow-list `getAttachment` already used; 401 before verification,
  404 for any attachment outside the pack's own frozen snapshot (even one added to the same quote
  afterward).
- **`committee-submission-pack.service.ts`** — `tryFreezeComparison` wraps
  `freezeComparisonForSubmissionPack` in a try/catch that swallows `ConflictError` (STALE/DRAFT/no
  comparison) and falls back to `comparisonSummaryId: null`, so a missing or not-yet-reviewed
  comparison never blocks committee pack preparation — a deliberate reading of "the manual workflow
  must remain available when AI is unavailable/unreviewed."

## 5. API and OpenAPI

New routes: `POST/GET /quote-rounds/quotes/:id/attachments/:attachmentId/extraction` and
`/extractions/:extractionId[/fields/:fieldId/correct|accept][/promote]` (all `quotes.view`/
`quotes.manage` — no separate AI capability, mirroring onboarding's own single-capability gate);
`GET/POST /maintenance-requests/:id/comparison-summary`, `PATCH .../comparison-summary/:summaryId`,
`POST .../comparison-summary/:summaryId/review` (same capability pattern); `GET
/committee-approval/:token/attachments/:attachmentId` (unauthenticated, OTP-gated). All registered
in `src/openapi/paths/quotes.paths.ts`/`committee.paths.ts`; `openapi-contract.test.ts` passes
(8/8), confirming the generated spec matches the live route table.

## 6. Frontend implementation

All additive to existing screens — no new screen, so the Stitch-unavailable fallback already
exercised in M2–M4 applies again (Stitch's MCP tools failed to load again this session).

- **`quote-extraction.types/api/hooks.ts`**, **`quote-comparison.types/api/hooks.ts`** — new
  modules mirroring `quote-rounds.api.ts`/`.hooks.ts`'s established conventions exactly (same
  `apiClient` wrapper, same `useQuery`/`useMutation` + explicit `queryKey` + `invalidateQueries`
  pattern).
- **`QuoteExtractionReviewPanel.tsx`** — Analyse/Retry trigger, polls while `PENDING`/`PROCESSING`
  (2s interval, same pattern as the onboarding extraction poll), per-field review reusing
  `ProvenancePill`/`provenanceOf` from the onboarding-review components (adapted to
  `{confidence, sourcePage}`), inline Accept/Correct, explicit Promote action. Wired into
  `QuoteAttachments.tsx`'s `AttachmentRow` as a small status badge/trigger — never blocks the
  existing replace/remove actions.
- **`ComparisonSummaryCard.tsx`** — Generate/Regenerate (disabled when AI is unavailable for the
  organisation, never hidden — the manual workflow underneath is always present regardless),
  status badge (Draft/Reviewed/Out of date/Finalised), deterministic findings + AI
  cross-quote-differences rendered through one reused `ValidationIssueList` (certainty mapped to
  severity: `OBSERVATION→INFO`, `POTENTIAL_DISCREPANCY`/`CLARIFICATION_REQUIRED→REVIEW`,
  deterministic findings always `REVIEW`), per-quote scope/inclusions/exclusions/warranty notes,
  suggested-clarification-question list with an "Ask" action that only appears when the quote has
  an existing M4 invitation thread, inline summary-narrative editing, Mark reviewed. Embedded in
  both `QuoteComparisonPage.tsx` (RFQ-round path, with a lifted `clarificationDraft` state so an
  "Ask" click pre-fills the matching `QuoteCard`'s `ClarificationPanel`) and
  `QuoteWorkflowSection.tsx` (Direct Work path, with an empty invitation map so clarification
  drafting is correctly unavailable there).
- `quote-rounds.types.ts`'s `QuoteAttachment` extended with `extractionId`/`extractionStatus`
  (read-only, surfaced by `quote-rounds.service.ts`'s `listAttachments` — never exposes field
  values, only extraction state).

Frontend commit: `0a20ec6` — "M5 frontend: AI document extraction review and structured quote
comparison" (12 files, 1056 insertions).

## 7. Testing and acceptance

**Automated (mocked AI, synthetic data), backend** — full suite: 1322 tests across 92 files;
1315 passed outright, 6 failed only inside a combined run (`financial-accounts-payable`,
`financial-budgets`, `financial-reminder-delivery`, one `quote-m4-enhancements` setup call,
`quote-extraction`'s own new concurrency test), all 6 confirmed passing when their files are
re-run in isolation (106/106 and 10/10 respectively) — the project's already-documented
cross-file Postgres connection-pool contention pattern, not a regression; none of the failures
were in financial/quote logic itself, only in shared test-setup HTTP calls. `npx tsc --noEmit` and
`npx eslint src test --quiet` both clean. M5's own files specifically
(`quote-extraction`, `quote-comparison-ai`, `quote-attachments`, `quote-m4-enhancements`, `ai`,
`committee-approval`, `committee-external-access`, `committee-membership`,
`work-order-variation-committee`, `openapi-contract`, `quotes`, `maintenance`) run together:
171/171 passed.

**Automated, frontend**: full suite 369/369 passed, `npx tsc --noEmit` clean, `npx eslint src
--quiet` clean, `npm run build` succeeds.

**Minimal controlled live-AI validation** (per §8's own requirement, run against the dev servers
already running on ports 4201/5174, real `AI_PROVIDER=deepseek`, no mocking): seeded a throwaway
organisation ("M5 Live Validation Org", via direct API calls — never through the RFQ-invitation
flow, so no email was sent) with one Direct Work work order and two competing contractor quotes
(one with a deliberate GST-arithmetic mismatch and a past `validUntil`, one clean), then called
`POST /maintenance-requests/:id/comparison-summary` for real. The live model correctly: produced
output matching the full `comparisonAiContract` schema; never ranked or recommended a quote;
correctly phrased missing scope information as "not stated" rather than inferring a confirmed
exclusion; and both deterministic findings (GST mismatch, expiry) were computed correctly
alongside it. Extraction's own live-AI path (which requires an uploaded document) was deliberately
**not** exercised, per the standing project instruction to avoid S3 writes during live testing —
this is covered instead by the mocked-AI integration tests above; a manual one-document
upload-and-analyse click is the recommended final check whenever that constraint is lifted.

**Browser acceptance** (same seeded organisation, logged in through the real sign-in form — no
token injection): confirmed `ComparisonSummaryCard` renders correctly on the Direct Work workflow
section with live data (narrative, deterministic findings with correct REVIEW/INFO severity badges,
per-quote notes, suggested clarification questions with "Ask" correctly hidden for this Direct Work
quote pair); confirmed the Generate/Regenerate action is disabled while the test organisation's own
`aiEnabled` flag is off and becomes enabled once it is on — i.e., the "manual workflow remains fully
available when AI is unavailable" gate behaves correctly end-to-end, not just in unit tests;
clicked **Mark reviewed** live (status badge updated to "Reviewed," the action itself disappeared
once reviewed, matching the service's own transition rules); clicked **Edit summary**, replaced the
narrative, and saved — confirmed the edited text persisted and is now preferred over the AI
original; clicked **Regenerate** again afterward and confirmed the dedup logic correctly made no
new AI call and left the manager's edit and status untouched, since nothing relevant had changed —
a live demonstration of §2's "avoid unnecessary AI regeneration" requirement.

Replacement/staleness/invalidation/manual-fallback behaviour (document replacement during
extraction, quote revision marking a comparison `STALE`, `FINALISED` rows never mutated, manual
attachment/quote workflows unaffected by AI availability) is covered by the dedicated integration
tests in §4/§1 above and was not separately re-driven through the browser, since it requires
multi-step state not practical to assemble manually without seeding more fixtures than the
constraint above allows comfortably.

No emails were sent to any contractor or customer during this validation (Direct Work path only,
no RFQ invitations created). The seeded validation organisation and its two contractors/quotes
remain in the local dev database (`wasl_property_dev`) for inspection; nothing was written to
production, and no S3 objects were created.

## 8. Known limitations and outstanding items

Carried forward from the architecture design's own §9, still accurate:

- Supporting documents (`SUPPORTING_DOCUMENT` type) are not extracted — only
  `ORIGINAL_QUOTATION`.
- No per-organisation feature flag narrower than `Organisation.aiEnabled` gates quotation
  extraction/comparison independently of the conversational assistant.
- Direct Work quotes have no M4 contractor communication thread yet, so AI-suggested
  clarification questions cannot be sent for them (the "Ask" action is correctly hidden, not
  broken) — a genuine M8-or-later item if Direct Work ever needs the same two-way thread RFQ
  rounds already have.

New from this pass:

- The live-AI validation above covered the comparison feature only; a manual, one-document,
  real-AI extraction click (upload → Analyse → review → promote) is still recommended once the
  no-S3-writes-during-testing constraint can be lifted for a short window.
- `quoteLabels` passed into `ComparisonSummaryCard` on the Direct Work path only knows the
  currently-displayed (latest) quote's contractor name — a comparison referencing an earlier,
  superseded Direct Work quote on the same request falls back to the generic "A quote" label.
  Cosmetic only (the correct quote content and findings still display); fixing it properly would
  require `QuoteWorkflowSection` to fetch every historical quote on the request rather than just
  `workOrder.quotes[0]`, which is out of scope for this milestone.

## 9. Local commits and readiness for M6

Backend: `1a1e9e7`, `ba9d499`, `0f106a7` (all local, from the already-approved extraction
checkpoint). Frontend: `0a20ec6` (this pass). Nothing has been pushed, merged, or deployed, and M6
has not been started, per the checkpoint's own standing constraint. This report is the final M5
approval gate — awaiting review before any further milestone work begins.
