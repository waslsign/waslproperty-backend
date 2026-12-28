# ADR-035: Maintenance Budget Valuation Basis and Scheme GST Registration Status

**Status:** Accepted (working default, needs accountant validation) · **Date:** 28 December 2026 ·
**Milestone:** Maintenance M7 (completion, invoice matching and financial closeout)

## Context

M7 approves work-order-linked supplier invoices and, in the same transaction, consumes the work
order's purchase commitment (client M7 §8). The client requires the commitment, its consumption
and budget "actual" to use one valuation basis (§9): "Do not blindly consume a gross invoice
amount against a net-of-GST budget commitment, or vice versa." So M7 had to establish what each
figure measures today.

What the code does today (approved baseline `c2b95ef`):

| Figure | Source | Basis today |
|---|---|---|
| Budget `actual` | `BudgetAvailabilityService.computeForBudgetLine` (`budget-availability.service.ts:79-97`): net debit movement on the budget line's own expense account | **Whatever approval posts to the expense account.** `SupplierInvoiceService.approve()` (`supplier-invoices.service.ts:247-259`) debits the expense account with `amount` (ex-GST) and posts `gstAmount` to `GST_RECEIVABLE` whenever `gstAmount > 0`. So actual is **net of GST** for every invoice. |
| Commitment amount | M6 issuance: `getCommercialSummary().authorisedTotal` (`work-order-variations.service.ts:149-190`) = `WorkOrder.estimatedCost` + Σ approved `amountDelta` | `estimatedCost` is copied from `ContractorQuote.amount` at award (`quote-rounds.service.ts:785`), and `amount` is the **GST-inclusive total** (`schema.prisma` ContractorQuote doc comment; `quotes.schemas.ts:42-48` validates `amountExclGst + gstAmount = amount`). Variations carry one `amountDelta` with no GST breakout. So M6 commits **GST-inclusive** amounts. |
| Budget `plannedAmount` | `FinancialBudgetLine.plannedAmount` | A planning figure; M2 documented it as having "no GST component" (`budget-availability.service.ts:13-20`). |
| Scheme GST registration | — | **Not represented anywhere.** The default chart of accounts provisions a `GST_RECEIVABLE` posting role (`default-account-template.ts:53`), so every scheme is effectively treated as GST-registered by `approve()`. ADR-031 flagged that the "this scheme doesn't claim GST" case had not been designed. |

**Finding: M6 is inconsistent for any scheme that recovers GST.** Example: an 8,800 quote
(8,000 + 800 GST) commits 8,800. An invoice for the same work posts 8,000 to the expense account.
If the commitment were consumed by the invoice's 8,800 gross, actual would rise by 8,000 while
outstanding fell by 8,800: available budget would wrongly rise by 800. If it were consumed by
8,000, an 800 "phantom" commitment would be left behind. For a scheme that cannot recover GST,
the expense is the gross amount, so a GST-inclusive commitment is correct. But `approve()` cannot
post that case today: it always splits GST out.

ADR-018 D6 already says GST must never be inferred from one scheme-level boolean, that it must be
scheme-specific and versioned (`effectiveFrom`/`effectiveTo`), and that it is computed per
transaction. Current evidence is that no WaslProp scheme is GST-registered.

## Decision

### 1. One valuation basis: the amount the invoice recognises in the expense account

The **budget valuation basis** of any maintenance figure is the amount that is (or will be)
recognised in the budget line's expense account:

- **GST recoverable** (the scheme is GST-registered on the invoice date): the GST-exclusive
  amount. GST is posted to `GST_RECEIVABLE`, so it is not an expense and not budgeted spend.
- **GST not recoverable** (the scheme is not registered): the GST-inclusive amount. GST is part of
  the cost.

Commitment amounts, commitment consumption and budget actual all use this basis. The accounts
payable liability is always the gross invoice total, whatever the basis. Gross liability = expense
(on the basis) + GST receivable (zero when not recoverable). This holds for every approved
invoice, and an assertion in the approval transaction checks it.

### 2. Scheme GST registration becomes explicit, versioned and dated

A new insert-only `GstRegistrationPeriod` table (per property) records `REGISTERED` or
`NOT_REGISTERED` with `effectiveFrom` and an optional `effectiveTo`. Periods never overlap
(checked under the `financial_configurations` row lock). The status on a date is the period
covering it, or **NOT_DECLARED** when no period covers it. A period cannot start on or before the
invoice date of any approved invoice on the property, so history is never reinterpreted
(`GST_REGISTRATION_BACKDATED`). Declaring a status requires `financials.approve`.

### 3. Invoice approval posts according to the status on the invoice date

| Status on invoice date | Posting | Stored `gstTreatment` | `recognisedExpenseAmount` |
|---|---|---|---|
| `REGISTERED`, GST > 0 | Dr expense `amount` + Dr GST_RECEIVABLE `gstAmount` / Cr AP `totalAmount` | `RECOVERABLE` | `amount` |
| `NOT_REGISTERED`, GST > 0 | Dr expense `totalAmount` / Cr AP `totalAmount` (no GST line) | `NOT_RECOVERABLE` | `totalAmount` |
| any, GST = 0 | Dr expense `totalAmount` / Cr AP `totalAmount` | `NO_GST` | `totalAmount` |
| `NOT_DECLARED`, GST > 0 | **Unchanged legacy posting** (as `REGISTERED`) for invoices not linked to a work order. Work-order-linked invoices are **blocked** (`GST_REGISTRATION_NOT_DECLARED`). | `RECOVERABLE` | `amount` |

Every existing property is `NOT_DECLARED`, so unrelated supplier invoices behave exactly as
before. Work-order-linked invoices with GST fail closed until the scheme declares its status,
because consuming a commitment needs a known basis.

### 4. Commitments carry their valuation basis

`PurchaseCommitment.valuationBasis` (`GST_INCLUSIVE` | `GST_EXCLUSIVE`) is new.

- **Existing rows** are backfilled `GST_INCLUSIVE`, which is what M6 actually committed. History
  is not rewritten.
- **At issuance** the basis comes from the status on the issuance date: `REGISTERED` gives
  `GST_EXCLUSIVE`; `NOT_REGISTERED` or `NOT_DECLARED` gives `GST_INCLUSIVE`. With
  `NOT_DECLARED`, the result is identical to M6 behaviour, and the issuance preview shows a
  warning.
- **`GST_EXCLUSIVE` amount** = the governing quote's `amountExclGst` + Σ the approved variations'
  new `amountDeltaExclGst`. When any component lacks a GST breakout, issuance is refused with the
  allocation checklist item `GST_BREAKOUT`. On a property that is `REGISTERED`, or on a work order
  whose commitment is `GST_EXCLUSIVE`, creating a variation requires the breakout.
- **Variation authorisation** adjusts the commitment by the delta on the commitment's own basis.
- **Approval-policy thresholds** keep evaluating the gross amount, unchanged. Authority limits
  remain about total contract value.

### 5. Controlled correction for basis mismatches (no silent rewrite)

When a `GST_INCLUSIVE` commitment backs a work order whose invoices are `RECOVERABLE`, approval is
blocked (`COMMITMENT_VALUATION_BASIS_MISMATCH`). This happens with legacy M6 commitments after the
scheme declares `REGISTERED`, and with commitments issued while the status was `NOT_DECLARED`.

The remedy is an explicit, audited action by a `financials.approve` holder:
`POST /work-orders/:id/commitment/valuation-basis-correction { authorisedTotalExclGst, reason }`.

- It writes one `ADJUSTED` event, `sourceType = 'VALUATION_BASIS_CORRECTION'`, amount =
  `authorisedTotalExclGst − committedAmount`, and sets `valuationBasis = GST_EXCLUSIVE`.
- It is allowed only while `consumedAmount = 0`. Otherwise mixed-basis consumption would already
  exist, and the case is referred to the accountant (`VALUATION_BASIS_CORRECTION_NOT_POSSIBLE`).
- The supplied figure must lie between `gross / 1.1` (rounded down to the cent) and `gross`, so the
  GST content cannot exceed 1/11.

The reverse case also blocks: a `GST_EXCLUSIVE` commitment with a `NOT_RECOVERABLE` invoice, for
example after deregistration. It is referred to the accountant, and no automatic conversion is
offered in M7.

### 6. Tax-invoice hygiene (warnings only)

For a `RECOVERABLE` invoice above AUD 82.50 including GST, a supplier record with no ABN raises
`TAX_INVOICE_DETAILS_MISSING`. This is a warning that must be acknowledged, because an input tax
credit generally needs a valid tax invoice (ATO). A GST amount that is not 10% of the ex-GST
amount (± 0.01), and is not zero, raises `GST_RATE_UNUSUAL`. This is a warning only, because
mixed taxable and GST-free lines are legitimate.

## Consequences

- Commitment, consumption and actual are on one basis by construction. The §17 acceptance
  figures hold on either basis. The main scenario uses a declared `NOT_REGISTERED` scheme, and a
  separate scenario uses a `REGISTERED` one.
- Generic accounts payable behaviour changes only for a property that explicitly declares
  `NOT_REGISTERED`, where GST is now correctly expensed instead of claimed. No existing property
  changes.
- Budgets for a `REGISTERED` scheme must be prepared GST-exclusive, and for a `NOT_REGISTERED`
  scheme GST-inclusive. This is documented in the UI copy but not enforced. `plannedAmount` has no
  basis flag.
- The schema migration sets `PurchaseCommitment.valuationBasis = GST_INCLUSIVE` for every
  existing row. It writes no event and changes no amount.

## Needs accountant / client validation

1. Expensing non-recoverable GST, and budgeting registered schemes ex-GST and unregistered schemes
   GST-inclusive.
2. The `NOT_DECLARED` default: legacy posting for unlinked invoices, but a block for
   work-order-linked invoices that carry GST.
3. Partial input-tax-credit apportionment, for example a scheme making input-taxed supplies. This
   is not supported: one scheme is either fully recoverable or not, by date.
4. Mid-year registration changes and BAS cycle. The `GstRegistrationPeriod` dates are recorded,
   but BAS reporting is out of scope.
5. The tax-invoice threshold (AUD 82.50 including GST) used for the warning.
6. Whether commitments created while `NOT_DECLARED`, on a scheme later declared `REGISTERED`,
   should be corrected in bulk by an accountant-run script instead of one at a time (the M7
   default).
