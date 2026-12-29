import { z } from 'zod';
import {
  demoEnquiryBodySchema,
  demoEnquiryResponseSchema,
} from '../../modules/website-enquiries/website-enquiries.schemas.js';
import { errorResponse, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_PUBLIC } from '../registry.js';

/**
 * Public marketing website — docs/architecture/website-demo-enquiries.md.
 * Unauthenticated; CORS limited to the configured FRONTEND_URL origins.
 */
const TAG = 'Public website';

const demoEnquiryResponse = registry.register('DemoEnquiryReceipt', demoEnquiryResponseSchema);

registry.registerPath({
  method: 'post',
  path: '/public/demo-enquiries',
  operationId: 'submitDemoEnquiry',
  tags: [TAG],
  summary: 'Submits a "Book a demo" enquiry from the marketing website (no account required).',
  description:
    'Stores the enquiry and returns a reference (`ENQ-XXXXXX`). It never books a meeting. ' +
    'Same `Idempotency-Key` + same body → 200 `duplicate: true` with the original reference; same key + different body → ' +
    '409 `IDEMPOTENCY_KEY_REUSED`. The same normalised work email + company + portfolio size within 24 hours → 200 ' +
    '`duplicate: true` with the existing reference (no new enquiry). A filled `website` honeypot, or a `formStartedAt` ' +
    'less than 3 seconds ago, is accepted with a 202 and a plausible reference but nothing is stored. Rate-limited per ' +
    'IP (5 per 15 minutes and 20 per day; 429 `RATE_LIMITED`). The internal sales notification goes only to the ' +
    'configured mailbox (`DEMO_ENQUIRY_NOTIFY_TO`) and never fails the request; the enquirer is never emailed.',
  security: SECURITY_PUBLIC,
  request: {
    headers: z.object({
      'idempotency-key': z.string().uuid().openapi({
        description:
          'UUID generated once per form session and reused on retry. Missing or invalid → 422 VALIDATION_ERROR.',
      }),
    }),
    body: { content: { 'application/json': { schema: demoEnquiryBodySchema } } },
  },
  responses: {
    202: jsonContent(demoEnquiryResponse, 'Enquiry received.'),
    200: jsonContent(
      demoEnquiryResponse,
      'Duplicate: the existing reference is returned (`duplicate: true`).',
    ),
    409: errorResponse(
      'IDEMPOTENCY_KEY_REUSED — the Idempotency-Key was already used for a different enquiry.',
    ),
    422: errorResponse(
      'VALIDATION_ERROR — a body field (see `details.fieldErrors`) or the Idempotency-Key header is invalid.',
    ),
    429: errorResponse('RATE_LIMITED — too many enquiries from this network.'),
  },
});
