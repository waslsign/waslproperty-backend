# Maintenance / Workflow Request Module — Client Gap Analysis

**Status: DISCOVERY ONLY — no application code, schema, infrastructure, or workflow configuration was changed to produce this report. Nothing has been committed, pushed, or deployed. This document is the complete deliverable of a read-only audit and is subject to review/approval before any implementation work begins.**

## 0. Assessment scope and provenance

| | |
|---|---|
| Client document | `/Users/hamza.tariq/Downloads/Workflow Request module specifications (1).docx` (confirmed byte-identical, via MD5, to the `(2)` and un-numbered copies in the same folder — one source document, three downloaded copies) |
| Backend repo | `/Users/hamza.tariq/wasl/waslproperty/waslproperty-backend` |
| Backend branch / HEAD | `feature/scheme-onboarding-phase1-foundation` @ `0a0a177a726efb2014e19e5aa4659281760e47c9` |
| Frontend repo | `/Users/hamza.tariq/wasl/waslproperty/waslproperty-frontend` |
| Frontend branch / HEAD | `feature/scheme-onboarding-phase1-foundation` @ `7df044c95ec530924988e5cc43b730857033a466` |
| Method | Five independent read-only audits (client-document extraction; backend workflow-core; backend financial-integration; backend AI/communications/documents/audit-trail; frontend), cross-referenced into one traceability matrix. No code modified, no dependencies installed, nothing executed beyond existing non-destructive test suites' static inspection. |

**Revision note (2026-12-22):** The client has reviewed this report and approved the overall architectural direction (extend the existing maintenance/quotes/work-orders/contractors/approval-policy/financial modules — no parallel workflow engine). §1a below records the 16 confirmed product decisions that followed that review and supersedes some of §14's open questions. §12/§13 have been replaced with the resulting 8-milestone roadmap (M1–M8). §3's traceability matrix and its coverage summary are unchanged by this revision — the 5 REQUIRES VERIFICATION rows will be updated once M1 implementation and browser validation are complete, per the forward-reference note at the end of §3. This revision is itself still a documentation-only change: no application code, schema, or infrastructure has been touched.

---

## 1. Executive summary

WaslProp already operates a mature, fully-wired maintenance-to-work-order domain: job intake, RFQ/quoting with secure token-based external contractor access, contractor compliance/eligibility enforcement, an amount-banded approval-policy engine, in-app notifications, and a generic activity/audit trail — all covered by substantial integration test suites. Of the 81 individually assessable client requirements extracted from the specification document, **13 are fully implemented today, 20 are partially implemented, 1 exists on the backend only, 42 are not implemented, and 5 require further verification before a status can be assigned** (see §3 for the full matrix and tally).

The single largest gap is financial: **no maintenance job or work order carries any link to a Fund, GL account, or budget line today, and no "committed/encumbered" concept exists anywhere in the codebase.** This is not an oversight to work around — WaslProp's own (unbuilt) architecture documents already specify almost exactly the entity the client is asking for (`PurchaseCommitment`, ADR-018 D4), so the financial build is additive to an existing, deliberately read-time-computed accounting model, not a redesign of it (§6).

The second-largest gap is **the Strata Committee as a feature**: a `COMMITTEE_MEMBER` role and its capabilities already exist, but no committee-specific entity, dashboard, external (no-login) approval link, or committee notification channel exists anywhere — while the exact secure, token-based, unauthenticated pattern needed to build one (the RFQ contractor-response flow) already exists in production and is directly cloneable (§4, §8, §9).

A third theme spans AI: the client's "AI quote comparison" need actually splits across two already-separate WaslProp AI subsystems — a one-shot document-interpretation pipeline (reusable for reading quote PDFs, needs only a new schema/prompt) and a conversational, tool-gated, explicitly non-ranking assistant (already has a read-only quote-comparison tool). Neither is wired to quote **attachment content** yet, and AI-assisted contractor discovery (explicitly labelled "Nice-to-Have" by the client) would require a wholly different capability — external web/registry search — that the existing AI integration does not provide at all (§7).

**Recommendation**: extend the existing `maintenance` / `quotes` / `quote-rounds` / `work-orders` / `contractors` / `approval-policy` modules — do not build a parallel workflow engine (§9). The existing explicit per-entity state-transition tables, the approval-policy/workflow-mode resolution already used by three call sites, and the proven RFQ-token external-access pattern are the right foundations to extend.

---

## 1a. Client decisions and confirmed product direction (2026-12-22)

Following review of this report, the client confirmed the overall architectural direction (extend the existing `maintenance` / `quotes` / `work-orders` / `contractors` / `approval-policy` / `financials` modules — no parallel workflow module or new workflow engine) and made the following 16 product decisions. These are **approved direction**, not proposals — they resolve several of §14's open questions (cross-referenced there) and now govern the roadmap in §12/§13. Items not covered by a decision below remain open per §14.

1. **Scope**: the maintenance module supports both general property management and strata management on one codebase.
2. **Strata-specific conditionality**: committee approval and statutory-fund allocation are conditional/configurable capabilities, not hard-wired into every job — a general-property job never sees them.
3. **Budget formula (resolves §14 Q22)**: accrual-based. `Available Budget = Approved Budget − Actual Recognised Expenses − Outstanding Commitments`. "Actual Recognised Expenses" means invoice-approved (accrual), not payment-allocated (cash) — paying an already-recognised invoice must not reduce available budget a second time.
4. **`PurchaseCommitment`**: build per the existing ADR-018 architecture (encumbrance-only). Commitments never post a GL journal entry.
5. **Allocation granularity**: financial allocation happens at job level (so a manager can check available budget before requesting quotes), and the verified allocation carries forward unchanged into the resulting work order and invoice(s).
6. **Invoicing flexibility**: partial/progressive invoicing, approved variations, cancellations, credit adjustments, and release of unused commitment are all in scope.
7. **Event separation**: work completion, invoice approval, and actual payment remain three distinct events/statuses (not collapsed) — this matches the existing `SupplierInvoice`/`SupplierPayment` accrual/cash separation already in the codebase (§6).
8. **Committee management scope (expands beyond this report's original §9 recommendation)**: build committee management as a **reusable, scheme-level capability**, not a maintenance-request-scoped feature. The maintenance module is the first consumer of it, not its owner.
9. **Approval-policy extension**: extend the existing `approval-policy` engine (§4, §8) with committee-requirement, expenditure-threshold, delegated-authority, and authorised-emergency-pathway dimensions, rather than building a separate committee-approval engine.
10. **Committee request integrity**: every committee approval request must carry explicit decision authority, individually scoped access, a versioned submission pack, and full audit history. A material change to the underlying quotation information must invalidate the stale approval/pack version.
11. **Channel (resolves §14 Q17, Q19)**: the existing responsive web portal plus the existing secure token-based external contractor access is the channel for this release. Native mobile apps and push notifications are explicitly deferred pending further client agreement and are **not** to be counted as fulfilling any requirement in the interim.
12. **Externally-received quotes (resolves §14 Q16, partially)**: manual attachment of an externally-received quotation is in scope for the core release. Automated inbound-email parsing is deferred (tracked under "future initiatives" below).
13. **AI reuse (resolves §14 Q15)**: reuse the existing AI document-intelligence pipeline and Wasl AI conversational assistant for quotation extraction/comparison (§7) — no new AI platform. Human review is mandatory before anything AI-touched reaches a committee.
14. **Completion evidence**: required completion evidence (photos/invoices/certificates) is configurable by job category and organisation policy, not a fixed checklist applied to every job regardless of relevance.
15. **Contractor/Supplier relationship (resolves §14's Ticket 6 dependency)**: establish a reusable relationship between the `Contractor` and `Supplier` models that prevents duplicate vendor records, without a wholesale restructuring of either model.
16. **Non-regression**: all existing maintenance/quotes/work-order/contractor workflows, data, and backward compatibility must be preserved throughout.

**Revised roadmap structure** (replaces the original 3-phase/14-ticket structure in §12/§13):

| Milestone | Scope |
|---|---|
| M1 | Maintenance foundation and security |
| M2 | Financial and budget integration |
| M3 | Committee management and approval policies |
| M4 | Quotation and communication enhancements |
| M5 | AI quotation intelligence |
| M6 | Work order issuance and budget commitments |
| M7 | Completion and financial closeout |
| M8 | End-to-end client acceptance and documentation |
| *Future initiatives (not milestoned)* | AI contractor discovery; native mobile applications; push notifications; automated inbound-email processing |

**Current status**: M1 only is approved to proceed, per explicit client instruction. M2–M8 remain gap-analysis/roadmap only until each is separately approved — see §12 for the full breakdown and §13 for ticket-level detail re-mapped into this structure.

---

## 2. Current implementation overview

WaslProp's backend already implements, end to end, a four-entity procurement chain for facilities work:

- **`MaintenanceRequest`** (`src/modules/maintenance/`) — the job log. Created by residents (via the Owners Portal) or any authenticated org staff member (no capability gate on creation today), with category/priority/description/photo-attachment capture, explicit status transitions (`NEW → UNDER_REVIEW → IN_PROGRESS → RESOLVED → CLOSED`, with `CANCELLED` reachable from any non-terminal state), and notifications fired to the reporter on every status change.
- **`ContractorQuote` / `QuoteRound`** (`src/modules/quotes/`) — RFQ creation, contractor invitation by email with a high-entropy single-use token (only the SHA-256 hash is ever persisted server-side), a fully public/unauthenticated contractor response page, award with re-checked compliance eligibility at award time, and atomic "no concurrent double-award" guarantees.
- **`WorkOrder` / `WorkOrderVariation`** (`src/modules/work-orders/`) — created automatically on quote award (or directly, for the "Direct Work" procurement path), with its own explicit status machine (`DRAFT → READY → SCHEDULED → IN_PROGRESS → COMPLETED`, `CANCELLED` from any non-terminal state), contractor assignment gated by a real eligibility engine, and a variations sub-flow with its own approval-policy-governed workflow.
- **`Contractor`** (`src/modules/contractors/`) — a directory with real search, plus a fully built-out compliance/credential subsystem (licence/insurance/certification tracking, expiry-aware status derivation, configurable BLOCK/WARN enforcement, periodic expiry notifications).

Cross-cutting: a generic **approval-policy** engine (amount bands → required workflow mode: none / approval / signature / approval-then-signature) used identically by quote award, direct work, and variations; a generic **activity/audit-trail** mechanism already covering every entity type in this domain; an **in-app notification** system already wired into every major event; and two separate **AI subsystems** — a one-shot document-interpretation pipeline (used today for onboarding documents, not yet for quotes) and a read-only, tool-gated conversational assistant with an explicit non-ranking guardrail.

What this chain does **not** touch at all: the financials module (`src/modules/financials/` — budgets, funds, chart of accounts, posting profiles, supplier invoices/payments, GL). The two domains are completely disjoint today — `WorkOrder` has no FK into financials, and the `Contractor` and `Supplier` models are two unrelated vendor records even when they represent the same real-world business.

On the frontend, every one of the above backend capabilities has a real, API-wired screen (no mocked data was found anywhere in the operations/contractors/quotes screens) — but several client-requested capabilities have **no frontend entry point despite backend readiness** (internal job creation), and others have **no frontend AND no backend** (budget linkage, committee screens, Q&A, ratings). Two pre-existing frontend routing inconsistencies affecting the `COMMITTEE_MEMBER` role were incidentally discovered during this audit (§11) — unrelated to the client's requirements but relevant to any committee-feature build.

---

## 3. Client requirements traceability matrix

Legend: **FULLY IMPLEMENTED** · **PARTIALLY IMPLEMENTED** · **BACKEND ONLY** · **FRONTEND ONLY** · **NOT IMPLEMENTED** · **REQUIRES VERIFICATION**. M = Mandatory, O = Optional/Nice-to-Have (per the client document's own two explicit optionality markers — see §0 of the client-extraction pass; everything else used imperative "must/allow" language and was treated as mandatory).

### 3.1 Job log creation and intake

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-01-01 | Internal team member can create a job | M | `MaintenanceService.create()`, `maintenance.service.ts:106-169` — no capability gate, any authenticated staff user can already call it | **Not found** — `useCreateMaintenanceRequest` used only by `ReportIssuePage.tsx` (resident route); `ManagerRequestsListPage.tsx` has no create action | **BACKEND ONLY** | Add an internal "Log a job" screen reusing the existing form/hook | High |
| REQ-01-02 | Owner/customer submits job via Owners Portal | M | `assertResidentCanReport`, `maintenance.service.ts:80-104` | `ReportIssuePage.tsx`, full hook-backed flow incl. attachments | **FULLY IMPLEMENTED** | None | Done |
| REQ-01-03 | Owner/customer submits job via Mobile App | M | Same REST API (channel-agnostic) | No native app exists; the resident form is mobile-responsive web only | **REQUIRES VERIFICATION** | Clarify whether "Mobile App" = responsive web (already met) or a native/installable app (not started) | High (scope-defining) |
| REQ-01-04 | Scheme (SP number) captured | M | `propertyId` FK only; no separate SP-number field on the request itself | `propertyId` select, `ReportIssuePage.tsx:185-230` | **PARTIALLY IMPLEMENTED** | Confirm/display the property's scheme code on job detail views | Low |
| REQ-01-05 | Lot / common-property location captured | M | `spaceId` optional FK | `spaceId` select, `ReportIssuePage.tsx:232-248` | **PARTIALLY IMPLEMENTED** | Verify common-property locations are modelled as selectable Spaces | Low |
| REQ-01-06 | Category field | M | `MaintenanceCategory` enum (10 values), `schema.prisma:3757` | Chip-select, `ReportIssuePage.tsx:275` | **FULLY IMPLEMENTED** | Client never defined its own taxonomy — confirm the existing 10 values are acceptable | Low |
| REQ-01-07 | Description field | M | `description` ≤4000 chars | Textarea, `ReportIssuePage.tsx:316` | **FULLY IMPLEMENTED** | None | Done |
| REQ-01-08 | Urgency field, 3-value (Emergency/Urgent/Routine) | M | `MaintenancePriority` enum is 4-value (`LOW/MEDIUM/HIGH/URGENT`), no workflow consequence tied to it | Chip-select over same 4-value enum | **PARTIALLY IMPLEMENTED** | Decide enum/label remap; decide whether urgency should drive SLA/escalation/bypass behaviour | Medium |
| REQ-01-09 | Photo/attachment upload | M | `MaintenanceAttachmentsService`, S3 presign/register, image-only | `PhotoPicker`, max 5, `ReportIssuePage.tsx:338` | **FULLY IMPLEMENTED** | None (PDF support is a separate need, see §10) | Done |
| REQ-01-10 | Reporter contact details captured | M | Derived from the authenticated user, not a free-text field | No separate contact field found | **PARTIALLY IMPLEMENTED** | Clarify whether account-derived identity is sufficient or an editable contact field is needed | Low |
| REQ-01-11 | New job auto-set to "New/Logged" | M | `status` forced to `NEW` on create | Status badge reflects it | **FULLY IMPLEMENTED** | Cosmetic label only ("NEW" vs "New / Logged") | Done |
| REQ-01-12 | Unique Job ID auto-generated | M | `publicReference`, "MR"-prefixed, server-generated | Assumed displayed per platform convention | **FULLY IMPLEMENTED** | None | Done |

### 3.2 Assignment and team member controls

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-02-01 | Assign job to a specific internal team member | M | **Not found** — no `assignedToUserId`/assignee field exists on `MaintenanceRequest` or `WorkOrder`; only contractor assignment exists (`WorkOrdersService.assignContractor`, `work-orders.service.ts:350-405`) | **Not found** — no assignee picker anywhere; `ContractorAssignmentPanel.tsx` is contractor-only | **NOT IMPLEMENTED** | New FK + update endpoint + capability + assignee-picker UI | High |
| REQ-02-02 | Assignment triggers notification to assignee | M | Notification infra (`notifyUser`) is mature and proven, but nothing to assign yet | `NotificationsPage.tsx` + bell, fully wired | **NOT IMPLEMENTED** | Trivial once REQ-02-01 exists — call `notifyUser` in the new assign method | High |
| REQ-02-03 | Checkbox: "Notify Strata Committee that this job has been logged" | M (ticking is optional) | **Not found** | **Not found** | **NOT IMPLEMENTED** | Depends on a committee notification channel existing at all (§7–§9) | Medium |
| REQ-02-04 | Ticked checkbox sends automated FYI to committee | M (once ticked) | **Not found** | **Not found** | **NOT IMPLEMENTED** | Same dependency as REQ-02-03 | Medium |

### 3.3 Budget and Chart of Accounts linking

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-03-01 | Link job to a Fund | M | `FinancialFund` model exists and is mature elsewhere; **zero FK from `WorkOrder`/`MaintenanceRequest`** | **Not found** anywhere in operations UI | **NOT IMPLEMENTED** | Add `financialFundId` FK (recommend at WorkOrder/commitment level, §9) + fund-selector UI | High |
| REQ-03-02 | Link job to GL Code | M | `FinancialBudgetLine.accountId` is the existing pattern; no equivalent on `WorkOrder` | **Not found** | **NOT IMPLEMENTED** | Add `accountId` (or `financialBudgetLineId` directly) FK | High |
| REQ-03-03 | Live available-balance view | M | **Not found** — no "available budget" computation exists anywhere in the codebase | **Not found** | **NOT IMPLEMENTED** | Depends on REQ-03-01/02 + the Commitment entity (§6) | High |
| REQ-03-04 | Available Budget formula | M | Formula unimplemented, but WaslProp's own architecture docs already spec the equivalent entity (`PurchaseCommitment`, ADR-018 D4) | **Not found** | **NOT IMPLEMENTED** | Build `PurchaseCommitment` + read-time aggregation (§6, full detail) | High |
| REQ-03-05 | Over-budget warning | M | **Not found**; enforcement level (hard block vs. soft warning) unspecified by client | **Not found** | **NOT IMPLEMENTED** | Depends on REQ-03-04; needs client decision on enforcement level | Medium |

### 3.4 Contractor search and AI discovery

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-04-01 | Search and attach one or more contractors | M | `ContractorsService.list()` real search, `contractors.service.ts:30-69` | `ContractorsListPage.tsx` real search; multi-select checklist in `RequestQuotesPage.tsx:216-304` | **FULLY IMPLEMENTED** | None | Done |
| REQ-04-02 | Manually add a new contractor | M | Contractor create service | `AddContractorPage.tsx`, full 3-step wizard | **FULLY IMPLEMENTED** | None | Done |
| REQ-04-03 | AI search for local trade contractors by trade/postcode | **O** (explicit Nice-to-Have) | **Not found** — confirmed zero AI/contractor-search integration | **Not found** | **NOT IMPLEMENTED** | Requires a genuinely different capability class — external web/business-registry search, not the existing DeepSeek document/tool AI (see §7) | Low |
| REQ-04-04 | Auto-populate discovered contractor details | **O** | **Not found**, same dependency | **Not found** | **NOT IMPLEMENTED** | Same as REQ-04-03 | Low |

### 3.5 Request for quotation and submission

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-05-01 | Send RFQ via email | M | `QuoteRoundsService.inviteContractors` + `quote-rounds.email.ts` | `RequestQuotesPage.tsx` | **FULLY IMPLEMENTED** | None | Done |
| REQ-05-02 | Send RFQ via mobile push notification | M | **Not found** — no push infra at all | No native app | **NOT IMPLEMENTED** | Gated on a native mobile app + push infra existing (large, separate stream) | Low (deferred) |
| REQ-05-03 | RFQ email includes app-install prompt | M | N/A | N/A | **NOT IMPLEMENTED** | Depends on a mobile app existing to prompt installation of | Low (deferred) |
| REQ-05-04 | Contractor submits quote via Contractor Mobile App | M | Public REST API already supports this channel-agnostically | No native app; **equivalent mobile-responsive web flow is fully implemented** (`RfqResponsePage.tsx`, unauthenticated, token-based) | **NOT IMPLEMENTED** (as literally specified) / substitute exists | Confirm with client whether the existing secure web-link flow satisfies this without a native app | High (clarify, likely closeable without new build) |
| REQ-05-05 | Contractor submits quote by email reply with PDF | M | **Not found** — no inbound email capability exists at all (the only webhook found is an *outbound* delivery-status receiver) | N/A | **NOT IMPLEMENTED** | Requires new inbound-email infrastructure (significant) | Medium |
| REQ-05-06 | System auto-parses/links the emailed quote | Ambiguous priority | **Not found**, depends on REQ-05-05 + AI extraction wiring | N/A | **NOT IMPLEMENTED** | Treat as an enhancement on top of REQ-05-05, not a blocker | Low |
| REQ-05-07 | Manual attach/link of emailed quote by "the agent" | M (fallback) | A manual, non-round "Direct Work" quote-entry path exists but a generic "link an externally-received quote to a job" action distinct from that was not confirmed | Not confirmed | **REQUIRES VERIFICATION** | Clarify "the agent" vs. "team member" (role-naming ambiguity); confirm whether Direct Work already satisfies this | Medium |

### 3.6 AI quote comparison and contractor Q&A

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-06-01 | Generate AI side-by-side comparison once sufficient quotes received | M (threshold undefined) | `get_quote_comparison_facts` tool exists — reads already-structured DB fields only, never PDF content | "Analyse with Wasl AI" button, `QuoteComparisonPage.tsx:389-405` | **PARTIALLY IMPLEMENTED** | Wire the AI document-interpretation pipeline to quote PDFs (schema/prompt only, no new plumbing); decide a minimum-quote trigger if required | High |
| REQ-06-02 | Comparison includes cost incl. GST | M | `ContractorQuote.amount`/currency captured and surfaced; no PDF-derived GST breakdown | Surfaced via the AI tool | **PARTIALLY IMPLEMENTED** | Same as REQ-06-01 | High |
| REQ-06-03 | Comparison includes scope breakdown | M | `proposedScope` free text captured and surfaced | Surfaced | **PARTIALLY IMPLEMENTED** | Structured breakdown needs PDF extraction | Medium |
| REQ-06-04 | Comparison includes exclusions | M | `exclusions` field captured and surfaced | `RfqResponsePage.tsx` field exists | **PARTIALLY IMPLEMENTED** | Same as REQ-06-01 | Medium |
| REQ-06-05 | Comparison includes licence/insurance status | M | `get_quote_comparison_facts` pulls **real, authoritative** compliance eligibility (better than PDF-derived) | Surfaced | **FULLY IMPLEMENTED** | None | Done |
| REQ-06-06 | Comparison includes warranty | M | `warranty` field captured and surfaced | `RfqResponsePage.tsx` field exists | **PARTIALLY IMPLEMENTED** | Same as REQ-06-01 | Medium |
| REQ-06-07 | Comparison includes quote validity date | M | **Not found** — no validity-date field on `ContractorQuote` | **Not found** | **NOT IMPLEMENTED** | Add field to quote submission + comparison tool | Medium |
| REQ-06-08 | Comparison includes budget impact | M | **Not found** — depends on §3.3's budget linkage | **Not found** | **NOT IMPLEMENTED** | Depends on REQ-03-04 | High |
| REQ-06-09 | Comparison flags scope mismatches / red flags | M | **Not found** — the existing tool explicitly never ranks/scores/flags | **Not found** | **NOT IMPLEMENTED** | New analysis logic, built on top of PDF extraction | Medium |
| REQ-06-10 | AI summary fully editable before sending | M (explicit human-in-loop) | A directly reusable pattern exists (onboarding extraction-review field-level correction, `onboarding-extraction-review.service.ts`) but is not wired to quotes | Current AI output is read-only chat, not an editable structured artifact | **PARTIALLY IMPLEMENTED** | Wire the onboarding correction pattern to a new quote-comparison-summary entity | High |
| REQ-06-11 | Send clarification questions to contractors | M | **Not found** — no message-thread/clarification model anywhere | **Not found** | **NOT IMPLEMENTED** | New entity + RFQ-token-authenticated contractor reply surface | Medium |
| REQ-06-12 | Q&A deliverable via email | M | **Not found**, same dependency | N/A | **NOT IMPLEMENTED** | Same as REQ-06-11 | Medium |
| REQ-06-13 | Q&A deliverable via mobile notification | M | **Not found**, + push infra dependency | N/A | **NOT IMPLEMENTED** | Same as REQ-06-11 + mobile/push (deferred) | Low |
| REQ-06-14 | Contractor replies logged against quote | M | **Not found**, but the activity-log mechanism is mature and trivially extensible once REQ-06-11 exists | N/A | **NOT IMPLEMENTED** | Same as REQ-06-11 | Medium |

### 3.7 Committee review, approval and rejection

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-07-01 | System sends submission pack to committee | M | **Not found** — no committee notification channel | **Not found** | **NOT IMPLEMENTED** | Foundational for all of §3.7 | High |
| REQ-07-02 | Committee acts via Portal | M | `COMMITTEE_MEMBER` role + capabilities exist (`quotes.approve` etc.) | No purpose-built committee portal; a `COMMITTEE_MEMBER` can *incidentally* reach the staff `WorkOrderDetailPage` today (see §11 inconsistency) | **PARTIALLY IMPLEMENTED** | Build a purpose-built, scoped committee view rather than relying on the incidental staff-page access | High |
| REQ-07-03 | Committee acts via Mobile App | M | N/A | No native app | **NOT IMPLEMENTED** | Deferred with other mobile items | Low |
| REQ-07-04 | Committee acts via Email link | M | **Not found** — but the exact pattern needed (`tokens.ts` RFQ hashed-token + unauthenticated `*-public.routes.ts`) already exists and is directly cloneable | **Not found** | **NOT IMPLEMENTED** | Clone the RFQ public-token pattern for committee approval | High |
| REQ-07-05 | Committee can comment/communicate with manager | M | **Not found** — no comment/thread model on quotes/requests | **Not found** | **NOT IMPLEMENTED** | New entity | Medium |
| REQ-07-06 | Committee approves a specific quotation | M | Generic `quotes.approve` capability + approve action work for any holder, incl. `COMMITTEE_MEMBER` by default | `QuoteWorkflowSection.tsx` approve button (generic, not committee-specific UX) | **PARTIALLY IMPLEMENTED** | Confirm/define behaviour of non-selected quotes on approval (ambiguity) | Medium |
| REQ-07-07 | Committee rejects all quotations → re-quote | M | **Requires verification** — no explicit "reject all, loop back to RFQ" action confirmed in `QuoteRoundsService` | Not confirmed | **REQUIRES VERIFICATION** | Confirm whether `cancel()` + manual new round already satisfies this, or a dedicated action is needed | Medium |
| REQ-07-08 | Committee rejects entire job, with reason | M | **Not found** — `MaintenanceRequestStatus` has no `REJECTED` value or reason field | Not found | **PARTIALLY IMPLEMENTED** (quotes/variations already support a reason field, just not the job itself) | Add `REJECTED` status + reason field to `MaintenanceRequest` | Medium |

### 3.8 Job rejection workflow

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-08-01 | Triggered by committee (or manager) rejection | M | **Not found** — no `REJECTED` status; actor ambiguity (committee-only per §3.7 vs. "or manager" per client wording) unresolved | **Not found** | **NOT IMPLEMENTED** | Resolve actor-authority ambiguity with client first | Medium |
| REQ-08-02 | Pre-built communication template to notify reporter | M | Generic `notifyUser` fires on every status change today, with a generic (not rejection-specific) message | N/A | **PARTIALLY IMPLEMENTED** | Add a rejection-specific template with reason interpolation | Medium |
| REQ-08-03 | Notification states specific rejection reason(s) | M | **Not found** — no reason taxonomy exists (client's own doc uses "XYZ reasons" as a literal placeholder) | **Not found** | **NOT IMPLEMENTED** | Needs a client-supplied reason taxonomy before building | Medium |
| REQ-08-04 | Job closes with status "Rejected" | M | **Not found** — enum has no `REJECTED` value, only `CANCELLED` | **Not found** | **NOT IMPLEMENTED** | Additive enum change | Medium |

### 3.9 Work order issuance and budget encumbrance

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-09-01 | Auto-generate WO on quote approval | M | `QuoteRoundsService.award()` creates `WorkOrder` automatically | Award flow in `QuoteComparisonPage.tsx` | **FULLY IMPLEMENTED** | None | Done |
| REQ-09-02 | WO sent to the selected contractor | M | Award/loss outcome emails exist (`renderRfqAwardedEmail`); a distinct "formal WO document" delivery not separately confirmed | Not confirmed | **REQUIRES VERIFICATION** | Confirm whether the award email already satisfies this or a distinct WO document/delivery is needed | Medium |
| REQ-09-03 | WO references Job ID | M | `WorkOrder` created from/linked to the `MaintenanceRequest` | N/A | **FULLY IMPLEMENTED** | None | Done |
| REQ-09-04 | WO references approved quote number | M | `WorkOrder.selectedQuoteId` | N/A | **FULLY IMPLEMENTED** | None | Done |
| REQ-09-05 | WO includes scope | M | Derived from the governing quote's `proposedScope`; no dedicated WO scope field confirmed | Not confirmed on `WorkOrderDetailPage.tsx` | **PARTIALLY IMPLEMENTED** | Confirm scope is clearly rendered on the WO itself | Low |
| REQ-09-06 | WO includes agreed price incl. GST | M | `estimatedCost`/`actualCost` are plain decimals; no GST breakdown at WO/quote level (GST only exists at supplier-invoice level) | `CommercialSummarySection.tsx` shows cost only | **PARTIALLY IMPLEMENTED** | Decide whether GST needs to be captured/shown at the WO level too | Medium |
| REQ-09-07 | WO includes site access contact | M | **Not found** | **Not found** | **NOT IMPLEMENTED** | Add field | Low |
| REQ-09-08 | WO includes standard conditions | M | **Not found** (client's own spec is also incomplete here — only one example condition given) | **Not found** | **NOT IMPLEMENTED** | Needs client-supplied full conditions text | Low |
| REQ-09-09 | Issuing WO creates a "Committed" hold against Fund+GL | M | **Not found** — zero financial linkage from `WorkOrder` | **Not found** | **NOT IMPLEMENTED** | Core of the financial build, §6 | High |
| REQ-09-10 | Available budget drops immediately | M | **Not found**, same dependency | **Not found** | **NOT IMPLEMENTED** | Same as REQ-09-09 | High |
| REQ-09-11 | Prevents overspending | M (enforcement level ambiguous) | **Not found**, same dependency | **Not found** | **NOT IMPLEMENTED** | Same as REQ-09-09 + enforcement-level decision | High |
| REQ-09-12 | Hold adjustable on approved variation | M | The variation "authorised total" read-model pattern (original + approved variations, computed at read time) is fully built and is the exact pattern a commitment adjustment should mirror | `CommercialSummarySection.tsx` already shows this for cost | **PARTIALLY IMPLEMENTED** | Extend the pattern to the new commitment entity once it exists | High |
| REQ-09-13 | Hold released on WO/job cancellation | M | **Not found** (no hold exists to release); `WorkOrderStatus.CANCELLED` itself is fully implemented | N/A | **NOT IMPLEMENTED** | Same as REQ-09-09 | High |

### 3.10 Progress, feedback and completion

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-10-01 | Send feedback/status check-in to contractor | M | **Not found** — only status-transition notifications exist, not a check-in request | **Not found** | **NOT IMPLEMENTED** | New notification trigger + UI action | Medium |
| REQ-10-02 | Optionally also send check-in to lot owner | **O** | **Not found**, same dependency | **Not found** | **NOT IMPLEMENTED** | Same as REQ-10-01 | Low |
| REQ-10-03 | Upload completion photos before closing | M | Attachments system fully reusable; no confirmed *gate* requiring photos before completion | PhotoPicker pattern reusable | **PARTIALLY IMPLEMENTED** | Add a completion-gate check | Medium |
| REQ-10-04 | Upload invoices before closing | M | Attachments are image-only today (`image/jpeg\|png\|webp`) — no PDF support at this layer | **Not found** | **NOT IMPLEMENTED** | Widen content-type support (narrow, low-risk change) + gate | Medium |
| REQ-10-05 | Upload compliance/warranty certs before closing (hard gate) | M | **Not found** as a completion gate; the contractor-credential evidence-document S3 pattern is a close reusable analog | **Not found** | **NOT IMPLEMENTED** | New gate, reusing existing document-evidence pattern | Medium |

### 3.11 Closeout and invoice payment

| ID | Requirement | M/O | Backend | Frontend | Status | Gaps / Required changes | Priority |
|---|---|---|---|---|---|---|---|
| REQ-11-01 | Three-way match (invoice vs. WO vs. quote) | M | **Not found** — `SupplierInvoice` carries no `workOrderId`/PO reference at all | **Not found** | **NOT IMPLEMENTED** | Add invoice→WO (or →commitment) reference; also clarify the client's non-standard "three-way match" terminology | High |
| REQ-11-02 | Release Committed hold on Completed + invoice approved | M | **Not found**, depends on the commitment entity (§6/§9) | **Not found** | **NOT IMPLEMENTED** | Same as REQ-09-09 | High |
| REQ-11-03 | Post final invoice as Actual Expense to Fund+GL | M | The exact GL-posting mechanism (`Dr expense / Cr Accounts Payable`) already exists and is correct for any supplier invoice | `properties/financials/*` supplier-invoice screens exist, disconnected from work orders | **PARTIALLY IMPLEMENTED** | Only the WO→invoice originating link is missing, not the posting mechanism itself | High |
| REQ-11-04 | Job record locked/archived once closed | M | `CLOSED` is a terminal status with an empty transition list — functions as an effective lock; field-level edit-after-close not separately confirmed | N/A | **REQUIRES VERIFICATION** | Confirm no non-status-transition path can still mutate a closed record | Low |
| REQ-11-05 | Archived record retains full audit trail of named artifacts | M | The activity/audit-trail system already covers nearly every named artifact (intake, quotes, approvals, WO, compliance docs); "AI summary" and "paid invoice" don't yet have their own activity-event types, and emails aren't captured in the activity feed | N/A | **PARTIALLY IMPLEMENTED** | Add the two missing activity-event types; decide whether email send/receipt needs its own audit entry | Low |

### Executive coverage summary

| Status | Count |
|---|---:|
| FULLY IMPLEMENTED | 13 |
| PARTIALLY IMPLEMENTED | 20 |
| BACKEND ONLY | 1 |
| FRONTEND ONLY | 0 |
| NOT IMPLEMENTED | 42 |
| REQUIRES VERIFICATION | 5 |
| **Total requirements assessed** | **81** |

**Forward reference (2026-12-22):** this matrix and the table above are unchanged by the client-decision revision. The 5 REQUIRES VERIFICATION rows (REQ-01-03, REQ-05-07, REQ-07-07, REQ-09-02, REQ-11-04) are in scope for resolution during M1 (§12/§13) via actual implementation and browser validation, per explicit client instruction — their status will be updated, and this summary table recomputed, in the M1 completion report rather than here.

---

## 4. Existing functionality and reusable components

These are the pieces of WaslProp's current implementation that the client's requirements can build directly on top of, rather than needing to be built from scratch:

- **RFQ public-token pattern** (`src/lib/tokens.ts` `generateRfqToken`/`hashRfqToken`, `src/modules/quotes/rfq-public.routes.ts`) — a high-entropy, hash-only-persisted, expiring, single-purpose token giving an external party (today: a contractor) access to exactly one record with no WaslProp account. This is the **direct template** for a committee external-approval link (REQ-07-04), which has no equivalent today.
- **Contractor compliance/eligibility engine** (`src/modules/contractors/compliance/`) — credential tracking, expiry-aware status derivation, configurable BLOCK/WARN enforcement, periodic expiry notifications, and a single deterministic `ContractorEligibilityService` reused identically everywhere eligibility is checked. Directly reusable as-is for all contractor-related requirements; its document-evidence S3 pattern is also the right analog for REQ-10-05 (completion compliance certs).
- **Approval-policy band engine** (`src/modules/approval-policy/`) — amount-banded, workflow-mode-resolving, with a "no-weakening" rule enforced identically across three existing call sites (quote award, direct work, variations). The natural extension point for committee-conditional or property-type-conditional approval rules (§8, §9), rather than a new policy engine.
- **Activity/audit-trail system** (`src/modules/activity/`) — a mature, generic, already-extensive event-type catalogue (~45 values) that already covers every maintenance/quote/work-order/contractor event the client's requirements touch. Satisfies most of REQ-11-05 as-is.
- **In-app notification system** (`src/modules/notifications/`) — already wired into every maintenance/quote/work-order lifecycle event; trivially extensible for new triggers (assignment, committee FYI, feedback check-in).
- **AI document-interpretation pipeline** (`src/modules/onboarding/processing/extraction/ai-interpreter.ts`) — a generalised, schema/prompt-parameterised one-shot extractor, already proven on other document categories. Reusable for contractor quote PDFs with a new Zod schema + prompt only — no new plumbing required (§7).
- **AI conversational tool-gateway** (`src/modules/ai/tools/tools.ts` `get_quote_comparison_facts`, `src/modules/ai/orchestrator/`) — already has a quote-comparison tool and a system-prompt-level guardrail that explicitly forbids the model from ranking/scoring/choosing a winner, which is exactly the behaviour the client's REQ-06-10 "never let AI decide, always human-edited" requirement needs as precedent.
- **Onboarding extraction-review correction pattern** (`src/modules/onboarding/onboarding-extraction-review.service.ts`) — field-level AI output shown to a human with confidence scores, an append-only correction history, and a cross-document conflict view. This is the reusable shape for "AI quote summary, fully editable before being sent to committee" (REQ-06-10).
- **`PurchaseCommitment` design** (already written, not built) — `docs/architecture/financial-management-implementation-plan.md` and ADR-018 D4 already specify an encumbrance entity (`committedAmount`/`consumedAmount`/`cancelledAmount`, never posted to the GL) that is almost exactly what REQ-03-04/REQ-09-09 need. This is a design to implement, not invent.
- **Concurrency-locking precedent** (`SELECT ... FOR UPDATE` on `financial_configurations`, used identically by budget activation, ledger posting, and accounting-period changes) — the pattern any new "check available budget, then issue work order" operation must reuse to avoid a race condition (§6, §11).

---

## 5. Functional gaps

Confirmed genuinely absent, not merely unexamined:

- Any link between a maintenance job/work order and a Fund, GL account, or budget line (§3.3, §3.9).
- Any budget commitment/encumbrance concept anywhere in the codebase.
- Internal-staff job assignment (only contractor assignment exists).
- A committee-specific entity, dashboard, external approval link, or committee notification channel.
- Contractor Q&A/clarification messaging.
- AI extraction of contractor quote PDF content (price/GST/scope/exclusions/validity) — the pipeline exists, is just not wired to this document type.
- Rating/feedback capture on work-order completion.
- Any link between a completed work order/contractor and a payable supplier invoice (`Supplier` and `Contractor` are disjoint models).
- Inbound email receipt/parsing/threading of any kind.
- Native mobile push notification infrastructure.
- AI-driven (or any automated) contractor licence/insurance verification against an authoritative external register — verification today is an explicit manual human action, by design.
- A rejection-reason input in the UI, even though the underlying quote/variation reject APIs already accept one.
- An internal (staff-facing) job-creation screen — today job creation is resident-submission-only at the UI layer, despite the backend already permitting staff creation.

---

## 6. Financial architecture assessment

**Headline finding**: WaslProp's own architecture documents already specify almost exactly the client's requirement, labelled `PurchaseCommitment` (planned, milestone M16.8+/M16.9), with a near-identical formula in ADR-018 D4: `Remaining = Proposed − Actual − Committed`. Today, zero code exists connecting Work Orders to budgets/funds/accounts/ledger — this is a planned-but-unbuilt feature, not something to invent from scratch.

**Fund/account allocation**: a budget line maps to a Fund (required FK) and, optionally, directly to an Account — a direct choice at creation time, not a posting-profile "role" lookup (posting-profile roles are only used where the concrete account is unknown until posting time, e.g. cash/payable/GST accounts — expense categorisation is the opposite case and is already a direct-FK pattern on both `FinancialBudgetLine` and `SupplierInvoice.expenseAccountId`). A default chart-of-accounts template already ships a `5000 — Repairs & Maintenance` expense account, so the account-side building block for maintenance spend already exists; only the work-order-to-budget-line link is missing.

**Accrual vs. cash — already clean, and this is the single most important clarification needed from the client.** WaslProp's accrual model cleanly separates: (1) **Actual/accrued** — a `SupplierInvoice` moving `DRAFT → APPROVED` posts `Dr expense / Cr Accounts Payable` (the expense is recognised; no cash has moved); (2) **Paid** — a `SupplierPayment` allocated against that invoice posts a *separate* `Dr Accounts Payable / Cr Cash` journal entry only when explicitly allocated. These are two genuinely distinct, already-implemented GL events. The client's formula says `Available Budget = Annual Budget − Actual Paid − Committed`, using the phrase **"Actual Paid"** — it is not stated whether this means the accrual event (invoice approved) or the cash event (payment made). WaslProp's own planned `Actual` (ADR-018 D4) is the accrual figure. If the client actually means cash paid, the formula would understate consumed budget for every approved-but-unpaid invoice. **This must be resolved with the client before the formula is implemented** — it does not require a schema change either way, since `SupplierInvoiceStatus` (`APPROVED → PART_PAID → PAID`) already carries the state needed for either interpretation; it is a formula/reporting decision.

**Is a commitment bucket additive or disruptive?** Fully additive. Accrual and cash postings are never conflated today, so a third, pre-accrual "Committed" bucket does not correct any existing bad pattern — it is new, not corrective.

**Minimal conceptual schema addition** (no code written, per this audit's read-only scope): essentially WaslProp's own already-specified `PurchaseCommitment` — `propertyId`, `financialFundId`, `financialBudgetLineId` (cleaner than separate fund+account FKs, since budget lines already carry both), `workOrderId`, `committedAmount`, `consumedAmount`, `cancelledAmount`, `status`. Per the project's own stated principle: **an encumbrance only, never posted to the GL.** `Available = plannedAmount − Actual(from GL, filtered to this line's account) − Committed(from open PurchaseCommitment rows)`, computed entirely at read time — consistent with the project's existing, deliberate "no stored running balances" invariant (every total on `FinancialBudget`/`JournalEntry` is summed fresh from immutable rows on every read; this must not become the first exception).

**Concurrency**: any "check available budget before issuing a work order" operation must take the same `financial_configurations` row lock (`FOR UPDATE`) the rest of the financial module already uses before reading committed+actual totals, or two concurrent work-order issuances can race past an insufficient-budget check — because nothing today reads or writes any budget-consumption figure under any lock (there being no such figure yet). The precedent to copy exists in three places already in the codebase.

**GST**: already cleanly handled at the supplier-invoice level (ex-GST amount + separate GST line posted to a `GST_RECEIVABLE` account, server-computed total, fails closed if the GST account role is unconfigured) — explicitly flagged in-repo as needing accountant/client sign-off before production, since no WaslProp scheme is currently GST-registered. The client's quote/WO-level "incl. GST" language is a display/field-capture need, not a new ledger mechanism.

**Three-way matching**: requires a new `SupplierInvoice` → `WorkOrder` (or → commitment) reference, which does not exist today — `Supplier` and `Contractor` are currently disjoint models with no relation, which is the deeper blocker (see §5, §9).

**Partial invoicing**: not supported today — every `SupplierInvoice` is independent with a fixed total; there is no "three invoices against one $5,000 work order, $2,000 remaining" concept. The client's own document likewise never describes partial/progressive invoicing, assuming one final invoice per work order — flag this gap explicitly to the client (§14).

**Explicit constraint carried forward from the client's instructions and confirmed appropriate by this audit: do not introduce a separate ledger for maintenance.** Everything above nets against the existing `FinancialBudgetLine`/GL/posting-profile machinery; `PurchaseCommitment` is an encumbrance-only side table that never itself produces a journal entry.

---

## 7. AI capabilities assessment

WaslProp runs two genuinely separate AI subsystems, and the client's "AI quote comparison" need splits across both:

| | One-shot document interpreter | Conversational tool-gated agent |
|---|---|---|
| Entry point | Called from a background extraction job | "Wasl AI Workspace" chat |
| Turns | Exactly one message, zero tool calls | Multi-turn, bounded (`AI_MAX_TURNS=4`) |
| Input | Raw OCR/PDF text (PII-redacted first) | Structured DB facts only, via allow-listed tools |
| Output | Schema-validated JSON (extracted fields) | A structured answer for a human to read |
| Purpose | Turn a document into structured data | Explain/investigate data that already exists |

**Reuse path for quote PDFs**: the document interpreter (`ai-interpreter.ts`) is already the generalised version of exactly this pattern (schema/prompt-hints are parameters, not hardcoded per category) — adding contractor-quote extraction (price, GST, scope, exclusions, validity date) is a new Zod schema + prompt + a new call site from the quotes module, not new plumbing. No OCR currently runs on quote attachments today.

**Reuse path for "compare and explain"**: `get_quote_comparison_facts` already exists in the conversational agent's tool set, pulling structured quote fields "in invitation order, never sorted or ranked by price," with attachment content explicitly excluded today. The system prompt already hard-bans the model from ever declaring a winner/score/rank — this is directly reusable precedent for the client's REQ-06-10 human-in-the-loop requirement, and should be preserved, not weakened, when quote-PDF extraction is wired in.

**Security/privacy/cost controls already in place** (reusable, not to be re-invented):
- PII redaction (`src/lib/pii-redaction.ts`) covers TFN (ATO check-digit validated), ABN (ABR check-digit validated), BSB/bank account numbers (label-sweep across adjacent lines), and credit cards (Luhn-validated) — redaction happens *before* any AI call, never after.
- The AI audit service logs metadata only (tokens, latency, tool names, success/failure) and explicitly **never** logs message/answer content or chain-of-thought.
- Execution budgets fail closed: `AI_MAX_TURNS=4`, `AI_MAX_TOOL_CALLS=8`, `AI_MAX_TOOL_CALLS_PER_TOOL=3`, `AI_TOOL_TIMEOUT_MS=15000`, `AI_PROVIDER_TIMEOUT_MS=45000`, `AI_MAX_OUTPUT_TOKENS=2000` (document-interpretation pipeline has its own, separate budget: `DOCUMENT_ANALYSIS_PROVIDER_TIMEOUT_MS=60000`, `DOCUMENT_ANALYSIS_TOTAL_TIMEOUT_MS=240000`).
- A triple gate controls AI availability at all: platform `AI_ENABLED` env flag (defaults off), the organisation's own `aiEnabled` toggle, and the requesting user's `ai.use` capability — any one failing disables AI for that request.

**AI contractor licence/insurance verification must not be assumed or implemented as an independent AI capability.** Confirmed: verification today is, by design, a manual human action (a staff member clicking "verify", recorded with who/when) — there is no integration with an authoritative licence/insurance registry, and nothing in the existing AI stack is suited to that (it would require a registry API integration, not an LLM call).

**AI contractor discovery (REQ-04-03/04, explicitly Nice-to-Have) is a different capability class entirely** from the existing AI integration — it requires an external web/business-directory search capability that the current DeepSeek-based document/tool AI does not provide at all. Flag this clearly in planning: it is not a small extension of the existing AI, it is a new integration (e.g. a business-listing/search API), and should remain deprioritised per the client's own labelling and the mandated sequencing (operational lifecycle first).

---

## 8. Communication and approval assessment

**Email**: the existing RFQ email templates (`quote-rounds.email.ts`) are real, hand-built, brand-consistent, and already deliberately minimise cross-party data leakage (a losing contractor's "you didn't win" email never names the winner or amount). This is the right template pattern to extend for any new email (committee notification, rejection notice, feedback check-in).

**Committee notification/external-approval link**: does not exist. The concrete, already-proven template to clone is the RFQ public-token pattern: a high-entropy hashed token, an unauthenticated route file resolving access purely from that token, and server-side expiry/revocation checks — exactly shaped for a one-purpose, no-login, time-bounded external action, which is what committee email-link approval needs.

**Inbound email**: does not exist in any form. The only webhook found (`reminder-webhook.controller.ts`) is an **outbound** delivery-status receiver (did the email arrive — delivered/bounced/complained), explicitly scoped narrowly by its own doc comment, and is not a template for inbound parsing. Building REQ-05-05 (contractor replies to RFQ email with a quote PDF attached) requires new infrastructure — an inbound-email-receiving service (e.g. a provider's inbound-parse webhook) plus a way to associate the parsed email back to the correct quote round/contractor, most naturally by having contractors reply to a per-invitation address or by embedding the token in a reply-to header the provider can round-trip.

**Push notifications**: confirmed absent, no device-token model, no FCM/APNs/web-push integration anywhere.

**Approval-policy scope — flag for client clarification**: the existing approval-policy engine is organisation-wide only — a single flat amount-banded table, with no property-type or committee-specific dimension yet (this is a deliberate, documented current limitation, not a bug). The client's requirements imply every job with quotes goes through full Committee Review, with no stated dollar threshold for bypass and no stated fast-track for "Emergency" urgency jobs. **This needs an explicit decision**: is a single organisation-wide threshold acceptable, or does the client need per-property-type / per-committee / per-urgency conditional approval rules? This materially changes the scope of the approval-policy extension work (§9, §14).

---

## 9. Proposed target architecture

**Recommendation: extend the existing `maintenance` / `quotes` / `quote-rounds` / `work-orders` / `work-order-variations` / `contractors` / `approval-policy` modules. Do not build a parallel maintenance module, and do not introduce a new workflow engine.**

Justification, answering the specific architecture questions raised:

- **Should maintenance requests stay in the existing generic architecture, or become a specialised workflow type?** Stay. `MaintenanceRequest` already has its own explicit `VALID_TRANSITIONS` table, independent of any generic "workflow" abstraction — this is proven, tested, and matches every other entity's pattern (`WorkOrder`, `ContractorQuote`, `QuoteRound`, `WorkOrderVariation` each have their own explicit transition table). A new "maintenance workflow type" would duplicate this for no benefit.
- **Can existing states/transitions support the proposed lifecycle?** Mostly yes, with additive changes: the client's 9-node conceptual flow (§10) already maps cleanly onto the real, more granular multi-entity state machine that exists — it needs a `REJECTED` value added to `MaintenanceRequestStatus`, and the new `PurchaseCommitment` entity's own status, but no restructuring of any existing enum.
- **Do quotations/work orders/contractor communication need separate domain entities?** Quotations and work orders already are separate entities (`ContractorQuote`/`QuoteRound` vs. `WorkOrder`) — correctly so, and this should continue. Contractor Q&A needs one new entity (a clarification/message thread scoped to a quote round), not a new module.
- **Does existing functionality support configurable approval processes?** Yes — the approval-policy engine already resolves amount-banded workflow modes at three call sites; extending it with a committee/property-type dimension (per §8) is additive, not a rewrite.
- **Can the module support both general property management and strata-specific workflows?** Yes, if the committee dimension is built as an *optional* approval-policy dimension (e.g. a property's `strataManagement` feature flag already gates strata-only UI elsewhere in the codebase) rather than a hardcoded requirement — so non-strata properties skip committee review entirely and general property management jobs use the organisation-wide band as today.
- **Can committee approval be conditional on property type/cost thresholds/org configuration?** Not today (§8) — this is the one real extension needed to the approval-policy engine itself: add a dimension (e.g. `requiresCommitteeAbove: Decimal` per property, or a boolean "this property has strata management enabled") that decides whether a quote/job routes through committee at all, independent of the existing amount-band → workflow-mode table.

**New entities genuinely required**: `PurchaseCommitment` (§6), a committee-approval external-access token (reusing `tokens.ts`'s existing hash-and-expire shape, not a new token system), a quote clarification/Q&A thread entity, and additive fields (`assignedToUserId` on `MaintenanceRequest`, `financialFundId`/`financialBudgetLineId` on `WorkOrder`, `REJECTED` + `rejectionReason` on `MaintenanceRequest`, a `validityDate` field on `ContractorQuote`).

**Role/permission requirements**: a new capability for internal job creation/assignment (or reuse `maintenance.manage`, extending its default grants rather than inventing a new capability name, consistent with the project's existing "no PropertyRole holds X by default, only org OWNER/ADMIN via the blanket bypass" convention); committee external access is **token-based, not capability-based** — it must not require an organisation login at all, mirroring the contractor RFQ pattern exactly.

**Financial integration points**: `WorkOrder` → `PurchaseCommitment` → `FinancialBudgetLine` (read-time aggregation only, never a stored balance); `SupplierInvoice` gains an optional `workOrderId`/commitment reference for three-way matching; no change to the posting engine itself.

**Notification/communication integration points**: extend the existing `notifyUser`/`notifyOrgStaff` calls (assignment, committee FYI) and the existing email-template pattern (committee pack, rejection notice, feedback check-in); inbound email is the one genuinely new communication integration point required.

**AI integration points**: a new quote-PDF extraction schema/prompt in the existing document-interpreter; extend `get_quote_comparison_facts` to include the newly-extracted PDF fields; reuse the onboarding field-correction pattern for the editable AI summary.

**Frontend screens required (new)**: an internal "Log a job" page (reuse `ReportIssuePage.tsx`'s form); an assignee picker on `ManagerRequestDetailPage.tsx`; a fund/GL selector on the job/work-order creation and detail flows; a budget-impact/over-budget indicator on `QuoteComparisonPage.tsx`/`WorkOrderDetailPage.tsx`; a purpose-built (not incidental) committee view, reachable both via an authenticated portal route and a standalone public token-based page; a rejection-reason input (the API already supports it); a contractor Q&A panel on the quote comparison and RFQ response pages; a completion checklist (photos/invoices/certs) gating work-order completion; a feedback/check-in request action.

**Data migration / backward compatibility**: every schema change identified above is additive (new nullable FKs, new optional fields, new entities, one new enum value) — no existing data needs migration, and no existing behaviour needs to change for properties that never use the new fields (e.g. a non-strata property simply never populates `financialFundId` on its work orders, or does so without ever triggering committee review).

---

## 10. Proposed maintenance lifecycle and state transition diagram

The client's suggested flow is a single 9-node straight line: `New/Logged → Assigned → RFQ Sent → Quotes Received → Committee Review → Approved (or Rejected) → Work Order Issued (Budget Committed) → In Progress/Feedback Requested → Completed & Paid`. The real system is, and should remain, a **multi-entity** state machine (separate statuses for the Maintenance Request, the Quote Round, each Contractor Quote, the Work Order, and the new Commitment) — the diagram below reconciles the client's conceptual flow with the actual granular transitions, and makes explicit the two things the client's own linear diagram cannot represent: the re-quote loop-back (client §7) and a "Completed but not yet paid" interim state (client §11 describes two separable gating events that the suggested flow compresses into one node).

```mermaid
stateDiagram-v2
    [*] --> New
    New --> Assigned: internal assignment (new)
    Assigned --> RFQ_Open: RFQ sent to contractors
    Assigned --> DirectWork: Direct Work path (no RFQ)

    RFQ_Open --> QuotesReceived: one or more SUBMITTED quotes
    QuotesReceived --> CommitteeReview: submission pack sent (new)
    CommitteeReview --> Awarded: committee approves a quote
    CommitteeReview --> RFQ_Open: committee rejects ALL quotes (re-quote loop, new)
    CommitteeReview --> JobRejected: committee rejects the entire job, with reason (new)

    Awarded --> WorkOrderDraft: WorkOrder auto-created, selectedQuoteId set
    DirectWork --> WorkOrderDraft

    WorkOrderDraft --> WorkOrderReady: workflow result releasable
    WorkOrderReady --> Committed: Commitment created against Fund+GL (new)
    Committed --> Scheduled: scheduledAt set
    Scheduled --> InProgress
    InProgress --> CompletionPending: photos/invoices/certs gate (new)
    CompletionPending --> Completed: all required uploads present
    Completed --> CompletedUnpaid: invoice not yet approved (new, interim)
    CompletedUnpaid --> CompletedPaid: invoice approved + three-way match passes (new)
    CompletedPaid --> Closed: Commitment released, job locked/archived

    New --> Cancelled
    Assigned --> Cancelled
    RFQ_Open --> Cancelled
    WorkOrderDraft --> Cancelled
    Committed --> Cancelled: Commitment released on cancel (new)
    JobRejected --> [*]
    Closed --> [*]
    Cancelled --> [*]
```

This preserves every currently-enforced real transition (`MaintenanceRequestStatus`, `QuoteRoundStatus`, `ContractorQuoteStatus`, `WorkOrderStatus` and their guards, as catalogued in §2/§4) and adds only the states genuinely required by the gap analysis: `Assigned` (new field), `CommitteeReview`/`JobRejected` (new entity/field), `Committed` (new `PurchaseCommitment`), `CompletionPending` (new gate), and `CompletedUnpaid` (an honest interim state the client's own document implies but never names).

---

## 11. Security and permission considerations

**Pre-existing issues surfaced incidentally by this audit** (not introduced by, and not in scope to fix as part of, this gap analysis — but directly relevant to any committee feature and worth a tracked follow-up before or alongside that work):

1. `src/modules/quotes/QuoteWorkflowSection.tsx` carries a doc comment claiming the section is "Never rendered for residents (WorkOrderDetailPage is staff-only)" — this is **not actually enforced**. The route `/operations/work-orders/:workOrderId` is gated only by `RequireCapability capability="work_orders.view"`, not by the separate `StaffOnlyRoute` account-type check. Since `COMMITTEE_MEMBER` genuinely holds `work_orders.view` + `quotes.approve` but is a resident-type account, not a staff account, a committee member can reach the full staff work-order page today — contradicting the comment's assumption.
2. `src/modules/auth/usePersona.ts`'s `useIsOperational` hook uses `capabilities.length > 0` to decide whether to show the full staff navigation shell — but `src/modules/auth/RootRoute.tsx`'s own doc comment explicitly warns against exactly that check, because `OWNER`/`COMMITTEE_MEMBER`/`AGENT` deliberately hold real-but-view-only (or approve-only) capabilities. Net effect: a `COMMITTEE_MEMBER` lands on the resident home page (correct, per `RootRoute`) but then sees the full operational staff sidebar around it (incorrect, per `RootRoute`'s own stated reasoning) — a genuine shell-chrome inconsistency for this specific role.
3. Several financial routes (`/properties/:propertyId/financials/overview`, `/accounts`, `/ledger`, `/levy-schedules`, lot financial screens, income-expense, balance sheet) have **no `RequireCapability` wrapper at all** in the router, unlike almost every other route — an apparent unfinished-integration gap rather than a deliberate owner-facing design, flagged here because the planned budget/commitment screens (§9) will sit adjacent to these routes and should not inherit the same gap.

**New permission design for this feature set**: a committee external-approval link must be **token-based, not capability-based** — it authenticates nobody and grants access to exactly one record, exactly like the RFQ contractor pattern, and must never be reachable by simply holding a capability. Internal job assignment/creation should reuse the existing capability convention (no PropertyRole holds it by default; only org OWNER/ADMIN via the blanket bypass, until an organisation explicitly grants an override) rather than inventing a new authorization model. The budget/commitment check must run inside the same transactional row-lock discipline the rest of the financial module already uses (§6) — skipping this is a real overspend/race risk, not a theoretical one, precisely because this is new code with no existing lock to inherit automatically.

---

## 12. Phased implementation roadmap (revised 2026-12-22)

This section replaces the original 3-phase/14-ticket structure above the line with the 8-milestone structure the client approved following review of this report (§1a). Tickets from the original backlog are re-mapped, not discarded — see §13 for the ticket-level detail and the explicit old→new mapping. No time estimates are given (per instruction). Only **M1** is currently approved to proceed; M2–M8 remain roadmap/gap-analysis only until separately approved at the M1 gate.

**M1 — Maintenance foundation and security.** *Approved to proceed.* Internal job creation for authorised staff (reusing the existing `MaintenanceService.create()` and `ReportIssuePage.tsx` form components); staff assignment and reassignment restricted by organisation/property access; assignment notifications and history; reporter contact information including staff-logged-on-behalf-of support; scheme/property/lot/common-area location display; review of the urgency model to support Emergency/Urgent/Routine terminology additively, without breaking existing records; resolution of the three §11 permission/routing issues; a backend-authorisation and frontend-route-guard audit; resolution of the 5 REQUIRES VERIFICATION matrix rows. Explicitly excludes financial commitments, committee approval workflows, and AI quotation enhancements. Maps from original Ticket 1, with the assignment/notification/reporter/location/urgency/security scope added per the client's expanded M1 brief (not fully covered by Ticket 1 alone — see §13).

**M2 — Financial and budget integration.** Job/work-order-level Fund/GL/budget-line allocation; the accrual-based Available Budget read-time aggregation (§1a decision 3); over-/within-budget display at allocation time. Does not yet include the `PurchaseCommitment` entity's WO-issuance-time creation (that is M6) — M2 is the allocation and visibility layer the rest of the financial build sits on. Maps from the budget/Fund/GL-linkage portion of original Ticket 2.

**M3 — Committee management and approval policies.** The scheme-level (not maintenance-scoped) committee management capability (§1a decision 8); the approval-policy engine extension for committee requirements, expenditure thresholds, delegated authority, and emergency pathways (§1a decision 9); committee request integrity — decision authority, scoped access, versioned submission packs with invalidation on material quote change, full audit history (§1a decision 10). Maps from original Ticket 3, broadened in scope per the client's decision to make this a reusable scheme-level capability rather than a maintenance-request-scoped feature.

**M4 — Quotation and communication enhancements.** Job/quote rejection with reason capture and taxonomy; contractor Q&A/clarification messaging; manual attachment of externally-received quotations (§1a decision 12); work-order data completeness (scope/GST/site-access contact/standard conditions) where it affects quotation/communication records. Maps from original Tickets 4, 5 (communication-facing parts), and 10.

**M5 — AI quotation intelligence.** AI extraction of contractor quote PDFs (price/GST/scope/exclusions/validity) via the existing document-interpretation pipeline; the editable AI-summary workflow with mandatory human review before committee submission (§1a decision 13); scope-mismatch/red-flag detection. Maps from original Tickets 8, 9, 11.

**M6 — Work order issuance and budget commitments.** `PurchaseCommitment` creation at work-order issuance and release on cancellation/invoice approval, built per ADR-018 (encumbrance-only, never posted to GL — §1a decision 4); the row-locked concurrency discipline required to avoid double-commitment of the same budget line; remaining work-order data-completeness fields (site-access contact, standard conditions) where tied to issuance. Maps from the commitment-entity portion of original Ticket 2 and the remaining parts of Ticket 5.

**M7 — Completion and financial closeout.** The completion checklist (configurable by job category/org policy per §1a decision 14) and progress/feedback request; the WorkOrder↔SupplierInvoice linkage and three-way match; partial/progressive invoicing, approved variations, cancellations, and credit adjustments (§1a decision 6); the Contractor/Supplier de-duplication relationship (§1a decision 15). Maps from original Tickets 6 and 7.

**M8 — End-to-end client acceptance and documentation.** No originating ticket — a new milestone covering full regression testing, end-to-end client acceptance walkthroughs, updated traceability-matrix sign-off, and documentation handover once M1–M7 are complete.

**Future initiatives (not milestoned, tracked separately per §1a):** AI contractor discovery (new external search-integration capability); native mobile applications and push-notification infrastructure; automated inbound-email quote parsing. Maps from original Tickets 12, 13, 14 — unchanged from the original report's Phase 3 framing; these remain out of scope until the client separately agrees to schedule them.

---

## 13. Development backlog with acceptance criteria (re-mapped into M1–M8, 2026-12-22)

Tickets are unchanged from the original audit except for the added **Milestone** tag and, where the client's M1 brief introduced scope the original tickets did not cover, new tickets (1a–1g) inserted under M1. Only M1's tickets are currently approved for implementation.

### M1 — Maintenance foundation and security *(approved to proceed)*

**TICKET 1 — Internal job creation and staff assignment** · *Milestone: M1*
- Business objective: let internal staff log and assign jobs, not just receive resident-submitted ones (REQ-01-01, REQ-02-01/02).
- Existing functionality to reuse: `MaintenanceService.create()` (already permits staff callers), `ReportIssuePage.tsx`'s form, `notifyUser`.
- Backend scope: new assignment endpoint + capability gate; `notifyUser` call on assignment.
- Frontend scope: internal "Log a job" screen; assignee picker on `ManagerRequestDetailPage.tsx`.
- DB changes: add `assignedToUserId` (nullable FK to User) on `MaintenanceRequest` — additive only.
- Dependencies: none.
- Acceptance criteria: a staff user with the appropriate capability can log a job for any property in their org from an internal screen and assign it to another staff member, who receives a notification.
- Testing requirements: integration test mirroring `maintenance.test.ts`'s existing org-isolation/status-transition coverage, extended for assignment.

**TICKET 1a — Staff assignment access restriction** · *Milestone: M1*
- Business objective: restrict who can be assigned a job, and who can reassign it, to users with the appropriate organisation and property access (client M1 scope item 2).
- Backend scope: when assigning, validate the target user belongs to the same organisation and has property-level access to the job's property before accepting the assignment.
- Acceptance criteria: assigning a job to a user outside the org, or without access to the property, is rejected with a clear error; a negative test proves this.

**TICKET 1b — Assignment notifications and history** · *Milestone: M1*
- Business objective: client M1 scope item 3.
- Existing functionality to reuse: `notifyUser`; the generic activity/audit-trail mechanism (§2, §4).
- Backend scope: fire a notification on every assignment/reassignment; record an activity-log entry (assigner, assignee, previous assignee, timestamp).
- Frontend scope: show assignment history on the job detail screen.
- DB changes: none beyond Ticket 1's `assignedToUserId` — history is derived from the existing activity-log table.
- Acceptance criteria: reassigning a job notifies the new assignee and records a visible, timestamped history entry.

**TICKET 1c — Reporter contact information and staff-logged-on-behalf-of** · *Milestone: M1*
- Business objective: client M1 scope item 4 — support jobs logged by staff on behalf of an owner, tenant, or external reporter, while capturing reporter contact details.
- Backend scope: optional `reportedOnBehalfOfName`/`reportedOnBehalfOfContact` fields distinct from the logging staff user; when absent, reporter contact continues to derive from the logged-in user's profile (§14 Q18 — resolved: derivation from profile remains the default; explicit fields are additive for the on-behalf-of case only).
- DB changes: additive nullable fields on `MaintenanceRequest`.
- Acceptance criteria: a staff member can log a job stating it was reported by a named owner/tenant/external party with separate contact details, without those details overwriting the staff member's own account identity as the logger.

**TICKET 1d — Scheme/property/lot/common-area location display** · *Milestone: M1*
- Business objective: client M1 scope item 5.
- Backend scope: confirm/expose scheme number, property, lot, and common-area association on the job read model (existing property/lot relations are likely sufficient — verify, do not assume).
- Frontend scope: display this location information on job list and detail screens.
- Acceptance criteria: every job clearly shows which scheme, property, lot, or common area it relates to, without ambiguity between lot-specific and common-property jobs.

**TICKET 1e — Urgency model review (Emergency/Urgent/Routine)** · *Milestone: M1*
- Business objective: client M1 scope item 6 — support the client's terminology without breaking existing records.
- Backend scope: map the existing `MaintenancePriority` enum values to Emergency/Urgent/Routine display terminology, or add new values additively if the existing set cannot represent all three without ambiguity; existing stored records must continue to read and transition correctly under either approach.
- Acceptance criteria: new jobs can be categorised Emergency/Urgent/Routine; pre-existing jobs retain their original priority value and display correctly; no migration that rewrites existing priority data is performed.

**TICKET 1f — Resolve the three §11 permission/routing issues and audit route guards** · *Milestone: M1*
- Business objective: client M1 scope items 7, 8, 9.
- Backend/frontend scope: (1) enforce `StaffOnlyRoute` (not just `RequireCapability`) on `/operations/work-orders/:workOrderId` so a `COMMITTEE_MEMBER` cannot reach the full staff work-order page; (2) correct `usePersona.ts`'s `useIsOperational` so `COMMITTEE_MEMBER`/`OWNER`/`AGENT` no longer see the full operational staff navigation shell, consistent with `RootRoute.tsx`'s own documented reasoning; (3) add `RequireCapability` guards to the currently-unguarded financial routes in `App.tsx` (`/financials/overview`, `/accounts`, `/ledger`, `/levy-schedules`, lot financial screens, income-expense, balance sheet). Alongside the frontend fixes, audit the corresponding backend authorisation checks for each affected endpoint.
- Acceptance criteria: committee/owner/tenant personas cannot reach unrelated staff or financial operations (verified by negative browser tests per persona); legitimate owner/committee access to information they are authorised to view is preserved (verified by positive browser tests).

**TICKET 1g — Resolve the 5 REQUIRES VERIFICATION matrix rows** · *Milestone: M1*
- Business objective: client M1 scope item 10.
- Scope: REQ-01-03 (Mobile App channel — resolve per §1a decision 11: web + secure token access satisfies this for now); REQ-05-07 ("the agent" role-naming / Direct Work path sufficiency); REQ-07-07 (reject-all-quotes re-quote loop); REQ-09-02 (formal WO document delivery vs. award email); REQ-11-04 (closed-job immutability beyond status transitions — verify no non-transition path can still mutate a `CLOSED` record).
- Acceptance criteria: each row's status is updated to a definitive value (not REQUIRES VERIFICATION) in the M1 completion report's updated traceability matrix, with the implementation/browser-validation evidence cited.

### M2, M3, M4, M6, M7 — Financial integration, committee management, communication, work-order issuance and closeout *(not yet approved — roadmap only)*

Tickets 2–7 below span these five milestones; each ticket's heading carries its specific `Milestone:` tag — see §12 for the milestone definitions and §1a for the decisions that now govern their detailed design.

**TICKET 2 — Budget/Fund/GL linkage on Work Orders + `PurchaseCommitment` entity** · *Milestone: M2 (allocation/available-budget) + M6 (commitment creation/release at WO issuance — see §12)*
- Business objective: implement REQ-03-01 through 03-05 and REQ-09-09 through 09-13.
- Existing functionality to reuse: `FinancialBudgetLine`, posting-profile direct-FK pattern, the `financial_configurations` row-lock precedent, ADR-018 D4's own formula design.
- Backend scope: new `PurchaseCommitment` model; a read-time `getAvailableBudget(financialBudgetLineId)` aggregation; commitment creation on WO issuance (inside the same row lock); commitment release on cancellation/invoice approval.
- Frontend scope: fund/GL selector on job/WO creation; live available-budget display; over-budget warning (enforcement level still open — §14 Q12, not yet resolved by §1a).
- DB changes: new `PurchaseCommitment` table; `financialFundId`/`financialBudgetLineId` nullable FKs on `WorkOrder`.
- Dependencies: **resolved** — §1a decision 3 confirms the formula is accrual-based (`Approved Budget − Actual Recognised Expenses − Outstanding Commitments`); build against that formula directly.
- Acceptance criteria: issuing a work order against a budget line immediately and correctly reduces that line's displayed available balance; cancelling the work order restores it; two concurrent work-order issuances against the same nearly-exhausted budget line cannot both succeed.
- Testing requirements: a concurrency test issuing two work orders in parallel against a budget line with only enough room for one; unit coverage of the aggregation formula against accrued-but-unpaid, paid, and committed-only scenarios.

**TICKET 3 — Committee access mechanism** · *Milestone: M3 — note: §1a decision 8 broadens this from a maintenance-scoped feature to a reusable scheme-level committee management capability; the scope below is the maintenance-module consumer of that capability, not the capability's full design*
- Business objective: REQ-07-01 through 07-06, REQ-02-03/04.
- Existing functionality to reuse: `tokens.ts` RFQ hash-and-expire pattern; `rfq-public.routes.ts`'s unauthenticated-router shape; the existing `COMMITTEE_MEMBER` role/capabilities; the approval-policy engine.
- Backend scope: a new committee-approval token generator/hasher (cloned from the RFQ pattern); a new unauthenticated `*-public` router for committee actions (view pack, approve, reject, comment); a "notify committee" flag + send path on job creation; extend the approval-policy engine per §1a decision 9 (committee requirement, expenditure threshold, delegated authority, emergency pathway dimensions) rather than a single property-type/threshold-conditional flag.
- Frontend scope: a purpose-built committee view (both an authenticated portal route and a standalone token-based public page); the "Notify Strata Committee" checkbox on job creation/detail.
- DB changes: `notifyCommittee` boolean on `MaintenanceRequest`; a committee-approval-token table (or reuse the invitation-token shape); the approval-policy extension fields from §1a decision 9; versioned submission-pack storage with invalidation on material quote change (§1a decision 10).
- Dependencies: approval-policy scope is **resolved** by §1a decision 9 (configurable dimensions, not a single org-wide-vs-property-type binary) — the detailed design of the scheme-level committee capability itself is still to be worked out at M3, not M1.
- Acceptance criteria: a committee member can view and approve/reject a submission pack via an emailed link with no WaslProp login; the security properties match the RFQ pattern exactly (hash-only persistence, expiry, no cross-record leakage).
- Testing requirements: mirror `quote-procurement.test.ts`'s "contractor response via secure token" coverage for the committee-token path, including a cross-record-leakage negative test.

**TICKET 4 — Job/quote rejection with reason** · *Milestone: M4*
- Business objective: REQ-07-07/08, REQ-08-01 through 08-04.
- Existing functionality to reuse: `ContractorQuote`/`WorkOrderVariation`'s existing (already API-supported, just not UI-exposed) reason field; `notifyUser`.
- Backend scope: add `REJECTED` to `MaintenanceRequestStatus` + a `rejectionReason` field; confirm/build the "reject all quotes → re-quote" action if not already covered by existing cancel+recreate.
- Frontend scope: expose the already-existing reason input on the quote/variation reject UI; add a reject action + reason field to the job detail screen.
- DB changes: new enum value + nullable text field.
- Dependencies: client decision on rejection-actor authority (committee-only vs. "or manager", §14) and the reason taxonomy (client's own doc has no defined list yet).
- Acceptance criteria: rejecting a job requires and records a reason; the reporter's notification includes that reason; the job closes with status `REJECTED`.
- Testing requirements: status-transition coverage mirroring `maintenance.test.ts`'s existing pattern.

**TICKET 5 — Work order data completeness** · *Milestone: M6*
- Business objective: REQ-09-05 through 09-08.
- Backend scope: add `siteAccessContact` and `standardConditions` fields to `WorkOrder`; confirm scope/GST are clearly carried from the quote.
- Frontend scope: render these fields on `WorkOrderDetailPage.tsx`.
- DB changes: two new nullable fields.
- Dependencies: client-supplied full standard-conditions text (currently only one example given).
- Acceptance criteria: a work order document contains all fields the client lists.
- Testing requirements: snapshot/contract test on WO creation payload shape.

**TICKET 6 — Closeout: Work Order ↔ Supplier Invoice linkage and three-way match** · *Milestone: M7*
- Business objective: REQ-11-01 through 11-03.
- Existing functionality to reuse: `SupplierInvoiceService.approve()`'s existing correct GL posting; the already-built accrual/cash separation.
- Backend scope: add an optional `workOrderId` (or commitment) reference to `SupplierInvoice`; a three-way-match validation (invoice amount vs. work order vs. approved quote, within a tolerance to be confirmed with the client); release the `PurchaseCommitment` on approval; support partial/progressive invoicing, approved variations, cancellations, and credit adjustments (§1a decision 6).
- Frontend scope: link from `WorkOrderDetailPage.tsx` to the originating/linked supplier invoice; surface match/mismatch status.
- DB changes: nullable FK on `SupplierInvoice`.
- Dependencies: Ticket 2/M6 (commitment entity must exist first); match-tolerance is still open (§14 Q14, not resolved by §1a); the `Contractor`/`Supplier` relationship is **resolved in direction** by §1a decision 15 (a reusable de-duplicating relationship, not a merge) but still needs detailed design.
- Acceptance criteria: approving an invoice linked to a work order releases that work order's commitment and posts the actual expense to the same Fund+GL the commitment was held against.
- Testing requirements: mirror the existing `supplier-invoices`/ledger-posting test patterns, extended for the new linkage.

**TICKET 7 — Completion checklist and feedback request** · *Milestone: M7*
- Business objective: REQ-10-01 through 10-05.
- Existing functionality to reuse: the maintenance-attachments presign/register/list pattern; `notifyUser`.
- Backend scope: widen `MaintenanceAttachmentsService`'s content-type map to accept PDFs for invoices/certificates; a completion-gate check (photos/invoice/certs present) before allowing the `COMPLETED` transition, **configurable by job category and organisation policy** (§1a decision 14 — not a fixed checklist for every job); a feedback-check-in notification trigger.
- Frontend scope: a completion checklist UI on `WorkOrderDetailPage.tsx`, driven by the per-category/policy configuration; a "request feedback" action.
- DB changes: none required (reuses existing attachment model), unless a distinct "certificate" attachment category is wanted.
- Dependencies: none blocking.
- Acceptance criteria: a work order cannot be marked `COMPLETED` without the required uploads present; a feedback request notification can be sent to the contractor (and optionally the lot owner).
- Testing requirements: extend `attachments.test.ts` and `work-orders.test.ts`'s existing transition-guard coverage.

### M5 — AI quotation intelligence *(not yet approved — roadmap only)*

**TICKET 8 — AI extraction of contractor quote PDFs** · *Milestone: M5*
- Business objective: REQ-06-01 through 06-04, 06-07.
- Existing functionality to reuse: `ai-interpreter.ts`'s generalised interpreter; the existing OCR/page-extraction providers.
- Backend scope: new Zod schema + prompt for quote fields (price, GST, scope, exclusions, validity date); a new call site in the quotes module running extraction on submitted quote attachments; extend `get_quote_comparison_facts` to surface the new fields.
- Frontend scope: display extracted fields on `QuoteComparisonPage.tsx`.
- DB changes: fields to store extracted quote data (or reuse the existing `OnboardingExtractedField`-style pattern, scoped to quotes).
- Dependencies: none blocking M1; confirmed per §1a decision 13 that this reuses the existing AI document-intelligence pipeline, with mandatory human review before any extracted data reaches a committee.
- Acceptance criteria: submitting a quote PDF automatically populates structured price/GST/scope/exclusions/validity fields, shown on the comparison page.
- Testing requirements: mirror the onboarding-extraction test pattern (schema validation, PII redaction still applied, budget/timeout enforcement).

**TICKET 9 — Editable AI quote-comparison summary** · *Milestone: M5*
- Business objective: REQ-06-10.
- Existing functionality to reuse: `onboarding-extraction-review.service.ts`'s field-level correction pattern.
- Backend scope: a quote-comparison-summary entity with per-field values + an append-only correction history, generated from Ticket 8's extracted data.
- Frontend scope: an editable summary view, with mandatory human review/edit before it can be sent to committee (§1a decision 13).
- DB changes: new entity mirroring `OnboardingFieldCorrection`'s shape.
- Dependencies: Ticket 8.
- Acceptance criteria: a manager can edit any AI-populated comparison field before it is included in the committee submission pack; every edit is recorded with who/when/previous value.

**TICKET 10 — Contractor Q&A** · *Milestone: M4*
- Business objective: REQ-06-11 through 06-14.
- Existing functionality to reuse: the RFQ token-based contractor access pattern; the activity-log system; the email template pattern.
- Backend scope: a clarification-message entity scoped to a quote round; endpoints for a manager to post a question and a contractor to reply (via the existing token-authenticated public route); activity logging.
- Frontend scope: a Q&A panel on `QuoteComparisonPage.tsx` and `RfqResponsePage.tsx`.
- DB changes: new message-thread entity.
- Dependencies: none blocking.
- Acceptance criteria: a manager can send a clarification question to a specific contractor; the contractor can reply via their existing secure link; replies are visible on the quote and logged in the activity feed.

**TICKET 11 — Scope-mismatch / red-flag detection** · *Milestone: M5*
- Business objective: REQ-06-09.
- Backend scope: comparison logic (rule-based or AI-assisted) flagging material differences between quotes' extracted scope/exclusions.
- Frontend scope: visual flag on `QuoteComparisonPage.tsx`.
- Dependencies: Ticket 8.
- Acceptance criteria: quotes with materially different scope/exclusions are visibly flagged for manager attention.

### Future initiatives (not milestoned, explicitly deferred per §1a)

**TICKET 12 — AI contractor discovery.** External business-directory/search integration by trade + postcode, auto-populating a new contractor record. New integration, not an AI-stack extension. Dependencies: a third-party data source decision with the client.

**TICKET 13 — Native mobile app and push infrastructure.** Covers REQ-01-03, 05-02/03/04, 06-13, 07-03. Explicitly deferred pending client agreement per §1a decision 11 — not to be counted as fulfilling any requirement in the interim. A separate, large initiative (device-token model, FCM/APNs or web-push, and either a dedicated mobile client or a PWA treatment of the existing responsive web app) — recommend scoping as its own roadmap, not embedded in this one.

**TICKET 14 — Inbound email quote submission.** REQ-05-05/06/07. Explicitly deferred per §1a decision 12 (manual attachment of externally-received quotes is in scope for the core release; automated parsing is not). Requires an inbound-email-receiving service and association logic; an enhancement on top of the already-working secure web-link submission path, not a replacement for it.

---

## 14. Outstanding questions requiring client clarification (annotated 2026-12-22)

Carried in directly from the client-document extraction pass, plus items raised independently by the backend/frontend audits. Each item is now tagged **RESOLVED** (by a §1a decision or a design choice made alongside it) or **STILL-OPEN** (unchanged, remains a real dependency for the milestone noted):

1. **STILL-OPEN.** "The agent" (REQ-05-07) vs. "team member" used everywhere else — same role, a typo, or a distinct role? To be resolved during M1 (Ticket 1g, REQ-05-07).
2. **STILL-OPEN.** The job "category" field is required but no taxonomy was supplied (only urgency got an explicit 3-value list).
3. **STILL-OPEN.** What quote count is "sufficient" to trigger AI comparison (REQ-06-01)? Relevant to M5, not M1.
4. **STILL-OPEN (mechanism resolved).** §1a decision 9 confirms the approval-policy engine will be extended with expenditure-threshold and emergency-pathway dimensions — but the client has not yet supplied the actual dollar thresholds or confirmed whether "Emergency" urgency triggers a bypass/escalation/SLA. Needed before M3.
5. **STILL-OPEN.** The suggested status flow shows one combined "Approved (or Rejected)" node, but §7 separately describes "reject all quotations → re-quote" as a loop back into RFQ. To be resolved during M1 (Ticket 1g, REQ-07-07).
6. **STILL-OPEN.** "Committee (or manager)" rejection authority (§8) vs. §7's committee-only framing — can a manager unilaterally reject a job outside the committee process, or is "manager" shorthand for who operationalises a committee decision? Relevant to M3/M4.
7. **STILL-OPEN.** The budget formula's GST inclusion/exclusion is still not stated, even with the accrual-vs-cash question now resolved (§1a decision 3) — needs an explicit ledger-design decision before M2.
8. **RESOLVED** — §1a decision 6: partial/progressive invoicing, approved variations, cancellations, and credit adjustments are explicitly in scope.
9. **RESOLVED** — §1a decisions 4/5: "Committed" maps to the `PurchaseCommitment` entity, created at work-order issuance (job-level allocation carries forward from quote through WO/invoice) and released on cancellation/invoice approval; it is not simply "approved-but-unissued quotes."
10. **STILL-OPEN.** The variation-approval process (REQ-09-12) still has no defined approver role or dollar threshold beyond the existing generic approval-policy mechanism — relevant to M3's approval-policy extension work, not M1.
11. **STILL-OPEN.** "Standard WO conditions" (REQ-09-08) full text is still needed from the client — relevant to M6, not M1.
12. **STILL-OPEN.** Hard block vs. soft override-able warning for the over-budget flag is still undecided — relevant to M2, not M1.
13. **RESOLVED** — §1a decision 7: completion, invoice approval, and payment remain three distinct events/states, not one collapsed "Completed & Paid" terminal status.
14. **STILL-OPEN.** The exact three-way-match semantics and tolerance are still undecided — relevant to M7, not M1.
15. **RESOLVED** — §1a decision 13: AI quote comparison reuses the existing AI stack under the same mandatory-human-review discipline already applied elsewhere, addressing the risk-tolerance question directly.
16. **RESOLVED** — §1a decision 12: automatic email-quote parsing is deferred (future initiative); manual attachment is the in-scope core-release capability.
17. **RESOLVED** — §1a decision 11: the existing secure, responsive web flow (plus token-based external access) satisfies the channel requirement for this release; native mobile is explicitly deferred, not a fulfilled requirement.
18. **RESOLVED** (design choice, M1 Ticket 1c): deriving reporter contact from the logged-in user's profile remains the default; explicit reporter-contact fields are additive, used only for the staff-logged-on-behalf-of case.
19. **STILL-OPEN.** Default notification channel where the client's document doesn't specify one — not addressed by any of the 16 decisions; relevant wherever new notifications are added (M1 assignment notifications use the existing in-app channel by default, consistent with current behaviour, but this doesn't resolve the general question for later milestones).
20. **STILL-OPEN.** The rejection-reason taxonomy (REQ-08-03) is still an unfilled placeholder in the client's own document — relevant to M4, not M1.
21. **STILL-OPEN.** Disposition of non-selected quotes when the committee approves one — relevant to M3/M4, not M1.
22. **RESOLVED** — §1a decision 3: "Actual Paid" means invoice-approved (accrual), not payment-allocated (cash). This was the single most consequential open question for the financial build and is now settled.
23. **RESOLVED** — §1a decisions 2 and 9: committee review is conditional/configurable (not a single organisation-wide rule), governed by the extended approval-policy engine's threshold/delegation/emergency dimensions.
24. **STILL-OPEN (direction set, fix pending).** §1a does not itself change this; M1 Ticket 1f commits to enforcing `StaffOnlyRoute` on the work-order detail route so a `COMMITTEE_MEMBER` can no longer reach it, with a purpose-built committee view to follow at M3 — but the fix itself has not yet been implemented as of this revision.

---

## 15. Risks and recommendations

**Inherent project risks:**
- Building the budget formula before resolving the accrual-vs-cash ("Actual Paid") ambiguity risks shipping a figure that silently misrepresents available budget for every approved-but-unpaid invoice — resolve this with the client before writing the aggregation function, not after.
- Skipping the row-lock discipline when implementing the budget-availability check is a genuine (not theoretical) overspend/race risk, since this is new code with nothing existing to inherit the lock from automatically — the precedent exists in three places in the codebase and must be explicitly copied.
- Three-way matching cannot be built until `SupplierInvoice` gains a work-order (or commitment) reference — treat this schema change as a prerequisite, not a parallel task.
- GST/BAS treatment is already flagged elsewhere in the codebase (ADR-031) as needing mandatory accountant sign-off before production use — this applies equally to any new quote/WO-level GST capture introduced by this feature.
- The client's document itself contains 24 open ambiguities (§14) — proceeding with implementation against an unresolved ambiguity (particularly #22, the financial one) risks rework.

**Pre-existing risks surfaced by this audit, relevant to this feature (not caused by it):**
- A `COMMITTEE_MEMBER` can currently reach the full staff work-order page due to a route-guard gap, contradicting an in-code comment's assumption — this should be fixed as part of, or just before, building the purpose-built committee view, so the new feature doesn't ship alongside a known access-control inconsistency.
- The `useIsOperational` navigation-shell check contradicts `RootRoute`'s own documented reasoning for `COMMITTEE_MEMBER`/`AGENT`/`OWNER` roles — worth fixing in the same pass as the committee feature, since committee members are about to become much more active users of the system.

**Recommendations:**
1. Resolve the financial-formula and approval-scope clarifications (§14, items 22–23) before starting Ticket 2/3 — they change the schema, not just the UI.
2. Build Phase 1 as one coherent release (a partial operational lifecycle — e.g. budget linkage without committee access, or vice versa — would leave the feature unusable end-to-end).
3. Treat Phase 2 (AI) as a genuine enhancement layer on top of a working Phase 1, not a dependency of it — the operational lifecycle must work with manual-only quote comparison if Phase 2 slips.
4. Explicitly scope AI contractor discovery and native mobile as their own later initiatives with the client, rather than estimating them alongside Phase 1/2 — both require capabilities (external search integration; mobile app development) outside this gap analysis's codebase-reuse findings.
