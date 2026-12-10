import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). Mirrors
 * financial-receipts.test.ts's setup shape, extended with an EXPENSE
 * account, a GST_RECEIVABLE (ASSET) account, an ACCOUNTS_PAYABLE
 * (LIABILITY) account, and an OPENING_BALANCE_EQUITY (EQUITY) account —
 * the four roles this milestone's postings actually resolve.
 */

const app = createApp();

const validProperty = {
  name: 'Darling Harbour Towers',
  code: 'DARLING-01',
  addressLine1: '88 Harbour Street',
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
    .send({ ...validProperty, code: `DARLING-${Date.now()}-${Math.random().toString(36).slice(2)}` });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

async function enableStrata(accessToken: string, propertyId: string) {
  return request(app)
    .post(`/api/v1/properties/${propertyId}/strata/enable`)
    .set(authHeader(accessToken))
    .send({ strataPlanNumber: 'SP90001' });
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

async function startFinancialSetup(accessToken: string, propertyId: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials`)
    .set(authHeader(accessToken))
    .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' });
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

async function createInvoice(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  return request(app).post(`${ap(propertyId)}/invoices`).set(authHeader(accessToken)).send(body);
}

async function createMigratedInvoice(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  return request(app).post(`${ap(propertyId)}/invoices/migrated`).set(authHeader(accessToken)).send(body);
}

async function approveInvoice(accessToken: string, propertyId: string, invoiceId: string) {
  return request(app).post(`${ap(propertyId)}/invoices/${invoiceId}/approve`).set(authHeader(accessToken));
}

async function recordPayment(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  return request(app).post(`${ap(propertyId)}/payments`).set(authHeader(accessToken)).send(body);
}

async function allocatePayment(accessToken: string, propertyId: string, paymentId: string, body: Record<string, unknown>) {
  return request(app).post(`${ap(propertyId)}/payments/${paymentId}/allocations`).set(authHeader(accessToken)).send(body);
}

async function bulkSetOpeningPositions(accessToken: string, propertyId: string, positions: unknown[]) {
  return request(app).put(`${ap(propertyId)}/opening-positions`).set(authHeader(accessToken)).send({ positions });
}

async function generateOpeningJournal(accessToken: string, propertyId: string, body: Record<string, unknown> = {}) {
  return request(app).post(`${ap(propertyId)}/opening-journal`).set(authHeader(accessToken)).send(body);
}

/** A single-lot scheme with its financial setup STARTED but NOT YET
 * ACTIVE — the precondition for testing migrated invoices and the
 * aggregate opening-position bridge (both gated to pre-ACTIVE, mirroring
 * LotOpeningPosition's own freeze). `activate()` is left for the caller. */
async function createSchemeReadyForAccountsPayable(accessToken: string) {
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
    { spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' },
  ]);

  const expense = await createAccount(accessToken, property.id, { code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
  const gstReceivable = await createAccount(accessToken, property.id, { code: '140000', name: 'GST Receivable', classification: 'ASSET' });
  const accountsPayable = await createAccount(accessToken, property.id, { code: '200000', name: 'Accounts Payable', classification: 'LIABILITY' });
  const openingEquity = await createAccount(accessToken, property.id, { code: '390000', name: 'Opening Balance Equity', classification: 'EQUITY' });
  const cash = await createAccount(accessToken, property.id, { code: '110000', name: 'Admin Bank Account', classification: 'ASSET' });

  await upsertPostingProfile(accessToken, property.id, { role: 'GST_RECEIVABLE', accountId: gstReceivable.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'ACCOUNTS_PAYABLE', accountId: accountsPayable.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'OPENING_BALANCE_EQUITY', accountId: openingEquity.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'FUND_CASH', financialFundId: administrationFundId, accountId: cash.id });

  await createPeriod(accessToken, property.id, '2026-07-01', '2026-12-31');

  return { property, administrationFundId, expense, gstReceivable, accountsPayable, openingEquity, cash };
}

async function activateScheme(accessToken: string, propertyId: string) {
  const res = await activateFinancialSetup(accessToken, propertyId);
  expect(res.status).toBe(200);
  return res.body;
}

describe('M16.8+ Accounts Payable Foundation (ADR-031)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  describe('suppliers', () => {
    it('creates a supplier, masking any bank account identifier and never echoing the raw value back', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);

      const res = await createSupplier(accessToken, scheme.property.id, {
        legalIdentityType: 'ABN',
        legalIdentityValue: '12 345 678 901',
        bankDetails: { bankInstitutionName: 'CBA', bankAccountName: 'Sokos Handyman', bankAccountIdentifier: '062-000 1234567' },
      });
      expect(res.status).toBe(201);
      expect(res.body.bankAccountIdentifierMasked).toBe('••••4567');
      expect(JSON.stringify(res.body)).not.toContain('1234567');

      const row = await testPrisma.supplier.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(row.bankAccountIdentifierMasked).toBe('••••4567');
    });

    it('rejects a duplicate supplier name on the same property', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      const first = await createSupplier(accessToken, scheme.property.id);
      expect(first.status).toBe(201);

      const duplicate = await createSupplier(accessToken, scheme.property.id);
      expect(duplicate.status).toBe(409);
    });
  });

  describe('native invoice create -> approve', () => {
    it('posts Dr expense + Dr GST_RECEIVABLE / Cr ACCOUNTS_PAYABLE, Decimal-exact, on approval', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      await activateScheme(accessToken, scheme.property.id);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const created = await createInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'INV-1001',
        invoiceDate: '2026-11-01',
        dueDate: '2026-11-30',
        amount: 100.1,
        gstAmount: 10.01,
      });
      expect(created.status).toBe(201);
      expect(created.body.status).toBe('DRAFT');
      expect(created.body.totalAmount).toBe('110.11');

      const approved = await approveInvoice(accessToken, scheme.property.id, created.body.id);
      expect(approved.status).toBe(201);
      expect(approved.body.status).toBe('APPROVED');
      expect(approved.body.journalEntryId).not.toBeNull();

      const journal = await testPrisma.journalEntry.findUniqueOrThrow({
        where: { id: approved.body.journalEntryId },
        include: { lines: true },
      });
      const expenseLine = journal.lines.find((l) => l.accountId === scheme.expense.id)!;
      const gstLine = journal.lines.find((l) => l.accountId === scheme.gstReceivable.id)!;
      const payableLine = journal.lines.find((l) => l.accountId === scheme.accountsPayable.id)!;
      expect(expenseLine.debit.toFixed(2)).toBe('100.10');
      expect(gstLine.debit.toFixed(2)).toBe('10.01');
      expect(payableLine.credit.toFixed(2)).toBe('110.11');
    });

    it('fails closed with a ConflictError when GST_RECEIVABLE has no posting profile configured', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      await activateScheme(accessToken, scheme.property.id);
      // Remove the GST_RECEIVABLE rule configured by the helper by pointing
      // the fixture at a fresh, unconfigured scheme instead — simplest way
      // to assert the fail-closed behaviour without a delete endpoint.
      await testPrisma.postingProfileRule.deleteMany({ where: { propertyId: scheme.property.id, role: 'GST_RECEIVABLE' } });
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const created = await createInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'INV-1002',
        invoiceDate: '2026-11-01',
        dueDate: '2026-11-30',
        amount: 100,
        gstAmount: 10,
      });
      expect(created.status).toBe(201);

      const approved = await approveInvoice(accessToken, scheme.property.id, created.body.id);
      expect(approved.status).toBe(409);
    });
  });

  describe('migrated invoices (pre-ACTIVE only)', () => {
    it('posts its own Dr OPENING_BALANCE_EQUITY / Cr ACCOUNTS_PAYABLE journal per invoice, with no GST line', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const invoices = [];
      for (const [i, amount] of [120.5, 340.75].entries()) {
        const res = await createMigratedInvoice(accessToken, scheme.property.id, {
          supplierId: supplier.body.id,
          financialFundId: scheme.administrationFundId,
          expenseAccountId: scheme.expense.id,
          invoiceNumber: `MIG-${i + 1}`,
          invoiceDate: '2026-09-15',
          dueDate: '2026-10-15',
          amount,
          gstAmount: 0,
        });
        expect(res.status).toBe(201);
        expect(res.body.status).toBe('APPROVED');
        expect(res.body.source).toBe('MIGRATED_OPENING_BALANCE');
        invoices.push(res.body);
      }

      expect(invoices[0]!.journalEntryId).not.toBe(invoices[1]!.journalEntryId);

      const journal1 = await testPrisma.journalEntry.findUniqueOrThrow({ where: { id: invoices[0]!.journalEntryId }, include: { lines: true } });
      expect(journal1.lines.some((l) => l.accountId === scheme.openingEquity.id)).toBe(true);
      expect(journal1.lines.some((l) => l.accountId === scheme.accountsPayable.id)).toBe(true);
      expect(journal1.lines.some((l) => l.accountId === scheme.gstReceivable.id)).toBe(false);
    });

    it('requires an invoiceNumber — never fabricates one', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const res = await createMigratedInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: '',
        invoiceDate: '2026-09-15',
        dueDate: '2026-10-15',
        amount: 100,
        gstAmount: 0,
      });
      expect(res.status).toBe(422);
    });

    it('is rejected once the scheme is ACTIVE — the opening position is historically fixed', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      await activateScheme(accessToken, scheme.property.id);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const res = await createMigratedInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'MIG-LATE',
        invoiceDate: '2026-09-15',
        dueDate: '2026-10-15',
        amount: 100,
        gstAmount: 0,
      });
      expect(res.status).toBe(409);
    });
  });

  describe('aggregate supplier opening position bridge', () => {
    it('posts one lump journal line via the opening journal, idempotently, and never fabricates an invoice', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const bulkSet = await bulkSetOpeningPositions(accessToken, scheme.property.id, [
        {
          supplierId: supplier.body.id,
          expenseAccountId: scheme.expense.id,
          financialFundId: scheme.administrationFundId,
          amount: 599.5,
          asOfDate: '2026-09-30',
          referenceNote: 'Aggregate payable migrated from prior manager — no invoice-level detail available',
        },
      ]);
      expect(bulkSet.status).toBe(200);

      await activateScheme(accessToken, scheme.property.id);

      const first = await generateOpeningJournal(accessToken, scheme.property.id);
      expect(first.status).toBe(201);
      const second = await generateOpeningJournal(accessToken, scheme.property.id);
      expect(second.status).toBe(201);
      expect(second.body.id).toBe(first.body.id);

      const invoiceCount = await testPrisma.supplierInvoice.count({ where: { propertyId: scheme.property.id } });
      expect(invoiceCount).toBe(0);
    });

    it('rejects a bulk opening-position edit once the scheme is ACTIVE', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      await activateScheme(accessToken, scheme.property.id);

      const res = await bulkSetOpeningPositions(accessToken, scheme.property.id, [
        {
          expenseAccountId: scheme.expense.id,
          financialFundId: scheme.administrationFundId,
          amount: 100,
          asOfDate: '2026-09-30',
          referenceNote: 'Too late',
        },
      ]);
      expect(res.status).toBe(409);
    });
  });

  describe('payment recording + explicit allocation', () => {
    it('allocates across two invoices for the same supplier, reaching PART_PAID then PAID', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      await activateScheme(accessToken, scheme.property.id);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const invoice1 = await createInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'INV-2001',
        invoiceDate: '2026-11-01',
        dueDate: '2026-11-30',
        amount: 200,
        gstAmount: 0,
      });
      await approveInvoice(accessToken, scheme.property.id, invoice1.body.id);

      const invoice2 = await createInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'INV-2002',
        invoiceDate: '2026-11-02',
        dueDate: '2026-11-30',
        amount: 100,
        gstAmount: 0,
      });
      await approveInvoice(accessToken, scheme.property.id, invoice2.body.id);

      const payment = await recordPayment(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        amount: 250,
        paymentDate: '2026-11-15',
        paymentMethod: 'BANK_TRANSFER',
        allocations: [
          { supplierInvoiceId: invoice1.body.id, amount: 200 },
          { supplierInvoiceId: invoice2.body.id, amount: 50 },
        ],
      });
      expect(payment.status).toBe(201);
      expect(payment.body.appliedAmount).toBe('250.00');
      expect(payment.body.unappliedAmount).toBe('0.00');

      const inv1After = await request(app).get(`${ap(scheme.property.id)}/invoices/${invoice1.body.id}`).set(authHeader(accessToken));
      expect(inv1After.body.status).toBe('PAID');
      const inv2After = await request(app).get(`${ap(scheme.property.id)}/invoices/${invoice2.body.id}`).set(authHeader(accessToken));
      expect(inv2After.body.status).toBe('PART_PAID');
    });

    it('rejects cross-fund allocation', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      const activation = await activateFinancialSetup(accessToken, scheme.property.id);
      expect(activation.status).toBe(200);
      const otherFundId = (activation.body.funds as Array<{ id: string; fundType: string }>).find(
        (f) => f.fundType === 'CAPITAL_WORKS',
      )!.id;
      const cwCash = await createAccount(accessToken, scheme.property.id, { code: '111000', name: 'CW Bank Account', classification: 'ASSET' });
      await upsertPostingProfile(accessToken, scheme.property.id, { role: 'FUND_CASH', financialFundId: otherFundId, accountId: cwCash.id });
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const invoice = await createInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'INV-3001',
        invoiceDate: '2026-11-01',
        dueDate: '2026-11-30',
        amount: 100,
        gstAmount: 0,
      });
      await approveInvoice(accessToken, scheme.property.id, invoice.body.id);

      const payment = await recordPayment(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: otherFundId,
        amount: 100,
        paymentDate: '2026-11-15',
        paymentMethod: 'BANK_TRANSFER',
      });
      expect(payment.status).toBe(201);

      const allocation = await allocatePayment(accessToken, scheme.property.id, payment.body.id, {
        supplierInvoiceId: invoice.body.id,
        amount: 100,
      });
      expect(allocation.status).toBe(409);
    });

    it('rejects over-allocation beyond the invoice outstanding amount', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeReadyForAccountsPayable(accessToken);
      await activateScheme(accessToken, scheme.property.id);
      const supplier = await createSupplier(accessToken, scheme.property.id);

      const invoice = await createInvoice(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expense.id,
        invoiceNumber: 'INV-4001',
        invoiceDate: '2026-11-01',
        dueDate: '2026-11-30',
        amount: 100,
        gstAmount: 0,
      });
      await approveInvoice(accessToken, scheme.property.id, invoice.body.id);

      const payment = await recordPayment(accessToken, scheme.property.id, {
        supplierId: supplier.body.id,
        financialFundId: scheme.administrationFundId,
        amount: 100,
        paymentDate: '2026-11-15',
        paymentMethod: 'BANK_TRANSFER',
      });

      const allocation = await allocatePayment(accessToken, scheme.property.id, payment.body.id, {
        supplierInvoiceId: invoice.body.id,
        amount: 150,
      });
      expect(allocation.status).toBe(409);
    });
  });
});
