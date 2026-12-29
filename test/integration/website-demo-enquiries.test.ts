import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Public website demo enquiries — docs/architecture/website-demo-enquiries.md.
 * Email is mocked (as globally in test/setup.ts, re-mocked here only so the
 * suppression flag can be flipped); every address is synthetic
 * (example.test). Rows are kept to the minimum each case needs.
 */

const mail = vi.hoisted(() => ({
  suppressed: true,
  sendMock: vi.fn().mockResolvedValue({ providerMessageId: 'test-mock-email' }),
}));
vi.mock('../../src/lib/email.js', () => ({
  emailService: { send: mail.sendMock },
  isEmailSendSuppressed: () => mail.suppressed,
}));

import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { logger } from '../../src/lib/logger.js';
import { createDemoEnquiryRateLimiters } from '../../src/middlewares/authRateLimit.js';
import { errorHandler } from '../../src/middlewares/errorHandler.js';
import { createPublicWebsiteRouter } from '../../src/modules/website-enquiries/website-enquiries.routes.js';
import { resetDb, testPrisma } from '../helpers/db.js';

const app = createApp();
const PATH = '/api/v1/public/demo-enquiries';
const NOTIFY_TO = 'sales-inbox@example.test';
const REFERENCE = /^ENQ-[23456789A-HJ-NP-Z]{6}$/;

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    fullName: '  Avery Prospect ',
    workEmail: 'Avery.Prospect@Example.TEST',
    companyName: 'Harbour Strata Pty Ltd',
    country: 'au',
    portfolioSize: 'PORTFOLIO_51_200',
    requirements: 'Levy management and maintenance workflows.',
    privacyAcknowledged: true,
    website: '',
    formStartedAt: Date.now() - 15_000,
    ...overrides,
  };
}

function submit(body: unknown, key: string | null = randomUUID()) {
  const req = request(app)
    .post(PATH)
    .set('User-Agent', `TestAgent/${'x'.repeat(400)}`);
  if (key !== null) req.set('Idempotency-Key', key);
  return req.send(body as object);
}

const count = () => testPrisma.demoEnquiry.count();

const logSpies: Array<ReturnType<typeof vi.spyOn>> = [];
function loggedText(): string {
  return JSON.stringify(logSpies.flatMap((spy) => spy.mock.calls));
}
const PII_FRAGMENTS = ['avery', 'prospect', 'harbour', 'levy management', '127.0.0.1'];

describe('POST /api/v1/public/demo-enquiries', () => {
  beforeAll(async () => {
    await resetDb();
    logSpies.push(vi.spyOn(logger, 'info'), vi.spyOn(logger, 'warn'), vi.spyOn(logger, 'error'));
  });

  beforeEach(async () => {
    await testPrisma.demoEnquiry.deleteMany();
    mail.suppressed = true;
    mail.sendMock.mockReset().mockResolvedValue({ providerMessageId: 'test-mock-email' });
    env.DEMO_ENQUIRY_NOTIFY_TO = undefined;
    for (const spy of logSpies) spy.mockClear();
  });

  afterEach(() => {
    env.DEMO_ENQUIRY_NOTIFY_TO = undefined;
    // No log line from any case may carry the enquirer's personal data or IP.
    const text = loggedText().toLowerCase();
    for (const fragment of PII_FRAGMENTS) expect(text).not.toContain(fragment);
  });

  afterAll(async () => {
    await testPrisma.demoEnquiry.deleteMany();
  });

  it('202 stores one normalised row (hashed IP, truncated UA) and records NOT_CONFIGURED when no mailbox is set', async () => {
    const res = await submit(validBody());

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ reference: expect.stringMatching(REFERENCE), status: 'RECEIVED' });

    const rows = await testPrisma.demoEnquiry.findMany();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.reference).toBe(res.body.reference);
    expect(row.fullName).toBe('Avery Prospect');
    expect(row.workEmail).toBe('avery.prospect@example.test');
    expect(row.country).toBe('AU');
    expect(row.portfolioSize).toBe('PORTFOLIO_51_200');
    expect(row.privacyAcknowledgedAt).toBeInstanceOf(Date);
    expect(row.notificationStatus).toBe('NOT_CONFIGURED');
    expect(row.notificationError).toBeNull();
    expect(row.sourceIpHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.sourceIpHash).not.toContain('127.0.0.1');
    expect(row.userAgent).toHaveLength(256);
    expect(row.dedupeKey).toMatch(/^[0-9a-f]{64}$/);
    expect(row.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(mail.sendMock).not.toHaveBeenCalled();
  });

  describe('validation (422, nothing stored)', () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['fullName too short', { fullName: ' A ' }, 'fullName'],
      ['fullName too long', { fullName: 'A'.repeat(121) }, 'fullName'],
      ['workEmail invalid', { workEmail: 'not-an-email' }, 'workEmail'],
      [
        'workEmail over 254 characters',
        { workEmail: `${'a'.repeat(250)}@example.test` },
        'workEmail',
      ],
      ['companyName too short', { companyName: 'X' }, 'companyName'],
      ['companyName too long', { companyName: 'C'.repeat(161) }, 'companyName'],
      ['country not ISO 3166-1 alpha-2', { country: 'XX' }, 'country'],
      ['country alpha-3', { country: 'AUS' }, 'country'],
      ['portfolioSize unknown', { portfolioSize: 'PORTFOLIO_LOTS' }, 'portfolioSize'],
      ['requirements over 2000 characters', { requirements: 'r'.repeat(2001) }, 'requirements'],
      ['privacyAcknowledged false', { privacyAcknowledged: false }, 'privacyAcknowledged'],
      ['privacyAcknowledged missing', { privacyAcknowledged: undefined }, 'privacyAcknowledged'],
      [
        'privacyAcknowledged as the string "true"',
        { privacyAcknowledged: 'true' },
        'privacyAcknowledged',
      ],
      ['formStartedAt missing', { formStartedAt: undefined }, 'formStartedAt'],
      ['formStartedAt not a number', { formStartedAt: 'yesterday' }, 'formStartedAt'],
    ];

    it.each(cases)('%s', async (_label, overrides, field) => {
      const res = await submit(validBody(overrides));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details.fieldErrors).toHaveProperty(field);
      expect(await count()).toBe(0);
    });

    it.each([
      ['missing', null],
      ['not a UUID', 'retry-1'],
    ])('Idempotency-Key %s → 422', async (_label, key) => {
      const res = await submit(validBody(), key);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details.fieldErrors).toHaveProperty('Idempotency-Key');
      expect(await count()).toBe(0);
    });
  });

  describe('duplicate protection', () => {
    it('same Idempotency-Key + same body → 200 duplicate with the original reference, no new row', async () => {
      const key = randomUUID();
      const body = validBody();
      const first = await submit(body, key);
      expect(first.status).toBe(202);

      const replay = await submit(body, key);
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual({
        reference: first.body.reference,
        status: 'RECEIVED',
        duplicate: true,
      });
      expect(await count()).toBe(1);
    });

    it('same Idempotency-Key + different body → 409 IDEMPOTENCY_KEY_REUSED, no new row', async () => {
      const key = randomUUID();
      expect((await submit(validBody(), key)).status).toBe(202);

      const res = await submit(validBody({ companyName: 'Different Body Holdings' }), key);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await count()).toBe(1);
    });

    it('same normalised email + company + portfolio size within 24 h → 200 duplicate; outside 24 h → a new enquiry', async () => {
      const first = await submit(validBody());
      expect(first.status).toBe(202);

      const again = await submit(
        validBody({
          workEmail: 'avery.prospect@example.test',
          companyName: '  harbour   STRATA pty ltd ',
          requirements: 'Different wording this time.',
        }),
      );
      expect(again.status).toBe(200);
      expect(again.body).toEqual({
        reference: first.body.reference,
        status: 'RECEIVED',
        duplicate: true,
      });
      expect(await count()).toBe(1);

      await testPrisma.demoEnquiry.updateMany({
        data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
      });
      const later = await submit(validBody());
      expect(later.status).toBe(202);
      expect(later.body.reference).not.toBe(first.body.reference);
      expect(await count()).toBe(2);
    });
  });

  describe('spam protection (silent drop)', () => {
    it('a filled honeypot → 202 with a plausible reference, nothing stored', async () => {
      const res = await submit(validBody({ website: 'https://spam.example.test' }));
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ reference: expect.stringMatching(REFERENCE), status: 'RECEIVED' });
      expect(await count()).toBe(0);
      expect(mail.sendMock).not.toHaveBeenCalled();
      expect(loggedText()).toContain('HONEYPOT');
    });

    it('a form submitted less than 3 s after rendering → 202, nothing stored', async () => {
      const res = await submit(validBody({ formStartedAt: Date.now() - 500 }));
      expect(res.status).toBe(202);
      expect(res.body.reference).toMatch(REFERENCE);
      expect(await count()).toBe(0);
      expect(loggedText()).toContain('TOO_FAST');
    });
  });

  describe('rate limiting (429)', () => {
    // The production router with the real limiter factory, enforced and
    // shrunk; every request is a header-less 422, so nothing touches the DB.
    function limitedApp(options: { shortLimit?: number; dailyLimit?: number }) {
      const mini = express();
      mini.use(express.json());
      mini.use(
        '/api/v1/public',
        createPublicWebsiteRouter(
          createDemoEnquiryRateLimiters({ enforceInTest: true, ...options }),
        ),
      );
      mini.use(errorHandler);
      return mini;
    }

    it('the short window returns 429 RATE_LIMITED once the per-IP budget is spent', async () => {
      const mini = limitedApp({ shortLimit: 2 });
      for (let i = 0; i < 2; i++)
        expect((await request(mini).post(PATH).send({})).status).toBe(422);
      const blocked = await request(mini).post(PATH).send({});
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
    });

    it('the daily cap applies independently of the short window', async () => {
      const mini = limitedApp({ shortLimit: 100, dailyLimit: 3 });
      for (let i = 0; i < 3; i++)
        expect((await request(mini).post(PATH).send({})).status).toBe(422);
      const blocked = await request(mini).post(PATH).send({});
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
    });
  });

  describe('internal notification', () => {
    it('mailbox set + email suppressed → SUPPRESSED, nothing handed to the transport', async () => {
      env.DEMO_ENQUIRY_NOTIFY_TO = NOTIFY_TO;
      const res = await submit(validBody());
      expect(res.status).toBe(202);
      const row = await testPrisma.demoEnquiry.findUniqueOrThrow({
        where: { reference: res.body.reference },
      });
      expect(row.notificationStatus).toBe('SUPPRESSED');
      expect(row.notifiedAt).toBeNull();
      expect(mail.sendMock).not.toHaveBeenCalled();
    });

    it('mailbox set + email enabled → SENT, emailService called once for the mailbox only, never the enquirer', async () => {
      env.DEMO_ENQUIRY_NOTIFY_TO = NOTIFY_TO;
      mail.suppressed = false;
      const res = await submit(validBody());
      expect(res.status).toBe(202);

      expect(mail.sendMock).toHaveBeenCalledTimes(1);
      const sent = mail.sendMock.mock.calls[0]![0] as { to: string; subject: string; text: string };
      expect(sent.to).toBe(NOTIFY_TO);
      expect(sent.to.toLowerCase()).not.toContain('avery');
      expect(sent.subject).toBe(`New demo enquiry ${res.body.reference}`);
      expect(sent.text).toContain('No meeting has been booked');

      const row = await testPrisma.demoEnquiry.findUniqueOrThrow({
        where: { reference: res.body.reference },
      });
      expect(row.notificationStatus).toBe('SENT');
      expect(row.notifiedAt).toBeInstanceOf(Date);
    });

    it('a rejected send → FAILED recorded, the request still returns 202', async () => {
      env.DEMO_ENQUIRY_NOTIFY_TO = NOTIFY_TO;
      mail.suppressed = false;
      mail.sendMock.mockRejectedValueOnce(new Error('SMTP connection refused'));
      const res = await submit(validBody());
      expect(res.status).toBe(202);
      expect(res.body.reference).toMatch(REFERENCE);

      const row = await testPrisma.demoEnquiry.findUniqueOrThrow({
        where: { reference: res.body.reference },
      });
      expect(row.notificationStatus).toBe('FAILED');
      expect(row.notificationError).toContain('SMTP connection refused');
      expect(row.notifiedAt).toBeNull();
    });
  });

  describe('CORS (app-wide FRONTEND_URL allowlist, not widened)', () => {
    it('a preflight from a configured FRONTEND_URL origin is allowed, including the Idempotency-Key header', async () => {
      const origin = env.FRONTEND_URL.split(',')[0]!.trim();
      const res = await request(app)
        .options(PATH)
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type,idempotency-key');
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
      expect(String(res.headers['access-control-allow-headers']).toLowerCase()).toContain(
        'idempotency-key',
      );
    });

    it('an origin outside FRONTEND_URL gets no CORS grant', async () => {
      const res = await request(app)
        .options(PATH)
        .set('Origin', 'https://not-allowed.example.test')
        .set('Access-Control-Request-Method', 'POST');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });
});
