# Maintenance / Workflow Request Module — M1 Completion Report

Companion to [`maintenance-workflow-client-gap-analysis.md`](./maintenance-workflow-client-gap-analysis.md)
(§12/§13, Tickets 1/1a–1g). Covers the M1 milestone only — financial integration, committee
approval workflows, and AI quotation enhancements remain explicitly out of scope per the client's
M1 authorization and are not addressed here.

## 1. Implemented requirements

| Ticket | Requirement | Status |
| --- | --- | --- |
| 1 | Internal job creation by staff (backend) | **Done** — `MaintenanceService.create()` accepts a staff caller (org-role staff or a property-scoped `maintenance.manage` holder) and records `assignedToUserId`/`reportedOnBehalfOfName`/`reportedOnBehalfOfContact`. |
| 1 | Internal "Log a job" UI screen | **Done** (this session) — `ManagerLogJobPage.tsx` at `/operations/requests/new`, capability-gated on `maintenance.manage`. Stitch MCP tools were checked again and remained unavailable (connected, tool listing failed); built under the client's explicit written limited exception to reuse `ReportIssuePage`'s established form, components, and staff page layouts instead — see §5a. |
| 1 | Assignee picker on job detail | **Done** — `AssigneePanel.tsx`, reusing `ContractorAssignmentPanel.tsx`'s established pattern (no new Stitch screen required: an existing modal pattern applied to a new picker, not a new layout). |
| 1a | Assignment restricted to org + property-eligible users | **Done** — `assertAssigneeEligible()`; rejects with 422 if the target has no org/property relationship or lacks `maintenance.view` on the request's property. |
| 1b | Assignment notifications + history | **Done** — `notifyUser` on assign/reassign/unassign; `MAINTENANCE_REQUEST_ASSIGNED` activity event with before/after assignee. |
| 1c | Reporter-on-behalf-of | **Done** — additive nullable fields; default behaviour (derive from logged-in user) unchanged when absent; resident-submitted requests silently ignore these fields even if supplied. |
| 1d | Scheme/property/lot/common-area location display | **Done** — `maintenanceLocationLabel()`; verified live in browser for a strata lot (`Owners Corporation SP-xxxx · Wasl Towers xxxx · Lot 7`). |
| 1e | Emergency/Urgent/Routine terminology review | **Done** (prior to this session, confirmed still correct) — `MaintenancePriority` display labels map to the client's terminology; no data migration performed. |
| 1f | Three §11 permission/routing fixes + full authz audit | **Done** — re-verified against the actual current code, not assumed. `useIsOperational`'s `.manage`-capability check and every financial route's `RequireCapability` guard were confirmed genuinely correct. `StaffOnlyRoute` on `/operations/work-orders/:workOrderId` was **not actually present** despite an earlier report claiming it was — `git blame` shows a 2026-09-22 capability-navigation refactor had removed it along with every other `StaffOnlyRoute` usage; re-added this session, scoped to this one route only. See §5a. The prior session's own audit (§5b) found and fixed two additional, real gaps. |
| 1g | Resolve the 5 REQUIRES VERIFICATION matrix rows | **Done** — see §2. |

## 2. Updated traceability matrix (the 5 REQUIRES VERIFICATION rows)

| Req | Original status | Resolved status | Evidence |
| --- | --- | --- | --- |
| REQ-01-03 (Mobile App channel) | REQUIRES VERIFICATION | **SATISFIED** (web, by client decision) | No native/PWA wrapper exists anywhere in the frontend (confirmed: no capacitor/cordova/react-native/manifest.json/service-worker). Per §1a decision 11, the responsive web portal + secure token access satisfies this channel for now; native app is Ticket 13, explicitly deferred. |
| REQ-05-07 (manual attach/link of emailed quote) | REQUIRES VERIFICATION | **PARTIALLY SATISFIED — gap confirmed, fix out of M1 scope** | `POST /quotes` (`QuotesService.create`) is the Direct Work manual-quote-entry path, but it requires a `WorkOrder` to already exist and `createQuoteSchema` has no file-attachment field. A generic "link an externally-received quote to a job" action distinct from this does not exist. Fixing this is a quotation-workflow enhancement, excluded from M1 by the client's own scope definition — tracked as a real, open gap for the M5/quotation milestone. |
| REQ-07-07 (reject-all-quotes → re-quote loop) | REQUIRES VERIFICATION | **NOT CONFIRMED END-TO-END — no blocking gap for M1** | `QuoteRoundsService.cancel()` is a generic, non-specific cancel; no coupling bug exists, but no dedicated "reject all / re-quote" action exists either, and the two-step manual path (cancel the round, then create a new one) has no integration test exercising it. Out of M1 scope (quotation workflow); tracked for the quotation milestone. |
| REQ-09-02 (formal WO document delivery) | REQUIRES VERIFICATION | **NOT SATISFIED — genuine future-work item, out of M1 scope** | `renderRfqAwardedEmail` sends only a brief award notification with no commercial detail and no attached document. Existing PDF infrastructure (`quoteAcceptanceDocument.ts`, `financialReportDocument.ts`) could serve as a template for a future formal WO document; not built in M1 (work-order issuance is an M4/M7-scope concern). |
| REQ-11-04 (closed-job immutability) | REQUIRES VERIFICATION | **RESOLVED — real gap found and fixed** | Status transitions were already frozen via `VALID_TRANSITIONS` (empty transition list for `CLOSED`/`CANCELLED`), but field-level edits (`update()`) and reassignment (`assign()`) had no equivalent guard — a closed/cancelled request's title, description, category, priority, or assignee could still be silently changed. Fixed with a new `assertNotClosed()` guard called from both `update()` and `assign()`; both endpoints now return 409 with a clear message. Covered by a new integration test driving a request through `NEW → UNDER_REVIEW → IN_PROGRESS → RESOLVED → CLOSED` and asserting both endpoints reject further changes. OpenAPI updated (409 response + description) for both endpoints.

This matrix supersedes §3's 5 REQUIRES VERIFICATION rows in the gap-analysis document for M1
purposes, per that document's own forward-reference note (§3, "Forward reference (2026-12-22)").
The gap-analysis document itself is intentionally left unmodified.

## 3. Backend and frontend changes

### Backend (`waslproperty-backend`)

- `prisma/schema.prisma` — additive fields on `MaintenanceRequest` (`assignedToUserId`,
  `reportedOnBehalfOfName`, `reportedOnBehalfOfContact`), a new named relation for `assignedTo`,
  a new `ActivityEventType.MAINTENANCE_REQUEST_ASSIGNED` value.
- `src/modules/maintenance/maintenance.schemas.ts` — new optional staff-only fields on create;
  new `assignMaintenanceRequestSchema`.
- `src/modules/maintenance/maintenance.service.ts` — `assertAssigneeEligible()`,
  `assertNotClosed()`, `resolveAuthContextFor()`, a new `assign()` method, and `create()`/`update()`
  changes to support the above.
- `src/modules/maintenance/maintenance.controller.ts` / `maintenance.routes.ts` — new
  `PATCH /maintenance-requests/:id/assign` route, capability-gated on `maintenance.manage`.
- `src/openapi/paths/maintenance.paths.ts`, `src/openapi/components/entities.schemas.ts` — new
  endpoint registered; new fields documented; 409 responses added to both the assign and update
  endpoints.
- `test/integration/maintenance.test.ts` — new `assignment (M1)` describe block (8 tests);
  `test/integration/work-orders.test.ts` — one new CSV-priority-filter test (parity fix for a gap
  left by the earlier scope-violating fork, see §8).

### Frontend (`waslproperty-frontend`)

- `src/modules/maintenance/types.ts`, `labels.ts`, `api.ts`, `hooks.ts` — new types for strata-aware
  property/space refs, `maintenanceLocationLabel()`, `assignMaintenanceRequest()` API call and
  mutation hook.
- `src/modules/maintenance/AssigneePanel.tsx` (new) — assignment picker, modeled on
  `ContractorAssignmentPanel.tsx`.
- `src/routes/operations/ManagerRequestDetailPage.tsx` — location display, reporter-on-behalf-of
  display, assignment card, and (prior session) **capability-gating the "Arrange work" action
  buttons and the "Update status" card behind `maintenance.manage`** — see §5b, finding 1.
- `src/modules/auth/AuthProvider.tsx` (prior session) — **clear the TanStack Query cache on
  login/logout** — see §5b, finding 2.
- `test/manager-request-detail.test.tsx`, `test/login.test.tsx` — updated/extended accordingly.

### This session's additional changes (frontend only — no backend code changed)

- `src/routes/operations/ManagerLogJobPage.tsx` (new) — the internal staff "Log a job" screen at
  `/operations/requests/new`, built per the client's explicit limited exception to the Stitch-first
  policy: reuses `ReportIssuePage.tsx`'s form layout/components (`ChipSelect`, `PhotoPicker`,
  location preview, sticky summary sidebar), `AddPersonPage.tsx`'s staff-side property/space select
  pattern, and the existing list-page `actions` button convention. Supports property + lot/space
  selection, reporter-on-behalf-of (with validation), category/urgency, description + photo
  upload, and on-creation assignment — all via the existing M1 backend, no new endpoint.
- `src/modules/maintenance/schemas.ts` — `staffLogJobSchema` (extends `reportIssueSchema`, adds the
  three staff-only fields + a UI-only `reportedOnBehalfOf` toggle, validated via `superRefine`).
- `src/modules/maintenance/api.ts` — `createMaintenanceRequest`'s input type widened
  (`CreateMaintenanceRequestInput extends ReportIssueFormValues`) to carry the staff-only fields;
  backward compatible, `ReportIssuePage` is unaffected.
- `src/modules/people/hooks.ts` — `usePeopleDirectory` gained an optional `enabled` option.
- `src/modules/maintenance/hooks.ts` — new `useEligibleAssignees(propertyId)` hook, extracted from
  `AssigneePanel`'s own prior candidate-fetching logic so both it and the new page share one
  implementation (no duplication).
- `src/modules/maintenance/AssigneePanel.tsx` — refactored to use the new shared hook; no behaviour
  change.
- `src/routes/operations/ManagerRequestsListPage.tsx` — new capability-gated "Log a job" button.
- `src/App.tsx` — new route `/operations/requests/new` (`maintenance.manage`); **StaffOnlyRoute
  re-added to `/operations/work-orders/:workOrderId`** (§11 item 1 fix — see §5a).
- New tests: `test/manager-log-job.test.tsx` (5), two new tests in
  `test/manager-requests-list.test.tsx` (button visibility), `test/auth-provider.test.tsx` (2, cache
  isolation — see §5a), `test/use-persona.test.tsx` (4, `useIsOperational`), and
  `test/work-order-detail-route-guard.test.tsx` (4, the StaffOnlyRoute fix) — 17 new tests total.

## 4. Database changes

Two migrations, both additive only (verified by reading `migration.sql`, not assumed):

- `20261223045954_maintenance_request_assignment_and_reporter_fields` — `ALTER TABLE ... ADD
  COLUMN` x3 (all nullable), one new index, one new FK (`ON DELETE SET NULL ON UPDATE CASCADE`).
- `20261223081834_maintenance_request_assigned_activity_event` — `ALTER TYPE "ActivityEventType"
  ADD VALUE`.

No column was renamed, dropped, or had its type changed; no existing data was rewritten or
backfilled. Both migrations were applied to the dev database automatically by `prisma migrate dev`
and separately, explicitly applied to the test database via `prisma migrate deploy`.

## 5. Security findings and fixes

### 5a. This session's security closure (re-confirmation of the three §11 items)

Each of the three permission/routing issues in the original gap analysis (§11) was re-verified
against the actual current code this session, not assumed from the prior report:

1. **`StaffOnlyRoute` on `/operations/work-orders/:workOrderId` — was missing, now fixed.** The
   prior completion report (§1, row 1f, now corrected above) stated this was already done, but it
   was not: `git blame` traces the removal to a 2026-09-22 refactor
   (`b46404a`, "Add capability-driven navigation and a Roles & Permissions editor") that replaced
   every `StaffOnlyRoute` usage in `App.tsx` with `RequireCapability`/`OrgAdminRoute`, including
   this route. `RequireCapability capability="work_orders.view"` alone is insufficient here because
   `COMMITTEE_MEMBER` genuinely holds `work_orders.view` + `quotes.approve` by design (for
   transparency) while being a resident-type account, not staff — exactly the gap analysis scenario.
   Fixed by wrapping the route in both `StaffOnlyRoute` and the existing `RequireCapability`
   (`App.tsx`). Verified live: a `COMMITTEE_MEMBER` session navigating directly to
   `/operations/work-orders/<any-id>` is now redirected to the resident home page. New regression
   tests: `test/work-order-detail-route-guard.test.tsx` (4 tests, mirrors the exact guard
   composition without duplicating `WorkOrderDetailPage`'s own 23-test file).
2. **`useIsOperational`'s `.manage`-capability check — confirmed already correct.** `usePersona.ts`
   checks `accountType === 'staff' || capabilities.some(c => c.endsWith('.manage'))`, matching
   `RootRoute.tsx`'s own identical check exactly — not the `capabilities.length > 0` the gap
   analysis warned against. No code change needed; had no test coverage before this session, so
   4 tests were added (`test/use-persona.test.tsx`) to lock the behaviour in, including the exact
   `COMMITTEE_MEMBER` (view/approve-only capabilities) case the gap analysis called out. Verified
   live: Cara's (committee member) session shows the resident shell ("Resident Portal" label), not
   the operational staff shell, despite holding several capabilities.
3. **Financial route guards — confirmed already complete, both sides.** Every one of the 136
   `propertiesRouter.*` registrations under `/:propertyId/financials*` in
   `properties.routes.ts` carries a `requireCapability('financials.view'|'financials.manage'
   |'financials.approve', fromParam('propertyId'))` call (verified programmatically, not by
   sampling) — so this is enforced at the API layer independently of the frontend. Every
   corresponding frontend route in `App.tsx` is wrapped in `RequireCapability`. No gap found, no
   change needed.

Also verified per the client's explicit instruction not to rely solely on hiding frontend
controls: the new "Log a job" screen's staff-only fields (`assignedToUserId`,
`reportedOnBehalfOfName`/`Contact`) are independently re-validated server-side in
`MaintenanceService.create()` — a caller is only treated as a staff creator if they hold an org
role or `maintenance.manage` on the specific property, and the fields are silently dropped
(forced to `null`) otherwise, regardless of what the request body contains. This was already built
and already covered by an existing integration test (`ignores staff-only fields when a resident
creates their own request`) — confirmed by reading the service code and re-running the test, no
change needed.

### 5b. Prior session's findings

Two real issues were found during the prior session's authorization audit and persona-based
browser validation (§6) — both are now fixed, tested, and verified live in the browser. Neither was
introduced by this milestone's new code; both are pre-existing gaps that audit was specifically
scoped to surface (Ticket 1f).

**Finding 1 — Non-functional staff controls visible to view-only roles (frontend authorization
display gap, low severity).** `ManagerRequestDetailPage.tsx`'s "Arrange work" action buttons
(Request quotes / Direct work) and "Update status" control were not gated on `maintenance.manage`
— any user with only `maintenance.view` (e.g. a `COMMITTEE_MEMBER` or `OWNER`, both of which hold
`maintenance.view` by default so they can see the Operations navigation and request list) could
reach the full manager detail page via its own route and see these controls rendered, even though
every backend endpoint they call already independently enforces `maintenance.manage` (confirmed
live: attempting a status update as a committee-member session returned "Could not update
status" — the backend was never actually at risk). **Fixed** by wrapping both sections in the
same `canManage` check already used for the Assignment card. View-only information (location,
reporter, work-order/quote status, activity log) remains visible to `maintenance.view` holders,
preserving legitimate owner/committee oversight access per M1 scope item 9.

**Finding 2 — Stale cross-account query cache on account switch (frontend data-leakage gap,
low-to-moderate severity).** `AuthProvider`'s `logout()` and `applySession()` never cleared the
TanStack Query cache. Signing out of one account and into another in the same browser tab (without
a full page reload) could briefly render the previous user's cached data under the new user's
identity — reproduced live: after signing out of a `PROPERTY_MANAGER` session and into a
`COMMITTEE_MEMBER` session, the dashboard briefly showed "(Property Manager)" instead of
"(Committee Member)" until a manual reload. Root cause: `['people', 'me']` (and any other
user-agnostic query key) is not scoped per-user, and no cache invalidation occurred on identity
change. **Fixed** by calling `queryClient.clear()` in both `logout()` and `applySession()`. Verified
live: repeated account switches in the same tab now show the correct identity immediately, with no
reload required.

No other authorization gaps were found in that session's audit of the maintenance/work-order
route guards (frontend) or their corresponding capability checks (backend), beyond the three §11
issues (re-confirmed and, in one case, re-fixed this session — §5a) and what's listed above.

### 5c. Cache isolation regression review (this session)

The §5b Finding 2 fix (`queryClient.clear()` in `logout()`/`applySession()`) was reviewed against
each of the five scenarios the client specifically asked to be checked, plus whether any other
client-side state store needs equivalent isolation:

1. **Logout then login as another user** — both calls `clear()` independently (belt-and-braces);
   covered by a new `AuthProvider` regression test (below).
2. **Account switching** — no standalone "switch account while signed in" feature exists in the
   product today; the only existing multi-identity flow is the login-time organisation picker
   (`chooseOrganisation` in `login.tsx`), which calls `login()` again and goes through the exact
   same `applySession()` → `clear()` path. No separate code path, so no separate gap.
3. **Organisation switching** — same as above; this product has no post-login org switcher yet.
4. **In-flight API requests completing after logout** — verified directly, not just reasoned
   about: a new test seeds a slow-resolving `['people', 'me']` query (an intentionally
   user-agnostic key, the exact risk case `AuthProvider`'s own code comments call out), fires
   `logout()` while it's still pending, and confirms the stale response — once it finally
   resolves — never overwrites the cache with the previous identity's data. This relies on
   TanStack Query's own retryer-cancellation on `queryCache.clear()`, now confirmed to actually
   hold under this codebase's real query keys, not merely assumed from the library's docs.
5. **Browser refresh and back navigation** — a hard refresh re-initializes the JS heap and the
   `QueryClient` from scratch, so there is nothing to leak; in-app (SPA) back/forward is a
   `popstate` re-render in the same already-cleared state, already covered by the route guards.
   The one residual, out-of-scope risk is the browser's **back/forward cache (bfcache)**
   restoring a full pre-logout page snapshot verbatim without re-running any JS (relevant mainly
   on a shared/public computer where a user left a page without signing out) — mitigating this
   would require a `pageshow`/`persisted` listener or a `Cache-Control: no-store` response header,
   neither of which exists today. Flagged as a known limitation (§8), not a regression, and out of
   this milestone's scope.
6. **Other persisted client state** — searched the whole frontend for `localStorage`/
   `sessionStorage`/query-persister usage. The only hit is `pendingInvite.ts`'s one-time, self-
   clearing `sessionStorage` token (consumed exactly once, and independently re-validated
   server-side against the just-authenticated user's email) — not a cache-isolation concern.

New regression coverage: `test/auth-provider.test.tsx` (2 tests, using the real `AuthProvider` +
a real `QueryClient`, not mocked) — the in-flight-request scenario (4) above did not have any
coverage before this session, despite being explicitly named in the gap analysis.

## 6. Browser persona validation

Performed with throwaway, isolated test data (a dedicated organisation, property, and strata lot
created directly via Prisma — never through the invite/email flow, to avoid triggering WaslProp's
live Gmail SMTP; all test data fully deleted afterward). Four personas were driven through the real
browser UI at `http://localhost:5174` against the real backend:

- **Staff (`PROPERTY_MANAGER`)** — logged in, saw the manager dashboard and requests list,
  opened a request, confirmed the scheme/lot location display, assigned the request to herself via
  `AssigneePanel`, and confirmed the resulting "Reassign" state and activity-log entry.
  ![Staff view — unassigned request detail](./m1-screenshots/01-staff-request-detail-unassigned.jpg)
  ![Staff view — assign panel](./m1-screenshots/02-staff-assign-panel.jpg)
- **Owner** — logged in, confirmed resident-scoped dashboard and narrower navigation; confirmed
  direct navigation to the staff requests list/detail route is reachable (by design — `OWNER` holds
  `maintenance.view`) but, after the Finding 1 fix, shows only read-only information.
- **Tenant** — logged in, confirmed resident-scoped dashboard (narrowest navigation of the four
  personas); confirmed direct navigation to `/operations/requests` redirects back to the resident
  home page (route guard correctly blocks a role with no operational capability at all).
- **Committee Member** — logged in, confirmed the dashboard correctly reflects the identity after
  an account switch (Finding 2 fix verified), and confirmed the request detail page is now
  read-only (Finding 1 fix verified): no Assignment card, no Arrange-work buttons, no Update-status
  control — only the request's details, location, reporter, and activity history.
  ![Committee member — correct identity after account switch](./m1-screenshots/03-committee-member-dashboard.jpg)
  ![Committee member — read-only request detail after the fix](./m1-screenshots/04-committee-member-readonly-detail.jpg)

Org isolation and unauthorized-assignment rejection (assigning to a user outside the org, or
without property access) were verified via the integration test suite (§7) rather than re-driven
through the browser, since the AssigneePanel's own candidate list is already backend-filtered to
eligible users (confirmed live: the panel showed exactly one eligible candidate, the property's own
manager) and the negative paths are deterministic, already-covered API behaviours.

### This session's additional validation — internal "Log a job" journey + security fixes

New throwaway persona set, same technique as above (fresh org/property/lot via Prisma, never
through the invite/email flow; fully deleted afterward):

- **Staff (`PROPERTY_MANAGER`, Priya)** — from the Requests list, clicked the new "Log a job"
  button; selected the property and its strata lot (location preview correctly showed
  `Owners Corporation SP-xxxx · Wasl Towers xxxx · Lot 7`); checked "Logging this on behalf of
  someone else" and entered a reporter name/contact; selected category (Electrical) and urgency
  (Urgent); entered a description; assigned the job to herself (the only eligible candidate shown);
  submitted. Landed on the new request's detail page, which correctly reads
  "Reported by Omar Owner (logged by Priya Manager)" and shows the assignment and a fresh activity
  entry.
  ![Log a job — filled form](./m1-screenshots/05-manager-log-a-job-form.jpg)
  ![Log a job — detail page after submit](./m1-screenshots/06-manager-log-a-job-detail-after-submit.jpg)
- **Tenant (Tara)** — navigated directly to `/operations/requests/new` (no capability); confirmed
  redirect to the resident home page (`RequireCapability` guard, live-verified).
- **Committee Member (Cara)** — confirmed the dashboard shell reads "Resident Portal" (not the
  operational staff shell), live-verifying the `useIsOperational` behaviour (§5a item 2); then
  navigated directly to `/operations/work-orders/<any-id>` and confirmed redirect to the resident
  home page, live-verifying the `StaffOnlyRoute` fix (§5a item 1).

One cosmetic, pre-existing observation (not a defect introduced this session): the Urgency chips
show two chips both labelled "Routine" (`LOW` and `MEDIUM` both map to that label in
`priorityLabel`). `ManagerLogJobPage` renders all four `maintenancePriorityOptions` exactly like
`ReportIssuePage` already does — same existing shared label vocabulary, not a new inconsistency.

## 7. Test results

- Backend: no backend code changed this session (reused the prior session's implementation
  as-is, per the client's instruction). Full suite run cold, twice: **1166/1170 passed (3
  failed)**, then **1167/1170 passed (2 failed)** on an immediate re-run — a *different* specific
  test failed each time (e.g. `maintenance.test.ts`'s "rejects a space that does not belong to the
  given property" once, `strata-uoe.test.ts`'s UOE floating-point test another time). Both failing
  files pass cleanly together in isolation
  (`npx vitest run test/integration/maintenance.test.ts test/integration/strata-uoe.test.ts` →
  85/85 passed). This is the full-suite connection-pool exhaustion flakiness `test/setup.ts`
  itself already documents in detail ("different, unrelated tests failing unpredictably near the
  end of a full-suite run, while every one of them passes cleanly in isolation") — a known,
  pre-existing test-infrastructure limitation, not a regression from this or the prior session.
  `test/integration/maintenance.test.ts` itself: **25/25 pass** in isolation, including the two
  staff-only-field tests (on-behalf-of reporting, and the resident-ignores-staff-fields security
  test — §5a).
- Frontend: **63 files / 332 tests pass** (`npx vitest run`), up from 59/320 — the 17 new tests
  from this session (`manager-log-job.test.tsx`, `auth-provider.test.tsx`, `use-persona.test.tsx`,
  `work-order-detail-route-guard.test.tsx`, plus 2 more in `manager-requests-list.test.tsx`) plus
  the 320 already passing.
- `npx tsc --noEmit` and `eslint` clean on every modified file, both repos (zero errors; the 6
  pre-existing `react-refresh/only-export-components` warnings elsewhere in the frontend are
  unrelated to this milestone's files).
- Production builds: `npm run build` succeeds in both `waslproperty-backend` (`tsc`) and
  `waslproperty-frontend` (`tsc -b && vite build`, 2643 modules, no new warnings beyond the
  pre-existing single-chunk-size advisory).

## 8. Outstanding limitations

- **The internal "Log a job" screen was built under the client's explicit limited exception to
  the Stitch-first UI policy**, not through Stitch — Stitch MCP tools were checked again this
  session and remained unavailable (connected, tool listing failed). The client's instruction
  explicitly authorized reusing `ReportIssuePage`'s established form, components, and existing
  staff page layouts for this one screen; it was not designed independently of any established
  pattern. If Stitch access is restored later, this screen could be revisited against a Stitch
  design, but there is no outstanding acceptance gap today.
- **Browser bfcache is not hardened against post-logout data exposure on a shared/public
  computer** (§5c, scenario 5) — a residual, out-of-scope limitation, not a regression. Closing it
  would need a `pageshow`/`persisted` listener or a `Cache-Control: no-store` response header;
  flagged here for awareness, not acted on this session.
- **`useMyMemberships` (and potentially other hooks) have no `enabled` guard on auth status** —
  discovered incidentally while writing the §5c cache-isolation regression test: the hook keeps
  querying even immediately after logout (harmlessly refetching an empty/401 result, never stale
  data). Not a security issue and out of this session's scope to audit every hook; noted for a
  future cleanup pass.
- REQ-05-07 and REQ-07-07 remain partially/not confirmed — correctly out of M1 scope (quotation
  workflow enhancements are explicitly excluded from M1), carried forward to the relevant future
  milestone per §2.
- REQ-09-02 (formal WO document) remains a genuine future-work item, likewise out of M1 scope.
- The full backend test suite has a known, pre-existing, already-self-documented flakiness under
  full-sequential-run connection load (§7) — not a regression from M1, not blocking.
- All of this milestone's work (both sessions' commits) has been committed locally only — not
  pushed, merged, or deployed, per the client's explicit instruction to commit locally only and
  stop at the M1 approval gate.

## 9. Readiness for M2

All ten M1 scope items are now complete, including the internal "Log a job" screen (built under
the client's explicit limited Stitch exception). The §11 permission/routing audit was re-confirmed
against the current code (not assumed from the prior report) and found one real gap this session
that the prior report had incorrectly marked already-fixed (`StaffOnlyRoute` on the work-order
detail route) — now fixed and tested. The TanStack Query cache-isolation fix was reviewed against
all five named scenarios plus other client-side state stores, with new regression coverage added
for the one scenario (in-flight requests completing after logout) that had none. The 5 REQUIRES
VERIFICATION matrix rows are all resolved to a definitive status. Backend and frontend both
typecheck, lint, test, and build cleanly (63 frontend test files / 332 tests; backend's full suite
passes modulo a known pre-existing flakiness, with the maintenance suite itself at 25/25 in
isolation). No financial commitments, committee approval workflows, or AI quotation enhancements
were implemented, per the explicit M1 constraint.

**This report is the M1 approval gate.** Per the client's explicit instruction, work stops here —
M2 (financial integration) should not begin without explicit sign-off on this report.
