import { config } from 'dotenv';
import { afterAll, vi } from 'vitest';
// R-33: every request(app) must bind 127.0.0.1 itself, or a long run's
// throwaway servers can collide with another local process's loopback
// listener and get its responses. See the helper for the full analysis.
// Safe as a hoisted static import: it loads only node builtins and supertest,
// never src/ or @prisma/client (see the DATABASE_URL note further down).
import './helpers/supertest-loopback.js';

process.env.NODE_ENV = 'test';
config({ path: '.env.test' });

if (!process.env.DEBUG_TESTS) {
  console.log = () => undefined;
}

// Hard belt-and-braces guard: no test run may ever send a real email, no
// matter what SMTP/Resend config ends up in process.env. This used to rely
// solely on .env.test leaving SMTP_HOST unset — a dotenv override gap
// (src/config/env.ts's `import 'dotenv/config'` backfills missing keys
// from the real .env, which holds live Gmail SMTP credentials) meant tests
// were actually sending real mail through that account. Mocking the
// transport boundary itself means that gap can never matter again.
vi.mock('../src/lib/email.js', () => ({
  emailService: {
    send: vi.fn().mockResolvedValue({ providerMessageId: 'test-mock-email' }),
  },
  // Mirrors the real implementation under NODE_ENV=test (always suppressed),
  // so code that records a SUPPRESSED outcome (e.g. work order issuance
  // delivery) behaves truthfully without each test file re-mocking it.
  isEmailSendSuppressed: () => true,
}));

// Vitest's default per-file module isolation means `src/lib/prisma.ts`'s
// module-level singleton is re-created fresh for every test file, so each
// file opens its own PrismaClient with its own connection pool (default
// physicalCpus*2+1 — 21 on a 10-core machine) and nothing ever disconnects
// it. With `fileParallelism: false` running ~69 files sequentially in one
// process, those never-torn-down pools accumulate connections across the
// whole run until Postgres's max_connections is exhausted, which surfaces
// as different, unrelated tests failing unpredictably near the end of a
// full-suite run (while every one of them passes cleanly in isolation).
// Disconnecting this file's own client once its tests finish keeps each
// file's connections bounded to its own lifetime.
//
// `getPrismaClient` is imported dynamically, INSIDE the hook, never as a
// static top-level import of this file. A static `import ... from
// '../src/lib/prisma.js'` is hoisted and evaluated before the `config()`
// call above, no matter where it's textually written — and importing
// `@prisma/client` has the side effect of auto-loading `.env` (the real
// dev database's credentials) if DATABASE_URL isn't already set. That
// auto-load would win the race against this file's own `.env.test` load,
// permanently pinning DATABASE_URL to the dev database for the rest of
// the run (dotenv never overrides an already-set variable) — this is
// exactly what wiped wasl_property_dev once already. Deferring the
// import until inside afterAll, long after config() has already run,
// closes that race.
afterAll(async () => {
  const { getPrismaClient } = await import('../src/lib/prisma.js');
  await getPrismaClient().$disconnect();
});
