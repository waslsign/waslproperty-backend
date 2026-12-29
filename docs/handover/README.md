# WaslProp Maintenance Workflow: Handover Documentation

This is the starting point for the maintenance workflow delivered in milestones M1–M7: a job goes
from a reported issue, through quotes, approval (including the strata committee), a formal work
order and its budget commitment, completion evidence and invoice matching, to payment and
financial closeout. M8 covers acceptance and handover.

Start with the document for your role. Each one is short and links to the detail it needs.

## Milestones at a glance

| Milestone | What it delivered | Status |
|---|---|---|
| M1 | Maintenance foundation and security: staff **Log a job**, assignment with notifications, reporter on-behalf-of, location display, Emergency / Urgent / Routine, route and permission fixes | Approved |
| M2 | Financial and budget integration: fund, account and budget-line allocation on a job; live available budget; purchase commitments | Approved |
| M3 | Committee management and approval policies: scheme committees, approval bands, committee portal, secure email link with one-time code | Approved |
| M4 | Quotations and communication: GST breakdown, quote revision, contractor clarifications, reject all quotes and re-quote, job rejection, manual quote documents | Approved |
| M5 | AI quotation intelligence: AI reading of quote documents and an editable AI comparison, always reviewed by a person | Approved |
| M6 | Work order issue and budget commitments: formal versioned work order PDF, contractor delivery, automatic commitment, variations, cancellation assessment | Approved |
| M7 | Completion and financial closeout: completion evidence and acceptance, contractor submission links, invoice matching and approval, payments, reversals, GST registration, closeout, full history | **Awaiting approval** (committed locally) |
| M8 | End-to-end acceptance and documentation: test infrastructure fixes, these handover documents, full regression, live walkthrough rehearsal ([report](../architecture/maintenance-m8-completion-report.md)) | Awaiting approval |

## Client, strata committee and managers

| Document | What it is for |
|---|---|
| [client-acceptance-walkthroughs.md](client-acceptance-walkthroughs.md) | Step-by-step browser scripts, by role, to accept each capability, with expected figures and a pass/fail line |
| [Maintenance: End-to-End Flows](../guides/maintenance-end-to-end-flows.md) | Plain-language guide to how each flow works, who can do what, and a worked money example |
| [traceability-sign-off.md](traceability-sign-off.md) | One row per client requirement with where it was delivered, how to see it, its status and a sign-off box |
| [deferred-and-open-items.md](deferred-and-open-items.md) | Everything still open or deferred, grouped by who needs to act |
| Public website Help Centre, maintenance pages | Screen-by-screen help. Held on the unmerged website update branch; M7 content stays hidden until M7 is approved, then its wording is aligned with the M7 screens (M7 report §15) |

## Accountant

| Document | What it is for |
|---|---|
| [Maintenance: End-to-End Flows](../guides/maintenance-end-to-end-flows.md), sections 4–8 and the worked example | Invoice approval, reversals, cancellation, closeout and GST effects in plain language |
| [deferred-and-open-items.md §2](deferred-and-open-items.md#2-needs-accountant-confirmation) | The accounting defaults that need your confirmation |
| [ADR-035](../architecture/adr/ADR-035-maintenance-budget-valuation-basis-and-gst-registration.md) | Budget valuation basis and scheme GST registration |
| [ADR-036](../architecture/adr/ADR-036-work-order-invoice-consumption-reversal-and-closeout.md) | Invoice consumption, reversal, obligation exceptions and closeout |
| [ADR-018](../architecture/adr/ADR-018-ledger-policy-recommendations.md) | Ledger policy, including commitments that never post to the ledger (D4) |
| [ADR-031](../architecture/adr/ADR-031-accounts-payable-foundation.md) | Accounts payable foundation |
| [M7 completion report](../architecture/maintenance-m7-completion-report.md) §6 and §13 | GST posting rules and the live acceptance balances |
| [Financial requirements traceability](../architecture/financial-requirements-traceability.md) | Status of the FIN requirements, including FIN-015, 016, 017, 020 and 025 |

## Developers and operations

| Document | What it is for |
|---|---|
| [Client gap analysis](../architecture/maintenance-workflow-client-gap-analysis.md) | The original 81 requirements (§3), the 16 client decisions (§1a) and the milestone plan (§12) |
| Completion reports: [M1](../architecture/maintenance-m1-completion-report.md), [M2](../architecture/maintenance-m2-completion-report.md), [M3](../architecture/maintenance-m3-completion-report.md), [M4](../architecture/maintenance-m4-completion-report.md), [M5](../architecture/maintenance-m5-completion-report.md), [M6](../architecture/maintenance-m6-completion-report.md), [M7](../architecture/maintenance-m7-completion-report.md) | What each milestone built, tested and accepted, with its limitations |
| Design documents: [M3](../architecture/maintenance-m3-architecture-design.md), [M4](../architecture/maintenance-m4-architecture-design.md), [M5](../architecture/maintenance-m5-architecture-design.md), [M6](../architecture/maintenance-m6-architecture-design.md), [M7](../architecture/maintenance-m7-architecture-design.md) | Architecture, data model, lock order and the documented defaults (M7 §26) |
| [ADR index](../architecture/adr/) | Accounting and ledger decisions; ADR-018, 021, 031, 035 and 036 matter most here |
| `src/openapi/paths/` | API reference for every route; a contract test keeps it in step with the code |
| `.env.example` and `src/config/env.ts` | Configuration. M7 §3.3 lists the maintenance settings |
| [Test infrastructure note](../architecture/test-infrastructure-connection-pool-debt.md) | History of the full-suite flake. M8 found the real cause (test server port collisions, not the database pool) and fixed it; see register R-33 |
| [deferred-and-open-items.md §5](deferred-and-open-items.md#5-engineering) | Engineering follow-ups |

**Operations checks before any hosted release** (detail in the M6 §18 and M7 §3.3 reports):

- Hosted environments must not run in development mode. The development-only switches (link
  capture, fault injection) refuse to start when the environment looks hosted; confirm the hosted
  settings in each environment (register EN-01).
- Outbound email status is recorded as Sent, Failed or Suppressed. "Sent" means the mail provider
  accepted it, not that it reached the inbox (EN-06).
- Contractor submission links last 14 days by default (maximum 30).
- Storage cleanup relies on exact keys, because the storage role cannot list objects (EN-16).

## Source versions

The documents describe backend `86fa725` and frontend `2dc4d88` (the local M7 commits), plus the
M8 test-infrastructure changes. Nothing has been pushed or deployed.
