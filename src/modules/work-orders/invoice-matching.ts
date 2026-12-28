import {
  Prisma,
  type PrismaClient,
  type PurchaseCommitmentValuationBasis,
  type SupplierInvoiceGstTreatment,
  type WorkOrderInvoiceKind,
} from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { formatDateOnly } from '../../lib/dateOnly.js';
import { BudgetAvailabilityService } from '../financials/budget-availability.service.js';
import { GstRegistrationService, type ResolvedGstStatus } from '../financials/gst-registration.service.js';
import { isLifecycleManaged } from '../financials/purchase-commitment.service.js';
import { resolveCompletionPolicy } from './completion-requirements.js';
import { basisAuthorisedTotal, WorkOrderVariationsService, type CommercialSummary } from './work-order-variations.service.js';

/**
 * M7 — maintenance-m7-architecture-design.md §9 (client §6). Deterministic
 * invoice ↔ work order matching. Pure over fresh reads: it never writes.
 * It runs on intake, on every DRAFT edit, through GET …/match, and AGAIN
 * inside the approval transaction under the work order → invoice →
 * commitment → financial_configurations locks (§11 step 5), so approval
 * always decides on current values.
 *
 * Definitions (§9, ADR-035 §3, ADR-036 §2):
 *   basisAmount           = the amount approval will debit to the expense
 *                           account (amount if RECOVERABLE, else total)
 *   authorisedBasisTotal  = the commercial summary on the commitment's basis
 *   approvedBasisTotal    = Σ approvedBasisAmount of this WO's APPROVED matches
 *   remaining (live WO)   = authorisedBasisTotal − approvedBasisTotal, capped
 *                           by the commitment's outstanding when one exists
 *   remaining (cancelled) = the commitment's outstanding (retained)
 *
 * No tolerance exists anywhere. Every explanation is template text built
 * from the numbers — no AI is involved.
 */

type Client = PrismaClient | Prisma.TransactionClient;

export type MatchSeverity = 'BLOCKING' | 'WARNING' | 'INFO';
export type MatchStatus = 'MATCHED' | 'MATCHED_WITH_WARNINGS' | 'BLOCKED';

/** Every §9 code, verbatim. */
export const MATCH_FINDING_CODES = [
  'DUPLICATE_INVOICE_NUMBER',
  'DUPLICATE_INVOICE_DOCUMENT',
  'POSSIBLE_DUPLICATE',
  'SUPPLIER_LINK_MISSING',
  'SUPPLIER_CONTRACTOR_MISMATCH',
  'SUPPLIER_INACTIVE',
  'ABN_MISMATCH',
  'WORK_ORDER_REFERENCE_MISMATCH',
  'WORK_ORDER_NOT_ISSUED',
  'WORK_ORDER_FINANCIALLY_CLOSED',
  'REVISED_WORK_ORDER_DOCUMENT_PENDING',
  'INVOICE_DATE_BEFORE_ISSUANCE',
  'EXCEEDS_REMAINING_AUTHORITY',
  'DEPENDS_ON_PENDING_VARIATION',
  'PENDING_VARIATION_EXISTS',
  'UNAUTHORISED_ADDITIONAL_CHARGES',
  'CURRENCY_MISMATCH',
  'GST_ARITHMETIC_MISMATCH',
  'GST_RATE_UNUSUAL',
  'GST_TREATMENT_DIFFERS_FROM_QUOTE',
  'GST_REGISTRATION_NOT_DECLARED',
  'COMMITMENT_VALUATION_BASIS_MISMATCH',
  'TAX_INVOICE_DETAILS_MISSING',
  'COMPLETION_NOT_ACCEPTED',
  'COMPLETION_EVIDENCE_OUTSTANDING',
  'INVOICE_DOCUMENT_MISSING',
  'ALLOCATION_MISMATCH',
  'COMMITMENT_OUT_OF_SYNC',
  'ACCOUNTING_PERIOD_CLOSED',
  'INVOICE_DATE_OUTSIDE_COMMITMENT_YEAR',
  'CANCELLED_WITHOUT_RETAINED_OBLIGATION',
  'EXCEEDS_RETAINED_OBLIGATION',
  'INVOICE_KIND_INVALID',
  'DEPOSIT_NOT_PERMITTED',
] as const;
export type MatchFindingCode = (typeof MATCH_FINDING_CODES)[number];

export interface MatchFinding {
  code: MatchFindingCode;
  severity: MatchSeverity;
  message: string;
  explanation: string;
  remedy: string | null;
  data: Record<string, unknown>;
}

/** An invoice line — from an accepted extraction or supplied by the caller. */
export interface MatchInvoiceLine {
  description?: string | null;
  amount?: string | number | null;
  outsideAuthorisedScope?: boolean;
  variationId?: string | null;
}

/**
 * Values that are not stored on SupplierInvoice. When `extracted` is
 * omitted, the accepted fields of the invoice document's
 * WorkOrderInvoiceExtraction are used (flat fieldPaths: workOrderReference,
 * supplierAbn, subtotal, gstAmount, totalAmount, lineItems).
 */
export interface MatchOverrides {
  extracted?: {
    workOrderReference?: string | null;
    supplierAbn?: string | null;
    subtotal?: string | number | null;
    gstAmount?: string | number | null;
    totalAmount?: string | number | null;
    lines?: MatchInvoiceLine[] | null;
  };
}

export interface AmountPair {
  gross: string;
  basis: string;
}

/** §10.3 — the authorised expenditure summary (strings, 2 dp). */
export interface AuthorisedExpenditureSummary {
  currencyCode: string;
  gstRegistrationStatus: ResolvedGstStatus;
  valuationBasis: PurchaseCommitmentValuationBasis | null;
  originalQuotation: { gross: string; exclGst: string | null; gst: string | null };
  approvedVariations: { gross: string; exclGst: string | null; count: number };
  pendingVariations: { gross: string; exclGst: string | null; count: number };
  authorisedTotal: { gross: string; basis: string | null };
  previouslyApproved: AmountPair & { count: number };
  remainingAuthority: { basis: string | null };
  commitment: {
    id: string;
    status: string;
    valuationBasis: PurchaseCommitmentValuationBasis;
    committed: string;
    consumed: string;
    released: string;
    outstanding: string;
  } | null;
  cancellation: { retainedAmount: string; releasedAmount: string; retainedOutstanding: string } | null;
  budgetLine: { planned: string; actual: string; outstandingCommitments: string; available: string } | null;
  currentInvoice?: { gross: string; basis: string; gstTreatment: SupplierInvoiceGstTreatment } | null;
  remainingAfter?: { basis: string | null } | null;
}

export interface InvoiceMatchEvaluation {
  status: MatchStatus;
  findings: MatchFinding[];
  summary: AuthorisedExpenditureSummary;
  basisAmount: string;
  gstTreatment: SupplierInvoiceGstTreatment;
  gstRegistrationStatus: ResolvedGstStatus;
  evaluatedAt: string;
}

const ZERO = new Prisma.Decimal(0);
const ACTIVE_INVOICE_STATUSES = ['DRAFT', 'APPROVED', 'PART_PAID', 'PAID'] as const;
const TAX_INVOICE_THRESHOLD = new Prisma.Decimal('82.50');
const money = (d: Prisma.Decimal) => d.toFixed(2);
const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');
const toDecimal = (v: string | number | null | undefined): Prisma.Decimal | null => {
  if (v == null || v === '') return null;
  try {
    return new Prisma.Decimal(v).toDecimalPlaces(2);
  } catch {
    return null;
  }
};

function finding(
  code: MatchFindingCode,
  severity: MatchSeverity,
  message: string,
  explanation: string,
  remedy: string | null,
  data: Record<string, unknown> = {},
): MatchFinding {
  return { code, severity, message, explanation, remedy, data };
}

export function matchStatusOf(findings: MatchFinding[]): MatchStatus {
  if (findings.some((f) => f.severity === 'BLOCKING')) return 'BLOCKED';
  if (findings.some((f) => f.severity === 'WARNING')) return 'MATCHED_WITH_WARNINGS';
  return 'MATCHED';
}

/** Accepted extraction fields of an invoice document (read-only). */
async function loadAcceptedExtraction(client: Client, attachmentId: string | null): Promise<NonNullable<MatchOverrides['extracted']>> {
  if (!attachmentId) return {};
  const extraction = await client.workOrderInvoiceExtraction.findUnique({
    where: { attachmentId },
    select: { fields: { where: { acceptedAt: { not: null } }, select: { fieldPath: true, currentValue: true } } },
  });
  if (!extraction) return {};
  const out: Record<string, unknown> = {};
  for (const f of extraction.fields) out[f.fieldPath] = f.currentValue;
  const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : null);
  return {
    workOrderReference: str(out.workOrderReference),
    supplierAbn: str(out.supplierAbn),
    subtotal: str(out.subtotal),
    gstAmount: str(out.gstAmount),
    totalAmount: str(out.totalAmount),
    lines: Array.isArray(out.lineItems) ? (out.lineItems as MatchInvoiceLine[]) : null,
  };
}

interface WorkOrderFinancialContext {
  workOrder: Prisma.WorkOrderGetPayload<{
    include: { contractor: { select: { id: true; name: true; businessNumber: true } }; maintenanceRequest: true };
  }>;
  summary: CommercialSummary;
  commitment: Prisma.PurchaseCommitmentGetPayload<{ include: { workOrder: { select: { maintenanceRequestId: true } }; events: true } }> | null;
  approvedMatches: { supplierInvoiceId: string; approvedBasisAmount: Prisma.Decimal | null; invoiceKind: WorkOrderInvoiceKind; supplierInvoice: { totalAmount: Prisma.Decimal } }[];
  cancellation: { retainedAmount: Prisma.Decimal; releasedAmount: Prisma.Decimal } | null;
  closedOut: boolean;
}

async function loadWorkOrderFinancialContext(client: Client, organisationId: string, workOrderId: string): Promise<WorkOrderFinancialContext> {
  const workOrder = await client.workOrder.findFirst({
    where: { id: workOrderId, organisationId },
    include: { contractor: { select: { id: true, name: true, businessNumber: true } }, maintenanceRequest: true },
  });
  if (!workOrder) throw new NotFoundError('Work order not found');
  const [summary, commitment, approvedMatches, cancellation, closeouts] = await Promise.all([
    new WorkOrderVariationsService(client as PrismaClient).getCommercialSummary(organisationId, workOrderId, client),
    client.purchaseCommitment.findUnique({
      where: { workOrderId },
      include: { workOrder: { select: { maintenanceRequestId: true } }, events: true },
    }),
    client.workOrderInvoiceMatch.findMany({
      where: { workOrderId, status: 'APPROVED' },
      select: { supplierInvoiceId: true, approvedBasisAmount: true, invoiceKind: true, supplierInvoice: { select: { totalAmount: true } } },
    }),
    client.workOrderCancellationAssessment.findUnique({ where: { workOrderId }, select: { retainedAmount: true, releasedAmount: true } }),
    client.workOrderFinancialCloseout.count({ where: { workOrderId } }),
  ]);
  return { workOrder, summary, commitment, approvedMatches, cancellation, closedOut: closeouts > 0 };
}

function outstandingOf(c: { committedAmount: Prisma.Decimal; consumedAmount: Prisma.Decimal; releasedAmount: Prisma.Decimal }) {
  return c.committedAmount.minus(c.consumedAmount).minus(c.releasedAmount);
}

/** The authorised total on `basis`. A GST_EXCLUSIVE commitment that was
 * explicitly corrected (ADR-035 §5) without a GST breakout on the summary
 * uses the commitment's committed amount — the audited figure (Adjusted, §9). */
function authorisedOnBasis(ctx: WorkOrderFinancialContext, basis: PurchaseCommitmentValuationBasis): { total: Prisma.Decimal | null; corrected: boolean } {
  const corrected = !!ctx.commitment?.events.some((e) => e.sourceType === 'VALUATION_BASIS_CORRECTION');
  try {
    return { total: basisAuthorisedTotal(ctx.summary, basis), corrected };
  } catch {
    if (corrected && ctx.commitment) return { total: ctx.commitment.committedAmount, corrected };
    return { total: null, corrected };
  }
}

/** §10.3 — the authorised expenditure summary, without a current invoice. */
export async function buildAuthorisedExpenditureSummary(
  client: Client,
  organisationId: string,
  workOrderId: string,
  options: { gstRegistrationStatus?: ResolvedGstStatus; context?: WorkOrderFinancialContext } = {},
): Promise<{ summary: AuthorisedExpenditureSummary; remaining: Prisma.Decimal | null; basis: PurchaseCommitmentValuationBasis; context: WorkOrderFinancialContext; authorisedBasis: Prisma.Decimal | null; corrected: boolean }> {
  const ctx = options.context ?? (await loadWorkOrderFinancialContext(client, organisationId, workOrderId));
  const { workOrder, summary, commitment } = ctx;
  const gstStatus =
    options.gstRegistrationStatus ?? (await new GstRegistrationService(client as PrismaClient).resolveGstStatus(client, workOrder.propertyId, new Date()));
  const basis: PurchaseCommitmentValuationBasis = commitment?.valuationBasis ?? (gstStatus === 'REGISTERED' ? 'GST_EXCLUSIVE' : 'GST_INCLUSIVE');
  const { total: authorisedBasis, corrected } = authorisedOnBasis(ctx, basis);

  const approvedBasis = ctx.approvedMatches.reduce((s, m) => s.plus(m.approvedBasisAmount ?? ZERO), ZERO);
  const approvedGross = ctx.approvedMatches.reduce((s, m) => s.plus(m.supplierInvoice.totalAmount), ZERO);
  const outstanding = commitment ? outstandingOf(commitment) : null;
  const commitmentOpen = commitment?.status === 'OPEN';

  let remaining: Prisma.Decimal | null;
  if (workOrder.status === 'CANCELLED') {
    remaining = commitment && commitmentOpen ? (outstanding as Prisma.Decimal) : ZERO;
  } else if (authorisedBasis == null) {
    remaining = null;
  } else {
    remaining = authorisedBasis.minus(approvedBasis);
    if (commitment) {
      const cap = commitmentOpen ? (outstanding as Prisma.Decimal) : ZERO;
      if (cap.lessThan(remaining)) remaining = cap;
    }
  }

  const originalGross = new Prisma.Decimal(summary.originalAmount);
  const originalExcl = summary.originalAmountExclGst ? new Prisma.Decimal(summary.originalAmountExclGst) : null;

  let budgetLine: AuthorisedExpenditureSummary['budgetLine'] = null;
  const lineId = commitment?.financialBudgetLineId ?? workOrder.maintenanceRequest?.financialBudgetLineId ?? null;
  if (lineId) {
    const availability = await new BudgetAvailabilityService(client as PrismaClient).computeForBudgetLine(
      organisationId,
      workOrder.propertyId,
      lineId,
      client,
    );
    if (!('noApprovedBudget' in availability)) {
      budgetLine = {
        planned: availability.plannedAmount,
        actual: availability.actual,
        outstandingCommitments: availability.outstandingCommitments,
        available: availability.available,
      };
    }
  }

  return {
    summary: {
      currencyCode: summary.currencyCode,
      gstRegistrationStatus: gstStatus,
      valuationBasis: commitment?.valuationBasis ?? null,
      originalQuotation: {
        gross: money(originalGross),
        exclGst: originalExcl ? money(originalExcl) : null,
        gst: originalExcl ? money(originalGross.minus(originalExcl)) : null,
      },
      approvedVariations: {
        gross: money(new Prisma.Decimal(summary.approvedVariationsTotal)),
        exclGst: summary.approvedVariationsExclGst,
        count: summary.approvedVariationCount,
      },
      pendingVariations: {
        gross: money(new Prisma.Decimal(summary.pendingVariationsTotal)),
        exclGst: summary.pendingVariationsExclGst,
        count: summary.pendingVariationCount,
      },
      authorisedTotal: { gross: money(new Prisma.Decimal(summary.authorisedTotal)), basis: authorisedBasis ? money(authorisedBasis) : null },
      previouslyApproved: { gross: money(approvedGross), basis: money(approvedBasis), count: ctx.approvedMatches.length },
      remainingAuthority: { basis: remaining ? money(remaining) : null },
      commitment: commitment
        ? {
            id: commitment.id,
            status: commitment.status,
            valuationBasis: commitment.valuationBasis,
            committed: money(commitment.committedAmount),
            consumed: money(commitment.consumedAmount),
            released: money(commitment.releasedAmount),
            outstanding: money(outstanding as Prisma.Decimal),
          }
        : null,
      cancellation:
        workOrder.status === 'CANCELLED' && ctx.cancellation
          ? {
              retainedAmount: money(ctx.cancellation.retainedAmount),
              releasedAmount: money(ctx.cancellation.releasedAmount),
              retainedOutstanding: money(commitment && commitmentOpen ? (outstanding as Prisma.Decimal) : ZERO),
            }
          : workOrder.status === 'CANCELLED'
            ? { retainedAmount: '0.00', releasedAmount: '0.00', retainedOutstanding: money(commitment && commitmentOpen ? (outstanding as Prisma.Decimal) : ZERO) }
            : null,
      budgetLine,
    },
    remaining,
    basis,
    context: ctx,
    authorisedBasis,
    corrected,
  };
}

/**
 * §9 — evaluates one linked invoice against its work order. `invoiceId`
 * must have a WorkOrderInvoiceMatch on `workOrderId` (404 otherwise).
 */
export async function evaluateInvoiceMatch(
  client: Client,
  input: { organisationId: string; workOrderId: string; invoiceId: string; overrides?: MatchOverrides },
): Promise<InvoiceMatchEvaluation> {
  const { organisationId, workOrderId, invoiceId } = input;
  const match = await client.workOrderInvoiceMatch.findFirst({
    where: { supplierInvoiceId: invoiceId, workOrderId, organisationId },
    include: {
      supplierInvoice: { include: { supplier: true } },
      invoiceDocument: { select: { id: true, sha256: true, status: true } },
      submission: { select: { id: true, declaredTotalAmount: true, declaredGstAmount: true } },
    },
  });
  if (!match) throw new NotFoundError('Work order invoice not found');
  const invoice = match.supplierInvoice;
  const supplier = invoice.supplier;

  const gstService = new GstRegistrationService(client as PrismaClient);
  const gst = await gstService.resolveGstTreatment(client, invoice.propertyId, invoice.invoiceDate, invoice.gstAmount);
  const built = await buildAuthorisedExpenditureSummary(client, organisationId, workOrderId, { gstRegistrationStatus: gst.status });
  const { summary, remaining, basis, context: ctx, authorisedBasis, corrected } = built;
  const { workOrder, commitment } = ctx;
  const basisAmount = gst.recognisedExpenseAmount(invoice);
  const extracted = input.overrides?.extracted ?? (await loadAcceptedExtraction(client, match.invoiceDocumentId));

  const findings: MatchFinding[] = [];
  const cancelled = workOrder.status === 'CANCELLED';
  const otherApproved = ctx.approvedMatches.filter((m) => m.supplierInvoiceId !== invoice.id);

  // --- Duplicates ---------------------------------------------------------
  const normalised = invoice.invoiceNumberNormalised ?? invoice.invoiceNumber.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const duplicateNumber = await client.supplierInvoice.findFirst({
    where: {
      propertyId: invoice.propertyId,
      supplierId: invoice.supplierId,
      invoiceNumberNormalised: normalised,
      id: { not: invoice.id },
      status: { notIn: ['VOID', 'REVERSED'] },
    },
    select: { id: true, publicReference: true },
  });
  if (duplicateNumber) {
    findings.push(
      finding(
        'DUPLICATE_INVOICE_NUMBER',
        'BLOCKING',
        `Invoice number ${invoice.invoiceNumber} is already recorded for ${supplier.name}.`,
        `${supplier.name} invoice ${invoice.invoiceNumber} already exists as ${duplicateNumber.publicReference}.`,
        `Void this entry; the invoice is already recorded as ${duplicateNumber.publicReference}.`,
        { duplicateInvoiceId: duplicateNumber.id, duplicatePublicReference: duplicateNumber.publicReference },
      ),
    );
  }
  if (match.invoiceDocument) {
    const duplicateDocument = await client.workOrderAttachment.findFirst({
      where: {
        organisationId,
        kind: 'SUPPLIER_INVOICE',
        status: 'ACTIVE',
        sha256: match.invoiceDocument.sha256,
        id: { not: match.invoiceDocument.id },
        OR: [
          { invoiceMatches: { some: { supplierInvoiceId: { not: invoice.id }, supplierInvoice: { status: { not: 'VOID' } } } } },
          { submission: { status: { not: 'REJECTED' }, ...(match.submissionId ? { id: { not: match.submissionId } } : {}) } },
        ],
      },
      select: { id: true, workOrderId: true },
    });
    if (duplicateDocument) {
      findings.push(
        finding(
          'DUPLICATE_INVOICE_DOCUMENT',
          'BLOCKING',
          'The same invoice document is already recorded against another invoice or submission.',
          'The document’s SHA-256 fingerprint equals another active invoice document in this organisation.',
          'Void this entry; the invoice document is already recorded.',
          { duplicateAttachmentId: duplicateDocument.id, workOrderId: duplicateDocument.workOrderId },
        ),
      );
    }
  }
  const from = new Date(invoice.invoiceDate.getTime() - 7 * 86_400_000);
  const to = new Date(invoice.invoiceDate.getTime() + 7 * 86_400_000);
  const possible = await client.supplierInvoice.findFirst({
    where: {
      propertyId: invoice.propertyId,
      supplierId: invoice.supplierId,
      totalAmount: invoice.totalAmount,
      invoiceDate: { gte: from, lte: to },
      id: { not: invoice.id },
      status: { in: [...ACTIVE_INVOICE_STATUSES] },
      NOT: { invoiceNumberNormalised: normalised },
    },
    select: { id: true, publicReference: true, invoiceNumber: true, invoiceDate: true },
  });
  if (possible) {
    findings.push(
      finding(
        'POSSIBLE_DUPLICATE',
        'WARNING',
        `A ${money(invoice.totalAmount)} invoice from ${supplier.name} within 7 days already exists (${possible.invoiceNumber}).`,
        `${possible.publicReference} (${possible.invoiceNumber}, ${formatDateOnly(possible.invoiceDate)}) has the same supplier and total.`,
        'Confirm this is a separate charge.',
        { otherInvoiceId: possible.id, otherPublicReference: possible.publicReference },
      ),
    );
  }

  // --- Supplier / contractor identity ---------------------------------------
  const link = workOrder.contractorId
    ? await client.contractorSupplierLink.findFirst({
        where: { contractorId: workOrder.contractorId, propertyId: workOrder.propertyId, endedAt: null },
        select: { id: true, supplierId: true },
      })
    : null;
  if (!link) {
    findings.push(
      finding(
        'SUPPLIER_LINK_MISSING',
        'BLOCKING',
        'The work order’s contractor is not linked to a supplier on this property.',
        workOrder.contractor
          ? `${workOrder.contractor.name} has no active contractor–supplier link for this property, so the payee cannot be verified.`
          : 'This work order has no contractor, so the payee cannot be verified.',
        'Link the contractor to a supplier.',
        { contractorId: workOrder.contractorId },
      ),
    );
  } else if (link.supplierId !== invoice.supplierId) {
    findings.push(
      finding(
        'SUPPLIER_CONTRACTOR_MISMATCH',
        'BLOCKING',
        `${supplier.name} is not the supplier linked to this work order’s contractor.`,
        `The contractor is linked to supplier ${link.supplierId}, but the invoice is from ${supplier.name}.`,
        'Invoice must be from the contractor’s linked supplier.',
        { linkedSupplierId: link.supplierId, invoiceSupplierId: invoice.supplierId },
      ),
    );
  }
  if (supplier.status !== 'ACTIVE') {
    findings.push(
      finding(
        'SUPPLIER_INACTIVE',
        'BLOCKING',
        `${supplier.name} is inactive.`,
        `Supplier ${supplier.name} has status ${supplier.status}.`,
        'Reactivate through the supplier workflow.',
        { supplierId: supplier.id },
      ),
    );
  }
  const supplierAbn = digits(supplier.legalIdentityValue);
  const contractorAbn = digits(workOrder.contractor?.businessNumber);
  const extractedAbn = digits(extracted.supplierAbn ?? null);
  const abnPairs: [string, string, string][] = [];
  if (supplierAbn && contractorAbn && supplierAbn !== contractorAbn) abnPairs.push(['supplier record', 'contractor', `${supplierAbn} ≠ ${contractorAbn}`]);
  if (extractedAbn && supplierAbn && extractedAbn !== supplierAbn) abnPairs.push(['invoice', 'supplier record', `${extractedAbn} ≠ ${supplierAbn}`]);
  if (extractedAbn && contractorAbn && extractedAbn !== contractorAbn) abnPairs.push(['invoice', 'contractor', `${extractedAbn} ≠ ${contractorAbn}`]);
  if (abnPairs.length > 0) {
    findings.push(
      finding(
        'ABN_MISMATCH',
        'WARNING',
        'The ABNs on the invoice, supplier and contractor do not agree.',
        abnPairs.map(([a, b, v]) => `${a} vs ${b}: ${v}`).join('; '),
        'Verify the supplier identity before approving.',
        { supplierAbn: supplierAbn || null, contractorAbn: contractorAbn || null, invoiceAbn: extractedAbn || null },
      ),
    );
  }

  // --- Work order reference and status ---------------------------------------
  const extractedRef = (extracted.workOrderReference ?? '').trim();
  if (extractedRef && extractedRef.toUpperCase() !== workOrder.publicReference.toUpperCase()) {
    findings.push(
      finding(
        'WORK_ORDER_REFERENCE_MISMATCH',
        'WARNING',
        `The invoice quotes work order reference ${extractedRef}, not ${workOrder.publicReference}.`,
        `Reference on the invoice: ${extractedRef}; this work order: ${workOrder.publicReference}.`,
        'Confirm the invoice relates to this work order.',
        { invoiceReference: extractedRef, workOrderReference: workOrder.publicReference },
      ),
    );
  }
  if (workOrder.status === 'DRAFT' || workOrder.status === 'READY') {
    findings.push(
      finding(
        'WORK_ORDER_NOT_ISSUED',
        'BLOCKING',
        'The work order has not been issued.',
        `Work order ${workOrder.publicReference} is ${workOrder.status}; no expenditure has been authorised yet.`,
        'Issue the work order first.',
        { status: workOrder.status },
      ),
    );
  }
  if (ctx.closedOut) {
    findings.push(
      finding(
        'WORK_ORDER_FINANCIALLY_CLOSED',
        'BLOCKING',
        'The work order is financially closed.',
        `Work order ${workOrder.publicReference} has a recorded financial closeout; no further invoices can be matched to it.`,
        'Use a new work order.',
      ),
    );
  }
  const latestDocument = await client.workOrderIssuanceDocument.findFirst({
    where: { workOrderId },
    orderBy: { version: 'desc' },
    select: { version: true, status: true },
  });
  if (latestDocument && (latestDocument.status === 'PENDING' || latestDocument.status === 'FAILED')) {
    findings.push(
      finding(
        'REVISED_WORK_ORDER_DOCUMENT_PENDING',
        'WARNING',
        `Revised work order document version ${latestDocument.version} is ${latestDocument.status.toLowerCase()}.`,
        'The contractor may not hold the current authorised terms.',
        'Contractor may not hold the current terms.',
        { version: latestDocument.version, status: latestDocument.status },
      ),
    );
  }
  if (workOrder.issuedAt && formatDateOnly(invoice.invoiceDate) < formatDateOnly(workOrder.issuedAt)) {
    findings.push(
      finding(
        'INVOICE_DATE_BEFORE_ISSUANCE',
        'WARNING',
        'The invoice is dated before the work order was issued.',
        `Invoice date ${formatDateOnly(invoice.invoiceDate)} precedes issuance on ${formatDateOnly(workOrder.issuedAt)}.`,
        'Work may predate authorisation.',
        { invoiceDate: formatDateOnly(invoice.invoiceDate), issuedOn: formatDateOnly(workOrder.issuedAt) },
      ),
    );
  }

  // --- Authority ------------------------------------------------------------
  const pendingBasis =
    basis === 'GST_EXCLUSIVE' && ctx.summary.pendingVariationsExclGst != null
      ? new Prisma.Decimal(ctx.summary.pendingVariationsExclGst)
      : new Prisma.Decimal(ctx.summary.pendingVariationsTotal);
  if (!cancelled && remaining != null) {
    if (basisAmount.greaterThan(remaining)) {
      const coveredByPending = ctx.summary.pendingVariationCount > 0 && basisAmount.lessThanOrEqualTo(remaining.plus(pendingBasis));
      if (coveredByPending) {
        findings.push(
          finding(
            'DEPENDS_ON_PENDING_VARIATION',
            'BLOCKING',
            'This invoice relies on a variation that has not been approved yet.',
            `Invoice ${money(basisAmount)} exceeds the remaining authority of ${money(remaining)}; pending variations of ${money(pendingBasis)} would cover it once approved.`,
            'Complete the pending variation’s approval first.',
            { basisAmount: money(basisAmount), remaining: money(remaining), pendingVariations: money(pendingBasis) },
          ),
        );
      } else {
        findings.push(
          finding(
            'EXCEEDS_REMAINING_AUTHORITY',
            'BLOCKING',
            'This invoice exceeds the remaining authorised expenditure.',
            `Invoice ${money(basisAmount)} (${basis === 'GST_EXCLUSIVE' ? 'excl. GST' : 'incl. GST'}) exceeds the remaining authority of ${money(remaining)} by ${money(basisAmount.minus(remaining))}.`,
            'Authorise a variation for the additional amount.',
            { basisAmount: money(basisAmount), remaining: money(remaining), excess: money(basisAmount.minus(remaining)) },
          ),
        );
      }
    } else if (ctx.summary.pendingVariationCount > 0) {
      findings.push(
        finding(
          'PENDING_VARIATION_EXISTS',
          'INFO',
          `${ctx.summary.pendingVariationCount} variation(s) are pending approval.`,
          `The invoice fits within the remaining authority of ${money(remaining)} without them.`,
          null,
          { pendingVariations: money(pendingBasis), count: ctx.summary.pendingVariationCount },
        ),
      );
    }
  }
  if (!cancelled && authorisedBasis == null) {
    findings.push(
      finding(
        'COMMITMENT_OUT_OF_SYNC',
        'BLOCKING',
        'The authorised total cannot be valued on the commitment’s basis.',
        'The commitment is valued excluding GST but the governing quotation or an approved variation has no GST breakout.',
        'Refer to support. Never auto-fixed.',
        { valuationBasis: basis },
      ),
    );
  } else if (!cancelled && commitment && authorisedBasis && !corrected && isLifecycleManaged(commitment) && !commitment.committedAmount.equals(authorisedBasis)) {
    findings.push(
      finding(
        'COMMITMENT_OUT_OF_SYNC',
        'BLOCKING',
        'The purchase commitment does not equal the authorised total.',
        `Committed ${money(commitment.committedAmount)} ≠ authorised ${money(authorisedBasis)} on the ${basis} basis.`,
        'Refer to support. Never auto-fixed.',
        { committed: money(commitment.committedAmount), authorised: money(authorisedBasis) },
      ),
    );
  }

  const lines = extracted.lines ?? [];
  const approvedVariationIds = new Set(
    (await client.workOrderVariation.findMany({ where: { workOrderId, status: 'APPROVED' }, select: { id: true } })).map((v) => v.id),
  );
  const unauthorisedLines = lines.filter((l) => l.outsideAuthorisedScope === true && !(l.variationId && approvedVariationIds.has(l.variationId)));
  if (unauthorisedLines.length > 0) {
    findings.push(
      finding(
        'UNAUTHORISED_ADDITIONAL_CHARGES',
        'BLOCKING',
        `${unauthorisedLines.length} invoice line(s) charge for work outside the authorised scope.`,
        unauthorisedLines.map((l) => `${l.description ?? 'Line'}${l.amount != null ? ` (${l.amount})` : ''}`).join('; '),
        'Remove the charge or authorise a variation.',
        { lines: unauthorisedLines.map((l) => ({ description: l.description ?? null, amount: l.amount ?? null })) },
      ),
    );
  }

  // --- Currency -----------------------------------------------------------------
  const configuration = await client.financialConfiguration.findUnique({ where: { propertyId: invoice.propertyId }, select: { currencyCode: true } });
  if (match.declaredCurrencyCode !== workOrder.currencyCode || (configuration?.currencyCode && match.declaredCurrencyCode !== configuration.currencyCode)) {
    findings.push(
      finding(
        'CURRENCY_MISMATCH',
        'BLOCKING',
        `The invoice is in ${match.declaredCurrencyCode}; this work order is in ${workOrder.currencyCode}.`,
        `Declared ${match.declaredCurrencyCode}; work order ${workOrder.currencyCode}; scheme ${configuration?.currencyCode ?? 'not set'}.`,
        `No FX in M7: obtain an invoice in ${workOrder.currencyCode}.`,
        { declared: match.declaredCurrencyCode, workOrder: workOrder.currencyCode, scheme: configuration?.currencyCode ?? null },
      ),
    );
  }

  // --- GST ------------------------------------------------------------------------
  const arithmeticProblems: string[] = [];
  const exSub = toDecimal(extracted.subtotal);
  const exGst = toDecimal(extracted.gstAmount);
  const exTotal = toDecimal(extracted.totalAmount);
  if (exSub && exGst && exTotal && !exSub.plus(exGst).equals(exTotal)) {
    arithmeticProblems.push(`extracted subtotal ${money(exSub)} + GST ${money(exGst)} ≠ total ${money(exTotal)}`);
  }
  if (match.submission?.declaredTotalAmount && !match.submission.declaredTotalAmount.equals(invoice.totalAmount)) {
    arithmeticProblems.push(`contractor-declared total ${money(match.submission.declaredTotalAmount)} ≠ entered total ${money(invoice.totalAmount)}`);
  }
  if (arithmeticProblems.length > 0) {
    findings.push(
      finding(
        'GST_ARITHMETIC_MISMATCH',
        'BLOCKING',
        'The invoice figures do not add up.',
        arithmeticProblems.join('; '),
        'Correct the entered figures.',
        { problems: arithmeticProblems },
      ),
    );
  }
  if (!invoice.gstAmount.isZero()) {
    const expected = invoice.amount.times('0.10').toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (invoice.gstAmount.minus(expected).abs().greaterThan('0.01')) {
      findings.push(
        finding(
          'GST_RATE_UNUSUAL',
          'WARNING',
          'The GST is not 10% of the ex-GST amount.',
          `GST ${money(invoice.gstAmount)} vs 10% of ${money(invoice.amount)} = ${money(expected)}.`,
          'Check for GST-free lines.',
          { gstAmount: money(invoice.gstAmount), expected: money(expected) },
        ),
      );
    }
  }
  const governingQuote = await client.contractorQuote.findFirst({
    where: { workOrderId, status: { notIn: ['REJECTED', 'EXPIRED'] } },
    orderBy: { createdAt: 'desc' },
    select: { gstAmount: true },
  });
  if (governingQuote?.gstAmount != null) {
    const quoteHasGst = governingQuote.gstAmount.greaterThan(0);
    const invoiceHasGst = invoice.gstAmount.greaterThan(0);
    if (quoteHasGst !== invoiceHasGst) {
      findings.push(
        finding(
          'GST_TREATMENT_DIFFERS_FROM_QUOTE',
          'WARNING',
          quoteHasGst ? 'The quotation included GST but the invoice has none.' : 'The quotation had no GST but the invoice charges GST.',
          `Quotation GST ${money(governingQuote.gstAmount)}; invoice GST ${money(invoice.gstAmount)}.`,
          'Confirm the contractor’s GST status.',
          { quoteGst: money(governingQuote.gstAmount), invoiceGst: money(invoice.gstAmount) },
        ),
      );
    }
  }
  if (invoice.gstAmount.greaterThan(0) && gst.status === 'NOT_DECLARED') {
    findings.push(
      finding(
        'GST_REGISTRATION_NOT_DECLARED',
        'BLOCKING',
        'The scheme’s GST registration is not declared for the invoice date.',
        `Invoice GST ${money(invoice.gstAmount)} cannot be valued against the commitment until the scheme declares whether it recovers GST on ${formatDateOnly(invoice.invoiceDate)}.`,
        'Declare the scheme’s GST registration (financial settings).',
        { invoiceDate: formatDateOnly(invoice.invoiceDate) },
      ),
    );
  }
  if (
    commitment &&
    gst.status !== 'NOT_DECLARED' &&
    ((gst.treatment === 'RECOVERABLE' && commitment.valuationBasis === 'GST_INCLUSIVE') ||
      (gst.treatment === 'NOT_RECOVERABLE' && commitment.valuationBasis === 'GST_EXCLUSIVE'))
  ) {
    findings.push(
      finding(
        'COMMITMENT_VALUATION_BASIS_MISMATCH',
        'BLOCKING',
        'The invoice and the commitment are valued on different GST bases.',
        `The invoice is ${gst.treatment === 'RECOVERABLE' ? 'GST-recoverable (expense excludes GST)' : 'not GST-recoverable (expense includes GST)'}, but the commitment is valued ${commitment.valuationBasis === 'GST_INCLUSIVE' ? 'including' : 'excluding'} GST.`,
        'Correct the commitment basis (ADR-035 §5) or refer to the accountant.',
        { gstTreatment: gst.treatment, valuationBasis: commitment.valuationBasis },
      ),
    );
  }
  if (gst.treatment === 'RECOVERABLE' && invoice.totalAmount.greaterThan(TAX_INVOICE_THRESHOLD) && !supplierAbn) {
    findings.push(
      finding(
        'TAX_INVOICE_DETAILS_MISSING',
        'WARNING',
        `${supplier.name} has no ABN on record.`,
        `A GST credit on an invoice above ${money(TAX_INVOICE_THRESHOLD)} generally needs a valid tax invoice showing the supplier’s ABN.`,
        'Obtain a valid tax invoice before claiming GST.',
        { totalAmount: money(invoice.totalAmount) },
      ),
    );
  }

  // --- Evidence ---------------------------------------------------------------------
  if (match.invoiceKind === 'FINAL' && workOrder.status !== 'COMPLETED') {
    findings.push(
      finding(
        'COMPLETION_NOT_ACCEPTED',
        'BLOCKING',
        'A final invoice needs completion to be accepted first.',
        `Work order ${workOrder.publicReference} is ${workOrder.status}; completion has not been verified and accepted.`,
        'Accept completion first.',
        { status: workOrder.status },
      ),
    );
  }
  if (match.invoiceKind === 'PROGRESS') {
    const [progress, evidence] = await Promise.all([
      client.workOrderSubmission.count({ where: { workOrderId, kind: { in: ['PROGRESS_UPDATE', 'COMPLETION_REPORT'] } } }),
      client.workOrderAttachment.count({ where: { workOrderId, status: 'ACTIVE', kind: { not: 'SUPPLIER_INVOICE' } } }),
    ]);
    if (progress === 0 && evidence === 0) {
      findings.push(
        finding(
          'COMPLETION_EVIDENCE_OUTSTANDING',
          'WARNING',
          'No progress update or evidence has been recorded for this progress invoice.',
          'A progress claim is usually supported by a progress update or photos.',
          null,
        ),
      );
    }
  }
  if (!match.invoiceDocumentId) {
    findings.push(
      finding('INVOICE_DOCUMENT_MISSING', 'WARNING', 'The original invoice document is not attached.', 'No source document is recorded for this invoice.', 'Attach the original invoice.'),
    );
  }

  // --- Allocation -------------------------------------------------------------------
  const mr = workOrder.maintenanceRequest;
  const allocationProblems: string[] = [];
  const expectedFund = commitment?.financialFundId ?? mr?.financialFundId ?? null;
  if (expectedFund && invoice.financialFundId !== expectedFund) allocationProblems.push('fund differs from the work order allocation');
  let expectedAccount = mr?.expenseAccountId ?? null;
  if (!expectedAccount && (commitment?.financialBudgetLineId ?? mr?.financialBudgetLineId)) {
    const line = await client.financialBudgetLine.findUnique({
      where: { id: (commitment?.financialBudgetLineId ?? mr?.financialBudgetLineId) as string },
      select: { accountId: true },
    });
    expectedAccount = line?.accountId ?? null;
  }
  if (expectedAccount && invoice.expenseAccountId !== expectedAccount) allocationProblems.push('expense account differs from the work order allocation');
  if (commitment && mr && (mr.financialBudgetLineId ?? null) !== (commitment.financialBudgetLineId ?? null)) {
    allocationProblems.push('the maintenance request’s budget line changed since the commitment was created');
  }
  if (allocationProblems.length > 0) {
    findings.push(
      finding(
        'ALLOCATION_MISMATCH',
        'BLOCKING',
        'The invoice does not post to the work order’s financial allocation.',
        allocationProblems.join('; '),
        'Invoice must post to the work order’s allocation.',
        { problems: allocationProblems, expectedFundId: expectedFund, expectedExpenseAccountId: expectedAccount },
      ),
    );
  }
  const period = await client.accountingPeriod.findFirst({
    where: { propertyId: invoice.propertyId, startDate: { lte: invoice.invoiceDate }, endDate: { gte: invoice.invoiceDate } },
    select: { id: true, status: true },
  });
  if (!period || period.status !== 'OPEN') {
    findings.push(
      finding(
        'ACCOUNTING_PERIOD_CLOSED',
        'BLOCKING',
        `No open accounting period covers ${formatDateOnly(invoice.invoiceDate)}.`,
        period ? `The period covering ${formatDateOnly(invoice.invoiceDate)} is ${period.status}.` : `No accounting period covers ${formatDateOnly(invoice.invoiceDate)}.`,
        'Reopen the period (financials.approve) or re-date per accounting policy.',
        { invoiceDate: formatDateOnly(invoice.invoiceDate), periodStatus: period?.status ?? null },
      ),
    );
  }
  const lineId = commitment?.financialBudgetLineId ?? mr?.financialBudgetLineId ?? null;
  if (lineId) {
    const line = await client.financialBudgetLine.findUnique({
      where: { id: lineId },
      select: { budget: { select: { financialYearStartDate: true, financialYearEndDate: true } } },
    });
    if (line && (invoice.invoiceDate < line.budget.financialYearStartDate || invoice.invoiceDate > line.budget.financialYearEndDate)) {
      findings.push(
        finding(
          'INVOICE_DATE_OUTSIDE_COMMITMENT_YEAR',
          'WARNING',
          'The invoice falls outside the commitment’s financial year.',
          `Invoice date ${formatDateOnly(invoice.invoiceDate)}; budget year ${formatDateOnly(line.budget.financialYearStartDate)} – ${formatDateOnly(line.budget.financialYearEndDate)}.`,
          'Actual will fall in another financial year (accountant confirmation, §26).',
        ),
      );
    }
  }

  // --- Cancelled work orders ----------------------------------------------------------
  if (cancelled) {
    const exception = await client.workOrderObligationException.findUnique({ where: { supplierInvoiceId: invoice.id }, select: { id: true } });
    const outstanding = commitment ? outstandingOf(commitment) : ZERO;
    const retainedOpen = !!commitment && commitment.status === 'OPEN' && outstanding.greaterThan(0);
    if (!retainedOpen && !exception) {
      findings.push(
        finding(
          'CANCELLED_WITHOUT_RETAINED_OBLIGATION',
          'BLOCKING',
          'The work order was cancelled with no retained obligation to match this invoice against.',
          commitment ? `The commitment is ${commitment.status} with ${money(outstanding)} outstanding.` : 'The work order has no purchase commitment.',
          'Record an obligation exception (§15).',
          { commitmentStatus: commitment?.status ?? null, outstanding: money(outstanding) },
        ),
      );
    } else if (retainedOpen && basisAmount.greaterThan(outstanding)) {
      findings.push(
        finding(
          'EXCEEDS_RETAINED_OBLIGATION',
          'BLOCKING',
          'This invoice exceeds the obligation retained at cancellation.',
          `Invoice ${money(basisAmount)} exceeds the retained outstanding of ${money(outstanding)} by ${money(basisAmount.minus(outstanding))}. Released amounts can never be consumed.`,
          'Record an obligation exception (§15).',
          { basisAmount: money(basisAmount), retainedOutstanding: money(outstanding), shortfall: money(basisAmount.minus(outstanding)) },
        ),
      );
    }
  }
  const kindProblem =
    match.invoiceKind === 'DEPOSIT' && cancelled
      ? 'A deposit cannot be invoiced against a cancelled work order.'
      : match.invoiceKind === 'CANCELLATION_CHARGE' && !cancelled
        ? 'A cancellation charge can only be invoiced against a cancelled work order.'
        : match.invoiceKind === 'FINAL' && otherApproved.some((m) => m.invoiceKind === 'FINAL')
          ? 'A final invoice has already been approved for this work order.'
          : null;
  if (kindProblem) {
    findings.push(
      finding('INVOICE_KIND_INVALID', 'BLOCKING', kindProblem, kindProblem, 'Change the invoice kind.', { invoiceKind: match.invoiceKind, workOrderStatus: workOrder.status }),
    );
  }
  if (match.invoiceKind === 'DEPOSIT') {
    const { policy } = await resolveCompletionPolicy(client, organisationId, workOrder.propertyId);
    if (!policy?.depositInvoicesPermitted) {
      findings.push(
        finding(
          'DEPOSIT_NOT_PERMITTED',
          'BLOCKING',
          'Deposit invoices are not permitted by the completion policy.',
          'The applicable maintenance completion policy has depositInvoicesPermitted = false.',
          null,
        ),
      );
    }
  }

  const status = matchStatusOf(findings);
  const remainingAfter = cancelled
    ? summary.cancellation
      ? new Prisma.Decimal(summary.cancellation.retainedOutstanding).minus(basisAmount)
      : null
    : remaining != null
      ? remaining.minus(basisAmount)
      : null;
  return {
    status,
    findings,
    summary: {
      ...summary,
      currentInvoice: { gross: money(invoice.totalAmount), basis: money(basisAmount), gstTreatment: gst.treatment },
      remainingAfter: { basis: remainingAfter ? money(remainingAfter) : null },
    },
    basisAmount: money(basisAmount),
    gstTreatment: gst.treatment,
    gstRegistrationStatus: gst.status,
    evaluatedAt: new Date().toISOString(),
  };
}
