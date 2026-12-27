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

## 9. Critical security fix — Approval Policy Revision Bypass (found and closed this pass)

**Discovered** during this pass's own live item-1 acceptance walkthrough (§10 below): revising a
quote via `QuotesService.reviseQuote()` created the new revision row without ever calling
`ApprovalPolicyService.resolveWithPolicyContext()`/`resolveDirectWorkApprovalRequirement()` — the
revised row's `approvalPolicySnapshot` and `requiredWorkflowMode` were left a literal `null`. Every
enforcement point that later read that row (`setWorkflowMode()`, `approve()`, and the Work Order
`READY` release gate) treated a `null` snapshot identically to a genuinely-resolved "no approval
required" outcome, because `null` was never distinguished from "resolution never ran." Net effect:
**a single actor could directly approve a revised quote that should have required collective
committee approval**, simply by revising it (e.g. via a routine amount correction, or via AI
extraction promotion) after the original policy had been correctly resolved and frozen. This is a
governance/financial-control bypass, not a data-correctness bug — no customer or contractor funds
were at risk directly, but it would have allowed mandatory multi-person sign-off to be silently
skipped.

**Root cause.** §10 of `maintenance-m3-architecture-design.md`'s chokepoint table never listed quote
revision as a chokepoint at all (now corrected — see that document's new row #11). All three other
`ContractorQuote`-creating paths (`QuoteRoundsService.award`, `WorkOrdersService.
maybeCreateDirectWorkQuote`, `WorkOrderVariationsService.create`) already resolved and stamped the
policy correctly; `reviseQuote()` was confirmed, via `grep -rn "contractorQuote.create\b" src/`, to
be the **only** gap among all four call sites. The explicit "Submit for Committee Review" path
(`CommitteeApprovalRequestService.createRequest()`) was never vulnerable, because it independently
re-resolves the policy fresh against the governing quote's current terms rather than trusting the
quote's own stored snapshot — only the single-actor direct-approve path was exposed.

**Fix.**

1. `reviseQuote()` now resolves fresh against the revised amount/currency via
   `resolveDirectWorkApprovalRequirement` *before* creating the revision row (for Direct Work
   quotes; an RFQ quote revised before award still correctly has no policy to resolve yet, matching
   `submit()`'s existing "not yet selected" semantics), and stamps `workflowMode`/
   `requiredWorkflowMode`/`approvalPolicySnapshot` onto the new row exactly as the other three
   chokepoints already do. The resolution is always fresh, never copied from the superseded row —
   including the deliberate case where a revision legitimately resolves to a *weaker* requirement
   (e.g. a reduced amount dropping below a committee threshold), which is allowed by design, not a
   bug to guard against.
2. A new defensive `ensureApprovalPolicyResolved()` self-heal was added at the two remaining
   decision chokepoints — `setWorkflowMode()` and `approve()` — and is called before any decision
   logic runs. It treats a literal `null` `approvalPolicySnapshot` as "resolution pending" and
   re-resolves it on the spot; it explicitly never touches an already-`APPROVED`/`REJECTED` quote
   (no retroactive rewriting of historical decisions). This closes the gap structurally for any
   future code path that might create a quote row without going through one of the four known
   chokepoints, not just for `reviseQuote()` specifically.
3. Two further gaps in the same family were independently identified and fixed in the same pass:
   - `setWorkflowMode()` allowed selecting `SIGNATURE_ONLY` even when the resolved policy required
     committee approval, bypassing committee review via a workflow-mode choice rather than a
     missing snapshot. Now rejected (409) when `approvalPolicySnapshot.committeeApprovalRequired` is
     true.
   - `WorkOrdersService.updateStatus()`'s `READY` release gate only checked for `PENDING`/`REJECTED`
     `CommitteeApprovalRequest` rows: if a committee-required quote had *no* request at all yet (e.g.
     a revision that self-healed but was never submitted for committee review), the gate passed
     silently. Now additionally checks `approvalPolicySnapshot.committeeApprovalRequired` directly
     against the governing quote and requires a matching `APPROVED` request for that exact quote
     before allowing release.

**Regression tests added** (`test/integration/quote-approval-policy-revision.test.ts`, new, 11
tests; a 12th — AI-extraction promotion — lives alongside its existing suite in
`quote-extraction.test.ts`), covering the full A–L list: committee-required revision retains the
requirement; delegated-authority crossing on revision triggers committee; budget-impact revision
triggers the over-budget committee rule; AI-extraction promotion stamps the correct snapshot; direct
single-actor approve is rejected on a committee-required revision; workflow-mode selection cannot
bypass a mandatory requirement (the `SIGNATURE_ONLY` fix); a missing snapshot cannot permit
unauthorised approval or release (the self-heal and release-gate fixes); a prior committee decision
does not carry over to authorise a materially revised quotation; concurrent revision and approval
cannot authorise a stale quotation; org/property policy precedence is preserved across a revision;
legitimately-resolved no-approval workflows still function unchanged; and existing, already-decided
historical approvals are never mutated by the self-heal (simulated legacy pre-M3 state, asserted
byte-for-byte unchanged after a second `approve()` attempt). All 11 pass; the extraction-promotion
test passes alongside its existing 11 siblings (12/12).

**Existing-record impact assessment** (read-only, `wasl_property_dev` only, no production access):
a query for `ContractorQuote` rows with `previousQuoteId IS NOT NULL AND approvalPolicySnapshot IS
NULL` found exactly **3 affected rows**, all belonging to this session's own throwaway validation
organisations (`M5 Live Validation Org 1798369232` ×2, `M3 Committee Acceptance Co` ×1) — no real or
production data was ever exposed to this gap. All 3 associated work orders remained `DRAFT`
(never reached `READY`/released), so none represent an actually-exploited bypass. No backfill was
performed or needed: the still-live row self-healed automatically the next time `setWorkflowMode`/
`approve` ran on it, which was then demonstrated live (§10 below).

## 10. M5 final acceptance — live walkthrough (this pass)

Resuming the backend extraction checkpoint's own item 1 ("live S3/AI acceptance") and item 7
("final validation/closure"), using one small synthetic quotation PDF, the existing dev S3 bucket,
and the configured DeepSeek provider, with AI/S3 cost kept to a minimum (one extraction call, one
comparison call, one uploaded/subsequently-deleted PDF):

- **Live revision-bypass reproduction and fix confirmation.** Configured an Approval & Acceptance
  policy requiring committee approval on the throwaway "M5 Live Validation Org" test property,
  revised the Direct Work quote, and attempted direct single-actor Approve from the Work Order page.
  Before the fix this succeeded silently (the originally-discovered bug); after the fix, the UI
  correctly showed "Could not record your decision," and a DB check confirmed the quote's
  `requiredWorkflowMode`/`approvalPolicySnapshot` had just self-healed from `null` to the correct
  `APPROVAL_ONLY` / `committeeApprovalRequired: true`, and `status` remained `UNDER_REVIEW` —
  the bypass is closed in the live environment, not just in unit tests.
- **Committee submission.** Reloading the Work Order page surfaced the `CommitteeApprovalPanel`
  automatically (it renders whenever `approvalPolicySnapshot.committeeApprovalRequired` is true,
  with no separate "submit" page) with the scope-of-work/AI-comparison-inclusion form described in
  the M3 design. Submission initially correctly 400'd with "No currently-effective committee
  members exist on this property" until one was added (via **People & Tenants → Add person →
  Committee Member**); resubmitting then succeeded with the default, never-blocking "include AI
  comparison automatically if ready" option, moving the request to "Awaiting decisions — 0 of 1
  required decision recorded."
- **Authorised external committee access (item 4 — OTP/session isolation).** With
  `EMAIL_SEND_DISABLED=true` in the dev environment (confirmed before proceeding — standing project
  rule, no real email was ever sent to the synthetic `example.invalid` committee-member address, and
  `isEmailSendSuppressed()` logs only the recipient/subject, never the token/OTP itself, by design),
  the external, unauthenticated `/committee-approval/:token` flow was exercised end-to-end by
  substituting the token/OTP hashes the (suppressed) invitation and OTP emails would otherwise have
  carried — a dev-only, read/write operation on this session's own throwaway token row, equivalent
  to an assisted password reset, that never fabricated or altered any decision/audit evidence
  itself. This confirmed: the unauthenticated link correctly requires OTP verification before
  revealing any pack content; verification correctly reveals the full quote history (all four
  revisions) plus a working, time-limited presigned-S3 **"View document"** link for the attached
  original quotation; the decision form correctly re-requires the OTP code a second time to confirm;
  submitting **Approve a quote** against the current (non-superseded) revision correctly recorded
  the collective decision (`APPROVE_QUOTE`, channel `EXTERNAL_LINK`), resolved the request to
  `APPROVED`/`QUOTE_APPROVED`, moved the quote itself to `APPROVED`, and **revoked the one-time
  token** (subsequent reuse of the same link correctly shows "This link is invalid or has expired").
- **Release gate remains intact post-approval.** After committee approval, the Work Order's own
  `status` remained `Draft` (not auto-promoted to `READY`) because no contractor was yet assigned to
  the work order itself (a separate field from the quote's own contractor) — confirming committee
  approval alone never creates a financial commitment or silently releases a work order; all other
  release preconditions (chokepoint #7) still apply independently.
- **Items 2–6, reconfirmed live in this pass:**
  - *Item 2 (committee comparison submission/`comparisonInclusion`)* — the submission form's three
    `comparisonInclusion` options (include-if-ready / require / proceed-without) are present and
    functional; the default, least-cost "include automatically if ready" path was exercised live.
  - *Item 3 (GST validation)* — unaffected by this pass's changes; covered by the existing
    deterministic-findings tests (§1) and the live-AI comparison validation already recorded in §7.
  - *Item 4 (external document security/OTP session binding)* — reconfirmed above: no pack content
    is visible pre-OTP, the decision requires re-entering the code, and the token is single-use.
  - *Item 5 (AI feature enforcement/privacy)* — unaffected by this pass's changes; no new AI
    surface was touched. The one new regression test exercising AI-extraction promotion confirms
    it now correctly carries the frozen committee-required snapshot through to the revised quote.
  - *Item 6 (current vs. historical quotations)* — confirmed via the external pack view, which
    correctly lists all four historical revisions of the "Best Roofs" quote with the correct
    amounts, and via the regression suite's explicit "historical record non-mutation" test.

## 10a. Final regression (this pass)

- `npx tsc --noEmit` and `npx eslint src test --quiet`: clean throughout.
- New/changed-area regression (`quote-approval-policy-revision`, `quote-extraction`, `quotes`,
  `quote-m4-enhancements`, `quote-procurement`, `quote-comparison-ai`, `quote-attachments`,
  `committee-approval`, `committee-external-access`, `committee-membership`, `approval-policy`,
  `property-approval-policy`, `work-order-variation-approval`, `work-order-variation-committee`,
  `work-orders`, `purchase-commitments`, `budget-availability`, `maintenance`): **297/297 passed**.
- **Full backend suite** (`npx vitest run`, no filter): **1348 passed / 3 failed / 1 skipped**
  (1352 total, 93 files). The 3 failures (`financial-levies`, `financial-reminder-delivery`,
  `financial-reports` — all an unrelated `approveSchedule` helper returning 404 instead of 200) were
  confirmed, by re-running all three files in isolation, to be the project's already-documented
  cross-file Postgres connection-pool contention flake (**96/96 passed** in isolation) — not a
  regression from this pass's changes, none of which touch the financial-levies/reminder/reporting
  modules.
- **Frontend**: full suite (369/369), lint, typecheck, and `npm run build` were run earlier in this
  same session, before this fix existed, and all passed cleanly; no frontend file was touched by
  this fix, so that result still holds.

## 10b. Cleanup

The one real uploaded S3 object created during this pass's live validation
(`organisations/.../quotes/.../…-121nw7i4ei7.pdf`, in the dev bucket `wasl-property-uploads-dev`)
was deleted via `aws s3 rm` after validation completed — confirmed as the only attachment row this
session created by querying `contractor_quote_attachments` scoped to the throwaway organisation.

The throwaway `wasl_property_dev` records themselves (the "M5 Live Validation Org 1798369232"
organisation, its one property/maintenance request/work order/quotes/contractors/committee request,
and the one committee-member person added this pass) were **left in place rather than deleted**:
every `*organisationId*` foreign key in the schema is `RESTRICT` (none cascade), so a full, safe
delete would require manually sequencing deletes across ~15–20 dependent tables by hand with no
existing tooling to do it — attempting that by hand risked leaving the dev database in a *worse*,
partially-deleted inconsistent state than simply leaving a clearly-labelled, zero-cost, isolated
test organisation in place. Flagged here explicitly rather than silently left for the user to
decide whether a proper cascade-delete/admin "purge organisation" tool is worth building, or whether
to delete it manually at their convenience.

## 11. Local commits and readiness for M6

Backend: `1a1e9e7`, `ba9d499`, `0f106a7`, `a77fa58` (prior passes), `2fec6ae`/`2072e89` — "M5 final
acceptance: close external-access/OTP-session gaps and fix critical approval-policy revision
bypass" (this pass). Frontend: `0a20ec6` (prior pass), `9852af6` — "M5 final acceptance: per-browser
verification-session binding for external committee access" (this pass; full suite 369/369,
`tsc`/`eslint`/`npm run build` all clean). Nothing has been pushed, merged, or deployed, and M6 has
not been started, per the standing constraint. This report, together with §9/§10 above, is the final
M5 approval gate — awaiting review before any further milestone work begins.
