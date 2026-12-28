# Maintenance Workflow — M6 Completion Report: Formal Work Order Issuance and Financial Commitments

M5 is approved (backend `8ee27f2`, frontend `9852af6`). This report covers M6 as built. M6 adds formal
issuance of an approved work order to its contractor: a versioned issuance document, a delivery
record that keeps "issued" separate from "sent", a manager-recorded acknowledgement, automatic
purchase commitments, variation-driven commitment adjustment, and cancellation with optional
commitment release. The design is in `maintenance-m6-architecture-design.md`; §19 of that document
records what changed during implementation. Everything below was validated against the code on
disk, the automated suites, a live API scenario and a browser walkthrough on the local stack.

Nothing was pushed, merged or deployed. M7 was not started.

---

## 1. Executive summary

- A work order now moves `READY → ISSUED` only through `POST /work-orders/:id/issuance`, gated by the
  new `work_orders.issue` capability. That call independently re-checks the approval and acceptance
  result, contractor compliance, the governing quote and the budget. It then writes four things in
  one row-locked transaction: the status change, the immutable issuance document (version 1), the
  single `PurchaseCommitment` at the exact authorised total, and the activity record. The generic
  status endpoint can no longer reach `ISSUED` or `CANCELLED`.
- Contractor delivery happens after that transaction commits. Every attempt is recorded in an
  append-only table with one of three statuses:
  - `SENT`: accepted by the mail provider. This is not proof that it reached the mailbox.
  - `FAILED`: the provider rejected it or errored; the reason is recorded.
  - `SUPPRESSED`: outbound email is disabled in this environment, so nothing was sent.

  A failed or suppressed delivery never reverses issuance. Resend is a separate action that never
  creates a new work order, document or commitment.
- Budget availability falls by the commitment at issuance (live: 25,000 → 17,000). An approved
  post-issuance variation adjusts the commitment exactly once (→ 10,000; available 15,000) and
  automatically generates document version 2. Cancellation requires a reason and can release unused
  commitment (→ available 25,000).
- After issuance, the governing quote is frozen: it can no longer be revised, have its workflow
  mode changed, or be withdrawn. Further change goes through a variation.
- Frontend: all of this appears on the existing Work Order detail page, built with the shared
  `src/components/ui/*` components. Stitch MCP was unavailable this session, so the project's
  documented fallback was used: additions to an existing page, no new screen. See §18.
- Evidence:
  - the live 18-step API scenario passed (re-run against the final code, §16);
  - the browser walkthrough produced 19 screenshots (§15);
  - backend and frontend suites, lint, typechecks and production builds all ran (§17).

## 2. Requirements traceability

| Client M6 requirement | Where it is implemented | Evidence |
|---|---|---|
| Distinguish approval from issuance; show outstanding requirements | `WorkOrderIssuanceSection` (Approved/Awaiting approval and Issued/Not issued badges, requirements checklist); `Issuance` stat tile | FE tests "shows the Issue action…", "does not offer issuance before Ready"; screenshots 01–02 |
| Formal work order preview before issuing | `GET /work-orders/:id/issuance/preview` (`previewIssuance`, read-only, same builder as issuance); `IssueWorkOrderModal` | BE issuance test 1; FE "previews the formal work order…"; screenshot 03 |
| Issue action, permission-gated | `POST /work-orders/:id/issuance` (`work_orders.issue`); capability added to PROPERTY_MANAGER default | BE issuance tests; FE "hides the Issue action without work_orders.issue" |
| Re-validate every mandatory authorisation at issuance | `prepareIssuance` → `assertApprovalAndAcceptanceComplete`, `ContractorEligibilityService.evaluateForWorkOrder`, `getCommercialSummary`; `FOR UPDATE` re-check of status | BE "blocks issuing a work order that is not Ready"; FE "shows why a work order cannot be issued…" |
| Site contact and access instructions captured at issuance | `IssueWorkOrderInput.siteContactName/siteAccessInstructions` (+ commencement/completion dates, conditions) persisted on `WorkOrder` and in the document snapshot | screenshot 04–05; BE issuance test 1 |
| Formal document, immutable, versioned, downloadable | `WorkOrderIssuanceDocument` (snapshot JSON + S3 PDF); `GET …/issuance/documents`, `GET …/issuance/documents/:id/download` (presigned, 300 s) | BE acknowledgement/documents test; screenshots 16–18 |
| New version on material change | `regenerateIssuanceDocument` after any variation authorisation post-issuance | BE idempotency test (v1 8,000 / v2 10,000 + approved variations 2,000); screenshot 17–18 |
| Contractor delivery status, attempts, resend | `WorkOrderIssuanceDeliveryAttempt` (SENT/FAILED/SUPPRESSED); `GET …/delivery-attempts`, `POST …/resend` | BE "records SUPPRESSED… and FAILED…"; FE delivery failure + resend, suppressed tests; screenshot 19 |
| Manager-recorded acknowledgement | `POST …/issuance/acknowledgement` (once, after issuance, no future or pre-issuance date) + `WORK_ORDER_ACKNOWLEDGED` activity | BE acknowledgement test; FE acknowledgement test; screenshot 09 |
| Automatic commitment at issuance, exact authorised amount, no duplicates | `issueWorkOrder` → `createCommitmentWithinTransaction`; reconciles a pre-existing manual commitment | BE issuance tests 1 & 5 (manual 3,000 → 8,000) and retry 409 |
| Budget availability reflects commitment | `BudgetAvailabilityService` (unchanged formula) surfaced in `WorkOrderBudgetCard` and the preview's budget impact | §16 balances; screenshots 02, 05, 11, 15 |
| Variation pending ≠ committed; approved variation adjusts commitment once | `recordAuthorised` → `applyAuthorisedAdjustmentWithinTransaction` (idempotent on variation id) | BE idempotency test; screenshots 10–11 |
| Cancellation with mandatory reason; optional release | `POST /work-orders/:id/cancel`; generic status endpoint refuses CANCELLED; release requires `financials.manage` and is capped at outstanding | BE cancellation tests; FE cancel tests; screenshots 12–15 |
| Financial figures gated by `financials.view`, hidden on non-financial properties | `WorkOrderDetailPage` renders `WorkOrderBudgetCard`/budget impact only with `financials.view` and a budget line | FE "shows no budget figures to a user without financials.view" |
| Governing quote frozen after issuance | `QuotesService.assertGoverningQuoteNotIssued` on revise / workflow change / withdraw; UI hides the picker and the Revise link | BE "refuses to revise…", "freezes the governing quote…"; FE freeze test; screenshot 08 |

FIN-015 in `financial-requirements-traceability.md` and the FIN-015 row of
`financial-management-implementation-plan.md` are updated to show automatic commitment wiring as
done in M6, with invoice consumption still open for M7.

## 3. Existing architecture reused

- `PurchaseCommitmentService` (M2): refactored into `*WithinTransaction` methods so issuance,
  variation authorisation and cancellation share the caller's transaction. The manual M2 endpoints
  behave as before, and the M2 tests pass unchanged.
- `BudgetAvailabilityService` (M2): the formula is unchanged (planned − actual − outstanding).
- `WorkOrderVariationsService.getCommercialSummary` (M3/M4) supplies the authorised total for both
  the document and the commitment.
- `ContractorEligibilityService` (M1/M3) is re-evaluated at preview and at issuance.
- `assertApprovalAndAcceptanceComplete` / `deriveWorkflowResult` (M3/M12) are used as is.
- pdf-lib document generation follows the pattern of `quoteAcceptanceDocument.ts`. `lib/s3.ts` gained
  `putObjectBytes`, its first server-generated upload.
- `emailService` and `isEmailSendSuppressed` are reused for delivery. `recordActivity`,
  `notifyUser` and `notifyOrgStaff` are reused for the audit and notification trail.
- Frontend: `Card`, `Badge`, `Button`, `FormModal`, `Input`, `Textarea`, `Label`, `StatTile`.
  `BudgetAvailabilityFigures` was extracted from `FinancialAllocationSection` and reused, and the
  existing `PurchaseCommitmentPanel` and `CommercialSummarySection` were kept.

## 4. Lifecycle and issuance

- `WorkOrderStatus` gains `ISSUED`. The allowed transitions are:

  | From | Allowed to |
  |---|---|
  | DRAFT | READY, CANCELLED |
  | READY | ISSUED, SCHEDULED, CANCELLED |
  | ISSUED | SCHEDULED, CANCELLED |
  | SCHEDULED | IN_PROGRESS, CANCELLED |
  | IN_PROGRESS | COMPLETED, CANCELLED |
- `PATCH /status` never reaches `ISSUED` or `CANCELLED`. It also refuses `READY → SCHEDULED` once a
  contractor is assigned, because a contracted job must be issued first. Free jobs with no
  contractor keep the old shortcut.
- New `WorkOrder` fields: `issuedAt`, `issuedByUserId`, `issuedDocumentVersion`, `acknowledgedAt`,
  `acknowledgedMethod`, `acknowledgedByUserId`, `cancellationReason`, `cancelledAt`,
  `cancelledByUserId`, `siteContactName`, `siteAccessInstructions`.
- Lists that track active work orders now include `ISSUED`: the maintenance-request rejection guard
  (so an issued job's open commitment cannot be swept away), the dashboard, back-office stats, the AI
  tools, the attention engine ("contractor no longer eligible") and data-explorer metadata.
  Frontend: `ACTIVE_STATUSES`, the dashboard metric link, `canReject` and the resident label
  ("Work being arranged").

## 5. Authorisation and governance

- `work_orders.issue` is a new, narrower capability: PROPERTY_MANAGER, OWNER and ADMIN hold it by
  default; FACILITY_MANAGER does not. It gates preview, issue, resend and acknowledgement. The
  documents list and download need only `work_orders.view`.
- Cancellation needs `work_orders.manage`. Releasing commitment as part of a cancellation also needs
  `financials.manage`; a PROPERTY_MANAGER without it gets 403 and the commitment is untouched (tested).
- Issuance never trusts the stored `READY` status. It re-derives the approval and acceptance result
  from the governing quote, re-checks contractor compliance (credentials can expire after
  assignment), and re-reads the status under `FOR UPDATE`.
- Budget control: in RESTRICT mode a commitment that would overspend requires an override reason, the
  same gate the M2 manual endpoint uses. The preview shows the projected available figure and asks
  for the reason when it is negative.

## 6. Formal document

- Contents:
  - the work order and job references, issuing organisation, property and address, lot/location and
    contractor;
  - the governing quote, as a contractor-facing label: quotation number and date when recorded,
    otherwise the date received, plus "original" or "revision N". It is never the internal id;
  - issuance date and authorising user, scope, inclusions and exclusions;
  - commercial summary: quotation excl. GST, quotation GST, an "Approved variations" line when
    non-zero, and the total authorised;
  - site contact and access, commencement and completion dates, warranty, the property's configured
    default conditions (`FinancialConfiguration.defaultWorkOrderConditions`, never hard-coded), and
    supporting document names.
- Storage: each version is a new row with a JSON snapshot and an S3 PDF at
  `work-order-issuance/<org>/<workOrder>/v<N>.pdf`. Versions are never modified.
- Re-versioning: an approved post-issuance variation triggers `regenerateIssuanceDocument` after the
  commit, writing version N+1 with the revised total. Dates and conditions are carried forward from
  version N. If generation fails, the failure is logged and version N stays current; the variation
  and commitment are already committed and are not rolled back. Re-delivery of the new version is a
  manual resend (judgment call §18.1).
- Long values wrap within the margin. A unit test checks the PDF is valid and single-page.

## 7. Delivery

- Delivery is attempted once, automatically, after the issuance transaction commits. The email
  carries a 7-day presigned link and never attaches the raw bytes.
- Each attempt is a `WorkOrderIssuanceDeliveryAttempt` row recording the recipient, time, status,
  failure reason and who triggered it (null for the automatic send).
- **SUPPRESSED** (added after coordinator review): when `EMAIL_SEND_DISABLED` or `NODE_ENV=test` is
  in force, the attempt is recorded as `SUPPRESSED` and the UI shows "Not sent (email disabled in
  this environment)". A real accept is labelled "Sent", never "Delivered".
- The three synthetic dev orgs created before this fix had their attempts recorded as `SENT`. Those
  three rows were corrected to `SUPPRESSED` in the dev database; `EMAIL_SEND_DISABLED=true` was
  confirmed for the whole session.
- **No real email was sent at any point in this milestone.**
- `POST …/resend` sends the current version again and inserts a new attempt row. It never creates a
  work order, document or commitment.

## 8. Commitment integration

- Issuance creates exactly one commitment when both of these hold:
  - the job has a financial allocation (fund or budget line);
  - the authorised total is greater than 0.

  General-property and free jobs are issued without a commitment, as before.
- A commitment created manually before issuance (M2 endpoint) is reconciled to the authorised total
  at issuance with a `ADJUSTED` event, rather than left stale or duplicated. The design originally
  proposed blocking manual creation instead; that was dropped because it broke existing M2
  behaviour (see design §13).
- A retried issuance gets 409 and creates no second commitment or document (schema uniqueness plus
  the locked re-check).

## 9. Budget availability

- Available = approved budget − actual (posted GL) − outstanding commitments. Commitments never post
  journals, so actual expenditure is unchanged by issuance (live: 15,000 before and after).
- The issue preview shows current available, proposed commitment (or the commitment change when one
  already exists), and projected available, computed in integer cents. The Budget position card
  shows the four figures. Both appear only with `financials.view` and a budget line.

## 10. Variations

- A pending variation does not change the authorised total, the commitment or availability
  (screenshot 10).
- On authorisation, through any of the four paths (NONE approve, APPROVAL_ONLY approve, committee
  decision, WaslSign callback), an issued work order's commitment is adjusted by the variation
  amount inside the authorising transaction. The adjustment is idempotent on
  `(commitment, VARIATION, variation.id)`: a duplicate or retried call is a no-op (tested directly
  against the service).
- Document version N+1 is then generated (§6).
- Frontend: the variation hooks now also invalidate the commitment, work-order and
  maintenance-request queries. The browser walkthrough found the commitment panel stale until reload
  before this fix.

## 11. Cancellation and release

- `POST /work-orders/:id/cancel` requires `{ reason, releaseCommitmentAmount? }`. The reason is
  mandatory (422 without it).
- The status is re-checked under `FOR UPDATE`, so a second cancellation gets 409.
- The release amount is never computed automatically. The manager states it; the service caps it at
  the outstanding amount and rejects anything larger.
- Commitment events record the reason. The work order keeps its full history: it is never deleted,
  and the document and attempts are retained.
- UI:
  - the Cancel dialog shows "A reason is required.";
  - the optional release field appears only with `financials.view` + `financials.manage` and an
    open commitment with an outstanding balance, and is validated client-side against the
    outstanding amount;
  - after cancellation the issuance badge reads "Cancelled after issuance", and Resend and
    "+ Record variation" are hidden.

## 12. Transactions and concurrency

- Issuance: the PDF is generated and uploaded before the transaction. Inside the transaction:
  `SELECT … FOR UPDATE` on the work order, status re-check, status and fields update, document row,
  commitment create or reconcile, activity. A failure anywhere leaves no partial issuance. A failed
  transaction after a successful upload leaves one unreferenced S3 object, the same tolerance as the
  existing presigned-upload flows.
- Regeneration takes the same lock and checks the version number, so a concurrent regeneration
  loses cleanly.
- Delivery and regeneration run outside the transaction by design, because S3 and email are not
  transactional.
- Commitment writes use M2's `financial_configurations FOR UPDATE` lock and idempotency keys.

## 13. Security and permissions

- Every route checks capability and organisation ownership. Download URLs are presigned for
  300 seconds; email links for 7 days.
- The routes require staff capabilities that residents never hold. The explicit 403 tested in M6
  is the property-manager-without-`financials.manage` release case.
- No PII or financial figures are shown without `financials.view`.
- The freeze rule closes a governance gap found during the browser walkthrough: before the fix,
  `PATCH /quotes/:id/workflow-mode` on the governing quote of an issued work order was still
  accepted, which could re-open an approval step on an issued job.
- OpenAPI documents every new route; the route-coverage test enforces this. The status enum,
  delivery-status descriptions and the new `approvedVariationsAmount` are documented.

## 14. Frontend

- These are additions to `WorkOrderDetailPage`, not a new screen:
  - an Issuance stat tile;
  - the cancelled date and reason in Details;
  - a **Formal issuance** card: status badges, requirements, the Preview & issue action, issued
    details, the document version list with Download, contractor delivery with history and Resend,
    and the acknowledgement form or recorded acknowledgement;
  - a **Budget position** card;
  - the Issue modal: server preview, compliance badge, budget impact, site contact, dates, access
    instructions, conditions and override reason;
  - the Cancel modal;
  - status options that never offer Issued or Cancelled, and never offer Scheduled from Ready once
    a contractor is assigned;
  - the frozen-terms note in Approval & Acceptance;
  - activity icons for issued, cancelled and acknowledged.
- `work_orders.issue` was added to the frontend `Capability` type and to the role-permissions labels,
  so it can be configured per role.
- Tests (`test/work-order-detail.test.tsx`, 13 M6 cases):
  - Issue action visible or hidden by capability and status;
  - preview with budget impact, then issue;
  - no budget figures without `financials.view`;
  - preview failure;
  - failed delivery and resend;
  - suppressed delivery never shown as sent;
  - acknowledgement;
  - cancellation reason required, with no release field without `financials.manage`;
  - release capped at outstanding;
  - frozen quote;
  - cancelled after issuance with v1/v2 and no resend.

## 15. Browser validation (screenshots)

Real Chrome on `http://localhost:5174`, backend `:4201`. Each user signed in through the real login
form as a synthetic owner of a fresh org (budget 50,000; actual 15,000; an unrelated 10,000
commitment; available 25,000). Files are in `docs/architecture/m6-screenshots/`.

| # | File | Shows |
|---|---|---|
| 01 | `01-work-order-before-issuance.jpg` | Ready work order, Issuance tile "Not issued", no commitment |
| 02 | `02-formal-issuance-card-and-budget-25000.jpg` | Requirements met, "Preview & issue work order", Budget position: available 25,000 |
| 03 | `03-issue-preview-budget-impact.jpg` | Formal preview, contractor Eligible, budget impact 25,000 → 8,000 → 17,000 |
| 04 | `04-issue-preview-site-contact-access.jpg` | Site contact and access instructions entered |
| 05 | `05-issued-document-delivery-budget-17000.jpg` | Issued, document v1, delivery record, available 17,000. **Taken before the SUPPRESSED fix: its "Delivered" badge is superseded by 19** |
| 06 | `06-issued-header-status.jpg` | Status Issued, Issuance tile with date |
| 07 | `07-commitment-8000-after-issuance.jpg` | Purchase commitment OPEN 8,000 created by issuance |
| 08 | `08-quote-terms-frozen.jpg` | Quote picker and Revise replaced by the frozen-terms note |
| 09 | `09-acknowledgement-recorded.jpg` | Acknowledgement recorded (same pre-fix delivery label as 05) |
| 10 | `10-variation-pending-not-counted.jpg` | +2,000 pending; authorised total still 8,000 |
| 11 | `11-variation-approved-authorised-10000.jpg` | Variation approved; authorised 10,000 (commitment 10,000 and available 15,000 confirmed after reload, which prompted the query-invalidation fix) |
| 12 | `12-cancel-reason-required.jpg` | Empty reason blocked: "A reason is required." |
| 13 | `13-cancel-with-release-10000.jpg` | Reason plus release 10,000 (outstanding 10,000 shown) |
| 14 | `14-cancelled-with-reason.jpg` | Cancelled, with date and reason in Details |
| 15 | `15-after-cancel-commitment-closed-budget-25000.jpg` | Commitment Closed (released 10,000), available back to 25,000, cancellation activity |
| 16 | `16-issued-document-v1-pdf.jpg` | The real v1 PDF from S3 (generated before the quote-label/wrap fix, so it still shows the internal quote id) |
| 17 | `17-document-versions-v1-v2-after-variation.jpg` | Second org: Version 2 (Current) and Version 1 after a post-issuance variation |
| 18 | `18-issued-document-v2-pdf-revised-total.jpg` | v2 PDF: readable quote label, wrapped address, approved variations 2,000, total 10,000 |
| 19 | `19-delivery-suppressed-not-sent-resend.jpg` | After the fix: "Not sent (email disabled in this environment)" for the automatic send and a manual resend |

The two orgs used for the browser walkthrough and the API-scenario orgs remain in the dev DB, like
the M5 validation org. Their names start with "M6 Browser Validation Org" / "M6 Acceptance Org".

## 16. Financial acceptance scenario and balances

`m6-acceptance-scenario.mjs` (session scratchpad) runs the client's 18 steps against the live dev API
with a fresh org. It was re-run against the final code (org `cmy6up1e2000aupq6kj9pjoum`, WO-3E9JKV),
and every step passed:

| Step | Check | Result |
|---|---|---|
| Baseline | planned 50,000 / actual 15,000 / committed 10,000 | available **25,000.00** |
| 1–3 | job allocated, 8,000 quote, NONE workflow, Ready | ✓ |
| 4 | before issuance, no commitment for this WO | available 25,000.00 |
| 5 | preview: total 8,000, eligible, nothing written | ✓ |
| 6–7 | issued; exactly one commitment, 8,000.00, OPEN | ✓ |
| 8 | available | **17,000.00** |
| 9 | actual unchanged (commitments never post) | 15,000.00 |
| 10 | document v1; one delivery attempt, **SUPPRESSED** (dev kill switch) | ✓ |
| 11 | retry issuance → 409, same commitment id | ✓ |
| 12–13 | +2,000 variation pending → commitment still 8,000.00 | ✓ |
| 14–15 | approved → commitment **10,000.00**; document versions [2, 1] | ✓ |
| 16 | available | **15,000.00** |
| 17 | cancel with reason, release 10,000 (consumed 0) | outstanding 0.00 |
| 18 | available | **25,000.00**; status CANCELLED with reason and time |

The first run of this scenario, before the post-review fixes, produced the same balances and
recorded step 10 as `SENT`; that row was corrected (§7).

## 17. Regression results

Initial full-suite results are reported separately from isolated reruns, as in M5.

**Backend** (`waslproperty-backend`):
- `npx tsc --noEmit`, `npx eslint src test --quiet` and `npm run build`: clean.
- **Full run 1** (final M6 code, before the test-setup fix): 95 files; **1,348 passed, 16 failed**,
  1 skipped (1,365).
  - **2 failures were real**, both in `contractor-compliance.test.ts`. Issuance returned 500
    because the global test email mock (`test/setup.ts`) had no `isEmailSendSuppressed` export,
    which the new SUPPRESSED delivery path calls. Fixed by adding
    `isEmailSendSuppressed: () => true` to the global mock, matching the real behaviour under
    `NODE_ENV=test`. This was a test-harness gap, not a production defect.
  - The other 14 failures were spread across `backoffice-data-explorer`, `financial-budgets`,
    `financial-reminder-delivery` (8), `onboarding-activation`, `property-documents` and `quotes`.
    Each of those files passed in isolation: 24/24, 43/43, 40/40, 9/9, 18/18, and `quotes` within
    a combined 88/88 run.
- **Full run 2** (after the fix): **1,360 passed, 4 failed**, 1 skipped (1,365).
  - The 4 failures were in `financial-reports` (2), `property-documents` (1) and `strata-uoe` (1).
    None of these files is touched by M6. The errors were 404s or undefined on resources just
    created in the same test.
  - In isolation all three passed: 24/24, 18/18, 60/60.
- Diagnosis: the failing set differs between run 1 and run 2, and every file passes in isolation.
  That matches the known cross-file Postgres connection-pool contention flake documented in M5.
- M6-specific suites: `work-order-issuance.test.ts` 12/12; `contractor-compliance` + `quotes` +
  issuance 88/88; PDF unit test 1/1; the OpenAPI route-coverage, validation and contract tests are
  inside both full runs and passed there.

**Frontend** (`waslproperty-frontend`):
- `npx tsc -b`: clean. Note: `tsc --noEmit -p .` on the root config checks nothing, because the
  root tsconfig only holds project references. The first `npm run build` therefore caught two type
  errors that the earlier check had missed (the `work_orders.issue` Capability member and the
  resend result type). Both were fixed, and `tsc -b` is now the check used.
- `npx eslint . --quiet`: clean.
- `npx vitest run`: **65 files / 383 tests passed** on the first full run.
- `npm run build`: passed. The existing >500 kB chunk warning is unchanged.

## 18. Known limitations and client confirmations

Judgment calls, each with a documented default (design §17):

1. **Re-delivery after a variation** regenerates the document automatically, but sending it is
   manual (Resend). Please confirm whether automatic re-sending is preferred.
2. **"Obligations remain" for cancellation** uses `consumedAmount > 0` until M7 links invoices; the
   manager states the release amount explicitly.
3. **`work_orders.issue`** is a new capability rather than reusing `work_orders.manage`. Please
   confirm the default role grants.
4. **Site contact and access instructions** live on the work order and are captured at issuance.
   Please confirm whether they should default from the maintenance request or property instead.

Other limitations:

- **Stitch:** the Stitch MCP server was unavailable this session. Per the coordinator's
  instruction, the project's documented fallback was used: additions to the existing Work Order
  page, built with existing components and tokens, no new screen. A Stitch design pass on the
  Formal issuance and Budget position cards is recommended before production.
- **Quote status display (pre-existing, M3/M12):** a quote whose NONE workflow is satisfied by policy
  but never explicitly approved still shows the "Submitted" badge. The backend treats it as
  not-required. This was not changed in M6; the issued state now shows the frozen-terms note
  instead of the picker.
- **Document regeneration is best-effort:** if S3 is unavailable at the moment a variation is
  approved, the failure is logged and the previous version stays current. There is no retry queue
  yet.
- **"Sent" is provider acceptance, not mailbox delivery.** Bounce and delivery webhooks are not
  wired.
- Screenshots 05, 09 and 16 predate fixes made later in this pass (delivery label, quote label);
  19 and 18 show the corrected output.
- **S3 cleanup:** the six issuance PDFs created in dev during validation were deleted by exact key
  with `aws s3 rm`. The IAM user cannot list the bucket to re-verify. Their DB rows remain in the
  synthetic orgs, so downloading those historical versions now returns an S3 404, which is expected
  for test data.

## 19. M7 readiness

- What M7 (invoice matching and close-out) builds on:
  - the single per-work-order commitment, with `consumedAmount` ready to be driven by matched
    invoices through M2's existing `consumeCommitment` (to be made transaction-composable like the other methods);
  - the authorised total, from the commercial summary;
  - the frozen governing quote;
  - the versioned issuance document, which is the contractual reference for the invoice;
  - the cancellation path, which already refuses to release consumed amounts.
- Open items for M7: invoice-to-work-order linkage, replacing the `consumedAmount > 0` proxy with
  real invoice obligations, and close-out releasing any residual commitment.

## 20. Local commits

The baseline was backend `8ee27f2` and frontend `9852af6`. The M6 commits are local only (not
pushed):

- Backend: `6000d42` (on top of `8ee27f2`), plus the follow-up commit that records this hash
- Frontend: `c3137f2` (on top of `9852af6`)

`docs/marketing/waslprop-capabilities-brochure/` (untracked, unrelated) is deliberately not
included.
