import type { PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { FinancialsService } from '../financials/financials.service.js';
import { OpeningJournalService } from '../financials/opening-journal.service.js';
import { StrataService } from '../strata/strata.service.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import type {
  ActivateOnboardingSessionInput,
  CreateOnboardingSessionInput,
  UpdateOnboardingGettingStartedInput,
} from './onboarding.schemas.js';

/** Statuses a session must be in for its Step 1 "Getting started" fields,
 * or the session itself, to still be editable. Mirrors
 * PropertyDocumentsService.updateDraft's own status-gate shape. */
const EDITABLE_STATUSES = new Set(['DRAFT', 'PROCESSING_DOCUMENTS', 'REQUIRES_ATTENTION']);

/** Statuses from which submitting for financial approval is never valid —
 * past-activation or terminal states. Everything else (including an
 * already-submitted/approved session, re-validated and re-stamped — see
 * submitForFinancialApproval's own doc comment) is a valid submit target. */
const NOT_SUBMITTABLE_STATUSES = new Set(['CANCELLED', 'ACTIVATING', 'ACTIVE', 'ACTIVATION_FAILED']);

function sameDateOrNull(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a === b;
  return a.getTime() === b.getTime();
}

export class OnboardingSessionService {
  private readonly financialsService: FinancialsService;
  private readonly strataService: StrataService;
  private readonly openingJournalService: OpeningJournalService;

  constructor(private readonly prisma: PrismaClient) {
    this.financialsService = new FinancialsService(prisma);
    this.strataService = new StrataService(prisma);
    this.openingJournalService = new OpeningJournalService(prisma);
  }

  private async getOwnedProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, organisationId },
    });
    if (!property) throw new NotFoundError('Property not found');
    return property;
  }

  async getOwned(organisationId: string, sessionId: string) {
    const session = await this.prisma.onboardingSession.findFirst({
      where: { id: sessionId, organisationId },
    });
    if (!session) throw new NotFoundError('Onboarding session not found');
    return session;
  }

  async create(organisationId: string, auth: AuthContext, input: CreateOnboardingSessionInput) {
    if (input.type === 'EXISTING_SCHEME_MIGRATION') {
      // propertyId is deliberately OPTIONAL here, corrected from an earlier
      // version of this method that wrongly required it. "Migrate an
      // existing scheme" means a scheme currently managed OUTSIDE WaslProp
      // (e.g. in another product) — the property/scheme/lots/entitlements
      // don't exist in WaslProp yet at all, and the whole point of this
      // pathway is to prepare them from the uploaded documents, inside the
      // draft, never requiring one to already exist first. Supplying
      // propertyId remains supported for the genuinely separate "enrich an
      // existing WaslProp property" case, but it is never a prerequisite
      // for migration.
      if (input.propertyId) {
        // Confirms ownership AND existence in one call — 404, never a 403
        // that would leak cross-organisation existence (house convention).
        await this.getOwnedProperty(organisationId, input.propertyId);
      }
    } else if (input.propertyId) {
      throw new ValidationError('propertyId must not be set when creating a new scheme');
    }

    const session = await this.prisma.onboardingSession.create({
      data: {
        organisationId,
        createdByUserId: auth.userId,
        type: input.type,
        propertyId: input.type === 'EXISTING_SCHEME_MIGRATION' ? input.propertyId : null,
      },
    });

    await recordActivity(this.prisma, {
      organisationId,
      propertyId: session.propertyId,
      actorUserId: auth.userId,
      eventType: 'ONBOARDING_SESSION_CREATED',
      entityType: 'OnboardingSession',
      entityId: session.id,
      title:
        input.type === 'EXISTING_SCHEME_MIGRATION'
          ? 'Scheme migration onboarding started'
          : 'New scheme onboarding started',
    });

    return session;
  }

  async getById(organisationId: string, sessionId: string) {
    const session = await this.getOwned(organisationId, sessionId);
    const documents = await this.prisma.onboardingDocument.findMany({
      where: { onboardingSessionId: sessionId },
      orderBy: { createdAt: 'asc' },
    });
    return { session, documents };
  }

  async list(organisationId: string) {
    const sessions = await this.prisma.onboardingSession.findMany({
      where: { organisationId },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { documents: true } } },
    });
    return sessions.map(({ _count, ...session }) => ({
      ...session,
      documentCount: _count.documents,
    }));
  }

  private assertEditable(session: { status: string }) {
    if (!EDITABLE_STATUSES.has(session.status)) {
      throw new ConflictError(
        `Cannot edit this onboarding session while it is ${session.status}`,
      );
    }
  }

  /** Resolves the "assigned strata manager"/"assigned financial reviewer"
   * fields to a real internal User id. Staff naturally think of each other
   * by email, not by an opaque internal id, so either is accepted here —
   * but it's always re-verified against this organisation's own active
   * membership before being written, since the column is a hard foreign
   * key: writing an unresolvable value (e.g. a typo, or an email with no
   * matching account) would otherwise surface as an unhandled foreign-key
   * violation (a raw 500) instead of a clear, actionable error naming the
   * field that's wrong. */
  private async resolveAssignedUserId(
    organisationId: string,
    fieldLabel: string,
    raw: string,
  ): Promise<string> {
    const user = raw.includes('@')
      ? await this.prisma.user.findUnique({ where: { email: raw.toLowerCase() } })
      : await this.prisma.user.findUnique({ where: { id: raw } });
    if (!user) {
      throw new ValidationError(`${fieldLabel}: no WaslProp user found for "${raw}"`);
    }
    const membership = await this.prisma.organisationMembership.findFirst({
      where: { organisationId, userId: user.id, status: 'ACTIVE' },
    });
    if (!membership) {
      throw new ValidationError(`${fieldLabel}: "${raw}" is not an active member of this organisation`);
    }
    return user.id;
  }

  async updateGettingStarted(
    organisationId: string,
    sessionId: string,
    input: UpdateOnboardingGettingStartedInput,
  ) {
    const session = await this.getOwned(organisationId, sessionId);

    const assignedStrataManagerUserId = input.assignedStrataManagerUserId
      ? await this.resolveAssignedUserId(
          organisationId,
          'Assigned strata manager',
          input.assignedStrataManagerUserId,
        )
      : input.assignedStrataManagerUserId;
    const assignedFinancialReviewerUserId = input.assignedFinancialReviewerUserId
      ? await this.resolveAssignedUserId(
          organisationId,
          'Assigned financial reviewer',
          input.assignedFinancialReviewerUserId,
        )
      : input.assignedFinancialReviewerUserId;

    // Design gap fix: the wizard re-submits this same step's fields every
    // time its own Continue button is clicked, including when a user is
    // just navigating forward through an already-completed session (the
    // wizard has no deep-link resume, so it always restarts at step 1).
    // A session past EDITABLE_STATUSES (e.g. READY_TO_ACTIVATE) must
    // still reject an actual change, but re-submitting the exact same
    // values it already holds is navigation, not an edit, and must never
    // be the one thing standing between a user and a later step.
    const unchanged =
      (input.stateJurisdiction === undefined || input.stateJurisdiction === session.stateJurisdiction) &&
      (input.schemeType === undefined || input.schemeType === session.schemeType) &&
      (input.previousManagementProvider === undefined ||
        input.previousManagementProvider === session.previousManagementProvider) &&
      (input.managementCommencementDate === undefined ||
        sameDateOrNull(input.managementCommencementDate, session.managementCommencementDate)) &&
      (input.financialMigrationCutoverDate === undefined ||
        sameDateOrNull(input.financialMigrationCutoverDate, session.financialMigrationCutoverDate)) &&
      (assignedStrataManagerUserId === undefined ||
        assignedStrataManagerUserId === session.assignedStrataManagerUserId) &&
      (assignedFinancialReviewerUserId === undefined ||
        assignedFinancialReviewerUserId === session.assignedFinancialReviewerUserId);

    if (unchanged) {
      return session;
    }
    this.assertEditable(session);

    // Decision #4 (maker-checker): the assigned reviewer must not be the
    // same person as whoever will eventually submit for financial
    // approval. Phase 1 doesn't implement submission yet, but checking
    // this now — rather than only at Phase 5's submit time — surfaces the
    // problem to the person setting the session up, not to whoever
    // discovers it months later at the approval gate.
    if (
      assignedStrataManagerUserId &&
      assignedFinancialReviewerUserId &&
      assignedStrataManagerUserId === assignedFinancialReviewerUserId
    ) {
      throw new ValidationError(
        'The assigned financial reviewer must be a different person from the assigned strata manager',
      );
    }

    return this.prisma.onboardingSession.update({
      where: { id: session.id },
      data: {
        stateJurisdiction: input.stateJurisdiction,
        schemeType: input.schemeType,
        previousManagementProvider: input.previousManagementProvider,
        managementCommencementDate: input.managementCommencementDate,
        financialMigrationCutoverDate: input.financialMigrationCutoverDate,
        assignedStrataManagerUserId,
        assignedFinancialReviewerUserId,
      },
    });
  }

  async cancel(organisationId: string, auth: AuthContext, sessionId: string) {
    const session = await this.getOwned(organisationId, sessionId);
    if (session.status === 'ACTIVE' || session.status === 'CANCELLED') {
      throw new ConflictError(`Cannot cancel an onboarding session that is ${session.status}`);
    }

    const cancelled = await this.prisma.onboardingSession.update({
      where: { id: session.id },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });

    await recordActivity(this.prisma, {
      organisationId,
      propertyId: session.propertyId,
      actorUserId: auth.userId,
      eventType: 'ONBOARDING_SESSION_CANCELLED',
      entityType: 'OnboardingSession',
      entityId: session.id,
      title: 'Scheme onboarding cancelled',
    });

    return cancelled;
  }

  /**
   * Phase 5 — the reconciliation gate. Reuses FinancialsService's own
   * `getReconciliation` verbatim rather than inventing a parallel check;
   * requires `readyToActivate` before this session may move to
   * AWAITING_FINANCIAL_APPROVAL. By explicit decision the same person may
   * later also approve (see approveFinancialApproval) — this method only
   * enforces that a scheme has been confirmed (propertyId set) and that
   * its financial reconciliation genuinely passes, never who submits.
   *
   * Idempotent and re-runnable: calling this again while already
   * AWAITING_FINANCIAL_APPROVAL or READY_TO_ACTIVATE re-validates
   * reconciliation and refreshes the submitted-by/at stamp — a fresh
   * submission is a fresh attestation, so a session that was
   * READY_TO_ACTIVATE correctly drops back to AWAITING_FINANCIAL_APPROVAL
   * (it needs its own fresh approval, not a stale one carried over).
   */
  async submitForFinancialApproval(organisationId: string, actorUserId: string, sessionId: string) {
    const session = await this.getOwned(organisationId, sessionId);
    if (NOT_SUBMITTABLE_STATUSES.has(session.status)) {
      throw new ConflictError(`Cannot submit for financial approval while this session is ${session.status}`);
    }
    if (!session.propertyId) {
      throw new ConflictError('Confirm this session’s scheme before submitting it for financial approval');
    }

    const report = await this.financialsService.getReconciliation(organisationId, session.propertyId);
    if (!report.readyToActivate) {
      throw new ValidationError(
        'This scheme’s financial setup is not yet reconciled — resolve these before submitting for approval',
        { errors: report.errors },
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.onboardingSession.update({
        where: { id: session.id },
        data: {
          status: 'AWAITING_FINANCIAL_APPROVAL',
          financialApprovalSubmittedByUserId: actorUserId,
          financialApprovalSubmittedAt: new Date(),
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: session.propertyId,
        actorUserId,
        eventType: 'ONBOARDING_FINANCIAL_APPROVAL_SUBMITTED',
        entityType: 'OnboardingSession',
        entityId: session.id,
        title: 'Submitted for financial approval',
      });

      return result;
    });

    return updated;
  }

  /**
   * Phase 5 — the approval action. By explicit decision this does NOT
   * require a different person from financialApprovalSubmittedByUserId
   * (see this module's Phase 5 plan) — the single onboarding operator,
   * who already manually cross-verifies the AI's extraction against the
   * source documents through the Phase 2/3 correction workflow, may
   * submit and approve themselves. `onboarding.approve` still gates WHO
   * may perform this action at all, and reconciliation is re-validated
   * here too — never a rubber stamp against a submission that's since
   * gone stale.
   */
  async approveFinancialApproval(organisationId: string, actorUserId: string, sessionId: string) {
    const session = await this.getOwned(organisationId, sessionId);
    if (session.status !== 'AWAITING_FINANCIAL_APPROVAL') {
      throw new ConflictError(`Cannot approve financial approval while this session is ${session.status}`);
    }
    // propertyId is guaranteed set here — AWAITING_FINANCIAL_APPROVAL is
    // only ever reached via submitForFinancialApproval, which already
    // requires it.
    const report = await this.financialsService.getReconciliation(organisationId, session.propertyId as string);
    if (!report.readyToActivate) {
      throw new ValidationError(
        'This scheme’s financial setup is no longer reconciled — resolve these before approving',
        { errors: report.errors },
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.onboardingSession.update({
        where: { id: session.id },
        data: {
          status: 'READY_TO_ACTIVATE',
          financialApprovalApprovedByUserId: actorUserId,
          financialApprovalApprovedAt: new Date(),
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: session.propertyId,
        actorUserId,
        eventType: 'ONBOARDING_FINANCIAL_APPROVAL_GRANTED',
        entityType: 'OnboardingSession',
        entityId: session.id,
        title: 'Financial approval granted — ready to activate',
      });

      return result;
    });

    return updated;
  }

  /**
   * Phase 6 — Activation. Composes StrataService/FinancialsService/
   * OpeningJournalService directly, exactly like OnboardingPromotionService
   * already composes PropertiesService/StrataService/PeopleService —
   * never reimplements any of their logic. Each inner step
   * (completeSetup/activate/generate/generateSupplierOpeningJournal/
   * generateMigratedPeriodSummaryJournal — the last added in Phase 4B) is
   * already independently idempotent and transactional on its own, so
   * this deliberately doesn't wrap everything in one outer transaction —
   * same "resumable, not monolithically atomic" discipline
   * OnboardingPromotionService.confirmScheme already established: a
   * failure partway (e.g. missing lotFundSplits) leaves the session at
   * READY_TO_ACTIVATE, safely retryable, re-running already-done steps as
   * no-ops. Only the final Property/OnboardingSession status flip is
   * wrapped in its own small transaction, guarded by a row lock.
   */
  async activate(
    organisationId: string,
    actorUserId: string,
    sessionId: string,
    input: ActivateOnboardingSessionInput,
  ) {
    const session = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "onboarding_sessions" WHERE id = ${sessionId} FOR UPDATE`;
      const locked = await tx.onboardingSession.findFirst({ where: { id: sessionId, organisationId } });
      if (!locked) throw new NotFoundError('Onboarding session not found');
      return locked;
    });

    // Idempotent — a repeated activate() call (double-click, retried
    // request) after this session is already ACTIVE simply returns it,
    // never re-runs any of the steps below or errors.
    if (session.status === 'ACTIVE') {
      return session;
    }
    if (session.status !== 'READY_TO_ACTIVATE') {
      throw new ConflictError(`Cannot activate this session while it is ${session.status}`);
    }
    const propertyId = session.propertyId as string; // guaranteed: only reachable via submitForFinancialApproval, which already requires it

    const report = await this.financialsService.getReconciliation(organisationId, propertyId);
    if (!report.readyToActivate) {
      throw new ValidationError(
        'This scheme’s financial setup is no longer reconciled — resolve these before activating',
        { errors: report.errors },
      );
    }

    // Idempotent no-op in the normal case — Part 1's fix already got
    // strataStatus to ACTIVE at confirm-scheme time. Kept for the
    // EXISTING_SCHEME_MIGRATION-into-an-already-active-property pathway
    // and as defense in depth.
    await this.strataService.completeSetup(organisationId, actorUserId, propertyId);

    // Idempotent no-op if FinancialConfiguration is already ACTIVE.
    await this.financialsService.activate(organisationId, actorUserId, propertyId);

    const [hasLotOpeningActivity, hasFundOpeningActivity, hasSupplierOpeningActivity, hasMigratedPeriodActivity] =
      await Promise.all([
        this.prisma.lotOpeningPosition.count({
          where: { propertyId, OR: [{ amountOwing: { gt: 0 } }, { creditBalance: { gt: 0 } }] },
        }),
        this.prisma.financialOpeningBalance.count({ where: { propertyId, amount: { gt: 0 } } }),
        this.prisma.supplierOpeningPosition.count({
          where: { propertyId, invoiceLevel: false, amount: { gt: 0 } },
        }),
        this.prisma.migratedPeriodSummaryLine.count({ where: { propertyId, amount: { gt: 0 } } }),
      ]);

    // Only called when there's genuinely something to post — calling it
    // regardless would hit OpeningJournalService's own "nothing to post"
    // error for no reason on a clean scheme with zero opening debts. Fund
    // balances are included here too (not just lot activity) — a scheme
    // with opening fund cash but zero lot debts still needs that posted.
    if (hasLotOpeningActivity || hasFundOpeningActivity) {
      await this.openingJournalService.generate(organisationId, actorUserId, propertyId, {
        effectiveDate: input.effectiveDate,
        fundOpeningEffectiveDate: input.fundOpeningEffectiveDate,
        lotFundSplits: input.lotFundSplits ?? [],
      });
    }
    if (hasSupplierOpeningActivity) {
      await this.openingJournalService.generateSupplierOpeningJournal(organisationId, actorUserId, propertyId, {
        effectiveDate: input.effectiveDate,
      });
    }
    if (hasMigratedPeriodActivity) {
      await this.openingJournalService.generateMigratedPeriodSummaryJournal(organisationId, actorUserId, propertyId, {
        effectiveDate: input.effectiveDate,
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "onboarding_sessions" WHERE id = ${sessionId} FOR UPDATE`;
      const current = await tx.onboardingSession.findFirstOrThrow({ where: { id: sessionId, organisationId } });
      if (current.status === 'ACTIVE') return current; // lost a race to a concurrent activate() — idempotent return

      await tx.property.update({ where: { id: propertyId }, data: { status: 'ACTIVE' } });
      const result = await tx.onboardingSession.update({ where: { id: sessionId }, data: { status: 'ACTIVE' } });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'ONBOARDING_ACTIVATED',
        entityType: 'OnboardingSession',
        entityId: sessionId,
        title: 'Scheme onboarding activated',
      });

      return result;
    });

    return updated;
  }
}
