import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { notifyOrgStaff } from '../notifications/notifications.js';
import { resolveCompletionPolicy } from '../work-orders/completion-requirements.js';

/**
 * M7 (maintenance-m7-architecture-design.md §18.5) — optional reporter
 * feedback after completion acceptance, and the reporter-safe completion
 * fields on the resident request view. Neither ever exposes contractor,
 * cost, invoice, payment, evidence or committee data.
 */
export class MaintenanceCompletionFeedbackService {
  constructor(private readonly prisma: PrismaClient) {}

  private async completedWorkOrder(organisationId: string, maintenanceRequestId: string) {
    return this.prisma.workOrder.findFirst({
      where: { organisationId, maintenanceRequestId, status: 'COMPLETED' },
      orderBy: { completedAt: 'desc' },
      select: { id: true, propertyId: true, completedAt: true, spaceId: true },
    });
  }

  /** Fields merged into the resident (reporter) request view. */
  async residentCompletionFields(organisationId: string, request: { id: string; propertyId: string }, userId: string) {
    const workOrder = await this.completedWorkOrder(organisationId, request.id);
    if (!workOrder) return { workOrderCompletedAt: null, completionFeedbackRequested: false, completionFeedback: null };
    const [policy, feedback] = await Promise.all([
      resolveCompletionPolicy(this.prisma, organisationId, request.propertyId),
      this.prisma.maintenanceCompletionFeedback.findUnique({
        where: { maintenanceRequestId_userId: { maintenanceRequestId: request.id, userId } },
        select: { rating: true, comment: true, createdAt: true },
      }),
    ]);
    return {
      workOrderCompletedAt: workOrder.completedAt,
      completionFeedbackRequested: Boolean(policy.policy?.requestReporterFeedback) && !feedback,
      completionFeedback: feedback,
    };
  }

  /** POST /maintenance-requests/:id/completion-feedback — reporter only
   * (anyone else, or another organisation: 404), once, after acceptance,
   * when the applicable policy requests reporter feedback. */
  async submit(organisationId: string, auth: AuthContext, maintenanceRequestId: string, input: { rating: number; comment?: string }) {
    const request = await this.prisma.maintenanceRequest.findFirst({
      where: { id: maintenanceRequestId, organisationId },
      select: { id: true, title: true, propertyId: true, spaceId: true, reportedByUserId: true },
    });
    if (!request || request.reportedByUserId !== auth.userId) throw new NotFoundError('Maintenance request not found');
    const workOrder = await this.completedWorkOrder(organisationId, request.id);
    if (!workOrder) throw new ConflictError('Feedback can be given once the work has been completed.');
    const policy = await resolveCompletionPolicy(this.prisma, organisationId, request.propertyId);
    if (!policy.policy?.requestReporterFeedback) {
      throw new ConflictError('Completion feedback is not being collected for this property.');
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const feedback = await tx.maintenanceCompletionFeedback.create({
          data: {
            organisationId,
            maintenanceRequestId: request.id,
            workOrderId: workOrder.id,
            userId: auth.userId,
            rating: input.rating,
            comment: input.comment ?? null,
          },
        });
        await recordActivity(tx, {
          organisationId,
          propertyId: request.propertyId,
          spaceId: request.spaceId,
          actorUserId: auth.userId,
          eventType: 'MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED',
          entityType: 'MaintenanceRequest',
          entityId: request.id,
          title: `Completion feedback received (${input.rating}/5): ${request.title}`,
          description: input.comment ?? null,
          metadata: { feedbackId: feedback.id, workOrderId: workOrder.id, rating: input.rating },
        });
        await notifyOrgStaff(
          tx,
          organisationId,
          {
            title: `Resident feedback (${input.rating}/5): ${request.title}`,
            body: input.comment ?? null,
            entityType: 'MaintenanceRequest',
            entityId: request.id,
          },
          { excludeUserId: auth.userId },
        );
        return { id: feedback.id, rating: feedback.rating, comment: feedback.comment, createdAt: feedback.createdAt };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError('You have already given feedback on this request.');
      }
      throw error;
    }
  }
}
