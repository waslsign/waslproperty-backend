# ADR-033: Negative Fund Opening Balances

**Status:** Accepted · **Date:** 11 December 2026 · **Milestone:** Onboarding (customer-demo
walkthrough, SP98390)

## Context

A real customer migration (SP98390 — "Amalt Ventures") surfaced an Administration Fund with a
closing balance of **-7,029.50** in its Fund Balance Statement, extracted at high confidence
directly from the source PDF's text. The fund is genuinely overdrawn at cutover — not an
extraction error — confirmed by the client: negative fund opening balances are a real scenario
schemes can arrive at WaslProp with (poor collections, overspending against budget, etc.), not an
edge case to be excluded.

The system as it stood rejected this in two places, both treating "fund opening balance < 0" as
categorically invalid:

1. `fundOpeningBalanceInputSchema.amount` (`financials.schemas.ts`) was `z.coerce.number()
   .nonnegative()` — the PATCH to record the balance failed with a generic 422 before the value
   was ever stored.
2. `FinancialOnboardingReadinessService`'s reconciliation check (`financials.service.ts`) had a
   dedicated `NEGATIVE_FUND_BALANCE` blocking error, so even bypassing (1) would have stopped
   activation at the Reconciliation step.

Both were consistent with every other money field in this codebase being modelled as a
non-negative magnitude (`amountOwing`/`creditBalance` kept as separate non-negative columns rather
than one signed figure, per the existing M16.1 precedent) — but a fund's opening balance is a
single figure representing the fund's actual cash/equity position at cutover, which can genuinely
be negative. There is no second "deficit" column to keep it non-negative in, the way lot positions
split owing/credit.

## Decision

**`FinancialOpeningBalance.amount` is a signed figure.** The input schema accepts any number
(`z.coerce.number()`, no `.nonnegative()`), the reconciliation's `NEGATIVE_FUND_BALANCE` check is
removed, and the Prisma model's doc comment is updated accordingly. No DB migration is needed —
the column was always `Decimal(12,2)` with no CHECK constraint (matching the existing
entitlementValue precedent noted in its original doc comment); only the Zod boundary and the
reconciliation check enforced non-negativity.

**The ledger itself still never stores a negative debit or credit** — that invariant
(`journalLineInputSchema`'s `(debit > 0) !== (credit > 0)`, both non-negative) is the General
Ledger's own universal double-entry rule and is not weakened. Instead,
`OpeningJournalService.generate()` now branches on the opening balance's sign when building the
fund's two lines: a positive balance debits fund cash / credits opening-balance equity (unchanged
from before); a negative balance **credits** fund cash / **debits** opening-balance equity, using
the absolute value in both columns — the standard double-entry treatment of an overdrawn asset
account (it now carries a credit balance) and a reduced accumulated surplus (a debit to equity).
This is the same "caller computes the correct sides, ledger only ever sees non-negative
magnitudes" discipline every other poster in this codebase already follows (e.g.
`generateMigratedPeriodSummaryJournal()`'s own `net > 0 ? ... : ...` equity-bridge branch).

## Consequences

- A scheme whose Administration or Capital Works fund is genuinely overdrawn at migration cutover
  can now complete onboarding — Financial Setup accepts the figure as entered from source
  documents, Reconciliation no longer blocks on it, and Activation posts a correctly-signed
  opening journal.
- Nothing about positive-balance behaviour changes — `amount > 0` still posts exactly the debit/
  credit pair it always did.
- Reporting that reads `FinancialOpeningBalance.amount` directly (rather than via the posted
  ledger) must treat it as signed from now on; the existing `FinancialSummaryFund.openingBalance`
  DTO already passes the raw decimal string through unchanged, so no further change was needed
  there — only call sites that implicitly assumed non-negative (the two removed above) needed
  updating.
- `SupplierOpeningPosition.amount` and `LotOpeningPosition.amountOwing`/`creditBalance` are
  unaffected by this ADR and remain non-negative — a payable or a lot's arrears/prepayment are not
  the same kind of figure as a fund's own cash/equity position, and no real scenario has surfaced
  requiring they become signed.
