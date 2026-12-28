import {
  Prisma,
  type GstRegistrationPeriod,
  type GstRegistrationStatus,
  type PrismaClient,
  type SupplierInvoiceGstTreatment,
} from '@prisma/client';
import { ConflictError, GovernanceErrorCode, NotFoundError } from '../../errors/AppError.js';
import { formatDateOnly, parseDateOnly } from '../../lib/dateOnly.js';
import { recordActivity } from '../activity/activity.js';
import type { DeclareGstRegistrationInput } from './gst-registration.schemas.js';

/**
 * M7 — ADR-035 §2/§3: dated, insert-only scheme GST registration.
 *
 * The status on a date is the period covering it, or NOT_DECLARED when no
 * period covers it (every pre-M7 property — legacy posting is unchanged for
 * unlinked invoices). Periods never overlap: `declare` runs under the
 * property's financial_configurations row lock, closes the open period at
 * effectiveFrom − 1 day and inserts the new one. A period may never start
 * on or before the invoice date of any approved (or later) invoice, so
 * history is never reinterpreted.
 */

export type ResolvedGstStatus = GstRegistrationStatus | 'NOT_DECLARED';

type Client = PrismaClient | Prisma.TransactionClient;

export interface GstRegistrationPeriodView {
  id: string;
  status: GstRegistrationStatus;
  effectiveFrom: string;
  effectiveTo: string | null;
  reason: string | null;
  recordedByUserId: string;
  createdAt: string;
}

export interface GstRegistrationView {
  /** The status today (UTC calendar date). */
  currentStatus: ResolvedGstStatus;
  /** Oldest first. */
  periods: GstRegistrationPeriodView[];
}

export interface ResolvedGstTreatment {
  status: ResolvedGstStatus;
  treatment: SupplierInvoiceGstTreatment;
  /** ADR-035 §3 — the amount the approval debits to the expense account
   * (= the budget-basis amount): `amount` (ex-GST) when RECOVERABLE, else
   * `totalAmount`. */
  recognisedExpenseAmount: (invoice: { amount: Prisma.Decimal; totalAmount: Prisma.Decimal }) => Prisma.Decimal;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function toView(period: GstRegistrationPeriod): GstRegistrationPeriodView {
  return {
    id: period.id,
    status: period.status,
    effectiveFrom: formatDateOnly(period.effectiveFrom),
    effectiveTo: period.effectiveTo ? formatDateOnly(period.effectiveTo) : null,
    reason: period.reason,
    recordedByUserId: period.recordedByUserId,
    createdAt: period.createdAt.toISOString(),
  };
}

function todayDateOnly(): Date {
  return parseDateOnly(new Date().toISOString().slice(0, 10));
}

/** Invoice statuses that have been posted (approved or later) — a GST
 * period may never start on/before one of their invoice dates. */
const POSTED_INVOICE_STATUSES = ['APPROVED', 'PART_PAID', 'PAID', 'REVERSED'] as const;

/** The scheme's GST status on `date` (a calendar date; time ignored) —
 * standalone so read-only helpers can call it with any client. */
export async function resolveGstStatus(client: Client, propertyId: string, date: Date): Promise<ResolvedGstStatus> {
  const day = parseDateOnly(formatDateOnly(date));
  const period = await client.gstRegistrationPeriod.findFirst({
    where: {
      propertyId,
      effectiveFrom: { lte: day },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }],
    },
    orderBy: { effectiveFrom: 'desc' },
  });
  return period ? period.status : 'NOT_DECLARED';
}

export class GstRegistrationService {
  constructor(private readonly prisma: PrismaClient) {}

  /** The scheme's GST status on `date` (a calendar date; time ignored). */
  async resolveGstStatus(client: Client, propertyId: string, date: Date): Promise<ResolvedGstStatus> {
    return resolveGstStatus(client, propertyId, date);
  }

  /**
   * ADR-035 §3 posting matrix. GST = 0 → NO_GST; REGISTERED → RECOVERABLE;
   * NOT_REGISTERED → NOT_RECOVERABLE; NOT_DECLARED with GST → RECOVERABLE
   * (unchanged legacy posting — callers that consume a commitment must
   * block this case themselves: GST_REGISTRATION_NOT_DECLARED).
   */
  async resolveGstTreatment(
    client: Client,
    propertyId: string,
    invoiceDate: Date,
    gstAmount: Prisma.Decimal,
  ): Promise<ResolvedGstTreatment> {
    const status = await this.resolveGstStatus(client, propertyId, invoiceDate);
    let treatment: SupplierInvoiceGstTreatment;
    if (gstAmount.isZero()) treatment = 'NO_GST';
    else if (status === 'NOT_REGISTERED') treatment = 'NOT_RECOVERABLE';
    else treatment = 'RECOVERABLE';
    return {
      status,
      treatment,
      recognisedExpenseAmount: (invoice) => (treatment === 'RECOVERABLE' ? invoice.amount : invoice.totalAmount),
    };
  }

  private async getOwnedProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({ where: { id: propertyId, organisationId } });
    if (!property) throw new NotFoundError('Property not found');
    return property;
  }

  async get(organisationId: string, propertyId: string): Promise<GstRegistrationView> {
    await this.getOwnedProperty(organisationId, propertyId);
    const periods = await this.prisma.gstRegistrationPeriod.findMany({
      where: { organisationId, propertyId },
      orderBy: { effectiveFrom: 'asc' },
    });
    return {
      currentStatus: await this.resolveGstStatus(this.prisma, propertyId, todayDateOnly()),
      periods: periods.map(toView),
    };
  }

  async declare(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: DeclareGstRegistrationInput,
  ): Promise<GstRegistrationView> {
    await this.getOwnedProperty(organisationId, propertyId);
    const effectiveFrom = parseDateOnly(input.effectiveFrom);

    await this.prisma.$transaction(async (tx) => {
      const configuration = await tx.financialConfiguration.findUnique({
        where: { propertyId },
        select: { id: true },
      });
      if (!configuration) {
        throw new ConflictError('Start financial setup for this property before declaring its GST registration.');
      }
      // Canonical lock order (design §7.1): financial_configurations only.
      await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;

      const latestPosted = await tx.supplierInvoice.findFirst({
        where: { propertyId, source: 'CREATED', status: { in: [...POSTED_INVOICE_STATUSES] } },
        orderBy: { invoiceDate: 'desc' },
        select: { invoiceDate: true },
      });
      if (latestPosted && effectiveFrom.getTime() <= latestPosted.invoiceDate.getTime()) {
        throw new ConflictError(
          `GST registration cannot start on or before ${formatDateOnly(latestPosted.invoiceDate)} — an approved supplier invoice is dated then, and its accounting must not be reinterpreted.`,
          { latestApprovedInvoiceDate: formatDateOnly(latestPosted.invoiceDate) },
          GovernanceErrorCode.GST_REGISTRATION_BACKDATED,
        );
      }

      const open = await tx.gstRegistrationPeriod.findFirst({
        where: { propertyId, effectiveTo: null },
        orderBy: { effectiveFrom: 'desc' },
      });
      const latestStart = await tx.gstRegistrationPeriod.findFirst({
        where: { propertyId },
        orderBy: { effectiveFrom: 'desc' },
        select: { effectiveFrom: true },
      });
      if (latestStart && effectiveFrom.getTime() <= latestStart.effectiveFrom.getTime()) {
        throw new ConflictError(
          `A GST registration period already starts on ${formatDateOnly(latestStart.effectiveFrom)} — a new period must start after it.`,
          { currentPeriodStart: formatDateOnly(latestStart.effectiveFrom) },
          GovernanceErrorCode.GST_REGISTRATION_OVERLAP,
        );
      }

      if (open) {
        await tx.gstRegistrationPeriod.update({
          where: { id: open.id },
          data: { effectiveTo: new Date(effectiveFrom.getTime() - ONE_DAY_MS) },
        });
      }
      const period = await tx.gstRegistrationPeriod.create({
        data: {
          organisationId,
          propertyId,
          financialConfigurationId: configuration.id,
          status: input.status,
          effectiveFrom,
          reason: input.reason ?? null,
          recordedByUserId: actorUserId,
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'GST_REGISTRATION_DECLARED',
        entityType: 'GstRegistrationPeriod',
        entityId: period.id,
        title: `GST registration declared: ${input.status === 'REGISTERED' ? 'registered' : 'not registered'} from ${input.effectiveFrom}`,
        description: input.reason ?? undefined,
      });
    });

    return this.get(organisationId, propertyId);
  }
}
