import type { PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { slugify, withRandomSuffix } from '../../lib/slug.js';
import { parseAuAddress } from '../../lib/au-address-parser.js';
import { PropertiesService } from '../properties/properties.service.js';
import { StrataService } from '../strata/strata.service.js';
import { PeopleService } from '../people/people.service.js';
import { FinancialBudgetsService } from '../financials/budgets.service.js';
import { LevyService } from '../financials/levies.service.js';
import type {
  ConfirmOnboardingFinancialBudgetInput,
  ConfirmOnboardingPeopleInput,
  ConfirmOnboardingSchemeInput,
} from './onboarding.schemas.js';

interface DraftSource {
  documentId: string;
  fileName: string;
  value: unknown;
}

interface DraftValue<T> {
  suggested: T | null;
  conflict: boolean;
  sources: DraftSource[];
}

/** Different documents name the same lot differently ("Lot 1", "Unit 1",
 * "1", "Lot No. 1") — matching extracted rows to a real Space by raw
 * string equality silently drops every row whose source document used a
 * different convention than whatever the roll/entitlement schedule used
 * when the lots were first created. Strip the common prefixes and
 * non-alphanumeric characters so "Lot 1" and "1" are recognised as the
 * same lot. */
function normalizeLotKey(lotNumber: string): string {
  return lotNumber
    .trim()
    .toLowerCase()
    .replace(/^(lot|unit|strata lot|sl)\s*(no\.?)?\s*/i, '')
    .replace(/[^a-z0-9]/g, '');
}

/** 0 non-null values → nothing to suggest; exactly 1 distinct non-null
 * value across every source → that's the suggestion; >1 distinct value →
 * a genuine conflict, never auto-picked. */
function buildDraftValue<T>(entries: DraftSource[]): DraftValue<T> {
  const nonNull = entries.filter((e) => e.value !== null && e.value !== undefined);
  const distinctValues = new Set(nonNull.map((e) => JSON.stringify(e.value)));
  if (distinctValues.size === 0) return { suggested: null, conflict: false, sources: [] };
  if (distinctValues.size === 1) {
    return { suggested: nonNull[0]?.value as T, conflict: false, sources: nonNull };
  }
  return { suggested: null, conflict: true, sources: nonNull };
}

interface DraftLot {
  lotNumber: string;
  unitsOfEntitlement: number | null;
  conflict: boolean;
  sources: DraftSource[];
  spaceId: string | null;
}

interface RawLotRow {
  lotNumber: string | null;
  unitsOfEntitlement: number | null;
  documentId: string;
  fileName: string;
}

/**
 * Everything the Phase 3 "Scheme & Lots" / "People & Ownership" wizard
 * steps read/write: deriving an auto-populated, conflict-aware draft from
 * the session's already-reviewed/corrected OnboardingExtractedField rows
 * (never re-deriving from raw documents — correctField's job, not this
 * one's), then composing the EXISTING PropertiesService/StrataService/
 * PeopleService to promote that draft into a real (but still operationally
 * INACTIVE — see Property.status) Property + Space/lot rows + owner
 * PropertyMembership rows. Stops deliberately short of
 * StrataService.completeSetup() (strataStatus -> ACTIVE) — that belongs to
 * a later activation phase, once financial setup/approval exist.
 *
 * Deriving the draft needs its own lot-number-keyed, cross-category merge
 * logic — the existing session-wide getReconciliation
 * (OnboardingExtractionReviewService) groups by raw (category, fieldPath)
 * string equality, which can't catch the same concept extracted under two
 * different fieldPaths (e.g. REGISTERED_STRATA_PLAN's `plan.schemeName` vs.
 * an intake form's `schemeName`), and compares lot arrays by array index,
 * not by lot number. getReconciliation is untouched and still correct for
 * its own job (same-category duplicate-document detection); this is a
 * different, purpose-built view.
 */
export class OnboardingPromotionService {
  private readonly propertiesService: PropertiesService;
  private readonly strataService: StrataService;
  private readonly peopleService: PeopleService;
  private readonly budgetsService: FinancialBudgetsService;
  private readonly levyService: LevyService;

  constructor(private readonly prisma: PrismaClient) {
    this.propertiesService = new PropertiesService(prisma);
    this.strataService = new StrataService(prisma);
    this.peopleService = new PeopleService(prisma);
    this.budgetsService = new FinancialBudgetsService(prisma);
    this.levyService = new LevyService(prisma);
  }

  private async getOwnedSession(organisationId: string, sessionId: string) {
    const session = await this.prisma.onboardingSession.findFirst({
      where: { id: sessionId, organisationId },
    });
    if (!session) throw new NotFoundError('Onboarding session not found');
    return session;
  }

  private async loadDocumentFields(sessionId: string) {
    const documents = await this.prisma.onboardingDocument.findMany({
      where: { onboardingSessionId: sessionId },
      select: { id: true, fileName: true, category: true },
    });
    const fields =
      documents.length === 0
        ? []
        : await this.prisma.onboardingExtractedField.findMany({
            where: { onboardingDocumentId: { in: documents.map((d) => d.id) } },
            select: { onboardingDocumentId: true, fieldPath: true, value: true },
          });
    const documentById = new Map(documents.map((d) => [d.id, d]));
    return { fields, documentById };
  }

  /** Reuses slugify/withRandomSuffix exactly as auth.service.ts does for
   * organisation slugs — same "generate, check uniqueness, retry with a
   * suffix" shape, scoped to this organisation's Property.code instead. */
  private async generatePropertyCode(organisationId: string, seed: string): Promise<string> {
    const base = slugify(seed).replace(/-/g, '').toUpperCase().slice(0, 30) || 'SCHEME';
    let code = base;
    while (
      await this.prisma.property.findUnique({
        where: { organisationId_code: { organisationId, code } },
      })
    ) {
      code = withRandomSuffix(base).replace(/-/g, '').toUpperCase().slice(0, 40);
    }
    return code;
  }

  async getSchemeDraft(organisationId: string, sessionId: string) {
    const session = await this.getOwnedSession(organisationId, sessionId);
    const { fields, documentById } = await this.loadDocumentFields(sessionId);

    const sourcesWhere = (matcher: (category: string, fieldPath: string) => boolean): DraftSource[] => {
      const out: DraftSource[] = [];
      for (const field of fields) {
        const doc = documentById.get(field.onboardingDocumentId);
        if (!doc || !matcher(doc.category, field.fieldPath)) continue;
        out.push({ documentId: doc.id, fileName: doc.fileName, value: field.value });
      }
      return out;
    };

    const name = buildDraftValue<string>(
      sourcesWhere(
        (cat, fp) =>
          (cat === 'REGISTERED_STRATA_PLAN' && fp === 'plan.schemeName') ||
          ((cat === 'NON_FINANCIAL_INTAKE_FORM' || cat === 'FINANCIAL_INTAKE_FORM') &&
            fp === 'schemeName'),
      ),
    );
    const address = buildDraftValue<string>(
      sourcesWhere(
        (cat, fp) =>
          (cat === 'REGISTERED_STRATA_PLAN' && fp === 'plan.address') ||
          ((cat === 'NON_FINANCIAL_INTAKE_FORM' || cat === 'FINANCIAL_INTAKE_FORM') &&
            fp === 'address'),
      ),
    );
    const strataPlanNumber = buildDraftValue<string>(
      sourcesWhere((cat, fp) => cat === 'REGISTERED_STRATA_PLAN' && fp === 'plan.planNumber'),
    );
    const declaredUnitsOfEntitlement = buildDraftValue<number>(
      sourcesWhere(
        (cat, fp) => cat === 'REGISTERED_STRATA_PLAN' && fp === 'entitlementSchedule.declaredTotal',
      ),
    );
    // Only ever a suggestion for Step 1's own previousManagementProvider
    // field — never written automatically. A Financial Intake Form's own
    // "Company Name" field is exactly this (the migrating-away managing
    // agent), previously discarded by the extraction contract; see
    // roll-and-intake-forms.contract.ts's own doc comment.
    const previousManagingAgent = buildDraftValue<string>(
      sourcesWhere(
        (cat, fp) =>
          (cat === 'NON_FINANCIAL_INTAKE_FORM' || cat === 'FINANCIAL_INTAKE_FORM') &&
          fp === 'previousManagingAgent',
      ),
    );

    const addressParse = address.suggested ? parseAuAddress(address.suggested) : null;

    // Lots — merged across REGISTERED_STRATA_PLAN's entitlementSchedule.lots[i]
    // (field named unitsOfEntitlement) and LOT_ENTITLEMENT_SCHEDULE's
    // lots[i] (field named, differently, unitEntitlement), keyed by the
    // extracted lot NUMBER — never by array index, which two independently
    // extracted documents have no reason to agree on.
    const pairLotRows = (category: string, prefix: string, uoeKey: string): RawLotRow[] => {
      const byIndex = new Map<
        string,
        { lotNumber: string | null; uoe: number | null; documentId: string; fileName: string }
      >();
      const pattern = new RegExp(`^${prefix}\\[(\\d+)\\]\\.(lotNumber|${uoeKey})$`);
      for (const field of fields) {
        const doc = documentById.get(field.onboardingDocumentId);
        if (!doc || doc.category !== category) continue;
        const match = pattern.exec(field.fieldPath);
        if (!match || !match[1]) continue;
        const key = `${doc.id}:${match[1]}`;
        const row = byIndex.get(key) ?? {
          lotNumber: null,
          uoe: null,
          documentId: doc.id,
          fileName: doc.fileName,
        };
        if (match[2] === 'lotNumber' && typeof field.value === 'string') row.lotNumber = field.value;
        if (match[2] === uoeKey && typeof field.value === 'number') row.uoe = field.value;
        byIndex.set(key, row);
      }
      return [...byIndex.values()].map((r) => ({
        lotNumber: r.lotNumber,
        unitsOfEntitlement: r.uoe,
        documentId: r.documentId,
        fileName: r.fileName,
      }));
    };

    const rawLotRows = [
      ...pairLotRows('REGISTERED_STRATA_PLAN', 'entitlementSchedule\\.lots', 'unitsOfEntitlement'),
      ...pairLotRows('LOT_ENTITLEMENT_SCHEDULE', 'lots', 'unitEntitlement'),
    ].filter((r): r is RawLotRow & { lotNumber: string } => Boolean(r.lotNumber?.trim()));

    const rowsByLotNumber = new Map<string, RawLotRow[]>();
    for (const row of rawLotRows) {
      const key = row.lotNumber!.trim();
      const existing = rowsByLotNumber.get(key) ?? [];
      existing.push(row);
      rowsByLotNumber.set(key, existing);
    }

    const existingSpaces = session.propertyId
      ? await this.prisma.space.findMany({
          where: { propertyId: session.propertyId, lotNumber: { not: null } },
          select: { id: true, lotNumber: true },
        })
      : [];
    const spaceIdByLotNumber = new Map(existingSpaces.map((s) => [s.lotNumber as string, s.id]));

    const lots: DraftLot[] = [...rowsByLotNumber.entries()]
      .map(([lotNumber, rows]) => {
        const withUoe = rows.filter((r) => r.unitsOfEntitlement !== null);
        const distinctUoe = new Set(withUoe.map((r) => r.unitsOfEntitlement));
        return {
          lotNumber,
          unitsOfEntitlement: distinctUoe.size === 1 ? (withUoe[0]?.unitsOfEntitlement ?? null) : null,
          conflict: distinctUoe.size > 1,
          sources: withUoe.map((r) => ({
            documentId: r.documentId,
            fileName: r.fileName,
            value: r.unitsOfEntitlement,
          })),
          spaceId: spaceIdByLotNumber.get(lotNumber) ?? null,
        };
      })
      .sort((a, b) => a.lotNumber.localeCompare(b.lotNumber, undefined, { numeric: true }));

    const existingProperty = session.propertyId
      ? await this.prisma.property.findUnique({ where: { id: session.propertyId } })
      : null;

    const code = existingProperty
      ? existingProperty.code
      : await this.generatePropertyCode(
          organisationId,
          strataPlanNumber.suggested || name.suggested || 'SCHEME',
        );

    return {
      propertyId: session.propertyId,
      identity: {
        name,
        code: { suggested: code },
        propertyType: { suggested: session.schemeType ?? 'RESIDENTIAL' },
        strataSchemeName: name,
        strataPlanNumber,
        declaredUnitsOfEntitlement,
        previousManagingAgent,
        addressRaw: address,
        addressLine1: { suggested: addressParse?.addressLine1 ?? address.suggested },
        city: { suggested: addressParse?.city ?? null },
        state: { suggested: addressParse?.state ?? null },
        postalCode: { suggested: addressParse?.postalCode ?? null },
        country: { suggested: 'Australia' },
      },
      lots,
    };
  }

  async confirmScheme(
    organisationId: string,
    actorUserId: string,
    sessionId: string,
    input: ConfirmOnboardingSchemeInput,
  ) {
    const session = await this.getOwnedSession(organisationId, sessionId);
    if (session.status === 'CANCELLED') {
      throw new ConflictError('This onboarding session has been cancelled');
    }

    let propertyId = session.propertyId;
    if (!propertyId) {
      const property = await this.propertiesService.create(organisationId, actorUserId, {
        name: input.name,
        code: input.code,
        addressLine1: input.addressLine1,
        addressLine2: input.addressLine2,
        city: input.city,
        state: input.state,
        country: input.country,
        postalCode: input.postalCode,
        propertyType: input.propertyType,
        isStrataManaged: true,
        strataPlanNumber: input.strataPlanNumber,
        strataSchemeName: input.strataSchemeName,
        // Stays operationally invisible (dashboards, maintenance,
        // notifications — see the status: 'ACTIVE' filters added
        // alongside this phase) until a later Phase 6 activation step
        // flips it, alongside strataStatus/financial activation.
        status: 'INACTIVE',
      });

      // Atomic compare-and-swap, not a cross-service transaction — see
      // this class's own doc comment on why. A concurrent confirmScheme
      // call that loses this race discards the property it just created
      // (a harmless orphan: INACTIVE, invisible everywhere, zero
      // dependents) and reuses whichever one won.
      const claim = await this.prisma.onboardingSession.updateMany({
        where: { id: sessionId, propertyId: null },
        data: { propertyId: property.id },
      });
      if (claim.count === 1) {
        propertyId = property.id;
      } else {
        const fresh = await this.prisma.onboardingSession.findUniqueOrThrow({
          where: { id: sessionId },
        });
        propertyId = fresh.propertyId;
      }
    }
    if (!propertyId) {
      throw new ConflictError('Could not resolve a property for this onboarding session');
    }

    await this.strataService.enable(organisationId, actorUserId, propertyId, {
      strataPlanNumber: input.strataPlanNumber,
      strataSchemeName: input.strataSchemeName,
      strataPlanDeclaredUnitsOfEntitlement: input.declaredUnitsOfEntitlement,
    });
    await this.strataService.bulkSetLots(organisationId, actorUserId, propertyId, {
      lots: input.lots,
    });

    // Phase 6 sequencing fix: get strataStatus to ACTIVE as soon as the
    // scheme itself is confirmed (lots finalized), decoupled from
    // Property.status (which deliberately stays INACTIVE — operational
    // visibility — until the later activation phase; see this method's
    // own class doc comment). This is what unblocks
    // FinancialsService.startSetup, which now gates on strataStatus, not
    // Property.status. Best-effort: completeSetup() can legitimately fail
    // here (e.g. no strataPlanNumber was ever supplied, ADR/schema makes
    // it optional) — that must never break an otherwise-successful
    // confirm-scheme call. Resubmitting confirm-scheme, or completing
    // strata setup directly, retries this safely (completeSetup is
    // itself idempotent).
    try {
      await this.strataService.completeSetup(organisationId, actorUserId, propertyId);
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err;
    }

    await recordActivity(this.prisma, {
      organisationId,
      propertyId,
      actorUserId,
      eventType: 'ONBOARDING_SCHEME_CONFIRMED',
      entityType: 'OnboardingSession',
      entityId: sessionId,
      title: 'Scheme & lots confirmed for onboarding session',
    });

    const [updatedSession, property, strataSummary] = await Promise.all([
      this.prisma.onboardingSession.findUniqueOrThrow({ where: { id: sessionId } }),
      this.prisma.property.findUniqueOrThrow({ where: { id: propertyId } }),
      this.strataService.getSummary(organisationId, propertyId),
    ]);
    return { session: updatedSession, property, strataSummary };
  }

  async getPeopleDraft(organisationId: string, sessionId: string) {
    const session = await this.getOwnedSession(organisationId, sessionId);
    if (!session.propertyId) {
      throw new ConflictError('Confirm the scheme and lots before reviewing people');
    }
    const { fields, documentById } = await this.loadDocumentFields(sessionId);

    const spaces = await this.prisma.space.findMany({
      where: { propertyId: session.propertyId, lotNumber: { not: null } },
      select: { id: true, lotNumber: true },
    });
    const spaceByLotNumber = new Map(spaces.map((s) => [normalizeLotKey(s.lotNumber as string), s]));

    const rowsByIndex = new Map<
      string,
      {
        lotNumber: string | null;
        ownerName: string | null;
        contactEmail: string | null;
        contactPhone: string | null;
        occupancyType: string | null;
        tenantName: string | null;
        tenantContactEmail: string | null;
        tenantContactPhone: string | null;
        leaseStartDate: string | null;
        leaseEndDate: string | null;
        documentId: string;
        fileName: string;
      }
    >();
    const rowField =
      /^lots\[(\d+)\]\.(lotNumber|ownerName|contactEmail|contactPhone|occupancyType|tenantName|tenantContactEmail|tenantContactPhone|leaseStartDate|leaseEndDate)$/;
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc || doc.category !== 'STRATA_ROLL_OR_LOT_ROLL') continue;
      const match = rowField.exec(field.fieldPath);
      if (!match || !match[1]) continue;
      const key = `${doc.id}:${match[1]}`;
      const row = rowsByIndex.get(key) ?? {
        lotNumber: null,
        ownerName: null,
        contactEmail: null,
        contactPhone: null,
        occupancyType: null,
        tenantName: null,
        tenantContactEmail: null,
        tenantContactPhone: null,
        leaseStartDate: null,
        leaseEndDate: null,
        documentId: doc.id,
        fileName: doc.fileName,
      };
      const field2 = match[2] as keyof typeof row;
      if (typeof field.value === 'string' && field2 !== 'documentId' && field2 !== 'fileName') {
        row[field2] = field.value;
      }
      rowsByIndex.set(key, row);
    }

    // A single "owner" cell frequently names two or more joint owners
    // ("R. Tharmaraja & A. Anantharaj", "N. Li and D. Lee") rather than one
    // person — split on the common joiners so each becomes its own owner
    // row instead of one garbled record with the second name tacked onto
    // the first owner's last name.
    const splitJointOwnerNames = (raw: string): string[] =>
      raw
        .split(/\s*(?:&|\/|,|\band\b)\s*/i)
        .map((part) => part.trim())
        .filter((part) => part.length > 0);

    // A joint owner/tenant's shared contact column is sometimes one value
    // per person, joined the same way the roll joins their names (e.g.
    // "a@x.com;b@y.com" for "Alice & Bob") — zipped by position so each
    // person gets their own, rather than every person getting the whole
    // joined string (which, for email, isn't even a valid address). A
    // single value with no delimiter (one email/phone shared by both,
    // e.g. a married couple) is still applied to every person unchanged.
    // A delimited count that doesn't match the number of names is
    // genuinely ambiguous — nulled out rather than duplicating a
    // multi-person string into one person's record.
    const splitJointValue = (raw: string | null, count: number): Array<string | null> => {
      if (!raw) return Array(count).fill(null);
      if (count === 1) return [raw];
      const parts = raw
        .split(/\s*[;,]\s*/)
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (parts.length === count) return parts;
      if (parts.length === 1) return Array(count).fill(raw);
      return Array(count).fill(null);
    };

    const toOwnerRows = (r: {
      lotNumber: string | null;
      ownerName: string | null;
      contactEmail: string | null;
      contactPhone: string | null;
      documentId: string;
      fileName: string;
    }) => {
      const space = spaceByLotNumber.get(normalizeLotKey(r.lotNumber!));
      const names = splitJointOwnerNames(r.ownerName!);
      const emails = splitJointValue(r.contactEmail, names.length);
      const phones = splitJointValue(r.contactPhone, names.length);
      // An even split is only ever a starting suggestion — joint owners
      // are frequently NOT 50/50 — surfaced as pre-filled but always
      // editable, never submitted without the reviewer seeing it.
      const evenShare = Math.round((100 / names.length) * 100) / 100;
      return names.map((name, i) => {
        const nameParts = name.split(/\s+/);
        const firstName = nameParts[0] ?? name;
        const lastName = nameParts.slice(1).join(' ');
        return {
          documentId: r.documentId,
          fileName: r.fileName,
          lotNumber: r.lotNumber!,
          spaceId: space?.id ?? null,
          firstName,
          lastName: lastName || firstName,
          email: emails[i] ?? null,
          phone: phones[i] ?? null,
          // Last share absorbs any rounding remainder so the group still
          // sums to exactly 100.
          ownershipSharePercent:
            i === names.length - 1 ? Math.round((100 - evenShare * (names.length - 1)) * 100) / 100 : evenShare,
          needsReview: !emails[i] || !space,
        };
      });
    };

    const owners = [...rowsByIndex.values()].filter((r) => r.lotNumber && r.ownerName).flatMap(toOwnerRows);

    // The strata roll / lot roll is the authoritative owner source, but it's
    // frequently missing from a real document set. A Levy & Arrears Report
    // often carries a "Current Owner(s)" column per lot — a weaker, no-email
    // secondary source, used only to fill lots the roll didn't cover, always
    // flagged needsReview since it was never meant to be the ownership
    // record of truth.
    const lotNumbersWithOwners = new Set(owners.map((o) => normalizeLotKey(o.lotNumber)));
    const arrearsRowsByIndex = new Map<
      string,
      { lotNumber: string | null; ownerName: string | null; documentId: string; fileName: string }
    >();
    const arrearsPattern = /^lotCharges\[(\d+)\]\.(lotNumber|ownerName)$/;
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc || doc.category !== 'LEVY_AND_ARREARS_REPORT') continue;
      const match = arrearsPattern.exec(field.fieldPath);
      if (!match || !match[1]) continue;
      const key = `${doc.id}:${match[1]}`;
      const row = arrearsRowsByIndex.get(key) ?? {
        lotNumber: null,
        ownerName: null,
        documentId: doc.id,
        fileName: doc.fileName,
      };
      const field2 = match[2] as 'lotNumber' | 'ownerName';
      if (typeof field.value === 'string') row[field2] = field.value;
      arrearsRowsByIndex.set(key, row);
    }
    for (const r of arrearsRowsByIndex.values()) {
      if (!r.lotNumber || !r.ownerName) continue;
      const key = normalizeLotKey(r.lotNumber);
      if (lotNumbersWithOwners.has(key)) continue;
      owners.push(...toOwnerRows({ ...r, contactEmail: null, contactPhone: null }));
      lotNumbersWithOwners.add(key);
    }

    // A tenant is only ever surfaced from the roll's own tenant columns —
    // never inferred from occupancyType alone, and never fabricated for a
    // lot the roll didn't name one for (an "Owner Occupied"/"Vacant" lot
    // simply has no tenantName to match on).
    const toTenantRows = (r: {
      lotNumber: string | null;
      tenantName: string | null;
      tenantContactEmail: string | null;
      tenantContactPhone: string | null;
      leaseStartDate: string | null;
      leaseEndDate: string | null;
      documentId: string;
      fileName: string;
    }) => {
      const space = spaceByLotNumber.get(normalizeLotKey(r.lotNumber!));
      const names = splitJointOwnerNames(r.tenantName!);
      const emails = splitJointValue(r.tenantContactEmail, names.length);
      const phones = splitJointValue(r.tenantContactPhone, names.length);
      return names.map((name, i) => {
        const nameParts = name.split(/\s+/);
        const firstName = nameParts[0] ?? name;
        const lastName = nameParts.slice(1).join(' ');
        return {
          documentId: r.documentId,
          fileName: r.fileName,
          lotNumber: r.lotNumber!,
          spaceId: space?.id ?? null,
          firstName,
          lastName: lastName || firstName,
          email: emails[i] ?? null,
          phone: phones[i] ?? null,
          leaseStartDate: r.leaseStartDate,
          leaseEndDate: r.leaseEndDate,
          needsReview: !emails[i] || !space,
        };
      });
    };

    const tenants = [...rowsByIndex.values()].filter((r) => r.lotNumber && r.tenantName).flatMap(toTenantRows);

    const [existingOwners, existingTenants] = await Promise.all([
      this.prisma.propertyMembership.findMany({
        where: { propertyId: session.propertyId, role: 'OWNER', status: 'ACTIVE' },
        include: {
          contact: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
          space: { select: { id: true, lotNumber: true } },
        },
      }),
      this.prisma.propertyMembership.findMany({
        where: { propertyId: session.propertyId, role: 'TENANT', status: 'ACTIVE' },
        include: {
          contact: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
          space: { select: { id: true, lotNumber: true } },
        },
      }),
    ]);

    const [assignedStrataManager, assignedFinancialReviewer] = await Promise.all([
      session.assignedStrataManagerUserId
        ? this.prisma.user.findUnique({
            where: { id: session.assignedStrataManagerUserId },
            select: { id: true, firstName: true, lastName: true, email: true },
          })
        : null,
      session.assignedFinancialReviewerUserId
        ? this.prisma.user.findUnique({
            where: { id: session.assignedFinancialReviewerUserId },
            select: { id: true, firstName: true, lastName: true, email: true },
          })
        : null,
    ]);

    const lots = spaces
      .map((s) => ({ spaceId: s.id, lotNumber: s.lotNumber as string }))
      .sort((a, b) => a.lotNumber.localeCompare(b.lotNumber, undefined, { numeric: true }));

    return { lots, owners, existingOwners, tenants, existingTenants, assignedStrataManager, assignedFinancialReviewer };
  }

  /** Surfaces figures the AI already extracted from the uploaded financial
   * documents (Budget & Levy Schedule, Fund Balance Statement, Levy &
   * Arrears Report, Creditors Report) as suggestions for Financial Setup —
   * read-only, same "never auto-pick on conflict" discipline as
   * getSchemeDraft/getPeopleDraft. Nothing here writes to the ledger; the
   * existing financial-setup/accounts-payable endpoints still do that,
   * from whatever the reviewer confirms or edits. */
  async getFinancialDraft(organisationId: string, sessionId: string) {
    const session = await this.getOwnedSession(organisationId, sessionId);
    if (!session.propertyId) {
      throw new ConflictError('Confirm the scheme and lots before reviewing financial setup');
    }
    const { fields, documentById } = await this.loadDocumentFields(sessionId);

    const spaces = await this.prisma.space.findMany({
      where: { propertyId: session.propertyId, lotNumber: { not: null } },
      select: { id: true, lotNumber: true },
    });
    const spaceByLotNumber = new Map(spaces.map((s) => [normalizeLotKey(s.lotNumber as string), s]));

    const sourcesWhere = (matcher: (category: string, fieldPath: string) => boolean): DraftSource[] => {
      const out: DraftSource[] = [];
      for (const field of fields) {
        const doc = documentById.get(field.onboardingDocumentId);
        if (!doc || !matcher(doc.category, field.fieldPath)) continue;
        out.push({ documentId: doc.id, fileName: doc.fileName, value: field.value });
      }
      return out;
    };

    const financialYearStartDate = buildDraftValue<string>(
      sourcesWhere((cat, fp) => cat === 'APPROVED_BUDGET_OR_LEVY_SCHEDULE' && fp === 'financialYearStart'),
    );
    const financialYearEndDate = buildDraftValue<string>(
      sourcesWhere((cat, fp) => cat === 'APPROVED_BUDGET_OR_LEVY_SCHEDULE' && fp === 'financialYearEnd'),
    );

    // asOfDate is a document-level field (not per-row), so it's tracked
    // per documentId rather than merged into any one row.
    const asOfDateByDoc = new Map<string, string>();
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc) continue;
      if (
        (doc.category === 'FUND_BALANCE_STATEMENT' || doc.category === 'LEVY_AND_ARREARS_REPORT') &&
        field.fieldPath === 'asOfDate' &&
        typeof field.value === 'string'
      ) {
        asOfDateByDoc.set(doc.id, field.value);
      }
    }

    // --- Funds & opening balances, from FUND_BALANCE_STATEMENT ---
    const fundRowsByIndex = new Map<
      string,
      {
        fundName: string | null;
        openingBalance: number | null;
        closingBalance: number | null;
        documentId: string;
        fileName: string;
      }
    >();
    const fundPattern = /^funds\[(\d+)\]\.(fundName|openingBalance|closingBalance)$/;
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc || doc.category !== 'FUND_BALANCE_STATEMENT') continue;
      const match = fundPattern.exec(field.fieldPath);
      if (!match || !match[1]) continue;
      const key = `${doc.id}:${match[1]}`;
      const row = fundRowsByIndex.get(key) ?? {
        fundName: null,
        openingBalance: null,
        closingBalance: null,
        documentId: doc.id,
        fileName: doc.fileName,
      };
      const field2 = match[2] as 'fundName' | 'openingBalance' | 'closingBalance';
      if (field2 === 'fundName' && typeof field.value === 'string') row.fundName = field.value;
      if (field2 !== 'fundName' && typeof field.value === 'number') row[field2] = field.value;
      fundRowsByIndex.set(key, row);
    }
    // More than one Fund Balance Statement is common (e.g. a mid-migration
    // re-export) and both usually name the same funds — grouped by fund
    // name so the reviewer sees one row per fund, with a flagged conflict
    // if two statements genuinely disagree, rather than one duplicate row
    // per document.
    const fundRowsByName = new Map<
      string,
      Array<{
        fundName: string | null;
        openingBalance: number | null;
        closingBalance: number | null;
        documentId: string;
        fileName: string;
      }>
    >();
    for (const r of fundRowsByIndex.values()) {
      if (!r.fundName?.trim()) continue;
      const key = r.fundName.trim().toLowerCase();
      const list = fundRowsByName.get(key) ?? [];
      list.push(r);
      fundRowsByName.set(key, list);
    }
    const funds = [...fundRowsByName.values()].map((rows) => {
      // The statement's CLOSING balance as at its own as-of date is what
      // carries forward as WaslProp's opening balance from that date —
      // never its opening balance, which describes a period before this
      // migration even begins.
      const balances = rows.map((r) => r.closingBalance ?? r.openingBalance);
      const distinct = new Set(balances.filter((b) => b !== null));
      return {
        fundName: rows[0]!.fundName!,
        openingBalance: distinct.size === 1 ? [...distinct][0]! : null,
        conflict: distinct.size > 1,
        asOfDate: asOfDateByDoc.get(rows[0]!.documentId) ?? null,
        sources: rows.map((r) => ({
          documentId: r.documentId,
          fileName: r.fileName,
          value: r.closingBalance ?? r.openingBalance,
        })),
      };
    });

    // --- Lot opening positions, from LEVY_AND_ARREARS_REPORT ---
    const lotChargeRowsByIndex = new Map<
      string,
      {
        lotNumber: string | null;
        principalOutstanding: number | null;
        interestOutstanding: number | null;
        totalOutstanding: number | null;
        documentId: string;
        fileName: string;
      }
    >();
    const lotChargePattern =
      /^lotCharges\[(\d+)\]\.(lotNumber|principalOutstanding|interestOutstanding|totalOutstanding)$/;
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc || doc.category !== 'LEVY_AND_ARREARS_REPORT') continue;
      const match = lotChargePattern.exec(field.fieldPath);
      if (!match || !match[1]) continue;
      const key = `${doc.id}:${match[1]}`;
      const row = lotChargeRowsByIndex.get(key) ?? {
        lotNumber: null,
        principalOutstanding: null,
        interestOutstanding: null,
        totalOutstanding: null,
        documentId: doc.id,
        fileName: doc.fileName,
      };
      const field2 = match[2] as
        | 'lotNumber'
        | 'principalOutstanding'
        | 'interestOutstanding'
        | 'totalOutstanding';
      if (field2 === 'lotNumber' && typeof field.value === 'string') row.lotNumber = field.value;
      if (field2 !== 'lotNumber' && typeof field.value === 'number') row[field2] = field.value;
      lotChargeRowsByIndex.set(key, row);
    }
    const lotPositions = [...lotChargeRowsByIndex.values()]
      .filter((r): r is typeof r & { lotNumber: string } => Boolean(r.lotNumber?.trim()))
      .map((r) => {
        const space = spaceByLotNumber.get(normalizeLotKey(r.lotNumber));
        const amountOwing =
          r.totalOutstanding ??
          (r.principalOutstanding !== null || r.interestOutstanding !== null
            ? (r.principalOutstanding ?? 0) + (r.interestOutstanding ?? 0)
            : null);
        return {
          lotNumber: r.lotNumber,
          spaceId: space?.id ?? null,
          amountOwing,
          asOfDate: asOfDateByDoc.get(r.documentId) ?? null,
          documentId: r.documentId,
          fileName: r.fileName,
          needsReview: !space,
        };
      });

    // --- Accounts Payable suppliers, from CREDITORS_AND_AGED_PAYABLES ---
    const creditorRowsByIndex = new Map<
      string,
      {
        creditorName: string | null;
        invoiceReference: string | null;
        amount: number | null;
        documentId: string;
        fileName: string;
      }
    >();
    const creditorPattern = /^creditors\[(\d+)\]\.(creditorName|invoiceReference|amount)$/;
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc || doc.category !== 'CREDITORS_AND_AGED_PAYABLES') continue;
      const match = creditorPattern.exec(field.fieldPath);
      if (!match || !match[1]) continue;
      const key = `${doc.id}:${match[1]}`;
      const row = creditorRowsByIndex.get(key) ?? {
        creditorName: null,
        invoiceReference: null,
        amount: null,
        documentId: doc.id,
        fileName: doc.fileName,
      };
      const field2 = match[2] as 'creditorName' | 'invoiceReference' | 'amount';
      if ((field2 === 'creditorName' || field2 === 'invoiceReference') && typeof field.value === 'string') {
        row[field2] = field.value;
      }
      if (field2 === 'amount' && typeof field.value === 'number') row.amount = field.value;
      creditorRowsByIndex.set(key, row);
    }
    const suppliers = [...creditorRowsByIndex.values()]
      .filter((r): r is typeof r & { creditorName: string } => Boolean(r.creditorName?.trim()))
      .map((r) => ({
        supplierName: r.creditorName,
        invoiceReference: r.invoiceReference,
        amount: r.amount,
        documentId: r.documentId,
        fileName: r.fileName,
      }));

    // --- Approved Budget & Levy Schedule, from APPROVED_BUDGET_OR_LEVY_SCHEDULE ---
    // Surfaced read-only here, same as funds/lotPositions/suppliers above —
    // nothing here writes to the ledger. A budget can only be created once
    // financial management is ACTIVE (see FinancialBudgetsService.
    // getActiveConfiguration), i.e. after this property is activated, so
    // the reviewer uses this to pre-fill the normal Budgets feature post-
    // activation rather than this draft creating anything itself.
    const budgetLineRowsByIndex = new Map<
      string,
      {
        fundName: string | null;
        category: string | null;
        plannedAmount: number | null;
        documentId: string;
        fileName: string;
      }
    >();
    const budgetLinePattern = /^budgetLines\[(\d+)\]\.(fundName|category|plannedAmount)$/;
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc || doc.category !== 'APPROVED_BUDGET_OR_LEVY_SCHEDULE') continue;
      const match = budgetLinePattern.exec(field.fieldPath);
      if (!match || !match[1]) continue;
      const key = `${doc.id}:${match[1]}`;
      const row = budgetLineRowsByIndex.get(key) ?? {
        fundName: null,
        category: null,
        plannedAmount: null,
        documentId: doc.id,
        fileName: doc.fileName,
      };
      const field2 = match[2] as 'fundName' | 'category' | 'plannedAmount';
      if ((field2 === 'fundName' || field2 === 'category') && typeof field.value === 'string') {
        row[field2] = field.value;
      }
      if (field2 === 'plannedAmount' && typeof field.value === 'number') row.plannedAmount = field.value;
      budgetLineRowsByIndex.set(key, row);
    }
    const budgetLines = [...budgetLineRowsByIndex.values()]
      .filter((r): r is typeof r & { category: string } => Boolean(r.category?.trim()))
      .map((r) => ({
        fundName: r.fundName,
        category: r.category,
        plannedAmount: r.plannedAmount,
        documentId: r.documentId,
        fileName: r.fileName,
      }));

    const levyInstallmentRowsByIndex = new Map<
      string,
      {
        dueDate: string | null;
        amount: number | null;
        fundName: string | null;
        documentId: string;
        fileName: string;
      }
    >();
    const levyInstallmentPattern = /^levyInstallments\[(\d+)\]\.(dueDate|amount|fundName)$/;
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc || doc.category !== 'APPROVED_BUDGET_OR_LEVY_SCHEDULE') continue;
      const match = levyInstallmentPattern.exec(field.fieldPath);
      if (!match || !match[1]) continue;
      const key = `${doc.id}:${match[1]}`;
      const row = levyInstallmentRowsByIndex.get(key) ?? {
        dueDate: null,
        amount: null,
        fundName: null,
        documentId: doc.id,
        fileName: doc.fileName,
      };
      const field2 = match[2] as 'dueDate' | 'amount' | 'fundName';
      if ((field2 === 'dueDate' || field2 === 'fundName') && typeof field.value === 'string') {
        row[field2] = field.value;
      }
      if (field2 === 'amount' && typeof field.value === 'number') row.amount = field.value;
      levyInstallmentRowsByIndex.set(key, row);
    }
    const levyInstallments = [...levyInstallmentRowsByIndex.values()]
      .filter((r): r is typeof r & { dueDate: string } => Boolean(r.dueDate?.trim()))
      .map((r) => ({
        dueDate: r.dueDate,
        amount: r.amount,
        fundName: r.fundName,
        documentId: r.documentId,
        fileName: r.fileName,
      }));

    return {
      financialYearStartDate,
      financialYearEndDate,
      funds,
      lotPositions,
      suppliers,
      budgetLines,
      levyInstallments,
    };
  }

  async confirmPeople(
    organisationId: string,
    actorUserId: string,
    sessionId: string,
    input: ConfirmOnboardingPeopleInput,
  ) {
    const session = await this.getOwnedSession(organisationId, sessionId);
    if (!session.propertyId) {
      throw new ConflictError('Confirm the scheme and lots before adding people');
    }
    const propertyId = session.propertyId;

    const existingActiveOwners = await this.prisma.propertyMembership.findMany({
      where: { propertyId, role: 'OWNER', status: 'ACTIVE' },
      include: { contact: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } } },
    });

    // An email-less contact can't be deduped by email (see
    // findOrCreateContact), so a repeated confirmation — e.g. resubmitting
    // after a validation error on a *different* lot — would otherwise
    // create a brand new contact + membership for the same person every
    // time, double-counting their share until it's stuck over 100% with no
    // way to correct it. Matched here by (spaceId, name) instead, which is
    // the only identity available without an email, scoped to this one
    // onboarding promotion step rather than a general contact-merge rule.
    const matchEmaillessOwner = (spaceId: string, firstName: string, lastName: string) =>
      existingActiveOwners.find(
        (m) =>
          m.spaceId === spaceId &&
          m.contact.email === null &&
          m.contact.firstName.trim().toLowerCase() === firstName.trim().toLowerCase() &&
          m.contact.lastName.trim().toLowerCase() === lastName.trim().toLowerCase(),
      );

    const memberships = [];
    const keptMembershipIds = new Set<string>();
    for (const owner of input.owners) {
      const matchedExisting = !owner.email
        ? matchEmaillessOwner(owner.spaceId, owner.firstName, owner.lastName)
        : undefined;

      if (matchedExisting && !keptMembershipIds.has(matchedExisting.id)) {
        const updated = await this.peopleService.updateMembership(organisationId, actorUserId, matchedExisting.id, {
          ownershipSharePercent: owner.ownershipSharePercent ?? null,
        });
        if (owner.phone && owner.phone !== matchedExisting.contact.phone) {
          await this.prisma.propertyContact.update({
            where: { id: matchedExisting.contact.id },
            data: { phone: owner.phone },
          });
        }
        memberships.push(updated);
        keptMembershipIds.add(updated.id);
        continue;
      }

      const membership = await this.peopleService.upsertOwnerMembership(
        organisationId,
        actorUserId,
        propertyId,
        {
          email: owner.email ?? null,
          firstName: owner.firstName,
          lastName: owner.lastName,
          phone: owner.phone ?? null,
          spaceId: owner.spaceId,
          ownershipSharePercent: owner.ownershipSharePercent ?? null,
        },
      );
      memberships.push(membership);
      keptMembershipIds.add(membership.id);
    }

    // An owner present in a prior confirmation but absent from this one
    // is a correction (removed, not just unedited) — ended, never hard
    // deleted, via the same endMembership every other removal uses.
    for (const existing of existingActiveOwners) {
      if (!keptMembershipIds.has(existing.id)) {
        await this.peopleService.endMembership(organisationId, actorUserId, existing.id);
      }
    }

    // tenants is optional — omitted entirely means this step never
    // touched tenants at all (e.g. a scheme with no leased lots), so
    // existing tenant memberships are left alone. Submitted (even as an
    // empty array) means it IS the full desired tenant state for this
    // confirmation, same reconciliation discipline as owners above.
    if (input.tenants !== undefined) {
      const existingActiveTenants = await this.prisma.propertyMembership.findMany({
        where: { propertyId, role: 'TENANT', status: 'ACTIVE' },
        include: { contact: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } } },
      });

      const matchEmaillessTenant = (spaceId: string, firstName: string, lastName: string) =>
        existingActiveTenants.find(
          (m) =>
            m.spaceId === spaceId &&
            m.contact.email === null &&
            m.contact.firstName.trim().toLowerCase() === firstName.trim().toLowerCase() &&
            m.contact.lastName.trim().toLowerCase() === lastName.trim().toLowerCase(),
        );

      const keptTenantMembershipIds = new Set<string>();
      for (const tenant of input.tenants) {
        const matchedExisting = !tenant.email
          ? matchEmaillessTenant(tenant.spaceId, tenant.firstName, tenant.lastName)
          : undefined;

        if (matchedExisting && !keptTenantMembershipIds.has(matchedExisting.id)) {
          const updated = await this.prisma.propertyMembership.update({
            where: { id: matchedExisting.id },
            data: { endDate: tenant.leaseEndDate ?? null },
            include: { contact: true, space: true },
          });
          if (tenant.phone && tenant.phone !== matchedExisting.contact.phone) {
            await this.prisma.propertyContact.update({
              where: { id: matchedExisting.contact.id },
              data: { phone: tenant.phone },
            });
          }
          memberships.push(updated);
          keptTenantMembershipIds.add(updated.id);
          continue;
        }

        const membership = await this.peopleService.upsertTenantMembership(organisationId, actorUserId, propertyId, {
          email: tenant.email ?? null,
          firstName: tenant.firstName,
          lastName: tenant.lastName,
          phone: tenant.phone ?? null,
          spaceId: tenant.spaceId,
          startDate: tenant.leaseStartDate ?? null,
          endDate: tenant.leaseEndDate ?? null,
        });
        memberships.push(membership);
        keptTenantMembershipIds.add(membership.id);
      }

      // Same correction-by-absence discipline as owners: a tenant present
      // in a prior confirmation but absent from this one has moved out or
      // was removed in review — ended, never hard deleted.
      for (const existing of existingActiveTenants) {
        if (!keptTenantMembershipIds.has(existing.id)) {
          await this.peopleService.endMembership(organisationId, actorUserId, existing.id);
        }
      }
    }

    await recordActivity(this.prisma, {
      organisationId,
      propertyId,
      actorUserId,
      eventType: 'ONBOARDING_PEOPLE_CONFIRMED',
      entityType: 'OnboardingSession',
      entityId: sessionId,
      title: 'People & ownership confirmed for onboarding session',
    });

    return { memberships };
  }

  /** Post-activation only — turns the read-only `budgetLines`/
   * `levyInstallments` draft from getFinancialDraft into a real
   * FinancialBudget (DRAFT -> APPROVED -> ACTIVE) and, optionally, a real
   * Regular LevySchedule, once a human has confirmed the fund/account
   * mapping getFinancialDraft's own doc comment says can never be guessed.
   * Deliberately reuses FinancialBudgetsService/LevyService's existing
   * methods exactly as the ordinary Budgets/Levies features would call
   * them — no financial validation/lifecycle logic is reimplemented here,
   * this is orchestration only. Each call is its own transaction (matching
   * how a human reviewer would call these one at a time through the
   * ordinary UI); if a later step fails, the budget created so far is left
   * in whatever DRAFT/APPROVED state it reached, editable/deletable via the
   * normal Budgets feature rather than silently rolled back. */
  async confirmFinancialBudget(
    organisationId: string,
    actorUserId: string,
    sessionId: string,
    input: ConfirmOnboardingFinancialBudgetInput,
  ) {
    const session = await this.getOwnedSession(organisationId, sessionId);
    if (!session.propertyId) {
      throw new ConflictError('Confirm the scheme and lots before confirming the budget and levy schedule');
    }
    if (session.status !== 'ACTIVE') {
      throw new ConflictError('Activate onboarding before confirming the budget and levy schedule');
    }
    const propertyId = session.propertyId;

    let budget = await this.budgetsService.create(organisationId, actorUserId, propertyId, {
      financialYearStartDate: input.financialYearStartDate,
      financialYearEndDate: input.financialYearEndDate,
      source: 'IMPORTED',
      notes: input.notes,
    });

    for (const line of input.budgetLines) {
      budget = await this.budgetsService.addLine(organisationId, actorUserId, propertyId, budget.id, line);
    }

    await this.budgetsService.approve(organisationId, actorUserId, propertyId, budget.id, {
      externalApprovalDate: input.externalApprovalDate,
      externalApprovalReference: input.externalApprovalReference,
    });
    budget = await this.budgetsService.activate(organisationId, actorUserId, propertyId, budget.id);

    const levySchedule = input.levySchedule
      ? await this.levyService.createRegular(organisationId, actorUserId, propertyId, {
          financialFundId: input.levySchedule.financialFundId,
          financialBudgetId: budget.id,
          name: input.levySchedule.name,
          installments: input.levySchedule.installments,
        })
      : null;

    await recordActivity(this.prisma, {
      organisationId,
      propertyId,
      actorUserId,
      eventType: 'ONBOARDING_FINANCIAL_BUDGET_CONFIRMED',
      entityType: 'OnboardingSession',
      entityId: sessionId,
      title: 'Approved budget confirmed for onboarding session',
    });

    return { budget, levySchedule };
  }
}
