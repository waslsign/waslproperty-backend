import { createHash, randomUUID } from 'node:crypto';
import { putObjectBytes } from '../../lib/s3.js';
import { isDevFaultActive } from '../../lib/devSafety.js';
import {
  generateWorkOrderIssuanceDocument,
  type WorkOrderIssuanceDocumentInput,
} from '../../lib/workOrderIssuanceDocument.js';

/**
 * M6 final remediation (design doc §20.3) — the one place a formal work
 * order issuance PDF is rendered and written to storage.
 *
 *  - Keys are unique and immutable: `v<N>-<randomUUID>.pdf`. Two requests
 *    racing for the same version number can never compute the same key, so
 *    a losing (or failed) request can never overwrite the object a winning
 *    request's database row references.
 *  - The write is also a conditional create (`If-None-Match: *`), so even a
 *    key collision would fail rather than overwrite (storage-level
 *    protection, not only database uniqueness).
 *  - The snapshot is normalised to plain JSON BEFORE rendering, and the
 *    caller persists exactly this normalised object: the stored snapshot is
 *    byte-for-byte the input the stored PDF was rendered from, and
 *    re-rendering it reproduces the same bytes (the PDF's dates come from
 *    the snapshot — see generateWorkOrderIssuanceDocument).
 */
export function normaliseIssuanceSnapshot(input: WorkOrderIssuanceDocumentInput): WorkOrderIssuanceDocumentInput {
  return JSON.parse(JSON.stringify(input)) as WorkOrderIssuanceDocumentInput;
}

export function issuanceDocumentStorageKey(organisationId: string, workOrderId: string, version: number): string {
  return `work-order-issuance/${organisationId}/${workOrderId}/v${version}-${randomUUID()}.pdf`;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface StoredIssuanceDocument {
  storageKey: string;
  pdfSha256: string;
  pdfSizeBytes: number;
}

export async function renderAndStoreIssuanceDocument(
  organisationId: string,
  workOrderId: string,
  version: number,
  snapshot: WorkOrderIssuanceDocumentInput,
): Promise<StoredIssuanceDocument> {
  const { bytes } = await generateWorkOrderIssuanceDocument(snapshot);
  const buffer = Buffer.from(bytes);
  const storageKey = issuanceDocumentStorageKey(organisationId, workOrderId, version);
  // Dev-only, off by default, impossible outside NODE_ENV=development and
  // without DEV_FAULT_INJECTION=true (M7 design §23.1) — see lib/devSafety.ts. Lets the live dev server demonstrate the
  // durable retry → FAILED → retry-generation recovery path.
  if (isDevFaultActive('work-order-document-storage')) {
    throw new Error('Simulated document storage failure (dev fault injection)');
  }
  await putObjectBytes(storageKey, buffer, 'application/pdf', { ifNoneMatch: true });
  return { storageKey, pdfSha256: sha256Hex(buffer), pdfSizeBytes: buffer.length };
}
