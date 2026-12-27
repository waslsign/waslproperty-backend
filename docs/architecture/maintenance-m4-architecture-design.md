# WaslProp Maintenance Workflow M4 — Quotation and Communication Enhancements: Architecture Design

M3 is approved. Baseline: backend `b96b9bd` (+ reconciliation commit `83522ee`), frontend `98a2523`.
This document records the implementation approach for M4 (§2's "document the implementation
approach before making substantial changes" requirement) based on the existing-functionality audit
run at the start of this milestone. It is a working design record, not a client-facing deliverable —
the completion report (`docs/architecture/maintenance-m4-completion-report.md`) is that deliverable.

## 1. Audit summary — what already exists vs. what M4 actually needs to build

Against the gap analysis's own REQ IDs (§3.4–§3.8), M4 covers REQ-04-01/02 (already done, no
change), REQ-05-01/04 (already done), REQ-06-01 through 06-10 *except* the AI-specific sub-parts
(deferred to M5 per the client's own roadmap and this milestone's §15 exclusions), REQ-06-11 through
06-14 (clarification threads — genuinely new), REQ-07-06/07/08 and REQ-08-01 through 08-04 (job/all-
quotes rejection — genuinely new, closes items the M3 report left as "unchanged from pre-M3").

Two areas are **substantially already built** and must not be rebuilt:
- **Manual quotation capture**: `ContractorQuote.source` (`MANUAL | CONTRACTOR_PORTAL |
  DIRECT_WORK`) already exists and is already correctly set by every code path. `QuotesService.submit()`
  is already the shared manual/contractor-portal capture primitive. `QuoteComparisonPage.tsx`'s
  `ManualRecordForm` already lets a manager record a phone/email quote. `ContractorQuoteAttachment` +
  presign/register/list already exist for supporting documents.
- **Contractor selection and RFQ core**: `QuoteRoundsService` already does multi-contractor invite,
  live compliance re-check at award, token-based public submission, RFQ email.

Three areas need **moderate field/UI additions** on top of existing infrastructure: comparison
(GST/validity/reference/manager-commentary fields), contractor filtering (trade-type query param),
reminders (a resend action on an existing invitation).

Three areas need **genuinely new backend design**: contractor clarification threads (no prior
contractor-facing message model), quote revision/supersession (quotes are mutated in place today,
with no versioning concept at all), and job/all-quotes rejection (the `REJECT_JOB`/
`REJECT_ALL_QUOTES` committee decision types already exist and already resolve, but both currently
just reject the pack's single governing quote — neither actually rejects the whole round nor the job
itself, which is exactly what their names promise and what M4 must complete).

## 2. Schema changes

All additive, nullable where introducing a new field on an existing row; no destructive changes.

**`ContractorQuote`** — new fields:
- `quotationReference String?`
- `quotationDate DateTime?` (the date the contractor's own document is dated — distinct from
  `submittedAt`, which already serves as "date received")
- `validUntil DateTime?` (quotation validity/expiry)
- `amountExclGst Decimal(10,2)?`, `gstAmount Decimal(10,2)?` — additive breakout fields; `amount`
  keeps its existing meaning (total, used everywhere today for thresholds/comparisons) unchanged, so
  nothing downstream breaks. When both breakout fields are supplied, validate
  `amountExclGst + gstAmount == amount` (rounded to 2dp) at the API layer — a data-entry check, not a
  ledger reconciliation, so no tolerance band per ADR-018's own documented caution against them.
- `managerNotes String?` — distinct from the existing free-text `description` (which describes the
  work); this is "how/why we got this quote" provenance, per M4 §4's own field list.
- `previousQuoteId String? @unique` (self-relation) — set on a *revision* row, pointing back at the
  quote it superseded. `SUPERSEDED` added to `ContractorQuoteStatus`. `supersededAt DateTime?`.

**New `QuoteClarificationMessage`** model (flat per-invitation thread, mirrors
`CommitteeApprovalComment`'s established shape exactly): `id, organisationId,
quoteRoundInvitationId, senderType (MANAGER | CONTRACTOR), senderUserId (nullable, manager only),
body, createdAt`. Scoped to `QuoteRoundInvitation` (not `ContractorQuote`) because a clarification
question can legitimately precede a submitted quote.

**`QuoteRound`** — new fields:
- `cancelledReason String?` (structured, currently only captured in free-text activity log)
- `comparisonNotes String?`, `comparisonNotesUpdatedAt DateTime?`, `comparisonNotesUpdatedByUserId
  String?` — the manager's editable, pre-submission commentary draft (reused, not duplicated, as the
  pre-fill for the already-existing `CommitteeApprovalPanel` "manager notes" field at submission
  time — no new submission-pack field needed).
- `followUpOfRoundId String?` (self-relation) — set when a round was created via "request new
  quotes" after a prior round's rejection, for traceability only (never implies any approval
  carry-over).

**`QuoteRoundInvitation`** — new field: `lastReminderSentAt DateTime?` (cooldown enforcement for
resending the invitation email; mirrors the existing OTP-resend-cooldown pattern's intent, simpler
implementation since there's no OTP involved, just a plain timestamp check in the service).

**`Contractor`** — new field: `serviceArea String?` (free text; filtering is a best-effort substring
match, not a structured geo system — "where supported" per M4 §3's own hedge).

**`MaintenanceRequest`** — new fields: `rejectionReason String?`, `rejectedAt DateTime?`,
`rejectedByUserId String?`. `REJECTED` added to `MaintenanceRequestStatus`.

One migration, forward-only, `npx prisma migrate dev` + `npx prisma generate`.

## 3. Backend services

**`contractors.service.ts`/`contractors.schemas.ts`**: add `tradeType` (single value, matches if
present in the `tradeTypes` array) and `serviceArea` (substring) to `contractorQuerySchema` and the
`list()` query builder. Additive, no behaviour change when omitted.

**`quotes.service.ts`**:
- Extend `submitQuoteSchema` with the new breakout/reference/date/notes fields; `submit()` persists
  them unchanged otherwise.
- New `reviseQuote(organisationId, actorUserId, quoteId, input)`: allowed only when the existing
  quote's status is `SUBMITTED | UNDER_REVIEW | APPROVED | REJECTED` (i.e. it has real commercial
  content already) — `REQUESTED` still uses plain `submit()`; `DECLINED/WITHDRAWN/NOT_SELECTED/
  EXPIRED/SUPERSEDED` are terminal and refused. Inside one transaction: creates a new
  `ContractorQuote` row (same `contractorId`/`quoteRoundId`/`workOrderId`/`organisationId`/`source`,
  fresh commercial fields, `status: SUBMITTED`, `previousQuoteId` = old id, `workflowMode`/
  `approvalStatus`/`signatureStatus` all null — a revision always starts its own workflow decision
  from scratch, never inherits one); marks the old row `status: SUPERSEDED, supersededAt: now()`
  (never mutates its historical commercial fields). If `WorkOrder.selectedQuoteId` currently points
  at the old quote, repoints it to the new one in the same transaction — this is the single
  mechanism that prevents a stale `APPROVED` quote from ever being read by the release gate again,
  with no special-casing needed in `WorkOrdersService.updateStatus`'s own READY check (chokepoint #7
  from M3), since that check only ever reads whatever `selectedQuoteId` currently points at. If a
  `CommitteeApprovalRequest` for this `maintenanceRequestId` is currently `PENDING`, automatically
  calls `CommitteeApprovalRequestService.createRequest` again with the prior pack's own
  `scopeDescription`/`managerNotes` carried forward (no forced re-entry) — reusing the *exact*
  already-built, already-tested resubmission-supersedes-prior-request mechanism from M3 rather than
  inventing a second one. This single code path satisfies M4 §7 in full: "ensure a revised quotation
  cannot inherit approval granted to materially different commercial terms," "prevent stale approvals
  from authorising work order release," and "integrate... with the M3 submission-pack invalidation
  mechanism" are all the same repoint-and-resubmit operation.
- `approveViaCommitteeDecision`/`rejectViaCommitteeDecision` (both pre-existing) are **not modified**
  — they still just flip the named quote's own status; the dispatch logic in
  `committee-decision.service.ts` is what changes (next point).

**`committee-decision.service.ts`**: today, both `REJECT_ALL_QUOTES` and `REJECT_JOB` resolve by
calling `quotes.rejectViaCommitteeDecision` on the pack's single governing quote — identical
behaviour despite the names promising different scopes. Change the dispatch after `resolved` is
computed: `ALL_QUOTES_REJECTED` now calls a new `QuoteRoundsService.cancelViaCommitteeDecision`
(cancels the *entire* round, not just the governing quote, reusing `cancel()`'s existing guard/
history-preservation logic with a structured reason); `JOB_REJECTED` now calls a new
`MaintenanceService.rejectViaCommitteeDecision` (sets the actual terminal `REJECTED` status with
reason, reusing the same guard as a manager-initiated reject). Both pass `'Committee decision:
${resolved.outcome}'` as the reason, matching the existing pattern. The quote itself is still also
marked rejected as a side effect of the round cancelling / job rejecting (via the existing cascade
each of those methods already does to its own quotes), so no quote is ever left in a dangling
`SUBMITTED`/`UNDER_REVIEW` state after either outcome.

**New `src/modules/quotes/quote-clarification.service.ts`**: `ask(organisationId, actorUserId,
quoteRoundInvitationId, body)` (manager, `quotes.manage`-gated) and `reply(rawToken, body)` (public,
token-resolved exactly like `rfq-public.controller.ts`'s existing handlers — same
`getInvitationByRawToken`, no new token type). Both append to the flat `QuoteClarificationMessage`
list and notify the other side: manager→contractor via a new, minimal email template (reusing the
RFQ email's fire-after-commit pattern); contractor→manager via `notifyOrgStaff` (same as
`QuotesService.submit()`'s own notification). `list(...)` for both sides, scoped so a contractor can
only ever see their own invitation's thread (enforced by the token resolving to exactly one
invitation row — there is no id-based lookup path for this endpoint at all) and a manager can only
see threads for invitations under their own organisation (standard ownership check).

**`QuoteRoundsService`**: `cancel()` gains an optional structured `reason` param, stored on the new
`cancelledReason` column (kept alongside the existing activity-log description, not replacing it).
New `createFollowUpRound(organisationId, actorUserId, previousRoundId, contractorIds)`: loads the
cancelled round, re-validates it actually is `CANCELLED`, creates a brand-new round via the existing
`create()` with `title`/`scopeDescription`/`category`/`priority`/`accessInstructions` copied from the
prior round (maintenance-request scope/documents are already naturally "carried forward," since
nothing about the originating `MaintenanceRequest`'s own attachments ever belonged to the round in
the first place — see `QuoteRound`'s own doc comment, "a deliberate snapshot... at the moment quoting
began"), `followUpOfRoundId` set, then calls `inviteContractors` fresh (full live eligibility
re-check, exactly as any new invite does — no stale compliance state is ever carried over). New
`sendReminder(organisationId, actorUserId, invitationId)`: refuses if the invitation's quote is no
longer `REQUESTED` (nothing to remind about) or if `lastReminderSentAt` is inside a cooldown window
(e.g. 24h, mirrors the existing standing-rule-driven caution around repeated notifications); resends
the identical RFQ email (same token, never reissued) and stamps `lastReminderSentAt`.

**`MaintenanceService`**: new `reject(organisationId, actorUserId, id, reason)` and
`rejectViaCommitteeDecision(organisationId, id, reason)` (actor `null`, mirrors every other
committee-triggered method's own null-actor convention). `REJECTED` added to `VALID_TRANSITIONS` as
reachable from `NEW`/`UNDER_REVIEW`/`IN_PROGRESS` (same breadth as `CANCELLED`), but `reject()` adds
an explicit guard on top of the generic transition table: refuses with a clear `ConflictError`
("This request has an issued work order already in progress — use the existing work order
cancellation/variation path instead") if any linked `WorkOrder.status` is at or beyond `READY` —
satisfying M4 §9's explicit "do not allow rejection to silently cancel contractual obligations or
financial records" without inventing a second, parallel cancellation mechanism for the already-
committed case. Sends a rejection-specific notification to the original reporter (`notifyUser`,
reusing the existing per-status-change notification wiring but with a dedicated template that
interpolates the reason) instead of the generic status-change message.

## 4. API routes

- `GET /contractors?tradeType=&serviceArea=` — extends the existing route, additive query params.
- `POST /quotes/:id/revise` — gated `quotes.manage`.
- `PATCH /quote-rounds/:id/cancel` — extends existing route to accept `{ reason }`.
- `POST /quote-rounds/:id/follow-up` — gated `quotes.manage`, body `{ contractorIds }`.
- `POST /quote-rounds/invitations/:id/remind` — gated `quotes.manage`.
- `PUT /quote-rounds/:id/comparison-notes` — gated `quotes.manage`.
- `GET/POST /quote-rounds/invitations/:id/clarifications` — staff side, gated `quotes.manage`.
- `GET/POST /rfq/:token/clarifications` — public, token-resolved, new
  `createContractorClarificationRateLimiter()` (token-keyed, mirrors
  `createCommitteeOtpRequestRateLimiter`'s exact shape, 20/hour/token — a message thread is lower-
  stakes than an OTP but still deserves a bound).
- `PATCH /maintenance-requests/:id/reject` — gated `maintenance.manage`, body `{ reason }`.

All new routes get OpenAPI path entries (`src/openapi/paths/*`), matching the project's standing
per-milestone documentation rule.

## 5. Frontend

No new screens — every addition extends an existing page, consistent with M4 §12's reuse mandate and
the same Stitch-unavailable exception already exercised in M3 (checked again at the start of this
milestone; still unavailable).

- `ContractorsListPage.tsx` / the invite step in `RequestQuotesPage.tsx`: trade-type filter control,
  service-area text filter (both optional, additive to the existing search box).
- `QuoteComparisonPage.tsx`: GST/validity/reference columns added to the comparison table;
  `ManualRecordForm` extended with the new fields plus an attachment-upload step (wiring the already-
  existing `presignAttachment`/`registerAttachment` hooks, previously unused by this form); a new
  "Comparison notes" inline-editable panel (reads/writes `comparisonNotes`, pre-fills the existing
  `CommitteeApprovalPanel` manager-notes field at submission time); a "Request clarification" action
  per contractor row opening a thread panel; a "Remind" action on each still-`REQUESTED` invitation;
  a "Request new quotes" action visible once the round is `CANCELLED`, pre-filling
  `RequestQuotesPage` via `createFollowUpRound`.
- `RfqResponsePage.tsx` (public, contractor-facing): new "Clarifications" section (list + reply box),
  token-authenticated exactly like the existing submit/decline actions.
- `ManagerRequestDetailPage.tsx`: a "Reject job" action (mandatory reason field) alongside the
  existing status-update control, hidden once any linked work order is `READY` or beyond (mirrors
  the backend guard so the button is never shown only to 409 when clicked).
- A quote card gains a "Revise quote" action wherever one is already decided/pending
  (`QuoteWorkflowSection.tsx`), opening the same amount/description/etc. form pre-filled with the
  current quote's values, calling the new `revise` endpoint instead of `submit`.

## 6. Security and audit

- Every new write route re-derives organisation/property scope server-side exactly as the existing
  ones do — no new "visibility only enforced by hiding a button" pattern introduced anywhere.
- The public clarification-reply endpoint is reachable only via the same long-lived, non-consuming
  RFQ token already in use for submit/decline — no new credential type, no weakening of that token's
  existing semantics (still revocable via the invitation's own `revokedAt`, still scoped to exactly
  one invitation row).
- A contractor can never see another contractor's thread: the only lookup path is
  token→invitation→thread, never an id a contractor could guess or enumerate.
- New activity-log entries for: quote revision (old/new quote ids), round cancellation with reason,
  follow-up round creation, reminder sent, clarification posted (both directions), comparison-notes
  edit, job rejection with reason — all reusing `recordActivity`, no new audit mechanism.
- No raw token is ever logged; the clarification rate limiter's key is the token itself only inside
  the rate-limit store, never written to any log line (same as the committee OTP limiter's existing
  practice).

## 7. Financial integration boundary (unchanged, verified)

Confirmed by audit: `PurchaseCommitmentService.createCommitment` is never called from any quote/
quote-round/committee path today. Nothing in this milestone changes that — quotation request/
comparison/submission continues to show budget impact read-only (already wired, M2) without ever
creating a commitment. Formal work-order-issuance commitment-lifecycle integration remains M6/M7,
per M4 §11/§15's own explicit exclusion.

## 8. Outstanding decisions needing a working default (flagged, not blocking)

- **REQ-08-03's rejection-reason taxonomy**: the client's own gap-analysis doc calls this a literal
  placeholder ("XYZ reasons") with no taxonomy supplied. Default: free-text `reason` only for this
  milestone (matches how quote/variation rejection reasons already work — free text, no enum) — a
  structured taxonomy can be layered on as a later, backward-compatible enhancement once the client
  supplies one.
- **REQ-05-07's "the agent" vs. "team member" naming** (gap analysis §14, still open): does not block
  M4 — manual quotation capture is staff-initiated regardless of which term is used for the role.
- **M3's two carried-forward items** (external-OTP email-delivery acceptance limitation,
  connection-pool test-infrastructure debt) remain open through M4 unchanged — not re-litigated here,
  tracked in the M3 completion report and the dedicated tech-debt doc respectively.

## 9. Testing strategy

New backend integration tests: quote revision (supersession, selectedQuoteId repoint, auto-
resubmission of a pending committee request, refusal on a terminal-status quote), clarification
threads (cross-contractor isolation, rate limiting, both notification directions), round cancellation
with structured reason + follow-up round creation (fresh eligibility re-check, no approval carry-
over), job rejection (guard against an already-`READY` work order, reporter notification, REJECTED
terminal state), `REJECT_ALL_QUOTES`/`REJECT_JOB` dispatch now actually cancelling the round / 
rejecting the job (not just the governing quote) with a quorum/split-vote test mirroring M3's own.
Frontend: component tests for the new comparison-page sections and the reject-job action.
Full backend + frontend regression, lint, typecheck, builds before the completion report, per the
same process M3 used (stray-process check before the full backend run, isolated re-run of anything
the pool-contention pattern affects).

## 10. End-to-end browser acceptance scenario

Follows M4 §14's 14-step scenario and its separate call-outs exactly, reusing the M3 acceptance
approach (synthetic org/personas seeded via API/DB, never a real invite/email). Planned in the
completion report once implementation is done.
