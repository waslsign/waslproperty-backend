export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, statusCode = 400, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class NotFoundError extends AppError {
  /** `code` (optional) — a specific machine-readable error.code for a
   * caller that must branch on the reason (e.g. the M6 governance errors,
   * GovernanceErrorCode below); the HTTP status never changes. */
  constructor(message = 'Resource not found', details?: unknown, code: string = 'NOT_FOUND') {
    super(code, message, 404, details);
  }
}

export class ValidationError extends AppError {
  /** `code` (optional) — a specific machine-readable error.code for a
   * caller that must branch on the reason (e.g. the M6 governance errors,
   * GovernanceErrorCode below); the HTTP status never changes. */
  constructor(message = 'Validation failed', details?: unknown, code: string = 'VALIDATION_ERROR') {
    super(code, message, 422, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', details?: unknown) {
    super('UNAUTHORIZED', message, 401, details);
  }
}

export class ForbiddenError extends AppError {
  /** `code` (optional) — a specific machine-readable error.code for a
   * caller that must branch on the reason (e.g. the M6 governance errors,
   * GovernanceErrorCode below); the HTTP status never changes. */
  constructor(message = 'Not allowed', details?: unknown, code: string = 'FORBIDDEN') {
    super(code, message, 403, details);
  }
}

export class ConflictError extends AppError {
  /** `code` (optional) — a specific machine-readable error.code for a
   * caller that must branch on the reason (e.g. the M6 governance errors,
   * GovernanceErrorCode below); the HTTP status never changes. */
  constructor(message = 'Conflict', details?: unknown, code: string = 'CONFLICT') {
    super(code, message, 409, details);
  }
}

/**
 * M6 final remediation — machine-readable codes for the work order
 * issuance/commitment governance refusals, so the UI can branch on the
 * reason rather than parse messages. Carried as AppError.code; the HTTP
 * status of each error is unchanged.
 */
export const GovernanceErrorCode = {
  /** 403 — over-budget override reason supplied without financials.approve. */
  BUDGET_OVERRIDE_REQUIRES_APPROVAL: 'BUDGET_OVERRIDE_REQUIRES_APPROVAL',
  /** 409 — RESTRICT over-budget (or no approved budget) and no override reason. */
  BUDGET_OVERRIDE_REASON_REQUIRED: 'BUDGET_OVERRIDE_REASON_REQUIRED',
  /** 409 — scheme policy requires committee approval for over-budget spend. */
  OVER_BUDGET_REQUIRES_COMMITTEE: 'OVER_BUDGET_REQUIRES_COMMITTEE',
  /** 422 — financially managed, positive-cost issuance with missing allocation (details.missing). */
  FINANCIAL_ALLOCATION_INCOMPLETE: 'FINANCIAL_ALLOCATION_INCOMPLETE',
  /** 422 — issuance without siteDetailsConfirmed: true. */
  SITE_DETAILS_CONFIRMATION_REQUIRED: 'SITE_DETAILS_CONFIRMATION_REQUIRED',
  /** 409 — governing quote / approval / variation set changed while issuing. */
  ISSUANCE_TERMS_CHANGED: 'ISSUANCE_TERMS_CHANGED',
  /** 409 — resend refused: a newer revised version is still being generated. */
  REVISED_DOCUMENT_PENDING: 'REVISED_DOCUMENT_PENDING',
  /** 409 — resend refused: a newer revised version failed to generate. */
  REVISED_DOCUMENT_FAILED: 'REVISED_DOCUMENT_FAILED',
  /** 409 — manual create/adjust/consume/release/cancel on a lifecycle-managed commitment. */
  COMMITMENT_LIFECYCLE_MANAGED: 'COMMITMENT_LIFECYCLE_MANAGED',
  /** 422 — cancellation with an outstanding commitment and no obligation assessment. */
  OBLIGATION_ASSESSMENT_REQUIRED: 'OBLIGATION_ASSESSMENT_REQUIRED',
  /** 403 — a cancellation release > 0 without financials.manage + financials.approve. */
  COMMITMENT_RELEASE_REQUIRES_FINANCIAL_APPROVAL: 'COMMITMENT_RELEASE_REQUIRES_FINANCIAL_APPROVAL',
  /** 403 — cancelling an issued/committed work order without work_orders.issue. */
  CANCELLATION_REQUIRES_ISSUE_AUTHORITY: 'CANCELLATION_REQUIRES_ISSUE_AUTHORITY',
} as const;
