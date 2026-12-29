# Maintenance Workflow — M8 Completion Report: End-to-End Client Acceptance and Documentation

## Scope and status

**Scope.** M8 is defined in the roadmap (`maintenance-workflow-client-gap-analysis.md` §12): "full
regression testing, end-to-end client acceptance walkthroughs, updated traceability-matrix sign-off, and
documentation handover once M1–M7 are complete". No more detailed client spec was issued; the work
followed that line.

**Baselines.**

| Repository | Baseline commit | Contents |
|---|---|---|
| Backend | `86fa725` | M7 |
| Frontend | `2dc4d88` | M7 |

M1–M6 are client-approved. M7 is committed locally and awaiting approval.

**Status.**
- M8 is complete and stops at the M8 approval gate.
- Nothing is pushed, merged or deployed.
- M8 changed no product behaviour. The changes are test infrastructure and documentation only.
- The rehearsal found 9 product defects (§4). They are logged for a client decision and not fixed,
  because each one changes an approved milestone.

## 1. Full regression

| Check | Result |
|---|---|
| Backend `tsc --noEmit` | clean |
| Backend `eslint . --quiet` | clean |
| Backend full suite | 4 consecutive full runs, each 121 files passed + 1 skipped, **1,548 passed / 0 failed / 1 skipped**. Runs 1–3 by the fix agent; run 4 independently by the orchestrator. The skip is the live-key-only `strata-plan-vision-live` test |
| Frontend `tsc -b` | clean |
| Frontend `eslint . --quiet` | clean |
| Frontend full suite | 77 files, **528/528 passed**; 0 network stack traces |
| Frontend `pnpm build` | succeeded (only the existing chunk-size warning) |
| Playwright `e2e/smoke.spec.ts` | passed |

This is the first milestone with a whole-suite green backend run. Before M8, every full run had 8–11
failures that rotated between files.

## 2. Test infrastructure fixes

### R-33: backend full-suite flake (resolved)

**Root cause (with evidence).**
- Supertest binds its throwaway server to the wildcard address `::` on an ephemeral port, then connects
  to `127.0.0.1:<port>`.
- On macOS the kernel can give that wildcard listener a port that another local process already holds
  on 127.0.0.1 alone. The connection then reaches the other process instead of the app.
- Processes seen: the Claude Code CLI and a VS Code helper.
- A full run makes about 30,000 requests, so it cycles through the ephemeral range several times and
  periodically lands on those ports. The results were a foreign 404, `ECONNRESET`, or no answer at all.
- A timed-out test body then kept running and raced the next test's `resetDb()`.
- A single file never cycles through the range, so every file passed when run alone.

**What proved it.**
- A temporary probe found 7 responses the app never received, all from those ports. Each one matched a
  failing test.
- A standalone reproduction landed on a held port at bind 16,380.
- Binding to 127.0.0.1 never collided in 40,000 binds.

**What it was not.** The earlier "Postgres pool contention" explanation in M1–M7 was wrong:
- the database peaked at 21 of 100 connections;
- background schedulers start only in `src/main.ts`, which tests never import;
- test files already ran one at a time.

**Fix (test code only).**

| File | Change |
|---|---|
| `test/helpers/supertest-loopback.ts` (new) | Binds each `request(app)` server to 127.0.0.1 |
| `test/setup.ts` | Imports the new helper |
| `test/integration/notifications.test.ts` | Removes a separate ordering flake: two rows could share a millisecond `createdAt` |
| `test/integration/work-order-permission-matrix.test.ts` | The "no budget figures leak" check now matches a figure only as a standalone token. It previously matched "50000" inside a random id. Real leaks are still caught |

No assertion was removed, skipped, retried or given a longer timeout.

**Still observed.** `onboarding-scheme-confirmation` "idempotent on resubmission" hit a 5 s timeout in
2 of 12 full runs during diagnosis. It did not recur in the 4 green runs and passes alone 15/15.
Register item EN-23.

### R-35: frontend tests reaching the network (resolved)

**What was leaking.** 46 test files made 984 real HTTP requests to the API base URL (a running dev
backend on :4100). Most came from the shared layout: notifications, `people/me` and `ai/status`. The
rest came from 7 page-specific endpoints.

**Fix (test code only).**
- `test/setup.ts`:
  - default never-resolving mocks for the notifications, people and AI API modules;
  - a global network guard that blocks XMLHttpRequest, fetch, `node:http(s)` and WebSocket (`data:`
    and `blob:` URLs are allowed);
  - any blocked call fails the test that made it, naming the method and URL.
- 7 test files: targeted mocks that return each API's real "empty" answer.

**Result.** The run log dropped from 11,507 to 198 lines.

## 3. Documentation handover (`docs/handover/`)

| Document | Purpose |
|---|---|
| `README.md` | Index by audience (client and committee, accountant, developers and operations); milestone status |
| `client-acceptance-walkthroughs.md` | Setup plus W1–W19 role-based browser scripts with pass/fail boxes, rehearsed live and corrected. The money track uses the M7 worked figures |
| `walkthrough-screenshots/` | 23 screenshots from the live rehearsal (about 1.9 MB) |
| `traceability-sign-off.md` | Client sign-off sheet: 81 gap-analysis requirements, the 16 §1a decisions and the FIN rows touched by M2–M7 |
| `deferred-and-open-items.md` | One consolidated register of everything open: 139 items, with source, owner and severity |

The guide `docs/guides/maintenance-end-to-end-flows.md` gains a "See also" link to the index.

**Traceability sign-off counts.**

| Set | Delivered | Partial | Deferred |
|---|---|---|---|
| 81 requirements | 68 | 5 | 8 |
| 16 §1a decisions | 14 | 2 | — |

FIN statuses are copied from the financial traceability matrix and not upgraded.

**Report claims corrected against the code.** The sign-off sheet marks these Partial even though an
earlier milestone report described them as delivered:
- the "notify the committee that a job was logged" option and its FYI message, claimed by M3 (not built);
- work-order default conditions, claimed by M6. They are printed, but nothing lets you set them.

The other 12 inconsistencies between reports are listed in the register's source notes, for example:
- stale wording on default permissions;
- issuance attributed to the wrong milestone;
- M3 defects that are still in the code (the variation-reject guard, the "Above AUD -0.01" band label
  and the duplicate "Routine" option);
- navigation gaps: no in-app link to General Ledger settings, and suppliers can only be created in the
  onboarding wizard;
- live RFQ email acceptance, dropped from the M7 register and restored as CD-27;
- a Help Centre link in the flows guide that points to a page that doesn't exist in the app. Its owner
  should fix that wording.

## 4. Live walkthrough rehearsal

**Set-up.**
- A new synthetic org, "M8 Walkthrough Org", with five schemes: financial and GST not declared,
  general/no financials, GST registered, approval-only, and no approved budget.
- Personas were Prisma-seeded with `@example.com` addresses. No invites were sent.
- The local stack was used (backend :4201, frontend :5174), with outbound email suppressed.

The user's cost directive took effect from W12 onwards. After that, there were no extra probes or
uploads, one screenshot per walkthrough, and W16/W18 were reduced because M7 had already proved them
live.

| Walkthrough | Result |
|---|---|
| §0 setup, W1–W5 | Pass, after doc corrections. Budget 50,000 / 15,000 / 10,000 / 25,000 matched |
| W6 | Pass, plus defects D-04 and D-06 |
| W7 | Doc corrected, plus defect D-01. Manager work-order steps from here on were done as the organisation Owner |
| W8 | Doc corrected, plus defect D-08 |
| W9–W14 (money track) | Pass, after doc corrections. Final position **24,000 actual / 10,000 commitments / 16,000 available**, matching M7 |
| W13 | Pass, plus defect D-05 |
| W15 | Pass. The facility-manager view is blocked by D-01 |
| W16 | Partial: cancellation with a retained amount passed (1,500 total, 525 kept / 975 released). The invoice steps were not run because that scheme has no supplier |
| W17 (non-financial) | Pass. Low: the commercial summary shows authorised total 0.00 |
| W18 (GST registered) | Blocked by D-02. The doc now routes GST jobs through Request quotes |
| W19 (permission boundaries) | 7 of 10 rows pass. Rows 6–8 are blocked by D-01 |

The walkthrough document received 27 corrections: missing set-up sub-steps, step order, exact button
and screen texts, and a "Known issues" box with workarounds.

### Defects found (logged, not fixed)

| Id | Severity | Defect |
|---|---|---|
| D-01 | **High** | Scheme-level property and facility managers added through People have resident-type logins. The work-order page admits staff accounts only, so these managers are redirected to the Dashboard |
| D-02 | **High** | Direct work: recording a quote does not set the work order's authorised cost. After committee approval of 8,800, issuance shows "Total authorised 0" and creates no purchase commitment, so budget control is bypassed on this path |
| D-03 | Medium | Clarification threads render empty. The response shape doesn't match what the screen expects; the messages are stored |
| D-04 | Medium (privacy) | A lot owner sees other lots' and common-property requests |
| D-05 | Medium | The reporting lot owner sees "New" and no Work completed card after acceptance |
| D-06 | Medium | A rejected job still offers Arrange work, and the server creates a work order for it |
| D-07 | Medium | Compare Quotes doesn't refresh after saving a quote or notes |
| D-08 | Low | The deciding committee email-link vote shows "invalid or expired" instead of a confirmation |
| D-09 | Low | "Analyse with AI" stays enabled when AI is off and shows a raw error code |

**Root cause of D-02.** The original amount behind the authorised total (and therefore the commitment)
is `WorkOrder.estimatedCost`. The Request quotes award path and `PATCH /cost` set it. Recording a quote
directly on a direct-work order does not.

**Recommendation.** Fix D-01 and D-02 before production use. Both are small and contained, but they
change approved M1/M6/M7 behaviour, so they wait for the client's go-ahead.

### Rehearsal hygiene

| Area | Outcome |
|---|---|
| S3 | 8 objects created: 4 small synthetic uploads under 1 KB each, plus 4 app-generated issuance PDFs. All 8 deleted by exact key. Verified through the app's own download: 200 before deletion, 403 after. The database key list matched the deleted list |
| Email | Sending stayed disabled. 26 suppressed lines, 0 sent. All addresses `@example.com` |
| AI | Organisation AI off throughout; 0 model calls |
| Data | Synthetic orgs left in place; protected orgs untouched |

## 5. Decisions and items for the client

- **The 9 rehearsal defects (§4):** approve fixing them, at minimum D-01 and D-02.
- **Register groups 1 and 2:** 30 client decisions and 11 accountant confirmations, in
  `deferred-and-open-items.md`.
- **Traceability sign-off:** sign `traceability-sign-off.md` after running the walkthroughs.

## 6. Operational notes

The dev and test databases also contain migration `20261229043605_website_demo_enquiries`, from the
separate, unmerged website branch `feature/website-enquiry`.
- It only adds things: one new table and its enums.
- Until that branch is merged, `prisma migrate status` in this tree will report one unknown migration.
- If `prisma migrate dev` offers a reset, decline it.
