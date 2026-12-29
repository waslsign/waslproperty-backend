import { getPrismaClient } from '../../src/lib/prisma.js';

export const testPrisma = getPrismaClient();

/** resetDb() previously wiped wasl_property_dev's data (all rows, schema
 * untouched) because something invoked it outside the vitest harness —
 * vitest's setupFiles load `.env.test` before any app code runs, but a
 * one-off script run directly with node/tsx instead falls through to
 * `src/config/env.ts`'s `import 'dotenv/config'`, which backfills
 * DATABASE_URL from the real `.env` (the dev database) whenever it isn't
 * already set. This checks the ACTUAL resolved connection string at call
 * time, so it blocks the bulk delete regardless of how resetDb() was
 * invoked or which env file loaded — the previous incident could not have
 * happened with this in place. */
function assertTestDatabase() {
  const url = process.env.DATABASE_URL ?? '';
  const dbName = url.match(/\/([^/?]+)(\?|$)/)?.[1];
  if (!dbName || !dbName.endsWith('_test')) {
    throw new Error(
      `Refusing to run resetDb(): DATABASE_URL resolves to database "${dbName ?? '(unparseable)'}", ` +
        `not one ending in "_test". resetDb() deletes every row in this database and must never run ` +
        `against anything but the dedicated test database. Resolved DATABASE_URL: ${url || '(unset)'}`,
    );
  }
}

export async function resetDb() {
  assertTestDatabase();
  // WorkOrder.selectedQuoteId <-> ContractorQuote.workOrderId and
  // QuoteRound.awardedQuoteId <-> ContractorQuote.quoteRoundId are each a
  // circular FK pair — neither table in either pair can be fully deleted
  // first without violating the other direction, so both "award" links
  // are nulled out up front to break the cycles before any deletes run.
  await testPrisma.$transaction([
    testPrisma.workOrder.updateMany({ data: { selectedQuoteId: null } }),
    testPrisma.quoteRound.updateMany({ data: { awardedQuoteId: null } }),
    // PropertyDocument.createdPropertyId <-> Property is the same kind of
    // circular pair — a confirmed document points at the property it
    // created, so the link is broken before either side is deleted.
    testPrisma.propertyDocument.updateMany({ data: { createdPropertyId: null } }),
    // M16.2.1 — AccountingAccount.parentAccountId is a self-reference, and
    // sourceTemplateLineId/sourceImportBatchId each point at a row (an
    // AccountTemplateLine / AccountImportBatch) that must itself be
    // deletable without first checking every account that might reference
    // it — same cycle-breaking shape as the pairs above.
    testPrisma.accountingAccount.updateMany({
      data: { parentAccountId: null, sourceTemplateLineId: null, sourceImportBatchId: null },
    }),
  ]);

  await testPrisma.$transaction([
    testPrisma.documentAnalysis.deleteMany(),
    testPrisma.propertyDocument.deleteMany(),
    testPrisma.processingJob.deleteMany(),
    // Phase 2 document intelligence — all reference onboarding_documents,
    // so must go before it; onboarding_field_corrections references
    // onboarding_extracted_fields, so must go before that.
    testPrisma.onboardingFieldCorrection.deleteMany(),
    testPrisma.onboardingExtractedField.deleteMany(),
    testPrisma.onboardingValidationIssue.deleteMany(),
    testPrisma.onboardingDocumentSimilarity.deleteMany(),
    testPrisma.onboardingDocument.deleteMany(),
    testPrisma.onboardingSession.deleteMany(),
    testPrisma.aiMessage.deleteMany(),
    testPrisma.aiAuditEvent.deleteMany(),
    testPrisma.aiConversation.deleteMany(),
    testPrisma.activityEvent.deleteMany(),
    testPrisma.waslSignWebhookEvent.deleteMany(),
    // M7 — every completion/invoice-matching/closeout table references
    // work_orders (and some supplier_invoices, purchase_commitments,
    // contractors, suppliers, maintenance_requests, properties), so all go
    // before those below. Children first: corrections → fields →
    // extractions → (matches, which reference attachments/submissions) →
    // attachments → submissions → tokens; requirement exceptions →
    // requirements → policies.
    testPrisma.workOrderInvoiceFieldCorrection.deleteMany(),
    testPrisma.workOrderInvoiceExtractedField.deleteMany(),
    testPrisma.workOrderInvoiceExtraction.deleteMany(),
    testPrisma.workOrderInvoiceMatch.deleteMany(),
    testPrisma.workOrderObligationException.deleteMany(),
    testPrisma.workOrderFinancialCloseout.deleteMany(),
    testPrisma.workOrderCompletionAcceptance.deleteMany(),
    testPrisma.workOrderRequirementException.deleteMany(),
    testPrisma.maintenanceCompletionFeedback.deleteMany(),
    testPrisma.workOrderAttachment.deleteMany(),
    testPrisma.workOrderSubmission.deleteMany(),
    testPrisma.workOrderSubmissionToken.deleteMany(),
    testPrisma.maintenanceCompletionRequirement.deleteMany(),
    testPrisma.maintenanceCompletionPolicy.deleteMany(),
    testPrisma.contractorSupplierLink.deleteMany(),
    testPrisma.gstRegistrationPeriod.deleteMany(),
    // M2 — purchase_commitment_events references purchase_commitments;
    // purchase_commitments references work_orders/financial_funds/
    // financial_budget_lines/financial_configurations — both must go
    // before workOrder.deleteMany() below and before
    // financialBudgetLine/financialFund/financialConfiguration further
    // down.
    testPrisma.purchaseCommitmentEvent.deleteMany(),
    // M6 final remediation — references purchase_commitments and
    // work_orders, so it goes before both.
    testPrisma.workOrderCancellationAssessment.deleteMany(),
    testPrisma.purchaseCommitment.deleteMany(),
    // M6 — work_order_issuance_delivery_attempts references
    // work_order_issuance_documents, which references work_orders — both
    // must go before workOrder.deleteMany() below, same reasoning as the
    // purchase-commitment pair just above.
    // M6 final remediation — contractor document access tokens reference
    // delivery attempts, issuance documents, work orders and contractors.
    testPrisma.workOrderDocumentAccessToken.deleteMany(),
    testPrisma.workOrderIssuanceDeliveryAttempt.deleteMany(),
    testPrisma.workOrderIssuanceDocument.deleteMany(),
    testPrisma.notification.deleteMany(),
    testPrisma.communicationDelivery.deleteMany(),
    testPrisma.communicationRecipient.deleteMany(),
    testPrisma.communication.deleteMany(),
    testPrisma.savedAudience.deleteMany(),
    // M3 chokepoint #3 — committee_decisions now references
    // contractor_quotes (approvedQuoteId) AND work_order_variations
    // (approvedVariationId, added for variation-subject decisions), and
    // committee_submission_packs now references work_order_variations too
    // (variationId, added for variation-subject packs) — both FKs are
    // ON DELETE SET NULL, but committee_decisions' own CHECK constraint
    // (committee_decisions_target_consistency) requires an APPROVE_QUOTE/
    // APPROVE_VARIATION decision's matching id to stay non-null, so this
    // whole committee-tables block must go before workOrderVariation/
    // contractorQuote.deleteMany() below — deleting the decision/pack rows
    // outright first, rather than letting the FK cascade null out a field
    // the CHECK constraint still requires for that row's decisionType.
    testPrisma.committeeDecision.deleteMany(),
    testPrisma.committeeApprovalComment.deleteMany(),
    testPrisma.committeeApprovalToken.deleteMany(),
    testPrisma.committeeApprovalEligibleApprover.deleteMany(),
    testPrisma.committeeApprovalRequest.deleteMany(),
    testPrisma.committeeSubmissionPack.deleteMany(),
    // M5 — AI Quotation Intelligence. ContractorQuoteExtraction has an
    // ON DELETE RESTRICT FK to contractor_quote_attachments, and
    // ContractorQuoteFieldCorrection the same to contractor_quote_extracted_
    // fields, so both must be fully gone before the attachment/quote
    // deletes below — same reasoning as the committee-tables block above.
    testPrisma.contractorQuoteFieldCorrection.deleteMany(),
    testPrisma.contractorQuoteExtractedField.deleteMany(),
    testPrisma.contractorQuoteExtraction.deleteMany(),
    testPrisma.quoteComparisonSummary.deleteMany(),
    testPrisma.contractorQuoteAttachment.deleteMany(),
    testPrisma.workOrderVariationAttachment.deleteMany(),
    testPrisma.workOrderVariation.deleteMany(),
    testPrisma.quoteClarificationMessage.deleteMany(),
    testPrisma.quoteRoundInvitation.deleteMany(),
    testPrisma.contractorQuote.deleteMany(),
    testPrisma.workOrder.deleteMany(),
    testPrisma.quoteRound.deleteMany(),
    testPrisma.contractorCredential.deleteMany(),
    testPrisma.contractorComplianceRequirement.deleteMany(),
    testPrisma.organisationRolePermission.deleteMany(),
    testPrisma.approvalPolicyRule.deleteMany(),
    testPrisma.organisationApprovalPolicy.deleteMany(),
    // M3 — property_approval_policy_rules references property_approval_policies
    // and property; committee_approval_policies references property directly —
    // both must go before property.deleteMany() below.
    testPrisma.propertyApprovalPolicyRule.deleteMany(),
    testPrisma.propertyApprovalPolicy.deleteMany(),
    testPrisma.committeeApprovalPolicy.deleteMany(),
    testPrisma.contractor.deleteMany(),
    testPrisma.maintenanceRequestAttachment.deleteMany(),
    testPrisma.maintenanceRequest.deleteMany(),
    testPrisma.contactInvite.deleteMany(),
    testPrisma.propertyMembership.deleteMany(),
    testPrisma.propertyContact.deleteMany(),
    // M16.1 — financial_opening_balances/lot_opening_positions must go
    // before financial_funds/financial_configurations (which they
    // reference), which must go before space/property (ON DELETE RESTRICT
    // in both directions — see the schema's own doc comment).
    // M16.2 — financial_budget_lines reference both financial_funds and
    // financial_budgets, and financial_budgets self-references
    // (revisionOfBudgetId) — both must go before financial_funds/
    // financial_configurations.
    // M16.3 — levy_adjustments reference lot_levy_charges and
    // journal_entries; lot_levy_charges reference levy_schedules/
    // levy_installments/spaces/financial_funds; levy_installments
    // reference levy_schedules; levy_schedules reference financial_funds/
    // financial_budgets/journal_entries (nullable). All four must go
    // before financial_budget_lines/financial_budgets below and before
    // journal_lines/journal_entries further down.
    // M16.5 — payment_allocations reference lot_levy_charges (and
    // receipts/journal_entries) — must go before lot_levy_charges below.
    testPrisma.paymentAllocation.deleteMany(),
    testPrisma.levyAdjustment.deleteMany(),
    testPrisma.lotLevyCharge.deleteMany(),
    testPrisma.levyInstallment.deleteMany(),
    testPrisma.levySchedule.deleteMany(),
    testPrisma.financialBudgetLine.deleteMany(),
    testPrisma.financialBudget.deleteMany(),
    // M16.2.1 — accounting_accounts references financial_funds/
    // financial_configurations (and, after the cycle-break above, no
    // longer references itself or account_template_lines/
    // account_import_batches), so it must go before all of those; the
    // template/import tables themselves go before property/organisation.
    // M16.2.2 — journal_lines reference journal_entries/accounting_accounts/
    // financial_funds; journal_entries self-reference (reversalOfJournalId)
    // but one single deleteMany on the whole table is safe (Postgres checks
    // the FK after the statement, by which point every row in it is
    // already gone); posting_profile_rules reference accounting_accounts/
    // financial_funds; accounting_periods reference financial_configurations.
    // All four must go before accounting_accounts/financial_funds/
    // financial_configurations below.
    // M16.5 — receipts reference journal_entries/spaces/financial_funds/
    // accounting_accounts/financial_configurations (payment_allocations,
    // which also reference receipts, are already deleted above, before
    // lot_levy_charges) — must go before journal_entries/journal_lines.
    // M16.7 — bank_transaction_matches reference receipts/journal_lines/
    // bank_transactions (all nullable except bankTransactionId) — must go
    // before receipts/journal_lines/journal_entries below and before
    // bank_transactions. bank_transactions reference bank_accounts/
    // bank_statement_imports/bank_reconciliations — must go before all
    // three. bank_statement_imports and bank_reconciliations both
    // reference bank_accounts — must go before it; bank_accounts itself
    // references accounting_accounts/financial_funds/
    // financial_configurations — must go before those below.
    testPrisma.bankTransactionMatch.deleteMany(),
    testPrisma.bankTransaction.deleteMany(),
    testPrisma.bankStatementImport.deleteMany(),
    testPrisma.bankReconciliation.deleteMany(),
    testPrisma.bankAccount.deleteMany(),
    testPrisma.receipt.deleteMany(),
    // M16.9 — supplier_payment_allocations reference supplier_payments/
    // supplier_invoices/journal_entries — must go before all three.
    // supplier_payments and supplier_invoices both reference suppliers/
    // financial_funds/accounting_accounts/financial_configurations (and
    // supplier_invoices optionally journal_entries) — must go before those.
    // supplier_opening_positions reference financial_configurations/
    // suppliers (nullable)/accounting_accounts/financial_funds. suppliers
    // themselves reference financial_configurations/accounting_accounts
    // (defaultExpenseAccountId, nullable) — must go before those below.
    testPrisma.supplierPaymentAllocation.deleteMany(),
    testPrisma.supplierPayment.deleteMany(),
    testPrisma.supplierInvoice.deleteMany(),
    testPrisma.supplierOpeningPosition.deleteMany(),
    testPrisma.supplier.deleteMany(),
    // Phase 4B — migrated_period_summary_lines references
    // financial_configurations/financial_funds/accounting_accounts
    // (expenseAccountId, nullable) — must go before those below.
    testPrisma.migratedPeriodSummaryLine.deleteMany(),
    testPrisma.journalLine.deleteMany(),
    testPrisma.journalEntry.deleteMany(),
    testPrisma.postingProfileRule.deleteMany(),
    testPrisma.accountingPeriod.deleteMany(),
    testPrisma.accountingAccount.deleteMany(),
    testPrisma.accountImportBatch.deleteMany(),
    testPrisma.accountTemplateLine.deleteMany(),
    testPrisma.accountTemplate.deleteMany(),
    testPrisma.financialOpeningBalance.deleteMany(),
    testPrisma.lotOpeningPosition.deleteMany(),
    testPrisma.financialFund.deleteMany(),
    testPrisma.financialConfiguration.deleteMany(),
    // M16.6 — collection_notes/payment_reminders reference collection_cases
    // (and property/space/user, never journal_entries) — both must go
    // before collection_cases, and all three before space/property below.
    testPrisma.collectionNote.deleteMany(),
    // M16.8 — delivery attempts and the reminder policy both reference
    // payment_reminders/property and must go before payment_reminders and
    // property below.
    testPrisma.paymentReminderDeliveryAttempt.deleteMany(),
    testPrisma.paymentReminder.deleteMany(),
    testPrisma.reminderPolicy.deleteMany(),
    testPrisma.collectionCase.deleteMany(),
    testPrisma.space.deleteMany(),
    testPrisma.property.deleteMany(),
    testPrisma.session.deleteMany(),
    testPrisma.platformAuditEvent.deleteMany(),
    testPrisma.employeeSession.deleteMany(),
    testPrisma.employee.deleteMany(),
    testPrisma.organisationMembership.deleteMany(),
    testPrisma.user.deleteMany(),
    testPrisma.organisation.deleteMany(),
    // Public website demo enquiries — standalone, no FKs.
    testPrisma.demoEnquiry.deleteMany(),
  ]);
}
