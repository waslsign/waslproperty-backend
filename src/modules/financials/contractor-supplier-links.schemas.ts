import { z } from 'zod';

/** M7 (design §5) — an explicit contractor ↔ supplier payment link. Both ids
 * are chosen by staff; the server never infers a link from a name, email or
 * ABN. */
export const createContractorSupplierLinkSchema = z
  .object({
    contractorId: z.string().trim().min(1),
    supplierId: z.string().trim().min(1),
  })
  .strict();

export const endContractorSupplierLinkSchema = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();

export const listContractorSupplierLinksQuerySchema = z
  .object({
    contractorId: z.string().trim().min(1).optional(),
    supplierId: z.string().trim().min(1).optional(),
    includeEnded: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
  })
  .strict();
