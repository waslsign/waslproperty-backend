# Maintenance Workflow — M3 Completion Report: Committee Management and Approval Policies

M2 is approved (backend `161ddeb`). This report covers M3 in full: committee membership and
approval-policy configuration, the collective decision engine and its three chokepoint
integrations (Direct Work bypass fix, RFQ award, work order variations), the authenticated
committee portal, external token+OTP committee approval, and notifications — per
`docs/architecture/maintenance-m3-architecture-design.md`, as actually implemented (that document
has been updated in place to reflect every deviation from its original text).

## 1. Executive summary

M3 closes the structural gap the gap analysis flagged as the highest-risk item in the maintenance
workflow: expenditure approval requiring a *collective* committee decision (not a single
authorised individual) is now enforced at every chokepoint that can create or finalise financial
commitment — RFQ award, the previously-unenforced Direct Work path, and work order variations
(cumulative exposure across multiple variations, not just each one in isolation) — and cannot be
bypassed through an alternative endpoint, because every one of those paths routes through the same
`ApprovalPolicyService.resolve()` and the same `CommitteeDecisionService.recordDecision` primitive.

A committee member can now act through three equally-authoritative channels that share identical
decision logic: the existing staff-adjacent flow is replaced by a purpose-built authenticated
portal, and a new external, unauthenticated, OTP-verified link for members without portal habits.
Viewing a submission's confidential detail (scope, quote/variation amounts, budget impact) through
the external link now requires OTP verification — tighter than the original design, which allowed
unconditional viewing on token possession alone — added specifically per this milestone's explicit
instruction. Membership revocation and submission supersession during an active review correctly
invalidate outstanding external links and in-flight decisions without leaving a stale approval path
reachable.

The frontend for the committee portal and external approval page is **not built** this milestone:
Stitch's MCP tools failed to load for the entire session (same failure as M1/M2), and per
`CLAUDE.md`'s binding fallback policy, UI work does not proceed without a Stitch-approved design.
All backend/API surface is complete, tested, and documented; the UI is an explicit, reported
blocker, not a silent gap.

## 2. Implemented requirements

Against the maintenance-workflow gap analysis's own REQ IDs:

| REQ | Description | M3 status |
|---|---|---|
| REQ-02-03/04 | "Notify Strata Committee" checkbox + automated FYI | **Implemented** — a committee notification channel now exists (invitation emails + in-app notifications); the manager-facing checkbox UI is part of the still-pending frontend |
| REQ-07-01 | System sends submission pack to committee | **Implemented** — invitation email per eligible member with an email on file, on request creation/variation creation |
| REQ-07-02 | Committee acts via Portal | **Backend implemented** — purpose-built `/committee/approval-requests` routes, scoped to the caller's own currently-effective memberships only; frontend blocked on Stitch |
| REQ-07-03 | Committee acts via Mobile App | Out of scope (no native app); the portal and external page are designed mobile-responsive once built |
| REQ-07-04 | Committee acts via Email link | **Implemented** — external token+OTP flow, cloned from the RFQ public-token pattern per the gap analysis's own recommendation, with OTP added for binding-decision identity assurance |
| REQ-07-05 | Committee can comment/communicate with manager | **Implemented** — `CommitteeCommentService`, available on staff, portal, and external channels (external never requires OTP) |
| REQ-07-06 | Committee approves a specific quotation | **Implemented** — `recordDecision`, targeted at `approvedQuoteId`/variation, tallied independently per target |
| REQ-07-07 | Committee rejects all quotations → re-quote | **Unchanged from pre-M3** — `QuoteRoundsService.cancel()` + a new round remains the mechanism; no dedicated action added, consistent with the gap analysis's own "confirm whether cancel() already satisfies this" note |
| REQ-07-08 | Committee rejects entire job, with reason | **Partially implemented** — a committee decision can reject a quote/variation with a reason; no `MaintenanceRequest.REJECTED` status was added (unchanged from the gap analysis's own note; out of M3 scope) |
| REQ-08-01 | Triggered by committee (or manager) rejection | Unresolved actor-authority ambiguity carried forward unchanged — not an M3 blocker, since rejection itself is implemented |

Chokepoint closures (design doc §10), restated against what shipped:

| # | Chokepoint | M3 outcome |
|---|---|---|
| 1 | `QuotesService.create` (Direct Work quote) | Resolves `committeeApprovalRequired` via extended context; creates a `CommitteeApprovalRequest` when required |
| 2 | `QuoteRoundsService.award` (RFQ) | Same extension |
| 3 | `WorkOrderVariationsService.create`/`approve` | Resolves against REVISED TOTAL authorised exposure (cumulative), re-validated fresh at approval time, not only at creation — closes the multi-small-variation bypass |
| 4 | `WorkOrdersService.create` (Direct Work) | Synthetic `ContractorQuote` created and resolved against — closes the confirmed zero-approval bypass |
| 5 | Single-actor `approve()` | Shared "mark approved" primitive, invoked by both single-actor and committee-tally-resolution paths |
| 6 | `CommitteeDecisionService.recordDecision` | The one place a tally is evaluated and dispatches to chokepoint #5 |
| 7 | `WorkOrdersService.updateStatus` (`READY` gate) | Blocks on outstanding `PENDING`/`EXPIRED` committee requests, live budget/contractor re-checks |
| 8 | `PurchaseCommitmentService.createCommitment` | Restricted to `WorkOrder.status >= READY` |
| 9 | `WorkOrdersService.updateCost` | Post-approval cost change triggers supersession, not silent mutation |
| 10 | `ApprovalPolicyService.resolve()` | Single resolution function, now consulted at org, property, and committee-policy levels |

This completion report's own new work (beyond the chokepoint #3 window already accepted) is
chokepoint integration's remaining surface: external OTP access, the authenticated portal's
comment threads, and notifications.

## 3. Architecture and schema changes

Three additive migrations (`20261225102626_committee_management_and_approval_policies`,
`20261225142444_committee_variation_decisions`, `20261225142501_committee_variation_decisions_columns`),
all forward-only, no destructive changes to existing tables. New models: `PropertyApprovalPolicy`/
`PropertyApprovalPolicyRule`, `CommitteeApprovalPolicy`, `CommitteeSubmissionPack`,
`CommitteeApprovalRequest`, `CommitteeApprovalEligibleApprover`, `CommitteeDecision`,
`CommitteeApprovalComment`, `CommitteeApprovalToken` (the external OTP subsystem's own table —
`id, organisationId, requestId, propertyMembershipId, tokenHash (unique), tokenExpiresAt,
revokedAt, otpCodeHash, otpExpiresAt, otpAttempts, otpRequestedAt, otpVerifiedAt,
createdByUserId, createdAt`, `@@unique([requestId, propertyMembershipId])`). `PropertyMembership`
extended additively with `committeePosition`. `npx prisma migrate status` confirms the database
schema is up to date with no pending migrations.

New modules: `src/modules/committee/*` (decision service, approval-request service, submission-pack
service, comment service, external-access service, email templates, controllers, routes — staff,
portal, and external), `src/modules/approval-policy/{committee-approval-policy,property-approval-policy}*`.
`src/lib/tokens.ts` extended with `generateCommitteeApprovalToken`/`hashCommitteeApprovalToken`/
`generateCommitteeOtp`/`hashCommitteeOtp` (uniform via `crypto.randomInt`, not a biased byte-slice).
`src/middlewares/authRateLimit.ts` extended with `createCommitteeOtpRequestRateLimiter` (token-keyed)
and `createCommitteeExternalIpRateLimiter` (IP-keyed defense in depth).

## 4. External OTP access — design, as implemented

Full detail in the architecture design doc §9 (updated in place). Summary of what differs from the
original spec, both deliberate tightenings made per this milestone's explicit instructions:

- **Viewing confidential detail now requires OTP.** `GET /committee-approval/:token` returns only a
  minimal, non-confidential preview (status/outcome/expiry/verified flag — no amount, scope, or
  quote/variation detail). A new `GET /committee-approval/:token/details` returns the full pack, but
  only once `otpVerifiedAt` is set on the token (401 otherwise). This is a correction from the
  original design doc text ("viewing never requires an OTP"), made because the client's instruction
  for this milestone explicitly required OTP before exposing confidential submission details.
- **A new non-consuming `POST /committee-approval/:token/verify-otp`** unlocks `/details` without
  forcing a decision in the same step, while leaving the same code valid to also complete `/decide`
  afterward.
- **`/decide` runs as two sequential transactions, not one.** The original design called for a
  single transaction covering OTP verify-and-consume plus decision tallying. Testing surfaced that
  Prisma's `$transaction` rolls back every write a callback made the instant it throws — so
  "increment the attempt counter, then throw" inside one transaction silently discarded every failed
  attempt, making the 5-attempt lockout non-functional. This was a real, caught-before-ship bug (see
  §7). The fix: the OTP check is its own transaction that always commits and reports
  success/failure via a return value; `CommitteeDecisionService.recordDecision` then runs as a
  separate, subsequent transaction only if the OTP check succeeded. Documented in code and in the
  design doc as a deliberate trade-off, not a silent deviation.
- Token-keyed OTP-request rate limiting (5/hour/token) plus a separate IP-keyed limiter (10/15 min)
  on `request-otp`, `verify-otp`, and `decide`.
- A member with no email on file receives no external token at all — the authenticated portal is
  their only channel. Verified by a dedicated test (§8).
- Revocation is triggered from three independent sites: `people.service.ts`'s `endMembership`
  (immediate) and `updateMembership` (immediate role-change away from `COMMITTEE_MEMBER`);
  `committee-approval-request.service.ts`'s resubmission path (superseded-pack tokens); and
  `committee-decision.service.ts`'s own resolution/expiry branches (all remaining tokens for a
  resolved or lazily-expired request).

## 5. Shared decision logic between authenticated and external members

Both the authenticated portal's `POST /committee/approval-requests/:id/decide` and the external
`POST /committee-approval/:token/decide` call the exact same, unmodified
`CommitteeDecisionService.recordDecision(organisationId, propertyContactId, requestId, input,
channel)` — the `channel` argument (`PORTAL` vs `EXTERNAL_LINK`) is recorded on the `CommitteeDecision`
row for audit purposes only and never changes the tallying, eligibility, or resolution logic. A
dedicated integration test (`committee-external-access.test.ts`, test 7) demonstrates one member
deciding externally and a second deciding via the authenticated portal, both counting toward the
same quorum and resolving the same request.

## 6. Notifications

In-app notifications (pre-existing `notifyUsers`/`notifyUser` wiring, extended this milestone to
cover the new comment-reply case on all three channels) plus two new email templates
(`committee.email.ts`): the invitation email (sent after the creating transaction commits, never
inside it, so a mail-provider failure never rolls back already-persisted state — mirrors the RFQ
pattern) and the OTP email (deliberately carries no subject/amount detail — its only purpose is
identity verification, not a second notification).

## 7. Errors found and fixed before this report

- **Prisma transaction-rollback-discards-attempt-increments bug** (§4 above) — the single most
  significant correctness issue of this milestone. Caught by `committee-external-access.test.ts`'s
  own lockout test (a 6th attempt with the *correct* OTP unexpectedly succeeded with `201` instead
  of being blocked at `409`, because every prior wrong-attempt increment had been silently rolled
  back). Fixed by redesigning the OTP check as an always-committing transaction returning a result
  object, with `recordDecision` invoked as a separate subsequent transaction. No test assertion was
  weakened to reach a pass — the underlying production code was corrected.
- A `User` model has no `name` field (only `firstName`/`lastName`) — a `tsc` error in
  `committee-comment.service.ts`'s comment-author select, caught and fixed before any test ran.
- An initial OTP-generation draft (`randomBytes(4).readUInt32BE(0).toString().slice(-6)`) had a
  slight distribution bias; corrected to `crypto.randomInt(0, 1_000_000)` before any test exercised
  it.

## 8. Automated test results

**Targeted suite (new and touched committee/external-access files):** all passing — 9 new
integration tests in `committee-external-access.test.ts` (token issuance/preview/OTP request/verify/
lockout-after-5-attempts/replay-prevention/membership-revocation/supersession/shared-decision-logic/
no-email-no-token/comment-without-OTP), plus a new rate-limiter unit test confirming the OTP-request
limiter buckets per-token, not per-IP.

**Full backend regression** (`NODE_ENV=test npx vitest run`, no path filter, run 2026-12-26):

```
Test Files  4 failed | 82 passed | 1 skipped (87)
     Tests  6 failed | 1255 passed | 1 skipped (1262)
```

All 6 failures are in `financial-arrears.test.ts`, `financial-banking.test.ts`,
`financial-budgets.test.ts` (×2), and `onboarding-financial-approval.test.ts` (×2) — none touch
committee code, and every failure mode (`404` on a setup call that should have been `201`/`200`, an
`ECONNRESET`, an unexpected `409`) is the signature of the already-documented connection-pool
instability (see `docs/architecture/test-infrastructure-connection-pool-debt.md`, a new, dedicated
tech-debt entry written this milestone per explicit instruction — kept separate from this report's
functional results). **Confirmed, not assumed:** re-running those exact 4 files in isolation
immediately afterward passed cleanly — **105/105 tests, 0 failures.** No assertion was weakened and
no failing test was suppressed anywhere in this process.

`npx tsc --noEmit` and `npx eslint src test` both pass with zero errors/warnings.

## 9. Security validation

- `financials.view`/`financials.manage`/`financials.approve` boundaries from M2 are unaffected.
- `committee.view`/`committee.decide` (new, narrow capabilities) gate the authenticated portal; the
  portal controller always re-derives scope from the caller's own currently-effective
  `PropertyMembership` rows (never trusts a client-supplied id), mirroring the existing
  `listMyMemberships` pattern.
- The external channel has no authentication middleware at all (by design, mirroring
  `rfq-public.routes.ts`) — every check is token-hash-lookup plus live revocation/expiry/membership-
  effectiveness re-verification on every single request, never cached.
- Replay prevention is layered three ways (OTP single-use on consumption, `CommitteeDecision`'s
  `@@unique([requestId, propertyMembershipId])`, and the request leaving `PENDING` blocking all
  further decisions regardless of channel) — verified directly by test 4 (replay of a
  verified-but-unconsumed code) and test 3 (lockout).
- No endpoint outside `CommitteeDecisionService` and the pre-existing single-actor `approve()`/
  `reject()` methods can move a quote/variation's `approvalStatus` to `APPROVED` — unchanged
  invariant from chokepoints #1–#3, not reopened by this milestone's additions.

## 10. Browser/API-level validation

No frontend UI exists to exercise in a browser (§12 below). As partial visual evidence, the live
dev backend (port 4201) was used to confirm, via its OpenAPI spec and Swagger UI, that all 14
new/changed committee-related paths are correctly registered and documented end-to-end at the HTTP
layer: `/properties/{propertyId}/committee-approval-policy`, both
`/maintenance-requests/{id}/committee-approval-requests` and
`/work-order-variations/{id}/committee-approval-requests`, `/committee-approval-requests/{id}`
(+`/comments`), `/committee/approval-requests` (+`/{id}`, `/decide`, `/comments`), and all five
`/committee-approval/{token}...` external routes (base, `/details`, `/request-otp`, `/verify-otp`,
`/decide`, `/comments`). A screenshot of the full "Committee Approvals" Swagger UI section was
captured as supporting evidence.

## 11. Frontend status — explicit blocker

Stitch's MCP tools failed to load for this entire session (confirmed via `ToolSearch`, same failure
mode as M1/M2 — a tool-load failure, not "no screens exist"). Per `CLAUDE.md`'s binding fallback
("If Stitch is unavailable, complete backend/non-visual work, document the UI requirement, and
report the blocker — do not independently design the UI as a substitute"), **no frontend code was
written this milestone.** `waslproperty-frontend` contains no committee-related file of any kind.
The design doc's §12 (updated in place) specifies exactly what three screen groups are needed —
staff/manager additions, the new committee portal, and the new external approval page — ready to
build the moment Stitch is available. This is the single largest open item blocking full M3
closure from the client's own perspective and should be the first thing addressed once Stitch access
is restored.

## 12. Outstanding limitations

- Frontend not built (§11).
- REQ-07-07/REQ-07-08/REQ-08-01 carried forward unchanged from the gap analysis (§2) — not M3
  scope, not newly introduced by M3.
- The test-infrastructure connection-pool instability (§8) remains open, tracked separately; stray,
  multi-day-old dev-server processes were identified this session as a likely compounding factor but
  were not stopped (not started by this session, per the standing safety rule).
- Design doc §18's 9 outstanding client/accountant/legal decisions (emergency-work legal model,
  material-change tolerance, quorum-as-percentage, abstention-denominator treatment, expiry-window
  defaults, variation-vs-original banding, failed-ratification automation, per-category delegated
  authority, emergency-ratification copy wording) remain unresolved — none block the backend
  implementation delivered this milestone, all are explicitly flagged with a working default.

## 13. Updated traceability

This report's §2 table is the M3-specific traceability update against the gap analysis's own
§3.7/§3.8 REQ IDs (REQ-07-01 through REQ-08-01), superseding those rows for M3 purposes — consistent
with the M1 completion report's own convention. The gap-analysis document itself is intentionally
left unmodified. `financial-requirements-traceability.md` is unaffected by M3 (no financial-
requirement rows changed this milestone — M3 only *consumes* M2's `PurchaseCommitment`/budget-
availability surface unchanged, per the design doc §13 financial-integration-boundary statement).

## 14. Local commits and readiness for M4

All work described in this report exists only in the local working tree of
`feature/scheme-onboarding-phase1-foundation` as of this report — not yet committed. Per explicit
instruction: **do not push, merge, deploy, or begin M4.** This report, the updated architecture
design doc, and the new test-infrastructure tech-debt entry are the stopping point for the final M3
approval gate; local commits follow this report, M4 does not begin without further instruction.
