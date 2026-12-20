# ADR-034: Automatic Chart of Accounts & Posting Profile Provisioning, and Accounting Period Suggest/Confirm

**Status:** Accepted · **Milestone:** Onboarding (customer-demo walkthrough, SP98390)

## Context

The SP98390 live walkthrough surfaced two related gaps that stopped a real migration from
reaching Activation, both for the same underlying reason: a brand-new organisation has nothing a
human configured yet, and nothing in onboarding was filling that gap automatically.

1. **No Chart of Accounts, no posting profile.** A new organisation has no
   `AccountTemplate`/`AccountingAccount` rows and no `PostingProfileRule` rows at all. Activation
   failed with "No posting profile account is configured" and no guided way to fix it from inside
   onboarding — the reviewer would have had to leave the wizard, hand-build a Chart of Accounts and
   wire every posting role, then come back.
2. **No accounting period.** Posting an opening journal at cutover (or, for a mid-year migration,
   at the financial-year start date too) requires an `AccountingPeriod` row covering that date.
   Nothing in onboarding created one, so Activation's own reconciliation check had no period to
   find and failed with no actionable next step.

## Decision

### Automatic Chart of Accounts & Posting Profile Provisioning

`FinancialProvisioningService` (`financial-provisioning.service.ts`) makes a minimal, correct
Chart of Accounts and posting profile appear automatically, in two halves:

- **`ensureSharedChartOfAccounts()`** — called from `FinancialsService.startSetup()` and
  `updateFinancialYear()`, before any fund exists. Provisions the organisation's configured
  template (or the built-in default, created once per organisation via
  `AccountTemplateService.ensureDefaultForOrganisation()`), then wires every posting role that is
  never fund-scoped in this codebase (`OPENING_BALANCE_EQUITY`, `UNAPPLIED_CASH`,
  `ACCOUNTS_PAYABLE`, `GST_RECEIVABLE`, `GST_PAYABLE`, `SUSPENSE`, `INTER_FUND_TRANSFER`) by
  matching account **code** against the built-in template's own well-known codes
  (`SHARED_ROLE_BY_CODE` in `default-account-template.ts`).
- **`ensureFundAccounts()`** — called from `FinancialsService.addFund()`/`updateFund()`, once a
  fund actually exists. Provisions exactly the three roles every real poster in this codebase
  resolves *with* a `financialFundId` — `FUND_CASH`, `LOT_LEVY_RECEIVABLE`, `LEVY_INCOME` — each
  getting its own dedicated account named after the fund (e.g. `1100-ADM`, `1200-ADM`, `4100-ADM`
  for an Administration fund), so every new fund is activation-ready the moment it's created.

Role-wiring only ever matches the built-in template's own codes — an organisation's custom
template is provisioned exactly as authored, but its roles are never guessed at. Guessing which
arbitrary custom account backs, say, `OPENING_BALANCE_EQUITY` would itself be the kind of
fabricated, customer-specific inference this change must not introduce; an organisation building
its own template is the "customisation" this capability defers to a human for, and it can reuse
the same well-known codes if it wants automatic wiring too.

Idempotency is load-bearing throughout, since onboarding may resume at any step and call
`addFund`/`updateFund` again:

- `AccountTemplateService.ensureDefaultForOrganisation()` / `.provision()` already skip any code
  that exists.
- `PostingProfileService.ensure()` (new) only ever creates a rule that is missing — it never
  replaces one a human (or an earlier run of this same provisioning) already set.
- `ensureFundAccounts()` keys idempotency on the posting-profile rule, not the account code: if a
  `(role, fund)` rule already exists, that role is a complete no-op, so a resumed or retried
  `addFund` never creates a second, orphaned account.

Nothing here touches `FinancialOpeningBalance`/`LotOpeningPosition`/`SupplierOpeningPosition` — a
fresh Chart of Accounts starts with no balance of its own; the fund's real opening balance stays
exactly where Financial Setup already put it.

### Accounting Period Suggest/Confirm

`AccountingPeriodsService` gains two new operations, exposed as:

- `GET /properties/{propertyId}/financials/periods/suggested` (`suggestForFinancialYear()`) —
  computes a `SuggestedAccountingPeriodView` for the one period spanning the scheme's entire
  financial year (`financialYearStartDate`–`financialYearEndDate`): `NOT_ENOUGH_INFO` if the
  financial year isn't fully recorded yet, `MISSING` if confirming would open a new period,
  `OPEN`/`CLOSED` if an exact-match period already exists, or `CONFLICT` if an existing period
  overlaps the range without matching it exactly (never silently resolved — flagged for the
  reviewer).
- `POST /properties/{propertyId}/financials/periods/suggested/confirm` (`confirmSuggested()`) —
  reviewer-triggered only, **never** called automatically by posting or activation (an earlier,
  eager version of this broke the core ledger test suite by conflicting with hand-created periods
  — see the git history of this file). Idempotent for an already-open exact match; rejects `CLOSED`
  (direct the reviewer to the real reopen action, which requires a reason) and `CONFLICT` without
  attempting to resolve either automatically.

Both routes require `financials.manage` (not `financials.approve`, unlike every other period
action) — this is a narrowly pre-validated, system-computed suggestion scoped to exactly the
financial year already entered in Financial Setup, not freeform period/history management.

### Reconciliation gate

`FinancialsService.getReconciliation()` now requires an OPEN accounting period covering **both**
the cutover date and, for a mid-year migration where it differs, the financial-year start date
(the fund-opening-equity posting date) — the same two dates Activation's opening journal(s)
actually post at. Missing or closed coverage pushes `ACCOUNTING_PERIOD_MISSING` /
`ACCOUNTING_PERIOD_CLOSED` into the reconciliation errors, which blocks
`submitForFinancialApproval`/`activate()`/the standalone `/financials/activate` endpoint the same
way every other reconciliation error already does. The error message points the reviewer at
confirming the suggested period in Financial Setup.

## Consequences

- A brand-new organisation with no Chart of Accounts can now complete onboarding without a human
  leaving the wizard to hand-build one — Financial Setup provisions a default template and wires
  every role Activation needs, and every fund created afterward gets its own Cash/Receivable/
  Income accounts automatically.
- Every fund now automatically gets a `LEVY_INCOME` posting-profile rule as soon as it's created.
  A test (or a real scenario) whose premise is "no posting profile configured" must now remove the
  auto-provisioned rule explicitly to simulate that state — it's no longer the organisation's
  default.
- Activation cannot succeed until a reviewer has explicitly confirmed the suggested accounting
  period (or manually created an equivalent one) — this is an intentional extra step, not a
  regression: it surfaces the same requirement the ledger always had (an OPEN period covering the
  posting date), just earlier and with an actionable fix, instead of a low-level ledger rejection
  after the reviewer has already clicked Activate.
- Confirming the suggested period opens one period spanning the *entire* financial year. A scheme
  that later wants multiple, narrower periods (e.g. monthly) must create them in the remaining,
  non-overlapping part of the year — the suggest/confirm flow does not preclude a finer-grained
  calendar, it just never invents one.
