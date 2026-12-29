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
  /** `code` (optional, M7) — a specific machine-readable error.code (e.g.
   * SUBMISSION_VERIFICATION_REQUIRED); the HTTP status never changes. */
  constructor(message = 'Authentication required', details?: unknown, code: string = 'UNAUTHORIZED') {
    super(code, message, 401, details);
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

  // --- M7 (maintenance-m7-architecture-design.md; implementation contract §5) ---
  // Completion and evidence
  /** 409 — PATCH /status to COMPLETED; completion goes through acceptance. */
  COMPLETION_ACCEPTANCE_REQUIRED: 'COMPLETION_ACCEPTANCE_REQUIRED',
  /** 409 — completion action not allowed in the work order's current status. */
  COMPLETION_NOT_ALLOWED_IN_STATUS: 'COMPLETION_NOT_ALLOWED_IN_STATUS',
  /** 422 — mandatory completion requirements unsatisfied (details.missing). */
  COMPLETION_REQUIREMENTS_UNSATISFIED: 'COMPLETION_REQUIREMENTS_UNSATISFIED',
  /** 409 — the requirement's exception policy is NOT_ALLOWED. */
  REQUIREMENT_EXCEPTION_NOT_PERMITTED: 'REQUIREMENT_EXCEPTION_NOT_PERMITTED',
  /** 422 — uploaded evidence file failed size / type / magic-byte checks. */
  EVIDENCE_FILE_INVALID: 'EVIDENCE_FILE_INVALID',
  /** 409 — the work order has a financial closeout; it is frozen. */
  WORK_ORDER_FINANCIALLY_CLOSED: 'WORK_ORDER_FINANCIALLY_CLOSED',
  // External submissions
  /** 409 — a submission link cannot be issued for this work order. */
  SUBMISSION_LINK_NOT_ALLOWED: 'SUBMISSION_LINK_NOT_ALLOWED',
  /** 401 — the external submission needs OTP verification / a valid session. */
  SUBMISSION_VERIFICATION_REQUIRED: 'SUBMISSION_VERIFICATION_REQUIRED',
  /** 403 — the token does not grant this purpose. */
  SUBMISSION_PURPOSE_NOT_GRANTED: 'SUBMISSION_PURPOSE_NOT_GRANTED',
  /** 422 — an external write without an Idempotency-Key header. */
  SUBMISSION_IDEMPOTENCY_KEY_REQUIRED: 'SUBMISSION_IDEMPOTENCY_KEY_REQUIRED',
  /** 409 — the same Idempotency-Key reused with a different request. */
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  /** 409 — the link's submission / upload cap was reached. */
  SUBMISSION_LIMIT_REACHED: 'SUBMISSION_LIMIT_REACHED',
  // Contractor ↔ supplier
  /** 409 — an active link already exists for (contractor, property). */
  CONTRACTOR_SUPPLIER_LINK_EXISTS: 'CONTRACTOR_SUPPLIER_LINK_EXISTS',
  /** 409 — the link is used by a DRAFT work order invoice. */
  CONTRACTOR_SUPPLIER_LINK_IN_USE: 'CONTRACTOR_SUPPLIER_LINK_IN_USE',
  /** 409 — the supplier is inactive or not on this property. */
  SUPPLIER_NOT_ELIGIBLE: 'SUPPLIER_NOT_ELIGIBLE',
  // Invoices
  /** 409 — same supplier + normalised invoice number already exists. */
  DUPLICATE_INVOICE_NUMBER: 'DUPLICATE_INVOICE_NUMBER',
  /** 409 — the same invoice document (sha256) is already linked. */
  DUPLICATE_INVOICE_DOCUMENT: 'DUPLICATE_INVOICE_DOCUMENT',
  /** 409 — the invoice is not DRAFT. */
  INVOICE_NOT_DRAFT: 'INVOICE_NOT_DRAFT',
  /** 409 — the invoice was already approved (different idempotency key). */
  INVOICE_ALREADY_APPROVED: 'INVOICE_ALREADY_APPROVED',
  /** 409 — the invoice's work order link changed during generic approval; retry. */
  INVOICE_LINK_CHANGED: 'INVOICE_LINK_CHANGED',
  /** 409 — matching has blocking findings (details.findings). */
  INVOICE_MATCH_BLOCKED: 'INVOICE_MATCH_BLOCKED',
  /** 409 — warning findings not acknowledged (details.unacknowledged). */
  MATCH_WARNINGS_NOT_ACKNOWLEDGED: 'MATCH_WARNINGS_NOT_ACKNOWLEDGED',
  /** 422 — invoice fund / account / budget allocation disagrees with the commitment. */
  ALLOCATION_MISMATCH: 'ALLOCATION_MISMATCH',
  /** 409 — the invoice cannot be reversed in its current state. */
  INVOICE_NOT_REVERSIBLE: 'INVOICE_NOT_REVERSIBLE',
  /** 409 — the invoice has APPLIED payment allocations; reverse them first. */
  INVOICE_HAS_PAYMENTS: 'INVOICE_HAS_PAYMENTS',
  // GST and valuation basis (ADR-035)
  /** 409 — a GST registration period starting on/before an approved invoice date. */
  GST_REGISTRATION_BACKDATED: 'GST_REGISTRATION_BACKDATED',
  /** 409 — a GST registration period not after the open period's start. */
  GST_REGISTRATION_OVERLAP: 'GST_REGISTRATION_OVERLAP',
  /** 409 — basis correction refused (consumed > 0 or already GST_EXCLUSIVE). */
  VALUATION_BASIS_CORRECTION_NOT_POSSIBLE: 'VALUATION_BASIS_CORRECTION_NOT_POSSIBLE',
  /** 422 — basis correction value outside [floor(gross/1.1), gross]. */
  VALUATION_BASIS_CORRECTION_OUT_OF_RANGE: 'VALUATION_BASIS_CORRECTION_OUT_OF_RANGE',
  /** 422 — a variation needs amountDeltaExclGst + gstAmountDelta. */
  VARIATION_GST_BREAKOUT_REQUIRED: 'VARIATION_GST_BREAKOUT_REQUIRED',
  // Cancelled work orders and closeout (ADR-036)
  /** 409 — obligation exception does not apply to this work order / invoice. */
  OBLIGATION_EXCEPTION_NOT_APPLICABLE: 'OBLIGATION_EXCEPTION_NOT_APPLICABLE',
  /** 409 — the server-computed shortfall differs from expectedAdditionalAmount. */
  OBLIGATION_EXCEPTION_AMOUNT_CHANGED: 'OBLIGATION_EXCEPTION_AMOUNT_CHANGED',
  /** 422 — financial closeout checks failed (details.checks). */
  FINANCIAL_CLOSEOUT_BLOCKED: 'FINANCIAL_CLOSEOUT_BLOCKED',
  /** 409 — expectedReleaseAmount differs from the outstanding under the lock. */
  CLOSEOUT_RELEASE_AMOUNT_CHANGED: 'CLOSEOUT_RELEASE_AMOUNT_CHANGED',
  /** 409 — a closeout already exists for this work order. */
  CLOSEOUT_ALREADY_RECORDED: 'CLOSEOUT_ALREADY_RECORDED',
  /** 409 — no commitment and no linked invoices: nothing to close out. */
  CLOSEOUT_NOT_APPLICABLE: 'CLOSEOUT_NOT_APPLICABLE',
  /** 403 — closeout needs financials.manage + financials.approve. */
  CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL: 'CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL',
  // Cost freeze (design §2.3 D4)
  /** 409 — estimatedCost is the authorised original amount from issuance on. */
  AUTHORISED_AMOUNT_FROZEN: 'AUTHORISED_AMOUNT_FROZEN',
  /** 409 — actualCost is derived from approved invoices once financially tracked. */
  ACTUAL_COST_DERIVED: 'ACTUAL_COST_DERIVED',
  // Committee relevance (design §23.2)
  /** 409 — the committee's over-budget approval does not cover the current shortfall. */
  OVER_BUDGET_COMMITTEE_APPROVAL_STALE: 'OVER_BUDGET_COMMITTEE_APPROVAL_STALE',
  // Maintenance request lifecycle (M8 rehearsal fix D-06)
  /** 409 — work arranged (work order / quote round / award) on a rejected, cancelled or closed request. */
  MAINTENANCE_REQUEST_CLOSED_FOR_WORK: 'MAINTENANCE_REQUEST_CLOSED_FOR_WORK',
  // AI
  /** 503 — AI extraction requested while AI is unavailable / disabled. */
  AI_UNAVAILABLE: 'AI_UNAVAILABLE',
} as const;
