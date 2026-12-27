# Maintenance Workflow — M4 Completion Report: Quotation and Communication Enhancements

M3 is approved (backend `b96b9bd` + reconciliation `83522ee`, frontend `98a2523`). This report
covers M4 in full — manual quotation GST breakout, quote revision/supersession, contractor
clarification threads, reject-all-quotations plus follow-up rounds, maintenance job rejection, and
the completion of the `REJECT_JOB`/`REJECT_ALL_QUOTES` committee-decision dispatch M3 left as
"unchanged from pre-M3" — per `docs/architecture/maintenance-m4-architecture-design.md`, as
actually implemented and as corrected by this pass's own live acceptance testing.

## 1. Executive summary

M4 closes the remaining quotation-and-communication gaps the client's gap analysis flagged:
contractors can now be asked and can answer clarifying questions before or after quoting; a manual
or revised quotation carries GST breakout, reference, validity, and manager-provenance fields; a
quote can be formally revised (superseding its prior commercial terms, repointing the work order,
and automatically re-raising any pending committee review so a revised offer can never inherit
approval granted to different numbers); an RFQ round can be rejected outright with a structured
reason and followed by a fresh round; and a maintenance request itself can now be rejected as a
terminal outcome, distinct from "cancelled."

Three genuine defects were found and fixed only by actually exercising the feature end to end — not
by code review alone, which is exactly the discipline this milestone's own testing strategy called
for:

1. **"Revise quote" was wired into the RFQ comparison page but not into the Work Order detail page**
   (`QuoteWorkflowSection.tsx`) — the architecture design doc's own §5 named this file as the
   target, but implementation only reached `QuoteComparisonPage.tsx`'s `QuoteCard`. A quote recorded
   directly on a Work Order (no RFQ round — the majority of this demo organisation's existing jobs)
   had no revision path at all. **Fixed**: extracted the shared form into
   `src/modules/quotes/ReviseQuoteForm.tsx` and wired it into both screens.
2. **`REJECT_ALL_QUOTES` was dead code for every real committee decision.**
   `cancelViaCommitteeDecision` only matched a round still `DRAFT`/`OPEN`, but a committee approval
   request can only ever exist once a quote has a commercial amount — for an RFQ round that is only
   true *after* `award()`, which unconditionally moves the round to `AWARDED` first. So the one round
   state this dispatch was ever actually invoked against was exactly the one state it refused to
   touch, making the whole feature a silent no-op. Caught by a new integration test, not by review.
   **Fixed**: the committee-dispatch path now explicitly allows cancelling an `AWARDED` round
   (the manager-facing `cancel()` action is unchanged and still refuses one).
3. **Once a work order exists, the maintenance request detail page had no way back to a cancelled
   round's comparison page** — "Request new quotes" became unreachable in-app the moment fix #2
   above actually started firing. **Fixed**: a small "Quotation round cancelled" card now appears
   alongside the Work Order card whenever this happens.

All three are genuine M4 defects (not pre-existing regressions), found during this pass's own live
browser acceptance and backend test-writing, fixed, regression-tested, and committed locally as
part of this milestone — not deferred.

## 2. Implemented requirements

Against the maintenance-workflow gap analysis's own REQ IDs:

| REQ | Description | M4 status |
|---|---|---|
| REQ-06-11 | Send clarification questions to contractors | **Implemented** — `QuoteClarificationMessage` thread, staff + public token-authenticated sides |
| REQ-06-12 | Q&A deliverable via email | **Implemented** — email notification on both directions (manager→contractor, contractor→manager) |
| REQ-06-13 | Q&A deliverable via mobile notification | **Out of scope** — no native app, unchanged from M3's own exclusion |
| REQ-06-14 | Contractor replies logged against quote | **Implemented** — scoped to `QuoteRoundInvitation`, visible on the staff clarification panel and the contractor's own RFQ page |
| REQ-07-06 | Committee approves a specific quotation | **Unchanged from M3** — already implemented |
| REQ-07-07 | Committee rejects all quotations → re-quote | **Implemented** — `QuoteRoundsService.cancelViaCommitteeDecision` + `createFollowUpRound`, including the dispatch fix in §1 item 2 |
| REQ-07-08 | Committee rejects entire job, with reason | **Implemented** — `MaintenanceService.rejectViaCommitteeDecision`, `MaintenanceRequest.REJECTED` |
| REQ-08-01 | Triggered by committee (or manager) rejection | **Implemented** — both actors now reach the same terminal `REJECTED` status via `reject()`/`rejectViaCommitteeDecision` |
| REQ-08-02 | Pre-built communication template to notify reporter | **Implemented** — dedicated rejection template interpolating the reason, replacing the generic status-change message for this case |
| REQ-08-03 | Notification states specific rejection reason(s) | **Implemented with a working default** — free-text `reason` only (the client's own gap-analysis doc left this a literal placeholder, "XYZ reasons," with no taxonomy supplied; a structured taxonomy can layer on later without a breaking change) |
| REQ-08-04 | Job closes with status "Rejected" | **Implemented** — additive `REJECTED` enum value, reachable only via the dedicated reject action, never the generic status transition |
| REQ-05-07 | "The agent" vs. "team member" naming | **Unresolved, non-blocking** — carried forward unchanged from M3; manual quotation capture works regardless of which term is used for the role |

## 3. Architecture and schema changes

One migration pair, both forward-only, no destructive changes:
`20261226103630_m4_quotation_communication_enhancements` and `20261226104037_m4_activity_event_types`
(a third, empty folder from an earlier iteration, `20261226103625_...`, is a harmless no-op —
`npx prisma migrate status` confirms the database schema is up to date with no pending migrations
or drift).

New fields (all additive, nullable): `ContractorQuote.{quotationReference, quotationDate,
validUntil, amountExclGst, gstAmount, managerNotes, previousQuoteId, supersededAt}` plus
`'SUPERSEDED'` added to `ContractorQuoteStatus`; `QuoteRound.{cancelledReason, comparisonNotes,
comparisonNotesUpdatedAt, comparisonNotesUpdatedByUserId, followUpOfRoundId}`;
`QuoteRoundInvitation.lastReminderSentAt`; `Contractor.serviceArea`;
`MaintenanceRequest.{rejectionReason, rejectedAt, rejectedByUserId}` plus `'REJECTED'` added to
`MaintenanceRequestStatus`. New model `QuoteClarificationMessage` (flat per-invitation thread,
mirrors `CommitteeApprovalComment`'s established shape: `id, organisationId,
quoteRoundInvitationId, senderType (MANAGER | CONTRACTOR), senderUserId, body, createdAt`).

New backend modules: `src/modules/quotes/{quote-clarification.service,quote-clarification.schemas}.ts`.
Extended: `quotes.service.ts` (`reviseQuote`), `quote-rounds.service.ts`
(`cancelViaCommitteeDecision`, `createFollowUpRound`, `sendReminder`, structured `cancel` reason),
`maintenance.service.ts` (`reject`, `rejectViaCommitteeDecision`), `committee-decision.service.ts`
(dispatch fix), `contractors.service.ts`/`contractors.schemas.ts` (`tradeType`/`serviceArea` query
params).

## 4. Backend services — quotation lifecycle and revision handling

`QuotesService.reviseQuote(organisationId, actorUserId, quoteId, input)` is allowed only from
`SUBMITTED | UNDER_REVIEW | APPROVED | REJECTED` (a quote with real commercial content already);
`REQUESTED` still uses the plain `submit()` path, and `DECLINED/WITHDRAWN/NOT_SELECTED/EXPIRED/
SUPERSEDED` are refused as terminal. Inside one transaction: creates a new `ContractorQuote` row
(same contractor/round/work-order/organisation/source, fresh commercial fields, `status:
SUBMITTED`, `previousQuoteId` pointing at the old row, `workflowMode`/`approvalStatus`/
`signatureStatus` all reset to null — **a revision always starts its own workflow decision from
scratch, never inherits one**); marks the old row `SUPERSEDED` (its historical commercial fields are
never mutated — full before/after history is preserved); if the work order's `selectedQuoteId`
currently points at the old quote, repoints it to the new one in the same transaction (the single
mechanism that keeps the Work Order release gate from ever reading a stale, already-decided quote
again). If a `CommitteeApprovalRequest` for this maintenance request is currently `PENDING`,
automatically re-raises it via the exact same M3 resubmission-supersedes-prior-request mechanism
already used for material changes — satisfying this milestone's own requirement that "a revised
quotation cannot inherit approval granted to materially different commercial terms" without
inventing a second supersession mechanism.

Live-verified end to end (see §10): revising a rejected Direct Work quote produced a new `SUBMITTED`
quote at the new amount, the old quote correctly shown as `Rejected`/superseded, the Work Order's
Approval & Acceptance tile reset to a fresh workflow-mode picker, and the Activity log recording
"Quote revised: Acme Roofing · 4500 AUD" (confirmed present after a page reload — see §9's note on
the activity-feed cache-invalidation gap).

## 5. Contractor communication architecture (clarification threads)

`src/modules/quotes/quote-clarification.service.ts`: `ask()` (staff, `quotes.manage`-gated) and
`reply()` (public, resolved via the exact same long-lived, non-consuming RFQ token already used for
submit/decline — no new credential type). Both append to the flat `QuoteClarificationMessage` list
and notify the other side (manager→contractor via a new minimal email template reusing the RFQ
email's fire-after-commit pattern; contractor→manager via the existing `notifyOrgStaff` wiring). A
contractor can never see another contractor's thread — the only lookup path is
token→invitation→thread, never an id a contractor could guess or enumerate. A new
`createContractorClarificationRateLimiter()` (token-keyed, 20/hour/token, mirrors the committee OTP
limiter's shape) bounds the public endpoint.

Frontend: a `ClarificationPanel` modal on each `QuoteCard` in `QuoteComparisonPage.tsx` (staff side)
and a `ClarificationSection` on `RfqResponsePage.tsx` (public contractor side, shown regardless of
quote status since a contractor may ask before ever submitting).

## 6. Committee integration (and the dispatch bug found/fixed this pass)

Before M4, both `REJECT_ALL_QUOTES` and `REJECT_JOB` committee decisions resolved by calling
`quotes.rejectViaCommitteeDecision` on the pack's single governing quote — identical behaviour
despite the names promising different scopes (this is exactly what M3's own report flagged as
"unchanged from pre-M3"). M4 changes the dispatch in `committee-decision.service.ts`:
`ALL_QUOTES_REJECTED` now calls `QuoteRoundsService.cancelViaCommitteeDecision` (cancels the entire
round, cascading every still-live quote in it to `REJECTED`); `JOB_REJECTED` now calls
`MaintenanceService.rejectViaCommitteeDecision` (sets the maintenance request's own terminal
`REJECTED` status). Both pass `'Committee decision: ${outcome}'` as the reason.

**The bug** (§1 item 2): `cancelViaCommitteeDecision`'s original lookup only matched a round still
`DRAFT`/`OPEN`. But `CommitteeApprovalRequestService.createRequest` requires a governing quote with
a commercial amount — for an RFQ round, the work order's `selectedQuoteId` (and therefore a
commercial amount) only exists *after* `award()`, which unconditionally transitions the round to
`AWARDED` in the same operation. So every reachable real-world committee decision against an
RFQ-sourced quote is made against an already-`AWARDED` round — the one state the original guard
refused, making the feature silently do nothing (the round stayed `AWARDED`, the quote stayed
`UNDER_REVIEW`) every single time. A new integration test
(`committee-approval.test.ts`, "M4 — resolves REJECT_ALL_QUOTES once quorum is met, cancelling the
RFQ round itself") caught this by asserting the round's and quote's actual post-decision database
state, not just the committee request's own resolved outcome.

**The fix**: `cancelInternal` now takes an explicit per-caller `blockedStatuses` list rather than a
single hard-coded guard — the manager-facing `cancel()` keeps refusing to touch an already-`AWARDED`
round (that round was awarded through a deliberate manager decision; this generic action was never
meant to undo it), while `cancelViaCommitteeDecision` is allowed to cancel one, since that is in fact
the only status it is ever invoked against. Verified: the quote cascades correctly from
`UNDER_REVIEW` (its state while a committee reviews it) to `REJECTED`, exactly like the pre-existing
cascade already handled `REQUESTED`/`SUBMITTED`.

A second, related gap (§1 item 3) was found while verifying the fix's user-facing reachability: once
a work order exists, `ManagerRequestDetailPage.tsx` always rendered the Work Order card instead of
the quote-round card, with no branch at all for "a round behind this work order was cancelled" —
meaning the newly-functional `REJECT_ALL_QUOTES` path had no in-app way to reach
`QuoteComparisonPage.tsx`'s "Request new quotes" action. Fixed with a small additional card, verified
by a new frontend test.

## 7. Financial integration boundary (unchanged, verified)

Confirmed by code inspection: `PurchaseCommitmentService.createCommitment` is not called from any
quote/quote-round/committee/clarification/rejection path added or touched this milestone. Budget
impact continues to be shown read-only (M2) without creating a commitment anywhere in this surface.
Formal work-order-issuance commitment-lifecycle integration remains M6/M7, per this milestone's own
explicit exclusion.

## 8. OpenAPI documentation

All 9 new/changed routes registered with full path entries, including required capability,
guard/behaviour description, and realistic response codes:
`POST /quotes/:id/revise`, `POST /quote-rounds/:id/follow-up`,
`PUT /quote-rounds/:id/comparison-notes`, `POST /quote-rounds/invitations/:id/remind`,
`GET/POST /quote-rounds/invitations/:id/clarifications`, `GET/POST /rfq/:token/clarifications`,
`PATCH /maintenance-requests/:id/reject`. Four entity/component schemas updated with the new M4
response fields (`maintenanceRequestSchema`, `contractorSchema`, `contractorQuoteSchema`,
`quoteRoundSchema`), scoped only to fields M4 itself introduced — pre-existing, unrelated
documentation drift (e.g. `contractorQuoteSchema`'s status enum already missing `UNDER_REVIEW`/
`EXPIRED`/`NOT_SELECTED` before M4) was deliberately left untouched, per the standing "no broad
unrelated refactors" rule. `test/unit/openapi-route-coverage.test.ts` (a real, deterministic gate —
fails if any registered route lacks an OpenAPI entry) and `test/unit/openapi-validation.test.ts` both
pass.

## 9. Frontend implementation

No new screens — every addition extends an existing page, per this milestone's own §12 reuse
mandate and the same Stitch-unavailable fallback already used for M2/M3 (`ToolSearch` for
`mcp__stitch__*` confirmed unavailable twice this pass).

- **`ContractorsListPage.tsx` / `RequestQuotesPage.tsx`**: trade-type and service-area filter inputs
  (client-side, over the already-fully-fetched eligible-contractor list — a small, justified backend
  addition extended `listContractorEligibilityForRequest`'s own `select` to also return
  `tradeTypes`/`serviceArea`, rather than adding a new filtered endpoint, preserving the invariant
  that an eligible contractor is never silently hidden from the manager).
- **`QuoteComparisonPage.tsx`**: GST breakdown fields (`GstBreakdownFields`, shared component, with a
  client-side data-entry mismatch warning only — never a tolerance band, per ADR-018's own
  documented caution); comparison notes (`ComparisonNotesCard`); a clarification thread per quote
  card (`ClarificationPanel`); a reminder action per pending invitation (`RemindButton`); "Reject all
  quotations" (`CancelRoundModal`) and "Request new quotes" (`FollowUpRoundPanel`) round-level
  actions.
- **`QuoteWorkflowSection.tsx`** (Work Order detail page): a "Revise quote" action, added this pass
  after the gap in §1 item 1 was found live — shares `ReviseQuoteForm`/`GstBreakdownFields` with the
  comparison page via a new `src/modules/quotes/ReviseQuoteForm.tsx` module rather than duplicating
  the form.
- **`RfqResponsePage.tsx`** (public): a clarification section, shown across every quote-status
  branch.
- **`ManagerRequestDetailPage.tsx`**: a "Reject job" action (mandatory reason, hidden once a linked
  work order reaches `READY`, mirroring the backend's own guard) plus the cancelled-round
  reachability fix from §6/§1 item 3.
- **`ContractorDetailPage.tsx` / `AddContractorPage.tsx`**: inline-editable / create-time service-area
  field.

## 10. End-to-end browser acceptance

Run against the restarted dev backend (port 4201, confirmed picking up all M4 code via a fresh
`tsx watch` process after discovering the previously-running one predated this milestone's changes)
and the already-running dev frontend (port 5174), reusing the existing "M3 Committee Acceptance Co"
demo organisation and its seeded maintenance requests/work orders/quotes rather than constructing new
fixtures from scratch.

**Maintenance job rejection — fully verified.** Opened a fresh, unassigned "Garden irrigation repair"
request, clicked "Reject job," confirmed the mandatory-reason modal, submitted a reason. The page
correctly updated: status badge "Rejected," a card showing the exact reason, an Activity entry with
timestamp, and both "Reject job" and "Update status" controls correctly disappearing (the terminal
state has no further transitions).

**Quote revision — fully verified, on both entry points.** On the Work Order page for a
previously-committee-rejected quote ("Replace lift motor," rejected via an M3-era `JOB_REJECTED`
decision), clicked the newly-added "Revise quote," changed the amount (4,200 → 4,500 AUD) and GST
breakdown fields, and saved. The page correctly showed: Quote Amount tile updated to 4,500.00/
Submitted, Approval & Acceptance reset to a fresh workflow-mode picker (confirming the revision
starts its own decision from scratch), the Commercial Summary's Original Award unchanged at 4,200.00
(a revision is not a variation), and — after a reload — an Activity entry "Quote revised: Acme
Roofing · 4500 AUD" (the activity feed itself is not invalidated by the mutation's own query-cache
update, a pre-existing pattern shared by every quote mutation in this module, not an M4 regression —
noted in §12 as a minor, low-priority, pre-existing limitation).

**Contractor trade-type/service-area filtering — verified live.** On a fresh "Clubhouse AC compressor
replacement" request's Request Quotes screen, filtering the eligible-contractor list by a
non-matching trade type ("Electrical" against an HVAC-ineligible roofing contractor) correctly
produced "No contractors match these filters," and clearing the filter correctly restored the
eligible list.

**RFQ-invitation-dependent features (GST capture at submission, clarifications, reminders,
reject-all-quotations, follow-up rounds) — automated-test-only coverage, by explicit instruction.**
Actually sending a "Request for Quotes" invitation to a contractor during this live pass would have
emailed a real contractor address, which the permission system correctly blocked as an unsanctioned
communication — consistent with this project's standing "never trigger a real test email/
communication" rule (the exact same constraint M3's own report documented for the external-OTP
channel, §17 there). Per explicit instruction, these flows are documented as covered by automated
tests only: `quote-m4-enhancements.test.ts` (11/11, email mocked via the existing
`test/setup.ts` mock) and `quote-comparison.test.tsx` (13/13, API layer mocked). The synthetic test
request created for this attempt ("Clubhouse AC compressor replacement") was rejected afterward as
cleanup, with no RFQ ever sent and no real side effect produced.

**Not separately walked live this pass, covered by automated tests instead:** cross-contractor
clarification-thread isolation, cross-org/cross-property isolation (unchanged from M1–M3, not
re-touched by M4), and general property management without strata (M4 adds no strata-specific
behaviour — every new field/action is conditioned only on ordinary `maintenance.manage`/
`quotes.manage` capabilities, never on `Property.isStrataManaged`).

## 11. Security and audit validation

- Every new write route re-derives organisation/property scope server-side exactly as existing ones
  do; no new "visibility only enforced by hiding a button" pattern introduced.
- The public clarification-reply endpoint is reachable only via the existing long-lived,
  non-consuming RFQ token (no new credential type, no weakening of that token's existing semantics —
  still revoked via the invitation's own `revokedAt`, still scoped to exactly one invitation row).
- A contractor can never see another contractor's thread (token→invitation→thread is the only lookup
  path).
- New activity-log entries for every new mutation (quote revision, round cancellation with reason,
  follow-up round creation, reminder sent, clarification posted both directions, comparison-notes
  edit, job rejection with reason) — all via the existing `recordActivity`, no new audit mechanism.
- No raw RFQ/clarification token is ever logged.
- `REJECTED` is reachable on `MaintenanceRequest` only via the dedicated `reject()` action (mandatory
  reason) — the frontend's `validStatusTransitions` deliberately excludes `REJECTED` as a *target*
  from every other status's generic transition array, even though the backend's own transition table
  would technically allow it, so a manager can never reach it through the plain status dropdown.

## 12. M4 conditional approval follow-up: manual quotation attachments

M4 was conditionally approved subject to completing manual-quotation attachment upload (the gap
flagged in the original §12, now resolved — see below) as a direct dependency for M5's AI quotation
extraction. This section covers that follow-up pass in full: attachment upload/view/replace/remove on
a manually-recorded `ContractorQuote`, their exposure to the comparison page and committee submission
pack, authenticated committee-portal document retrieval, and approval-invalidation on material
document changes. No M5 work (AI extraction) was started.

### 12.1 Architecture — reuse, not a parallel system

A full presign/register/list implementation for quote attachments already existed, unused by the
frontend, in `quote-rounds.service.ts`/`.controller.ts`/`.routes.ts` (mounted under
`/api/v1/quote-rounds/quotes/:id/attachments...`) — an initial attempt to build a second, parallel
attachment service on `quotesRouter` was caught by the TypeScript compiler surfacing pre-existing
call sites with the same shape, deleted before being wired into any route, and the existing module
was extended in place instead. This is exactly the "inspect existing implementations before making
changes" instruction's own purpose.

### 12.2 Schema

`ContractorQuoteAttachment` extended (migration
`20261227070541_quote_attachment_lifecycle`, applied to both the dev and test databases): new
`documentType` (`ORIGINAL_QUOTATION | SUPPORTING_DOCUMENT`, required), `status`
(`ACTIVE | REMOVED`, default `ACTIVE`), `removedAt`, `removedByUserId`, `replacesAttachmentId`
(unique self-relation, mirroring `ContractorQuote.previousQuoteId`'s own revision-history
convention). Three additive `ActivityEventType` values
(`QUOTE_ATTACHMENTS_ADDED`/`QUOTE_ATTACHMENT_REPLACED`/`QUOTE_ATTACHMENT_REMOVED`). No destructive
changes, no new tables beyond what the feature needed, no new storage infrastructure.

### 12.3 Backend services and security

- A quote in a terminal/historical status (`SUPERSEDED`, `DECLINED`, `WITHDRAWN`, `EXPIRED`,
  `NOT_SELECTED`) refuses all document changes (`ConflictError`, 409) — this is what satisfies
  "preserving historical documents associated with approved or superseded quotation versions": once a
  quote is frozen, its attachments are frozen with it.
- Per-quote document-count (`QUOTE_ATTACHMENT_MAX_FILES`, default 10) and per-file size
  (`QUOTE_ATTACHMENT_MAX_SIZE_MB`, default 15) limits, enforced server-side, not just in the UI —
  replacing the feature's prior, borrowed `CREDENTIAL_DOCUMENT_MAX_SIZE_MB` env var with its own.
  `registerAttachment`/`registerPublicAttachment` (the contractor-facing RFQ path) both had a real,
  pre-existing gap where the request body was never validated by zod at all — fixed on both paths.
- Replace is a soft-delete-and-relink (old row → `REMOVED` + `removedAt`/`removedByUserId`; new row
  created with `replacesAttachmentId` pointing at it) — no S3 object is ever physically deleted,
  consistent with the rest of the codebase's document features.
- Replacing or removing a document on a quote that currently governs a `PENDING`
  `CommitteeApprovalRequest` automatically re-raises that approval via the exact same M3
  resubmission-supersedes-prior-request mechanism already used for commercial-term revisions — a
  material document change can never ride on approval granted before it existed. Scoped precisely to
  `selectedQuoteId` so a change to a losing (not-yet-awarded) quote's documents never falsely
  invalidates an unrelated approval.
- Cross-organisation/property/contractor access is rejected the same way every other module in this
  codebase rejects it (404, never a 403 that would confirm existence) — verified in both the new
  integration tests and the live walkthrough (§12.6).

### 12.4 Committee access to document content

`CommitteeSubmissionPack`'s pre-existing `quotesSnapshot[].attachmentIds` (it already had this field
before this pass — the pack-building code had anticipated the feature) is now populated from
`ACTIVE`-only attachments at prepare time, frozen for the life of the pack. A new authenticated
committee-portal endpoint, `GET /api/v1/committee/approval-requests/:id/attachments/:attachmentId`
(gated `committee.view`), resolves a document only if its id is in that frozen snapshot — denying
access to a document added to the quote *after* the pack was prepared, or belonging to an unrelated
quote, even for a legitimate committee member on a legitimate request. The existing **external,
unauthenticated OTP path was deliberately left untouched** — its own pre-existing design comment
already states document content is never exposed there; that remains true.

### 12.5 OpenAPI and frontend

OpenAPI updated for every new/changed route (`src/openapi/paths/quotes.paths.ts`,
`committee.paths.ts`) with real request/response schemas, including the two previously-bodyless
register endpoints. New `QuoteAttachments.tsx` component (list, add, replace, remove — visual
vocabulary matches the existing `CredentialDocumentPicker`, since this is additive to existing
screens, not a new one, so the Stitch-unavailable-fallback carve-out applies), wired into both
existing places a manually-recorded quote is shown: `QuoteComparisonPage.tsx`'s `QuoteCard` and
`QuoteWorkflowSection.tsx` (Work Order detail page) — covering both "new" and "existing" manually
recorded quotations without needing to touch `ManualRecordForm`/`CreateQuoteForm` directly, since
both immediately render into one of these two panels.

### 12.6 Live browser/API walkthrough

All 7 scenarios from the governing instruction demonstrated against the dev servers (backend
`:4201`, frontend `:5174`), using a freshly-seeded demo organisation and manually-created fixtures —
no RFQ invitation was ever sent, no real contractor was ever emailed:

1. **Manager records a quotation received externally** — PASS. Created manually (`source: MANUAL`),
   submitted.
2. **Uploads a synthetic contractor quotation PDF** — PASS. Verified through the actual browser UI:
   uploaded via the "Add document" control, listed with its "Original quotation" badge, no console
   errors.
3. **Quotation saved successfully** — PASS. Attachment persisted and reloaded cleanly.
4. **Original PDF retrievable/viewable** — PASS. The presigned GET URL returned by
   `GET /quote-rounds/quotes/:id/attachments` resolved HTTP 200.
5. **Available in the comparison listing and the committee submission pack** — PASS. After creating a
   `CommitteeApprovalRequest`, the new authenticated endpoint
   `GET /committee/approval-requests/:id/attachments/:attachmentId`, called with a genuine committee
   member session, returned 200 with the file metadata and a presigned URL.
6. **Unauthorised access denied** — PASS, three ways: no auth header → 401; a user in a completely
   unrelated organisation → 404; a committee member on the same request trying to reach an attachment
   uploaded *after* their pack was prepared (out-of-pack) → 404.
7. **Replacing an approval-relevant document triggers invalidation** — PASS. Replacing the governing
   `ORIGINAL_QUOTATION` document flipped the prior `PENDING` `CommitteeApprovalRequest` to
   `SUPERSEDED` (`outcome: SUPERSEDED_BY_MATERIAL_CHANGE`) with a new `PENDING` request created in its
   place — confirmed again independently for a remove of a `SUPPORTING_DOCUMENT`, showing the
   invalidation is correctly not gated on document type.

No bugs were found during this pass (the backend/frontend implementation was already covered by the
new automated tests below before the walkthrough ran). All synthetic attachments created for the
walkthrough (two small PDFs, used across three attachment rows total) were removed via the existing
soft-delete endpoint before finishing — `GET` on the quote's attachments now returns `[]`. No S3
bytes were, or needed to be, hard-deleted (by design, matching every other document feature in this
codebase); no new bucket or storage infrastructure was created. The synthetic demo organisation,
users, and the resulting 4-request committee-approval history were left in the dev database
deliberately (not production data, not cleanup-worthy, and may be reusable for a later pass).

### 12.7 M5 readiness

Everything M5's AI document-extraction pipeline will need to consume is already in place and was not
built further than this: original document identity (`id`, `storageKey` server-side,
`replacesAttachmentId` chain), quotation/quotation-version association (`contractorQuoteId`, plus the
same chain), organisation/property isolation (enforced the same way as every read/write path above),
document type and metadata (`documentType`, `fileName`, `contentType`, `fileSize`), upload provenance
(`uploadedByUserId`, `createdAt`), and full lifecycle/audit history (`status`, `removedAt`/
`removedByUserId`, the three new `ActivityEventType` entries). **No AI extraction logic of any kind
was implemented — M5 has not been started.**

## 13. Known limitations and outstanding items

- **Activity-feed cache staleness after a quote mutation** (§10) — the Work Order/Request detail
  pages' activity feed is not invalidated by `useReviseQuote`/`useApproveQuote`/`useRejectQuote`/etc.,
  so a fresh mutation's own activity entry only appears after a reload, not immediately. Pre-existing
  across the whole quotes module (confirmed: the same `invalidateForQuote` helper is shared by every
  quote mutation, none of which touch the activity query), not introduced or worsened by M4 or this
  follow-up. Low priority, cosmetic only — the underlying activity record is always correct
  immediately, as confirmed live.
- **Test-infrastructure connection-pool instability** (carried forward from M1–M3,
  `docs/architecture/test-infrastructure-connection-pool-debt.md`) — still open, reconfirmed again in
  this follow-up pass (see §14). Not a regression from this milestone or its follow-up; the specific
  files involved vary non-deterministically run to run and are never the same maintenance/quotes/
  committee files this work touched.
- **REQ-05-07's "the agent" vs. "team member" naming** — unresolved, non-blocking, carried forward
  unchanged from M1–M4.
- **RFQ-invitation-dependent live acceptance is deferred to M8, not implemented as a workaround here.**
  Actually sending a live "Request for Quotes" invitation, a clarification, a reminder, or a follow-up
  round to a real contractor would trigger a real email — blocked by this project's standing rule
  against unsanctioned test communications. These scenarios (GST capture at submission,
  clarifications, reminders, reject-all-quotations, follow-up rounds — and, from this follow-up pass,
  nothing new, since attachment upload itself needed no RFQ invitation to validate) remain covered by
  automated tests only (`quote-m4-enhancements.test.ts`, `quote-comparison.test.tsx`) until M8, at
  which point they must be validated live using **controlled test recipients only — never a real
  contractor.**

## 14. Automated test results

Per explicit instruction, initial full-suite results and isolated-rerun results are reported
**separately** below — never combined into one "reconciled" passing total.

### 14.1 Original M4 pass (quotation/communication enhancements, §1–§11)

**Backend** — initial full-suite run: 4 files / 6 tests failed
(`approval-policy.test.ts`, `contractor-compliance.test.ts`, `financial-banking.test.ts` ×3,
`financial-reminder-delivery.test.ts` — all outside maintenance/quotes/committee code), 83 files /
1269 tests passed, 1 skipped (88 files / 1276 tests total). Isolated rerun of the 4 failing files: 2
runs, 133/133 tests passed, 0 failures.

**Frontend** — initial full-suite run: 65/65 files, 363/363 tests passed, no failures (no isolated
rerun needed).

### 14.2 This follow-up pass (manual quotation attachments, §12)

**Backend** — initial full-suite run: 3 files / 3 tests failed (`financial-ledger.test.ts`,
`financial-levies.test.ts`, `financial-reports.test.ts` — all unrelated to quotes/committee/
maintenance code, none touched by this pass), 85 files / 1283 tests passed, 1 skipped (89 files /
1287 tests total). Isolated rerun of the 3 failing files: 3/3 files, 93/93 tests passed, 0 failures —
same established non-deterministic, different-file-each-run connection-pool signature as the
original M4 pass, not a regression introduced by this work. New: 11 tests in
`test/integration/quote-attachments.test.ts` (all passing in both the combined full-suite run and
isolation); `npx tsc --noEmit` clean; `npx eslint src test` clean; `npx prisma migrate status`: up to
date on both dev and test databases.

**Frontend** — initial full-suite run: 65/65 files, **369/369 tests** passed, no failures (no
isolated rerun needed). New: 5 tests added to `test/quote-comparison.test.tsx` (18/18), 1 test added
to `test/work-order-detail.test.tsx` (27/27). `npx tsc --noEmit` clean; `npx eslint src --max-
warnings=999`: 0 errors, the same 6 pre-existing warnings unrelated to any file touched this pass;
`npm run build`: clean, the same pre-existing chunk-size advisory.

## 15. Local commits and readiness for M5

All work described in this report is committed locally only, in each repository's own working tree:

**Backend** (branch `feature/scheme-onboarding-phase1-foundation`):
- `ad1bc9e` — M4 implementation (schema, services, routes, OpenAPI, 11 new integration tests)
- `a29cbf6` — fix: `REJECT_ALL_QUOTES` dispatch no-op (§6)
- `f3a2849` — M4 follow-up: manual quotation attachments (§12, this commit's own hash as of its last
  amend — self-referential, see `git log` for the true current hash if this file is amended again)

**Frontend** (same branch):
- `67c58c2` — M4 frontend implementation
- `144728b` — fix: revise-quote action missing from the Work Order view (§1 item 1)
- `bfcf26b` — fix: cancelled-round reachability (§1 item 3 / §6)
- `097d329` — M4 follow-up: manual quotation attachments frontend (§12)

Per explicit instruction: **do not push, merge, or deploy.** This report is the stopping point for
the final M4 approval gate — **M5 has not been started.**
