import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4100),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_ACCESS_SECRET: z.string().min(1, 'JWT_ACCESS_SECRET is required'),
  JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_SECRET: z.string().min(1, 'JWT_REFRESH_SECRET is required'),
  JWT_REFRESH_EXPIRES_IN_DAYS: z.coerce.number().default(30),
  // Empty string means "omit the Domain attribute" (host-only cookie) — see
  // setRefreshCookie in lib/cookies.ts. Required when the frontend and
  // backend are on different registrable domains (e.g. two separate
  // *.onrender.com services), where a shared Domain attribute is neither
  // valid nor desired.
  COOKIE_DOMAIN: z.string().default('localhost'),
  COOKIE_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // 'none' is required (together with COOKIE_SECURE=true) for the refresh
  // cookie to be sent on cross-site requests — e.g. a frontend and backend
  // deployed as separate Render services. Left at the 'lax' default
  // everywhere frontend and backend share a site (local dev, and any
  // same-registrable-domain production setup).
  COOKIE_SAME_SITE: z.enum(['lax', 'none', 'strict']).default('lax'),
  // Comma-separated for staging/prod, where more than one origin (e.g. a
  // local dev frontend and a deployed one) may need to call the same
  // backend. A single value works exactly as before.
  FRONTEND_URL: z.string().default('http://localhost:5174'),
  BACKEND_PUBLIC_URL: z.string().default('http://localhost:4100'),
  LOG_LEVEL: z.string().default('info'),

  INVITE_TOKEN_EXPIRES_IN_HOURS: z.coerce.number().default(72),
  // How long a contractor's own RFQ response link stays valid — deliberately
  // longer than a resident/staff invite (a contractor may need days to
  // price a job), and independent of the quote round's own dueAt (the
  // token can outlive an informal deadline; the round's status, not token
  // expiry, is what actually closes a round to new responses).
  RFQ_TOKEN_EXPIRES_IN_DAYS: z.coerce.number().default(21),

  AWS_REGION: z.string().min(1, 'AWS_REGION is required'),
  S3_BUCKET_NAME: z.string().min(1, 'S3_BUCKET_NAME is required'),
  MAINTENANCE_ATTACHMENT_MAX_FILES: z.coerce.number().default(5),
  MAINTENANCE_ATTACHMENT_MAX_SIZE_MB: z.coerce.number().default(10),
  // Credential evidence (licence scans, Certificates of Currency, ...) — a
  // separate limit from maintenance photos since these are commonly
  // multi-page PDF scans, not single photos.
  CREDENTIAL_DOCUMENT_MAX_SIZE_MB: z.coerce.number().default(15),
  // M4 follow-up — manual quotation attachments (original quotation PDFs +
  // supporting documents). A separate limit from both of the above: more
  // files than a single maintenance photo batch (original + supporting
  // docs together), same per-file ceiling as credential PDFs.
  QUOTE_ATTACHMENT_MAX_FILES: z.coerce.number().default(10),
  QUOTE_ATTACHMENT_MAX_SIZE_MB: z.coerce.number().default(15),
  // Days out from expiry a VERIFIED credential is considered
  // EXPIRING_SOON rather than CURRENT — a sensible central default, not
  // organisation-configurable this milestone (see the compliance
  // milestone report).
  CREDENTIAL_EXPIRING_SOON_DAYS: z.coerce.number().default(30),

  // --- Outbound email ---
  // The one kill switch for every outbound email in the app — checked
  // first, inside EmailService.send() itself, BEFORE any provider is even
  // selected/instantiated (see src/lib/email.ts). This is deliberately the
  // single shared chokepoint every caller (invites, quote-round emails,
  // communications delivery) already funnels through — there is no
  // separate path that could bypass it, and no provider object (SMTP
  // transporter or Resend client) is ever constructed while this is true,
  // so no network connection to a real mail server is ever attempted.
  // EmailService.send() also independently suppresses whenever
  // NODE_ENV === 'test' regardless of this flag (every automated test run
  // is implicitly email-safe without needing to opt in) — this flag is
  // for suppressing a real local dev server too, e.g. while exercising
  // invite/levy-notice flows against a real SMTP account during manual
  // testing. Defaults to "false" — set it explicitly to "true" in .env.
  EMAIL_SEND_DISABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // RESEND_API_KEY is the production/staging transport (Resend's HTTPS
  // API) — required anywhere the platform blocks outbound SMTP ports (e.g.
  // Render's Free Web Service tier blocks 25/465/587 entirely, so SMTP is
  // a hard outage there regardless of which mail provider is behind it).
  // Left unset, EmailService falls back to SMTP, which only ever makes
  // sense in local development. See src/lib/email/selectEmailProvider.ts.
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default('Wasl Property <no-reply@waslproperty.dev>'),

  // SMTP: local-development-only fallback transport (see
  // SmtpEmailProvider). Leave SMTP_HOST unset in development to use an
  // ad-hoc Ethereal test inbox instead of a real mailbox.
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().default('Wasl Property <no-reply@waslproperty.dev>'),

  // --- Public website demo enquiries (docs/architecture/website-demo-enquiries.md) ---
  // The internal mailbox notified of each new "Book a demo" enquiry. Unset
  // (or blank) means no notification is attempted and each enquiry records
  // notificationStatus NOT_CONFIGURED — the enquiry itself is still stored.
  // The client must confirm the destination mailbox before this is set.
  // Never the enquirer: no email is ever sent to the person who submitted.
  DEMO_ENQUIRY_NOTIFY_TO: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : typeof v === 'string' ? v.trim() : v),
    z.string().email('DEMO_ENQUIRY_NOTIFY_TO must be a single valid email address').max(254).optional(),
  ),

  // --- Communications delivery (M9) ---
  // A communication stuck in SENDING past this long (process crashed or
  // restarted mid-delivery, between claiming it and reaching the final
  // SENT/FAILED write — no durable job queue exists here, same
  // documented limitation as Property Document Intelligence's "stuck
  // analysis" recovery) is reclaimed and retried from scratch the next
  // time the scheduler polls, rather than staying stuck forever. Safe to
  // retry: every write deliverOne makes (recipient/delivery rows,
  // per-channel sends) is already idempotent/status-guarded for exactly
  // this resume case — see CommunicationDeliveryService's doc comments.
  COMMUNICATION_SENDING_STUCK_THRESHOLD_MS: z.coerce.number().default(300000),

  // --- WaslSign integration (M9-A) ---
  // Optional: an environment with none of these set simply can't offer
  // SIGNATURE_ONLY / APPROVAL_THEN_SIGNATURE — WaslSignService treats that
  // as "unavailable", never as a hard startup failure.
  //
  // NOTE: WORK_ORDER_WASLSIGN_THRESHOLD_AED / WORK_ORDER_DEFAULT_WORKFLOW_MODE
  // used to live here, deciding whether a quote needed approval/signature
  // purely from a hard-coded AED amount. That was wrong on two counts: it's
  // customer business policy, not deployment config, and it ignored
  // currency entirely. Removed as of the M12 Approval & Acceptance Policy
  // milestone — see src/modules/approval-policy/approval-policy.service.ts,
  // the one remaining source of truth for this decision.
  WASLSIGN_API_BASE_URL: z.string().optional(),
  WASLSIGN_SERVICE_CLIENT_ID: z.string().optional(),
  WASLSIGN_SERVICE_CLIENT_SECRET: z.string().optional(),
  WASLSIGN_WEBHOOK_SECRET: z.string().optional(),

  // --- M16.8: Arrears Reminder Delivery & Scheduling ---
  // HMAC-SHA256 shared secret for the reminder-delivery provider webhook
  // (src/modules/financials/reminder-webhook.controller.ts) — same
  // signed-raw-body verification pattern as WASLSIGN_WEBHOOK_SECRET
  // above. Unset in dev/test; the webhook route 503s rather than ever
  // accepting an unverifiable callback.
  REMINDER_DELIVERY_WEBHOOK_SECRET: z.string().optional(),
  // Maximum dispatch attempts for a FAILED (transient) reminder before it
  // is left for manual-only retry — never auto-retried past this bound.
  REMINDER_DISPATCH_MAX_ATTEMPTS: z.coerce.number().default(3),

  // --- Backoffice / Platform Operations (M10.5) ---
  // Every one of these defaults to the safe/disabled state when absent —
  // production is never accidentally opened up just because a var wasn't
  // set. See src/platform/privacy-policy.ts for how NODE_ENV interacts
  // with BACKOFFICE_PII_MODE (the mode itself isn't a plain default here
  // because "masked in production unless explicitly overridden" depends on
  // NODE_ENV too, not just this one var in isolation).
  BACKOFFICE_PII_MODE: z.enum(['masked', 'full']).optional(),
  BACKOFFICE_RAW_SQL_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  BACKOFFICE_RAW_SQL_WRITE_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  BACKOFFICE_RAW_SQL_UNMASKED_PII_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  BACKOFFICE_SQL_MAX_UPDATE_ROWS: z.coerce.number().default(500),
  BACKOFFICE_SQL_RESULT_ROW_LIMIT: z.coerce.number().default(500),
  BACKOFFICE_SQL_STATEMENT_TIMEOUT_MS: z.coerce.number().default(5000),

  // --- Wasl AI (M14) ---
  // Platform-wide kill switch — one of three ANDed conditions for AI to be
  // usable at all (see AiService.isAiAvailableForUser); defaults off so no
  // deployment accidentally exposes AI just by having a key present.
  AI_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // Only one provider is implemented this milestone (see
  // src/modules/ai/providers) — the field exists so a second provider
  // never requires touching call sites, only provider-factory.ts.
  AI_PROVIDER: z.enum(['deepseek']).default('deepseek'),
  DEEPSEEK_API_KEY: z.string().optional(),
  // Used for the lightweight ROUTINE model-routing tier (most tool-using
  // investigation turns).
  DEEPSEEK_MODEL: z.string().default('deepseek-chat'),
  // Used for the ANALYSIS tier (heavier synthesis, e.g. quote/pattern
  // reasoning over an already-assembled evidence set) — both tiers may
  // point at the same model; this is a routing seam, not a second
  // integration. See providers/provider-factory.ts.
  DEEPSEEK_ANALYSIS_MODEL: z.string().default('deepseek-reasoner'),
  // Reserved for a future milestone — no write action exists yet (M14 is
  // strictly read-only), but the flag is defined now so the eventual
  // PreparedAiAction execution path has a kill switch from day one rather
  // than being retrofitted. Always false until that milestone ships.
  AI_WRITE_ACTIONS_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // Execution budgets — every one fails closed (see
  // src/modules/ai/budget/execution-budget.ts): exceeding any of these
  // ends the turn with a clear "couldn't complete" response, never a
  // fabricated answer.
  AI_MAX_TURNS: z.coerce.number().default(4),
  AI_MAX_TOOL_CALLS: z.coerce.number().default(8),
  AI_MAX_TOOL_CALLS_PER_TOOL: z.coerce.number().default(3),
  AI_TOOL_TIMEOUT_MS: z.coerce.number().default(15000),
  AI_PROVIDER_TIMEOUT_MS: z.coerce.number().default(45000),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().default(2000),
  // Best-effort, single-process rate limiting (src/modules/ai/rate-limit) —
  // not distributed/Redis-backed, since no shared cache layer exists
  // elsewhere in this stack. Sufficient to blunt runaway usage from one
  // deployment instance; documented as a deliberate simplification in the
  // M14 report, not a scaling-safe primitive.
  AI_RATE_LIMIT_PER_USER_PER_HOUR: z.coerce.number().default(30),

  // --- Property Document Intelligence (M15) ---
  // Cost/execution bounds for the document-analysis pipeline — every one
  // fails closed (an exceeded bound ends the analysis as FAILED/
  // REVIEW_REQUIRED, never a silently-truncated "best effort" extraction
  // treated as complete).
  DOCUMENT_ANALYSIS_MAX_FILE_SIZE_MB: z.coerce.number().default(15),
  DOCUMENT_ANALYSIS_MAX_PAGES: z.coerce.number().default(20),
  // Per-page OCR text is truncated to this many characters before being
  // handed to the AI interpretation stage — bounds both AI input size and
  // the stored extraction/provenance payload.
  DOCUMENT_ANALYSIS_MAX_OCR_TEXT_CHARS_PER_PAGE: z.coerce.number().default(6000),
  DOCUMENT_ANALYSIS_MAX_AI_OUTPUT_TOKENS: z.coerce.number().default(3000),
  DOCUMENT_ANALYSIS_OCR_TIMEOUT_MS: z.coerce.number().default(90000),
  DOCUMENT_ANALYSIS_PROVIDER_TIMEOUT_MS: z.coerce.number().default(60000),
  // The whole pipeline (render -> OCR -> AI interpretation -> validation)
  // is abandoned (FAILED) past this — the single top-level bound the async
  // analysis runner enforces around everything else.
  DOCUMENT_ANALYSIS_TOTAL_TIMEOUT_MS: z.coerce.number().default(240000),
  // A document stuck in ANALYSING past this long (server restarted
  // mid-analysis, no job recovery exists — see the M15 report's
  // documented limitation) is treated as FAILED the next time it's read,
  // rather than polling forever.
  DOCUMENT_ANALYSIS_STUCK_THRESHOLD_MS: z.coerce.number().default(300000),

  // --- Intelligent Scheme Onboarding — Phase 1 foundation ---
  ONBOARDING_DOCUMENT_MAX_FILE_SIZE_MB: z.coerce.number().default(25),
  // Durable job runner (ProcessingJob) poll interval and per-claim lease —
  // a CLAIMED/RUNNING job whose lease has expired is reclaimable by any
  // worker on the next poll, which is the whole restart-recovery story
  // (see docs/architecture/onboarding-implementation-backlog.md §1.3).
  ONBOARDING_JOB_POLL_INTERVAL_MS: z.coerce.number().default(5000),
  ONBOARDING_JOB_LEASE_MS: z.coerce.number().default(60000),
  ONBOARDING_JOB_MAX_CONCURRENT: z.coerce.number().default(5),
  ONBOARDING_JOB_TIMEOUT_MS: z.coerce.number().default(30000),

  // --- Intelligent Scheme Onboarding — Phase 2 document intelligence ---
  // The extraction job (OCR + AI interpretation + a possible vision
  // fallback) genuinely needs minutes, not classification's sub-second
  // default — see job-runner.ts's per-job-type timeout/lease override.
  // Reuses DOCUMENT_ANALYSIS_TOTAL_TIMEOUT_MS's own budget (the M15
  // pipeline this extends already proved that bound is enough for a full
  // render->OCR->AI->validate run).
  ONBOARDING_EXTRACTION_JOB_TIMEOUT_MS: z.coerce.number().default(240000),
  ONBOARDING_EXTRACTION_JOB_LEASE_MS: z.coerce.number().default(300000),
  // Fail-closed AI execution budget for document extraction — bounds a
  // stuck retry/vision loop on one document, and total AI spend across one
  // onboarding session, independently of the M14 conversational
  // ExecutionBudget (whose turn/tool-call accounting doesn't fit a
  // one-shot-per-document call shape — see onboarding-implementation-
  // backlog.md's Phase 2 section for why this isn't a literal reuse).
  ONBOARDING_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT: z.coerce.number().default(6),
  ONBOARDING_EXTRACTION_MAX_AI_CALLS_PER_SESSION: z.coerce.number().default(150),
  // Zip-bomb/decompression-bomb and resource-exhaustion guards for XLSX
  // parsing (SheetJS, vendored from the official CDN build — see
  // vendor/xlsx-0.20.3.tgz — rather than the stale/unmaintained npm
  // package; neither this nor exceljs has a clean untrusted-input security
  // record, so these caps are a deliberate second layer, not a formality).
  ONBOARDING_XLSX_MAX_UNCOMPRESSED_BYTES: z.coerce.number().default(50 * 1024 * 1024),
  ONBOARDING_XLSX_MAX_ROWS_PER_SHEET: z.coerce.number().default(20000),
  ONBOARDING_XLSX_PARSE_TIMEOUT_MS: z.coerce.number().default(20000),

  // M5 — AI Quotation Intelligence. Same job-timeout/lease and fail-closed,
  // persisted-AiAuditEvent-counted budget pattern as the onboarding
  // extraction pipeline above, scoped to one quote attachment / one quote
  // instead of one onboarding document / one onboarding session — see
  // quote-extraction.service.ts.
  QUOTE_EXTRACTION_JOB_TIMEOUT_MS: z.coerce.number().default(240000),
  QUOTE_EXTRACTION_JOB_LEASE_MS: z.coerce.number().default(300000),
  QUOTE_EXTRACTION_MAX_AI_CALLS_PER_ATTACHMENT: z.coerce.number().default(6),
  QUOTE_EXTRACTION_MAX_AI_CALLS_PER_QUOTE: z.coerce.number().default(20),
  // Comparison-summary generation is a conversation-shaped (not
  // document-shaped) AI call, budgeted per maintenance request per day
  // rather than per-document/per-session.
  QUOTE_COMPARISON_MAX_AI_CALLS_PER_REQUEST_PER_DAY: z.coerce.number().default(10),

  // --- Vision fallback (M15.1) ---
  // A SEPARATE kill switch from AI_ENABLED — OCR+text-interpretation
  // stays the default path even when general AI is on; vision only runs
  // when this is explicitly true AND a critical field genuinely failed
  // OCR/reconciliation (see nsw-strata-plan/vision-fallback.ts). Fails
  // closed: unset/false means the pipeline behaves exactly as it did
  // before this feature existed.
  DOCUMENT_ANALYSIS_VISION_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // Mirrors AI_PROVIDER's shape (a routing seam, not a built-out router) —
  // the field exists so a second vision vendor never requires touching
  // call sites, only vision-provider-factory.ts.
  VISION_PROVIDER: z.enum(['deepseek']).default('deepseek'),
  // Deliberately a DIFFERENT env var from DEEPSEEK_MODEL/
  // DEEPSEEK_ANALYSIS_MODEL — vision capability must be named explicitly,
  // never inferred just because one of those happens to also be set to a
  // vision-capable model name (see vision-provider.interface.ts's doc
  // comment).
  DEEPSEEK_VISION_MODEL: z.string().default('deepseek-flash'),
  // Bounded: at most this many candidate pages are ever rendered and sent
  // to vision for one document — cost control, never the whole document.
  DOCUMENT_ANALYSIS_VISION_MAX_PAGES: z.coerce.number().default(1),
  DOCUMENT_ANALYSIS_VISION_RENDER_SCALE: z.coerce.number().default(4),
  DOCUMENT_ANALYSIS_VISION_TIMEOUT_MS: z.coerce.number().default(60000),
  DOCUMENT_ANALYSIS_VISION_MAX_OUTPUT_TOKENS: z.coerce.number().default(2000),
  // Bounded retries on an invalid/unparseable vision response — mirrors
  // interpretStrataPlan()'s own retry bound, never open-ended.
  DOCUMENT_ANALYSIS_VISION_MAX_RETRIES: z.coerce.number().default(1),

  // --- M7 (maintenance-m7-architecture-design.md §23.1) ---
  // Fail-closed development switches. Each is honoured only with
  // NODE_ENV=development on a non-hosted deployment (see
  // isHostedDeployment below); setting one anywhere else refuses to boot.
  // DEV_EXTERNAL_LINK_CAPTURE: return raw contractor links / OTP codes in
  // dev responses + logs (M6 document link capture, M7 submission links).
  DEV_EXTERNAL_LINK_CAPTURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // DEV_FAULT_INJECTION: honour `.dev-faults/<name>` marker files
  // (src/lib/devSafety.ts).
  DEV_FAULT_INJECTION: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // Explicit "this process serves real users" signal — any hosted
  // deployment should set it even when other signals already say so.
  DEPLOYMENT_HOSTED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // Lifetime of a contractor submission link (design §8.1, §26 item 14).
  WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS: z.coerce.number().int().min(1).max(30).default(14),
  // AI invoice extraction budget (design §17.1) — AiAuditEvent-counted,
  // same pattern as QUOTE_EXTRACTION_MAX_AI_CALLS_*.
  INVOICE_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT: z.coerce.number().default(2),
  INVOICE_EXTRACTION_MAX_AI_CALLS_PER_WORK_ORDER: z.coerce.number().default(10),
});

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackUrl(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return LOOPBACK_HOSTNAMES.has(host) || host.endsWith('.localhost');
  } catch {
    // Unparseable — cannot prove loopback, so treat as hosted (fail closed).
    return false;
  }
}

/**
 * M7 (design §23.1) — true when this process looks like it serves real
 * users: DEPLOYMENT_HOSTED, COOKIE_SECURE, or any FRONTEND_URL origin /
 * the BACKEND_PUBLIC_URL host that is not loopback.
 */
export function isHostedDeployment(data: {
  DEPLOYMENT_HOSTED: boolean;
  COOKIE_SECURE: boolean;
  FRONTEND_URL: string;
  BACKEND_PUBLIC_URL: string;
}): boolean {
  if (data.DEPLOYMENT_HOSTED || data.COOKIE_SECURE) return true;
  const frontends = data.FRONTEND_URL.split(',').filter((v) => v.trim().length > 0);
  if (frontends.some((origin) => !isLoopbackUrl(origin))) return true;
  return !isLoopbackUrl(data.BACKEND_PUBLIC_URL);
}

const DEV_ONLY_FLAGS = ['DEV_EXTERNAL_LINK_CAPTURE', 'DEV_FAULT_INJECTION'] as const;

// Literal values .env.example ships as placeholders — must never reach any
// environment that isn't a human's own local checkout. Checked outside
// 'development' (so 'test' is covered too, though CI never uses these).
const KNOWN_PLACEHOLDER_JWT_SECRETS = new Set(['change_me_access', 'change_me_refresh']);
// Deliberately only enforced for NODE_ENV === 'production' (which is also
// what this platform's staging deployments run under — there's no
// separate 'staging' NODE_ENV value): test fixtures intentionally use
// short, fixed secrets for determinism, and that's fine since nothing
// about a local/CI test run is reachable by anyone else.
const MIN_PRODUCTION_SECRET_LENGTH = 32;

// Exported so tests can exercise the exact validation logic (placeholder
// rejection, minimum secret length, cookie security) with arbitrary mock
// input, without ever calling safeParse(process.env) themselves — doing
// that directly would risk the process.exit(1) below on a deliberately
// invalid test case.
export const envValidationSchema = envSchema.superRefine((data, ctx) => {
  const jwtSecretFields = [
    ['JWT_ACCESS_SECRET', data.JWT_ACCESS_SECRET],
    ['JWT_REFRESH_SECRET', data.JWT_REFRESH_SECRET],
  ] as const;

  if (data.NODE_ENV !== 'development') {
    for (const [field, value] of jwtSecretFields) {
      if (KNOWN_PLACEHOLDER_JWT_SECRETS.has(value)) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} is still the .env.example placeholder value — set a real secret before running outside local development`,
        });
      }
    }
  }

  if (data.NODE_ENV === 'production') {
    for (const [field, value] of jwtSecretFields) {
      if (value.length < MIN_PRODUCTION_SECRET_LENGTH) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production (got ${value.length})`,
        });
      }
    }
    if (data.COOKIE_SECURE !== true) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECURE'],
        message:
          'COOKIE_SECURE must be true in production — refresh/platform cookies must never be sent over plain HTTP',
      });
    }
  }

  // Independent of NODE_ENV: browsers reject a SameSite=None cookie that
  // isn't also Secure outright, so this combination is never valid,
  // staging/cross-origin deployments included (they still need
  // COOKIE_SECURE=true alongside COOKIE_SAME_SITE=none — this check
  // doesn't add a new requirement, it just fails fast instead of silently
  // shipping a cookie no browser will ever accept).
  if (data.COOKIE_SAME_SITE === 'none' && data.COOKIE_SECURE !== true) {
    ctx.addIssue({
      code: 'custom',
      path: ['COOKIE_SAME_SITE'],
      message:
        'COOKIE_SAME_SITE=none requires COOKIE_SECURE=true — browsers reject None without Secure',
    });
  }

  // M7 (design §23.1) — development switches fail closed: refuse to boot
  // when one is enabled outside NODE_ENV=development or on a hosted
  // deployment.
  const hosted = isHostedDeployment(data);
  for (const flag of DEV_ONLY_FLAGS) {
    if (data[flag] !== true) continue;
    if (data.NODE_ENV !== 'development') {
      ctx.addIssue({
        code: 'custom',
        path: [flag],
        message: `${flag} may only be enabled with NODE_ENV=development`,
      });
    } else if (hosted) {
      ctx.addIssue({
        code: 'custom',
        path: [flag],
        message: `${flag} must never be enabled in a hosted environment`,
      });
    }
  }
});

const parsed = envValidationSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;

if (env.NODE_ENV === 'development' && isHostedDeployment(env)) {
  // Not fatal (a hosted dev/staging box is legitimate) — but every dev-only
  // switch above is refused here, and this makes the reason visible.
  console.warn(
    'NODE_ENV=development on a hosted deployment (DEPLOYMENT_HOSTED / COOKIE_SECURE / non-loopback URL) — development switches are disabled',
  );
}
