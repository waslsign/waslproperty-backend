# WaslProp Maintenance: Client Acceptance Walkthroughs

Short, step-by-step scripts for accepting the maintenance workflow in a browser. Each script is
written for one role, uses the labels you will see on screen, and ends with a pass/fail line.

- For how each flow works and why, read
  [Maintenance: End-to-End Flows](../guides/maintenance-end-to-end-flows.md). These scripts do not
  repeat those explanations.
- Requirement-by-requirement sign-off is in [traceability-sign-off.md](traceability-sign-off.md).
- Anything still open is in [deferred-and-open-items.md](deferred-and-open-items.md).

**How to use these scripts**

- Use test data only. Do not use a real contractor's or committee member's email address. Links
  for contractors and committee members are sent by email, so use test mailboxes you control.
- If outbound email is switched off in your test environment, work-order delivery shows
  "Not sent (email disabled in this environment)" and feedback links show "Link created, but email
  delivery is disabled in this environment — it was not sent." Request-for-quote invitations,
  committee links and verification codes are not delivered either, and those screens show no
  notice. Ask your WaslProp contact to issue the link or code to your test mailbox instead.
- Tick **Pass** only if everything under "What you should see" matches. Write anything unexpected
  in Notes, even if you still pass the step.
- The money walkthroughs (W9–W14) follow one job from start to finish. Do them in order.

**Known issues found in the M8 rehearsal (29 Dec 2026)**

These are open defects, not test failures caused by your data. Note them, then work around them as
described.

- A property manager or facility manager added to a scheme through **People** cannot open work
  order pages yet. Opening any work order returns them to the Dashboard. Until this is fixed, do
  the work-order steps marked *Manager* (W7–W17) as **Finance**, signed in as the Organisation
  Owner or Admin.
- **Clarifications** threads (W4) always show "No messages yet", although the messages are saved.
- After the deciding committee vote through an email link (W8, W10), the page shows "This link is
  invalid or has expired." instead of "Your decision has been recorded." The vote is recorded.
- A work order created with **Direct work** shows an authorised total of 0 after its quote is
  approved (W17, W18). On a financially managed scheme it would be issued with no commitment, so
  use **Request quotes** for financial jobs.
- On Scheme A the lot owner's **My Requests** lists other lots' requests, and the **Work completed**
  card does not appear for them (W6, W13).

Screenshots from the rehearsal are in [walkthrough-screenshots/](walkthrough-screenshots/).

---

## 0. Before you start

### 0.1 People you need (test accounts)

| Role in these scripts | What they need |
|---|---|
| **Property manager** | Property Manager on the test schemes |
| **Facility manager** | Facility Manager on the test scheme (used in W19 only) |
| **Finance** (accountant) | Organisation Owner or Admin. Finance steps need the Manage financials and Approve financials permissions, which only these roles hold by default |
| **Committee member 1 and 2** | Committee Member on the strata scheme, each with their own email address |
| **Lot owner / resident** | Owner or Tenant of a lot on the strata scheme |
| **Other-scheme committee member** | Committee Member on a *different* scheme (W19 only) |
| **Contractor** | A contractor record that is compliant (licence and insurance current) and has a test email address |

### 0.2 Test schemes

**Scheme A: strata scheme with financial management switched on.** This is used for W1–W16.

- A budget line for repairs and maintenance in the Admin Fund, planned **50,000**.
- Before you start, that budget line already has **15,000** of actual expenditure (for example a
  posted journal) and **10,000** committed by an unrelated work order. Available budget is
  therefore **25,000**. If your starting figures differ, check that each step changes the figures
  by the amounts shown.
- GST: **Not registered**. Open the scheme's General Ledger Settings page (the address ends in
  `/financials/ledger/settings`), find **GST registration**, choose **Declare registration**,
  pick **Not registered for GST** and an effective-from date before today, then **Declare**.
- Approval policy (Properties → the scheme → **Strata** tab → **Approval policy** card →
  **Configure scheme policy**): a band for any amount. Tick **Requires a committee decision in this
  band**, set **Required number of committee approvals** to 2, and choose **Save policy**. The
  separate committee review settings can stay Disabled.
- Completion policy (organisation menu → **Organisation settings** → **Approval & Acceptance** →
  **Completion requirements**): **Completion photo**, Mandatory, minimum 1, **No exceptions**;
  **Compliance certificate**, Mandatory, minimum 1, **Exception with issue authority**. Tick
  **Ask the reporter for feedback**. Choose **Save completion policy**.
- The contractor is linked to a supplier on this scheme: Operations → **Contractors** → the
  contractor → **Supplier for payments** → choose the property and supplier → **Link supplier**.
  (Suppliers are set up during scheme onboarding.)

**Scheme B: a general (non-strata) property without financial management.** This is used for W17.

**Scheme C: strata scheme registered for GST** (optional). Same set-up as Scheme A, but declared
**Registered for GST**. This is used for W18.

---

## Part A: Requests and quotes

### W1. Report an issue (lot owner / resident)

**Goal:** a resident can report a problem and follow it. **Start:** Home → **Report an Issue**.

1. Choose the **Property** and, if it applies, the **Space / unit**. A resident with only one lot
   sees their unit already filled in under **Unit Location**, with no choice to make.
2. Enter a **Title**, pick a **Category** and a **Priority**, and type a **Description**.
3. Add a photo under **Photos (optional)**.
4. Choose **Submit request**, then **View request**.

**What you should see**
- "Request submitted", and the request appears under **My Requests**. A tenant has **My Requests**
  in the menu. A lot owner reaches it from the **My Requests** button on this screen, or from
  Dashboard → **Recent requests** → **View all**.
- The request shows status New with the location you picked. Priority uses the words Emergency,
  Urgent or Routine.
- As the property manager, the same request appears under Operations → **Requests**, with its
  scheme, property and lot shown.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W2. Log a job for someone else and assign it (property manager)

**Goal:** staff can log a job reported by phone and give it to a team member.
**Start:** Operations → **Requests** → **Log a job**.

1. Choose the **Property** and a lot under **Lot, space or common property (optional)**.
2. Tick **Logging this on behalf of someone else** and enter the **Reporter name** and contact.
3. Enter **Title**, **Category**, **Urgency** (for example Urgent) and **Description**.
4. Under **Assign to**, pick a team member, then choose **Submit request**.
5. On the request page, choose **Reassign** in the **Assignment** card. In the **Assign request**
   panel, choose **Assign** next to someone else.

**What you should see**
- The request reads "Reported by *reporter name* (logged by *your name*)".
- The **Assignment** card shows the new assignee. The **Activity** list shows the reassignment
  (the assignment made when the job was logged is not listed separately).
- The new assignee receives an in-app notification (bell icon → **Notifications**).
- The panel says "Only property managers and facility managers with access to this property are
  shown", and only those people are offered.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W3. Allocate the job to a budget (finance)

**Goal:** a job is linked to a fund, account and budget line, and shows the budget available.
**Start:** Operations → **Requests** → open the job you will use for W4–W15 on Scheme A.

1. In **Financial allocation**, choose **Allocate**.
2. Pick the **Fund**, the **Expense account**, the **Budget allocation** line, and enter an
   **Estimated expenditure** of 8,000.
3. Choose **Save**.

**What you should see**
- Approved budget **50,000**, Actual expenditure **15,000**, Outstanding commitments **10,000**,
  Available budget **25,000**.
- On a scheme without an approved budget, the **Budget allocation** list is empty and the form says
  "This property has no approved budget yet…". You can still save the fund and account. No budget
  figures are shown.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W4. Request quotes and receive them (property manager + contractor)

**Goal:** contractors are invited by secure link, can ask and answer questions, and can quote.
**Start:** the job's request page → **Arrange work** → **Request quotes**.

1. Enter the **Title**, **Scope description** and **Quote due date**. Tick two or more contractors.
   Only eligible contractors can be ticked.
2. Choose **Send Request for Quotes**.
3. *Contractor:* open the link in the email. In **Clarifications**, type a question and choose
   **Send**.
4. *Contractor:* enter the **Total amount** and optional scope, inclusions, exclusions and warranty.
   Choose **Submit quote**.
5. *Manager:* on **Compare Quotes**, open **Clarifications** on that contractor's quote card, reply
   and choose **Send**. The **Clarifications** control appears only once the contractor has
   submitted a quote. Contractors who have not quoted yet are listed under "Other invited
   contractors" with **Remind** and **+ Record quote manually** only.
6. *Manager:* for a contractor who sent a quote by email, choose **+ Record quote manually** on
   their card, enter the amount and GST breakdown, and choose **Save quote**. Then use **Add
   document** to attach the PDF as an **Original quotation**.

**What you should see**
- Each contractor sees only their own request and their own questions and answers.
- A notification is raised when a contractor posts in **Clarifications** (in the rehearsal it
  went to the Organisation Owner, not to the manager who sent the request). The contractor is
  emailed the manager's reply.
- If the quote card does not update after **Save quote** or after saving comparison notes, reload
  the page. The data is saved (known issue).
- Each quote card shows the amount, Excl. GST and GST where recorded, compliance (**Eligible**),
  and "Submitted by contractor" or "Recorded manually".

☐ Pass ☐ Fail  Notes: ______________________________________________

### W5. Compare quotes, with optional AI help (property manager)

**Goal:** quotes can be compared side by side, with budget impact, and AI only assists.
**Start:** request page → **Quote process** → **View quotes** (the **Compare Quotes** page).

1. Read the **Budget impact** card.
2. Under **Comparison notes**, choose **Add notes** (or **Edit** if notes exist), type your
   commentary and choose **Save**.
3. *If AI is switched on for your organisation:* on a quote document choose **Analyse with AI**,
   then **Accept** or **Correct** each field, and choose **Promote to quote**.
4. *If AI is on:* in **AI comparison**, choose **Generate comparison**. Edit the text with **Edit
   summary**, then choose **Mark reviewed**.

**What you should see**
- **Budget impact** shows the Available budget and flags "Exceeds available budget" when a quote
  is larger than what is left.
- The AI comparison lists findings such as "Potential GST discrepancy" or "Quotation expired". It
  never ranks contractors or picks a winner.
- Promoting AI fields creates a new revision of the quote. The original is kept.
- With AI switched off, the page still works fully. **Generate comparison** is unavailable, with
  "AI analysis is currently unavailable." The **Analyse with AI** icon on a document can still be
  opened, but it only returns "Wasl AI is not available (ORGANISATION_DISABLED)" (known issue).

☐ Pass ☐ Fail  Notes: ______________________________________________

### W6. Reject all quotes, or reject the job (property manager; resident checks)

**Goal:** quotes can be rejected and re-requested, and a job can be rejected with a reason.
**Start:** a second test request with quotes, on its **Compare Quotes** page.

1. Choose **Reject all quotations**, enter a **Reason**, and confirm.
2. Choose **Request new quotes**, tick contractors, and choose **Send Request for Quotes**.
3. On a third test request, open the request page, choose **Reject job**, enter a reason and confirm.
4. *Resident who reported it:* open the request under **My Requests**.

**What you should see**
- The rejected round shows its reason, and a new round opens.
- The rejected job shows status Rejected, the reason, and an Activity entry. **Reject job** and
  **Update status** are no longer offered. (Known issue: **Arrange work** and **Assign** are still
  offered on a rejected job. Do not use them.)
- The resident sees "This request was rejected by the property team" and receives a notification
  that includes the reason.

☐ Pass ☐ Fail  Notes: ______________________________________________

---

## Part B: Approval

### W7. Single approval, no committee (property manager)

**Goal:** below the committee threshold, one authorised person approves.
**Start:** a job on a scheme or band where the policy asks for **Approval only**.

1. On **Compare Quotes**, choose **Select this quote** on one card, then **Select this quote** again
   to confirm. The work order opens. If it does not, open it from the request page with **View
   quote details** in the **Selected quote** card, or from Operations → **Work Orders**. (**View
   work order** appears on the request only after approval.)
2. In **Approval & Acceptance**, keep the pre-selected **Approval only** and choose **Confirm**.
3. Choose **Approve**.

**What you should see**
- The quote shows "Approval — Approved". **Approval & Acceptance** shows Completed, and the work
  order moves to Ready once a contractor is assigned.
- No purchase commitment exists yet, and available budget is unchanged.
- A manager cannot choose a weaker option than the policy requires: those options are not offered.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W8. Committee approval, portal and email link (manager + two committee members)

**Goal:** a committee decision needs the required number of votes, through either channel.
**Start:** the W4/W5 job on Scheme A → **Compare Quotes** → **Select this quote** on the 8,000 quote.

1. *Manager:* on the work order, in **Approval & Acceptance**, confirm the workflow if asked. The
   notice reads "Committee approval (at least 2 committee decisions) is required". The **Approve**
   and **Reject** buttons are not shown, because the committee must decide.
2. *Manager:* enter **Scope of work for the committee**, optional **Manager notes**, and choose
   **Submit for committee review**.
3. *Committee member 1:* sign in, open **Committee Approvals**, open the request under **Pending
   decision**. Type a question in **Add a comment…** and choose **Post**. Then choose **Approve a
   quote**, pick the quote under **Which quote?**, and choose **Submit decision**.
4. *Manager:* reload the work order. Read the committee member's comment under **Comments &
   clarifications** in **Approval & Acceptance**, then reply with **Add a comment…** and **Post**.
   Do this now: the thread is shown only while the request is awaiting decisions.
5. *Committee member 2:* open the emailed link. Choose **Send verification code**, enter the code and
   choose **Verify**. Review the pack, choose **Approve a quote**, re-enter the code, and choose
   **Submit decision**.
6. *Manager:* reload the work order.

**What you should see**
- After step 2: "0 of 2 required decisions recorded". After step 3: 1 of 2, still awaiting.
- In step 4 the manager sees the committee member's comment and can reply.
- Before the code is verified, the email link shows only "Verify it's you to view the full
  request", with no quote amounts or documents.
- After step 5 the work order shows "Approval — Approved", **Approval & Acceptance** Completed,
  and status Ready. (Known issue: the member's page then shows "This link is invalid or has
  expired." rather than a confirmation. The vote is recorded.)
- Opening the same email link again shows "This link is invalid or has expired."
- Still no commitment: Available budget **25,000**.
- Optional check: if the quote is revised before the committee finishes, the pending request is
  superseded and the committee must decide again on the new figures.

☐ Pass ☐ Fail  Notes: ______________________________________________

---

## Part C: The money track (one job, Scheme A, not registered for GST)

These steps use the figures from the M7 live acceptance run. The budget line starts at planned
50,000, actual 15,000, other commitments 10,000, available 25,000. The four budget figures appear
in the work order's **Budget position** card for anyone with financial view access (property
managers and finance have it by default).

| After | Actual | All outstanding commitments | Available |
|---|---|---|---|
| Start (W8) | 15,000 | 10,000 | 25,000 |
| W9 issue 8,000 | 15,000 | 18,000 | **17,000** |
| W10 variation +2,000 | 15,000 | 20,000 | **15,000** |
| W12 invoice 4,000 approved | 19,000 | 16,000 | **15,000** |
| W13 final invoice 5,000 approved | 24,000 | 11,000 | **15,000** |
| W14 closeout releases 1,000 | 24,000 | 10,000 | **16,000** |

### W9. Issue the work order and reserve the budget (property manager)

**Goal:** issuing creates the formal document and one purchase commitment.
**Start:** Operations → **Work Orders** → the approved work order from W8.

1. If no contractor shows in the **Contractor** card, choose **Select a contractor** and **Assign**.
2. In **Formal issuance**, check every requirement is ticked, then choose **Preview & issue work
   order**.
3. Review the **Formal work order** preview: scope, Quotation excl. GST, Quotation GST, Total
   authorised.
4. Check the **Financial allocation** shows Complete, Scheme GST registration "Not registered for
   GST" and Commitment valued "Including GST".
5. Check **Budget impact**, fill in **Site contact** and **Site access instructions**, tick "I have
   reviewed the site contact and access details…", and choose **Issue work order**.

**What you should see**
- Budget impact before issuing: Current available **25,000**, Proposed commitment **8,000**,
  Projected available **17,000**.
- **Formal issuance** shows Issued. **Issued document** lists version 1 with **Download**.
  **Contractor delivery** shows "Sent" or "Not sent (email disabled in this environment)".
- **Purchase commitment**: origin "Created at issuance", Committed **8,000**, Outstanding **8,000**.
- **Budget position**: Actual **15,000**, Outstanding commitments **18,000**, Available **17,000**.
- *Contractor:* the emailed link opens a "Work order" page with **Open document**.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W10. Approve a variation of 2,000 (property manager + committee)

**Goal:** an approved variation raises the commitment once; a pending one changes nothing.
**Start:** the issued work order → **Commercial Summary**.

1. Choose **+ Record variation**. Enter a **Description** and a **Variation amount** of 2,000.
   Check the **Commercial impact preview** and choose **Submit for approval**.
2. Note the budget figures while the variation is pending.
3. Confirm the workflow if asked, then choose **Submit for committee review**.
4. *Both committee members:* choose **Approve the variation** and **Submit decision** (portal or
   email link, as in W8).

**What you should see**
- While pending, the Commercial Summary lists the 2,000 as a pending variation outside the
  authorised total, and Available is still **17,000**.
- In the portal the committee sees Original amount 8,000, Already approved variations 0, This
  variation 2,000, Revised total 10,000. The email link shows the variation and "Revised total:
  AUD 10,000.00" only.
- After approval: **Authorised total 10,000** (8,000 + 2,000 approved variations).
- **Purchase commitment**: Committed **10,000**. The audit history shows "Authorised variation".
- **Issued document** gains version 2, and it is sent to the contractor automatically.
- **Budget position**: Outstanding commitments **20,000**, Available **15,000**.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W11. Progress and completion evidence (contractor link + property manager)

**Goal:** the contractor reports through a secure link; evidence is checked against the policy.
**Start:** the work order → **Work progress & completion**.

1. *Manager:* choose **Request feedback**. Under "The contractor may submit", keep **Progress &
   completion**. Choose **Create and email link**.
2. *Contractor:* open the link. Choose **Send verification code**, enter the code, choose **Verify**.
3. *Contractor:* on **Progress update**, add notes and a photo, then **Submit progress update**.
4. *Contractor:* on **Completion report**, add notes, the **Completed on** date and a completion
   photo, then **Submit completion report**. Check **My submissions** shows both as received.
5. *Manager:* reload. Under **Completion requirements**, choose **Grant exception** on the
   compliance certificate and give a reason.
6. *Manager:* look at the completion photo requirement.

**What you should see**
- The contractor page shows the work order, Total authorised **10,000**, and the evidence needed.
- The stage badge reads **Completion submitted**. The photo requirement is met; the certificate is
  met by exception.
- Step 6: there is no **Grant exception** for the photo; it reads **Satisfied**. (Before the photo
  is provided, the row reads "Required before completion can be accepted — no exception
  allowed.")
- Budget figures are unchanged: Available **15,000**.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W12. First invoice of 4,000: match, approve and pay in parts (finance)

**Goal:** an invoice is checked against what was authorised and approved in one step.
**Start:** the work order → **Invoices & expenditure**.

1. Choose **Record invoice**. Enter **Invoice number**, **Invoice date**, **Due date**, **Amount
   excluding GST** 3,636.36, **GST amount** 363.64, **Invoice type** "Progress invoice", attach the
   **Invoice document**, and choose **Save and match**. (**GST amount** starts as 0.00 and
   **Invoice type** as Deposit: replace both.)
2. The **Review invoice** window opens straight away (later, reopen it with **Review & approve**).
   Read the matching result and **Authorised expenditure**.
3. Before approving, check that the budget figures have not moved.
4. Choose **Approve invoice**.
5. Choose **Record payment**, enter 1,500 and the **Payment date**, and choose **Record payment**.
   Repeat for 2,500.
6. Try to record one more payment of 10.

**What you should see**
- Matching result: "No discrepancies — this invoice matches the work order". Total authorised
  10,000; This invoice 4,000; **Remaining after this invoice 6,000**.
- Before approval: Actual **15,000**, commitments **20,000**, Available **15,000**.
- After approval: **Actual 19,000**, **commitments 16,000**, **Available 15,000**. Commitment:
  Consumed 4,000, Outstanding 6,000.
- In the header, the payment status shows **Partially paid** after 1,500 and **Fully paid** after
  2,500. After that, **Record payment** is no longer offered for the invoice, so the extra 10
  cannot be recorded.
- Recording payments never changes the budget figures.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W13. Accept completion and approve the final invoice of 5,000 (manager, finance, resident)

**Goal:** completion acceptance is a separate step, and a final invoice needs it first.
**Start:** the work order.

1. *Finance:* record a second invoice with **Invoice type** "Final invoice", 4,545.45 + GST
   454.55, and choose **Save and match**.
2. *Manager:* choose **Accept completion**, add optional **Verification notes**, and choose
   **Accept completion**.
3. *Finance:* open the final invoice with **Review & approve** and choose **Approve invoice**.
4. *Resident who reported the job:* open the request under **My Requests**.

**What you should see**
- Before step 2, the final invoice is blocked: "A final invoice needs completion to be accepted
  first." If no invoice document is attached, tick **Acknowledge this warning** before approving.
- After step 2: "Completion accepted. The work order is now Completed." The stage reads
  **Completion accepted**. No budget figure changes.
- After step 3: **Actual 24,000**, **commitments 11,000**, **Available 15,000**. Commitment:
  Consumed 9,000, Outstanding 1,000.
- The resident sees a **Work completed** card and can rate the work and choose **Send feedback**.
  (Known issue: in the rehearsal a lot owner still saw "Status: New" and no card, although they
  received the "completed" notification.)

☐ Pass ☐ Fail  Notes: ______________________________________________

### W14. Financial closeout and final payment (finance)

**Goal:** closeout gives back the unused commitment and freezes the work order.
**Start:** the work order → **Financial closeout** panel.

1. Read the checklist and the **Unused commitment to release**.
2. Tick both **Required confirmations** and choose **Record financial closeout**.
3. Try to record another invoice or variation.
4. Record a payment of 5,000 against the final invoice.

**What you should see**
- Unused commitment to release: **1,000**.
- After step 2: "Financial closeout recorded" with 1,000 released. Commitment: Committed 10,000,
  Consumed 9,000, Released 1,000, Outstanding 0.
- **Budget position**: **Actual 24,000**, **commitments 10,000**, **Available 16,000**.
- Step 3: **Record invoice** is not offered. **+ Record variation** opens, but submitting is refused
  with "This work order has been financially closed — record new work as a new work order."
  Contractor submission links show Revoked. The read-only links to the formal work order document
  stay active.
- After step 4 the status is Completed, the header shows Financial **Financially closed** and
  Payment **Fully paid**.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W15. Full history (property manager or finance)

**Goal:** one place shows the job's whole story. **Start:** the work order → **Activity** →
**Full history**.

1. Use the filters **All / Activity / Documents / Ledger / Commitment / Payments**.

**What you should see**
- Entries in date order covering the request, quotes, committee decisions, document versions,
  variation, evidence, invoices, journals, commitment movements, payments and closeout.
- A facility manager sees the history without any financial entries.

☐ Pass ☐ Fail  Notes: ______________________________________________

---

## Part D: Other paths

### W16. Cancel a work order but keep what is owed (manager + finance)

**Goal:** cancelling releases only what is genuinely no longer owed.
**Start:** a second issued Scheme A work order with Total authorised **10,000**.

1. *Finance (holds issue and financial approval rights):* choose **Cancel work order**, enter the
   **Reason for cancellation**, and under **Remaining contractual obligations** select the option
   **Assess remaining obligations**.
2. Enter 3,500 across the lines (for example under **Contractor cancellation charges**) and 0 for
   the rest. The totals appear only once every line has a value. Check **Total retained** 3,500 and **To be released** 6,500. Choose **Cancel work
   order**.
3. Choose **Request feedback**, tick **Invoice** only, and send the link. *Contractor:* submit an
   invoice of 3,000 with **Invoice type** "Cancellation charge".
4. *Finance:* choose **Convert to invoice**, **Save and match**, then **Review & approve** and
   **Approve invoice**.
5. Record another invoice of 800 ("Cancellation charge"). Open **Review & approve**.
6. Choose **Record obligation exception**. It shows an additional obligation of 300. Answer
   **Why is this obligation legitimate?**, choose **Authorise exception**, then approve the 800.
7. Record the financial closeout as in W14.

**What you should see**
- **Cancellation obligation assessment** card: Retained 3,500, Released 6,500; the commitment
  keeps 3,500 outstanding.
- After step 4, **Still retained for invoices** is 500. It is not released automatically.
- Step 5 is blocked: the invoice exceeds the retained obligation.
- After step 6 the 800 approves, and total consumed is 3,800.
- After closeout the work order stays **Cancelled**; it never becomes Completed.
- A "Final invoice" on a cancelled work order is always blocked.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W17. A general property with no financial management (property manager)

**Goal:** non-strata, non-financial jobs work as before, with no budget steps.
**Start:** Operations → **Requests** → **Log a job** on Scheme B.

1. Log the job, then on the request choose **Direct work**. A draft work order is created: open it
   with **View work order** in the **Work Order** card.
2. On the work order, **Select a contractor** and choose **Assign**, then enter **Amount (AUD)**
   and **Scope of work** and choose **Record quote**.
3. Approve as the policy requires, then **Preview & issue work order** and **Issue work order**.
4. Choose **Record completion** (on the contractor's behalf), then **Accept completion**.

**What you should see**
- No **Financial allocation** card on the request, no **Budget position** card, and no committee
  steps.
- The issue preview shows Financial allocation "Not required", and no commitment is created.
- After acceptance the header reads Completed and Financial **Not applicable**.
- (Known issue: the **Commercial Summary** shows Authorised total AUD 0.00 for a direct-work quote.)

☐ Pass ☐ Fail  Notes: ______________________________________________

### W18. Optional: a GST-registered scheme (finance / accountant)

**Goal:** on a registered scheme, budgets and commitments are measured excluding GST.
**Start:** Scheme C (Registered for GST), with the same budget starting position as Scheme A.

1. Get the 8,800 quote through **Request quotes** (W4–W8), recording it with its GST breakdown.
   Do not use **Direct work**: its quick quote form has no GST breakdown, and the work order is
   previewed with an authorised total of 0 (known issue). Run W9 with a quote of 8,800 (8,000 +
   800 GST). Run W10 with a variation of 2,200
   (2,000 + 200 GST); try it once without the GST breakout first.
2. Run W12 and W13 with invoices of 4,400 (4,000 + 400) and 5,500 (5,000 + 500).

**What you should see**
- Issue preview: Commitment valued "Excluding GST"; commitment **8,000**; Available **17,000**.
- The variation without a GST breakout is refused. With it, Authorised total 11,000 gross,
  10,000 on the budget basis; Available **15,000**.
- Budget figures match the W9–W14 table exactly (24,000 / 10,000 / 16,000 at the end). The
  supplier is owed the gross totals, and the GST goes to GST receivable.

☐ Pass ☐ Fail  Notes: ______________________________________________

### W19. Permission boundaries (several roles)

**Goal:** each role can do only what it should. Sign in as each role and try the action.

| # | Who | Try this | Expected |
|---|---|---|---|
| 1 | Tenant | Open the Operations requests page by its address | Sent back to the resident home page |
| 2 | Committee member | Open a staff work order page by its address | Sent back to the resident home page |
| 3 | Committee member | Open a request in Operations → Requests | Read-only: no Assignment card, no Arrange work, no Update status |
| 4 | Lot owner (not on the committee) | Look for **Committee Approvals**; open a committee request by its address | No menu item; "This committee approval request isn't available…" |
| 5 | Other-scheme committee member | Open Scheme A's committee request by its address | Same message; their own list is empty |
| 6 | Property manager | Look for **Record invoice**, **Approve invoice** and **Record financial closeout** | Not offered; the closeout panel says it needs the manage and approve financials permissions |
| 7 | Facility manager | Look for **Preview & issue work order** and the invoices section | Not offered |
| 8 | Facility manager | Cancel an issued work order | Not allowed: cancelling after issue needs issue authority |
| 9 | Anyone | Open a revoked or expired contractor link | "This submission link cannot be opened." |
| 10 | Staff from another organisation | Open any Scheme A work order by its address | "Work order not found." |

Rows 6–8 cannot be checked until the work-order redirect for property and facility managers is fixed
(see Known issues). Today they are sent back to the Dashboard on any work order page.

☐ Pass ☐ Fail  Notes: ______________________________________________

---

## Sign-off

| Walkthroughs | Result | Tested by | Date |
|---|---|---|---|
| Part A (W1–W6) | | | |
| Part B (W7–W8) | | | |
| Part C (W9–W15) | | | |
| Part D (W16–W19) | | | |
