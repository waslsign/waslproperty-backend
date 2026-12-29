import type { MaintenanceRequestStatus } from '@prisma/client';
import { ConflictError, GovernanceErrorCode } from '../../errors/AppError.js';

/** The maintenance request statuses with no outgoing transition (see
 * MaintenanceService's VALID_TRANSITIONS): the job is over, so no work can
 * be arranged on it any more. */
const TERMINAL_REQUEST_STATUSES = new Set<MaintenanceRequestStatus>(['REJECTED', 'CANCELLED', 'CLOSED']);

const terminalLabel: Record<string, string> = {
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
  CLOSED: 'closed',
};

/**
 * M8 rehearsal fix D-06 — refuses to arrange work (a Direct Work order, a
 * quote round, a follow-up round or an award) on a rejected, cancelled or
 * closed maintenance request. Before this, POST /work-orders on a REJECTED
 * request created a DRAFT work order and told the resident "Work has
 * started on your request". 409 MAINTENANCE_REQUEST_CLOSED_FOR_WORK.
 */
export function assertRequestOpenForWork(request: { status: MaintenanceRequestStatus }) {
  if (TERMINAL_REQUEST_STATUSES.has(request.status)) {
    throw new ConflictError(
      `This request was ${terminalLabel[request.status]} — work can no longer be arranged on it.`,
      undefined,
      GovernanceErrorCode.MAINTENANCE_REQUEST_CLOSED_FOR_WORK,
    );
  }
}
