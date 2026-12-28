import { Prisma, WorkOrderAttachmentKind, WorkOrderInvoiceKind, WorkOrderSubmissionPurpose } from '@prisma/client';
import { z } from 'zod';
import { dateOnlySchema, parseDateOnly } from '../../lib/dateOnly.js';
import { ATTACHMENT_CONTENT_TYPES } from './work-order-attachments.service.js';

/** M7 (design §8, §19) — request bodies for completion, evidence,
 * submission links and the public contractor submission routes. Every
 * object is strict: an unknown field is a 422, never silently dropped. */

const notes = z.string().trim().min(1).max(4000);
const reason = z.string().trim().min(1).max(2000);
const attachmentIds = z.array(z.string().trim().min(1)).max(30).default([]);
const completedOn = dateOnlySchema
  .transform(parseDateOnly)
  .refine((d) => d.getTime() <= Date.now() + 24 * 60 * 60 * 1000, { message: 'The completion date cannot be in the future' });

export const presignWorkOrderAttachmentSchema = z
  .object({
    kind: z.nativeEnum(WorkOrderAttachmentKind),
    fileName: z.string().trim().min(1).max(255),
    contentType: z.enum(ATTACHMENT_CONTENT_TYPES),
    fileSize: z.number().int().positive(),
  })
  .strict();

export const registerWorkOrderAttachmentSchema = z
  .object({
    kind: z.nativeEnum(WorkOrderAttachmentKind),
    storageKey: z.string().trim().min(1).max(500),
    fileName: z.string().trim().min(1).max(255),
    contentType: z.enum(ATTACHMENT_CONTENT_TYPES),
    fileSize: z.number().int().positive(),
    description: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const rejectAttachmentSchema = z.object({ reason }).strict();

export const recordProgressSchema = z.object({ notes, attachmentIds }).strict();

export const recordCompletionSchema = z.object({ notes, completedOn, attachmentIds }).strict();

export const requestChangesSchema = z.object({ reason }).strict();

export const acceptCompletionSchema = z
  .object({
    submissionId: z.string().trim().min(1).optional(),
    notes: z.string().trim().min(1).max(4000).optional(),
  })
  .strict();

export const grantRequirementExceptionSchema = z
  .object({
    requirementId: z.string().trim().min(1),
    reason: z.string().trim().min(10, 'Give a reason of at least 10 characters').max(2000),
  })
  .strict();

export const createSubmissionLinkSchema = z
  .object({
    purposes: z.array(z.nativeEnum(WorkOrderSubmissionPurpose)).min(1).max(2),
    message: z.string().trim().min(1).max(1000).optional(),
    expiresInDays: z.number().int().min(1).max(30).optional(),
  })
  .strict();

export const revokeSubmissionLinkSchema = z.object({ linkId: z.string().trim().min(1).optional() }).strict();

// --- Public (contractor link) bodies ---

export const submissionOtpSchema = z.object({ otp: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') }).strict();

export const publicPresignAttachmentSchema = presignWorkOrderAttachmentSchema;

export const publicRegisterAttachmentSchema = registerWorkOrderAttachmentSchema;

export const publicProgressSchema = z.object({ notes, attachmentIds }).strict();

export const publicCompletionSchema = z.object({ notes, completedOn, attachmentIds }).strict();

const money = z.preprocess(
  (value) => (typeof value === 'number' ? value.toFixed(2) : value),
  z
    .string()
    .trim()
    .regex(/^\d{1,10}(\.\d{1,2})?$/, 'Must be an amount with at most 2 decimal places'),
);

export const publicInvoiceSchema = z
  .object({
    invoiceNumber: z.string().trim().min(1).max(100),
    invoiceDate: dateOnlySchema.transform(parseDateOnly),
    totalAmount: money,
    gstAmount: money,
    currencyCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, 'A 3-letter currency code')
      .transform((v) => v.toUpperCase()),
    invoiceKind: z.nativeEnum(WorkOrderInvoiceKind),
    notes: z.string().trim().min(1).max(4000).optional(),
    attachmentId: z.string().trim().min(1),
  })
  .strict()
  .refine((v) => new Prisma.Decimal(v.totalAmount).greaterThan(0), { message: 'The invoice total must be greater than zero', path: ['totalAmount'] })
  .refine((v) => new Prisma.Decimal(v.gstAmount).lessThanOrEqualTo(v.totalAmount), { message: 'GST cannot exceed the invoice total', path: ['gstAmount'] });

/** Idempotency-Key header (design §8.2): a UUID. */
export const idempotencyKeySchema = z.string().uuid();
