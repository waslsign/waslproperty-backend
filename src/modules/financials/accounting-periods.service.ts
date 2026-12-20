import type { AccountingPeriodStatus, Prisma, PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { formatDateOnly, parseDateOnly } from '../../lib/dateOnly.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { recordActivity } from '../activity/activity.js';
import type {
  CloseAccountingPeriodInput,
  CreateAccountingPeriodInput,
  ReopenAccountingPeriodInput,
} from './accounting-periods.schemas.js';

export interface SuggestedAccountingPeriodView {
  /** Null only when the scheme's financial year isn't fully known yet
   * (Financial Setup hasn't recorded both dates) — nothing to suggest. */
  startDate: string | null;
  endDate: string | null;
  /**
   * NOT_ENOUGH_INFO — financial year start/end not both recorded yet.
   * MISSING — no period covers this range; confirming will open one.
   * OPEN — an exact-match period already exists and is open; nothing to do.
   * CLOSED — an exact-match period exists but is closed; never
   *   auto-reopened — a human must use the real reopen action, with its
   *   required reason, if that's genuinely intended.
   * CONFLICT — an existing period overlaps this range without matching it
   *   exactly (e.g. a finer-grained monthly calendar, or a mismatched
   *   migration) — flagged for the reviewer, never silently resolved.
   */
  status: 'NOT_ENOUGH_INFO' | 'MISSING' | 'OPEN' | 'CLOSED' | 'CONFLICT';
  existingPeriodId: string | null;
  conflictDetail: string | null;
}

export interface AccountingPeriodView {
  id: string;
  publicReference: string;
  startDate: string;
  endDate: string;
  status: AccountingPeriodStatus;
  closedByUserId: string | null;
  closedAt: string | null;
  reopenedByUserId: string | null;
  reopenedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * M16.2.2 — Accounting Periods. Posting is only ever allowed into an OPEN
 * period (see LedgerPostingService.post); this service owns the period
 * calendar itself. Non-overlap is validated here, under the same
 * FinancialConfiguration row lock FinancialBudgetsService.activate already
 * uses — not a DB exclusion constraint (no btree_gist dependency
 * introduced) — see AccountingPeriod's own doc comment for why that's an
 * acceptable, deliberate simplification: every mutation to this property's
 * period calendar serializes through the same lock.
 */
export class AccountingPeriodsService {
  constructor(private readonly prisma: PrismaClient) {}

  private async getOwnedProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, organisationId },
    });
    if (!property) {
      throw new NotFoundError('Property not found');
    }
    return property;
  }

  private async getConfiguration(client: PrismaClient | Prisma.TransactionClient, propertyId: string) {
    const configuration = await client.financialConfiguration.findUnique({ where: { propertyId } });
    if (!configuration) {
      throw new ConflictError(
        'Start financial setup for this property before managing accounting periods.',
      );
    }
    return configuration;
  }

  private async getOwnedPeriod(
    client: PrismaClient | Prisma.TransactionClient,
    organisationId: string,
    propertyId: string,
    periodId: string,
  ) {
    const period = await client.accountingPeriod.findFirst({
      where: { id: periodId, organisationId, propertyId },
    });
    if (!period) {
      throw new NotFoundError('Accounting period not found');
    }
    return period;
  }

  async list(organisationId: string, propertyId: string): Promise<AccountingPeriodView[]> {
    await this.getOwnedProperty(organisationId, propertyId);
    const periods = await this.prisma.accountingPeriod.findMany({
      where: { organisationId, propertyId },
      orderBy: { startDate: 'desc' },
    });
    return periods.map(toView);
  }

  /** Finds the OPEN period (if any) covering a given effective date — the
   * lookup LedgerPostingService uses to resolve where a posting lands.
   * Returns null rather than throwing; the caller decides what a missing
   * period means (reject the posting). */
  async findCoveringPeriod(
    client: PrismaClient | Prisma.TransactionClient,
    propertyId: string,
    effectiveDate: Date,
  ) {
    return client.accountingPeriod.findFirst({
      where: { propertyId, startDate: { lte: effectiveDate }, endDate: { gte: effectiveDate } },
    });
  }

  async create(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: CreateAccountingPeriodInput,
  ): Promise<AccountingPeriodView> {
    await this.getOwnedProperty(organisationId, propertyId);

    return this.prisma.$transaction(async (tx) => {
      const configuration = await this.getConfiguration(tx, propertyId);
      await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;
      return this.createInTransaction(tx, organisationId, actorUserId, propertyId, configuration.id, input);
    });
  }

  /** The actual creation logic, factored out of create() so
   * confirmSuggested() can reuse it (same overlap validation, same
   * activity record) inside its OWN already-locked transaction — calling
   * create() itself would open a second, independent transaction rather
   * than genuinely joining the first. Callers are responsible for having
   * already taken the FinancialConfiguration row lock. */
  private async createInTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    financialConfigurationId: string,
    input: CreateAccountingPeriodInput,
  ): Promise<AccountingPeriodView> {
    const start = parseDateOnly(input.startDate);
    const end = parseDateOnly(input.endDate);
    if (end.getTime() <= start.getTime()) {
      throw new ValidationError('endDate must be after startDate.');
    }

    const existing = await tx.accountingPeriod.findMany({
      where: { propertyId },
      select: { startDate: true, endDate: true },
    });
    for (const period of existing) {
      const overlaps =
        start.getTime() <= period.endDate.getTime() && period.startDate.getTime() <= end.getTime();
      if (overlaps) {
        throw new ConflictError(
          `This period overlaps with an existing accounting period (${formatDateOnly(period.startDate)} – ${formatDateOnly(period.endDate)}).`,
        );
      }
    }

    const period = await withPublicReference('PER', (publicReference) =>
      tx.accountingPeriod.create({
        data: {
          publicReference,
          organisationId,
          propertyId,
          financialConfigurationId,
          startDate: start,
          endDate: end,
        },
      }),
    );

    await recordActivity(tx, {
      organisationId,
      propertyId,
      actorUserId,
      eventType: 'FINANCIAL_PERIOD_OPENED',
      entityType: 'AccountingPeriod',
      entityId: period.id,
      title: `Accounting period opened: ${formatDateOnly(start)} – ${formatDateOnly(end)}`,
    });

    return toView(period);
  }

  /**
   * Computes the one accounting period Financial Setup should suggest —
   * spanning the scheme's own financial year (financialYearStartDate–
   * financialYearEndDate, never a guessed or default calendar), which by
   * construction covers both the migration cutover date and the fund-
   * opening-equity date (both always fall within the financial year).
   * Pure read — never creates or modifies anything.
   */
  async suggestForFinancialYear(
    organisationId: string,
    propertyId: string,
  ): Promise<SuggestedAccountingPeriodView> {
    await this.getOwnedProperty(organisationId, propertyId);
    const configuration = await this.getConfiguration(this.prisma, propertyId);

    if (!configuration.financialYearStartDate || !configuration.financialYearEndDate) {
      return { startDate: null, endDate: null, status: 'NOT_ENOUGH_INFO', existingPeriodId: null, conflictDetail: null };
    }

    return this.computeSuggestion(
      propertyId,
      configuration.financialYearStartDate,
      configuration.financialYearEndDate,
    );
  }

  private async computeSuggestion(
    propertyId: string,
    start: Date,
    end: Date,
  ): Promise<SuggestedAccountingPeriodView> {
    const startDate = formatDateOnly(start);
    const endDate = formatDateOnly(end);

    const existing = await this.prisma.accountingPeriod.findMany({
      where: { propertyId },
      select: { id: true, startDate: true, endDate: true, status: true },
    });

    const exact = existing.find(
      (p) => p.startDate.getTime() === start.getTime() && p.endDate.getTime() === end.getTime(),
    );
    if (exact) {
      return {
        startDate,
        endDate,
        status: exact.status === 'CLOSED' ? 'CLOSED' : 'OPEN',
        existingPeriodId: exact.id,
        conflictDetail: null,
      };
    }

    const overlapping = existing.find(
      (p) => start.getTime() <= p.endDate.getTime() && p.startDate.getTime() <= end.getTime(),
    );
    if (overlapping) {
      return {
        startDate,
        endDate,
        status: 'CONFLICT',
        existingPeriodId: overlapping.id,
        conflictDetail:
          `An existing accounting period (${formatDateOnly(overlapping.startDate)} – ` +
          `${formatDateOnly(overlapping.endDate)}) overlaps this range without matching it exactly — ` +
          'resolve manually (adjust or remove it) before activating.',
      };
    }

    return { startDate, endDate, status: 'MISSING', existingPeriodId: null, conflictDetail: null };
  }

  /**
   * Reviewer-triggered confirmation of the suggested period (never called
   * automatically by posting or activation — see this file's own ADR-034
   * doc comment history for why an earlier, eager version of this broke
   * the core ledger test suite). Idempotent: an exact-match period that's
   * already OPEN is returned as-is, so confirming twice (or resuming
   * onboarding) is always safe. CLOSED or CONFLICT are never silently
   * resolved — confirming then is rejected, directing the reviewer to the
   * real reopen action (with its required reason) or to adjust the
   * conflicting period directly instead.
   */
  async confirmSuggested(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
  ): Promise<AccountingPeriodView> {
    await this.getOwnedProperty(organisationId, propertyId);

    return this.prisma.$transaction(async (tx) => {
      const configuration = await this.getConfiguration(tx, propertyId);
      await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;

      if (!configuration.financialYearStartDate || !configuration.financialYearEndDate) {
        throw new ConflictError(
          'Record the scheme’s financial year start and end dates before confirming its accounting period.',
        );
      }

      const suggestion = await this.computeSuggestion(
        propertyId,
        configuration.financialYearStartDate,
        configuration.financialYearEndDate,
      );

      if (suggestion.status === 'OPEN' && suggestion.existingPeriodId) {
        const period = await tx.accountingPeriod.findUniqueOrThrow({
          where: { id: suggestion.existingPeriodId },
        });
        return toView(period);
      }
      if (suggestion.status === 'CLOSED') {
        throw new ConflictError(
          'The matching accounting period already exists but is closed — reopen it explicitly ' +
            '(with a reason) if that is genuinely intended, rather than confirming this suggestion.',
        );
      }
      if (suggestion.status === 'CONFLICT') {
        throw new ConflictError(
          suggestion.conflictDetail ?? 'This suggested period conflicts with an existing one.',
        );
      }

      // MISSING — safe to open, reusing create()'s own overlap check and
      // activity record inside this transaction's existing row lock.
      return this.createInTransaction(tx, organisationId, actorUserId, propertyId, configuration.id, {
        startDate: suggestion.startDate as string,
        endDate: suggestion.endDate as string,
      });
    });
  }

  /** financials.approve only — see the capability's own doc comment.
   * Idempotent for an already-closed period. Closing does not itself
   * check for unposted/unreconciled items in M16.2.2 (no sub-ledger
   * producers exist yet to check); that checklist item is explicitly
   * deferred to M16.4/M16.5, which will extend this method rather than
   * replace it. */
  async close(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    periodId: string,
    input: CloseAccountingPeriodInput,
  ): Promise<AccountingPeriodView> {
    await this.getOwnedProperty(organisationId, propertyId);

    return this.prisma.$transaction(async (tx) => {
      const configuration = await this.getConfiguration(tx, propertyId);
      await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;

      const period = await this.getOwnedPeriod(tx, organisationId, propertyId, periodId);
      if (period.status === 'CLOSED') {
        return toView(period);
      }

      const updated = await tx.accountingPeriod.update({
        where: { id: period.id },
        data: { status: 'CLOSED', closedByUserId: actorUserId, closedAt: new Date() },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'FINANCIAL_PERIOD_CLOSED',
        entityType: 'AccountingPeriod',
        entityId: period.id,
        title: `Accounting period closed: ${formatDateOnly(period.startDate)} – ${formatDateOnly(period.endDate)}`,
        description: input.reason ?? null,
      });

      return toView(updated);
    });
  }

  /** financials.approve only. A separate, equally-audited action from
   * close — never an automatic undo. Requires a reason (unlike close,
   * which doesn't) since reopening a closed period is the more
   * consequential of the two. */
  async reopen(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    periodId: string,
    input: ReopenAccountingPeriodInput,
  ): Promise<AccountingPeriodView> {
    await this.getOwnedProperty(organisationId, propertyId);

    return this.prisma.$transaction(async (tx) => {
      const configuration = await this.getConfiguration(tx, propertyId);
      await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;

      const period = await this.getOwnedPeriod(tx, organisationId, propertyId, periodId);
      if (period.status !== 'CLOSED') {
        throw new ConflictError('Only a closed period can be reopened.');
      }

      const updated = await tx.accountingPeriod.update({
        where: { id: period.id },
        data: { status: 'OPEN', reopenedByUserId: actorUserId, reopenedAt: new Date() },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'FINANCIAL_PERIOD_REOPENED',
        entityType: 'AccountingPeriod',
        entityId: period.id,
        title: `Accounting period reopened: ${formatDateOnly(period.startDate)} – ${formatDateOnly(period.endDate)}`,
        description: input.reason,
      });

      return toView(updated);
    });
  }
}

function toView(period: {
  id: string;
  publicReference: string;
  startDate: Date;
  endDate: Date;
  status: AccountingPeriodStatus;
  closedByUserId: string | null;
  closedAt: Date | null;
  reopenedByUserId: string | null;
  reopenedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): AccountingPeriodView {
  return {
    id: period.id,
    publicReference: period.publicReference,
    startDate: formatDateOnly(period.startDate),
    endDate: formatDateOnly(period.endDate),
    status: period.status,
    closedByUserId: period.closedByUserId,
    closedAt: period.closedAt ? period.closedAt.toISOString() : null,
    reopenedByUserId: period.reopenedByUserId,
    reopenedAt: period.reopenedAt ? period.reopenedAt.toISOString() : null,
    createdAt: period.createdAt.toISOString(),
    updatedAt: period.updatedAt.toISOString(),
  };
}
