import { DemoEnquiryPortfolioSize } from '@prisma/client';
import { z } from 'zod';
import { isIso3166Alpha2 } from '../../lib/countries.js';

/**
 * Public website "Book a demo" enquiry — the request contract for
 * POST /api/v1/public/demo-enquiries (docs/architecture/website-demo-enquiries.md).
 * Non-strict on purpose: unknown keys from a newer form build are stripped,
 * never a 422 on a prospect's enquiry.
 */
export const demoEnquiryBodySchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  workEmail: z.string().trim().toLowerCase().max(254).email(),
  companyName: z.string().trim().min(2).max(160),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .refine(isIso3166Alpha2, { message: 'Must be an ISO 3166-1 alpha-2 country code, e.g. "AU"' }),
  portfolioSize: z.nativeEnum(DemoEnquiryPortfolioSize),
  requirements: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .transform((v) => (v ? v : undefined)),
  privacyAcknowledged: z.literal(true, {
    errorMap: () => ({ message: 'The privacy notice must be acknowledged' }),
  }),
  /** Honeypot: hidden from people, so it must be empty or absent. A filled
   * value is a silent drop (202, nothing stored), never a 422 that would
   * tell a bot what to change. */
  website: z.string().max(2000).optional(),
  /** Epoch ms when the form rendered in the browser. */
  formStartedAt: z.number().int().positive(),
});

export type DemoEnquiryBody = z.infer<typeof demoEnquiryBodySchema>;

/** Idempotency-Key header: a UUID generated once per form session. */
export const demoEnquiryIdempotencyKeySchema = z.string().uuid();

export const demoEnquiryResponseSchema = z.object({
  reference: z.string().regex(/^ENQ-[23456789A-HJ-NP-Z]{6}$/),
  status: z.literal('RECEIVED'),
  duplicate: z.literal(true).optional(),
});

export type DemoEnquiryResponse = z.infer<typeof demoEnquiryResponseSchema>;
