import type { CommitteeDecisionChannel, PrismaClient } from '@prisma/client';
import { ForbiddenError, NotFoundError } from '../../errors/AppError.js';
import { isMembershipCurrentlyEffective } from '../authorization/authorization.service.js';
import { notifyUser } from '../notifications/notifications.js';

/**
 * M3 design doc §11.3/§11.4 — the clarification/comment thread
 * (CommitteeApprovalComment), deliberately separate from
 * CommitteeDecisionService: a comment is never a decision, never counted
 * towards quorum, and carries no OTP requirement even on the external
 * route (§11.5 — "a question is not a binding decision"). A request must
 * still be resolvable-looking (exist, belong to this organisation) but a
 * comment is accepted regardless of the request's own status — a member
 * asking "why was this rejected?" after resolution is still legitimate.
 */
export class CommitteeCommentService {
  constructor(private readonly prisma: PrismaClient) {}

  async addManagerComment(organisationId: string, actorUserId: string, requestId: string, body: string) {
    const request = await this.getOwnedRequest(organisationId, requestId);
    const comment = await this.prisma.committeeApprovalComment.create({
      data: { requestId: request.id, authorUserId: actorUserId, body, channel: 'PORTAL' },
    });
    await this.notifyEligibleMembers(request.id, organisationId, 'The manager replied to your committee approval thread');
    return comment;
  }

  async addPortalComment(organisationId: string, propertyContactId: string, requestId: string, body: string) {
    const request = await this.getOwnedRequest(organisationId, requestId);
    const membership = await this.prisma.propertyMembership.findFirst({
      where: {
        organisationId,
        propertyId: request.propertyId,
        contactId: propertyContactId,
        role: 'COMMITTEE_MEMBER',
      },
    });
    if (!membership || !isMembershipCurrentlyEffective(membership)) {
      throw new ForbiddenError('Your committee authority on this property is not currently effective');
    }
    const comment = await this.prisma.committeeApprovalComment.create({
      data: { requestId: request.id, propertyMembershipId: membership.id, body, channel: 'PORTAL' },
    });
    await notifyUser(this.prisma, {
      organisationId,
      userId: request.createdByUserId,
      title: 'A committee member commented on an approval request',
      entityType: 'CommitteeApprovalRequest',
      entityId: request.id,
    });
    return comment;
  }

  async addExternalComment(organisationId: string, propertyMembershipId: string, requestId: string, body: string) {
    const comment = await this.prisma.committeeApprovalComment.create({
      data: {
        requestId,
        propertyMembershipId,
        body,
        channel: 'EXTERNAL_LINK' as CommitteeDecisionChannel,
      },
    });
    const request = await this.prisma.committeeApprovalRequest.findUniqueOrThrow({ where: { id: requestId } });
    await notifyUser(this.prisma, {
      organisationId,
      userId: request.createdByUserId,
      title: 'A committee member commented on an approval request',
      entityType: 'CommitteeApprovalRequest',
      entityId: request.id,
    });
    return comment;
  }

  async list(organisationId: string, requestId: string) {
    await this.getOwnedRequest(organisationId, requestId);
    return this.prisma.committeeApprovalComment.findMany({
      where: { requestId },
      include: {
        membership: { include: { contact: true } },
        author: { select: { id: true, firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  private async getOwnedRequest(organisationId: string, requestId: string) {
    const request = await this.prisma.committeeApprovalRequest.findFirst({
      where: { id: requestId, organisationId },
    });
    if (!request) throw new NotFoundError('Committee approval request not found');
    return request;
  }

  private async notifyEligibleMembers(requestId: string, organisationId: string, title: string) {
    const eligible = await this.prisma.committeeApprovalEligibleApprover.findMany({
      where: { requestId },
      include: { membership: { include: { contact: { select: { userId: true } } } } },
    });
    const userIds = eligible
      .map((e) => e.membership.contact.userId)
      .filter((id): id is string => id !== null);
    await Promise.all(
      userIds.map((userId) =>
        notifyUser(this.prisma, {
          organisationId,
          userId,
          title,
          entityType: 'CommitteeApprovalRequest',
          entityId: requestId,
        }),
      ),
    );
  }
}
