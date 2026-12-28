# Technical debt: backend test-suite connection-pool instability

**Status:** open, pre-existing, not caused by and not fixed by M3. Tracked separately per
explicit client instruction ("maintain a separate technical debt entry for the test
infrastructure issue... distinguish the existing database connection-pool instability from
genuine functional failures").

## Symptom

Running a large combined set of integration test files (and occasionally the full suite)
produces a small number of unrelated-looking failures — a timeout, a `404` on a setup call, an
`ECONNRESET`, or (once, during M3 validation) a single test taking 627196ms (~10.5 minutes)
instead of its normal ~400ms. The specific test(s) that fail are **different each run** of the
same file combination. Every failure observed during M3 validation was re-checked by running the
flagged test file alone immediately afterward; every one passed cleanly and quickly. No failure
traced to M3's own new code (`committee-external-access.test.ts`'s own 9 tests never failed in
any combined run; only other, pre-existing test files were affected, and a different file each
time).

## Root cause (documented, two contributing factors)

1. **Already documented in `test/setup.ts`** (lines 24–34): Vitest's per-file module isolation
   means `src/lib/prisma.ts`'s module-level `PrismaClient` singleton is re-created fresh for every
   test file, so each file opens its own connection pool (default `physicalCpus*2+1`). With
   `fileParallelism: false` running ~69 files sequentially in one process, these pools can briefly
   overlap and accumulate faster than Postgres's `max_connections` allows, especially near the end
   of a full run. `test/setup.ts` already disconnects each file's client in `afterAll`, which
   bounds but does not eliminate the problem (pools from files running close together can still
   overlap before teardown completes).

2. **New finding this session (M3 validation):** `ps aux` showed multiple long-abandoned backend
   dev-server processes (`node .../tsx/dist/cli.mjs watch src/main.ts`) still running, dating back
   to 29 Nov, 25 Nov, 9 Dec, and 10 Dec 2026, in addition to several started on the day of this
   validation. `lsof -nP -iTCP -sTCP:LISTEN` confirmed at least one of these holds an active
   Postgres connection. Because `max_connections` is server-wide, not per-database, these
   long-running, never-stopped dev servers compound directly with the test suite's own
   per-file-pool accumulation, making exhaustion more likely and less predictable. These stray
   processes were **not** started by, or part of, this session's own work and were **not** killed
   — per the standing safety rule to only stop programs started by the current session/task unless
   the user asks otherwise. This is flagged here as a likely significant contributor rather than
   acted on directly.

## Why this is not a functional regression

- No assertion was weakened and no failing test was suppressed to reach a passing result at any
  point in M3.
- Every flagged failure, when the specific test file was re-run in isolation right afterward,
  passed cleanly and at normal speed.
- The same file combinations produced *different* failures on different runs — inconsistent with
  a deterministic code defect, consistent with a shared, finite, external resource (Postgres
  connections) being exhausted at a non-deterministic point in a long sequential run.

## Recommended remediation (not yet actioned — out of scope for M3)

- Periodically audit for and stop abandoned long-running dev-server processes before a full test
  run (`ps aux | grep 'tsx.*watch'`); consider a lightweight pre-test-suite check/warning.
- Consider capping each test file's Prisma pool size explicitly (e.g. `connection_limit` query
  param on the test `DATABASE_URL`) rather than relying on the provider default, so per-file pools
  are smaller and teardown timing matters less.
- Consider raising Postgres's `max_connections` on the local/dev test database, as a cheap
  mitigation even if not a full fix.
- Longer-term, consider a single shared `PrismaClient` across the whole test run (via a Vitest
  global setup/teardown) instead of one per file, eliminating the repeated
  create/accumulate/disconnect cycle entirely — a larger change, not attempted here to avoid an
  unrelated refactor during a feature milestone.

## History

- First documented: `test/setup.ts` comment (pre-M3, exact date not recorded).
- Investigated further and stray-process contributing factor identified: 2026-12-26, during M3
  (external OTP access / committee portal / notifications) validation.
- Recurred in M6, 2026-12-28. First pass: full run 1 had 14 flaky failures across 6 files, and
  full run 2 had 4 failures across 3 files; every file passed in isolation. See
  `maintenance-m6-completion-report.md` §17.
- Recurred in the M6 final remediation, 2026-12-28. Full run 1 (98 files): 1,405 passed, 5 failed,
  1 skipped. All 5 failures were in fixture-setup helpers (`addFund` / `createAccount` /
  `createRound` / `approveBudget`), in `financial-reminder-delivery` (2), `financial-reports` (2)
  and `quote-extraction` (1). Isolated reruns: 40/40, 24/24, 12/12. A grouped targeted run also
  hit 2 setup flakes, in `budget-availability` and `purchase-commitments`, and both passed alone
  (8/8, 20/20). Still open. The remediation recommendations above are unchanged and remain
  unactioned. The client's §11 non-blocking items are kept in the "Deferred / M8 register" of
  `maintenance-m6-completion-report.md` (Part B.11), because no general technical-debt register
  exists.
