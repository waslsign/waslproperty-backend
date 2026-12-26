function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface CommitteeApprovalInvitationEmailInput {
  memberName: string;
  organisationName: string;
  propertyName: string;
  subjectLabel: string;
  amountLine: string;
  responseUrl: string;
}

/** Sent to each eligible committee member when a CommitteeApprovalRequest
 * is opened (design doc §9.2 step 1) — the link alone never grants a
 * decision (see renderCommitteeOtpEmail), only read access to the
 * submission pack, mirroring renderRfqInvitationEmail's own "secure link,
 * minimal context" shape. */
export function renderCommitteeApprovalInvitationEmail(
  input: CommitteeApprovalInvitationEmailInput,
): { subject: string; html: string; text: string } {
  const subject = `Committee approval needed: ${input.subjectLabel} — ${input.organisationName}`;

  const html = `
    <div style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; max-width: 480px; margin: 0 auto;">
      <div style="background: #662A6F; padding: 20px 24px; border-radius: 8px 8px 0 0;">
        <span style="color: #ffffff; font-size: 18px; font-weight: 700;">Wasl Property</span>
      </div>
      <div style="border: 1px solid #e5e5e5; border-top: none; padding: 24px; border-radius: 0 0 8px 8px;">
        <p style="font-size: 15px; color: #222;">Hi ${escapeHtml(input.memberName)},</p>
        <p style="font-size: 15px; color: #222;">
          ${escapeHtml(input.organisationName)} needs your committee decision at ${escapeHtml(input.propertyName)}:
        </p>
        <p style="font-size: 16px; font-weight: 600; color: #222;">${escapeHtml(input.subjectLabel)}</p>
        <p style="font-size: 14px; color: #555;">${escapeHtml(input.amountLine)}</p>
        <p style="margin: 24px 0;">
          <a href="${input.responseUrl}" style="background: #662A6F; color: #fff; padding: 10px 20px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 600;">
            Review &amp; decide
          </a>
        </p>
        <p style="font-size: 12px; color: #999;">
          This secure link is unique to you and this request. You'll be asked to verify a one-time
          code sent to this email address before your decision is recorded.
        </p>
      </div>
    </div>
  `;

  const text = [
    `Hi ${input.memberName},`,
    '',
    `${input.organisationName} needs your committee decision at ${input.propertyName}:`,
    input.subjectLabel,
    input.amountLine,
    '',
    `Review & decide: ${input.responseUrl}`,
    '',
    "You'll be asked to verify a one-time code sent to this email address before your decision is recorded.",
  ].join('\n');

  return { subject, html, text };
}

export interface CommitteeOtpEmailInput {
  memberName: string;
  organisationName: string;
  otp: string;
}

/** Sent on every POST .../request-otp call (design doc §9.2 step 3) —
 * deliberately carries nothing about the request's actual subject or
 * amount, since the whole point of the OTP step is identity verification,
 * not a second notification. */
export function renderCommitteeOtpEmail(input: CommitteeOtpEmailInput): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = `Your verification code — ${input.organisationName}`;

  const html = `
    <div style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; max-width: 480px; margin: 0 auto;">
      <div style="background: #662A6F; padding: 20px 24px; border-radius: 8px 8px 0 0;">
        <span style="color: #ffffff; font-size: 18px; font-weight: 700;">Wasl Property</span>
      </div>
      <div style="border: 1px solid #e5e5e5; border-top: none; padding: 24px; border-radius: 0 0 8px 8px;">
        <p style="font-size: 15px; color: #222;">Hi ${escapeHtml(input.memberName)},</p>
        <p style="font-size: 15px; color: #222;">
          Use this code to verify your identity and record your committee decision:
        </p>
        <p style="font-size: 28px; font-weight: 700; letter-spacing: 4px; color: #222; text-align: center; margin: 24px 0;">
          ${escapeHtml(input.otp)}
        </p>
        <p style="font-size: 12px; color: #999;">
          This code expires in 10 minutes and can only be used once. If you didn't request this,
          you can safely ignore this email.
        </p>
      </div>
    </div>
  `;

  const text = [
    `Hi ${input.memberName},`,
    '',
    'Use this code to verify your identity and record your committee decision:',
    input.otp,
    '',
    "This code expires in 10 minutes and can only be used once. If you didn't request this, you can safely ignore this email.",
  ].join('\n');

  return { subject, html, text };
}
