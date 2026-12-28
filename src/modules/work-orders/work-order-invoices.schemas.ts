import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { dateOnlySchema } from '../../lib/dateOnly.js';

/**
 * M7 — maintenance-m7-architecture-design.md §10, §11, §13.5, §14, §15
 * (work order invoice intake, matching, approval, reversal, obligation
 * exceptions, valuation-basis correction). Money is a 2-dp string (a JSON
 * number is accepted and fixed to 2 dp) and handled as Prisma.Decimal.
 */

const money = z.preprocess(
  (value) => (typeof value === 'number' ? value.toFixed(2) : value),
  z
    .string()
    .trim()
    .regex(/^\d{1,10}(\.\d{1,2})?$/, 'Must be an amount with at most 2 decimal places'),
);

export const invoiceKindSchema = z.enum(['DEPOSIT', 'PROGRESS', 'FINAL', 'CANCELLATION_CHARGE', 'RETAINED_OBLIGATION']);
const currencyCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, 'Must be a 3-letter ISO currency code')
  .transform((v) => v.toUpperCase());

/**
 * POST /work-orders/:id/invoices. Without `fromSubmissionId`, invoiceNumber,
 * invoiceDate, amount and invoiceKind are required. With it, they default to
 * the contractor-declared values (amount = declared total − declared GST)
 * and any supplied value overrides. `supplierId` defaults to the
 * contractor's active supplier link. `financialFundId`/`expenseAccountId`
 * come from the maintenance request allocation and are accepted only when
 * the work order has none.
 */
export const createWorkOrderInvoiceSchema = z
  .object({
    supplierId: z.string().trim().min(1).optional(),
    invoiceNumber: z.string().trim().min(1).max(100).optional(),
    invoiceDate: dateOnlySchema.optional(),
    dueDate: dateOnlySchema,
    amount: money.optional(),
    gstAmount: money.optional(),
    declaredCurrencyCode: currencyCode.optional(),
    invoiceKind: invoiceKindSchema.optional(),
    description: z.string().trim().max(1000).optional(),
    invoiceDocumentId: z.string().trim().min(1).optional(),
    fromSubmissionId: z.string().trim().min(1).optional(),
    financialFundId: z.string().trim().min(1).optional(),
    expenseAccountId: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.fromSubmissionId) return;
    for (const key of ['invoiceNumber', 'invoiceDate', 'amount', 'invoiceKind'] as const) {
      if (value[key] === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: 'Required' });
    }
    if (value.amount !== undefined && !new Prisma.Decimal(value.amount).greaterThan(0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amount'], message: 'The ex-GST amount must be greater than zero' });
    }
  });
export type CreateWorkOrderInvoiceInput = z.infer<typeof createWorkOrderInvoiceSchema>;

export const linkWorkOrderInvoiceSchema = z
  .object({
    supplierInvoiceId: z.string().trim().min(1),
    invoiceKind: invoiceKindSchema,
    declaredCurrencyCode: currencyCode,
    invoiceDocumentId: z.string().trim().min(1).optional(),
  })
  .strict();
export type LinkWorkOrderInvoiceInput = z.infer<typeof linkWorkOrderInvoiceSchema>;

/** PATCH — a DRAFT invoice's editable fields (partial create body). */
export const updateWorkOrderInvoiceSchema = z
  .object({
    supplierId: z.string().trim().min(1).optional(),
    invoiceNumber: z.string().trim().min(1).max(100).optional(),
    invoiceDate: dateOnlySchema.optional(),
    dueDate: dateOnlySchema.optional(),
    amount: money.optional(),
    gstAmount: money.optional(),
    declaredCurrencyCode: currencyCode.optional(),
    invoiceKind: invoiceKindSchema.optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    invoiceDocumentId: z.string().trim().min(1).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field to change' })
  .refine((v) => v.amount === undefined || new Prisma.Decimal(v.amount).greaterThan(0), {
    message: 'The ex-GST amount must be greater than zero',
    path: ['amount'],
  });
export type UpdateWorkOrderInvoiceInput = z.infer<typeof updateWorkOrderInvoiceSchema>;

export const workOrderInvoiceReasonSchema = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();
export type WorkOrderInvoiceReasonInput = z.infer<typeof workOrderInvoiceReasonSchema>;

/** POST …/approve — every WARNING finding's code must be acknowledged. */
export const approveWorkOrderInvoiceSchema = z
  .object({
    acknowledgedWarningCodes: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
    acknowledgementNote: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();
export type ApproveWorkOrderInvoiceInput = z.infer<typeof approveWorkOrderInvoiceSchema>;

export const reverseWorkOrderInvoiceSchema = z
  .object({
    reason: z.string().trim().min(1).max(1000),
    effectiveDate: dateOnlySchema.optional(),
  })
  .strict();
export type ReverseWorkOrderInvoiceInput = z.infer<typeof reverseWorkOrderInvoiceSchema>;

/** §15 — the server computes the shortfall; `expectedAdditionalAmount` is
 * the figure the approver saw (409 OBLIGATION_EXCEPTION_AMOUNT_CHANGED). */
export const obligationExceptionSchema = z
  .object({
    supplierInvoiceId: z.string().trim().min(1),
    reason: z.string().trim().min(10).max(2000),
    expectedAdditionalAmount: money,
    overrideReason: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();
export type ObligationExceptionInput = z.infer<typeof obligationExceptionSchema>;

/** ADR-035 §5. */
export const valuationBasisCorrectionSchema = z
  .object({
    authorisedTotalExclGst: money,
    reason: z.string().trim().min(10).max(2000),
  })
  .strict();
export type ValuationBasisCorrectionInput = z.infer<typeof valuationBasisCorrectionSchema>;

/** §16 — POST /work-orders/:id/financial-closeout. The confirmations are
 * booleans so a `false` is reported as the OBLIGATIONS_CONFIRMED check
 * (422 FINANCIAL_CLOSEOUT_BLOCKED) rather than a schema error.
 * `expectedReleaseAmount` is the unused commitment the approver saw
 * (409 CLOSEOUT_RELEASE_AMOUNT_CHANGED when it moved). */
export const financialCloseoutSchema = z
  .object({
    noFurtherObligationsConfirmed: z.boolean(),
    noFurtherInvoicesExpected: z.boolean(),
    expectedReleaseAmount: money,
    notes: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();
export type FinancialCloseoutInput = z.infer<typeof financialCloseoutSchema>;

/** §17.2 — PATCH …/extraction/fields/:fieldId (a human correction). */
export const correctInvoiceExtractedFieldSchema = z
  .object({
    value: z.unknown(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type CorrectInvoiceExtractedFieldInput = z.infer<typeof correctInvoiceExtractedFieldSchema>;

/** §17.2 — POST /work-orders/:id/invoices/:invoiceId/apply-extraction. */
export const applyInvoiceExtractionSchema = z.object({ extractionId: z.string().trim().min(1) }).strict();
export type ApplyInvoiceExtractionInput = z.infer<typeof applyInvoiceExtractionSchema>;
