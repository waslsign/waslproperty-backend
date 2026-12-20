import type { PostingRole, PrismaClient } from '@prisma/client';
import { AccountTemplateService } from './account-templates.service.js';
import { AccountsService } from './accounts.service.js';
import { PostingProfileService } from './posting-profile.service.js';
import { SHARED_ROLE_BY_CODE } from './default-account-template.js';

/**
 * ADR-034 — Automatic Chart of Accounts & Posting Profile Provisioning.
 *
 * Closes the gap the SP98390 live walkthrough surfaced: a brand-new
 * organisation has no Chart of Accounts and no Account Template at all, so
 * Activation fails on "No posting profile account is configured" with no
 * guided way to fix it from inside onboarding. This service makes a
 * minimal, correct Chart of Accounts + posting profile appear automatically
 * — called from FinancialsService.startSetup() (the shared, fund-agnostic
 * half) and FinancialsService.addFund() (the fund-specific half, since
 * Cash/Lot Levy Receivable/Levy Income accounts don't exist until the fund
 * itself does) — so both a brand-new scheme and a migrated one get it for
 * free, the same way every other onboarding field is pre-populated rather
 * than left for a human to configure from scratch.
 *
 * Every write here is idempotent and safe to call again (onboarding may
 * resume at any step): AccountTemplateService.provision() already skips
 * any code that exists, and PostingProfileService.ensure() (new, see its
 * own doc comment) only ever creates a rule that is missing — it never
 * replaces one a human already set, whether that rule was configured by an
 * earlier run of this same automatic provisioning or by someone using the
 * real posting-profile settings page afterward. Nothing here ever touches
 * FinancialOpeningBalance/LotOpeningPosition/SupplierOpeningPosition — a
 * fresh Chart of Accounts starts with no balance of its own; the fund's
 * real opening balance stays exactly where Financial Setup already put it
 * (see onboarding-promotion.service.ts's getFinancialDraft), so nothing
 * here can double-count or fabricate an account-level historical figure
 * from a fund-level source total.
 */
export class FinancialProvisioningService {
  private readonly templates: AccountTemplateService;
  private readonly accounts: AccountsService;
  private readonly postingProfiles: PostingProfileService;

  constructor(private readonly prisma: PrismaClient) {
    this.templates = new AccountTemplateService(prisma);
    this.accounts = new AccountsService(prisma);
    this.postingProfiles = new PostingProfileService(prisma);
  }

  /**
   * The fund-agnostic half — called once financial setup starts (before
   * any fund exists). Provisions the organisation's configured template
   * (or the built-in default, created once per organisation) onto this
   * property, then wires the posting-profile roles that are never
   * fund-scoped in this codebase (OPENING_BALANCE_EQUITY, UNAPPLIED_CASH,
   * ACCOUNTS_PAYABLE, GST_RECEIVABLE, GST_PAYABLE, SUSPENSE,
   * INTER_FUND_TRANSFER — see every call site of PostingProfileService
   * .resolve() for these roles never passing a financialFundId, matching
   * this codebase's own established integration-test fixtures).
   *
   * Role-wiring only ever matches by account CODE against the built-in
   * template's own well-known codes (SHARED_ROLE_BY_CODE). An
   * organisation's own custom template (a different name/code scheme) is
   * provisioned exactly as authored, but its roles are NOT guessed at —
   * guessing which arbitrary custom account backs, say,
   * OPENING_BALANCE_EQUITY would be exactly the kind of fabricated,
   * customer-specific inference this change must not introduce. An
   * organisation building its own template is itself the "customisation"
   * this capability defers to a human for; it can reuse these same codes
   * if it wants the posting profile wired automatically too.
   */
  async ensureSharedChartOfAccounts(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
  ): Promise<void> {
    const template = await this.templates.ensureDefaultForOrganisation(organisationId, actorUserId);
    await this.templates.provision(organisationId, actorUserId, propertyId, template.id);

    const sharedCodes = Object.keys(SHARED_ROLE_BY_CODE);
    const accounts = await this.prisma.accountingAccount.findMany({
      where: { propertyId, code: { in: sharedCodes } },
      select: { id: true, code: true },
    });
    const accountIdByCode = new Map(accounts.map((a) => [a.code, a.id]));

    for (const [code, role] of Object.entries(SHARED_ROLE_BY_CODE)) {
      const accountId = accountIdByCode.get(code);
      if (!accountId) continue; // Not in this org's template — a human's customisation, left alone.
      await this.postingProfiles.ensure(organisationId, actorUserId, propertyId, {
        role: role as PostingRole,
        accountId,
      });
    }
  }

  /**
   * The fund-specific half — called once a fund is actually created.
   * Provisions exactly the three roles every real producer in this
   * codebase resolves WITH a financialFundId (FUND_CASH,
   * LOT_LEVY_RECEIVABLE, LEVY_INCOME — see every other call site), one
   * dedicated account each, named after the fund so they read clearly in
   * the Chart of Accounts regardless of how many funds a scheme has.
   *
   * Idempotency is keyed on the posting-profile rule, not the account
   * code: if a (role, fund) rule already exists — whether from an earlier
   * run of this same method or a human's own prior configuration — this
   * is a complete no-op for that role, so resuming onboarding (which may
   * call addFund again, e.g. a corrected retry) never creates a second,
   * orphaned account.
   */
  async ensureFundAccounts(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    fund: { id: string; fundType: string; name: string },
  ): Promise<void> {
    await this.ensureFundRole(organisationId, actorUserId, propertyId, fund, {
      role: 'FUND_CASH',
      baseCode: '1100',
      label: 'Cash at Bank',
      classification: 'ASSET',
    });
    await this.ensureFundRole(organisationId, actorUserId, propertyId, fund, {
      role: 'LOT_LEVY_RECEIVABLE',
      baseCode: '1200',
      label: 'Lot Levy Receivable',
      classification: 'ASSET',
    });
    await this.ensureFundRole(organisationId, actorUserId, propertyId, fund, {
      role: 'LEVY_INCOME',
      baseCode: '4100',
      label: 'Levy Income',
      classification: 'INCOME',
    });
  }

  private async ensureFundRole(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    fund: { id: string; fundType: string; name: string },
    spec: { role: PostingRole; baseCode: string; label: string; classification: 'ASSET' | 'INCOME' },
  ): Promise<void> {
    const existingRule = await this.prisma.postingProfileRule.findFirst({
      where: { propertyId, role: spec.role, financialFundId: fund.id },
    });
    if (existingRule) return;

    const code = await this.uniqueFundAccountCode(propertyId, `${spec.baseCode}-${fundCodeFor(fund)}`);
    const account = await this.accounts.create(organisationId, actorUserId, propertyId, {
      code,
      name: `${spec.label} — ${fund.name}`,
      classification: spec.classification,
      restrictedToFundId: fund.id,
    });
    await this.postingProfiles.ensure(organisationId, actorUserId, propertyId, {
      role: spec.role,
      financialFundId: fund.id,
      accountId: account.id,
    });
  }

  /** The automatic Cash/Receivable/Income codes are derived from the
   * fund's own name/type (never a fixed literal), so a property with
   * several OTHER-type funds whose names happen to collide on the same
   * short code still gets a genuinely unique one — the same "never
   * silently reuse a taken code" discipline AccountsService.create()
   * itself enforces, just resolved here instead of surfacing a 409. */
  private async uniqueFundAccountCode(propertyId: string, baseCode: string): Promise<string> {
    let candidate = baseCode;
    for (let suffix = 2; suffix < 1000; suffix += 1) {
      const taken = await this.prisma.accountingAccount.findFirst({
        where: { propertyId, code: candidate },
        select: { id: true },
      });
      if (!taken) return candidate;
      candidate = `${baseCode}-${suffix}`;
    }
    throw new Error(`Could not find a unique account code derived from "${baseCode}".`);
  }
}

function fundCodeFor(fund: { fundType: string; name: string }): string {
  if (fund.fundType === 'ADMINISTRATION') return 'ADM';
  if (fund.fundType === 'CAPITAL_WORKS') return 'CW';
  const slug = fund.name
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
  return slug || 'OTH';
}
