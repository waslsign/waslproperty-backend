import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3b — the client's mandatory financial acceptance scenario (client
 * §17, 25 steps) and the GST scenarios G1 / G3 / G4, with the exact figures
 * of maintenance-m7-architecture-design.md §25.1 / §25.2, driven through the
 * public API (storage mocked; email mocked by test/setup.ts).
 *
 * Budget line R&M 5000, Admin Fund, planned 50,000; existing actual 15,000
 * (an approved unlinked supplier invoice); unrelated commitment 10,000
 * (another issued work order on the same line) → available 25,000.
 * Approval policy: committee required at 5,000 or more.
 */

const storage = vi.hoisted(() => ({ objects: new Map<string, Buffer>() }));
vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn(async (key: string, bytes: Buffer) => {
    storage.objects.set(key, Buffer.from(bytes));
  }),
  getObjectBytes: vi.fn(async (key: string) => storage.objects.get(key) ?? Buffer.from('%PDF-1.4\n%%EOF\n')),
  deleteObjectBestEffort: vi.fn(async () => undefined),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { getOnboardingJobRunner } from '../../src/modules/onboarding/processing/onboarding-job-scheduler.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, residentAccessToken } from '../helpers/auth.js';
import {
  ap,
  buildReadyWorkOrder,
  commitmentFor,
  configurePolicy,
  createActiveScheme,
  createApprovedInvoice,
  createBudgetWithLine,
  createSupplier,
  issue,
  registerAuOrg,
  roleToken,
} from '../helpers/m7-fixtures.js';
import {
  TODAY,
  approve,
  approveAcknowledged,
  budgetLine,
  createInvoice,
  createInvoiceOk,
  declareGst,
  getMatch,
  invoiceSetup,
  journalsFor,
  money,
} from '../helpers/m7-invoice-fixtures.js';

const app = createApp();
const SUPPLIER_ABN = '51824753556';
const LONG = 60_000;

const COMMITTEE_POLICY = [
  { maxAmount: 4999.99, workflowMode: 'NONE', overBudgetRequiresCommittee: false },
  { maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1, overBudgetRequiresCommittee: false },
];

async function ok(res: request.Response, status: number) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res;
}

type Variant = 'NOT_REGISTERED' | 'REGISTERED';
interface Figures {
  quote: { gross: number; exclGst: string; gst: string };
  variation: { gross: number; exclGst: string; gst: string };
  invoice1: { amount: string; gst: string; gross: string };
  invoice2: { amount: string; gst: string; gross: string };
  unrelated: { gross: number; breakout?: { amountExclGst: string; gstAmount: string } };
}
const FIGURES: Record<Variant, Figures> = {
  // §25.1 — NOT_REGISTERED: GST_INCLUSIVE commitments; GST is expensed.
  NOT_REGISTERED: {
    quote: { gross: 8000, exclGst: '7272.73', gst: '727.27' },
    variation: { gross: 2000, exclGst: '1818.18', gst: '181.82' },
    invoice1: { amount: '3636.36', gst: '363.64', gross: '4000.00' },
    invoice2: { amount: '4545.45', gst: '454.55', gross: '5000.00' },
    unrelated: { gross: 10000 },
  },
  // §25.2 G1 — REGISTERED: GST_EXCLUSIVE commitments; GST is receivable.
  REGISTERED: {
    quote: { gross: 8800, exclGst: '8000.00', gst: '800.00' },
    variation: { gross: 2200, exclGst: '2000.00', gst: '200.00' },
    invoice1: { amount: '4000.00', gst: '400.00', gross: '4400.00' },
    invoice2: { amount: '5000.00', gst: '500.00', gross: '5500.00' },
    unrelated: { gross: 11000, breakout: { amountExclGst: '10000.00', gstAmount: '1000.00' } },
  },
};

/** Balance of an account over posted journal lines (debit − credit). */
async function accountBalance(accountId: string) {
  const lines = await testPrisma.journalLine.findMany({ where: { accountId } });
  return lines.reduce((s, l) => s.plus(l.debit).minus(l.credit), new (await import('@prisma/client')).Prisma.Decimal(0));
}

async function runScenario(variant: Variant) {
  const f = FIGURES[variant];
  const owner = await registerAuOrg(app);
  const auth = authHeader(owner.accessToken);
  const scheme = await createActiveScheme(app, owner.accessToken);
  const propertyId = scheme.property.id;
  const { lineId } = await createBudgetWithLine(app, owner.accessToken, propertyId, scheme.administrationFundId, scheme.expenseId, 50000);
  await declareGst(app, owner.accessToken, propertyId, variant);
  await configurePolicy(app, owner.accessToken);
  const ctx = { organisationId: owner.organisationId, property: { id: propertyId }, lineId };
  const allocation = { financialFundId: scheme.administrationFundId, financialBudgetLineId: lineId, expenseAccountId: scheme.expenseId };

  // Initial position: actual 15,000 (unlinked, no GST) + unrelated commitment 10,000.
  const other = await createSupplier(app, owner.accessToken, propertyId, 'Harbour Cleaning Pty Ltd');
  await createApprovedInvoice(app, owner.accessToken, propertyId, {
    supplierId: other.id,
    financialFundId: scheme.administrationFundId,
    expenseAccountId: scheme.expenseId,
    invoiceNumber: 'HC-1',
    invoiceDate: TODAY,
    amount: 15000,
    gstAmount: 0,
  });
  const unrelated = await buildReadyWorkOrder(app, owner.accessToken, propertyId, f.unrelated.gross, allocation, f.unrelated.breakout);
  await ok(await issue(app, owner.accessToken, unrelated.workOrderId), 200);
  let line = await budgetLine(ctx);
  expect([money(line.plannedAmount), money(line.actual), money(line.outstandingCommitments), money(line.available)]).toEqual([
    '50000.00',
    '15000.00',
    '10000.00',
    '25000.00',
  ]);

  await configurePolicy(app, owner.accessToken, COMMITTEE_POLICY);
  const member = await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(auth)
    .send({ email: `committee-${Math.random().toString(36).slice(2, 8)}@example.com`, firstName: 'Committee', lastName: 'Member', role: 'COMMITTEE_MEMBER' });
  expect(member.status, JSON.stringify(member.body)).toBe(201);
  const committeeToken = residentAccessToken(member.body.contact.userId, owner.organisationId, member.body.contactId);

  // --- Step 1: AUD 8,000 quotation approved by the mandatory committee ------
  const mr = (
    await ok(
      await request(app)
        .post('/api/v1/maintenance-requests')
        .set(auth)
        .send({ propertyId, title: 'Lift stuck on level 3', description: 'The lift relay has failed', category: 'STRUCTURAL', priority: 'HIGH' }),
      201,
    )
  ).body.id as string;
  await ok(await request(app).patch(`/api/v1/maintenance-requests/${mr}/financial-allocation`).set(auth).send(allocation), 200);
  const contractorId = (
    await ok(
      await request(app).post('/api/v1/contractors').set(auth).send({ name: 'Acme Lift Co', email: 'ops@acmelift.example', tradeTypes: ['STRUCTURAL'] }),
      201,
    )
  ).body.id as string;
  const workOrderId = (
    await ok(
      await request(app).post('/api/v1/work-orders').set(auth).send({ maintenanceRequestId: mr, title: 'Lift relay replacement', description: 'Replace the relay', priority: 'HIGH' }),
      201,
    )
  ).body.id as string;
  await ok(await request(app).patch(`/api/v1/work-orders/${workOrderId}/contractor`).set(auth).send({ contractorId }), 200);
  const quoteId = (await ok(await request(app).patch(`/api/v1/work-orders/${workOrderId}/cost`).set(auth).send({ estimatedCost: f.quote.gross }), 200)).body
    .quotes[0].id as string;
  await testPrisma.contractorQuote.update({ where: { id: quoteId }, data: { amountExclGst: f.quote.exclGst, gstAmount: f.quote.gst } });
  await ok(await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(auth).send({}), 200);
  await ok(await request(app).patch(`/api/v1/quotes/${quoteId}/workflow-mode`).set(auth).send({ workflowMode: 'APPROVAL_ONLY' }), 200);
  const quoteAfterSubmit = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
  expect((quoteAfterSubmit.approvalPolicySnapshot as { committeeApprovalRequired?: boolean }).committeeApprovalRequired).toBe(true);
  expect((await request(app).post(`/api/v1/quotes/${quoteId}/approve`).set(auth)).status).toBe(409); // single-actor refused
  const committeeRequest = await ok(
    await request(app).post(`/api/v1/maintenance-requests/${mr}/committee-approval-requests`).set(auth).send({ scopeDescription: 'Replace the failed lift relay.' }),
    201,
  );
  const decision = await ok(
    await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequest.body.id}/decide`)
      .set(authHeader(committeeToken))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId }),
    201,
  );
  expect(decision.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'QUOTE_APPROVED' });

  // --- Step 2: approval alone creates no commitment ---------------------------
  expect(await commitmentFor(workOrderId)).toBeNull();
  line = await budgetLine(ctx);
  expect(money(line.available)).toBe('25000.00');

  // --- Steps 3–4: issue → commitment 8,000 on the scheme's basis; available 17,000
  const wo = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } });
  if (wo.status !== 'READY') await ok(await request(app).patch(`/api/v1/work-orders/${workOrderId}/status`).set(auth).send({ status: 'READY' }), 200);
  await ok(await issue(app, owner.accessToken, workOrderId), 200);
  let commitment = (await commitmentFor(workOrderId))!;
  expect(money(commitment.committedAmount)).toBe('8000.00');
  expect(commitment.valuationBasis).toBe(variant === 'REGISTERED' ? 'GST_EXCLUSIVE' : 'GST_INCLUSIVE');
  line = await budgetLine(ctx);
  expect(money(line.available)).toBe('17000.00');

  // --- Steps 5–6: authorise a 2,000 variation (committee band) -----------------
  const variation = await ok(
    await request(app)
      .post(`/api/v1/work-order-variations/work-order/${workOrderId}`)
      .set(auth)
      .send({ description: 'Replace the door operator as well', amountDelta: f.variation.gross, amountDeltaExclGst: f.variation.exclGst, gstAmountDelta: f.variation.gst }),
    201,
  );
  await ok(await request(app).patch(`/api/v1/work-order-variations/${variation.body.id}/workflow-mode`).set(auth).send({ workflowMode: 'APPROVAL_ONLY' }), 200);
  const varCommittee = await ok(
    await request(app)
      .post(`/api/v1/work-order-variations/${variation.body.id}/committee-approval-requests`)
      .set(auth)
      .send({ scopeDescription: 'Door operator replacement.' }),
    201,
  );
  const varDecision = await ok(
    await request(app)
      .post(`/api/v1/committee/approval-requests/${varCommittee.body.id}/decide`)
      .set(authHeader(committeeToken))
      .send({ decisionType: 'APPROVE_VARIATION', approvedVariationId: variation.body.id }),
    201,
  );
  expect(varDecision.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'VARIATION_APPROVED' });
  // The revised formal work order (v2) is generated by its durable job.
  await getOnboardingJobRunner().runOnce();
  expect((await testPrisma.workOrderIssuanceDocument.findFirstOrThrow({ where: { workOrderId, version: 2 } })).status).toBe('GENERATED');
  const invoicesSection = await ok(await request(app).get(`/api/v1/work-orders/${workOrderId}/invoices`).set(auth), 200);
  expect(invoicesSection.body.summary.authorisedTotal).toEqual({
    gross: money(f.quote.gross + f.variation.gross),
    basis: '10000.00',
  });
  commitment = (await commitmentFor(workOrderId))!;
  expect(money(commitment.committedAmount)).toBe('10000.00');
  line = await budgetLine(ctx);
  expect(money(line.available)).toBe('15000.00');

  // --- Step 7: progress + completion evidence (completion submitted) ----------
  await ok(await request(app).post(`/api/v1/work-orders/${workOrderId}/progress-updates`).set(auth).send({ notes: 'Relay ordered; site isolated.' }), 201);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const presign = await ok(
    await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/attachments/presign`)
      .set(auth)
      .send({ kind: 'COMPLETION_PHOTO', fileName: 'after.png', contentType: 'image/png', fileSize: png.length }),
    200,
  );
  storage.objects.set(presign.body.storageKey, png);
  const photo = await ok(
    await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/attachments`)
      .set(auth)
      .send({ kind: 'COMPLETION_PHOTO', storageKey: presign.body.storageKey, fileName: 'after.png', contentType: 'image/png', fileSize: png.length }),
    201,
  );
  const completionReport = await ok(
    await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/completion/submissions`)
      .set(auth)
      .send({ notes: 'Relay and door operator replaced; lift tested.', completedOn: TODAY, attachmentIds: [photo.body.id] }),
    201,
  );
  const completion = await ok(await request(app).get(`/api/v1/work-orders/${workOrderId}/completion`).set(auth), 200);
  expect(completion.body.operationalStage).toBe('COMPLETION_SUBMITTED');

  // Contractor → supplier (existing supplier workflow, explicit link).
  const supplier = await createSupplier(app, owner.accessToken, propertyId, 'Acme Lift Pty Ltd');
  await testPrisma.supplier.update({ where: { id: supplier.id }, data: { legalIdentityType: 'ABN', legalIdentityValue: SUPPLIER_ABN } });
  await ok(
    await request(app).post(`${ap(propertyId)}/contractor-supplier-links`).set(auth).send({ contractorId, supplierId: supplier.id }),
    201,
  );
  const invoiceCtx = { property: { id: propertyId }, accessToken: owner.accessToken, supplierId: supplier.id, administrationFundId: scheme.administrationFundId };
  const pay = async (invoiceId: string, amount: string) =>
    ok(
      await request(app)
        .post(`${ap(propertyId)}/payments`)
        .set(auth)
        .send({ supplierId: supplier.id, financialFundId: scheme.administrationFundId, amount, paymentDate: TODAY, paymentMethod: 'BANK_TRANSFER', allocations: [{ supplierInvoiceId: invoiceId, amount }] }),
      201,
    );
  const status = async () => (await ok(await request(app).get(`/api/v1/work-orders/${workOrderId}/financial-status`).set(auth), 200)).body;

  const uploadInvoiceDocument = async (name: string) => {
    const bytes = Buffer.from(`%PDF-1.4\n% ${name}\n%%EOF\n`);
    const pre = await ok(
      await request(app)
        .post(`/api/v1/work-orders/${workOrderId}/attachments/presign`)
        .set(auth)
        .send({ kind: 'SUPPLIER_INVOICE', fileName: `${name}.pdf`, contentType: 'application/pdf', fileSize: bytes.length }),
      200,
    );
    storage.objects.set(pre.body.storageKey, bytes);
    return (
      await ok(
        await request(app)
          .post(`/api/v1/work-orders/${workOrderId}/attachments`)
          .set(auth)
          .send({ kind: 'SUPPLIER_INVOICE', storageKey: pre.body.storageKey, fileName: `${name}.pdf`, contentType: 'application/pdf', fileSize: bytes.length }),
        201,
      )
    ).body.id as string;
  };

  // --- Steps 8–9: receive + match a 4,000 progressive invoice ------------------
  const inv1 = await createInvoiceOk(app, owner.accessToken, workOrderId, {
    amount: f.invoice1.amount,
    gstAmount: f.invoice1.gst,
    invoiceKind: 'PROGRESS',
    invoiceDocumentId: await uploadInvoiceDocument('acme-inv-1'),
  });
  expect(inv1.invoice.totalAmount).toBe(f.invoice1.gross);
  const match1 = await ok(await getMatch(app, owner.accessToken, workOrderId, inv1.invoice.id), 200);
  expect(match1.body.status, JSON.stringify(match1.body.findings)).toBe('MATCHED');
  expect(match1.body.basisAmount).toBe('4000.00');
  expect(await journalsFor(inv1.invoice.id)).toHaveLength(0);
  line = await budgetLine(ctx);
  expect([money(line.actual), money(line.outstandingCommitments)]).toEqual(['15000.00', '20000.00']);
  expect((await commitmentFor(workOrderId))!.events.filter((e) => e.eventType === 'CONSUMED')).toHaveLength(0);
  expect((await status()).financialStage).toBe('INVOICE_REVIEW');

  // --- Steps 10–13: approve ----------------------------------------------------
  await ok(await approve(app, owner.accessToken, workOrderId, inv1.invoice.id, {}, `approve-${inv1.invoice.id}`), 201);
  const [journal1] = await journalsFor(inv1.invoice.id);
  const lineFor = (accountId: string) => journal1!.lines.find((l) => l.accountId === accountId);
  expect(money(lineFor(scheme.expenseId)!.debit)).toBe('4000.00');
  expect(money(lineFor(scheme.accountsPayableId)!.credit)).toBe(f.invoice1.gross);
  if (variant === 'REGISTERED') expect(money(lineFor(scheme.gstReceivableId)!.debit)).toBe('400.00');
  else expect(lineFor(scheme.gstReceivableId)).toBeUndefined();
  line = await budgetLine(ctx);
  expect([money(line.actual), money(line.outstandingCommitments), money(line.available)]).toEqual(['19000.00', '16000.00', '15000.00']);
  const approvedInvoice1 = await testPrisma.supplierInvoice.findUniqueOrThrow({ where: { id: inv1.invoice.id } });
  expect(money(approvedInvoice1.recognisedExpenseAmount!)).toBe('4000.00');
  expect(approvedInvoice1.gstTreatment).toBe(variant === 'REGISTERED' ? 'RECOVERABLE' : 'NOT_RECOVERABLE');
  expect(money((await commitmentFor(workOrderId))!.consumedAmount)).toBe('4000.00');
  expect(money((await accountBalance(scheme.accountsPayableId)).negated())).toBe(money(15000 + Number(f.invoice1.gross)));
  expect((await status()).financialStage).toBe('OUTSTANDING_OBLIGATIONS');

  // --- Steps 14–15: pay the first invoice ------------------------------------
  await pay(inv1.invoice.id, f.invoice1.gross);
  line = await budgetLine(ctx);
  expect([money(line.actual), money(line.available)]).toEqual(['19000.00', '15000.00']);
  expect(money((await accountBalance(scheme.accountsPayableId)).negated())).toBe('15000.00');
  expect(await status()).toMatchObject({ paymentStatus: 'FULLY_PAID', financialStage: 'AWAITING_INVOICES' });

  // --- Steps 16–19: accept completion; final 5,000 invoice; approve -----------
  const accepted = await ok(
    await request(app).post(`/api/v1/work-orders/${workOrderId}/completion/accept`).set(auth).send({ submissionId: completionReport.body.id }),
    200,
  );
  expect(accepted.body.workOrder.status).toBe('COMPLETED');
  expect((await commitmentFor(workOrderId))!.status).toBe('OPEN'); // COMPLETED releases nothing
  const inv2 = await createInvoiceOk(app, owner.accessToken, workOrderId, {
    amount: f.invoice2.amount,
    gstAmount: f.invoice2.gst,
    invoiceKind: 'FINAL',
    invoiceDocumentId: await uploadInvoiceDocument('acme-inv-2'),
  });
  expect(inv2.invoice.totalAmount).toBe(f.invoice2.gross);
  await ok(await approveAcknowledged(app, owner.accessToken, workOrderId, inv2.invoice.id, `approve-${inv2.invoice.id}`), 201);
  line = await budgetLine(ctx);
  expect([money(line.actual), money(line.outstandingCommitments), money(line.available)]).toEqual(['24000.00', '11000.00', '15000.00']);
  if (variant === 'REGISTERED') expect(money(await accountBalance(scheme.gstReceivableId))).toBe('900.00');
  else expect(money(await accountBalance(scheme.gstReceivableId))).toBe('0.00');

  // --- Steps 20–22: confirm no further obligations and release the unused 1,000
  const readiness = await ok(await request(app).get(`/api/v1/work-orders/${workOrderId}/financial-closeout`).set(auth), 200);
  expect(readiness.body).toMatchObject({ canClose: true, releasableAmount: '1000.00' });
  const closeout = await ok(
    await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/financial-closeout`)
      .set(auth)
      .send({ noFurtherObligationsConfirmed: true, noFurtherInvoicesExpected: true, expectedReleaseAmount: '1000.00' }),
    201,
  );
  expect(closeout.body.closeout.releasedAmount).toBe('1000.00');
  line = await budgetLine(ctx);
  expect([money(line.actual), money(line.outstandingCommitments), money(line.available)]).toEqual(['24000.00', '10000.00', '16000.00']);
  commitment = (await commitmentFor(workOrderId))!;
  expect(commitment.status).toBe('CLOSED');
  expect(await status()).toMatchObject({ paymentStatus: 'PARTIALLY_PAID', financialStage: 'PARTIALLY_PAID', totals: { paid: f.invoice1.gross } });

  // --- Steps 23–24: pay the final invoice → operationally complete, paid, closed
  await pay(inv2.invoice.id, f.invoice2.gross);
  const final = await status();
  expect(final).toMatchObject({ workOrderStatus: 'COMPLETED', paymentStatus: 'FULLY_PAID', financialStage: 'FINANCIALLY_CLOSED', financiallyClosed: true });
  expect(final.commitment).toMatchObject({ committed: '10000.00', consumed: '9000.00', released: '1000.00', outstanding: '0.00', status: 'CLOSED' });
  line = await budgetLine(ctx);
  expect([money(line.actual), money(line.outstandingCommitments), money(line.available)]).toEqual(['24000.00', '10000.00', '16000.00']);
  expect(money((await accountBalance(scheme.accountsPayableId)).negated())).toBe('15000.00');

  return { owner, workOrderId, propertyId, committeeToken, mr, scheme };
}

describe('M7 B3b — mandatory financial acceptance scenario (client §17, design §25)', () => {
  beforeEach(async () => {
    await resetDb();
    storage.objects.clear();
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('main §17 scenario (NOT_REGISTERED scheme, GST expensed): 25 steps with exact budget figures and a complete audit history', async () => {
    const { owner, workOrderId, propertyId, committeeToken } = await runScenario('NOT_REGISTERED');

    // --- Step 25: the complete history -----------------------------------------
    const history = await ok(await request(app).get(`/api/v1/work-orders/${workOrderId}/history`).set(authHeader(owner.accessToken)), 200);
    const entries = history.body.entries as Array<{ kind: string; eventType: string | null; title: string; refs: { entityType: string } }>;
    const types = new Set(entries.map((e) => e.eventType));
    for (const t of [
      'MAINTENANCE_REQUEST_CREATED',
      'COMMITTEE_APPROVAL_REQUESTED',
      'COMMITTEE_APPROVAL_RESOLVED',
      'WORK_ORDER_ISSUED',
      'WORK_ORDER_PROGRESS_RECORDED',
      'WORK_ORDER_COMPLETION_SUBMITTED',
      'WORK_ORDER_COMPLETION_ACCEPTED',
      'WORK_ORDER_INVOICE_RECEIVED',
      'WORK_ORDER_INVOICE_MATCH_EVALUATED',
      'WORK_ORDER_INVOICE_APPROVED',
      'WORK_ORDER_FINANCIAL_CLOSEOUT',
      'PURCHASE_COMMITMENT_RELEASED',
      'CONSUMED',
      'RELEASED',
    ]) {
      expect(types.has(t), `history has ${t}`).toBe(true);
    }
    expect(entries.some((e) => e.eventType?.startsWith('QUOTE_'))).toBe(true);
    expect(entries.some((e) => e.eventType?.startsWith('WORK_ORDER_VARIATION') || e.refs.entityType === 'WorkOrderVariation')).toBe(true);
    const kinds = (k: string) => entries.filter((e) => e.kind === k);
    expect(kinds('LEDGER')).toHaveLength(2);
    expect(kinds('PAYMENT')).toHaveLength(2);
    expect(kinds('DOCUMENT').some((e) => e.refs.entityType === 'WorkOrderIssuanceDocument')).toBe(true);
    expect(kinds('DOCUMENT').some((e) => e.refs.entityType === 'WorkOrderAttachment')).toBe(true);
    const sorted = [...entries].map((e) => (e as unknown as { at: string }).at);
    expect(sorted).toEqual([...sorted].sort());

    // Committee members see the operational history only; a lot owner none.
    const committeeView = await ok(await request(app).get(`/api/v1/work-orders/${workOrderId}/history`).set(authHeader(committeeToken)), 200);
    const cEntries = committeeView.body.entries as Array<{ kind: string; eventType: string | null; description: string | null }>;
    expect(cEntries.some((e) => ['LEDGER', 'PAYMENT', 'COMMITMENT_EVENT'].includes(e.kind))).toBe(false);
    expect(cEntries.some((e) => e.eventType?.startsWith('WORK_ORDER_INVOICE_') || e.eventType?.startsWith('PURCHASE_COMMITMENT_') || e.eventType === 'WORK_ORDER_FINANCIAL_CLOSEOUT')).toBe(false);
    expect(cEntries.every((e) => e.description === null)).toBe(true);
    const lotOwner = await roleToken(app, owner.accessToken, owner.organisationId, propertyId, 'OWNER');
    expect((await request(app).get(`/api/v1/work-orders/${workOrderId}/history`).set(authHeader(lotOwner))).status).toBe(403);
  }, LONG);

  it('G1 — REGISTERED scheme: commitment and actual on the ex-GST basis, GST receivable 900, AP settles gross', async () => {
    await runScenario('REGISTERED');
  }, LONG);

  it('G3 — basis mismatch: NOT_DECLARED commitment 11,000 → declare REGISTERED → blocked → audited correction to 10,000 → approval consumes 4,000', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NONE', amount: 11000, breakout: { amountExclGst: '10000.00', gstAmount: '1000.00' } });
    let commitment = (await commitmentFor(ctx.workOrderId))!;
    expect([money(commitment.committedAmount), commitment.valuationBasis]).toEqual(['11000.00', 'GST_INCLUSIVE']);
    await declareGst(app, ctx.accessToken, ctx.property.id, 'REGISTERED');

    const inv = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '4000.00', gstAmount: '400.00' });
    const blocked = await getMatch(app, ctx.accessToken, ctx.workOrderId, inv.invoice.id);
    expect(blocked.body.findings.map((x: { code: string }) => x.code)).toContain('COMMITMENT_VALUATION_BASIS_MISMATCH');
    expect((await approve(app, ctx.accessToken, ctx.workOrderId, inv.invoice.id, {}, 'g3-blocked')).body.error.code).toBe('INVOICE_MATCH_BLOCKED');

    const correctionPath = `/api/v1/work-orders/${ctx.workOrderId}/commitment/valuation-basis-correction`;
    const outOfRange = await request(app).post(correctionPath).set(authHeader(ctx.accessToken)).send({ authorisedTotalExclGst: '9999.00', reason: 'Scheme is GST registered' });
    expect(outOfRange.status).toBe(422);
    const corrected = await request(app).post(correctionPath).set(authHeader(ctx.accessToken)).send({ authorisedTotalExclGst: '10000.00', reason: 'Scheme is GST registered' });
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);
    commitment = (await commitmentFor(ctx.workOrderId))!;
    expect([money(commitment.committedAmount), commitment.valuationBasis]).toEqual(['10000.00', 'GST_EXCLUSIVE']);
    const adjustment = commitment.events.find((e) => e.sourceType === 'VALUATION_BASIS_CORRECTION')!;
    expect([adjustment.eventType, money(adjustment.amount)]).toEqual(['ADJUSTED', '-1000.00']);

    const approved = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, inv.invoice.id, 'g3-approve');
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    commitment = (await commitmentFor(ctx.workOrderId))!;
    expect(money(commitment.consumedAmount)).toBe('4000.00');
    const again = await request(app).post(correctionPath).set(authHeader(ctx.accessToken)).send({ authorisedTotalExclGst: '10000.00', reason: 'Scheme is GST registered' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('VALUATION_BASIS_CORRECTION_NOT_POSSIBLE');
  });

  it('G4 — NOT_DECLARED: linked GST invoice blocked, GST-0 linked invoice expensed in full, unlinked GST invoice posts GST receivable as before', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NONE', amount: 10000 });
    const withGst = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '4000.00', gstAmount: '400.00' });
    const blocked = await getMatch(app, ctx.accessToken, ctx.workOrderId, withGst.invoice.id);
    expect(blocked.body.status).toBe('BLOCKED');
    expect(blocked.body.findings.map((x: { code: string }) => x.code)).toContain('GST_REGISTRATION_NOT_DECLARED');
    const refused = await approve(app, ctx.accessToken, ctx.workOrderId, withGst.invoice.id, {}, 'g4-blocked');
    expect([refused.status, refused.body.error.code]).toEqual([409, 'INVOICE_MATCH_BLOCKED']);
    expect(await journalsFor(withGst.invoice.id)).toHaveLength(0);

    const noGst = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '3000.00', gstAmount: '0' });
    expect((await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, noGst.invoice.id, 'g4-approve')).status).toBe(201);
    const [journal] = await journalsFor(noGst.invoice.id);
    expect(money(journal!.lines.find((l) => l.accountId === ctx.expenseId)!.debit)).toBe('3000.00');
    expect(journal!.lines.find((l) => l.accountId === ctx.gstReceivableId)).toBeUndefined();
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('3000.00');

    // Unlinked generic invoice: unchanged legacy treatment (GST receivable).
    const unlinked = await createApprovedInvoice(app, ctx.accessToken, ctx.property.id, {
      supplierId: ctx.supplierId,
      financialFundId: ctx.administrationFundId,
      expenseAccountId: ctx.expenseId,
      invoiceNumber: 'GEN-400',
      invoiceDate: TODAY,
      amount: 1000,
      gstAmount: 100,
    });
    const [generic] = await journalsFor(unlinked.id);
    expect(money(generic!.lines.find((l) => l.accountId === ctx.gstReceivableId)!.debit)).toBe('100.00');
    expect(money(generic!.lines.find((l) => l.accountId === ctx.expenseId)!.debit)).toBe('1000.00');
    // A linked invoice with GST was never an option to approve; the work order
    // invoice-entry path still refuses a duplicate of that number.
    const dup = await createInvoice(app, ctx.accessToken, ctx.workOrderId, { invoiceNumber: 'GEN-400', amount: '10' });
    expect(dup.status).toBe(409);
  });
});
