import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { formatDateOnly } from '../../lib/dateOnly.js';
import { LedgerPostingService, type JournalEntryView } from './ledger-posting.service.js';
import { PostingProfileService } from './posting-profile.service.js';
import type { GenerateOpeningJournalInput } from './ledger.schemas.js';

/**
 * M16.2.2 — the one-time transition from M16.1's immutable opening
 * snapshots (FinancialOpeningBalance, LotOpeningPosition) into a posted
 * ledger journal. Per ADR-018 (D8) and the M16.2.2 brief's "no fabricated
 * opening-balance allocations" safeguard:
 *
 * - M16.1 snapshots are NEVER rewritten — this service only reads them.
 * - LotOpeningPosition has no fund dimension, so the caller must supply an
 *   explicit, exact fund split for every recorded lot's amountOwing/
 *   creditBalance. A lot left unresolved, or a split that doesn't sum
 *   exactly to the recorded amounts, blocks the whole generation (422) —
 *   never defaulted, never partially posted.
 * - Idempotent via LedgerPostingService's own exactly-once mechanism
 *   (sourceType "OPENING_BALANCE", sourceId = financialConfigurationId):
 *   calling generate() again after a successful post is a no-op that
 *   returns the existing journal, never a duplicate opening position.
 *
 * Each (fund cash, lot receivable, lot credit) movement is posted against
 * OPENING_BALANCE_EQUITY tagged with THAT SAME fund on both lines, so the
 * journal balances per-fund automatically without needing the cross-fund
 * exception — see LedgerPostingService's own doc comment.
 */
export class OpeningJournalService {
  private readonly posting: LedgerPostingService;
  private readonly profiles: PostingProfileService;

  constructor(private readonly prisma: PrismaClient) {
    this.posting = new LedgerPostingService(prisma);
    this.profiles = new PostingProfileService(prisma);
  }

  /** Shared precondition check — property exists, financial setup is ACTIVE. */
  private async loadActiveProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, organisationId },
    });
    if (!property) {
      throw new NotFoundError('Property not found');
    }

    const configuration = await this.prisma.financialConfiguration.findUnique({
      where: { propertyId },
    });
    if (!configuration) {
      throw new ConflictError('Start financial setup for this property before generating its opening journal.');
    }
    if (configuration.status !== 'ACTIVE') {
      throw new ConflictError(
        'Financial management must be ACTIVE (opening position reconciled and activated) before generating the opening journal.',
      );
    }
    return { property, configuration };
  }

  /** Shared effectiveDate fallback — an explicit date wins; otherwise the
   * configuration's cutoverDate; otherwise a validation error. */
  private resolveEffectiveDate(
    configuration: { cutoverDate: Date | null },
    explicit: string | undefined,
  ): string {
    const effectiveDate = explicit ?? (configuration.cutoverDate ? formatDateOnly(configuration.cutoverDate) : undefined);
    if (!effectiveDate) {
      throw new ValidationError('No cutoverDate is recorded on this property and no effectiveDate was supplied.');
    }
    return effectiveDate;
  }

  async generate(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: GenerateOpeningJournalInput,
  ): Promise<JournalEntryView[]> {
    const { property, configuration } = await this.loadActiveProperty(organisationId, propertyId);

    const lotEffectiveDate = this.resolveEffectiveDate(configuration, input.effectiveDate);
    // Defaults to lotEffectiveDate — a scheme with no financial-year-start/
    // cutover gap posts one combined journal exactly as before. Only a
    // genuinely distinct date splits fund equity into its own journal.
    const fundEffectiveDate = input.fundOpeningEffectiveDate ?? lotEffectiveDate;

    const [openingBalances, lotPositions] = await Promise.all([
      this.prisma.financialOpeningBalance.findMany({
        where: { propertyId },
        include: { fund: true },
      }),
      this.prisma.lotOpeningPosition.findMany({ where: { propertyId } }),
    ]);

    // --- Explicit, exact fund-split validation — never fabricated. ---
    const splitBySpace = new Map(input.lotFundSplits.map((s) => [s.spaceId, s]));
    const unresolvedLots: string[] = [];
    const mismatchedLots: { spaceId: string; reason: string }[] = [];

    for (const position of lotPositions) {
      // position.amountOwing/creditBalance are already Prisma.Decimal (read
      // straight from the immutable M16.1 snapshot) — compared exactly,
      // never via a float tolerance band (the "no arbitrary floating-point
      // monetary calculations" safeguard applies to this validation just
      // as much as to the posting itself).
      const owing = position.amountOwing;
      const credit = position.creditBalance;
      if (owing.isZero() && credit.isZero()) continue; // nothing to allocate for this lot

      const split = splitBySpace.get(position.spaceId);
      if (!split) {
        unresolvedLots.push(position.spaceId);
        continue;
      }
      const sumOwing = split.allocations.reduce(
        (sum, a) => sum.plus(a.amountOwing),
        new Prisma.Decimal(0),
      );
      const sumCredit = split.allocations.reduce(
        (sum, a) => sum.plus(a.creditBalance),
        new Prisma.Decimal(0),
      );
      if (!sumOwing.equals(owing)) {
        mismatchedLots.push({
          spaceId: position.spaceId,
          reason: `allocated amountOwing (${sumOwing.toFixed(2)}) does not equal the recorded amount (${owing.toFixed(2)})`,
        });
      }
      if (!sumCredit.equals(credit)) {
        mismatchedLots.push({
          spaceId: position.spaceId,
          reason: `allocated creditBalance (${sumCredit.toFixed(2)}) does not equal the recorded amount (${credit.toFixed(2)})`,
        });
      }
    }

    if (unresolvedLots.length > 0 || mismatchedLots.length > 0) {
      throw new ValidationError(
        'Every lot with a nonzero opening position needs an exact fund-split allocation before the opening journal can be generated.',
        { unresolvedLots, mismatchedLots },
      );
    }

    // --- Resolve posting-profile accounts. ---
    const fundCashRoleFor = (fundId: string) =>
      this.profiles.resolve(this.prisma, propertyId, 'FUND_CASH', fundId);
    const lotReceivableRoleFor = (fundId: string) =>
      this.profiles.resolve(this.prisma, propertyId, 'LOT_LEVY_RECEIVABLE', fundId);
    const unappliedCashRoleFor = (fundId: string) =>
      this.profiles.resolve(this.prisma, propertyId, 'UNAPPLIED_CASH', fundId);
    const equityRoleFor = (fundId: string) =>
      this.profiles.resolve(this.prisma, propertyId, 'OPENING_BALANCE_EQUITY', fundId);

    type Line = {
      accountId: string;
      financialFundId: string;
      debit: number;
      credit: number;
      lineNarration?: string;
    };
    const fundLines: Line[] = [];
    const lotLines: Line[] = [];

    for (const balance of openingBalances) {
      const amount = Number(balance.amount);
      if (amount === 0) continue;
      const [cashAccountId, equityAccountId] = await Promise.all([
        fundCashRoleFor(balance.financialFundId),
        equityRoleFor(balance.financialFundId),
      ]);
      // ADR-033 — a fund's opening balance can be negative (genuinely
      // overdrawn at cutover). The ledger itself only ever stores
      // non-negative debit/credit magnitudes (journalLineInputSchema's own
      // invariant), so a negative amount flips which side each account is
      // posted to rather than ever posting a negative number into either
      // column: an overdrawn fund credits cash and debits equity (reducing
      // accumulated surplus), the mirror image of the normal case.
      const magnitude = Math.abs(amount);
      fundLines.push({
        accountId: cashAccountId,
        financialFundId: balance.financialFundId,
        debit: amount > 0 ? magnitude : 0,
        credit: amount < 0 ? magnitude : 0,
        lineNarration: `Opening cash balance — ${balance.fund.name}`,
      });
      fundLines.push({
        accountId: equityAccountId,
        financialFundId: balance.financialFundId,
        debit: amount < 0 ? magnitude : 0,
        credit: amount > 0 ? magnitude : 0,
        lineNarration: `Opening cash balance — ${balance.fund.name}`,
      });
    }

    for (const position of lotPositions) {
      const split = splitBySpace.get(position.spaceId);
      if (!split) continue;
      for (const allocation of split.allocations) {
        if (allocation.amountOwing > 0) {
          const [receivableAccountId, equityAccountId] = await Promise.all([
            lotReceivableRoleFor(allocation.financialFundId),
            equityRoleFor(allocation.financialFundId),
          ]);
          lotLines.push({
            accountId: receivableAccountId,
            financialFundId: allocation.financialFundId,
            debit: allocation.amountOwing,
            credit: 0,
            lineNarration: `Opening lot receivable — space ${position.spaceId}`,
          });
          lotLines.push({
            accountId: equityAccountId,
            financialFundId: allocation.financialFundId,
            debit: 0,
            credit: allocation.amountOwing,
            lineNarration: `Opening lot receivable — space ${position.spaceId}`,
          });
        }
        if (allocation.creditBalance > 0) {
          const [unappliedAccountId, equityAccountId] = await Promise.all([
            unappliedCashRoleFor(allocation.financialFundId),
            equityRoleFor(allocation.financialFundId),
          ]);
          lotLines.push({
            accountId: equityAccountId,
            financialFundId: allocation.financialFundId,
            debit: allocation.creditBalance,
            credit: 0,
            lineNarration: `Opening lot credit balance — space ${position.spaceId}`,
          });
          lotLines.push({
            accountId: unappliedAccountId,
            financialFundId: allocation.financialFundId,
            debit: 0,
            credit: allocation.creditBalance,
            lineNarration: `Opening lot credit balance — space ${position.spaceId}`,
          });
        }
      }
    }

    if (fundLines.length === 0 && lotLines.length === 0) {
      throw new ValidationError('There is no nonzero opening balance or lot position to post.');
    }

    const journals: JournalEntryView[] = [];

    if (fundEffectiveDate === lotEffectiveDate) {
      // Default case — one combined journal, exactly as before this split
      // was introduced, under the original 'OPENING_BALANCE' key.
      const lines = [...fundLines, ...lotLines];
      if (lines.length > 0) {
        journals.push(
          await this.posting.post(organisationId, actorUserId, propertyId, {
            effectiveDate: lotEffectiveDate,
            currencyCode: configuration.currencyCode ?? undefined,
            sourceType: 'OPENING_BALANCE',
            sourceId: configuration.id,
            sourceEventVersion: 1,
            narration: `Opening balance journal — ${property.name}`,
            lines,
          }),
        );
      }
    } else {
      // A genuinely distinct financial-year-start date — fund equity posts
      // as its own journal, under its own idempotency key, so it can never
      // collide with (or be mistaken for) the lot-receivable journal below.
      if (fundLines.length > 0) {
        journals.push(
          await this.posting.post(organisationId, actorUserId, propertyId, {
            effectiveDate: fundEffectiveDate,
            currencyCode: configuration.currencyCode ?? undefined,
            sourceType: 'OPENING_BALANCE_FUNDS',
            sourceId: configuration.id,
            sourceEventVersion: 1,
            narration: `Opening fund equity journal — ${property.name}`,
            lines: fundLines,
          }),
        );
      }
      if (lotLines.length > 0) {
        journals.push(
          await this.posting.post(organisationId, actorUserId, propertyId, {
            effectiveDate: lotEffectiveDate,
            currencyCode: configuration.currencyCode ?? undefined,
            sourceType: 'OPENING_BALANCE',
            sourceId: configuration.id,
            sourceEventVersion: 1,
            narration: `Opening balance journal — ${property.name}`,
            lines: lotLines,
          }),
        );
      }
    }

    return journals;
  }

  /**
   * M16.8+ — the AP-side opening bridge (ADR-031). Reads ONLY aggregate/
   * lump SupplierOpeningPosition rows (invoiceLevel: false) — a migrated
   * invoice with known invoice-level detail already posted its own
   * Dr OPENING_BALANCE_EQUITY / Cr ACCOUNTS_PAYABLE journal individually at
   * creation (SupplierInvoiceService.createMigrated), so this method never
   * re-posts those. Uses its own sourceType ('AP_OPENING_BALANCE'), so
   * re-running it is independently idempotent and never collides with (or
   * re-triggers) generate()'s own 'OPENING_BALANCE' journal.
   */
  async generateSupplierOpeningJournal(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: { effectiveDate?: string },
  ): Promise<JournalEntryView> {
    const { property, configuration } = await this.loadActiveProperty(organisationId, propertyId);
    const effectiveDate = this.resolveEffectiveDate(configuration, input.effectiveDate);

    const positions = await this.prisma.supplierOpeningPosition.findMany({
      where: { propertyId, invoiceLevel: false },
    });

    const lines: { accountId: string; financialFundId: string; debit: number; credit: number; lineNarration?: string }[] = [];

    for (const position of positions) {
      const amount = Number(position.amount);
      if (amount === 0) continue;
      const [equityAccountId, payableAccountId] = await Promise.all([
        this.profiles.resolve(this.prisma, propertyId, 'OPENING_BALANCE_EQUITY', position.financialFundId),
        this.profiles.resolve(this.prisma, propertyId, 'ACCOUNTS_PAYABLE', position.financialFundId),
      ]);
      lines.push({
        accountId: equityAccountId,
        financialFundId: position.financialFundId,
        debit: amount,
        credit: 0,
        lineNarration: `Opening supplier payable — ${position.referenceNote}`,
      });
      lines.push({
        accountId: payableAccountId,
        financialFundId: position.financialFundId,
        debit: 0,
        credit: amount,
        lineNarration: `Opening supplier payable — ${position.referenceNote}`,
      });
    }

    if (lines.length === 0) {
      throw new ValidationError('There is no nonzero aggregate supplier opening position to post.');
    }

    return this.posting.post(organisationId, actorUserId, propertyId, {
      effectiveDate,
      currencyCode: configuration.currencyCode ?? undefined,
      sourceType: 'AP_OPENING_BALANCE',
      sourceId: configuration.id,
      sourceEventVersion: 1,
      narration: `Supplier opening balance journal — ${property.name}`,
      lines,
    });
  }

  /**
   * Phase 4B — the pre-cutover current-financial-year activity summary
   * (migrating a mid-year scheme: the period between the financial-year
   * start and the migration cutoverDate is known only as a per-fund total,
   * not as individual transactions, so it is carried forward as ONE
   * summary journal rather than fabricated transaction-level detail).
   * Reads MigratedPeriodSummaryLine rows the operator explicitly entered —
   * never infers or defaults a figure. Each fund's lines are balanced by an
   * automatic OPENING_BALANCE_EQUITY counter-entry for that same fund (the
   * same double-entry mechanic generate() already applies to its own
   * fund/lot lines — not a new kind of invented data, just the other side
   * of an amount the operator already supplied). Own sourceType
   * ('MIGRATED_PERIOD_SUMMARY'), independently idempotent, never collides
   * with generate()'s or generateSupplierOpeningJournal()'s own keys.
   */
  async generateMigratedPeriodSummaryJournal(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: { effectiveDate?: string },
  ): Promise<JournalEntryView> {
    const { property, configuration } = await this.loadActiveProperty(organisationId, propertyId);
    const effectiveDate = this.resolveEffectiveDate(configuration, input.effectiveDate);

    const rows = await this.prisma.migratedPeriodSummaryLine.findMany({ where: { propertyId } });

    const lines: { accountId: string; financialFundId: string; debit: number; credit: number; lineNarration?: string }[] = [];
    const netByFund = new Map<string, number>(); // credit(income) - debit(expense), per fund

    for (const row of rows) {
      const amount = Number(row.amount);
      if (amount === 0) continue;
      const net = netByFund.get(row.financialFundId) ?? 0;

      if (row.lineType === 'LEVY_INCOME') {
        const accountId = await this.profiles.resolve(this.prisma, propertyId, 'LEVY_INCOME', row.financialFundId);
        lines.push({
          accountId,
          financialFundId: row.financialFundId,
          debit: 0,
          credit: amount,
          lineNarration: row.referenceNote ?? 'Migrated pre-cutover levy income (summary)',
        });
        netByFund.set(row.financialFundId, net + amount);
      } else {
        if (!row.expenseAccountId) {
          throw new ConflictError(`Migrated period summary line ${row.id} is EXPENSE but has no expenseAccountId recorded.`);
        }
        lines.push({
          accountId: row.expenseAccountId,
          financialFundId: row.financialFundId,
          debit: amount,
          credit: 0,
          lineNarration: row.referenceNote ?? 'Migrated pre-cutover supplier expense (summary)',
        });
        netByFund.set(row.financialFundId, net - amount);
      }
    }

    if (lines.length === 0) {
      throw new ValidationError('There is no nonzero migrated period summary line to post.');
    }

    for (const [fundId, net] of netByFund.entries()) {
      if (net === 0) continue;
      const equityAccountId = await this.profiles.resolve(this.prisma, propertyId, 'OPENING_BALANCE_EQUITY', fundId);
      lines.push({
        accountId: equityAccountId,
        financialFundId: fundId,
        // net > 0 means this fund's migrated income exceeds its migrated
        // expense so far — balance with a debit to equity; net < 0 is the
        // mirror image.
        debit: net > 0 ? net : 0,
        credit: net < 0 ? -net : 0,
        lineNarration: 'Migrated pre-cutover activity — opening equity bridge',
      });
    }

    return this.posting.post(organisationId, actorUserId, propertyId, {
      effectiveDate,
      currencyCode: configuration.currencyCode ?? undefined,
      sourceType: 'MIGRATED_PERIOD_SUMMARY',
      sourceId: configuration.id,
      sourceEventVersion: 1,
      narration: `Migrated pre-cutover period summary journal — ${property.name}`,
      lines,
    });
  }
}
