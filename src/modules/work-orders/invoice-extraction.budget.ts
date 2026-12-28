import type { PrismaClient } from '@prisma/client';
import { env } from '../../config/env.js';
import { AiBudgetExceededError } from '../ai/budget/execution-budget.js';

/**
 * M7 — design §17.1. Fail-closed AI call budget for work order invoice
 * extraction: the same persisted-AiAuditEvent-counting technique as
 * quote-extraction.budget.ts (survives job retries and restarts), scoped to
 * one invoice document and one work order.
 */
export const INVOICE_EXTRACTION_AUDIT_RESOURCE_TYPE = 'WorkOrderAttachment';

export async function assertWithinInvoiceExtractionBudget(
  prisma: PrismaClient,
  input: { attachmentId: string; workOrderId: string },
): Promise<void> {
  const perDocument = await prisma.aiAuditEvent.count({
    where: { targetResourceType: INVOICE_EXTRACTION_AUDIT_RESOURCE_TYPE, targetResourceId: input.attachmentId },
  });
  if (perDocument >= env.INVOICE_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT) {
    throw new AiBudgetExceededError('INVOICE_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT_EXCEEDED');
  }
  const documents = await prisma.workOrderAttachment.findMany({
    where: { workOrderId: input.workOrderId, kind: 'SUPPLIER_INVOICE' },
    select: { id: true },
  });
  const perWorkOrder = await prisma.aiAuditEvent.count({
    where: { targetResourceType: INVOICE_EXTRACTION_AUDIT_RESOURCE_TYPE, targetResourceId: { in: documents.map((d) => d.id) } },
  });
  if (perWorkOrder >= env.INVOICE_EXTRACTION_MAX_AI_CALLS_PER_WORK_ORDER) {
    throw new AiBudgetExceededError('INVOICE_EXTRACTION_MAX_AI_CALLS_PER_WORK_ORDER_EXCEEDED');
  }
}
