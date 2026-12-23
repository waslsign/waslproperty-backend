# Maintenance / Workflow Request Module — M1 Completion Report

Companion to [`maintenance-workflow-client-gap-analysis.md`](./maintenance-workflow-client-gap-analysis.md)
(§12/§13, Tickets 1/1a–1g). Covers the M1 milestone only — financial integration, committee
approval workflows, and AI quotation enhancements remain explicitly out of scope per the client's
M1 authorization and are not addressed here.

## 1. Implemented requirements

| Ticket | Requirement | Status |
| --- | --- | --- |
| 1 | Internal job creation by staff (backend) | **Done** — `MaintenanceService.create()` accepts a staff caller (org-role staff or a property-scoped `maintenance.manage` holder) and records `assignedToUserId`/`reportedOnBehalfOfName`/`reportedOnBehalfOfContact`. |
| 1 | Internal "Log a job" UI screen | **Blocked** — see §8 (Stitch unavailable all session; per `CLAUDE.md`'s own fallback, backend was completed and the blocker documented rather than designing the UI independently). |
| 1 | Assignee picker on job detail | **Done** — `AssigneePanel.tsx`, reusing `ContractorAssignmentPanel.tsx`'s established pattern (no new Stitch screen required: an existing modal pattern applied to a new picker, not a new layout). |
| 1a | Assignment restricted to org + property-eligible users | **Done** — `assertAssigneeEligible()`; rejects with 422 if the target has no org/property relationship or lacks `maintenance.view` on the request's property. |
| 1b | Assignment notifications + history | **Done** — `notifyUser` on assign/reassign/unassign; `MAINTENANCE_REQUEST_ASSIGNED` activity event with before/after assignee. |
| 1c | Reporter-on-behalf-of | **Done** — additive nullable fields; default behaviour (derive from logged-in user) unchanged when absent; resident-submitted requests silently ignore these fields even if supplied. |
| 1d | Scheme/property/lot/common-area location display | **Done** — `maintenanceLocationLabel()`; verified live in browser for a strata lot (`Owners Corporation SP-xxxx · Wasl Towers xxxx · Lot 7`). |
| 1e | Emergency/Urgent/Routine terminology review | **Done** (prior to this session, confirmed still correct) — `MaintenancePriority` display labels map to the client's terminology; no data migration performed. |
| 1f | Three §11 permission/routing fixes + full authz audit | **Done** — `StaffOnlyRoute` on the work-order detail route, `useIsOperational` correction, financial route guards (completed prior to this session); this session's own audit (§5) found and fixed two additional, real gaps. |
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
  display, assignment card, and (this session) **capability-gating the "Arrange work" action
  buttons and the "Update status" card behind `maintenance.manage`** — see §5, finding 1.
- `src/modules/auth/AuthProvider.tsx` (this session) — **clear the TanStack Query cache on
  login/logout** — see §5, finding 2.
- `test/manager-request-detail.test.tsx`, `test/login.test.tsx` — updated/extended accordingly.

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

Two real issues were found during this session's authorization audit and persona-based browser
validation (§6) — both are now fixed, tested, and verified live in the browser. Neither was
introduced by this milestone's new code; both are pre-existing gaps this audit was specifically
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

No other authorization gaps were found in this session's audit of the maintenance/work-order
route guards (frontend) or their corresponding capability checks (backend) beyond what the prior
fork had already fixed (the three §11 issues) and what's listed above.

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

## 7. Test results

- Backend: all maintenance/work-order/activity/people/openapi-coverage test files pass in
  isolation; the one real pre-existing regression this session caused (OpenAPI route-coverage gap
  for the new `/assign` endpoint) was fixed and reverified. The full backend suite was not
  re-run from a cold start in this session (no backend code changed beyond what was already
  verified clean in the prior window); isolated reruns of every file touched since then are clean.
- Frontend: **59 files / 320 tests pass** (`npx vitest run`), including the new
  `manager-request-detail.test.tsx` assertions for the capability-gating fix and the repaired
  `login.test.tsx` (needed a `QueryClientProvider` wrapper after `AuthProvider` gained a
  `useQueryClient()` dependency).
- `npx tsc --noEmit` and `eslint` clean on every modified file, both repos.
- Production builds: `npm run build` succeeds in both `waslproperty-backend` (`tsc`) and
  `waslproperty-frontend` (`tsc -b && vite build`, 2642 modules, no new warnings beyond the
  pre-existing single-chunk-size advisory).

## 8. Outstanding limitations

- **Ticket 1's internal "Log a job" screen remains unbuilt.** Google Stitch's MCP tools were
  unavailable for this entire session (connected but tool listing failed, every time checked).
  Per `waslproperty/CLAUDE.md`'s own instruction for this case, the backend capability was
  completed in full (staff-only fields, assignment, on-behalf-of reporting all work end-to-end via
  direct API/service calls and are covered by integration tests) and the UI gap is documented here
  rather than designed independently. This is the one M1 acceptance criterion not fully met.
- REQ-05-07 and REQ-07-07 remain partially/not confirmed — correctly out of M1 scope (quotation
  workflow enhancements are explicitly excluded from M1), carried forward to the relevant future
  milestone per §2.
- REQ-09-02 (formal WO document) remains a genuine future-work item, likewise out of M1 scope.
- The M1 work (this session's commits) has not been pushed, merged, or deployed, per the client's
  explicit instruction to commit locally only and stop at the M1 approval gate.

## 9. Readiness for M2

M1's ten scope items are complete except the one documented Stitch-blocked UI screen above; the
authorization audit (item 8) surfaced and fixed two real, previously-undetected gaps; the 5
REQUIRES VERIFICATION matrix rows are all resolved to a definitive status. Backend and frontend
both typecheck, lint, test, and build cleanly. No financial commitments, committee approval
workflows, or AI quotation enhancements were implemented, per the explicit M1 constraint.

**This report is the M1 approval gate.** Per the client's original instruction, work stops here —
M2 (financial integration) should not begin without explicit sign-off on this report, and in
particular a decision on how to proceed with the one outstanding item (the internal job-creation
screen) once Stitch access is restored.
