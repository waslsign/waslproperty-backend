import request from 'supertest';
import { Prisma } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B1 — ADR-035: dated scheme GST registration, valuation basis at
 * issuance, variation GST breakout and the one-time valuation correction.
 * Design doc §13 / contract §3 (B1). Storage is mocked; no email is sent.
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn().mockResolvedValue(undefined),
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import {
  commitmentFor,
  createApprovedInvoice,
  createSupplier,
  issue,
  roleToken,
  standardSetup,
} from '../helpers/m7-fixtures.js';
import { PurchaseCommitmentService } from '../../src/modules/financials/purchase-commitment.service.js';
import { GstRegistrationService } from '../../src/modules/financials/gst-registration.service.js';

const app = createApp();

const gstPath = (propertyId: string) => `/api/v1/properties/${propertyId}/financials/gst-registration`;
const declare = (token: string, propertyId: string, body: Record<string, unknown>) =>
  request(app).post(gstPath(propertyId)).set(authHeader(token)).send(body);
const registered = ({ accessToken, propertyId }: { accessToken: string; propertyId: string }) =>
  declare(accessToken, propertyId, { status: 'REGISTERED', effectiveFrom: '2026-07-01' }).then((res) => expect(res.status).toBe(201));
const BREAKOUT = { amountExclGst: '7272.73', gstAmount: '727.27' };

describe('M7 B1 — GST registration and valuation basis (ADR-035)', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('declares dated periods: closes the open period, refuses overlap and backdating behind a posted invoice, and records activity', async () => {
    const ctx = await standardSetup(app);
    const propertyId = ctx.property.id;

    const initial = await request(app).get(gstPath(propertyId)).set(authHeader(ctx.accessToken));
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({ currentStatus: 'NOT_DECLARED', periods: [] });

    const first = await declare(ctx.accessToken, propertyId, { status: 'REGISTERED', effectiveFrom: '2026-07-01', reason: 'ABN registered' });
    expect(first.status).toBe(201);
    expect(first.body.currentStatus).toBe('REGISTERED');

    const overlap = await declare(ctx.accessToken, propertyId, { status: 'NOT_REGISTERED', effectiveFrom: '2026-07-01' });
    expect(overlap.status).toBe(409);
    expect(overlap.body.error.code).toBe('GST_REGISTRATION_OVERLAP');

    const supplier = await createSupplier(app, ctx.accessToken, propertyId);
    await createApprovedInvoice(app, ctx.accessToken, propertyId, {
      supplierId: supplier.id,
      financialFundId: ctx.administrationFundId,
      expenseAccountId: ctx.expenseId,
      invoiceNumber: 'INV-1',
      invoiceDate: '2026-11-01',
      amount: 100,
      gstAmount: 10,
    });
    for (const effectiveFrom of ['2026-10-15', '2026-11-01']) {
      const backdated = await declare(ctx.accessToken, propertyId, { status: 'NOT_REGISTERED', effectiveFrom });
      expect(backdated.status).toBe(409);
      expect(backdated.body.error.code).toBe('GST_REGISTRATION_BACKDATED');
    }

    const second = await declare(ctx.accessToken, propertyId, { status: 'NOT_REGISTERED', effectiveFrom: '2026-11-02' });
    expect(second.status).toBe(201);
    expect(second.body.periods.map((p: { status: string; effectiveFrom: string; effectiveTo: string | null }) => [p.status, p.effectiveFrom, p.effectiveTo])).toEqual([
      ['REGISTERED', '2026-07-01', '2026-11-01'],
      ['NOT_REGISTERED', '2026-11-02', null],
    ]);
    expect(await testPrisma.activityEvent.count({ where: { propertyId, eventType: 'GST_REGISTRATION_DECLARED' } })).toBe(2);
  });

  it('gates the read on financials.view and the declaration on financials.approve', async () => {
    const ctx = await standardSetup(app);
    const lotOwner = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'OWNER');
    const facilityManager = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'FACILITY_MANAGER');
    expect((await request(app).get(gstPath(ctx.property.id)).set(authHeader(lotOwner))).status).toBe(200);
    expect((await request(app).get(gstPath(ctx.property.id)).set(authHeader(facilityManager))).status).toBe(403);
    expect((await declare(lotOwner, ctx.property.id, { status: 'REGISTERED', effectiveFrom: '2026-07-01' })).status).toBe(403);
    expect(await testPrisma.gstRegistrationPeriod.count()).toBe(0);
  });

  it('resolves the invoice GST treatment from the period covering the invoice date', async () => {
    const ctx = await standardSetup(app);
    await registered({ accessToken: ctx.accessToken, propertyId: ctx.property.id });
    expect((await declare(ctx.accessToken, ctx.property.id, { status: 'NOT_REGISTERED', effectiveFrom: '2026-11-01' })).status).toBe(201);
    const service = new GstRegistrationService(testPrisma);
    const invoice = { amount: new Prisma.Decimal('100.00'), totalAmount: new Prisma.Decimal('110.00') };
    const ten = new Prisma.Decimal('10');

    const before = await service.resolveGstTreatment(testPrisma, ctx.property.id, new Date('2026-10-31T00:00:00Z'), ten);
    expect([before.status, before.treatment, before.recognisedExpenseAmount(invoice).toFixed(2)]).toEqual(['REGISTERED', 'RECOVERABLE', '100.00']);
    const after = await service.resolveGstTreatment(testPrisma, ctx.property.id, new Date('2026-11-01T00:00:00Z'), ten);
    expect([after.status, after.treatment, after.recognisedExpenseAmount(invoice).toFixed(2)]).toEqual(['NOT_REGISTERED', 'NOT_RECOVERABLE', '110.00']);
    const noGst = await service.resolveGstTreatment(testPrisma, ctx.property.id, new Date('2026-11-01T00:00:00Z'), new Prisma.Decimal(0));
    expect(noGst.treatment).toBe('NO_GST');
    const undeclared = await service.resolveGstTreatment(testPrisma, ctx.property.id, new Date('2026-06-30T00:00:00Z'), ten);
    expect([undeclared.status, undeclared.treatment]).toEqual(['NOT_DECLARED', 'RECOVERABLE']);
  });

  it('values the commitment GST-exclusive at issuance on a registered scheme', async () => {
    const ctx = await standardSetup(app, { breakout: BREAKOUT, beforeWorkOrder: registered });
    const preview = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(ctx.accessToken));
    expect(preview.status).toBe(200);
    expect(preview.body.financialAllocation, JSON.stringify(preview.body)).toMatchObject({
      gstRegistrationStatus: 'REGISTERED',
      valuationBasis: 'GST_EXCLUSIVE',
      commitmentAmount: '7272.73',
      warnings: [],
    });

    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    const commitment = await commitmentFor(ctx.workOrderId);
    expect(commitment!.valuationBasis).toBe('GST_EXCLUSIVE');
    expect(commitment!.committedAmount.toFixed(2)).toBe('7272.73');
    expect(commitment!.events.map((e) => [e.eventType, e.amount.toFixed(2)])).toEqual([['CREATED', '7272.73']]);
  });

  it('refuses issuance on a registered scheme when the governing quote has no GST breakout (GST_BREAKOUT missing)', async () => {
    const ctx = await standardSetup(app, { beforeWorkOrder: registered });
    const preview = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(ctx.accessToken));
    expect(preview.body.financialAllocation.complete).toBe(false);
    expect(preview.body.financialAllocation.missing.map((m: { code: string }) => m.code)).toContain('GST_BREAKOUT');

    const res = await issue(app, ctx.accessToken, ctx.workOrderId);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('FINANCIAL_ALLOCATION_INCOMPLETE');
    expect(await testPrisma.purchaseCommitment.count({ where: { workOrderId: ctx.workOrderId } })).toBe(0);
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } })).status).toBe('READY');
  });

  it('keeps legacy GST-inclusive valuation, with a warning, when registration is not declared', async () => {
    const ctx = await standardSetup(app, { breakout: BREAKOUT });
    const preview = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(ctx.accessToken));
    expect(preview.body.financialAllocation).toMatchObject({
      gstRegistrationStatus: 'NOT_DECLARED',
      valuationBasis: 'GST_INCLUSIVE',
      commitmentAmount: '8000.00',
      warnings: [{ code: 'GST_REGISTRATION_NOT_DECLARED' }],
    });
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    const commitment = await commitmentFor(ctx.workOrderId);
    expect([commitment!.valuationBasis, commitment!.committedAmount.toFixed(2)]).toEqual(['GST_INCLUSIVE', '8000.00']);
  });

  it('requires a GST breakout on variations against a GST-exclusive commitment and adjusts by the ex-GST delta', async () => {
    const ctx = await standardSetup(app, { breakout: BREAKOUT, beforeWorkOrder: registered });
    const issued = await issue(app, ctx.accessToken, ctx.workOrderId);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const create = (body: Record<string, unknown>) =>
      request(app).post(`/api/v1/work-order-variations/work-order/${ctx.workOrderId}`).set(authHeader(ctx.accessToken)).send({ description: 'Extra relay', ...body });

    const noBreakout = await create({ amountDelta: 550 });
    expect(noBreakout.status).toBe(422);
    expect(noBreakout.body.error.code).toBe('VARIATION_GST_BREAKOUT_REQUIRED');
    expect((await create({ amountDelta: 550, amountDeltaExclGst: 500, gstAmountDelta: 49.99 })).status).toBe(422);

    const variation = await create({ amountDelta: 550, amountDeltaExclGst: 500, gstAmountDelta: 50 });
    expect(variation.status).toBe(201);
    expect([variation.body.amountDeltaExclGst, variation.body.gstAmountDelta]).toEqual(['500', '50']);
    expect((await request(app).post(`/api/v1/work-order-variations/${variation.body.id}/approve`).set(authHeader(ctx.accessToken))).status).toBe(200);

    const commitment = await commitmentFor(ctx.workOrderId);
    expect(commitment!.committedAmount.toFixed(2)).toBe('7772.73');
    expect(commitment!.events.at(-1)!.amount.toFixed(2)).toBe('500.00');
    const summary = await request(app).get(`/api/v1/work-order-variations/work-order/${ctx.workOrderId}/commercial-summary`).set(authHeader(ctx.accessToken));
    expect(summary.body).toMatchObject({ authorisedTotal: 8550, authorisedTotalExclGst: '7772.73', originalAmountExclGst: '7272.73' });
  });

  it('corrects a GST-inclusive commitment once, within [gross/1.1, gross], and only while unconsumed', async () => {
    const ctx = await standardSetup(app);
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    const commitment = (await commitmentFor(ctx.workOrderId))!;
    const service = new PurchaseCommitmentService(testPrisma);
    const auth = { userId: ctx.userId, organisationId: ctx.organisationId, orgRole: 'OWNER' as const };
    const correct = (value: string) =>
      testPrisma.$transaction((tx) =>
        service.correctValuationBasisWithinTransaction(tx, ctx.organisationId, auth, commitment.id, new Prisma.Decimal(value), 'Scheme is GST registered'),
      );

    await expect(correct('7272.71')).rejects.toMatchObject({ code: 'VALUATION_BASIS_CORRECTION_OUT_OF_RANGE', details: { minimum: '7272.72', maximum: '8000.00' } });
    await expect(correct('8000.01')).rejects.toMatchObject({ code: 'VALUATION_BASIS_CORRECTION_OUT_OF_RANGE' });
    const result = await correct('7272.73');
    expect(result.deltaAmount.toFixed(2)).toBe('-727.27');
    const after = (await commitmentFor(ctx.workOrderId))!;
    expect([after.valuationBasis, after.committedAmount.toFixed(2), after.status]).toEqual(['GST_EXCLUSIVE', '7272.73', 'OPEN']);
    expect(after.events.at(-1)).toMatchObject({ eventType: 'ADJUSTED', sourceType: 'VALUATION_BASIS_CORRECTION', sourceId: commitment.id });
    await expect(correct('7272.73')).rejects.toMatchObject({ code: 'VALUATION_BASIS_CORRECTION_NOT_POSSIBLE' });
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'PURCHASE_COMMITMENT_VALUATION_CORRECTED' } })).toBe(1);
  });

  it('refuses the valuation correction once an invoice has consumed the commitment', async () => {
    const ctx = await standardSetup(app);
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    const commitment = (await commitmentFor(ctx.workOrderId))!;
    const service = new PurchaseCommitmentService(testPrisma);
    const auth = { userId: ctx.userId, organisationId: ctx.organisationId, orgRole: 'OWNER' as const };
    await testPrisma.$transaction((tx) =>
      service.consumeForInvoiceWithinTransaction(tx, ctx.organisationId, commitment.id, new Prisma.Decimal('100.00'), 'invoice-x', ctx.userId),
    );
    await expect(
      testPrisma.$transaction((tx) =>
        service.correctValuationBasisWithinTransaction(tx, ctx.organisationId, auth, commitment.id, new Prisma.Decimal('7272.73'), 'late'),
      ),
    ).rejects.toMatchObject({ code: 'VALUATION_BASIS_CORRECTION_NOT_POSSIBLE' });
  });
});
