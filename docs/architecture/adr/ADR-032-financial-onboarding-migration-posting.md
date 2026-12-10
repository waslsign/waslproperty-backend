# ADR-032: Financial Onboarding Migration Posting

**Status:** Accepted · **Date:** 10 December 2026 · **Milestone:** Phase 4B (onboarding backlog)

## Context

Phase 4B was blocked since Phase 4A on product-owner sign-off of a worked debit/credit example
for migrating a mid-year scheme — SP98390, cut-off 20 November 2026, financial year 1 September
2026 – 31 August 2027 (see `docs/architecture/onboarding-implementation-backlog.md`'s Phase 4B
entry). That worked example is now approved. Implementing it against the actual codebase surfaced
two gaps the example's prose didn't resolve on its own:

1. `OpeningJournalService.generate()` posted fund opening equity and lot receivables as one
   combined journal at one effective date. The worked example needs fund equity posted at the
   financial-year start and a second, new kind of journal (pre-cutover income/expense) posted at
   the cutover date — two dates, two journal kinds.
2. `SupplierInvoiceService.createMigrated()` always posts its own GL journal per invoice. The
   worked example's 51-invoice creditor balance needs each invoice recorded for later
   settlement/audit, but only **one** lump GL entry (via the existing Phase 4A aggregate
   `SupplierOpeningPosition` mechanism) — using `createMigrated()` for all 51 would post 51 real
   GL entries, exactly the transaction-level fabrication the brief forbids. Nothing in the
   existing code also prevented a human from double-posting the same creditor balance through
   both mechanisms at once.

## Decision

**Fund-equity and lot-receivable postings split into two independently-keyed journals only when
their dates genuinely differ.** `generate()` gained an optional `fundOpeningEffectiveDate` input.
Omitted (the default for every scheme whose financial year starts exactly at its cutover), it
behaves exactly as before — one combined journal, one key (`OPENING_BALANCE`). Supplied and
distinct, fund lines post separately (`OPENING_BALANCE_FUNDS`, dated at the financial-year start)
from lot lines (`OPENING_BALANCE`, unchanged key, dated at the cutover). Zero regression risk for
every existing caller: the new behaviour is additive and opt-in.

**A new journal type, `MIGRATED_PERIOD_SUMMARY`, carries the pre-cutover current-financial-year
activity as one per-fund total.** `OpeningJournalService.generateMigratedPeriodSummaryJournal()`
reads operator-entered `MigratedPeriodSummaryLine` rows (`LEVY_INCOME` or `EXPENSE`, never
inferred), resolves `PostingRole.LEVY_INCOME` (reserved since schema inception, its first real
producer here) for income lines and the line's own `expenseAccountId` for expense lines — the same
"caller picks the account" pattern `SupplierInvoice.expenseAccountId` already uses, since an
expense category varies per line rather than mapping to one fixed role. Each fund's net
(income − expense) is balanced by an automatic `OPENING_BALANCE_EQUITY` counter-entry for that same
fund — the identical double-entry mechanic `generate()` already applies to its own fund/lot lines,
not a new kind of invented data: the operator supplied every income/expense amount explicitly, and
the balancing entry is simply its other side.

**The "many invoices, one lump GL entry" case gets its own method,
`SupplierInvoiceService.bulkRecordMigratedInvoices()`, instead of reusing `createMigrated()`.** It
records each `SupplierInvoice` row (`source: MIGRATED_OPENING_BALANCE`) for operational
tracking/settlement but posts no journal at all — the GL effect comes solely from a matching
aggregate `SupplierOpeningPosition` lump row, posted once. `createMigrated()` itself is unchanged
and keeps posting its own journal per call, for the case where a small number of invoices should
each carry its own real GL entry.

**A double-posting guard closes the gap between the two supplier-migration mechanisms.**
`SupplierInvoiceService.createMigrated()` and `SupplierOpeningPositionService.bulkSet()` each
reject (409) creating an entry for a `(supplierId, financialFundId)` pair the other mechanism
already covers. `bulkRecordMigratedInvoices()` is deliberately exempt from this check — it is
designed to coexist with a matching lump position, by construction, since it never posts its own
GL entry.

## Consequences

- `OpeningJournalService.generate()`'s return type changed from a single `JournalEntryView` to
  `JournalEntryView[]` (one item in the default case, two when split) — the only call sites were
  `ledger.controller.ts` (response now `{ items: [...] }`) and `OnboardingSessionService.activate()`
  (return value already unused). The sibling frontend's `generateOpeningJournal` API wrapper was
  updated to match; no other consumer existed yet.
- `OnboardingSessionService.activate()` composes two more conditional, idempotent steps
  (`generateMigratedPeriodSummaryJournal`, and the fund/lot split via `fundOpeningEffectiveDate`),
  following the exact "resumable, not monolithically atomic" discipline established in Phase 6.
- New model `MigratedPeriodSummaryLine`, gated by the same `FinancialConfiguration`/
  `assertMutable` freeze as `LotOpeningPosition`/`SupplierOpeningPosition` — editable only
  pre-`ACTIVE`, frozen once activated.
- Still open, same as ADR-031 left it: GST treatment on migrated balances and the AP
  data-model's broader rollout remain subject to the same not-yet-validated-against-a-real-client
  caveats already recorded there — this ADR doesn't change that.
