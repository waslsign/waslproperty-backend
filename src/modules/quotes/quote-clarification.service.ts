import type { PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { emailService } from '../../lib/email.js';
import { notifyOrgStaff } from '../notifications/notifications.js';
import { QuoteRoundsService } from './quote-rounds.service.js';
import { renderQuoteClarificationRequestEmail } from './quote-rounds.email.js';

/**
 * M4 §6 — contractor-specific clarification communication, scoped to a
 * single QuoteRoundInvitation (never a quote directly — a question can
 * legitimately precede a submitted quote). Reuses the existing RFQ public
 * token for the contractor's side (QuoteRoundsService.getInvitationByRawToken)
 * rather than introducing a second auth mechanism — the token's own
 * long-lived, non-consuming semantics (see rfq-public.routes.ts) already
 * suit an ongoing thread, so no token-lifecycle change was needed to add
 * this. A contractor can only ever reach their own invitation's thread,
 * by construction: there is no id-based lookup path on the public side at
 * all, only token resolution.
 */
export class QuoteClarificationService {
  private readonly quoteRounds: QuoteRoundsService;

  constructor(private readonly prisma: PrismaClient) {
    this.quoteRounds = new QuoteRoundsService(prisma);
  }

  private async getOwnedInvitation(organisationId: string, invitationId: string) {
    const invitation = await this.prisma.quoteRoundInvitation.findFirst({
      where: { id: invitationId, organisationId },
      include: {
        contractor: { select: { id: true, name: true, email: true } },
        quoteRound: { select: { id: true, title: true, propertyId: true, spaceId: true } },
      },
    });
    if (!invitation) {
      throw new NotFoundError('Invitation not found');
    }
    return invitation;
  }

  /** Manager side — quotes.manage-gated at the route layer. */
  async ask(organisationId: string, actorUserId: string, invitationId: string, body: string) {
    const invitation = await this.getOwnedInvitation(organisationId, invitationId);

    const message = await this.prisma.$transaction(async (tx) => {
      const created = await tx.quoteClarificationMessage.create({
        data: {
          organisationId,
          quoteRoundInvitationId: invitationId,
          senderType: 'MANAGER',
          senderUserId: actorUserId,
          body,
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: invitation.quoteRound.propertyId,
        spaceId: invitation.quoteRound.spaceId,
        actorUserId,
        eventType: 'QUOTE_CLARIFICATION_ASKED',
        entityType: 'QuoteRound',
        entityId: invitation.quoteRoundId,
        title: `Clarification requested from ${invitation.contractor.name}`,
        description: invitation.quoteRound.title,
      });

      return created;
    });

    // Fire-after-commit, best-effort — mirrors
    // QuoteRoundsService.sendInvitationEmail's own established pattern of
    // never letting a transient mail-provider failure roll back the
    // message itself (the message row is the recovery path). The
    // contractor can't recover the original raw RFQ token either way, so
    // the response link below only ever works if they still have their
    // original invitation email — same limitation sendReminder's own doc
    // comment already flags.
    try {
      const organisation = await this.prisma.organisation.findUniqueOrThrow({
        where: { id: organisationId },
        select: { name: true },
      });
      const { subject, html, text } = renderQuoteClarificationRequestEmail({
        contractorName: invitation.contractor.name,
        organisationName: organisation.name,
        title: invitation.quoteRound.title,
        body,
        responseUrl: `${env.FRONTEND_URL}/rfq`,
      });
      await emailService.send({ to: invitation.contractor.email, subject, html, text });
    } catch (error) {
      logger.error({ err: error }, 'Failed to send clarification-request email');
    }

    return message;
  }

  /** Public, token-resolved — a contractor's own secure RFQ link. */
  async reply(rawToken: string, body: string) {
    const invitation = await this.quoteRounds.getInvitationByRawToken(rawToken);

    const message = await this.prisma.$transaction(async (tx) => {
      const created = await tx.quoteClarificationMessage.create({
        data: {
          organisationId: invitation.organisationId,
          quoteRoundInvitationId: invitation.id,
          senderType: 'CONTRACTOR',
          body,
        },
      });

      await recordActivity(tx, {
        organisationId: invitation.organisationId,
        propertyId: invitation.quoteRound.propertyId,
        spaceId: invitation.quoteRound.spaceId,
        actorUserId: null,
        eventType: 'QUOTE_CLARIFICATION_REPLIED',
        entityType: 'QuoteRound',
        entityId: invitation.quoteRoundId,
        title: `${invitation.contractor.name} replied to a clarification request`,
        description: invitation.quoteRound.title,
      });

      return created;
    });

    await notifyOrgStaff(this.prisma, invitation.organisationId, {
      title: `${invitation.contractor.name} replied to a clarification request`,
      body: invitation.quoteRound.title,
      entityType: 'QuoteRound',
      entityId: invitation.quoteRoundId,
    });

    return message;
  }

  /** Staff side — scoped to invitations under the caller's own
   * organisation (standard ownership check via getOwnedInvitation). */
  async list(organisationId: string, invitationId: string) {
    await this.getOwnedInvitation(organisationId, invitationId);
    return this.prisma.quoteClarificationMessage.findMany({
      where: { organisationId, quoteRoundInvitationId: invitationId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Public side — scoped by construction to exactly the one invitation
   * the token resolves to; there is no id parameter at all on this path. */
  async listPublic(rawToken: string) {
    const invitation = await this.quoteRounds.getInvitationByRawToken(rawToken);
    return this.prisma.quoteClarificationMessage.findMany({
      where: { quoteRoundInvitationId: invitation.id },
      orderBy: { createdAt: 'asc' },
    });
  }
}
