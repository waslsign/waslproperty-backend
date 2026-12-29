import type { DemoEnquiry } from '@prisma/client';
import type { SendEmailInput } from '../../lib/email.js';

/**
 * The internal sales notification for one stored demo enquiry. Sent only to
 * the configured DEMO_ENQUIRY_NOTIFY_TO mailbox — never to the enquirer.
 * The subject carries the reference only (no personal data): EmailService
 * logs `to` + `subject` whenever a send is suppressed.
 */

const PORTFOLIO_LABELS: Record<DemoEnquiry['portfolioSize'], string> = {
  PORTFOLIO_1_10: '1–10 properties or schemes',
  PORTFOLIO_11_50: '11–50',
  PORTFOLIO_51_200: '51–200',
  PORTFOLIO_201_1000: '201–1,000',
  PORTFOLIO_1000_PLUS: 'More than 1,000',
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderDemoEnquiryNotification(enquiry: DemoEnquiry, to: string): SendEmailInput {
  const rows: Array<[string, string]> = [
    ['Reference', enquiry.reference],
    ['Name', enquiry.fullName],
    ['Work email', enquiry.workEmail],
    ['Company', enquiry.companyName],
    ['Country', enquiry.country],
    ['Portfolio size', PORTFOLIO_LABELS[enquiry.portfolioSize]],
    ['Requirements', enquiry.requirements ?? '—'],
    ['Received', enquiry.createdAt.toISOString()],
  ];
  const htmlRows = rows
    .map(
      ([label, value]) =>
        `<tr><th align="left" style="padding:4px 12px 4px 0;vertical-align:top;">${escapeHtml(label)}</th><td style="padding:4px 0;white-space:pre-wrap;">${escapeHtml(value)}</td></tr>`,
    )
    .join('');
  return {
    to,
    subject: `New demo enquiry ${enquiry.reference}`,
    html: `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:14px;color:#222;"><p>A new demo enquiry was received from the WaslProperty website. No meeting has been booked — please contact the enquirer.</p><table>${htmlRows}</table></div>`,
    text: `A new demo enquiry was received from the WaslProperty website. No meeting has been booked — please contact the enquirer.\n\n${rows.map(([l, v]) => `${l}: ${v}`).join('\n')}\n`,
  };
}
