import request from 'supertest';
import type { Express } from 'express';
import { expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { testPrisma } from './db.js';
import { authHeader } from './auth.js';
import { ap, cancel, commitmentFor, createSupplier, issue, standardSetup } from './m7-fixtures.js';
import { BudgetAvailabilityService } from '../../src/modules/financials/budget-availability.service.js';

/**
 * M7 B3a — invoice fixtures on top of m7-fixtures.ts: an ISSUED work order
 * on a scheme whose GST registration is declared (or not), with the
 * contractor linked to a supplier. Callers mock storage themselves.
 */

export const TODAY = new Date().toISOString().slice(0, 10);
export type GstSetup = 'REGISTERED' | 'NOT_REGISTERED' | 'NONE';

export function gstPath(propertyId: string) {
  return `/api/v1/properties/${propertyId}/financials/gst-registration`;
}

export async function declareGst(app: Express, token: string, propertyId: string, status: 'REGISTERED' | 'NOT_REGISTERED', effectiveFrom = '2026-07-01') {
  const res = await request(app).post(gstPath(propertyId)).set(authHeader(token)).send({ status, effectiveFrom, reason: 'Scheme GST position' });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}

export async function invoiceSetup(
  app: Express,
  options: {
    gst?: GstSetup;
    amount?: number;
    breakout?: { amountExclGst: string; gstAmount: string };
    plannedAmount?: number;
    issue?: boolean;
    supplierAbn?: string;
  } = {},
) {
  const gst = options.gst ?? 'NOT_REGISTERED';
  const ctx = await standardSetup(app, {
    amount: options.amount ?? 10000,
    breakout: options.breakout,
    plannedAmount: options.plannedAmount,
    beforeWorkOrder: async ({ accessToken, propertyId }) => {
      if (gst !== 'NONE') await declareGst(app, accessToken, propertyId, gst);
    },
  });
  if (options.issue !== false) {
    const issued = await issue(app, ctx.accessToken, ctx.workOrderId);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
  }
  const supplier = await createSupplier(app, ctx.accessToken, ctx.property.id, `Acme Lift Pty Ltd ${Math.random().toString(36).slice(2, 6)}`);
  if (options.supplierAbn !== undefined) {
    await testPrisma.supplier.update({ where: { id: supplier.id }, data: { legalIdentityType: 'ABN', legalIdentityValue: options.supplierAbn } });
  }
  const link = await request(app)
    .post(`${ap(ctx.property.id)}/contractor-supplier-links`)
    .set(authHeader(ctx.accessToken))
    .send({ contractorId: ctx.contractorId, supplierId: supplier.id });
  expect(link.status, JSON.stringify(link.body)).toBe(201);
  return { ...ctx, supplierId: supplier.id, linkId: link.body.id as string };
}

export type InvoiceCtx = Awaited<ReturnType<typeof invoiceSetup>>;

export function woInvoices(workOrderId: string) {
  return `/api/v1/work-orders/${workOrderId}/invoices`;
}

let counter = 0;
export function invoiceNumber(prefix = 'INV') {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

export function createInvoice(app: Express, token: string, workOrderId: string, body: Record<string, unknown>) {
  return request(app)
    .post(woInvoices(workOrderId))
    .set(authHeader(token))
    .send({ invoiceNumber: invoiceNumber(), invoiceDate: TODAY, dueDate: TODAY, gstAmount: '0', invoiceKind: 'PROGRESS', ...body });
}

export async function createInvoiceOk(app: Express, token: string, workOrderId: string, body: Record<string, unknown>) {
  const res = await createInvoice(app, token, workOrderId, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { invoice: { id: string; invoiceNumber: string; totalAmount: string }; match: { id: string }; evaluation: { status: string; findings: Array<{ code: string; severity: string }> } };
}

export function getMatch(app: Express, token: string, workOrderId: string, invoiceId: string) {
  return request(app).get(`${woInvoices(workOrderId)}/${invoiceId}/match`).set(authHeader(token));
}

export function approve(app: Express, token: string, workOrderId: string, invoiceId: string, body: Record<string, unknown> = {}, key?: string) {
  const req = request(app).post(`${woInvoices(workOrderId)}/${invoiceId}/approve`).set(authHeader(token));
  if (key) req.set('Idempotency-Key', key);
  return req.send(body);
}

/** Approves acknowledging every WARNING the fresh evaluation shows. */
export async function approveAcknowledged(app: Express, token: string, workOrderId: string, invoiceId: string, key?: string) {
  const match = await getMatch(app, token, workOrderId, invoiceId);
  expect(match.status, JSON.stringify(match.body)).toBe(200);
  const codes = (match.body.findings as Array<{ code: string; severity: string }>).filter((f) => f.severity === 'WARNING').map((f) => f.code);
  return approve(app, token, workOrderId, invoiceId, { acknowledgedWarningCodes: codes }, key);
}

export function reverse(app: Express, token: string, workOrderId: string, invoiceId: string, reason = 'Supplier credited the invoice in full') {
  return request(app).post(`${woInvoices(workOrderId)}/${invoiceId}/reverse`).set(authHeader(token)).send({ reason });
}

export async function budgetLine(ctx: { organisationId: string; property: { id: string }; lineId: string }) {
  const availability = await new BudgetAvailabilityService(testPrisma).computeForBudgetLine(ctx.organisationId, ctx.property.id, ctx.lineId);
  if ('noApprovedBudget' in availability) throw new Error('no budget');
  return availability;
}

export async function journalsFor(invoiceId: string) {
  return testPrisma.journalEntry.findMany({ where: { sourceType: 'SUPPLIER_INVOICE', sourceId: invoiceId }, include: { lines: true } });
}

export async function consumptionEvents(workOrderId: string) {
  const commitment = await commitmentFor(workOrderId);
  return (commitment?.events ?? []).filter((e) => e.eventType === 'CONSUMED');
}

export function money(value: Prisma.Decimal | string | number) {
  return new Prisma.Decimal(value).toFixed(2);
}

/** Cancels with `retained` retained as work performed (the rest released). */
export async function cancelRetaining(app: Express, token: string, workOrderId: string, retained: string) {
  const res = await cancel(app, token, workOrderId, {
    reason: 'Owner withdrew the job',
    obligationAssessment: { workPerformedAmount: retained, cancellationChargesAmount: '0', materialsAmount: '0', otherObligationsAmount: '0' },
  });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res;
}

export async function pay(app: Express, ctx: InvoiceCtx, invoiceId: string, amount: string) {
  const res = await request(app)
    .post(`${ap(ctx.property.id)}/payments`)
    .set(authHeader(ctx.accessToken))
    .send({
      supplierId: ctx.supplierId,
      financialFundId: ctx.administrationFundId,
      amount,
      paymentDate: TODAY,
      paymentMethod: 'BANK_TRANSFER',
      allocations: [{ supplierInvoiceId: invoiceId, amount }],
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; allocations: Array<{ id: string }> };
}
