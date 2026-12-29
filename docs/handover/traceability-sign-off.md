# WaslProp Maintenance: Requirements Traceability Sign-off

The client sign-off sheet for the maintenance workflow (M1–M7). It has one row for each of the 81
requirements in the gap analysis §3 matrix
(`docs/architecture/maintenance-workflow-client-gap-analysis.md`), then the 16 client decisions
from its §1a, then the financial requirements touched by M2–M7.

**How to read a row**

- **Milestone.** Where the requirement was delivered. "Existing" means it already worked before M1
  and was kept working.
- **Demonstrated by.** `W` numbers are the scripts in
  [client-acceptance-walkthroughs.md](client-acceptance-walkthroughs.md). Screenshots are in
  `docs/architecture/m1-screenshots/`, `m2-screenshots/` and `m7-screenshots/` (for example "M7
  a04"). Test files are in `test/integration/` (backend) or `test/` (frontend).
- **Status.** **Delivered**, **Partial** (with the reason) or **Deferred** (with the reason). Each
  status follows the milestone reports; nothing they call partial or deferred is shown as delivered.
- **Open item IDs** (CD-, AC-, PI-, EN-) point to [deferred-and-open-items.md](deferred-and-open-items.md).
- M1–M6 are client-approved. **M7 is awaiting approval**, so M7 rows are signed off together with M7.

## Summary

| Status | Requirements |
|---|---:|
| Delivered | 68 |
| Partial | 5 |
| Deferred | 8 |
| **Total** | **81** |

**Partial:** REQ-02-03, REQ-02-04 (committee FYI on logging not built), REQ-05-04 (web link, not a
native app), REQ-09-08 (no default conditions), REQ-10-02 (no mid-job check-in to the lot owner).
**Deferred:** native mobile apps, push notifications, automatic email quote parsing and AI
contractor discovery, as agreed in client decisions 11 and 12 and the future-initiatives list.

---

## 1. Job log creation and intake

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-01-01 | Internal team member can create a job | M1 | W2; M1 shots 05–06; `manager-log-job.test.tsx` | Delivered | ☐ | |
| REQ-01-02 | Owner submits a job via the owners portal | Existing | W1 | Delivered | ☐ | |
| REQ-01-03 | Owner submits a job via a mobile app | M1 (decision 11) | W1 on a phone browser; M1 §2 | Delivered | ☐ | Responsive web, per decision 11. Native app deferred (CD-28) |
| REQ-01-04 | Scheme (SP number) captured | M1 | W1, W2; M1 shot 06 | Delivered | ☐ | |
| REQ-01-05 | Lot or common-property location captured | M1 | W2 | Delivered | ☐ | |
| REQ-01-06 | Category field | Existing | W1 | Delivered | ☐ | Client list never supplied; 10 existing categories (CD-18) |
| REQ-01-07 | Description field | Existing | W1 | Delivered | ☐ | |
| REQ-01-08 | Urgency: Emergency / Urgent / Routine | M1 | W1, W2 | Delivered | ☐ | Two "Routine" options show (PI-29) |
| REQ-01-09 | Photo upload | Existing | W1 | Delivered | ☐ | |
| REQ-01-10 | Reporter contact details | M1 | W2 | Delivered | ☐ | Includes logging on behalf of someone else |
| REQ-01-11 | New job starts as New / Logged | Existing | W1 | Delivered | ☐ | Shown as "New" |
| REQ-01-12 | Unique job ID | Existing | W1 | Delivered | ☐ | "MR" reference |

## 2. Assignment and team member controls

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-02-01 | Assign a job to a team member | M1 | W2; M1 shots 01–02; `maintenance.test.ts` | Delivered | ☐ | Only people with access to the property can be assigned |
| REQ-02-02 | Assignee is notified | M1 | W2 | Delivered | ☐ | In-app notification, plus history entry |
| REQ-02-03 | Checkbox: notify the strata committee the job was logged | M3 (channel only) | W8 (committee notifications) | Partial | ☐ | Committee is notified when its decision is needed, but no logging checkbox exists (PI-01) |
| REQ-02-04 | Ticked checkbox sends an FYI to the committee | M3 (channel only) | — | Partial | ☐ | Same as REQ-02-03 (PI-01) |

## 3. Budget and chart of accounts

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-03-01 | Link the job to a fund | M2 | W3; M2 shot 01 | Delivered | ☐ | |
| REQ-03-02 | Link the job to a GL code | M2 | W3 | Delivered | ☐ | Expense account and budget line |
| REQ-03-03 | Live available-balance view | M2 | W3, W9; M2 shots 01–02; `budget-availability.test.ts` | Delivered | ☐ | Request, work order and quote comparison |
| REQ-03-04 | Available budget formula | M2, M7 | W3, W9–W14; M7 §13; `m7-acceptance-scenario.test.ts` | Delivered | ☐ | Planned − actual (accrual) − outstanding commitments |
| REQ-03-05 | Over-budget warning | M2, M6 | W5; `purchase-commitments.test.ts` | Delivered | ☐ | Blocks unless an approver overrides with a reason (CD-14) |

## 4. Contractor search and AI discovery

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-04-01 | Search and attach contractors | Existing, M4 | W4 | Delivered | ☐ | M4 added trade and service-area filters |
| REQ-04-02 | Add a new contractor manually | Existing | Operations → Contractors | Delivered | ☐ | |
| REQ-04-03 | AI search for local contractors (optional) | — | — | Deferred | ☐ | Future initiative (CD-30) |
| REQ-04-04 | Auto-fill discovered contractor details (optional) | — | — | Deferred | ☐ | Future initiative (CD-30) |

## 5. Request for quotation and submission

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-05-01 | Send RFQ by email | Existing | W4 | Delivered | ☐ | Live email test needs test mailboxes (CD-27) |
| REQ-05-02 | Send RFQ by push notification | — | — | Deferred | ☐ | Push deferred, decision 11 (CD-29) |
| REQ-05-03 | RFQ email prompts app install | — | — | Deferred | ☐ | Depends on a native app (CD-28) |
| REQ-05-04 | Contractor quotes via a contractor app | Existing | W4 step 5 | Partial | ☐ | Secure web link works on any device; native app deferred by decision 11. Confirm the link is enough (CD-24) |
| REQ-05-05 | Contractor quotes by email reply with PDF | — | — | Deferred | ☐ | Decision 12 (CD-30) |
| REQ-05-06 | Emailed quote auto-parsed and linked | — | — | Deferred | ☐ | Decision 12 (CD-30) |
| REQ-05-07 | Staff attach an emailed quote manually | M4 | W4 step 6; `quote-attachments.test.ts` | Delivered | ☐ | "Agent" wording still open (CD-23) |

## 6. AI quote comparison and contractor Q&A

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-06-01 | AI side-by-side comparison | M5 | W5; `quote-comparison-ai.test.ts` | Delivered | ☐ | Generated on request; no minimum quote count (CD-22) |
| REQ-06-02 | Comparison shows cost incl. GST | M4, M5 | W4, W5 | Delivered | ☐ | GST breakdown plus a GST arithmetic check |
| REQ-06-03 | Comparison shows scope breakdown | M5 | W5 | Delivered | ☐ | |
| REQ-06-04 | Comparison shows exclusions | Existing, M5 | W4, W5 | Delivered | ☐ | |
| REQ-06-05 | Comparison shows licence and insurance status | Existing | W4 | Delivered | ☐ | From the compliance records, not the PDF |
| REQ-06-06 | Comparison shows warranty | Existing, M5 | W4, W5 | Delivered | ☐ | |
| REQ-06-07 | Comparison shows quote validity date | M4, M5 | W5 | Delivered | ☐ | "Valid until" field; "Quotation expired" finding |
| REQ-06-08 | Comparison shows budget impact | M2 | W5; `quote-comparison.test.tsx` | Delivered | ☐ | |
| REQ-06-09 | Comparison flags scope mismatches | M5 | W5 | Delivered | ☐ | Flags are "potential" findings; AI never ranks |
| REQ-06-10 | AI summary editable before sending | M5 | W5 | Delivered | ☐ | A person must review before the committee sees it |
| REQ-06-11 | Send clarification questions to contractors | M4 | W4; `quote-m4-enhancements.test.ts` | Delivered | ☐ | Not on direct-work quotes (PI-24) |
| REQ-06-12 | Q&A by email | M4 | W4 | Delivered | ☐ | Live email test needs test mailboxes (CD-27) |
| REQ-06-13 | Q&A by mobile notification | — | — | Deferred | ☐ | Push deferred (CD-29) |
| REQ-06-14 | Contractor replies logged against the quote | M4 | W4 | Delivered | ☐ | |

## 7. Committee review, approval and rejection

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-07-01 | Submission pack sent to the committee | M3 | W8 | Delivered | ☐ | |
| REQ-07-02 | Committee acts in the portal | M3 | W8 step 3 | Delivered | ☐ | |
| REQ-07-03 | Committee acts in a mobile app | — | — | Deferred | ☐ | Portal and link work on phones; native app deferred (CD-28) |
| REQ-07-04 | Committee acts by email link | M3, M5 | W8 step 4; `committee-external-access.test.ts` | Delivered | ☐ | One-time code required. Live real-email test pending (CD-27) |
| REQ-07-05 | Committee comments to the manager | M3 | W8 step 3 | Delivered | ☐ | |
| REQ-07-06 | Committee approves a specific quote | M3 | W8 | Delivered | ☐ | |
| REQ-07-07 | Committee rejects all quotes, then re-quote | M4 | W6; W8 decision options | Delivered | ☐ | |
| REQ-07-08 | Committee rejects the whole job with a reason | M4 | W6; W8 decision options | Delivered | ☐ | |

## 8. Job rejection

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-08-01 | Rejection by committee or manager | M4 | W6 | Delivered | ☐ | Both reach the same Rejected status |
| REQ-08-02 | Template message to the reporter | M4 | W6 | Delivered | ☐ | |
| REQ-08-03 | Message states the rejection reason | M4 | W6 | Delivered | ☐ | Free-text reason; no reason list supplied (CD-19) |
| REQ-08-04 | Job closes as Rejected | M4 | W6 | Delivered | ☐ | |

## 9. Work order issue and budget commitment

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-09-01 | Work order created on quote approval | Existing | W7, W8 | Delivered | ☐ | |
| REQ-09-02 | Work order sent to the contractor | M6 | W9; `work-order-issuance.test.ts` | Delivered | ☐ | Formal PDF by secure link; "Sent" = accepted by mail provider (EN-06) |
| REQ-09-03 | Work order references the job ID | Existing, M6 | W9 | Delivered | ☐ | "Job reference" on the document |
| REQ-09-04 | Work order references the quote number | M6 | W9 | Delivered | ☐ | "Governing quotation" on the document |
| REQ-09-05 | Work order includes scope | M6 | W9 | Delivered | ☐ | |
| REQ-09-06 | Work order includes price incl. GST | M6 | W9 | Delivered | ☐ | Excl. GST, GST and total authorised |
| REQ-09-07 | Work order includes site access contact | M6 | W9 | Delivered | ☐ | Manager must confirm before issue |
| REQ-09-08 | Work order includes standard conditions | M6 | W9 ("Conditions" field) | Partial | ☐ | Conditions can be typed at issue, but no default can be set and the client text is outstanding (CD-17, PI-08) |
| REQ-09-09 | Issuing creates a committed hold | M6 | W9; M6 Part B.4 | Delivered | ☐ | One commitment per work order |
| REQ-09-10 | Available budget drops immediately | M6 | W9 | Delivered | ☐ | 25,000 → 17,000 |
| REQ-09-11 | Prevents overspending | M2, M6, M7 | W9; M7 a29 | Delivered | ☐ | Block or committee approval, per policy |
| REQ-09-12 | Hold adjusted on approved variation | M6 | W10 | Delivered | ☐ | Pending variations change nothing |
| REQ-09-13 | Hold released on cancellation | M6, M7 | W16; M7 a23 | Delivered | ☐ | Only what is no longer owed is released |

## 10. Progress, feedback and completion

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-10-01 | Ask the contractor for feedback / status | M7 | W11; M7 a24–a26 | Delivered | ☐ | Secure link with a one-time code |
| REQ-10-02 | Optional check-in with the lot owner | M7 | W13 step 4 | Partial | ☐ | Reporter is notified at acceptance and can rate the work; there is no check-in while work is under way |
| REQ-10-03 | Completion photos before closing | M7 | W11, W13; M7 a22 | Delivered | ☐ | Set by completion policy |
| REQ-10-04 | Invoices uploaded before closing | M7 | W12–W14 | Delivered | ☐ | A missing invoice document is a warning to acknowledge, not a block |
| REQ-10-05 | Compliance / warranty certificates before closing | M7 | W11; `m7-completion-requirements.test.ts` | Delivered | ☐ | Exceptions only where the policy allows |

## 11. Closeout and invoice payment

| Req | Requirement | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| REQ-11-01 | Three-way match: invoice, work order, quote | M7 | W12; M7 a04, a20, a21; `m7-invoice-matching.test.ts` | Delivered | ☐ | Against quote plus approved variations; zero tolerance (CD-01) |
| REQ-11-02 | Hold released on completion and invoice approval | M7 | W12–W14 | Delivered | ☐ | Consumed at each approval; the unused balance is released at closeout |
| REQ-11-03 | Final invoice posted as actual expense | M7 | W12, W13; `m7-invoice-approval-atomicity.test.ts` | Delivered | ☐ | Posting and consumption happen together or not at all |
| REQ-11-04 | Job locked once closed | M1, M7 | W14 step 3; M1 §2 | Delivered | ☐ | |
| REQ-11-05 | Archive keeps a full audit trail | M7 | W15; M7 a15–a16 | Delivered | ☐ | One read-time history, filtered by permission |

---

## 12. Client decisions (gap analysis §1a)

| # | Decision | Milestone | Demonstrated by | Status | Sign-off | Notes |
|---|---|---|---|---|---|---|
| 1 | One codebase for general and strata management | M1–M7 | W17; M7 a28 | Delivered | ☐ | |
| 2 | Committee and fund steps are conditional | M2, M3 | W7, W17; M2 shot 04 | Delivered | ☐ | General properties never see them |
| 3 | Accrual budget formula | M2, M7 | W12–W14 | Delivered | ☐ | Payments never change available budget |
| 4 | Commitments never post to the ledger | M2, M6, M7 | W9; M7 §6 | Delivered | ☐ | |
| 5 | Job-level allocation carries through | M2, M6, M7 | W3, W9, W12 | Delivered | ☐ | |
| 6 | Partial invoicing, variations, cancellations, credits, release | M6, M7 | W10, W12–W16 | Partial | ☐ | Credits are full reversals only; partial credit notes deferred (AC-08, PI-06) |
| 7 | Completion, approval and payment stay separate | M7 | W11–W14 | Delivered | ☐ | |
| 8 | Committee management is scheme-level and reusable | M3 | W8; Strata tab roster | Delivered | ☐ | |
| 9 | Extend the approval-policy engine | M3 | W7, W8 | Delivered | ☐ | Emergency pathway is off by default and not legally confirmed (CD-15) |
| 10 | Committee request integrity and invalidation | M3, M4, M5 | W8; M4 §12.6 | Delivered | ☐ | |
| 11 | Web portal plus secure links; no native app | M1–M7 | W4, W8, W11 | Delivered | ☐ | |
| 12 | Manual attachment of emailed quotes | M4 | W4 step 6 | Delivered | ☐ | Automatic parsing deferred |
| 13 | Reuse existing AI with mandatory human review | M5, M7 | W5 | Delivered | ☐ | |
| 14 | Configurable completion evidence | M7 | W11 | Delivered | ☐ | |
| 15 | Contractor–supplier relationship without duplicates | M7 | Setup step in walkthroughs §0.2 | Delivered | ☐ | |
| 16 | No regression of existing workflows | M1–M8 | Milestone test runs; M8 regression | Partial | ☐ | Attach the final M8 full regression before signing |

---

## 13. Financial requirements touched by M2–M7

Status as recorded in `docs/architecture/financial-requirements-traceability.md`. M7 changes to
these rows are awaiting M7 approval.

| FIN | Requirement | Maintenance milestones | Current status |
|---|---|---|---|
| FIN-015 | PO commitments and budget reservations | M2 (model), M6 (issuance, variations, cancellation), M7 (consumption, closeout) | **Partial** in the matrix; the M7 work is recorded there as awaiting approval |
| FIN-016 | Supplier invoices and accounts payable | M7 (reversal, GST treatment, duplicate checks, work order matching) | **Partial**: foundation done, plus M7 additions |
| FIN-017 | Budget actual / committed / available | M2, M6, M7 | **Done** (figure only; no dedicated dashboard) |
| FIN-020 | GST and tax treatment | M7 (scheme GST registration, per-invoice treatment) | **Partial**: tax codes, BAS and partial credits not built |
| FIN-025 | Financial AI assistance | M7 (invoice extraction, suggestion only) | **Partial** |

---

## Sign-off

| | Name | Role | Signature | Date |
|---|---|---|---|---|
| Client | | | | |
| WaslProp | | | | |
