# WaslProp Maintenance: End-to-End Flows

See also: [docs/handover/README.md](../handover/README.md)

A short guide to how a maintenance job moves from a reported issue to its final payment in
WaslProp. Each flow lists the steps, who does them and what you end up with. The Help Centre
(`/help/maintenance-from-request-to-closeout`) has a page for each stage with screen-by-screen
detail.

**Three rules apply to every flow:**

- **Commitments are not spending.** Issuing a work order *reserves* budget (a purchase
  commitment). It becomes *actual* spend only when an invoice is approved. Available budget is
  always: **planned − actual − outstanding commitments**.
- **Each event is separate.** Completion acceptance, invoice approval, payment and financial
  closeout are four separate steps. One never triggers another.
- **AI only assists.** AI can read quotes and invoices and draft a quote comparison. A person
  reviews every value. AI never ranks contractors, approves, posts, consumes budget or pays.

## The whole lifecycle

```mermaid
flowchart TD
    A[Request logged<br/>priority, assignee] --> B[Financial allocation<br/>fund, account, budget line]
    B --> C[Quotes<br/>RFQ links, optional AI extraction and comparison]
    C --> D{Approval policy<br/>amount band and budget}
    D -->|manager / signature| E[Quote approved<br/>work order Ready]
    D -->|committee required| D2[Committee votes<br/>secure link + one-time code] --> E
    E --> F[Issue work order<br/>PDF + purchase commitment]
    F --> V[Variation?<br/>approved: commitment adjusted]
    V --> F
    F --> G[Progress and completion<br/>contractor link or staff, evidence checklist]
    G --> H[Completion accepted]
    F --> I[Invoices recorded and matched<br/>against authorised amount]
    H --> I
    I --> J[Invoice approved<br/>expense posted + commitment consumed]
    J --> K[Payments recorded]
    J --> L[Financial closeout<br/>unused commitment released]
    K --> M([Financially closed<br/>closeout done and all invoices paid])
    L --> M
    F -.->|cancel| X[Cancelled with retained obligations] -.-> I
```

## Who holds which permission (defaults)

| Action | Permission | Default holders |
|---|---|---|
| Log, triage, assign a request; submit to committee | `maintenance.manage` | Property Manager, Facility Manager, org Owner/Admin |
| Financial allocation; enter, link or reject invoices | `financials.manage` | org Owner/Admin |
| Request and compare quotes | `quotes.manage` | Property Manager, org Owner/Admin |
| Select/approve a quote; approve a variation | `quotes.approve` | Property Manager, org Owner/Admin |
| Committee vote | `committee.decide` | Committee Member |
| Issue a work order; grant an evidence exception | `work_orders.issue` | Property Manager, org Owner/Admin |
| Progress, completion acceptance, contractor links | `work_orders.manage` | Property Manager, Facility Manager, org Owner/Admin |
| Approve or reverse invoices; record payments; GST registration | `financials.approve` | org Owner/Admin |
| Financial closeout | `financials.manage` + `financials.approve` | org Owner/Admin |
| Approval policy and completion requirements | organisation role Owner/Admin | — |

Organisations can grant extra permissions to a property role in Settings → Roles and Permissions.

---

## 1. Request → Quote → Approve → Issue

1. A resident reports an issue (Report an Issue), or staff use **Log a job**.
2. Staff set the priority (Emergency, Urgent or Routine), assign it, and allocate it to a
   **fund, expense account and budget line**. The available budget is shown straight away.
3. **Request quotes** sends each eligible contractor a secure link. Staff can also record a
   quote received by email, and ask clarification questions.
4. On **Compare Quotes**, each quote shows its amount (excluding and including GST), compliance
   and **budget impact**. Optionally, AI extracts fields from quote documents and drafts a
   comparison. A person accepts or corrects each field. The comparison never ranks contractors.
5. Staff **select a quote**. The approval policy's amount band decides what follows: nothing,
   approval, a WaslSign signature, or a **committee decision**. A band can also require the
   committee whenever the spend would exceed the available budget.
6. Committee members vote through a secure email link after entering a one-time code, or in the
   committee portal. Revising a quote cancels approvals given on the old figures.
7. Staff with issue authority **issue the work order**. They review the formal preview, confirm
   the site contact and access, and check the budget impact.
8. Issuing re-checks approvals and contractor compliance. It then stores an immutable PDF,
   creates **one purchase commitment** for the total authorised, and emails the contractor a
   secure document link.

**Who:** maintenance and quote staff; approvers or the committee; a work order issuer.
**Result:** an issued work order, with the budget reserved and the document delivered.

## 2. Variation

1. On the issued work order, choose **+ Record variation**.
2. Describe the change and enter the amount. A GST breakout is required if the property is
   GST-registered.
3. Review the commercial impact preview and submit it for approval.
4. The variation follows the same approval policy as a quote, including committee review where
   required.
5. On approval, the commitment is adjusted by the amount, exactly once.
6. A new version of the work order document is generated and sent to the contractor
   automatically.

**Who:** `work_orders.manage` records it; `quotes.approve` (or the committee) approves it.
**Result:** a higher total authorised and commitment. A pending variation changes nothing.

## 3. Completion and evidence

1. The organisation (or property) sets **completion requirements** by job category, for
   example two completion photos and a compliance certificate. With no policy, nothing is
   mandatory.
2. Staff choose **Request feedback** to email the contractor a secure, expiring link (14 days by
   default).
3. The contractor verifies with a one-time code and submits progress updates or a completion
   report with photos and documents. No account is needed.
4. Staff can also record progress or completion themselves, for reports made by phone.
5. Staff review the report against the checklist. They can reject unsuitable evidence, request
   changes, or grant an exception (`work_orders.issue`, with a reason) where the policy allows
   it.
6. **Accept completion** moves the work order to Completed. It is refused while mandatory
   evidence is missing. Expired contractor credentials show a warning only.
7. The reporter is notified. If the policy asks for feedback, they can rate the work from 1 to 5.

**Who:** `work_orders.manage`; the contractor via link; the resident who reported it.
**Result:** verified, accepted work. No invoice approval, payment or budget release happens yet.

## 4. Invoice → Match → Approve → Pay

1. The contractor is linked to the property's **supplier** record (staff only; never inferred
   from a name or ABN).
2. The invoice arrives in one of three ways: staff record it, staff link an existing draft, or
   the contractor submits it through an invoice link and staff convert it.
3. Optionally, AI extracts the invoice fields. Staff accept or correct them before they are
   applied.
4. Matching compares the invoice with the **authorised expenditure**: original quote plus
   approved variations, minus invoices already approved, which gives the remaining authority.
5. **Blocking** findings must be fixed first, with no tolerance. Examples: over the remaining
   authority, a duplicate, the wrong supplier or currency, GST arithmetic errors, a closed
   accounting period, or a final invoice before completion is accepted. **Warnings** must be
   acknowledged.
6. **Approve invoice** (`financials.approve`) runs in one transaction. It posts the expense and
   accounts payable journal and consumes the same amount from the commitment. Either both happen
   or neither does.
7. Payments made through the bank are **recorded** against the invoice, in full or in part:
   Approved → Partially paid → Fully paid. Recording a payment never changes the budget.

**Who:** `financials.manage` (intake); `financials.approve` (approval and payments).
**Result:** the expense is recognised once, the budget is not double counted, and what is owed is
tracked to zero.

## 5. Credit or reversal

1. If payments were recorded against the invoice, reverse those payment allocations first.
2. Choose **Reverse** on the approved invoice and give a reason.
3. An offsetting journal posts in an open period. The original is never edited.
4. **Before closeout:** the consumed commitment is restored, so the work stays budgeted for the
   corrected invoice.
5. **After closeout:** nothing is restored, and the work order is flagged as adjusted after
   closeout.
6. A supplier credit note is handled as a full reversal plus a replacement invoice. Partial
   credit notes are not yet supported.

**Who:** `financials.approve`.
**Result:** corrected ledger and budget figures, with the full trail kept.

## 6. Cancellation with retained obligations

1. **Cancel work order** needs a reason. Once the work order has been issued, it also needs
   `work_orders.issue`.
2. If budget is committed, staff assess what is still owed: work performed, cancellation
   charges, materials and other obligations. Otherwise they confirm "No obligations remain".
3. The retained amount stays committed. The rest is released, which needs `financials.manage` +
   `financials.approve`. Without those permissions, everything is retained.
4. Staff send the contractor an invoice-only link, or record the invoice themselves, typed as a
   **Cancellation charge** or **Retained obligation**.
5. The invoice is matched against the retained amount. If it is larger, an **obligation
   exception** (`financials.approve` + `work_orders.issue`, with a reason) authorises the extra
   amount, subject to the budget check.
6. The work order stays Cancelled for good. Any remaining retained amount is released at
   financial closeout.

**Who:** an issuer or manager to cancel; finance approvers to release and for exceptions.
**Result:** the contractor is paid what is genuinely owed, and nothing more stays reserved.

## 7. Financial closeout

1. Open the work order's financial closeout panel. It shows a checklist and the amount that can
   be released.
2. Checks: completion accepted (or obligations assessed if cancelled), mandatory evidence
   satisfied, no draft invoices, no unprocessed contractor invoices and no pending variations.
3. Unpaid **approved** invoices do not block closeout. They are amounts owed, not budget
   reservations.
4. Confirm that no further obligations and no further invoices are expected, then close out
   (`financials.manage` + `financials.approve`).
5. The unused commitment is released and the commitment is closed. Contractor links are revoked
   and the work order is frozen: no new invoices, variations or cost changes. Payments and
   reversals remain possible.
6. The work order shows **Financially closed** once every approved invoice is fully paid.

**Who:** finance approvers.
**Result:** the budget reflects only real spend. The History tab holds the complete record: the
request, quotes, committee decisions, documents, variations, evidence, invoices, journals,
payments, commitment movements and closeout.

**Two status tracks.** The *operational* stage covers the work: work in progress, completion
submitted, changes requested, completion accepted. The *financial* stage covers the money:
awaiting invoices, invoice review, outstanding obligations, partially paid, fully paid,
financially closed.

## 8. GST registration effects

1. In the property's General Ledger Settings, a `financials.approve` holder declares **Registered**
   or **Not registered** for GST, with an effective-from date. Before that, the status is
   **Not declared**.
2. **Registered:** supplier GST is recoverable (posted to GST receivable). Commitments and budget
   actuals are measured **excluding GST**, so budgets should be prepared ex-GST. Quotes and
   variations need a GST breakout.
3. **Not registered:** GST is part of the cost. Commitments and actuals are measured **including
   GST**, so budgets should be prepared GST-inclusive.
4. **Not declared:** commitments include GST. A work order invoice carrying GST is blocked until
   a status is declared.
5. A status cannot start on or before an already approved invoice's date, so history is never
   reinterpreted.
6. A commitment issued before the property was declared Registered can be corrected once, with a
   reason, while nothing has been consumed from it ("Correct valuation basis").
7. Out of scope: BAS preparation or lodgement, and partial input-tax-credit apportionment.

**Who:** `financials.approve`.
**Result:** commitment, consumption and actual always use the same basis, so available budget is
never distorted by GST.

---

## Worked example (Not registered scheme)

Budget line (repairs and maintenance, Admin Fund) planned **50,000**. Before this job: actual
**15,000**, and an unrelated work order's commitment of **10,000**.

| Step | Commitment for this job | Actual | All outstanding commitments | **Available** |
|---|---|---|---|---|
| Starting position | — | 15,000 | 10,000 | **25,000** |
| Quote 8,000 (incl. GST 727.27) approved and issued | 8,000 | 15,000 | 18,000 | **17,000** |
| Variation +2,000 approved | 10,000 | 15,000 | 20,000 | **15,000** |
| Progress invoice 4,000 approved (consumes 4,000) | 6,000 left | 19,000 | 16,000 | **15,000** |
| Pay 4,000 | 6,000 left | 19,000 | 16,000 | **15,000** |
| Completion accepted; final invoice 5,000 approved (consumes 5,000; total consumed 9,000) | 1,000 left | 24,000 | 11,000 | **15,000** |
| Financial closeout releases 1,000 | 0 (closed) | 24,000 | 10,000 | **16,000** |
| Pay 5,000 | — | 24,000 | 10,000 | **16,000**, financially closed |

Approving an invoice moves money from "committed" to "actual", so available budget stays the same.
Only closeout gives back the unused 1,000. Payments never change the budget. Because the scheme is
not registered, the GST in each invoice is part of the expense.

**Registered variant.** The same job on a GST-registered scheme is measured excluding GST. A quote
of 8,800 (8,000 + 800 GST) commits **8,000**. A 2,200 variation (2,000 + 200 GST) brings the
commitment to 10,000. Invoices of 4,400 and 5,500 post 4,000 and 5,000 to expense and 400 and 500
to GST receivable. The budget figures in the table above are the same; the amounts owed to the
supplier are the gross totals (4,400 and 5,500).
