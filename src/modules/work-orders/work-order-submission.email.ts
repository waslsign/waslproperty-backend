import { emailService, isEmailSendSuppressed, type SendEmailInput } from '../../lib/email.js';
import { logger } from '../../lib/logger.js';

/**
 * M7 (design §8, §20) — contractor emails for the external submission
 * link. None of them carries an amount; the changes-requested email carries
 * only the reviewer's reason. Delivery is recorded truthfully: SUPPRESSED
 * when the environment's kill switch (EMAIL_SEND_DISABLED / NODE_ENV=test)
 * is on — never reported as SENT.
 */

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function frame(bodyHtml: string): string {
  return `
    <div style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; max-width: 480px; margin: 0 auto;">
      <div style="background: #662A6F; padding: 20px 24px; border-radius: 8px 8px 0 0;">
        <span style="color: #ffffff; font-size: 18px; font-weight: 700;">Wasl Property</span>
      </div>
      <div style="border: 1px solid #e5e5e5; border-top: none; padding: 24px; border-radius: 0 0 8px 8px; font-size: 15px; color: #222;">
        ${bodyHtml}
      </div>
    </div>`;
}

export type EmailOutcome = { status: 'SENT' | 'FAILED' | 'SUPPRESSED'; error: string | null };

/** Sends unless suppressed; never throws. */
export async function sendTruthfully(input: SendEmailInput): Promise<EmailOutcome> {
  if (isEmailSendSuppressed()) return { status: 'SUPPRESSED', error: null };
  try {
    await emailService.send(input);
    return { status: 'SENT', error: null };
  } catch (error) {
    logger.error({ err: error }, 'Failed to send work order submission email');
    return { status: 'FAILED', error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

export function renderSubmissionLinkEmail(input: {
  contractorName: string;
  organisationName: string;
  propertyName: string;
  workOrderReference: string;
  workOrderTitle: string;
  purposes: Array<'COMPLETION_FEEDBACK' | 'INVOICE'>;
  message: string | null;
  link: string;
  expiresAt: Date;
}) {
  const wants = [
    input.purposes.includes('COMPLETION_FEEDBACK') ? 'progress or completion details (notes, photos and documents)' : null,
    input.purposes.includes('INVOICE') ? 'your invoice' : null,
  ]
    .filter(Boolean)
    .join(' and ');
  const expires = input.expiresAt.toISOString().slice(0, 10);
  const subject = `${input.organisationName}: please submit ${wants.startsWith('your') ? 'your invoice' : 'a work update'} — ${input.workOrderReference}`;
  const html = frame(`
    <p>Hi ${escapeHtml(input.contractorName)},</p>
    <p>${escapeHtml(input.organisationName)} has asked you to submit ${escapeHtml(wants)} for work order
      <strong>${escapeHtml(input.workOrderReference)} — ${escapeHtml(input.workOrderTitle)}</strong> at ${escapeHtml(input.propertyName)}.</p>
    ${input.message ? `<p style="color:#555;">“${escapeHtml(input.message)}”</p>` : ''}
    <p style="margin: 24px 0;"><a href="${input.link}" style="background:#662A6F;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;">Open secure submission page</a></p>
    <p style="font-size: 13px; color: #777;">This link is for you only and expires on ${expires}. You will be asked for a one-time code sent to this email address before you can submit. It stops working if the work order is cancelled or reassigned.</p>`);
  const text = `${input.organisationName} has asked you to submit ${wants} for work order ${input.workOrderReference} — ${input.workOrderTitle} at ${input.propertyName}.${input.message ? `\n\n"${input.message}"` : ''}\n\nOpen the secure submission page: ${input.link}\n\nThis link is for you only and expires on ${expires}. You will be asked for a one-time code sent to this email address before you can submit.`;
  return { subject, html, text };
}

export function renderSubmissionOtpEmail(input: { contractorName: string; organisationName: string; otp: string }) {
  const subject = `Your verification code: ${input.otp}`;
  const html = frame(`
    <p>Hi ${escapeHtml(input.contractorName)},</p>
    <p>Your one-time code for submitting a work update to ${escapeHtml(input.organisationName)} is:</p>
    <p style="font-size: 28px; font-weight: 700; letter-spacing: 4px;">${input.otp}</p>
    <p style="font-size: 13px; color: #777;">It expires in 10 minutes. If you did not request it, ignore this email.</p>`);
  const text = `Your one-time code for submitting a work update to ${input.organisationName} is ${input.otp}. It expires in 10 minutes.`;
  return { subject, html, text };
}

export function renderChangesRequestedEmail(input: {
  contractorName: string;
  organisationName: string;
  workOrderReference: string;
  workOrderTitle: string;
  reason: string;
}) {
  const subject = `Changes requested — ${input.workOrderReference}`;
  const html = frame(`
    <p>Hi ${escapeHtml(input.contractorName)},</p>
    <p>${escapeHtml(input.organisationName)} reviewed your completion report for <strong>${escapeHtml(input.workOrderReference)} — ${escapeHtml(input.workOrderTitle)}</strong> and asked for changes:</p>
    <p style="color:#555;">“${escapeHtml(input.reason)}”</p>
    <p>Use the secure submission link you were sent earlier to submit an updated report.</p>`);
  const text = `${input.organisationName} reviewed your completion report for ${input.workOrderReference} — ${input.workOrderTitle} and asked for changes: "${input.reason}". Use the secure submission link you were sent earlier to submit an updated report.`;
  return { subject, html, text };
}

export function renderSubmissionRejectedEmail(input: {
  contractorName: string;
  organisationName: string;
  workOrderReference: string;
  reason: string;
}) {
  const subject = `Invoice submission not accepted — ${input.workOrderReference}`;
  const html = frame(`
    <p>Hi ${escapeHtml(input.contractorName)},</p>
    <p>${escapeHtml(input.organisationName)} could not accept your invoice submission for <strong>${escapeHtml(input.workOrderReference)}</strong>:</p>
    <p style="color:#555;">“${escapeHtml(input.reason)}”</p>`);
  const text = `${input.organisationName} could not accept your invoice submission for ${input.workOrderReference}: "${input.reason}".`;
  return { subject, html, text };
}
