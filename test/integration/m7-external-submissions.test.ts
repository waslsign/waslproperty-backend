import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B2 — design §8: contractor submission links. Purpose-scoped,
 * expiring, revocable, separate from the M6 document token; an emailed OTP
 * mints a per-browser verification session; writes are idempotent by
 * Idempotency-Key; any invalid / expired / revoked / reassigned / foreign
 * token is a uniform 404; links are revoked automatically on cancellation
 * and on a contractor change; raw links / OTPs reach the dev log only when
 * dev capture is enabled AND email is suppressed. Email and S3 are mocked;
 * every recipient is synthetic (example domains).
 */

const storage = vi.hoisted(() => ({ objects: new Map<string, Buffer>() }));
const mail = vi.hoisted(() => ({ suppressed: false, sendMock: vi.fn().mockResolvedValue({ providerMessageId: 'test' }) }));
const dev = vi.hoisted(() => ({ capture: false }));

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn(async (key: string, bytes: Buffer) => {
    storage.objects.set(key, Buffer.from(bytes));
  }),
  getObjectBytes: vi.fn(async (key: string) => {
    const bytes = storage.objects.get(key);
    if (!bytes) throw new Error('NoSuchKey');
    return bytes;
  }),
  deleteObjectBestEffort: vi.fn(async (key: string) => storage.objects.delete(key)),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));
vi.mock('../../src/lib/email.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/email.js')>();
  return { ...actual, emailService: { send: mail.sendMock }, isEmailSendSuppressed: () => mail.suppressed };
});
vi.mock('../../src/lib/devSafety.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/devSafety.js')>();
  return { ...actual, isDevLinkCaptureEnabled: () => dev.capture };
});

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';
import { cancel, issue, roleToken, standardSetup, ZERO_ASSESSMENT } from '../helpers/m7-fixtures.js';
import { logger } from '../../src/lib/logger.js';

const app = createApp();
const PDF = Buffer.from('%PDF-1.4\n% contractor completion report\n%%EOF\n');
const INVOICE_PDF = Buffer.from('%PDF-1.4\n% tax invoice INV-100\n%%EOF\n');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(48, 1)]);

type Ctx = Awaited<ReturnType<typeof standardSetup>>;

const base = (raw: string) => `/api/v1/work-order-submissions/${raw}`;

function sentTexts(): string[] {
  return mail.sendMock.mock.calls.map((c) => (c[0] as { text: string }).text);
}

function lastLinkToken(): string {
  const texts = sentTexts().filter((t) => t.includes('/external/work-order-submissions/'));
  const match = texts.at(-1)?.match(/\/external\/work-order-submissions\/([0-9a-f]{64})/);
  expect(match, 'a submission link email').toBeTruthy();
  return match![1]!;
}

function lastOtp(): string {
  const match = sentTexts()
    .filter((t) => t.includes('one-time code'))
    .at(-1)
    ?.match(/ is (\d{6})\./);
  expect(match, 'an OTP email').toBeTruthy();
  return match![1]!;
}

async function issued(): Promise<Ctx> {
  const ctx = await standardSetup(app);
  expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
  return ctx;
}

async function createLink(ctx: Ctx, purposes: string[] = ['COMPLETION_FEEDBACK'], token = ctx.accessToken) {
  const res = await request(app)
    .post(`/api/v1/work-orders/${ctx.workOrderId}/submission-links`)
    .set(authHeader(token))
    .send({ purposes, message: 'Please send the completion report and photos.' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { link: res.body, raw: lastLinkToken() };
}

async function verify(raw: string): Promise<string> {
  const otp = await request(app).post(`${base(raw)}/request-otp`).send({});
  expect(otp.status, JSON.stringify(otp.body)).toBe(202);
  expect(otp.body).toEqual({ sent: true, emailStatus: 'SENT' });
  const res = await request(app).post(`${base(raw)}/verify-otp`).send({ otp: lastOtp() });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.verified).toBe(true);
  return res.body.sessionToken as string;
}

async function contractorUpload(raw: string, session: string, kind: string, bytes: Buffer, contentType = 'application/pdf', declaredSize = bytes.length) {
  const presign = await request(app)
    .post(`${base(raw)}/attachments/presign`)
    .set('x-submission-session', session)
    .send({ kind, fileName: 'upload', contentType, fileSize: declaredSize });
  expect(presign.status, JSON.stringify(presign.body)).toBe(200);
  storage.objects.set(presign.body.storageKey, bytes);
  return request(app)
    .post(`${base(raw)}/attachments`)
    .set('x-submission-session', session)
    .send({ kind, storageKey: presign.body.storageKey, fileName: 'upload', contentType, fileSize: declaredSize });
}

const submitCompletion = (raw: string, session: string | null, key: string | null, body: Record<string, unknown>) => {
  let req = request(app).post(`${base(raw)}/completion`);
  if (session) req = req.set('x-submission-session', session);
  if (key) req = req.set('Idempotency-Key', key);
  return req.send(body);
};

const invoiceBody = (attachmentId: string, overrides: Record<string, unknown> = {}) => ({
  invoiceNumber: 'INV-100',
  invoiceDate: '2026-12-20',
  totalAmount: '8800.00',
  gstAmount: '800.00',
  currencyCode: 'aud',
  invoiceKind: 'FINAL',
  attachmentId,
  ...overrides,
});

describe('M7 B2 — external contractor submissions', () => {
  beforeEach(async () => {
    await resetDb();
    storage.objects.clear();
    mail.sendMock.mockClear();
    mail.suppressed = false;
    dev.capture = false;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('only issues links for an issued work order with an active contractor and an allowed purpose', async () => {
    const ctx = await standardSetup(app);
    const early = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/submission-links`).set(authHeader(ctx.accessToken)).send({ purposes: ['COMPLETION_FEEDBACK'] });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('SUBMISSION_LINK_NOT_ALLOWED');
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    const { link } = await createLink(ctx, ['COMPLETION_FEEDBACK', 'INVOICE']);
    expect(link).toMatchObject({ state: 'ACTIVE', purposes: ['COMPLETION_FEEDBACK', 'INVOICE'], emailStatus: 'SENT', verified: false });
    expect(JSON.stringify(link)).not.toMatch(/[0-9a-f]{64}/);
    const email = mail.sendMock.mock.calls.at(-1)![0] as { to: string; text: string };
    expect(email.to).toMatch(/@acmelift\.example$/);
    expect(email.text).not.toMatch(/8000|8,000|\$/);
    const listed = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/submission-links`).set(authHeader(ctx.accessToken));
    expect(listed.body).toHaveLength(1);
    expect(await testPrisma.activityEvent.count({ where: { entityId: ctx.workOrderId, eventType: 'WORK_ORDER_FEEDBACK_REQUESTED' } })).toBe(1);
    // A property manager (no financials.manage) cannot request invoices.
    const pm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'PROPERTY_MANAGER');
    expect((await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/submission-links`).set(authHeader(pm)).send({ purposes: ['INVOICE'] })).status).toBe(403);
  });

  it('requires an OTP-verified, per-browser session and keeps the attempt counter', async () => {
    const ctx = await issued();
    const { raw } = await createLink(ctx);

    const envelope = await request(app).get(base(raw));
    expect(envelope.status).toBe(200);
    expect(envelope.body).toMatchObject({ purposes: ['COMPLETION_FEEDBACK'], verified: false });
    expect(JSON.stringify(envelope.body)).not.toMatch(/8000|estimatedCost|committedAmount/);
    const noSession = await request(app).get(`${base(raw)}/details`);
    expect(noSession.status).toBe(401);
    expect(noSession.body.error.code).toBe('SUBMISSION_VERIFICATION_REQUIRED');

    // Verifying without a code, then a wrong code.
    expect((await request(app).post(`${base(raw)}/verify-otp`).send({ otp: '123456' })).status).toBe(409);
    expect((await request(app).post(`${base(raw)}/request-otp`).send({})).status).toBe(202);
    const code = lastOtp();
    const wrong = code === '000000' ? '111111' : '000000';
    expect((await request(app).post(`${base(raw)}/verify-otp`).send({ otp: wrong })).status).toBe(401);
    const ok = await request(app).post(`${base(raw)}/verify-otp`).send({ otp: code });
    expect(ok.status).toBe(200);
    const browserA = ok.body.sessionToken as string;
    // Single-use code.
    expect((await request(app).post(`${base(raw)}/verify-otp`).send({ otp: code })).status).toBe(409);

    const details = await request(app).get(`${base(raw)}/details`).set('x-submission-session', browserA);
    expect(details.status, JSON.stringify(details.body)).toBe(200);
    expect(details.body.workOrder.title).toBe('Lift repair');
    // The contractor sees its own authorised amount (as on the issued
    // document), never internal budget / commitment / fund data.
    expect(details.body.commercialSummary.totalAuthorised).toBe('8000.00');
    expect(JSON.stringify(details.body)).not.toMatch(/budget|committedAmount|consumedAmount|fund|50000/i);
    expect((await request(app).get(`${base(raw)}/details`).set('x-submission-session', 'f'.repeat(64))).status).toBe(401);

    // A second browser verifies: browser A's session is superseded.
    const browserB = await verify(raw);
    expect((await request(app).get(`${base(raw)}/details`).set('x-submission-session', browserB)).status).toBe(200);
    expect((await request(app).get(`${base(raw)}/details`).set('x-submission-session', browserA)).status).toBe(401);

    // Five wrong attempts lock the code.
    expect((await request(app).post(`${base(raw)}/request-otp`).send({})).status).toBe(202);
    const fresh = lastOtp();
    const bad = fresh === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) expect((await request(app).post(`${base(raw)}/verify-otp`).send({ otp: bad })).status).toBe(401);
    expect((await request(app).post(`${base(raw)}/verify-otp`).send({ otp: fresh })).status).toBe(409);
  });

  it('submits a completion report idempotently and staff accept it', async () => {
    const ctx = await issued();
    const { raw } = await createLink(ctx);
    const session = await verify(raw);

    const wrongBytes = await contractorUpload(raw, session, 'COMPLETION_PHOTO', JPEG, 'application/pdf');
    expect(wrongBytes.status).toBe(422);
    expect(wrongBytes.body.error.code).toBe('EVIDENCE_FILE_INVALID');
    const wrongSize = await contractorUpload(raw, session, 'COMPLETION_PHOTO', JPEG, 'image/jpeg', JPEG.length + 10);
    expect(wrongSize.status).toBe(422);
    const photo = await contractorUpload(raw, session, 'COMPLETION_PHOTO', JPEG, 'image/jpeg');
    expect(photo.status, JSON.stringify(photo.body)).toBe(201);
    // Unclaimed contractor uploads are drafts: not listed to staff.
    expect((await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/completion`).set(authHeader(ctx.accessToken))).body.attachments).toHaveLength(0);

    const body = { notes: 'Lift repaired and load tested.', completedOn: '2026-12-21', attachmentIds: [photo.body.id] };
    const missingKey = await submitCompletion(raw, session, null, body);
    expect(missingKey.status).toBe(422);
    expect(missingKey.body.error.code).toBe('SUBMISSION_IDEMPOTENCY_KEY_REQUIRED');
    expect((await submitCompletion(raw, session, 'not-a-uuid', body)).body.error.code).toBe('SUBMISSION_IDEMPOTENCY_KEY_REQUIRED');

    const key = randomUUID();
    const first = await submitCompletion(raw, session, key, body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ kind: 'COMPLETION_REPORT', status: 'RECEIVED', replayed: false });
    const replay = await submitCompletion(raw, session, key, body);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ id: first.body.id, replayed: true });
    // Same key, different body.
    const reused = await submitCompletion(raw, session, key, { ...body, notes: 'Different notes' });
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    // A claimed attachment cannot be claimed again.
    const reclaim = await submitCompletion(raw, session, randomUUID(), { ...body, notes: 'Second report' });
    expect(reclaim.status).toBe(422);
    expect(await testPrisma.workOrderSubmission.count({ where: { workOrderId: ctx.workOrderId } })).toBe(1);

    // A staff-uploaded file or another work order's file cannot be claimed through the link.
    const staffPresign = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/attachments/presign`)
      .set(authHeader(ctx.accessToken))
      .send({ kind: 'COMPLETION_REPORT', fileName: 'r.pdf', contentType: 'application/pdf', fileSize: PDF.length });
    storage.objects.set(staffPresign.body.storageKey, PDF);
    const staffFile = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/attachments`)
      .set(authHeader(ctx.accessToken))
      .send({ kind: 'COMPLETION_REPORT', storageKey: staffPresign.body.storageKey, fileName: 'r.pdf', contentType: 'application/pdf', fileSize: PDF.length });
    expect(staffFile.status).toBe(201);
    expect((await submitCompletion(raw, session, randomUUID(), { ...body, attachmentIds: [staffFile.body.id] })).status).toBe(422);

    const staffView = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/completion`).set(authHeader(ctx.accessToken));
    expect(staffView.body.operationalStage).toBe('COMPLETION_SUBMITTED');
    expect(staffView.body.submissions[0]).toMatchObject({ channel: 'CONTRACTOR_LINK', notes: 'Lift repaired and load tested.' });
    expect(staffView.body.attachments.map((a: { id: string; source: string }) => [a.id, a.source])).toContainEqual([photo.body.id, 'CONTRACTOR_LINK']);
    expect(await testPrisma.notification.count({ where: { organisationId: ctx.organisationId, title: { startsWith: 'Contractor completion submitted' } } })).toBeGreaterThan(0);

    // Contractor-reported completion is not acceptance.
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } })).status).toBe('ISSUED');
    const changes = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/completion/submissions/${first.body.id}/request-changes`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Please add a photo of the control panel.' });
    expect(changes.status).toBe(200);
    expect(changes.body.contractorEmailStatus).toBe('SENT');
    const contractorView = await request(app).get(`${base(raw)}/details`).set('x-submission-session', session);
    expect(JSON.stringify(contractorView.body)).toContain('Please add a photo of the control panel.');

    const second = await submitCompletion(raw, session, randomUUID(), { notes: 'Panel photo added.', completedOn: '2026-12-21', attachmentIds: [] });
    expect(second.status).toBe(201);
    const accepted = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/completion/accept`).set(authHeader(ctx.accessToken)).send({ submissionId: second.body.id });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    // Once completed, the COMPLETION_FEEDBACK purpose is no longer active: the link is dead.
    expect((await request(app).get(base(raw))).status).toBe(404);
  });

  it('accepts an invoice on an INVOICE link, refuses duplicates and ungranted purposes', async () => {
    const ctx = await issued();
    const completionOnly = await createLink(ctx, ['COMPLETION_FEEDBACK']);
    const both = await createLink(ctx, ['COMPLETION_FEEDBACK', 'INVOICE']);
    const s1 = await verify(completionOnly.raw);

    // Purpose not granted: 403 after the token is valid and verified.
    const notGranted = await request(app)
      .post(`${base(completionOnly.raw)}/invoices`)
      .set('x-submission-session', s1)
      .set('Idempotency-Key', randomUUID())
      .send(invoiceBody('x'));
    expect(notGranted.status).toBe(403);
    expect(notGranted.body.error.code).toBe('SUBMISSION_PURPOSE_NOT_GRANTED');

    const s2 = await verify(both.raw);
    const doc = await contractorUpload(both.raw, s2, 'SUPPLIER_INVOICE', INVOICE_PDF);
    expect(doc.status, JSON.stringify(doc.body)).toBe(201);
    const badAmounts = await request(app)
      .post(`${base(both.raw)}/invoices`)
      .set('x-submission-session', s2)
      .set('Idempotency-Key', randomUUID())
      .send(invoiceBody(doc.body.id, { gstAmount: '9000.00' }));
    expect(badAmounts.status).toBe(422);
    const invoice = await request(app)
      .post(`${base(both.raw)}/invoices`)
      .set('x-submission-session', s2)
      .set('Idempotency-Key', randomUUID())
      .send(invoiceBody(doc.body.id));
    expect(invoice.status, JSON.stringify(invoice.body)).toBe(201);
    expect(invoice.body).toMatchObject({ kind: 'INVOICE', status: 'RECEIVED' });
    const row = await testPrisma.workOrderSubmission.findUniqueOrThrow({ where: { id: invoice.body.id } });
    expect(row.declaredTotalAmount?.toFixed(2)).toBe('8800.00');
    expect(row.declaredCurrencyCode).toBe('AUD');

    // The same document bytes again: duplicate.
    const again = await contractorUpload(both.raw, s2, 'SUPPLIER_INVOICE', INVOICE_PDF);
    expect(again.status).toBe(201);
    const duplicate = await request(app)
      .post(`${base(both.raw)}/invoices`)
      .set('x-submission-session', s2)
      .set('Idempotency-Key', randomUUID())
      .send(invoiceBody(again.body.id, { invoiceNumber: 'INV-101' }));
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('DUPLICATE_INVOICE_DOCUMENT');

    // Staff: the invoice submission is visible only with financial access.
    const staff = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/completion`).set(authHeader(ctx.accessToken));
    expect(staff.body.submissions.find((s: { kind: string }) => s.kind === 'INVOICE').declaredInvoice).toBeTruthy();
    const fm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'FACILITY_MANAGER');
    const fmView = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/completion`).set(authHeader(fm));
    expect(fmView.status).toBe(200);
    expect(fmView.body.submissions.some((s: { kind: string }) => s.kind === 'INVOICE')).toBe(false);
    expect(JSON.stringify(fmView.body)).not.toMatch(/8800|INV-100/);
    expect(await testPrisma.activityEvent.count({ where: { entityId: ctx.workOrderId, eventType: 'WORK_ORDER_INVOICE_RECEIVED' } })).toBe(1);
  });

  it('returns a uniform 404 for unknown, expired, revoked, cancelled, reassigned and M6 document tokens', async () => {
    const ctx = await issued();
    expect((await request(app).get(base('nope'))).status).toBe(404);
    expect((await request(app).get(base('a'.repeat(64)))).status).toBe(404);

    // The M6 document token (from the issuance email) grants nothing here.
    const m6 = sentTexts()
      .map((t) => t.match(/\/external\/work-order-documents\/([0-9a-f]{64})/)?.[1])
      .find(Boolean);
    expect(m6).toBeTruthy();
    const m6Res = await request(app).get(base(m6!));
    expect(m6Res.status).toBe(404);
    expect((await request(app).post(`${base(m6!)}/request-otp`).send({})).status).toBe(404);

    // Expired.
    const expiring = await createLink(ctx);
    await testPrisma.workOrderSubmissionToken.update({ where: { id: expiring.link.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await request(app).get(base(expiring.raw));
    expect(expired.status).toBe(404);
    expect(expired.body.error.message).toBe(m6Res.body.error.message);

    // Staff revocation.
    const revocable = await createLink(ctx);
    const revoke = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/submission-links/revoke`)
      .set(authHeader(ctx.accessToken))
      .send({ linkId: revocable.link.id });
    expect(revoke.status).toBe(200);
    expect(revoke.body.revokedCount).toBe(1);
    expect((await request(app).get(base(revocable.raw))).status).toBe(404);

    // Contractor change revokes everything minted for the previous contractor.
    const live = await createLink(ctx);
    const session = await verify(live.raw);
    const other = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(ctx.accessToken))
      .send({ name: 'Other Lift Co', email: 'ops@otherlift.example', tradeTypes: ['STRUCTURAL'] });
    expect((await request(app).patch(`/api/v1/work-orders/${ctx.workOrderId}/contractor`).set(authHeader(ctx.accessToken)).send({ contractorId: other.body.id })).status).toBe(200);
    expect((await request(app).get(base(live.raw))).status).toBe(404);
    expect((await request(app).get(`${base(live.raw)}/details`).set('x-submission-session', session)).status).toBe(404);
    const changed = await testPrisma.workOrderSubmissionToken.findUniqueOrThrow({ where: { id: live.link.id } });
    expect(changed.revokedReason).toBe('CONTRACTOR_CHANGED');
    expect(changed.verifiedSessionHash).toBeNull();
  });

  it('revokes links automatically on cancellation, and a cross-contractor token is dead', async () => {
    const ctx = await issued();
    const { raw, link } = await createLink(ctx);
    // A token whose contractor no longer matches the work order fails closed.
    const other = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(ctx.accessToken))
      .send({ name: 'Other Lift Co', email: 'ops@otherlift.example', tradeTypes: ['STRUCTURAL'] });
    await testPrisma.workOrderSubmissionToken.update({ where: { id: link.id }, data: { contractorId: other.body.id } });
    expect((await request(app).get(base(raw))).status).toBe(404);
    await testPrisma.workOrderSubmissionToken.update({ where: { id: link.id }, data: { contractorId: ctx.contractorId } });
    expect((await request(app).get(base(raw))).status).toBe(200);
    // A token pointing at another organisation's work order fails closed.
    const otherOrg = await registerTestUser(app);
    await testPrisma.workOrderSubmissionToken.update({ where: { id: link.id }, data: { organisationId: otherOrg.organisationId } });
    expect((await request(app).get(base(raw))).status).toBe(404);
    await testPrisma.workOrderSubmissionToken.update({ where: { id: link.id }, data: { organisationId: ctx.organisationId } });

    const res = await cancel(app, ctx.accessToken, ctx.workOrderId, { reason: 'Owner withdrew the request', obligationAssessment: ZERO_ASSESSMENT });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await request(app).get(base(raw))).status).toBe(404);
    expect((await testPrisma.workOrderSubmissionToken.findUniqueOrThrow({ where: { id: link.id } })).revokedReason).toBe('CANCELLED');
    // No new completion link on a cancelled work order.
    const refused = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/submission-links`).set(authHeader(ctx.accessToken)).send({ purposes: ['COMPLETION_FEEDBACK'] });
    expect(refused.status).toBe(409);
  });

  it('caps submissions per link', async () => {
    const ctx = await issued();
    const { raw, link } = await createLink(ctx);
    const session = await verify(raw);
    await testPrisma.workOrderSubmissionToken.update({ where: { id: link.id }, data: { submissionCount: 20 } });
    const res = await request(app)
      .post(`${base(raw)}/progress`)
      .set('x-submission-session', session)
      .set('Idempotency-Key', randomUUID())
      .send({ notes: 'Started work' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SUBMISSION_LIMIT_REACHED');
  });

  it('captures the raw link and OTP in the dev log only when capture is enabled and email is suppressed', async () => {
    const ctx = await issued();
    mail.suppressed = true;
    const warn = vi.spyOn(logger, 'warn');
    const captured = () =>
      warn.mock.calls.filter((c) => {
        const obj = c[0] as Record<string, unknown> | undefined;
        return Boolean(obj && typeof obj === 'object' && ('devCapturedSubmissionLink' in obj || 'devCapturedOtp' in obj));
      });

    const noCapture = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/submission-links`).set(authHeader(ctx.accessToken)).send({ purposes: ['COMPLETION_FEEDBACK'] });
    expect(noCapture.status).toBe(201);
    expect(noCapture.body.emailStatus).toBe('SUPPRESSED');
    expect(captured()).toHaveLength(0);

    dev.capture = true;
    const withCapture = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/submission-links`).set(authHeader(ctx.accessToken)).send({ purposes: ['COMPLETION_FEEDBACK'] });
    expect(withCapture.status).toBe(201);
    const linkLog = captured().find((c) => 'devCapturedSubmissionLink' in (c[0] as object));
    expect(linkLog).toBeTruthy();
    const raw = String((linkLog![0] as { devCapturedSubmissionLink: string }).devCapturedSubmissionLink).match(/([0-9a-f]{64})$/)![1]!;

    const otp = await request(app).post(`${base(raw)}/request-otp`).send({});
    expect(otp.status).toBe(202);
    expect(otp.body).toEqual({ sent: false, emailStatus: 'SUPPRESSED' });
    const otpLog = captured().find((c) => 'devCapturedOtp' in (c[0] as object));
    const code = (otpLog![0] as { devCapturedOtp: string }).devCapturedOtp;
    expect((await request(app).post(`${base(raw)}/verify-otp`).send({ otp: code })).status).toBe(200);

    // A delivered email never also logs the secret.
    mail.suppressed = false;
    warn.mockClear();
    expect((await request(app).post(`${base(raw)}/request-otp`).send({})).status).toBe(202);
    expect(captured()).toHaveLength(0);
  });
});
