# Phase 7 — SP98390 Acceptance Report (backend scope)

**Status:** Automated/sanitised-fixture pass complete, 10 December 2026. Real-document pass **not
yet run** — see "Real-document pass" below.

## Scope of this document

Per the onboarding backlog's Phase 7 entry, acceptance requires running the real SP98390 scenario
end-to-end and producing extraction accuracy / manual-intervention / discrepancy / reconciliation /
post-activation-validation reports, using the Phase 0 assessment's §6/§7 findings as the starting
discrepancy list. This round covers the **backend, automated, sanitised-fixture** portion only —
see `docs/architecture/onboarding-implementation-backlog.md`'s Phase 7 entry for why the customer-demo
UI is explicitly out of scope here (the onboarding wizard has no screens yet for financial setup,
reconciliation/exceptions, or approval/activation).

## Automated pass — sanitised, SP98390-shaped synthetic data

`test/integration/onboarding-acceptance-sp98390.test.ts` drives a full `NEW_SCHEME` session
through Phases 1–6 with invented figures preserving SP98390's real shape (8 lots / 1000 units of
entitlement, 2 funds, 7 of 8 lots in arrears, a lump aggregate creditor payable, provisional joint
ownership) — never the real customer's TFN, bank details, or owner names, continuing the
precedent `onboarding-phase0-assessment.md` itself set.

Results against §14's acceptance criteria:

| # | Criterion | Result |
|---|---|---|
| 1 | All 8 lots, exact 1000-unit entitlement schedule | **Pass** — asserted directly against `Space.entitlementValue` |
| 2 | Byte-identical duplicate file detected, not imported twice | **Pass** — `OnboardingDocumentService.register` already rejects a repeat `fileHash` within a session with 409; confirmed this was already built in Phase 1/2, not new this round |
| 3 | Opening fund equity from the correct source, not the intake form's mislabeled cash field | **Pass, with a caveat** — the mechanism correctly posts whatever `FinancialOpeningBalance.amount` is entered; verifying a human actually entered the *Fund Balances Statement* figure rather than the *Financial Intake Form*'s cash field is a reviewer discipline this report cannot itself assert (see `humanVerificationChecklist` and the real-document pass below) |
| 4 | True cash position and inter-fund relationship kept distinct from fund equity | **Pass** — `FinancialOpeningBalance` (equity) and the AP aggregate payable post to distinct accounts by construction; no code path conflates them |
| 5 | Outstanding creditor balance represented without double-counting | **Pass** — the Phase 4B double-posting guard rejects representing the same supplier+fund balance through both the lump and individually-posted migration paths; the aggregate path itself posts exactly once, idempotently |
| 6 | Levy arrears with principal/interest kept separate; excluded items stay excluded | **Pass** — `LotOpeningPosition.amountOwing` never carries interest by construction (decision #3); no code path adds an interest figure to it |
| 7 | Rescinded motions / passed special levy reflected with correct legal status | **Flagged, human-verified** — not automatable from extracted data alone; listed in `humanVerificationChecklist` |
| 8 | Ownership recorded as provisional, missing attachments flagged, never silently complete | **Pass** — `acceptance-report`'s `ownership.jointLotsWithUnverifiedSplit` lists any joint lot with an unset share; `documentCoverage.categoriesMissing` lists every one of the 14 expected document categories not yet covered |
| 9 | Reconciliation report re-derives totals and surfaces discrepancies | **Pass** — composes `OnboardingExtractionReviewService.getReconciliation` (cross-document field conflicts) and `FinancialsService.getReconciliation` (setup readiness) |
| 10 | Post-activation statements reconcile to the migration, not a hardcoded import | **Pass** — `GET .../financials/reports/balance-sheet` run post-activation shows `balanceCheckDifference: '0.00'` against the actually-posted journals |
| 11 | No fabricated data anywhere | **Pass** — activating without a required `lotFundSplits` surfaces the real `unresolvedLots` 422 from `OpeningJournalService`, never a defaulted split |

Full test/verification detail: 6 integration tests, all passing; `npx tsc --noEmit` and eslint
clean; full backend suite reconfirmed green (pre-existing, documented connection-pressure
flakiness in unrelated files excluded, each reconfirmed passing in isolation).

## Real-document pass — not yet run

The real SP98390 source documents (Strata Plan, lot entitlements CSV, both Stratafy intake forms,
Cash Management Report, two Fund Balances Statement versions, Levy & Arrears Position Report,
Reconciled Balance Sheet, Agreed Building Budget & Levy Schedule) were found to exist locally on
this machine, at the same path (`~/Downloads/`) the Phase 2 completion report used. Running the
live document-upload → AI extraction → review pipeline against them was **not performed this
round** — it uploads real customer PII through S3 and makes live AI calls, which is a
consequential, costly action distinct from the backend code changes this round otherwise makes,
and was deliberately left for an explicit decision rather than run silently. If/when run, its
results belong in a follow-up section here, continuing the same TFN/bank-account/owner-name
redaction discipline `onboarding-phase0-assessment.md` already established.

The Creditors Report (54 invoices, $8,731.80 lump) referenced throughout the worked example was
not found among the locally-held files list above — it may be named differently or need to be
re-located before a real-document pass can cover criterion 5 end-to-end.
