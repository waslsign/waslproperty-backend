import { getPrismaClient } from '../../../lib/prisma.js';
import { env } from '../../../config/env.js';
import { ProcessingJobRunner } from './job-runner.js';
import { createClassificationJobHandler } from '../onboarding-document.service.js';
import { createExtractionJobHandler } from '../onboarding-extraction.service.js';
import { createQuoteExtractionJobHandler } from '../../quotes/quote-extraction.service.js';
import { createWorkOrderDocumentGenerationJobHandler } from '../../work-orders/work-orders.service.js';
import { createWorkOrderInvoiceExtractionJobHandler } from '../../work-orders/invoice-extraction.worker.js';

let instance: ProcessingJobRunner | undefined;

/** Singleton accessor — same convention as getReminderDispatchScheduler/
 * getDeliveryScheduler: only the live server process (main.ts) calls
 * .start() on it; tests import createApp() directly and never touch this
 * file, so no test run ever has a background poller running against the
 * test database. */
export function getOnboardingJobRunner(): ProcessingJobRunner {
  if (!instance) {
    const prisma = getPrismaClient();
    instance = new ProcessingJobRunner(prisma, {
      // Per-type timeout/lease override (job-runner.ts) — classification
      // now OCRs a scanned PDF with no native text layer (Phase 2) before
      // falling back to filename-only, so it's no longer the sub-second
      // operation the runner-wide default was sized for.
      ONBOARDING_DOCUMENT_CLASSIFICATION: {
        ...createClassificationJobHandler(prisma),
        timeoutMs: env.ONBOARDING_EXTRACTION_JOB_TIMEOUT_MS,
        leaseMs: env.ONBOARDING_EXTRACTION_JOB_LEASE_MS,
      },
      // Extraction runs OCR + an AI call (and possibly a vision fallback),
      // genuinely minutes — same reasoning, same budget.
      ONBOARDING_DOCUMENT_EXTRACTION: {
        ...createExtractionJobHandler(prisma),
        timeoutMs: env.ONBOARDING_EXTRACTION_JOB_TIMEOUT_MS,
        leaseMs: env.ONBOARDING_EXTRACTION_JOB_LEASE_MS,
      },
      // M5 — AI Quotation Intelligence. Same OCR + AI-call shape/budget as
      // onboarding's own document extraction, just its own env knobs
      // (quotation attachments are scoped/limited independently of
      // onboarding documents).
      CONTRACTOR_QUOTE_ATTACHMENT_EXTRACTION: {
        ...createQuoteExtractionJobHandler(prisma),
        timeoutMs: env.QUOTE_EXTRACTION_JOB_TIMEOUT_MS,
        leaseMs: env.QUOTE_EXTRACTION_JOB_LEASE_MS,
      },
      // M6 final remediation (design doc §20.4) — durable work order
      // document regeneration + automatic delivery after an authorised
      // variation. Render + upload + one email: the runner-wide default
      // timeout/lease are sufficient.
      WORK_ORDER_DOCUMENT_GENERATION: createWorkOrderDocumentGenerationJobHandler(prisma),
      // M7 (design §17.1) — work order invoice extraction: the same OCR +
      // AI-call shape as quote extraction, so the same timeout/lease.
      WORK_ORDER_INVOICE_EXTRACTION: {
        ...createWorkOrderInvoiceExtractionJobHandler(prisma),
        timeoutMs: env.QUOTE_EXTRACTION_JOB_TIMEOUT_MS,
        leaseMs: env.QUOTE_EXTRACTION_JOB_LEASE_MS,
      },
    });
  }
  return instance;
}
