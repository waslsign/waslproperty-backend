import type { PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import type {
  CreateOnboardingSessionInput,
  UpdateOnboardingGettingStartedInput,
} from './onboarding.schemas.js';

/** Statuses a session must be in for its Step 1 "Getting started" fields,
 * or the session itself, to still be editable. Mirrors
 * PropertyDocumentsService.updateDraft's own status-gate shape. */
const EDITABLE_STATUSES = new Set(['DRAFT', 'PROCESSING_DOCUMENTS', 'REQUIRES_ATTENTION']);

export class OnboardingSessionService {
  constructor(private readonly prisma: PrismaClient) {}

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

  async updateGettingStarted(
    organisationId: string,
    sessionId: string,
    input: UpdateOnboardingGettingStartedInput,
  ) {
    const session = await this.getOwned(organisationId, sessionId);
    this.assertEditable(session);

    // Decision #4 (maker-checker): the assigned reviewer must not be the
    // same person as whoever will eventually submit for financial
    // approval. Phase 1 doesn't implement submission yet, but checking
    // this now — rather than only at Phase 5's submit time — surfaces the
    // problem to the person setting the session up, not to whoever
    // discovers it months later at the approval gate.
    if (
      input.assignedStrataManagerUserId &&
      input.assignedFinancialReviewerUserId &&
      input.assignedStrataManagerUserId === input.assignedFinancialReviewerUserId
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
        assignedStrataManagerUserId: input.assignedStrataManagerUserId,
        assignedFinancialReviewerUserId: input.assignedFinancialReviewerUserId,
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
}
