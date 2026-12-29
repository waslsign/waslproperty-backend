import type { Request, Response } from 'express';
import { ValidationError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import {
  demoEnquiryBodySchema,
  demoEnquiryIdempotencyKeySchema,
} from './website-enquiries.schemas.js';
import { WebsiteEnquiriesService } from './website-enquiries.service.js';

const enquiries = new WebsiteEnquiriesService(getPrismaClient());

/** A missing or malformed Idempotency-Key is a 422 VALIDATION_ERROR whose
 * `details` mirror the ZodError.flatten() shape the body errors use, so the
 * client handles both the same way. */
function idempotencyKey(req: Request): string {
  const parsed = demoEnquiryIdempotencyKeySchema.safeParse(req.get('idempotency-key')?.trim());
  if (!parsed.success) {
    throw new ValidationError('Validation failed', {
      formErrors: [],
      fieldErrors: {
        'Idempotency-Key': [
          'An Idempotency-Key header (a UUID generated once per form session) is required.',
        ],
      },
    });
  }
  return parsed.data;
}

export async function submitDemoEnquiry(req: Request, res: Response) {
  const key = idempotencyKey(req);
  const input = demoEnquiryBodySchema.parse(req.body);
  const result = await enquiries.submit(input, {
    idempotencyKey: key,
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  res.status(result.httpStatus).json(result.body);
}
