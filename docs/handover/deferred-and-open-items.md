# WaslProp Maintenance: Deferred and Open Items

One list of everything still open after M1–M7, for the client. It replaces the separate lists in
the milestone reports.

- **Sources.** Each item gives its source: `GA` is the client gap analysis
  (`docs/architecture/maintenance-workflow-client-gap-analysis.md`), `M1`–`M7` are the milestone
  completion reports, and `M8` is the M8 handover work. Where the M7 register (§16–§17) and an
  earlier report cover the same item, the M7 entry is used and the earlier one is listed under
  [Closed or merged](#6-closed-or-merged-earlier-items).
- **Owners.** client, accountant, dev (WaslProp development team).
- **Severity.** **High**: resolve before production use. **Medium**: resolve in M8 or agree a
  date. **Low**: polish or hygiene.
- None of these items blocked the M1–M7 builds. Each has a working default, described in the item.

| Group | Items |
|---|---:|
| 0. Defects found in the M8 rehearsal | 0 open, plus 9 fixed after the rehearsal |
| 1. Needs a client decision | 30 |
| 2. Needs accountant confirmation | 11 |
| 3. Product improvements | 32 |
| 4. Design (Stitch) refinements | 32 |
| 5. Engineering | 25 open, plus 2 resolved in M8 |
| **Total open** | **130** |

---

## 0. Defects found in the M8 rehearsal

These defects were found by rehearsing the client walkthroughs live (`client-acceptance-walkthroughs.md`). All nine were fixed after the rehearsal, with the client's go-ahead, and each has a regression test (see the "Post-rehearsal fixes" section of `../architecture/maintenance-m8-completion-report.md`). The evidence screenshots are kept with the M8 working notes. The affected walkthrough steps should be re-run once on fresh data.

| Id | Source | Description | Owner | Severity | Status |
|---|---|---|---|---|---|
| D-01 | M8 W7/W15/W19 | Property and facility managers given access to a scheme through People (a resident-type login with a property role) are sent back to the Dashboard whenever they open a work order. The work-order page only lets staff accounts in. Organisation-level staff are not affected | dev | **High** | **Fixed.** The work-order page now admits operational logins (staff, or any `*.manage` capability, the same rule as the Dashboard and staff menu). Lot owners, tenants, committee members and agents are still kept out; notification links follow the same rule |
| D-02 | M8 W18 | Direct work: recording a quote on the work order does not set the work order's authorised cost. Even after committee approval of an 8,800 quote, the issue preview shows "Total authorised 0" and "no purchase commitment is required", so the job could be issued without reserving budget. M7 acceptance set the cost through the API, which is why it was not caught. The Request quotes path is not affected | dev | **High** | **Fixed.** Recording a quote on a work order (or revising its governing quote) sets the authorised original to that quote's amount, before issuance only. After issuance, recording a new quote is refused with `AUTHORISED_AMOUNT_FROZEN`. A revision still needs its own approval. Work orders created before the fix keep a zero original until the quote is revised |
| D-03 | M8 W4 | Quote clarification threads always appear empty for both the contractor and the manager. The messages are saved, but the screen reads a list in a different shape from the one the server sends | dev | Medium | **Fixed.** Both clarification endpoints return the standard `{ items }` list. The server, OpenAPI and screens now agree |
| D-04 | M8 W6 | A lot owner's My Requests and Recent requests list other lots' requests and common-property jobs (privacy) | dev | Medium | **Fixed.** My Requests and Recent requests ask only for the requests the person reported (`mine=true`). The resident request page shows someone else's request as not found. A lot owner's read-only Operations → Requests list is unchanged (M1 owner oversight) |
| D-05 | M8 W13 | After completion is accepted, the reporting lot owner still sees "Status: New" and gets no Work completed card or feedback option. Likely the same root cause as D-04 | dev | Medium | **Fixed.** A reporter whose role has view-only access (lot owner, committee member, agent) now gets the reporter view: progress, the Work completed card and feedback. While the request is still open, the headline follows the work progress |
| D-06 | M8 W6 | A rejected job still offers Arrange work and Assign, and the server accepts a work order for it. The resident then gets a "Work has started" notification | dev | Medium | **Fixed.** The server refuses a work order, quote round, follow-up round, award or assignment on a rejected, cancelled or closed request (409 `MAINTENANCE_REQUEST_CLOSED_FOR_WORK`). The screen no longer offers Arrange work or Assign |
| D-07 | M8 W4 | Compare Quotes does not refresh after Save quote or after saving comparison notes. Reloading the page shows the data | dev | Medium | **Fixed.** Save quote and comparison notes now refresh Compare Quotes; the manual quote form closes on save |
| D-08 | M8 W8 | After the deciding committee vote by email link, the page says "This link is invalid or has expired." instead of confirming. The vote is recorded | dev | Low | **Fixed.** The deciding vote shows "Your decision has been recorded." and the outcome. The link still can't be used again |
| D-09 | M8 W5 | With AI off, "Analyse with AI" stays clickable and shows a raw ORGANISATION_DISABLED message. No AI call is made | dev | Low | **Fixed.** With AI off, "Analyse with AI" is disabled with "AI analysis is currently unavailable. You can keep recording this quote manually." |

The rehearsal also confirmed PI-29 (two "Routine" options) and PI-30 ("Above AUD -0.01"), and found minor cosmetic items: the priority wording in Activity, the resident name on reload, the time zone of the RFQ due date, and dialogs that stay open. These are covered under §4 and in the M8 report.

---

## 1. Needs a client decision

| ID | Source | Item (current working default) | Owner | Severity |
|---|---|---|---|---|
| CD-01 | M7 C-08 | Invoice matching allows **zero tolerance**; nothing is configurable | client | Medium |
| CD-02 | M7 C-11 | Closeout is allowed while approved invoices are unpaid; "Financially closed" shows only once they are paid; both confirmations required | client + accountant | Medium |
| CD-03 | M7 C-13 | Retained amounts on a cancelled work order are never auto-released; final invoices refused; extra needs an obligation exception | client + accountant | Medium |
| CD-04 | M7 C-14 | Property managers cannot enter invoices by default (organisation can grant it) | client | Low |
| CD-05 | M7 C-15 | No maker-checker split between invoice entry and approval | client + accountant | Medium |
| CD-06 | M7 C-16 | An already-approved invoice cannot be linked to a work order; reverse and re-enter instead | client | Low |
| CD-07 | M7 C-17 | Facility managers can accept completion; evidence exceptions need issue authority; expired contractor credentials warn only | client | Low |
| CD-08 | M7 C-18 | Contractor link: code sent to the contractor's email; 14-day life (max 30); 20 submissions and 50 uploads per link | client | Low |
| CD-09 | M7 C-20 | A committee approval counts only if the committee saw a shortfall at least as large as today's, on the same terms and budget line | client | Medium |
| CD-10 | M7 C-21 | Facility managers no longer see cancellation entries; lot owners no longer see the cancellation assessment | client | Low |
| CD-11 | M7 C-22 | Reporter notified on completion acceptance by default; feedback request off by default | client | Low |
| CD-12 | M7 C-23 | How a hosted environment is recognised (secure cookies or a non-local web address) | client (ops) | Medium |
| CD-13 | M7 C-24 | Approval thresholds use the gross amount while budgets use the budget basis | client | Low |
| CD-14 | M2 §12 #3; GA Q12 | Over-budget spend is **blocked** unless an approver overrides with a reason (not warn-only) | client | Medium |
| CD-15 | GA Q4; M3 design §18 #1 | Supply the actual approval bands per scheme. Emergency work uses retrospective ratification (off by default), not legally confirmed for any state | client | Medium |
| CD-16 | M3 design §18 #2–#8 | Committee defaults: any quote change is material; fixed approval count; a conflict-of-interest vote is flagged only; expiry 14 days, code 10 min, emergency grace 7 days; variations use the same bands; no automatic action on a failed ratification; every committee member may decide every request | client | Low |
| CD-17 | GA Q11; REQ-09-08 | Supply the standard work order conditions text (today typed per work order at issue) | client | Medium |
| CD-18 | GA Q2; REQ-01-06 | Confirm the existing 10 job categories, or supply your own list | client | Low |
| CD-19 | GA Q20; M4 REQ-08-03 | Rejection reasons are free text; supply a reason list if wanted | client | Low |
| CD-20 | GA Q21 | What should happen to the quotes that were not selected | client | Low |
| CD-21 | GA Q19 | Default notification channel where the spec does not say (today: in-app, plus email where built) | client | Low |
| CD-22 | GA Q3; REQ-06-01 | Minimum number of quotes before an AI comparison (today: on request, any number) | client | Low |
| CD-23 | GA Q1; M4 REQ-05-07 | "The agent" vs "team member" wording in the spec | client | Low |
| CD-24 | GA REQ-05-04 | Confirm the contractor's secure web link meets "contractor app" for this release | client | Low |
| CD-25 | M6 §18 | Older document links keep opening the version they were sent for after a revision (staff can revoke) | client | Low |
| CD-26 | M6 §18 | Site access details on the contractor document link have no extra code check | client | Low |
| CD-27 | M3 §17; M4 §13 | Live acceptance of email-dependent steps (quote invitations, clarifications, reminders, committee and contractor codes) needs test mailboxes you control | client + dev | Medium |
| CD-28 | GA §12 | **Deferred:** native mobile apps (REQ-01-03, 05-04, 07-03) | client | Low |
| CD-29 | GA §12 | **Deferred:** push notifications (REQ-05-02, 05-03, 06-13) | client | Low |
| CD-30 | GA §12 | **Deferred:** automatic email quote parsing (REQ-05-05, 05-06) and AI contractor discovery (REQ-04-03, 04-04) | client | Low |

## 2. Needs accountant confirmation

| ID | Source | Item (current working default) | Owner | Severity |
|---|---|---|---|---|
| AC-01 | M7 C-01 | Budgets, commitments and actual use the amount recognised in the expense account: ex-GST if registered, GST-inclusive if not | accountant | High |
| AC-02 | M7 C-02 | Non-recoverable GST is expensed on a scheme declared Not registered | accountant | High |
| AC-03 | M7 C-03 | "Not declared" schemes: unlinked invoices post as before; work order invoices with GST are blocked until declared | accountant + client | High |
| AC-04 | M7 C-04 | A GST registration period cannot start on or before the latest approved invoice date; no BAS cycle handling | accountant | Medium |
| AC-05 | M7 C-05 | No partial input-tax-credit apportionment: a scheme is fully recoverable or not | accountant | Medium |
| AC-06 | M7 C-06 | Tax-invoice warning at AUD 82.50 incl. GST; GST-rate warning at ±0.01 | accountant | Low |
| AC-07 | M7 C-07 | Older commitments are corrected one at a time, while unconsumed, within a set range | accountant | Medium |
| AC-08 | M7 C-09 | A credit note is a full reversal plus a replacement invoice | accountant | Medium |
| AC-09 | M7 C-10 | Deposits are off by default; when allowed they are expensed at approval, not held as a prepayment | accountant + client | Medium |
| AC-10 | M7 C-12 | A reversal after closeout does not restore the commitment; replacement cost is new spend | accountant | Medium |
| AC-11 | M7 C-19 | An invoice dated in another financial year gives a warning only | accountant | Low |

## 3. Product improvements

| ID | Source | Item | Owner | Severity |
|---|---|---|---|---|
| PI-01 | GA REQ-02-03/04; M3 §2 | The "notify the committee that this job has been logged" option and FYI message were not built. Committee members are notified only when their decision is needed | client + dev | Medium |
| PI-02 | M7 R-06 | **+ Record variation** stays offered after closeout, and **Record quote** / **+ Record variation** on a completed non-financial work order (the system refuses them) | dev | Medium |
| PI-03 | M7 R-07 | Commercial summary says "Required by organisation policy" for a scheme-policy committee variation | dev | Medium |
| PI-04 | M7 R-11 (merges M6 §18) | The issue preview does not warn that a committee approval is out of date; it is reported only on **Issue work order**; no committee-specific refusal message | dev | Medium |
| PI-05 | M7 R-14; M8 | No general accounts-payable invoice screen; suppliers can be added only during scheme onboarding | dev | Medium |
| PI-06 | M7 R-29 | Partial credit notes as their own document type | accountant + dev | Medium |
| PI-07 | M7 R-30 | Detect a change of bank details on a supplier invoice | dev | Medium |
| PI-08 | M8 (REQ-09-08) | No screen to set default work order conditions; the field exists but cannot be filled | dev | Medium |
| PI-09 | M8 | General Ledger Settings (where GST registration is declared) has no menu link; it is reached by its address | dev | Low |
| PI-10 | M7 R-08 | Quotes with no approval step show "Submitted" on an issued work order | dev | Low |
| PI-11 | M7 R-09 | A financially managed work order shows "Financial: Not applicable" before it is issued | dev | Low |
| PI-12 | M7 R-13 | An invoice attempt on a non-financial work order gives a generic error | dev | Low |
| PI-13 | M7 R-15 | Only people with financial view can tell whether a variation needs a GST breakout | dev | Low |
| PI-14 | M7 R-16 | Contractor-submitted invoices carry no supplier or ABN; conversion uses the linked supplier | client + dev | Low |
| PI-15 | M7 R-17 | No "resend email" for a contractor submission link; revoke and create a new one | dev | Low |
| PI-16 | M7 R-18 | Staff cannot remove their own unclaimed upload; it counts until rejected | dev | Low |
| PI-17 | M7 R-22 | "Reverse / credit in full" is labelled "Reverse"; align screen and Help Centre wording | dev | Low |
| PI-18 | M7 R-25 | Clearer variation budget wording | dev | Low |
| PI-19 | M7 R-26 | Cancel work order: no "retain all" shortcut; blank lines show "—" until filled | dev | Low |
| PI-20 | M7 R-05 | Activity feed shows "?" icons for M7 events | dev | Low |
| PI-21 | M7 R-04 | Empty AI fields are labelled "User entered"; extraction stays "Needs review" after every field is reviewed | dev | Low |
| PI-22 | M6 §18 | Released commitment amounts show as negative figures | dev | Low |
| PI-23 | M6 §18 | Committee variation pack's "available … committed elsewhere" figure can be misread as current availability | dev | Low |
| PI-24 | M5 §8 | Direct work quotes have no contractor clarification thread, so AI-suggested questions cannot be sent | dev | Low |
| PI-25 | M5 §8 | Supporting documents are not AI-extracted, only the original quotation | dev | Low |
| PI-26 | M5 §8 | No AI switch narrower than the organisation-wide AI setting | dev | Low |
| PI-27 | M5 §8 | An AI comparison citing an earlier direct-work quote labels it "A quote" | dev | Low |
| PI-28 | M4 §13 | Activity list does not refresh after a quote action until the page is reloaded | dev | Low |
| PI-29 | M1 §6 | Urgency shows two "Routine" options on Report an Issue and Log a job | dev | Low |
| PI-30 | M3 §11.5 #1 | Organisation Approval & Acceptance page shows "Above AUD -0.01" for a band starting at zero | dev | Low |
| PI-31 | M2 §13 | A work order created without a maintenance request has no financial allocation path (by design; revisit if needed) | client + dev | Low |
| PI-32 | M7 §15 | No foreign-currency invoices: non-AUD invoices are blocked | client + dev | Low |

## 4. Design (Stitch) refinements

Stitch, the design tool, was unavailable throughout M1–M7. Every screen below works and uses the
existing design system, but has not had a Stitch design pass. Owner: dev, with client design
review. Source: M7 §17.E unless stated.

| ID | Screen or panel | Kind | Severity |
|---|---|---|---|
| S-01 | Work progress & completion section | new | Medium |
| S-02 | Completion evidence checklist | new | Medium |
| S-03 | Accept completion modal | new | Medium |
| S-04 | Request feedback / submission link modal | new | Medium |
| S-05 | Submission links card | new | Medium |
| S-06 | Reason and record modals (changes, progress, completion, exception) | new | Medium |
| S-07 | External contractor submission page | new page | Medium |
| S-08 | Completion policy editor (organisation and property) | new | Medium |
| S-09 | Resident "Work completed" card and star rating | new | Medium |
| S-10 | Invoices & expenditure section and invoice table | new | Medium |
| S-11 | Authorised expenditure summary | new | Medium |
| S-12 | Invoice form modal | new | Medium |
| S-13 | Invoice match review | new | Medium |
| S-14 | AI invoice extraction review panel | new | Medium |
| S-15 | Invoice payments, record payment and payment reversal modals | new | Medium |
| S-16 | Reverse invoice modal | new | Medium |
| S-17 | Obligation exception modal | new | Medium |
| S-18 | Valuation basis correction modal | new | Medium |
| S-19 | Financial closeout panel and closed banner | new | Medium |
| S-20 | Full history tab with filters | new | Medium |
| S-21 | Operational / financial / payment stage badges | new | Medium |
| S-22 | GST registration card | new | Medium |
| S-23 | Contractor "Supplier for payments" card | new | Medium |
| S-24 | Purchase commitment panel | changed | Medium |
| S-25 | Cancellation assessment card | changed | Medium |
| S-26 | Issue work order modal | changed | Medium |
| S-27 | Record variation panel | changed | Medium |
| S-28 | Commercial summary section | changed | Medium |
| S-29 | M6 screens: formal issuance and budget position cards, contractor document page, site details cards, cancel modal hints (M6 B.11) | carried | Medium |
| DS-30 | M3 committee screens: portal, email-link page, approval policy page, committee roster (M3 §11.1) | built under exception | Low |
| DS-31 | M1 Log a job, and M2/M4/M5 additions to existing screens (M1 §8; M2 §13; M4 §9; M5 §6) | built under exception | Low |
| DS-32 | Wording of the "retrospective ratification, not pre-authorisation" notice for emergency work (M3 design §18 #9) | copy | Low |

## 5. Engineering

| ID | Source | Item | Owner | Severity |
|---|---|---|---|---|
| EN-01 | M7 R-23 | Check the hosted-environment safety settings in every hosted environment before release | dev (ops) | High |
| EN-02 | M6 B.11 | Broader platform-wide security audit, including the hosted-environment rule | dev | Medium |
| EN-03 | M3 §17 | Rejecting a variation that needs committee approval is blocked only on screen, not by the server | dev | Medium |
| EN-04 | M7 R-03 | AI invoice extraction can return a redaction placeholder in the invoice number when an ABN is on the same line | dev | Medium |
| EN-05 | M7 R-24 (M6 §18) | If the server stops between claiming and sending an automatic document email, that version has no delivery record (manager resends) | dev | Medium |
| EN-06 | M6 B.11 | Email bounce and mailbox-delivery tracking: "Sent" means accepted by the mail provider only | dev | Medium |
| EN-07 | M6 B.11; M5 §10b | Organisation deletion tool; synthetic test organisations remain in the development database | dev | Low |
| EN-08 | M7 R-01 | A disallowed web origin gets a server error instead of a refusal (the browser still blocks it) | dev | Low |
| EN-09 | M7 R-02 | Issuance with a storage failure returns a generic error (it is still all-or-nothing) | dev | Low |
| EN-10 | M7 R-10 | Committee codes are not captured in development, unlike contractor codes | dev | Low |
| EN-11 | M7 R-12 | A refused issuance uploads and then deletes its PDF (one storage write per refusal) | dev | Low |
| EN-12 | M7 R-19 | Requirement exception records only the granting user's id | dev | Low |
| EN-13 | M7 R-20 | The contractor page triggers an unnecessary sign-in refresh on an expired session | dev | Low |
| EN-14 | M7 R-21 | Pending uploads carry no purpose; the screen splits them by kind | dev | Low |
| EN-15 | M7 R-27 | Documents issued before the M6 remediation have no stored content hash | dev | Low |
| EN-16 | M7 R-28 | Sweep for uploads that were started but never registered | dev | Low |
| EN-17 | M7 R-31 | Money typing at one internal boundary (not a defect today) | dev | Low |
| EN-18 | M7 R-32 | M7 design document lacks notes on the frontend deviations | dev | Low |
| EN-19 | M6 §18 | The signature-only start does not take the work order lock (a later check catches changes) | dev | Low |
| EN-20 | M1 §8 | Browser back/forward cache can show a page after sign-out on a shared computer | dev | Low |
| EN-21 | M1 §8 | Some screens keep querying briefly after sign-out (harmless, no data shown) | dev | Low |
| EN-22 | M7 R-34 | `financial-budgets` test failed intermittently before M8; did not recur in the three green M8 runs. Under observation | dev | Low |
| EN-23 | M8 | `onboarding-scheme-confirmation` idempotency test hit a 5 s timeout in 2 of 12 full runs after the R-33 fix; under observation | dev | Low |
| EN-24 | M7 §15 | Natural 24-hour link expiry and hosted behaviour beyond boot checks were not live-verified | dev | Low |
| EN-25 | M8 | Frontend test run prints ~27 TanStack "Query data cannot be undefined" warnings from existing mocks that return `undefined` (tests pass) | dev | Low |

**Resolved in M8 (test infrastructure)**

| ID | Source | Item | Status |
|---|---|---|---|
| R-33 | M7 R-33 (M1–M6 test notes) | Backend full test run failed in rotating files | **Resolved in M8 (test infrastructure).** The cause was test servers colliding with other local programs' ports, not database pool contention. Three full runs in a row passed (121 files, 1,548 tests) |
| R-35 | M7 R-35 | Frontend tests made real network calls | **Resolved in M8 (test infrastructure).** The calls are now mocked, and any unmocked call fails the test. Full run: 77 files, 528 tests |

---

## 6. Closed or merged earlier items

Earlier report items that are now done, or are tracked under a newer ID above.

| Earlier item | Outcome |
|---|---|
| M1 §2 REQ-05-07, REQ-07-07, REQ-09-02 | Delivered in M4 (manual quote attachments; reject all quotes and re-quote) and M6 (formal work order document) |
| M2 §12 #1 GST basis for budgets | Replaced by ADR-035; see AC-01 |
| M2 §12 #2 consumption timing | Built as consumption at each invoice approval (ADR-036); see CD-02, AC-10 |
| M2 §12 #4 accrual basis for actual | Confirmed by client decision 3 (GA §1a) |
| M3 §17 committee access to documents | Closed in M4 §12.4 (portal) and M5 §1 (email link) |
| M3 §17, M4 §13 live email acceptance | Kept as CD-27 |
| M5 §8 one live AI quote extraction | Done in M5 §10 |
| M6 §18 lot owners can read the cancellation assessment | Tightened in M7; see CD-10 |
| M6 §18 development link capture in hosted environments | Made fail-safe in M7; checking it per environment is EN-01 |
| M6 §18 no committee-specific refusal | Merged into PI-04 |
| M6 B.11 Stitch design pass | S-29 |
| M6 B.11 backend test flake | R-33, resolved in M8 |
