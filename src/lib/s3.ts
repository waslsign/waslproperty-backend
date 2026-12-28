import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';
import { logger } from './logger.js';

let client: S3Client | undefined;

function getClient(): S3Client {
  if (!client) {
    // Without this, the SDK defaults to signing presigned PutObject URLs
    // with a required flexible checksum (x-amz-checksum-crc32 etc.) that
    // the frontend's plain `fetch(uploadUrl, { method: 'PUT', body: file })`
    // never computes or sends — every direct-to-S3 upload gets rejected
    // with 403 Forbidden. 'WHEN_REQUIRED' matches pre-flexible-checksum
    // behavior: only add a checksum when the API call actually requires one.
    client = new S3Client({ region: env.AWS_REGION, requestChecksumCalculation: 'WHEN_REQUIRED' });
  }
  return client;
}

/** A short-lived URL the frontend PUTs the file bytes to directly — the
 * backend never proxies file bytes. */
export async function presignPut(
  key: string,
  contentType: string,
  expiresInSeconds = 300,
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: env.S3_BUCKET_NAME,
    Key: key,
    ContentType: contentType,
  });
  return getSignedUrl(getClient(), command, { expiresIn: expiresInSeconds });
}

/** A short-lived URL the frontend reads the file bytes from directly. */
export async function presignGet(key: string, expiresInSeconds = 300): Promise<string> {
  const command = new GetObjectCommand({ Bucket: env.S3_BUCKET_NAME, Key: key });
  return getSignedUrl(getClient(), command, { expiresIn: expiresInSeconds });
}

/** Downloads an object's bytes directly into the backend process — unlike
 * presignPut/presignGet (which exist specifically so the backend never
 * proxies file bytes for the frontend), the M15 document-analysis
 * pipeline genuinely needs the real bytes server-side to render/OCR them.
 * Used nowhere else — every other upload/download in this codebase stays
 * on the presigned-URL pattern above. */
export async function getObjectBytes(key: string): Promise<Buffer> {
  const command = new GetObjectCommand({ Bucket: env.S3_BUCKET_NAME, Key: key });
  const response = await getClient().send(command);
  const body = response.Body;
  if (!body) throw new Error(`S3 object ${key} has no body`);
  const chunks: Uint8Array[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Uploads bytes the backend itself generated (e.g. the M6 formal work
 * order issuance PDF) directly to S3, server-side — unlike presignPut
 * (which exists so the frontend uploads a file it already holds without
 * the backend ever seeing the bytes), there is no frontend-held file
 * here: the backend is the one producing the document, so there is
 * nothing for a presigned URL to buy. Use getObjectBytes/presignGet to
 * read it back.
 *
 * M6 final remediation (design doc §20.3) — `ifNoneMatch: true` sends
 * S3's conditional create (`If-None-Match: *`): the PUT fails with 412
 * PreconditionFailed if any object already exists at `key`, so a write can
 * never overwrite an existing object even if two writers ever computed the
 * same key. Callers using it also generate unique keys; this is the second,
 * storage-level guarantee. */
export async function putObjectBytes(
  key: string,
  bytes: Buffer,
  contentType: string,
  options: { ifNoneMatch?: boolean } = {},
): Promise<void> {
  assertRealStorageAllowed('putObjectBytes');
  const command = new PutObjectCommand({
    Bucket: env.S3_BUCKET_NAME,
    Key: key,
    Body: bytes,
    ContentType: contentType,
    ...(options.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
  });
  await getClient().send(command);
}

/** M6 final remediation (design doc §20.3) — best-effort removal of an
 * object this process itself just uploaded, when the database write that
 * would have referenced it failed. Never throws: a failed delete is logged
 * (with the key, so it can be removed by hand — see the design doc's dev
 * sweep procedure) and the caller's own error is what propagates. */
export async function deleteObjectBestEffort(key: string): Promise<boolean> {
  try {
    assertRealStorageAllowed('deleteObjectBestEffort');
    await getClient().send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET_NAME, Key: key }));
    return true;
  } catch (err) {
    logger.error({ err, key }, 'Failed to delete an unreferenced uploaded object — remove it manually');
    return false;
  }
}

/** Automated tests must never reach real S3 (every test that exercises an
 * upload mocks this module). A test that forgets to is refused here rather
 * than silently writing to the bucket. */
function assertRealStorageAllowed(operation: string): void {
  if (env.NODE_ENV === 'test') {
    throw new Error(`${operation}: real S3 access is refused under NODE_ENV=test — mock src/lib/s3.js`);
  }
}
