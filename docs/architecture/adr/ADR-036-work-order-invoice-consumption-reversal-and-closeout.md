# ADR-036: Work Order Invoice Approval, Commitment Consumption, Reversal and Financial Closeout

**Status:** Accepted (working default, needs accountant validation) · **Date:** 28 December 2026 ·
**Milestone:** Maintenance M7

## Context

`PurchaseCommitment` is an encumbrance-only side table (ADR-018 D4, M2). `SupplierInvoice`
approval is the accrual recognition event (ADR-031): Dr expense [+ GST receivable] / Cr accounts
payable. Payment allocation settles accounts payable: Dr AP / Cr fund cash. M7 links the two for
work-order invoices (client M7 §8, §10, §11, §12).

The baseline is missing these capabilities:

- There is no reversal for an **approved** supplier invoice. ADR-031 lists it as out of scope;
  only a `DRAFT` invoice can be voided.
- There are no credit notes.
- `SUPPLIER_INVOICE` and `SUPPLIER_PAYMENT_ALLOCATION` journals are **not** in the
  generic-reversal subledger guard (`ledger-posting.service.ts:439-449`). A manual journal
  reversal could therefore reverse an invoice's journal while the invoice stays `APPROVED`. This
  is the same desync class the guard already closes for levies and receipts.
- `consumeCommitment` closes a commitment automatically when outstanding reaches zero
  (`purchase-commitment.service.ts:756`).

## Decision

1. **Consumption happens only at invoice approval, in the same transaction as the journal.** The
   amount consumed is the invoice's budget-basis amount (ADR-035), which is exactly what was
   debited to the expense account. It is idempotent on `(commitmentId, 'SUPPLIER_INVOICE',
   invoiceId, 1)`, and the journal is idempotent on `(propertyId, 'SUPPLIER_INVOICE', invoiceId,
   1)` (ADR-021). Receiving, matching, extracting or acknowledging an invoice never consumes.
   Payment never consumes and never posts expense.

2. **An invoice never raises authority.** The remaining authority is:

   > `min(basis authorised total − Σ basis amounts of approved, unreversed linked invoices, commitment outstanding)`

   The authorised total is read from the commercial summary. For a cancelled work order, the
   remaining authority is the retained commitment outstanding. An invoice above the remaining
   authority is **blocked**. The remedies are:
   - a variation, through the existing workflow, for a live work order;
   - an **obligation exception**, for a cancelled work order. This is an insert-only
     `WorkOrderObligationException` tied to one invoice. It needs `financials.approve` +
     `work_orders.issue` and a reason, and passes the M2 over-budget gate. It writes an
     `ADJUSTED` event (`sourceType 'OBLIGATION_EXCEPTION'`). If the cancellation had closed the
     commitment, it also writes a `REOPENED` event.

   **No tolerance** exists, and none is configurable in M7.

3. **Lifecycle-managed commitments are not closed by consumption or adjustment reaching zero.**
   They stay `OPEN` at zero outstanding until financial closeout, which is the one event that
   closes them. This keeps "fully invoiced" distinct from "closed out". It also lets a reversal
   before closeout restore the consumption without reopening anything. Manual (non-lifecycle)
   commitments keep the existing auto-close behaviour.

4. **Minimum reusable accounts payable reversal.** `SupplierInvoiceService.reverse()`
   (`financials.approve`) reverses an `APPROVED` invoice with no `APPLIED` payment allocations.
   Allocations must be reversed first through the existing `reverseAllocation`. It uses
   `LedgerPostingService.reverseWithinTransaction`. The effective date defaults to today and must
   fall in an `OPEN` period; the original period is never reopened. It sets the new status
   `REVERSED` and stores `reversalJournalEntryId`, `reversedAt`, `reversedByUserId` and
   `reversalReason`.
   - `SUPPLIER_INVOICE` and `SUPPLIER_PAYMENT_ALLOCATION` join the subledger guard, so their
     journals can only be reversed through their own service.
   - A **supplier credit note** is handled as reversal plus a replacement invoice at the corrected
     amount. Partial credit notes as their own document type are deferred to M8.

5. **The effect of a reversal on a work-order invoice:**
   - **The work order is not financially closed** (the commitment is `OPEN`, the normal state
     before closeout): the same transaction writes `CONSUMPTION_REVERSED`. The amount is
     `+approvedBasisAmount`, with `sourceType 'SUPPLIER_INVOICE_REVERSAL'` and
     `sourceId = invoiceId`. Actual falls by X and outstanding rises by X, so available budget is
     unchanged. The authorised obligation still exists, and the supplier is expected to reissue.
   - **The work order is financially closed:** the GL reversal proceeds, because accounting must
     stay correctable. The commitment is **not** restored, and the match row records
     `consumptionRestored = false`. The work order shows a "post-closeout adjustment" flag. Any
     replacement cost is new expenditure: a new work order, or an unlinked invoice under
     `financials.approve`. Closeout is never silently reopened.

6. **Financial closeout is an explicit, insert-only, authorised event.** It is recorded as
   `WorkOrderFinancialCloseout`, needs `financials.manage` + `financials.approve`, and takes an
   optimistic `expectedReleaseAmount`. It confirms that no further obligations or invoices are
   expected. It releases the remaining outstanding (`RELEASED`, `sourceType
   'WORK_ORDER_FINANCIAL_CLOSEOUT'`), closes the commitment and freezes the work order. Unpaid
   approved invoices do **not** block closeout, because they are accounts payable, not
   encumbrance. The derived status is "Financially closed" only once the closeout exists **and**
   every approved linked invoice is fully paid. A commitment is never released because the work
   order became `COMPLETED`, nor because an invoice was received or paid.

7. **Deposit invoices** are blocked unless the completion policy sets
   `depositInvoicesPermitted = true`. When they are permitted they post like any invoice
   (expense on approval), not as a prepayment asset.

## Consequences

- There is never a committed state in which actual rose but outstanding did not fall, or the
  reverse. Both happen in one transaction, or neither does.
- The same row-lock order applies on every path (design doc §7): `work_orders` →
  `supplier_invoices` → `supplier_payments` → `purchase_commitments` → `financial_configurations`.
- Generic supplier invoices gain only the reversal action and the subledger guard. Their approval
  posting is unchanged (ADR-035 §3).

## Needs accountant / client validation

1. Treating a full reversal plus a replacement invoice as the M7 credit-note mechanism. Partial
   credit-note documents are deferred.
2. Expensing deposits at approval instead of recording a prepayment asset, and deposits being off
   by default.
3. The zero-tolerance default.
4. Allowing closeout while approved invoices are still unpaid, with "fully paid" derived
   separately.
5. The rule that reversal after closeout does not restore the commitment.
6. Obligation exceptions on cancelled work orders, including reopening a commitment the
   cancellation had closed.
7. No maker-checker separation between invoice entry and approval. The existing ADR-031
   capability split is kept, and the same `financials.approve` holder may enter and approve.
