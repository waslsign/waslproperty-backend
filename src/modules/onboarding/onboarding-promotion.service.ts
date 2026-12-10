import type { PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { slugify, withRandomSuffix } from '../../lib/slug.js';
import { parseAuAddress } from '../../lib/au-address-parser.js';
import { PropertiesService } from '../properties/properties.service.js';
import { StrataService } from '../strata/strata.service.js';
import { PeopleService } from '../people/people.service.js';
import type {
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

  constructor(private readonly prisma: PrismaClient) {
    this.propertiesService = new PropertiesService(prisma);
    this.strataService = new StrataService(prisma);
    this.peopleService = new PeopleService(prisma);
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
    const spaceByLotNumber = new Map(spaces.map((s) => [s.lotNumber as string, s]));

    const rowsByIndex = new Map<
      string,
      {
        lotNumber: string | null;
        ownerName: string | null;
        contactEmail: string | null;
        contactPhone: string | null;
        documentId: string;
        fileName: string;
      }
    >();
    const pattern = /^lots\[(\d+)\]\.(lotNumber|ownerName|contactEmail|contactPhone)$/;
    for (const field of fields) {
      const doc = documentById.get(field.onboardingDocumentId);
      if (!doc || doc.category !== 'STRATA_ROLL_OR_LOT_ROLL') continue;
      const match = pattern.exec(field.fieldPath);
      if (!match || !match[1]) continue;
      const key = `${doc.id}:${match[1]}`;
      const row = rowsByIndex.get(key) ?? {
        lotNumber: null,
        ownerName: null,
        contactEmail: null,
        contactPhone: null,
        documentId: doc.id,
        fileName: doc.fileName,
      };
      const field2 = match[2] as 'lotNumber' | 'ownerName' | 'contactEmail' | 'contactPhone';
      if (typeof field.value === 'string') row[field2] = field.value;
      rowsByIndex.set(key, row);
    }

    const owners = [...rowsByIndex.values()]
      .filter((r) => r.lotNumber && r.ownerName)
      .map((r) => {
        const space = spaceByLotNumber.get(r.lotNumber!.trim());
        const nameParts = r.ownerName!.trim().split(/\s+/);
        const firstName = nameParts[0] ?? r.ownerName!;
        const lastName = nameParts.slice(1).join(' ');
        return {
          documentId: r.documentId,
          fileName: r.fileName,
          lotNumber: r.lotNumber,
          spaceId: space?.id ?? null,
          firstName,
          lastName: lastName || firstName,
          email: r.contactEmail,
          phone: r.contactPhone,
          needsReview: !r.contactEmail || !space,
        };
      });

    const existingOwners = await this.prisma.propertyMembership.findMany({
      where: { propertyId: session.propertyId, role: 'OWNER', status: 'ACTIVE' },
      include: {
        contact: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
        space: { select: { id: true, lotNumber: true } },
      },
    });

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

    return { lots, owners, existingOwners, assignedStrataManager, assignedFinancialReviewer };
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
}
