# Public website demo enquiries

Status: implemented and merged into main. The destination mailbox is `info@waslsign.com`, confirmed by the client on 2026-12-29 as an interim address. Real delivery still requires `EMAIL_SEND_DISABLED` to be off in the deployed environment.

## Purpose

The marketing website's "Book a demo" page collects an enquiry without an account or sign-in. The backend stores it and, once configured, notifies an internal mailbox. The page shows a success state only after the backend accepts the enquiry (202 or 200). It never says a meeting is booked. There is no CRM, calendar or paid service: the enquiry is a database row plus an optional email through the existing `emailService` (`src/lib/email.ts`).

## Contract

`POST /api/v1/public/demo-enquiries`: unauthenticated JSON, documented in OpenAPI (`src/openapi/paths/website-enquiries.paths.ts`, tag "Public website").

| Input | Rule |
| --- | --- |
| `Idempotency-Key` header | UUID, generated once per form session and reused on retry. Missing or invalid → 422 `VALIDATION_ERROR`, `details.fieldErrors["Idempotency-Key"]`. |
| `fullName` | Trimmed, 2–120 characters. |
| `workEmail` | Valid email, at most 254 characters, lower-cased server-side. |
| `companyName` | Trimmed, 2–160 characters. |
| `country` | ISO 3166-1 alpha-2 code (any of the 249 assigned codes), upper-cased. |
| `portfolioSize` | `PORTFOLIO_1_10` \| `PORTFOLIO_11_50` \| `PORTFOLIO_51_200` \| `PORTFOLIO_201_1000` \| `PORTFOLIO_1000_PLUS`. |
| `requirements` | Optional, at most 2000 characters. |
| `privacyAcknowledged` | Must be literally `true`. |
| `website` | Honeypot. Must be empty or absent. |
| `formStartedAt` | Epoch ms when the form rendered (positive integer). |

Unknown body keys are stripped rather than rejected.

| Response | When |
| --- | --- |
| 202 `{ reference, status: "RECEIVED" }` | Stored. Also returned for a silent spam drop (nothing stored). |
| 200 `{ reference, status: "RECEIVED", duplicate: true }` | Same Idempotency-Key with the same body, or the same normalised email + company + portfolio size within 24 h. The existing reference is returned and no row is created. |
| 409 `IDEMPOTENCY_KEY_REUSED` | Same Idempotency-Key with a different body. |
| 422 `VALIDATION_ERROR` | Field errors in the standard error envelope (`details` = `ZodError.flatten()` shape). |
| 429 `RATE_LIMITED` | Per-IP rate limit exceeded. |

References look like `ENQ-K7M4Q2`. They use the platform's public-reference alphabet (`src/lib/public-reference.ts`, no 0/O/1/I), are random, and are not enumerable.

## Spam and abuse protection

- **Rate limit:** per client IP, 5 per 15 minutes and 20 per day (`createDemoEnquiryRateLimiters` in `src/middlewares/authRateLimit.ts`). It is skipped under `NODE_ENV=test`, like every limiter there; the integration test enforces it explicitly with a small budget. It relies on `trust proxy` being correct for the deployment (`app.ts`, production = 1 hop).
- **Honeypot:** a filled `website` field gets a 202 with a plausible reference, but nothing is stored and no email is sent. The bot learns nothing.
- **Minimum fill time:** if `formStartedAt` is less than 3 s before receipt, the request is dropped silently in the same way. Known limitation: `formStartedAt` comes from the browser's clock. If that clock is ahead of the server's, the elapsed time comes out negative, and the request is accepted rather than judged. A clock that is ahead by only a few seconds could still make a genuine fast submission look under 3 s, but a person cannot complete the form that quickly, so the practical risk is negligible.
- Drops are logged at info level with the reason only (`HONEYPOT` / `TOO_FAST`), with no personal data.

## Duplicate protection

- **Idempotency:** `idempotencyKey` is unique. `requestHash` is the sha256 of the canonical, normalised content (name, email, company, country, portfolio size, requirements, acknowledgement). `formStartedAt` and the honeypot are metadata, so they are excluded. A key that only ever produced a duplicate response has no row of its own, so a later different body under that key is checked by the 24 h dedupe, not answered with 409.
- **24 h dedupe:** `dedupeKey` is the sha256 of the normalised email (NFKC, trimmed, whitespace collapsed, lower-case), company (same normalisation) and portfolio size. Submissions are serialised per dedupe key with a transaction-scoped Postgres advisory lock, so two concurrent submissions cannot both insert.

## Notification

- The internal notification is sent only when `DEMO_ENQUIRY_NOTIFY_TO` is set (one email address, validated in `src/config/env.ts`). It goes through `emailService`.
- Outcomes are recorded on the row:
  - `NOT_CONFIGURED`: no mailbox is set.
  - `SUPPRESSED`: `EMAIL_SEND_DISABLED=true` or `NODE_ENV=test`. Nothing is handed to the transport.
  - `SENT`
  - `FAILED`, with a truncated `notificationError`.
  - `PENDING`: exists only between insert and the attempt finishing, or if recording the outcome itself fails.
- A notification failure never fails the request, because the enquiry is already stored.
- **No email is sent to the enquirer.** A confirmation email would be an abuse vector: it would send mail to arbitrary addresses.
- The subject carries only the reference. `EmailService` logs `to` and `subject` when it suppresses a send. The body contains the enquiry details the sales team needs.

## Privacy

Stored in `demo_enquiries`:
- the submitted contact fields;
- country, portfolio size and requirements;
- `privacyAcknowledgedAt`;
- the idempotency/request/dedupe hashes;
- notification outcome;
- `sourceIpHash`;
- `userAgent`, truncated to 256 characters;
- `createdAt`.

- **IP:** the raw IP is never stored. `sourceIpHash` is an HMAC-SHA256 under a key derived from a server secret, with domain separation. A plain hash of an IPv4 address would be trivially reversible. The hash exists only for abuse correlation. Rotating the secret breaks correlation with older rows, which is acceptable.
- **Logs:** this module logs only the reference, outcome and drop reason. It never logs name, email, company, requirements or IP, and the integration test asserts this. The generic HTTP access log (pino-http) records the remote address for every route, as it already did before this change.
- **Access:** no API reads enquiries back. Staff see them through the notification email once configured, or through database access.

## Retention (client decision)

There is no automatic deletion today. The client must decide how long enquiries are kept, for example 12–24 months, or until converted or closed, and whether that needs a scheduled purge. The privacy notice on the website must state the chosen period. Until then, rows are kept indefinitely.

## Open decisions

1. **Destination mailbox:** decided on 2026-12-29: `info@waslsign.com` (interim, until a WaslProperty sales mailbox exists). It is set in `.env.example`. Set it in each deployed environment. Local development keeps `EMAIL_SEND_DISABLED=true`, so enquiries record `SUPPRESSED`.
2. **Retention period** for enquiries, and whether a purge job is needed.
3. Whether staff need an in-app view of enquiries. None exists, by design: no new CRM.
