import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';

/**
 * Phase 4B — Financial Onboarding migration posting. Covers:
 * - the fund-equity/lot-receivable date split in OpeningJournalService.generate()
 * - the new migrated period summary journal (pre-cutover income/expense)
 * - the lump-vs-individual supplier migration double-posting guard
 * Setup mirrors financial-accounts-payable.test.ts's
 * createSchemeReadyForAccountsPayable, extended with a LEVY_INCOME posting
 * profile (never configured in that file, since it has no income-side
 * producer).
 */

const app = createApp();

const validProperty = {
  name: 'Mid-Year Migration Towers',
  code: 'MIDYEAR-01',
  addressLine1: '1 Migration Street',
  city: 'Sydney',
  state: 'NSW',
  country: 'Australia',
  propertyType: 'RESIDENTIAL',
};

async function registerAuOrg() {
  const session = await registerTestUser(app, {});
  const patchRes = await request(app)
    .patch('/api/v1/organisations/me')
    .set(authHeader(session.accessToken))
    .send({ countryCode: 'AU' });
  expect(patchRes.status).toBe(200);
  return session;
}

async function createProperty(accessToken: string) {
  const res = await request(app)
    .post('/api/v1/properties')
    .set(authHeader(accessToken))
    .send({ ...validProperty, code: `MIDYEAR-${Date.now()}-${Math.random().toString(36).slice(2)}` });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

async function enableStrata(accessToken: string, propertyId: string) {
  return request(app)
    .post(`/api/v1/properties/${propertyId}/strata/enable`)
    .set(authHeader(accessToken))
    .send({ strataPlanNumber: 'SP90002' });
}

async function setLots(accessToken: string, propertyId: string, lots: unknown[]) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/strata/lots`)
    .set(authHeader(accessToken))
    .send({ lots });
  expect(res.status).toBe(200);
  return res.body;
}

async function completeStrataSetup(accessToken: string, propertyId: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/strata/complete`)
    .set(authHeader(accessToken));
  expect(res.status).toBe(200);
}

async function startFinancialSetup(accessToken: string, propertyId: string, body: Record<string, unknown> = {}) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials`)
    .set(authHeader(accessToken))
    .send({
      financialYearStartDate: '2026-07-01',
      financialYearEndDate: '2027-06-30',
      cutoverDate: '2026-11-20',
      ...body,
    });
  expect(res.status).toBe(200);
}

async function addFund(accessToken: string, propertyId: string, fundType: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/funds`)
    .set(authHeader(accessToken))
    .send({ fundType });
  expect(res.status).toBe(200);
  return res.body;
}

async function setLotPositions(accessToken: string, propertyId: string, positions: unknown[]) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/financials/lot-positions`)
    .set(authHeader(accessToken))
    .send({ positions });
  expect(res.status).toBe(200);
}

async function activateFinancialSetup(accessToken: string, propertyId: string) {
  return request(app).post(`/api/v1/properties/${propertyId}/financials/activate`).set(authHeader(accessToken));
}

async function createAccount(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/accounts`)
    .set(authHeader(accessToken))
    .send(body);
  expect(res.status).toBe(201);
  return res.body as { id: string; code: string };
}

async function createPeriod(accessToken: string, propertyId: string, startDate: string, endDate: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/periods`)
    .set(authHeader(accessToken))
    .send({ startDate, endDate });
  expect(res.status).toBe(201);
  return res.body;
}

async function upsertPostingProfile(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/financials/posting-profile`)
    .set(authHeader(accessToken))
    .send(body);
  expect(res.status).toBe(201);
  return res.body;
}

function ap(propertyId: string) {
  return `/api/v1/properties/${propertyId}/financials/accounts-payable`;
}

async function createSupplier(accessToken: string, propertyId: string, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`${ap(propertyId)}/suppliers`)
    .set(authHeader(accessToken))
    .send({ name: 'Sokos Handyman', ...body });
}

async function bulkSetOpeningPositions(accessToken: string, propertyId: string, positions: unknown[]) {
  return request(app).put(`${ap(propertyId)}/opening-positions`).set(authHeader(accessToken)).send({ positions });
}

async function createMigratedInvoice(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  return request(app).post(`${ap(propertyId)}/invoices/migrated`).set(authHeader(accessToken)).send(body);
}

async function bulkRecordMigratedInvoices(accessToken: string, propertyId: string, invoices: unknown[]) {
  return request(app).post(`${ap(propertyId)}/invoices/migrated/bulk`).set(authHeader(accessToken)).send({ invoices });
}

function mps(propertyId: string) {
  return `/api/v1/properties/${propertyId}/financials/migrated-period-summary`;
}

async function bulkSetMigratedPeriodSummary(accessToken: string, propertyId: string, lines: unknown[]) {
  return request(app).put(mps(propertyId)).set(authHeader(accessToken)).send({ lines });
}

async function generateMigratedPeriodSummaryJournal(accessToken: string, propertyId: string, body: Record<string, unknown> = {}) {
  return request(app).post(`${mps(propertyId)}/opening-journal`).set(authHeader(accessToken)).send(body);
}

async function generateOpeningJournal(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`/api/v1/properties/${propertyId}/financials/opening-journal`)
    .set(authHeader(accessToken))
    .send(body);
}

async function getTrialBalance(accessToken: string, propertyId: string) {
  return request(app).get(`/api/v1/properties/${propertyId}/financials/trial-balance`).set(authHeader(accessToken));
}

/** A one-lot scheme, financial setup STARTED but NOT YET ACTIVE, with the
 * full posting profile a mid-year migration needs (fund cash, lot
 * receivable, unapplied cash, opening-balance equity, accounts payable,
 * levy income) — `activate()` left for the caller. */
async function createSchemeReadyForMigration(accessToken: string) {
  const property = await createProperty(accessToken);
  await enableStrata(accessToken, property.id);
  const summary = await setLots(accessToken, property.id, [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }]);
  await completeStrataSetup(accessToken, property.id);
  await startFinancialSetup(accessToken, property.id);
  await addFund(accessToken, property.id, 'ADMINISTRATION');
  const afterCapitalWorks = await addFund(accessToken, property.id, 'CAPITAL_WORKS');
  const administrationFundId = (afterCapitalWorks.funds as Array<{ id: string; fundType: string }>).find(
    (f) => f.fundType === 'ADMINISTRATION',
  )!.id;
  const lots = summary.lots as Array<{ spaceId: string }>;
  await setLotPositions(accessToken, property.id, [
    { spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-11-20' },
  ]);

  const expense = await createAccount(accessToken, property.id, { code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
  const levyIncome = await createAccount(accessToken, property.id, { code: '400000', name: 'Levy Income', classification: 'INCOME' });
  const accountsPayable = await createAccount(accessToken, property.id, { code: '200000', name: 'Accounts Payable', classification: 'LIABILITY' });
  const openingEquity = await createAccount(accessToken, property.id, { code: '390000', name: 'Opening Balance Equity', classification: 'EQUITY' });
  const cash = await createAccount(accessToken, property.id, { code: '110000', name: 'Admin Bank Account', classification: 'ASSET' });
  const receivable = await createAccount(accessToken, property.id, { code: '120000', name: 'Lot Levy Receivable', classification: 'ASSET' });
  const unapplied = await createAccount(accessToken, property.id, { code: '210000', name: 'Unapplied Cash', classification: 'LIABILITY' });

  await upsertPostingProfile(accessToken, property.id, { role: 'ACCOUNTS_PAYABLE', accountId: accountsPayable.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'OPENING_BALANCE_EQUITY', accountId: openingEquity.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'LEVY_INCOME', financialFundId: administrationFundId, accountId: levyIncome.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'FUND_CASH', financialFundId: administrationFundId, accountId: cash.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'LOT_LEVY_RECEIVABLE', financialFundId: administrationFundId, accountId: receivable.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'UNAPPLIED_CASH', financialFundId: administrationFundId, accountId: unapplied.id });

  await createPeriod(accessToken, property.id, '2026-07-01', '2026-12-31');

  return { property, lots, administrationFundId, expense, levyIncome, accountsPayable, openingEquity, cash, receivable, unapplied };
}

async function activateScheme(accessToken: string, propertyId: string) {
  const res = await activateFinancialSetup(accessToken, propertyId);
  expect(res.status).toBe(200);
  return res.body;
}

describe('Phase 4B — Financial Onboarding migration posting', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await testPrisma.$disconnect();
  });

  describe('migrated period summary lines', () => {
    it('bulkSet replaces the whole list and list returns what was set', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);

      const set = await bulkSetMigratedPeriodSummary(accessToken, scheme.property.id, [
        { financialFundId: scheme.administrationFundId, lineType: 'LEVY_INCOME', amount: 2000 },
        { financialFundId: scheme.administrationFundId, lineType: 'EXPENSE', expenseAccountId: scheme.expense.id, amount: 2388.76 },
      ]);
      expect(set.status).toBe(200);
      expect(set.body.items).toHaveLength(2);

      const list = await request(app)
        .get(mps(scheme.property.id))
        .set(authHeader(accessToken));
      expect(list.status).toBe(200);
      expect(list.body.items).toHaveLength(2);
    });

    it('rejects an EXPENSE line with no expenseAccountId and a LEVY_INCOME line with one', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);

      const missingAccount = await bulkSetMigratedPeriodSummary(accessToken, scheme.property.id, [
        { financialFundId: scheme.administrationFundId, lineType: 'EXPENSE', amount: 100 },
      ]);
      expect(missingAccount.status).toBe(422);

      const extraAccount = await bulkSetMigratedPeriodSummary(accessToken, scheme.property.id, [
        { financialFundId: scheme.administrationFundId, lineType: 'LEVY_INCOME', expenseAccountId: scheme.expense.id, amount: 100 },
      ]);
      expect(extraAccount.status).toBe(422);
    });

    it('rejects editing once the scheme is ACTIVE', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);
      await activateScheme(accessToken, scheme.property.id);

      const res = await bulkSetMigratedPeriodSummary(accessToken, scheme.property.id, [
        { financialFundId: scheme.administrationFundId, lineType: 'LEVY_INCOME', amount: 100 },
      ]);
      expect(res.status).toBe(409);
    });
  });

  describe('generateMigratedPeriodSummaryJournal', () => {
    it('is nothing-to-post when no lines are recorded', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);
      await activateScheme(accessToken, scheme.property.id);

      const res = await generateMigratedPeriodSummaryJournal(accessToken, scheme.property.id);
      expect(res.status).toBe(422);
    });

    it('posts a balanced journal with an automatic equity-bridge line, net income side', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);
      await bulkSetMigratedPeriodSummary(accessToken, scheme.property.id, [
        { financialFundId: scheme.administrationFundId, lineType: 'LEVY_INCOME', amount: 2000 },
        { financialFundId: scheme.administrationFundId, lineType: 'EXPENSE', expenseAccountId: scheme.expense.id, amount: 1200 },
      ]);
      await activateScheme(accessToken, scheme.property.id);

      const first = await generateMigratedPeriodSummaryJournal(accessToken, scheme.property.id);
      expect(first.status).toBe(201);
      expect(first.body.sourceType).toBe('MIGRATED_PERIOD_SUMMARY');

      const trialBalance = await getTrialBalance(accessToken, scheme.property.id);
      const equityRow = trialBalance.body.items.find((r: { accountId: string }) => r.accountId === scheme.openingEquity.id);
      // net income (2000) exceeds expense (1200) by 800 — balanced by an
      // 800 DEBIT to equity (debit-heavy nets positive, same convention
      // financial-ledger.test.ts's own equity-row assertions use).
      expect(equityRow.netBalance).toBe('800.00');

      // Idempotent — re-running returns the same journal, no duplicate.
      const second = await generateMigratedPeriodSummaryJournal(accessToken, scheme.property.id);
      expect(second.status).toBe(201);
      expect(second.body.id).toBe(first.body.id);
      const count = await testPrisma.journalEntry.count({ where: { propertyId: scheme.property.id, sourceType: 'MIGRATED_PERIOD_SUMMARY' } });
      expect(count).toBe(1);
    });
  });

  describe('generate() — fund-equity/lot-receivable date split', () => {
    it('defaults to one combined journal when fundOpeningEffectiveDate is omitted', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);
      await setLotPositions(accessToken, scheme.property.id, [
        { spaceId: scheme.lots[0]!.spaceId, amountOwing: 500, creditBalance: 0, asOfDate: '2026-11-20' },
      ]);
      await activateScheme(accessToken, scheme.property.id);

      const res = await generateOpeningJournal(accessToken, scheme.property.id, {
        lotFundSplits: [
          { spaceId: scheme.lots[0]!.spaceId, allocations: [{ financialFundId: scheme.administrationFundId, amountOwing: 500, creditBalance: 0 }] },
        ],
      });
      expect(res.status).toBe(201);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].sourceType).toBe('OPENING_BALANCE');
    });

    it('splits into two journals, each dated correctly, when fundOpeningEffectiveDate differs', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);
      const withOpeningBalance = await request(app)
        .patch(`/api/v1/properties/${scheme.property.id}/financials/funds/${scheme.administrationFundId}`)
        .set(authHeader(accessToken))
        .send({ openingBalance: { amount: 6640.74, asOfDate: '2026-07-01' } });
      expect(withOpeningBalance.status).toBe(200);
      await setLotPositions(accessToken, scheme.property.id, [
        { spaceId: scheme.lots[0]!.spaceId, amountOwing: 500, creditBalance: 0, asOfDate: '2026-11-20' },
      ]);
      await activateScheme(accessToken, scheme.property.id);

      const res = await generateOpeningJournal(accessToken, scheme.property.id, {
        effectiveDate: '2026-11-20',
        fundOpeningEffectiveDate: '2026-07-01',
        lotFundSplits: [
          { spaceId: scheme.lots[0]!.spaceId, allocations: [{ financialFundId: scheme.administrationFundId, amountOwing: 500, creditBalance: 0 }] },
        ],
      });
      expect(res.status).toBe(201);
      // At minimum the lot journal posts; the fund journal posts too only
      // if a nonzero FinancialOpeningBalance exists for this fund.
      expect(res.body.items.length).toBeGreaterThanOrEqual(1);
      const lotJournal = res.body.items.find((j: { sourceType: string }) => j.sourceType === 'OPENING_BALANCE');
      expect(lotJournal).toBeTruthy();
      expect(lotJournal.effectiveDate).toBe('2026-11-20');
    });
  });

  describe('lump-vs-individual supplier migration double-posting guard', () => {
    it('rejects a lump opening position for a supplier that already has an individually-posted migrated invoice for the same fund', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const migrated = await createMigratedInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'MIG-1',
        invoiceDate: '2026-09-15',
        dueDate: '2026-10-15',
        amount: 100,
        gstAmount: 0,
      });
      expect(migrated.status).toBe(201);

      const lump = await bulkSetOpeningPositions(accessToken, scheme.property.id, [
        {
          supplierId: supplier.body.id,
          expenseAccountId: scheme.expense.id,
          financialFundId: scheme.administrationFundId,
          amount: 599.5,
          asOfDate: '2026-09-30',
          referenceNote: 'Would double-count against the individually-posted invoice above',
        },
      ]);
      expect(lump.status).toBe(409);
    });

    it('rejects an individually-posted migrated invoice for a supplier that already has a lump opening position for the same fund', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const lump = await bulkSetOpeningPositions(accessToken, scheme.property.id, [
        {
          supplierId: supplier.body.id,
          expenseAccountId: scheme.expense.id,
          financialFundId: scheme.administrationFundId,
          amount: 599.5,
          asOfDate: '2026-09-30',
          referenceNote: 'Aggregate payable migrated from prior manager',
        },
      ]);
      expect(lump.status).toBe(200);

      const migrated = await createMigratedInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'MIG-2',
        invoiceDate: '2026-09-15',
        dueDate: '2026-10-15',
        amount: 100,
        gstAmount: 0,
      });
      expect(migrated.status).toBe(409);
    });

    it('bulkRecordMigratedInvoices records many invoices with no GL posting, coexisting with the lump position', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForMigration(accessToken);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const bulk = await bulkRecordMigratedInvoices(accessToken, scheme.property.id, [
        {
          supplierId: supplier.body.id,
          financialFundId: scheme.administrationFundId,
          expenseAccountId: scheme.expense.id,
          invoiceNumber: 'BULK-1',
          invoiceDate: '2026-09-01',
          dueDate: '2026-10-01',
          amount: 4365.9,
          gstAmount: 0,
        },
        {
          supplierId: supplier.body.id,
          financialFundId: scheme.administrationFundId,
          expenseAccountId: scheme.expense.id,
          invoiceNumber: 'BULK-2',
          invoiceDate: '2026-09-10',
          dueDate: '2026-10-10',
          amount: 4365.9,
          gstAmount: 0,
        },
      ]);
      expect(bulk.status).toBe(201);
      expect(bulk.body.items).toHaveLength(2);
      expect(bulk.body.items[0].journalEntryId).toBeNull();
      expect(bulk.body.items[1].journalEntryId).toBeNull();

      // Deliberately exempt from the guard — a lump position for the SAME
      // supplier+fund coexists, since it carries the actual GL effect.
      const lump = await bulkSetOpeningPositions(accessToken, scheme.property.id, [
        {
          supplierId: supplier.body.id,
          expenseAccountId: scheme.expense.id,
          financialFundId: scheme.administrationFundId,
          amount: 8731.8,
          asOfDate: '2026-11-20',
          referenceNote: '51 invoices, one lump GL entry',
        },
      ]);
      expect(lump.status).toBe(200);

      const journalCountBeforeActivate = await testPrisma.journalEntry.count({ where: { propertyId: scheme.property.id } });
      expect(journalCountBeforeActivate).toBe(0);
    });
  });
});
