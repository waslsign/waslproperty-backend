# ADR-031: Accounts Payable Foundation

**Status:** Accepted · **Date:** 9 December 2026 · **Milestone:** M16.8+

## Context

`PostingRole.ACCOUNTS_PAYABLE` has existed in the schema since M16.1, reserved but with zero
producers — WaslProp had no concept of a supplier, a payable invoice, or a payment made *out* of
a scheme's funds, only money coming *in* (Receipts/PaymentAllocation, ADR-026). The onboarding
backlog's Phase 4A calls for exactly this foundation, driven directly by the real SP98390
migration case: a Creditors Report naming 54 outstanding supplier invoices ($8,731.80 total) that
need to be represented in WaslProp without fabricating detail the source document doesn't give,
and without conflating a historical balance migration with a live, native transaction.

This phase also required WaslProp's first GST posting logic of any kind — `GST_PAYABLE`/
`GST_RECEIVABLE` were likewise reserved-but-unused roles before this milestone.

## Decision

**A supplier invoice has two mechanically distinct posting paths, never just a label
difference.** A native invoice (`source: CREATED`) is created `DRAFT`, with no ledger effect, and
only posts — `Dr expenseAccount (ex-GST) [+ Dr GST_RECEIVABLE if GST applies] / Cr
ACCOUNTS_PAYABLE (total)` — on an explicit `approve()` call, the first real producer of
`PostingRole.ACCOUNTS_PAYABLE`. A migrated invoice (`source: MIGRATED_OPENING_BALANCE`) never
passes through that workflow: it posts immediately at creation, `Dr OPENING_BALANCE_EQUITY (total,
no GST line) / Cr ACCOUNTS_PAYABLE (total)`, and is only creatable while the property's
`FinancialConfiguration.status` is not yet `ACTIVE` — the same freeze
`FinancialsService.assertMutable` already enforces on `LotOpeningPosition`. Reusing that existing
gate, rather than inventing a parallel state machine keyed to `OnboardingSession`, keeps the
"opening position becomes historically fixed at activation" invariant in exactly one place.

**GST posts as a separate `GST_RECEIVABLE` line on a native invoice: `Dr expenseAccount (ex-GST) +
Dr GST_RECEIVABLE (GST amount) / Cr ACCOUNTS_PAYABLE (total)`.** This is the correct treatment for
a GST-registered owners corporation claiming input tax credits on scheme expenses, per ATO
guidance on strata/OC GST treatment. **This needs explicit validation against the client's actual
GST-registration status before this ships to a real GST-registered scheme** — it is implemented
now as the technically-correct default, fail-closed (an unconfigured `GST_RECEIVABLE` posting
profile throws `ConflictError`, exactly like every other role, never silently absorbing GST into
the expense amount instead). A migrated invoice never posts a separate GST line at all — it is a
balance migration representing a liability already incurred before WaslProp existed, not a live
GST-claim event, matching the backlog's own worked example (Step 4: a single Dr equity / Cr
payable entry, no GST split).

**Invoice-level migration and lump/aggregate migration are deliberately two different
mechanisms, never collapsed into one.** Where a Creditors Report gives real per-invoice detail
(SP98390's 54 invoices), each becomes its own `SupplierInvoice` row with `source:
MIGRATED_OPENING_BALANCE` and its own `invoiceNumber`, posting its own individual journal — 54
separate, reconcilable GL entries, not one lump sum. Where only an aggregate balance is known
(no invoice-level detail available at all), a new `SupplierOpeningPosition` row —
the AP-side mirror of `LotOpeningPosition` — records it, bridged into the GL via
`OpeningJournalService.generateSupplierOpeningJournal`, a new method using its own
`AP_OPENING_BALANCE` idempotency key so it can never collide with, or re-trigger, the existing
lot/fund opening journal's `OPENING_BALANCE` key. **`invoiceNumber` is required even for a
migrated invoice** — a balance with no captured invoice number is routed to the aggregate
`SupplierOpeningPosition` instead of a fabricated per-invoice row, upholding the same "never
fabricate invoice numbers/dates" constraint the backlog states explicitly.

**Payment allocation on the payable side is explicit-only — no oldest-due-first
auto-allocation.** Unlike Receipts' AR-side `autoAllocate` (ADR-026), a `SupplierPayment` is
applied only to invoice(s) the payer names. Suppliers are normally paid against a specific named
invoice (often because the supplier's own remittance advice names it), never FIFO-aged the way
owner receivables are. Each `SupplierPaymentAllocation` posts `Dr ACCOUNTS_PAYABLE / Cr
FUND_CASH` for its own amount, cross-fund allocation rejected, mirroring `ReceiptsService`'s own
cross-fund rejection and reversal-in-place discipline exactly — this extends ADR-026's existing
precedent rather than re-deriving allocation semantics independently.

**`Supplier` is property-scoped**, not organisation-scoped — consistent with every other
financial-domain entity in this schema (`BankAccount`, `AccountingAccount`, `LotOpeningPosition`):
the chart of accounts and fund structure are per-scheme, so a supplier shared across an
organisation's properties would still need separate posting-profile resolution per property
regardless. A managing agent servicing many schemes with the same national supplier re-enters
that supplier (and re-masks its bank details) per property — accepted as the cost of staying
consistent with the rest of the financial domain rather than introducing the first
organisation-scoped-but-property-used entity in it.

**Bank-detail masking is a direct reuse of `maskAccountIdentifier`**, not a new rule — a
supplier's bank account identifier is masked to its last 4 characters before persisting, exactly
like `BankAccount.accountIdentifierMasked`; the raw value is never stored or echoed back.

**Capability gating follows the existing three-tier split exactly, with no new capability
names.** Supplier CRUD sits on `financials.manage` (reversible, pre-posting data). Invoice
approval/migration, payment recording, allocation, and the opening-journal bridge all post to the
immutable ledger, so they sit on `financials.approve` — mirroring Receipts' own
`financials.manage`-vs-`financials.approve` split precisely.

## Consequences

- `ACCOUNTS_PAYABLE` and `GST_RECEIVABLE` now have real producers; both still fail closed with a
  clear `ConflictError` if a property hasn't configured a posting-profile account for them, rather
  than silently guessing an account.
- No AP invoice/payment reversal mechanism exists yet beyond voiding a never-posted `DRAFT`
  invoice and reversing a payment allocation — reversing an already-*approved* invoice's GL effect
  is out of scope for this foundation milestone, the same way levy/receipt reversal was added as a
  separate, later piece of work rather than shipped on day one.
- Financial migration posting logic proper (the worked debit/credit example spanning opening
  equity, pre-cutover period summaries, owner receivables, and this phase's supplier payables) is
  Phase 4B's concern, separately blocked on that worked example's sign-off — this phase only
  supplies the AP data model and posting mechanics 4B will call into.
- **Outstanding validation needed before this GST treatment goes live for a real scheme**: confirm
  the scheme's GST registration status with the client; if a scheme is not GST-registered, its
  posting profile should simply have no `GST_RECEIVABLE` rule configured, which already fails the
  invoice closed rather than posting an incorrect GST claim — but the client-facing UX for "this
  scheme doesn't claim GST" (as opposed to "GST isn't configured yet") has not been designed.
