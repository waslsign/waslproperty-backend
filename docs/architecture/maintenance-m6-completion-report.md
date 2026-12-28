# Maintenance Workflow — M6 Completion Report: Formal Work Order Issuance and Financial Commitments

M5 is approved (backend `8ee27f2`, frontend `9852af6`). This report covers M6 as built, including
the **final remediation** the client requested after conditionally approving M6 ("M6 — Final
Governance, Reliability and Acceptance Closure", 2026-12-28).

M6 adds formal issuance of an approved work order to its contractor:
- a versioned, immutable issuance document;
- a delivery record that keeps "issued" separate from "sent";
- a manager-recorded acknowledgement;
- automatic purchase commitments;
- variation-driven commitment adjustment, with durable regeneration and automatic delivery of the
  revised document;
- cancellation with an explicit obligation assessment.

The design is in `maintenance-m6-architecture-design.md`. Its §19 records what changed during the
first implementation, and §20 records the final remediation.

How this report is organised:
- **Part A (§1–§19)** keeps the original structure and now describes the final state.
- **Part B** is the per-section evidence for the client's remediation spec (§1–§12): what changed,
  the concurrency tests, the permission matrix, live balances, document recovery, contractor
  access, browser evidence, regression results and changed tests.
- **§20** lists the local commits.

Everything was validated against:
- the code on disk;
- the automated suites;
- live API scenarios and browser walkthroughs on the local stack, with the dev DB and email
  suppressed.

Nothing was pushed, merged or deployed. M7 was not started.

---

# Part A — M6 as built

## 1. Executive summary

- **Issuance.** A work order moves `READY → ISSUED` only through `POST /work-orders/:id/issuance`,
  which requires the `work_orders.issue` capability. By default only the property manager role and
  the organisation `OWNER` and `ADMIN` roles hold it. Lot owners, residents, committee members and
  facility managers never do.
- **What issuance re-checks.** The call independently re-checks:
  - the approval and acceptance result;
  - contractor compliance;
  - the governing quote and its terms fingerprint;
  - the manager's confirmation of the site details;
  - completeness of the financial allocation (for a financially managed property);
  - the budget, under the financial lock.
- **What issuance writes.** One row-locked transaction writes the status change, the immutable
  issuance document (version 1, with a SHA-256 of its PDF), the single `PurchaseCommitment` at the
  exact authorised total (origin `WORK_ORDER_ISSUANCE`), and the activity record.
- **Storage.** The PDF is stored under a unique, immutable key with a conditional create, so a
  losing or failed request can never overwrite a winner's document.
- **Delivery.** Contractor delivery happens after that transaction commits. Every attempt is
  recorded with the exact document version and one of three statuses:
  - `SENT`: accepted by the mail provider. This is not proof that it reached the mailbox.
  - `FAILED`: the provider rejected it or errored; the reason is recorded.
  - `SUPPRESSED`: outbound email is disabled in this environment, so nothing was sent.

  The email carries a scoped, expiring and revocable application link
  (`/external/work-order-documents/<token>`), no longer a 7-day S3 URL. The link hands out a
  60-second download URL only after authorisation.
- **Variations.** An authorised post-issuance variation, in the same transaction:
  - adjusts the commitment exactly once;
  - records the next document version as `PENDING`;
  - enqueues a durable `ProcessingJob`.

  The job renders the version from its frozen snapshot, retries on failure, marks a permanent
  failure `FAILED` (staff can then use **Retry generation**), and automatically delivers the
  revised version. Resend refuses to send an outdated version while a newer one is pending or
  failed.
- **Cancellation.** Whenever a commitment is outstanding, cancellation requires an explicit
  four-line obligation assessment: work performed, cancellation charges, materials and other
  obligations. Retained amounts stay outstanding on the commitment, flagged for M7 invoice
  matching. Releasing any amount requires `financials.manage` and `financials.approve`.
- **Manual commitments.** Manual commitment writes can no longer bypass the work-order lifecycle
  for maintenance-linked work orders (409). Generic M2 behaviour is kept for work orders with no
  maintenance request.
- **Live acceptance.** It ran under a **mandatory committee approval** policy:
  - budget 50,000, actual 15,000 and existing commitments 10,000, so 25,000 available;
  - issuance creating exactly one 8,000 commitment, leaving 17,000;
  - a committee-approved +2,000 variation, leaving 15,000;
  - a cancellation retaining 3,500 and releasing 6,500;
  - a separate no-obligations cancellation releasing everything.

  Part B has the full run.
- **Frontend.** Additions to the existing Work Order detail, manager request and Edit property
  pages, plus one public contractor page. Stitch MCP was unavailable, so the documented fallback
  was used. See §18.

## 2. Requirements traceability

| Client M6 requirement | Where it is implemented | Evidence |
|---|---|---|
| Distinguish approval from issuance; show outstanding requirements | `WorkOrderIssuanceSection` (Approved/Awaiting approval and Issued/Not issued badges, requirements checklist); `Issuance` stat tile | FE tests "shows the Issue action…", "does not offer issuance before Ready"; screenshots 01–02, r01–r02 |
| Formal work order preview before issuing | `GET /work-orders/:id/issuance/preview` (`previewIssuance`, read-only, same builder as issuance, plus `siteDetails` prefill and the `financialAllocation` checklist); `IssueWorkOrderModal` | BE issuance and governance tests; FE prefill/allocation tests; screenshots r03, r04, r15 |
| Issue action, permission-gated | `POST /work-orders/:id/issuance` (`work_orders.issue`: PROPERTY_MANAGER, org OWNER, ADMIN) | Permission matrix (Part B.3); FE "hides the Issue action without work_orders.issue" |
| Re-validate every mandatory authorisation at issuance | `prepareIssuance` → `assertApprovalAndAcceptanceComplete`, `ContractorEligibilityService.evaluateForWorkOrder`, `getCommercialSummary`; `FOR UPDATE` re-check of status and terms fingerprint | BE "blocks issuing a work order that is not Ready"; reliability test `ISSUANCE_TERMS_CHANGED`; live step 5 |
| Site contact and access instructions captured at issuance | Prefilled from the maintenance request's staff fields, then the property defaults; manager confirmation (`siteDetailsConfirmed`) required; printed exactly as confirmed | Governance tests §20.1; screenshots r04, r15 |
| Formal document, immutable, versioned, downloadable | `WorkOrderIssuanceDocument` (snapshot JSON + unique-key S3 PDF + `pdfSha256`); status `PENDING/GENERATED/FAILED`; `GET …/issuance/documents`, `GET …/issuance/documents/:id/download` (presigned, 300 s) | Reliability tests; PDF unit tests; screenshots r05, r08, r16–r18 |
| New version on material change | Durable `WORK_ORDER_DOCUMENT_GENERATION` job, enqueued in the variation-authorising transaction | Reliability tests §20.4; live step 12 and recovery |
| Contractor delivery status, attempts, resend | `WorkOrderIssuanceDeliveryAttempt` (SENT/FAILED/SUPPRESSED, `documentVersion`); `GET …/delivery-attempts`, `POST …/resend` (refused while a revision is pending or failed) | BE "records SUPPRESSED… and FAILED…"; reliability tests; screenshots r08, r16–r18 |
| Manager-recorded acknowledgement | `POST …/issuance/acknowledgement` (once, after issuance, no future or pre-issuance date) + `WORK_ORDER_ACKNOWLEDGED` activity | BE acknowledgement test; permission matrix; screenshot 09 |
| Automatic commitment at issuance, exact authorised amount, no duplicates | `issueWorkOrder` → `createCommitmentWithinTransaction` (origin `WORK_ORDER_ISSUANCE`); a legacy manual commitment is reconciled with a `LEGACY_RECONCILIATION` event; in-transaction assertion that an OPEN commitment equals the authorised total | BE issuance + governance tests; live step 7 |
| Budget availability reflects commitment | `BudgetAvailabilityService` (unchanged formula), recalculated under `financial_configurations FOR UPDATE` at issuance | Concurrent budget-line test; Part B.4 balances; screenshots r02, r06, r12, r20 |
| Variation pending ≠ committed; approved variation adjusts commitment once | `recordAuthorised` (under the work-order row lock) → `applyAuthorisedAdjustmentWithinTransaction` (idempotent on variation id) | BE idempotency test; reliability duplicate-execution test; live steps 10–11 |
| Cancellation with mandatory reason and obligation assessment | `POST /work-orders/:id/cancel { reason, obligationAssessment }` → `WorkOrderCancellationAssessment`; release needs `financials.manage` + `financials.approve` | Governance tests §20.7; live steps 14–15; screenshots r11–r13, r19–r20 |
| Financial figures gated by `financials.view`, hidden on non-financial properties | `WorkOrderDetailPage` renders budget figures only with `financials.view` and a budget line; API data-isolation tests | FE "shows no budget figures…"; matrix data-isolation test |
| Governing quote frozen after issuance | `QuotesService.assertGoverningQuoteNotIssued` on revise / workflow change / withdraw, re-checked under the work-order lock | BE "refuses to revise…", "freezes the governing quote…"; screenshot 08 |

FIN-015 in `financial-requirements-traceability.md`, and the FIN-015 row of
`financial-management-implementation-plan.md`, are updated to the final M6 state, including the
remediation. Invoice consumption remains open for M7.

## 3. Existing architecture reused

- **`PurchaseCommitmentService` (M2).** Refactored into `*WithinTransaction` methods, so issuance,
  variation authorisation and cancellation share the caller's transaction. Since the remediation,
  the manual M2 write endpoints refuse maintenance-linked work orders and lifecycle-managed
  commitments (409). Their generic mechanics are unchanged for work orders with no maintenance
  request. The M2 tests were moved onto such work orders with unchanged assertions (Part B.9).
- **`BudgetAvailabilityService` (M2).** The formula is unchanged (planned − actual − outstanding).
- **`WorkOrderVariationsService.getCommercialSummary` (M3/M4)** supplies the authorised total for
  both the document and the commitment.
- **`ContractorEligibilityService` (M1/M3)** is re-evaluated at preview and at issuance.
- **Approval checks.** `assertApprovalAndAcceptanceComplete` / `deriveWorkflowResult` (M3/M12) are
  used as is. The approval policy's `overBudgetRequiresCommittee` (M3) is applied at issuance.
- **Document generation.** pdf-lib generation follows the pattern of `quoteAcceptanceDocument.ts`.
  `lib/s3.ts` gained `putObjectBytes` (now with an `If-None-Match: *` conditional create) and
  `deleteObjectBestEffort`.
- **Durable jobs.** The existing `ProcessingJob` runner (`onboarding/processing/job-runner.ts`,
  also used by quote extraction) runs document generation. `enqueueJob` now accepts a transaction
  client. No Redis, SQS or new infrastructure was added.
- **External access.** `lib/tokens.ts` hash-only token patterns and the committee external-route
  posture (rate limits, uniform 404) are reused for contractor document links.
- **Notifications and audit.** `emailService` and `isEmailSendSuppressed` are reused for delivery.
  `recordActivity`, `notifyUser` and `notifyOrgStaff` are reused for the audit and notification
  trail.
- **Frontend.**
  - Components: `Card`, `Badge`, `Button`, `FormModal`, `Input`, `Textarea`, `Label`, `StatTile`.
  - `BudgetAvailabilityFigures` was extracted from `FinancialAllocationSection` and reused.
  - `PurchaseCommitmentPanel` and `CommercialSummarySection` were kept.
  - `ExternalPageShell` was extracted from the committee external page and reused for the
    contractor page.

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
- **Committee gate.** A work order whose governing quote still awaits mandatory committee approval
  stays `DRAFT`. Issuance (and preview) is refused by the status gate with 409 `CONFLICT` ("…must be
  Ready first"); see design §20.11.
- New `WorkOrder` fields: `issuedAt`, `issuedByUserId`, `issuedDocumentVersion`, `acknowledgedAt`,
  `acknowledgedMethod`, `acknowledgedByUserId`, `cancellationReason`, `cancelledAt`,
  `cancelledByUserId`, `siteContactName`, `siteAccessInstructions`.
- **Remediation fields elsewhere:**
  - `MaintenanceRequest.siteContactName` and `siteAccessInstructions` (staff-entered);
  - `Property.defaultSiteContactName` and `defaultSiteAccessInstructions`.
- **Active-status lists.** Lists that track active work orders now include `ISSUED`:
  - the maintenance-request rejection guard, so an issued job's open commitment cannot be swept
    away;
  - the dashboard and back-office stats;
  - the AI tools;
  - the attention engine ("contractor no longer eligible");
  - data-explorer metadata;
  - frontend: `ACTIVE_STATUSES`, the dashboard metric link, `canReject` and the resident label
    ("Work being arranged").

## 5. Authorisation and governance

- **`work_orders.issue`** is a narrower capability than `work_orders.manage`. By default only
  `PROPERTY_MANAGER` (property role) and the organisation roles `OWNER` and `ADMIN` hold it. It
  gates:
  - preview, issue, resend and acknowledgement;
  - delivery attempts and access links;
  - retry-generation;
  - the property's site defaults.

  The documents list and download need only `work_orders.view`.
- **The two "owners".** Organisation `OWNER` (`OrgRole.OWNER`, the management business's account)
  is distinct from lot owner (`PropertyRole.OWNER`). A lot owner, resident, committee member or
  facility manager never receives issuance authority by default. The permission matrix (Part B.3)
  asserts this on the real routes.
- **Cancellation authority.**
  - Cancelling needs `work_orders.manage`.
  - Cancelling an issued or committed work order also needs `work_orders.issue`, so a facility
    manager cannot cancel it.
  - Any commitment release needs `financials.manage` **and** `financials.approve`.
  - Without those, a manager can still cancel with full retention.
- **Issuance never trusts the stored `READY` status.** It re-derives the approval and acceptance
  result from the governing quote and re-checks contractor compliance, because credentials can
  expire after assignment. Under `FOR UPDATE`, it re-reads the status and the terms fingerprint:
  quote id and `updatedAt`, the approved variation set and the authorised total.
- **Budget control.** In `RESTRICT` mode, a commitment that would overspend needs both an override
  reason **and** `financials.approve`. A reason alone gets 403 and nothing is written. The scheme
  policy's `overBudgetRequiresCommittee` (default true) additionally requires an approved committee
  request, whatever override is supplied. Availability is recalculated inside the
  `financial_configurations FOR UPDATE` lock in the issuance transaction, so stale preview figures
  are never used.

## 6. Formal document

- **Contents:**
  - the work order and job references, issuing organisation, property and address, lot/location
    and contractor;
  - the governing quote, as a contractor-facing label: quotation number and date when recorded,
    otherwise the date received, plus "original" or "revision N". It is never the internal id;
  - issuance date and authorising user, scope, inclusions and exclusions;
  - commercial summary: quotation excl. GST, quotation GST, an "Approved variations" line when
    non-zero, and the total authorised;
  - the manager-confirmed site contact and access, commencement and completion dates, warranty,
    the property's configured default conditions (`FinancialConfiguration.defaultWorkOrderConditions`,
    never hard-coded), and supporting document names.

  It contains no budget figures and no committee material. The snapshot uses a contractor-facing
  key allowlist, and this is tested.
- **Storage.** Each version is a new row whose JSON snapshot is exactly the object the PDF was
  rendered from. The PDF is stored at `work-order-issuance/<org>/<workOrder>/v<N>-<uuid>.pdf` with
  `If-None-Match: *`, and `pdfSha256`/`pdfSizeBytes` are recorded. Versions are never modified.
  Pre-remediation versions keep the old `v<N>.pdf` key and a null hash.
- **Re-versioning.** An authorised post-issuance variation records version N+1 as `PENDING` inside
  its transaction. The durable job renders it and delivers it automatically (§10). Site details,
  dates and conditions carry forward from version N.
- Long values wrap within the margin. Unit tests check that the PDF is valid and single-page, and
  that re-rendering the stored snapshot reproduces the recorded hash.

## 7. Delivery

- **Automatic attempts.** Delivery is attempted automatically after issuance and after each
  revised version is generated. The email carries the application link
  `${FRONTEND_URL}/external/work-order-documents/<token>`. The token is single-version, 30-day,
  revocable and stored hash-only. The email never contains an S3 URL or the raw bytes.
- **Attempt records.** Each attempt is a `WorkOrderIssuanceDeliveryAttempt` row recording the
  recipient, time, status, failure reason, document version, and who triggered it (null for
  automatic sends).
- **SUPPRESSED.** When `EMAIL_SEND_DISABLED` or `NODE_ENV=test` is in force, the attempt is recorded
  as `SUPPRESSED`, and the UI shows "Not sent (email disabled in this environment)". A real accept
  is labelled "Sent", never "Delivered".
- **Corrected dev rows.** The three synthetic dev orgs created before the SUPPRESSED fix had their
  attempts recorded as `SENT`. Those three rows were corrected to `SUPPRESSED` in the dev database.
- **No real email was sent at any point in this milestone, including the remediation.**
- **Resend.** `POST …/resend` sends the current (latest generated) version again and inserts a new
  attempt row. It refuses with 409 `REVISED_DOCUMENT_PENDING` or `REVISED_DOCUMENT_FAILED` while a
  newer version is not yet generated. It never creates a work order, document or commitment.

## 8. Commitment integration

- **When issuance creates a commitment.** Issuance creates exactly one commitment (origin
  `WORK_ORDER_ISSUANCE`) when the work order is **financially managed** and its authorised total is
  greater than 0. Financially managed means the property's `FinancialConfiguration.status` is
  `ACTIVE`, M2's own applicability test. For such a job the allocation must be complete: fund,
  expense account, budget line (when an approved budget covers the date), matching currency, and
  an open accounting period. Otherwise issuance returns 422 listing each missing item. General
  property work and zero-cost jobs are issued without a commitment, as before.
- **Legacy manual commitments.** A `MANUAL` commitment created before the remediation, on a
  not-yet-issued maintenance-linked work order, is reconciled at issuance. The `ADJUSTED` event has
  `sourceType = 'LEGACY_RECONCILIATION'`, and `origin` stays `MANUAL`. New manual creation on a
  maintenance-linked work order is refused (409), as are manual adjust, consume, release and cancel
  on lifecycle-managed commitments.
- **Retries.** A retried issuance gets 409 and creates no second commitment or document. This rests
  on schema uniqueness plus the locked re-check.

## 9. Budget availability

- Available = approved budget − actual (posted GL) − outstanding commitments. Commitments never post
  journals, so actual expenditure is unchanged by issuance (live: 15,000 throughout).
- The issue preview shows the current available figure, the proposed commitment (or the commitment
  change when one already exists) and the projected available figure, computed in integer cents.
  The Budget position card shows the four figures. Both appear only with `financials.view` and a
  budget line.
- The preview is advisory. The binding check runs inside the issuance transaction under the
  financial lock (tested with two concurrent issuances on one budget line, Part B.2).

## 10. Variations

- A pending variation does not change the authorised total, the commitment, availability or the
  document (live step 10; screenshot r07).
- **On authorisation.** Any of the four paths (NONE approve, APPROVAL_ONLY approve, committee
  decision, WaslSign callback) does the following inside the authorising transaction, under the
  work-order row lock:
  - adjusts an issued work order's commitment by the variation amount. This is idempotent on
    `(commitment, VARIATION, variation.id)`;
  - inserts document version N+1 as `PENDING` with its frozen snapshot;
  - enqueues `WORK_ORDER_DOCUMENT_GENERATION` (idempotency key `wo-doc:<docId>`, 3 attempts).
- **The job.**
  - It renders the version, stores it under a new unique key and marks it `GENERATED`, but only if
    it is still `PENDING`.
  - It delivers the version automatically if it is still the latest version and the work order is
    not cancelled.
  - On permanent failure it marks the version `FAILED` with the error, records activity and
    notifies staff.
  - Staff recover with `POST …/issuance/documents/:documentId/retry-generation`.
- **Frontend.** The variation hooks invalidate the commitment, work-order, maintenance-request and
  issuance queries. The issuance section polls while a version is pending.

## 11. Cancellation and release

- **Request body.** `POST /work-orders/:id/cancel` requires `{ reason, obligationAssessment? }`.
  The reason is always mandatory (422 without it).
- **When the assessment is required.** The assessment is required whenever the work order has an
  `OPEN` commitment with outstanding > 0 (422 `OBLIGATION_ASSESSMENT_REQUIRED` without it). When
  nothing is outstanding it is refused, so no phantom assessment is ever recorded.
- **What it contains:**
  - work performed, cancellation charges and materials, each with optional notes;
  - other obligations, with a description required when the amount is above 0;
  - assessment notes;
  - an optional `expectedReleaseAmount`, used as an optimistic-concurrency check.
- **Amounts.**
  - Retained = the sum of the four lines, and must be ≤ outstanding.
  - Release = outstanding − retained, computed by the server.
  - "No obligations" is an explicit all-zero assessment, never an omitted field.
  - `consumedAmount = 0` is no longer treated as proof that nothing is owed.
- **Persistence.** The assessment is persisted immutably as `WorkOrderCancellationAssessment`. A
  release is a `RELEASED` commitment event with `sourceType WORK_ORDER_CANCELLATION` and
  `sourceId` = the assessment id. A retained amount stays outstanding on the `OPEN` commitment,
  with `retainedForInvoiceMatching = true` for M7.
- **Concurrency.** The status is re-checked under `FOR UPDATE`, so a second cancellation gets 409.
  All of the work order's contractor links are revoked in the same transaction.
- **History.** The work order keeps its full history: it is never deleted, and the documents and
  attempts are retained.
- **UI.**
  - The cancel modal shows outstanding, retained and "to be released" (in integer cents) before
    confirm, and requires an explicit choice between assessing obligations and "No obligations
    remain".
  - A manager without `financials.approve` can only retain in full.
  - The recorded assessment is shown read-only on an assessment card (`financials.view`).
  - After cancellation the issuance badge reads "Cancelled after issuance", and Resend and
    "+ Record variation" are hidden.

## 12. Transactions and concurrency

- **Issuance.** The document input is frozen, rendered and uploaded to a unique key before the
  transaction. Inside the transaction:
  - `SELECT … FOR UPDATE` on the work order;
  - status and terms-fingerprint re-check;
  - allocation re-check;
  - status and fields update;
  - document row;
  - commitment create or reconcile under the financial lock;
  - the assertion that the commitment exists;
  - activity.

  Any failure leaves no partial issuance and best-effort deletes the request's own uploaded object.
  A failed delete is logged with the key.
- **The other side of the lock.** Quote revision, withdrawal and workflow change (except the
  SIGNATURE_ONLY start, see §18), and variation authorisation, take the same work-order row lock.
  Each side sees the other's committed result.
- **Regeneration.** Regeneration is a durable job. Guarded state transitions and the delivery
  claim make duplicate executions harmless.
- **Outside the transaction.** Delivery and object storage run outside the database transaction by
  design, because S3 and email are not transactional. Unique keys and the conditional create
  protect storage without relying on database uniqueness.
- **Commitment writes** use M2's `financial_configurations FOR UPDATE` lock and idempotency keys.

## 13. Security and permissions

- **Route checks.** Every staff route checks capability and organisation ownership. Staff download
  URLs are presigned for 300 seconds. Contractor links yield a 60-second URL only after token
  authorisation.
- **Contractor links.** They are scoped to organisation, work order, contractor and one document
  version. They expire after 30 days and are revoked on cancellation, on contractor change, or by
  staff. Every failure gets a uniform 404. Rate limits are 30 per 15 min per IP, plus 20 downloads
  per hour per link. Each access is audited (activity, `accessCount`, `lastAccessedAt`).
- **The nine-persona matrix** (Part B.3) tests the backend routes directly, not button visibility.
- **Data isolation.**
  - Users without `financials.view` receive no budget-line, fund or availability figures through
    the work-order APIs.
  - Site-detail fields are hidden from callers without `work_orders.view`. Property site defaults
    need `work_orders.issue`.
  - The contractor PDF and snapshot carry no budget figures or committee material.
- **Freeze rule.** It closes a governance gap found during the first browser walkthrough: before
  the fix, `PATCH /quotes/:id/workflow-mode` on the governing quote of an issued work order was
  still accepted.
- **OpenAPI** documents every new route, including the public contractor routes, the site
  defaults, the cancellation assessment, and the retry-generation and access-token routes. The
  route-coverage test enforces this. The machine-readable `error.code` values are listed in design
  §20.10, not in the OpenAPI schemas.

## 14. Frontend

- These are additions to existing pages; the only new page is the public contractor page:
  - **Work Order detail.**
    - An Issuance stat tile.
    - The cancelled date and reason in Details.
    - A **Formal issuance** card: status badges, requirements, Preview & issue, issued details,
      document version states (Current / Current — revised version N pending or failed /
      Superseded / Generating… / Generation failed + Retry generation), polling while pending,
      download and resend disabled while a revision is pending or failed, contractor delivery
      history per attempt (version, link state, opened count, revoke all or one link) and
      acknowledgement.
    - A **Budget position** card.
    - The commitment panel with origin and lifecycle-managed note. The manual create form is
      removed.
    - The cancellation **assessment card**.
  - **Issue modal.** Server preview, compliance badge, budget impact, the allocation checklist
    (blocks when incomplete), site contact and access prefilled with their source, a required
    confirmation checkbox with the no-codes/passwords warning, dates, conditions, override reason,
    and messages driven by error codes.
  - **Cancel modal.** The obligation assessment described in §11. Cancel is gated on
    `hasPurchaseCommitment` and `work_orders.issue` where required.
  - **Manager request page:** a site-details card (staff only).
  - **Edit property:** a work-order site-defaults card (`work_orders.issue`).
  - **Public contractor page** `/external/work-order-documents/:token`: work order and version
    details, Open document (60-second URL), a superseded notice, and the uniform "cannot be opened"
    state.
- `work_orders.issue` is in the frontend `Capability` type and the role-permission labels.
- Tests: `test/work-order-detail.test.tsx`, `test/purchase-commitment-panel.test.tsx`,
  `test/manager-request-detail.test.tsx`, `test/work-order-site-defaults.test.tsx` and
  `test/external-work-order-document.test.tsx`. The frontend suite is **67 files / 428 tests**,
  up from 65 / 383 at the M6 baseline `c3137f2`.

## 15. Browser validation (screenshots)

The final browser evidence is the remediation set **r01–r20** in Part B.7.

The earlier screenshots **01–19** below were taken during the first M6 pass, **before the
remediation**. They remain as historical evidence of that pass. Where they disagree with Part B,
Part B is current. For example, they show:
- no site-detail source or confirmation;
- the free-form release field;
- no version states;
- the old delivery label in 05 and 09;
- the internal quote id in 16.

Setup: real Chrome on `http://localhost:5174`, backend `:4201`. Each user signed in through the
real login form as a synthetic owner of a fresh org (budget 50,000; actual 15,000; an unrelated
10,000 commitment; available 25,000). Files are in `docs/architecture/m6-screenshots/`.

| # | File | Shows |
|---|---|---|
| 01 | `01-work-order-before-issuance.jpg` | Ready work order, Issuance tile "Not issued", no commitment |
| 02 | `02-formal-issuance-card-and-budget-25000.jpg` | Requirements met, "Preview & issue work order", Budget position: available 25,000 |
| 03 | `03-issue-preview-budget-impact.jpg` | Formal preview, contractor Eligible, budget impact 25,000 → 8,000 → 17,000 |
| 04 | `04-issue-preview-site-contact-access.jpg` | Site contact and access instructions entered (pre-remediation: no prefill or confirmation) |
| 05 | `05-issued-document-delivery-budget-17000.jpg` | Issued, document v1, delivery record, available 17,000. **Taken before the SUPPRESSED fix: its "Delivered" badge is superseded by 19** |
| 06 | `06-issued-header-status.jpg` | Status Issued, Issuance tile with date |
| 07 | `07-commitment-8000-after-issuance.jpg` | Purchase commitment OPEN 8,000 created by issuance |
| 08 | `08-quote-terms-frozen.jpg` | Quote picker and Revise replaced by the frozen-terms note |
| 09 | `09-acknowledgement-recorded.jpg` | Acknowledgement recorded (same pre-fix delivery label as 05) |
| 10 | `10-variation-pending-not-counted.jpg` | +2,000 pending; authorised total still 8,000 |
| 11 | `11-variation-approved-authorised-10000.jpg` | Variation approved; authorised 10,000 |
| 12 | `12-cancel-reason-required.jpg` | Empty reason blocked: "A reason is required." |
| 13 | `13-cancel-with-release-10000.jpg` | Pre-remediation free-form release 10,000 (replaced by the obligation assessment, r11/r19) |
| 14 | `14-cancelled-with-reason.jpg` | Cancelled, with date and reason in Details |
| 15 | `15-after-cancel-commitment-closed-budget-25000.jpg` | Commitment Closed (released 10,000), available back to 25,000 |
| 16 | `16-issued-document-v1-pdf.jpg` | The real v1 PDF (generated before the quote-label/wrap fix) |
| 17 | `17-document-versions-v1-v2-after-variation.jpg` | Version 2 (Current) and Version 1 after a post-issuance variation (pre-remediation: no states) |
| 18 | `18-issued-document-v2-pdf-revised-total.jpg` | v2 PDF: readable quote label, approved variations 2,000, total 10,000 |
| 19 | `19-delivery-suppressed-not-sent-resend.jpg` | "Not sent (email disabled in this environment)" for the automatic send and a manual resend |

The synthetic orgs remain in the dev DB: "M6 Browser Validation Org", "M6 Acceptance Org" and "M6
Remediation Acceptance Org", like the M5 validation org. None was cascade-deleted.

## 16. Financial acceptance scenario and balances

The final acceptance is the remediation's 15-step journey under a **mandatory committee approval**
policy (Part B.4). The original M6 run below used a NONE workflow. It is kept as evidence of the
first pass.

`m6-acceptance-scenario.mjs` (session scratchpad) ran the client's original 18 steps against the
live dev API (org `cmy6up1e2000aupq6kj9pjoum`, WO-3E9JKV), and every step passed:

| Step | Check | Result |
|---|---|---|
| Baseline | planned 50,000 / actual 15,000 / committed 10,000 | available **25,000.00** |
| 1–3 | job allocated, 8,000 quote, NONE workflow, Ready | ✓ |
| 4 | before issuance, no commitment for this WO | available 25,000.00 |
| 5 | preview: total 8,000, eligible, nothing written | ✓ |
| 6–7 | issued; exactly one commitment, 8,000.00, OPEN | ✓ |
| 8 | available | **17,000.00** |
| 9 | actual unchanged (commitments never post) | 15,000.00 |
| 10 | document v1; one delivery attempt, **SUPPRESSED** | ✓ |
| 11 | retry issuance → 409, same commitment id | ✓ |
| 12–13 | +2,000 variation pending → commitment still 8,000.00 | ✓ |
| 14–15 | approved → commitment **10,000.00**; document versions [2, 1] | ✓ |
| 16 | available | **15,000.00** |
| 17 | cancel with reason, release 10,000 (pre-remediation free-form release) | outstanding 0.00 |
| 18 | available | **25,000.00** |

## 17. Regression results

Full-suite results are reported separately from isolated reruns.

**Final (with the remediation, uncommitted working trees at the time, 2026-12-28):**

- **Backend:**
  - `npx tsc --noEmit`, eslint and `npm run build` are clean.
  - **Full run 1:** 98 files; **1,405 passed, 5 failed, 1 skipped (1,411)**. All 5 failures were
    in fixture setup helpers (`addFund` / `createAccount` / `createRound` / `approveBudget`):
    - `financial-reminder-delivery` (2);
    - `financial-reports` (2);
    - `quote-extraction` (1).

    None of these files is touched by the remediation.
  - **Isolated reruns:** `financial-reminder-delivery` 40/40, `financial-reports` 24/24,
    `quote-extraction` 12/12. This is the known cross-file connection-pool flake
    (`test-infrastructure-connection-pool-debt.md`).
  - **Targeted remediation run** (coordinator, one process): reliability 13 + permission matrix 9 +
    issuance 11 + governance 18 + PDF unit 2 = **53/53**.
- **Frontend:**
  - `npx tsc -b` and `npx eslint . --quiet` are clean.
  - `npx vitest run`: **67 files / 428 passed**.
  - `npm run build`: OK, with the existing >500 kB chunk warning.

Part B.8 has the phase-level runs.

**First M6 pass (before the remediation), for the record:**

- **Backend:**
  - Full run 1: 95 files; 1,348 passed, 16 failed, 1 skipped (1,365).
    - 2 failures were real: a test-harness gap, where the global email mock lacked
      `isEmailSendSuppressed`. It was fixed.
    - The other 14 passed in isolation.
  - Full run 2: 1,360 passed, 4 failed, 1 skipped. All 4 were in files untouched by M6, and all
    passed in isolation (24/24, 18/18, 60/60).
- **Frontend:** 65 files / 383 passed. `tsc -b`, eslint and build were clean. The first
  `npm run build` caught two type errors that `tsc --noEmit -p .` misses, so `tsc -b` is now the
  check used.

## 18. Known limitations and client confirmations

**Client decisions now implemented.** These replace the first-pass judgment calls in design §17;
see design §20.1:

1. **Revised-document delivery.** After an authorised variation and successful regeneration, the
   revised document is delivered automatically through the durable job. Manual resend is kept.
2. **Obligations before release.** Cancellation with an outstanding commitment requires an explicit
   four-line obligation assessment. Release = outstanding − retained, and any release needs
   `financials.manage` + `financials.approve`.
3. **Issuance authority.** Default grants are limited to `PROPERTY_MANAGER`, organisation `OWNER`
   and `ADMIN`. Lot owners, residents, committee members and facility managers get no issuance
   authority from ownership or committee membership.
4. **Site details.** They are prefilled from the maintenance request's staff-entered site fields,
   then the property defaults, else left empty. The source is shown, manager confirmation is
   required, and the resident reporter's personal contact details are never used. The modal warns
   against codes and passwords.

**Remaining limitations and items for client confirmation:**

- **Stitch design pass (§11 item):** needed for the Formal issuance and Budget position cards, the
  new public contractor page, and the new cards (assessment, site details, site defaults). Stitch
  MCP was unavailable in both M6 sessions; the documented fallback was used.
- **Email bounce and mailbox-delivery webhooks (§11 item):** not wired. "Sent" means provider
  acceptance.
- **Organisation deletion (§11 item):** not implemented. Synthetic orgs are left in place.
- **Broader platform-wide security audit (§11 item):** out of M6 scope.
- **Residual crash window:** if the process dies after a version is claimed for automatic delivery
  but before the email is sent, that version has no delivery attempt. This is visible in the
  history, and the manager resends.
- **Pre-remediation documents** keep `pdfSha256 = null` and their old `v<N>.pdf` keys. Nothing is
  backfilled or fabricated.
- **Superseded links are not revoked.** A link for version N keeps opening version N after a
  revision (flagged `superseded: true`), because the contractor was legitimately sent it. Staff can
  revoke it manually. Please confirm.
- **Lot owners can read the cancellation assessment.** `PropertyRole.OWNER` holds `financials.view`
  by default since M2. Please confirm, or remove the default grant.
- **Site access information has no OTP** or additional verification on the contractor link in M6.
  The manager confirms the content, and codes and passwords are warned against. Please confirm.
- **Cancel modal UX:**
  - there is no "retain all" shortcut;
  - a blank obligation line shows "—" for retained/release until every line is explicitly entered.
    The placeholder reads "0.00", so a hint is needed.
- **RELEASED events** are shown as negative amounts ("AUD -6,500.00"), the existing M2 convention.
- **Committee pack wording:** the variation pack's "available … committed elsewhere" figure
  deliberately excludes the work order's own commitment. It can be misread as current availability.
- **SIGNATURE_ONLY branch:** the WaslSign start does not take the work-order lock, because it makes
  an external call first. The issuance-side terms fingerprint (quote `updatedAt`) still catches a
  concurrent change.
- **No committee-specific refusal code:** issuance before committee approval returns generic 409
  `CONFLICT` from the Ready gate. A dedicated code can be added on request.
- **S3 cleanup verification:** the IAM identity cannot list the bucket, and HeadObject/GetObject
  return 403 whether or not an object exists. Deletion is therefore evidenced by the `aws s3 rm`
  results and the switch from 200 to 403 on presigned GETs, not by a listing. For the same reason,
  an orphan sweep starts from the logs and the DB (design §20.3).
- **Dev-only link capture:** with email suppressed and `NODE_ENV=development`, contractor links are
  written to the backend log. Any hosted environment running `NODE_ENV=development` would log live
  links, so **hosted environments must not run `NODE_ENV=development`**. The same gate keeps the
  storage fault-injection switch dev-only.
- **Quote status display (pre-existing, M3/M12):** a quote whose NONE workflow is satisfied by
  policy but never explicitly approved still shows "Submitted". This is unchanged.

## 19. M7 readiness

- **What M7 (invoice matching and close-out) builds on:**
  - the single per-work-order commitment (`origin`, lifecycle-managed), with `consumedAmount` ready
    to be driven by matched invoices. Manual `consume` on lifecycle-managed commitments is refused
    and names M7 invoice matching. M7 should add a transaction-composable consume path;
  - the authorised total, from the commercial summary;
  - the frozen governing quote;
  - the versioned issuance documents with content hashes, which are the contractual reference for
    the invoice;
  - `WorkOrderCancellationAssessment` rows with `retainedForInvoiceMatching = true`: the retained,
    still-outstanding amounts M7 must match or release.
- **Open items for M7:**
  - invoice-to-work-order linkage;
  - matching invoices against retained cancellation amounts;
  - close-out releasing any residual commitment.

---

# Part B — Final remediation (client "M6 — Final Governance, Reliability and Acceptance Closure")

## B.1 What changed, per client section

| Client § | Decision | Implementation | Evidence |
|---|---|---|---|
| §1 Client decisions | Auto-deliver revised documents; keep resend. Assess obligations before release. Issuance only for PM, org owner and admin. Prefill site details (request, then property defaults), require confirmation, disclose no confidential resident data or credentials. | Durable job auto-delivers (§10). `work_orders.issue` defaults unchanged, plus `work_orders.issue` required to cancel an issued or committed WO. New staff-only `MaintenanceRequest.siteContactName/siteAccessInstructions` and `Property.defaultSite*` (behind `work_orders.issue`). Preview `siteDetails` with per-field `source`. `siteDetailsConfirmed: true` required (422 `SITE_DETAILS_CONFIRMATION_REQUIRED`). Reporter's personal contact never used. | Governance tests §20.1 (authority, prefill, hiding); matrix; FE prefill/confirmation tests; r04, r15 |
| §2 Manual commitment governance | Classify commitments; block lifecycle bypass; keep generic M2; controlled legacy path; no deletion or fabrication. | `PurchaseCommitment.origin` (`MANUAL` backfilled for every existing row; `WORK_ORDER_ISSUANCE` from now on). Lifecycle-managed = maintenance-linked WO or issuance origin. Manual create on a maintenance-linked WO → 409. Adjust/consume/release/cancel on lifecycle-managed → 409 `COMMITMENT_LIFECYCLE_MANAGED`, naming the legitimate path. Legacy reconciliation event `LEGACY_RECONCILIATION`. Read-only `npm run commitments:assess-legacy`. Dev count: **10** legacy MANUAL commitments, all in synthetic orgs (READY 5, CANCELLED 3, ISSUED 1, DRAFT 1). Every API-creatable WO is maintenance-linked, so the manual write endpoints now serve only null-maintenance rows. | `purchase-commitments.test.ts` governance block; issuance legacy test; live step 3 (manual 201 on a non-maintenance WO) and step 7 (409s) |
| §3 Issuance and document concurrency | Unique immutable keys + conditional create; snapshot = PDF input; terms re-check under the lock; cleanup on failure. | `v<N>-<uuid>.pdf` + `If-None-Match: *`. `pdfSha256`/size stored. Deterministic render from the normalised snapshot. Terms fingerprint re-checked after `FOR UPDATE` (409 `ISSUANCE_TERMS_CHANGED`). Quote revise/withdraw/workflow and `recordAuthorised` take the same lock. `deleteObjectBestEffort` on every post-upload failure. Orphan sweep procedure documented. | Reliability tests (B.2); PDF unit test |
| §4 Durable regeneration and delivery | Reuse the `ProcessingJob` runner; PENDING version in the authorising transaction; retry; FAILED + recovery; auto-deliver; record the version per attempt. | `WorkOrderIssuanceDocument.status`, `generationError`, `generationRetryCount`, `autoDeliveryClaimedAt`. `WORK_ORDER_DOCUMENT_GENERATION` (3 attempts) registered in the live runner. Retry endpoint. Current/pending/failed API. Resend guard. `documentVersion` on attempts. | Reliability tests (B.2); live step 12; recovery (B.5); r08, r16–r18 |
| §5 Financial allocation enforcement | Applicability from configuration; fund, GL, budget line, currency, period; preserve non-financial and zero-cost work. | `FinancialConfiguration.status = ACTIVE` decides applicability. 422 `FINANCIAL_ALLOCATION_INCOMPLETE` with `details.missing[]`, shown in preview. M2's no-approved-budget allocation kept (override rule). In-transaction assertion that the OPEN commitment equals the authorised total. | Governance tests §20.5; FE allocation checklist tests; r03 |
| §6 Budget override authority | A reason alone is not enough; apply permissions and scheme policy; recalculate under the lock; concurrent test. | `financials.approve` + reason required (403 `BUDGET_OVERRIDE_REQUIRES_APPROVAL` otherwise, nothing written). Scheme `overBudgetRequiresCommittee` applied at issuance (409 `OVER_BUDGET_REQUIRES_COMMITTEE`). Availability computed under `financial_configurations FOR UPDATE`. No per-user monetary limit exists; documented. | Governance tests §20.6, including the concurrent budget-line test |
| §7 Cancellation and obligations | Explicit assessment of work, charges, materials and other obligations; retain/release; extra authority; M7-ready. | `obligationAssessment` replaces `releaseCommitmentAmount`. Immutable `WorkOrderCancellationAssessment`. `RELEASED` event sourced to the assessment. Retained stays outstanding (`retainedForInvoiceMatching`). Release needs `financials.manage` + `financials.approve`. `GET …/cancellation-assessment` (`financials.view`). | Governance tests §20.7; live steps 14–15; r11–r13, r19–r20 |
| §8 Contractor document access | Scoped, expiring, revocable app link; short-lived S3 URL only after authorisation; isolation; historical access; policy documented. | `WorkOrderDocumentAccessToken` (hash only, one version, 30 days, revocable, audited). Public `GET/POST /api/v1/work-order-documents/:token` → 60 s URL. Uniform 404. Rate limits. Revocation on cancel, contractor change, or by staff. Frontend public page. | Reliability §20.8 tests; matrix external-link test; live external checks; r09, r10, r14 |
| §9 Permissions and data isolation | Nine personas × every operation, on the backend. | `work-order-permission-matrix.test.ts` | B.3 |
| §10 Live acceptance | Committee-required scheme; 15 steps; storage-failure recovery. | Synthetic "M6 Remediation Acceptance Org"; dev fault-injection switch | B.4, B.5 |
| §11 Non-blocking items | Retain in a register. | B.11 | — |
| §12 Validation and closure | Suites, lint, typecheck, builds, docs, local commits. | B.8, §20 | — |

## B.2 Concurrency and reliability test results

All tests below use mocked storage and the real test database. In the coordinator's single-process
targeted run they **all passed** (53/53 including the matrix, issuance and PDF unit files).

| Client test | Test (file) | Outcome |
|---|---|---|
| Two simultaneous issuances with different site instructions | "two simultaneous issuances with different site instructions: exactly one wins, its snapshot and stored PDF carry its instructions, the loser's object is deleted and the winner's never overwritten" (reliability) | Pass |
| Concurrent issuance and quotation revision | "issuance racing a quote revision… 409 `ISSUANCE_TERMS_CHANGED` and delete its object; run truly concurrently, exactly one outcome" (reliability) | Pass |
| Concurrent issuance and variation approval | "issuance racing a variation approval… commitment and latest document always equal the authorised total" (reliability) | Pass |
| Concurrent document regeneration | "two variations authorised at once produce distinct PENDING versions with cumulative snapshots and distinct objects; only the latest is delivered" (reliability) | Pass |
| Failed DB transaction after upload | "deletes the uploaded object and writes nothing — also when the delete itself fails (logged, original error returned)" (reliability) | Pass |
| Snapshot ↔ stored PDF consistency | "the persisted snapshot is exactly what the stored PDF was rendered from (hash, size and re-render match)" (reliability) and "re-rendering the stored JSON reproduces the recorded sha256 and the same text" (PDF unit) | Pass |
| Safe cleanup of unreferenced objects | Covered by the two cleanup tests above, plus the duplicate-execution test (loser deletes its own object) | Pass |
| §4 transient failure → retry → success | "a transient storage failure is retried by the job and then succeeds; while pending, resend is refused and the version cannot be downloaded" | Pass |
| §4 permanent failure → recovery | "a permanent failure marks the version FAILED (resend refused) and retry-generation recovers it: generated and delivered" | Pass |
| §4 no duplicates | "duplicate job execution and duplicate authorisation never duplicate a version, a delivery, a stored object or a commitment adjustment" | Pass |
| §4 superseded not delivered | "a superseded version is generated but never delivered; the latest one is" | Pass |
| §4 all authorisation paths | "all four authorisation paths (NONE, APPROVAL_ONLY, committee decision, WaslSign callback) record the PENDING version and its job inside the authorising transaction" | Pass |
| §6 concurrent issuance on one budget line | "serialises two concurrent issuances on one budget line: each fits alone, together they exceed it — exactly one succeeds despite both previews passing" (governance) | Pass |
| §8 contractor link lifecycle | "emails an application link (never an S3 URL)… 60-second URL for exactly its version, audits access, flags supersession, and dies on revocation…"; "revokes the links when the contractor changes" (reliability) | Pass |

## B.3 Permission matrix

`test/integration/work-order-permission-matrix.test.ts` asserts these exact statuses on the real
routes:
- "PM w/o issue" is a property manager after the organisation removes `work_orders.issue` from
  `PROPERTY_MANAGER`.
- "Other scheme" is a property manager of another property in the same organisation.
- 403 means the capability was refused; 404 means the work order is outside the caller's
  organisation.

| Operation | Org owner | Org admin | Authorised PM | PM w/o issue | Facility mgr | Committee | Lot owner | Resident | Other scheme | Other org |
|---|---|---|---|---|---|---|---|---|---|---|
| Preview | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Issue | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Documents list | 200 | 200 | 200 | 200 | 200 | 200 | 403 | 403 | 403 | 404 |
| Download | 200 | 200 | 200 | 200 | 200 | 200 | 403 | 403 | 403 | 404 |
| Delivery attempts | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Resend | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Access links list / revoke | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Acknowledgement | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Retry-generation | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Site defaults GET / PUT | 200 | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| Cancellation-assessment read | 200 | 200 | 200 | 200 | 403 | 403 | 200 ¹ | 403 | 403 | 404 |
| Cancel issued WO | 200 | 200 | 200 (full retention) | 403 ² | 403 ² | 403 | 403 | 403 | 403 | 404 |
| Commitment release on cancel | 200 | 200 | 403 ³ | 403 | 403 | 403 | 403 | 403 | 403 | 404 |

¹ Lot owners (`PropertyRole.OWNER`) hold `financials.view` by default since M2, so they can read the
assessment. **Client confirmation required**; not changed in M6.
² `CANCELLATION_REQUIRES_ISSUE_AUTHORITY`. A facility manager can still cancel a work order that is
neither issued nor committed.
³ `COMMITMENT_RELEASE_REQUIRES_FINANCIAL_APPROVAL`: the PM lacks `financials.approve`.
For access links, the list is asserted 200 for all three authorised personas. A successful revoke
is asserted for the organisation owner only, and every other persona is refused.

The matrix also covers:
- **External links:** unknown, cross-contractor, cross-organisation, wrong document/version,
  PENDING/FAILED, expired and revoked links all get 404 on both public routes.
- **Data isolation:** for the committee member and facility manager (no `financials.view`), the
  work-order list and detail and the documents list carry no budget-line, fund or availability
  figures, and `GET /purchase-commitments/by-work-order/:id` is 403.
- **Contractor documents:** the snapshot and PDF contain no budget figures and none of the words
  budget, committee or available.

## B.4 Live acceptance (committee-required scheme) and financial balances

Run 2026-12-28, 07:56–08:10 UTC, on the dev stack: backend `:4201` with the job runner, frontend
`:5174`.
- **Data and email.** Dev DB only. `EMAIL_SEND_DISABLED=true`; every delivery attempt was
  `SUPPRESSED`.
- **Org and property.** Org "M6 Remediation Acceptance Org" (`cmy6zhoe5000gup4dv220s5wi`), property
  "Harbour View Strata (M6R)". Financial configuration ACTIVE, RESTRICT, AUD, with an open period
  2026-07-01 to 2027-06-30.
- **Policy.** Up to AUD 5,000 is APPROVAL_ONLY. Above AUD 5,000 it is APPROVAL_ONLY plus
  **mandatory committee** (1 approval) with `overBudgetRequiresCommittee`.
- **Committee decisions** used the authenticated committee-portal decide route, as the committee
  member. The external OTP route was not used, because it emails.

| # | Requirement | Observed |
|---|---|---|
| 1 | Approved budget AUD 50,000 | Budget line planned 50,000.00, approved and activated |
| 2 | Actual AUD 15,000 | Journal 15,000 posted; availability shows actual 15,000.00 |
| 3 | Existing commitments AUD 10,000 | `PCOM-YVULBC` 10,000 via `POST /purchase-commitments` → **201** on a *non-maintenance* WO (origin MANUAL, not lifecycle-managed): generic M2 behaviour kept. Available 25,000.00 |
| 4 | AUD 8,000 governing quote | Direct Work quote 8,000; snapshot `committeeApprovalRequired=true`, 1 approval |
| 5 | Issuance blocked before committee approval | Direct approve → 409; `PATCH status READY` → 409; preview → 409; **`POST issuance` → 409 `CONFLICT` "Cannot issue a work order in Draft status — it must be Ready first."** DB: DRAFT, 0 commitments, 0 documents |
| 6 | Committee approval, no commitment | `decide APPROVE_QUOTE` → 201; WO auto-released to READY; 0 commitments; available 25,000.00 |
| 7 | Issuance creates exactly one 8,000 commitment | Issued in the browser (prefill from the maintenance request, confirmation ticked). One commitment `PCOM-L4B8KM` 8,000, origin `WORK_ORDER_ISSUANCE`, one `CREATED` event. Repeat issuance → 409. Manual adjust and release → **409 `COMMITMENT_LIFECYCLE_MANAGED`** |
| 8 | Available AUD 17,000 | **17,000.00** |
| 9 | AUD 2,000 variation needing approval | `VAR-UDBN2C` +2,000 (revised 10,000, committee band); direct approve → 409; committee request PENDING |
| 10 | No adjustment while pending | Commitment 8,000 (1 event), available 17,000.00, still 1 document |
| 11 | Authorisation → 10,000 | `decide APPROVE_VARIATION` → 201; commitment 10,000; events CREATED 8,000 then ADJUSTED/WORK_ORDER_VARIATION 2,000 |
| 12 | Revised document and recorded delivery | v2 PENDING in the authorising transaction; job SUCCEEDED; v2 GENERATED ≈3.6 s later; auto-delivered: attempt SUPPRESSED, **documentVersion 2**, link ACTIVE; v1 Superseded |
| 13 | Available AUD 15,000 | **15,000.00** |
| 14 | Cancellation retaining obligations | Work performed 2,000 + materials 1,500 (with notes): outstanding 10,000, retained 3,500, **released 6,500**. Assessment row stored; event RELEASED/WORK_ORDER_CANCELLATION −6,500 sourced to it. Commitment stays **OPEN**, outstanding 3,500 (`retainedForInvoiceMatching=true`). Links revoked |
| 15 | No-obligations cancellation | WO2 (3,000, plus a +500 variation, so 3,500): "No obligations remain", an explicit 0/0/0/0 assessment. Released 3,500; commitment `PCOM-MVY8SP` **CLOSED**, outstanding 0. Links revoked |

**Balances (budget line, AUD):**

| Point | Planned | Actual | Outstanding commitments | Available |
|---|---|---|---|---|
| Baseline (unrelated 10,000 manual commitment) | 50,000.00 | 15,000.00 | 10,000.00 | **25,000.00** |
| WO1 committee-approved, Ready, not issued | 50,000.00 | 15,000.00 | 10,000.00 | **25,000.00** |
| WO1 issued (8,000) | 50,000.00 | 15,000.00 | 18,000.00 | **17,000.00** |
| +2,000 variation pending committee | 50,000.00 | 15,000.00 | 18,000.00 | **17,000.00** |
| Variation authorised (10,000) | 50,000.00 | 15,000.00 | 20,000.00 | **15,000.00** |
| WO1 cancelled, retain 3,500 / release 6,500 | 50,000.00 | 15,000.00 | 13,500.00 | **21,500.00** |
| WO2 issued (3,000) | — | — | (16,500) | 18,500 (preview projection, r15; not queried separately) |
| WO2 +500 variation authorised and recovered | 50,000.00 | 15,000.00 | 17,000.00 | **18,000.00** |
| WO2 cancelled, no obligations (release 3,500) | 50,000.00 | 15,000.00 | 13,500.00 | **21,500.00** |

Actual stayed at 15,000, because commitments never post journals. The final 13,500 outstanding is
the unrelated 10,000 plus WO1's retained 3,500.

## B.5 Document recovery behaviour

**Automated tests:** the reliability tests cover transient failure → retry → success, permanent
failure → FAILED → retry-generation → GENERATED + delivered, duplicate execution, and supersession.

**Live run** (dev fault-injection switch `.dev-faults/work-order-document-storage`, design §20.4):
1. WO2 v1 was issued normally. The marker was created, then a +500 variation was approved (200).
   The commitment was adjusted to 3,500 in the same transaction, and v2 was inserted PENDING with
   job `wo-doc:<v2>` enqueued.
2. **Attempts:** 0 → 1 (≈2 s) → 2 (≈8 s) → **3/3 at 12.2 s**, one per 5 s runner tick, with no
   backoff. The job went DEAD_LETTER, and v2 was marked **FAILED** with `generationError`
   "Simulated document storage failure (dev fault injection)". The fault is thrown before the
   upload, so **no S3 objects** were created by failed attempts.
3. **While FAILED:**
   - documents API latest=2, current=1, failed=2;
   - resend → **409 `REVISED_DOCUMENT_FAILED`**;
   - staff download of v2 → 409;
   - only the v1 delivery exists, so no outdated document went out as current;
   - the UI showed "Version 1 is current — revised version 2 failed to generate…", **Retry
     generation**, and resend disabled (r16).
4. **Recovery.** The marker was removed and Retry generation clicked. The UI showed v2
   "Generating…" and resend disabled (r17). Job `wo-doc:<v2>:retry-1` succeeded, and v2 was
   **GENERATED ≈1.5 s after the retry** (`generationRetryCount=1`). It was auto-delivered:
   SUPPRESSED, documentVersion 2, link ACTIVE (r18).
5. **Integrity:** one v2 row and one commitment adjustment (CREATED 3,000, ADJUSTED 500). No
   duplicates.

## B.6 Contractor document access and revocation policy (summary)

Full policy: design §20.8.

- **Link format.** Emails carry `${FRONTEND_URL}/external/work-order-documents/<token>`, never an
  S3 URL.
- **Token.** 32 random bytes, stored only as a SHA-256. Scoped to organisation, work order,
  contractor and **one document version**. One token per delivery attempt; expires after **30
  days**.
- **Public routes.**
  - `GET /api/v1/work-order-documents/:token` returns a non-confidential envelope: no amounts, no
    site details.
  - `POST …/download` returns a **60-second** presigned URL for that version only.
  - Every call re-checks revocation, expiry, org/work order/contractor/document consistency, that
    the work order is not cancelled, and that the document is GENERATED. Every failure gets a
    uniform 404.
  - Rate limits are 30 per 15 min per IP, plus 20 downloads per hour per link.
  - Each access is audited.
- **Revocation.** All of a work order's links are revoked on cancellation and on contractor change,
  in the same transaction. Staff can list and revoke them (all, or one) with `work_orders.issue`.
- **Historical versions.** A version-N link keeps opening version N after a revision, flagged
  superseded; it is not auto-revoked. Staff keep authenticated download of every generated version.
- **Site details.** Manager-confirmed only, with no OTP in M6 (client confirmation).
- **Live checks.**
  - Valid link → 200 envelope; the page rendered (r09). Open document gave a 60 s URL to the v2
    PDF, which has no budget or committee content (r10).
  - Access was recorded: `accessCount` 1 and "opened 1 time" in staff history.
  - A random token and a tampered token both returned 404.
  - After cancellation, GET and download both returned 404, and the page shows "cannot be opened"
    (r14).

## B.7 Browser evidence (remediation screenshots r01–r20)

Real Chrome against the dev stack, in `docs/architecture/m6-screenshots/`. Older screenshots 01–19
(§15) predate the remediation.

None of these screenshots shows a raw contractor token or a usable link. The external page
screenshots (r09, r14) show no address bar. r10 shows only the PDF object's file name. The access
API never returns token values, so the staff pages show only link state. Every link for the
synthetic org was revoked when its work order was cancelled. All four objects have since been
deleted from S3, so even the r10 object no longer exists.

| File | Shows |
|---|---|
| `r01-issuance-blocked-committee-pending.jpg` | WO1 Draft; committee panel "Awaiting decisions, 0 of 1"; Formal issuance "Awaiting approval", Ready requirement outstanding |
| `r02-committee-approved-ready-no-commitment-budget-25000.jpg` | After the committee decision: Approved, requirements met, "Preview & issue", **no commitment**, available 25,000 |
| `r03-issue-preview-allocation-complete-budget-impact.jpg` | Issue modal: contractor Eligible, **Financial allocation Complete**, budget impact 25,000 → 8,000 → 17,000 |
| `r04-issue-preview-site-details-prefilled-source-confirmation.jpg` | Site details **prefilled "From the maintenance request"**, codes/passwords warning, unticked **confirmation**, Issue disabled |
| `r05-issued-v1-delivery-suppressed-link-active-commitment-8000-lifecycle-managed.jpg` | Issued; v1 Current; delivery "Not sent (email disabled)" v1, "Link active"; commitment 8,000, **Created at issuance, lifecycle-managed** |
| `r06-issued-budget-available-17000.jpg` | Budget position: commitments 18,000, **available 17,000** |
| `r07-variation-pending-committee-no-adjustment-8000.jpg` | +2,000 variation pending committee; authorised total and commitment still 8,000 |
| `r08-variation-authorised-10000-v2-generated-auto-delivered-history.jpg` | Variation approved, 10,000; **v2 Current / v1 Superseded**; delivery history v2 and v1; commitment Adjusted (authorised variation) |
| `r09-external-contractor-document-page-valid-v2.jpg` | Public contractor page for v2 (no amounts) |
| `r10-external-link-v2-pdf-no-budget-figures.jpg` | v2 PDF via the 60 s URL: variations 2,000, total 10,000, no budget or committee content |
| `r11-cancel-assessment-modal-retain-3500-release-6500.jpg` | Assessment modal: work 2,000 + materials 1,500; outstanding 10,000 / retained 3,500 / **release 6,500** |
| `r12-cancelled-assessment-card-links-revoked-budget-21500.jpg` | Cancelled; links revoked; available **21,500**; assessment card |
| `r13-commitment-open-retained-3500-released-6500-audit.jpg` | Commitment **Open**, released 6,500, **outstanding 3,500**; audit Created / Adjusted / Released |
| `r14-external-link-revoked-after-cancellation.jpg` | The same contractor link after cancellation: "This document link cannot be opened." |
| `r15-wo2-issue-preview-property-default-prefill.jpg` | WO2 issue modal, site details **"From property defaults"**, 21,500 → 3,000 → 18,500 |
| `r16-storage-failure-generation-failed-retry-resend-blocked.jpg` | Storage failure: banner, v2 **Generation failed**, v1 "Current — revised version 2 failed", **Retry generation**, resend disabled |
| `r17-retry-generation-revised-v2-pending-resend-blocked.jpg` | After Retry: v2 "Generating…", v1 "Current — revised version 2 pending", resend disabled |
| `r18-recovered-v2-generated-auto-delivered-commitment-3500.jpg` | Recovered: v2 Current, automatic SUPPRESSED delivery v2, link active, commitment 3,500 |
| `r19-wo2-no-obligations-cancel-modal-release-3500.jpg` | "No obligations remain": retained 0.00, release 3,500 |
| `r20-wo2-cancelled-no-obligations-commitment-closed-full-release-budget-21500.jpg` | WO2 cancelled; commitment **Closed**, outstanding 0; links revoked; available **21,500**; "No obligations retained" |

## B.8 Regression results (remediation)

**Full suites** (reported separately from isolated reruns):
- **Backend full run 1:** 98 files; **1,405 passed / 5 failed / 1 skipped (1,411)**. The failures
  were all in fixture-setup helpers in `financial-reminder-delivery` (2), `financial-reports` (2)
  and `quote-extraction` (1).
- **Isolated reruns:** 40/40, 24/24 and 12/12. This is the known connection-pool flake, not a
  regression.
- **Frontend:** vitest 67 files / 428 passed.

**Targeted runs:**
- Coordinator: reliability + permission matrix + issuance + governance + PDF unit = **53/53**.
- Phase A agent: 93/93 (4 files) and 180/180 (13 files).
- Phase B agent: 336/338 grouped (23 files). The 2 failures were fixture-setup pool flakes that
  pass alone: `budget-availability` 8/8 and `purchase-commitments` 20/20.

**Static checks:**
- Backend: `tsc --noEmit` clean, eslint clean, `npm run build` OK.
- Frontend: `tsc -b` clean, `eslint . --quiet` clean, `npm run build` OK (existing chunk-size
  warning).

## B.9 Tests intentionally changed

Every changed test is listed below. No assertion was weakened, and every refusal now has an
explicit new test.

**Backend:**
- **`purchase-commitments.test.ts` (M2):** all 15 generic-mechanics tests now use a
  non-maintenance work order (`createGenericWorkOrder`, 19 call sites) instead of an
  API-created, maintenance-linked one. Their assertions are unchanged.
  - The tests cover create, positive amount, duplicate, cross-property, RESTRICT override, WARN,
    no-approved-budget, adjust, over-budget adjust, consume, release, cancel, concurrent create,
    the facility-manager capability, and the committee capability.
  - Reason: the manual endpoints now refuse maintenance-linked work orders by design (§2), and
    non-maintenance work orders are exactly the "legitimate unrelated functionality" they still
    serve.
  - New tests: 409 on create; 409 on adjust/consume/release/cancel, naming each path; issuance
    origin is lifecycle-managed; the manual endpoints still work on non-maintenance work orders;
    the read-only legacy listing.
- **`work-order-issuance.test.ts` (M6):**
  - **Legacy reconciliation:** the legacy commitment is written through the service, because the
    manual endpoint now refuses. The test asserts `LEGACY_RECONCILIATION` and origin MANUAL.
  - **Variation regeneration:** the test runs the durable job and asserts PENDING → GENERATED,
    the unique key `v2-<uuid>.pdf`, and automatic delivery of v2 (previously exactly 1 attempt).
    This reflects the client's decision to auto-deliver.
  - **Cancellation:** `releaseCommitmentAmount` is replaced by an assessment that releases the
    same 3,000.
  - **PM cancel:** now also asserts the 422 without an assessment, the 403 for release without
    `financials.approve`, and that full retention is allowed.
  - **Documents list:** asserts the new `{ documents, currentVersion, … }` shape.
  - **Resend:** asserts the response carries `documentVersion`.
  - **Fixture:** completes the allocation (expense account), which §5 now requires.
- **`work-order-variation-committee.test.ts` (M3):** in "budget impact is evaluated without
  double-counting the work order's own existing commitment", the commitment is created through the
  service path issuance uses, because the manual endpoint refuses maintenance-linked work orders.
  The assertion is unchanged.
- **`contractor-compliance.test.ts`:** issuance bodies send `siteDetailsConfirmed: true`, and the
  S3 mock adds `deleteObjectBestEffort`.
- **`test/helpers/db.ts`:** `resetDb` deletes the two new tables in foreign-key order.

**Frontend:**
- **`purchase-commitment-panel.test.tsx`:** the M2 tests "tells a manager to allocate the request
  first…" and "lets an authorised manager create a commitment…" are replaced. The panel now offers
  no manual create on a maintenance-linked work order, because the API refuses it. New tests cover
  hiding manual actions on lifecycle-managed commitments.
- **`work-order-detail.test.tsx`:** the M6 tests "offers no commitment release without
  financials.manage" and "release capped at the outstanding amount" are replaced by the
  obligation-assessment tests: explicit choice, all-zero, integer-cent computation, no release
  without `financials.approve`, a stale-amount refusal, and no assessment when nothing is
  outstanding.

## B.10 Remaining limitations and client confirmations

See §18; it is the single list.

## B.11 Deferred / M8 register

The repository has no general technical-debt or M8 acceptance register. The only standing register
is the test-infrastructure entry `test-infrastructure-connection-pool-debt.md`, which has been
updated with the remediation run. The client's §11 non-blocking items are therefore recorded here,
for M8 acceptance:

| Item | Status | Notes |
|---|---|---|
| Stitch design refinement: Formal issuance and Budget position cards | Deferred (M8) | Also: the public contractor document page, the assessment card, the site-details and site-defaults cards, and cancel-modal hints ("retain all", blank-line "—") |
| Email bounce and mailbox-delivery webhooks | Deferred (M8) | "Sent" = provider acceptance only |
| Organisation deletion | Deferred (M8) | Synthetic dev orgs left in place, never cascade-deleted |
| Broader platform-wide security audit | Deferred (M8) | Include the hosted-environment `NODE_ENV` rule (dev link capture and fault injection) |
| Backend test connection-pool flake | Open (tech debt) | `test-infrastructure-connection-pool-debt.md` |

## B.12 S3 usage and synthetic data

- **Uploads.** Four real uploads were made during live acceptance: issuance and regeneration for
  each of WO1 and WO2. Failed attempts uploaded nothing. All four were deleted by exact key
  (`aws s3 rm`, each returned "delete:"). After deletion, the app's presigned GETs return 403,
  because the IAM identity lacks ListBucket and cannot verify absence any other way.
- **Automated tests** use mocked storage only.
- **Synthetic orgs.** The M6 synthetic orgs, including "M6 Remediation Acceptance Org", remain in
  the dev DB. Their staff Download buttons no longer return a PDF, which is expected for deleted
  test objects.

---

## 20. Local commits

The baseline was backend `8ee27f2` and frontend `9852af6`. All commits are local only; nothing was
pushed.

- **M6 (first pass):** backend `6000d42` (on top of `8ee27f2`) plus `5914eaa`, which records its
  hash; frontend `c3137f2` (on top of `9852af6`).
- **M6 final remediation:** backend _(hash recorded by the follow-up commit)_ (on top of `5914eaa`), plus the
  follow-up commit that records these hashes; frontend `afbe978` (on top of
  `c3137f2`).

`docs/marketing/waslprop-capabilities-brochure/` (untracked, unrelated) is deliberately not
included.
