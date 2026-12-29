import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

/**
 * Anti-brute-force throttling for the two sensitive, unauthenticated auth
 * endpoints. argon2 already makes each password check slow, but nothing
 * previously bounded HOW MANY attempts a single client could make — see
 * the engineering audit's auth/session finding. Keyed by client IP
 * (express-rate-limit's default keyGenerator, IPv6-safe) — correct only
 * once `trust proxy` is configured for the real deployment topology, see
 * app.ts. Refresh is deliberately NOT given the same treatment here: its
 * token is a 384-bit random value (see lib/tokens.ts), not a password —
 * brute-forcing it is computationally infeasible, so the same "slow down
 * guessing" rationale doesn't apply.
 *
 * Disabled during automated tests (`skip`) — the integration suite calls
 * register/login hundreds of times across files sharing one process/IP,
 * which would otherwise make the suite itself look like the exact attack
 * this exists to stop. The rate-limiting behaviour itself is covered by
 * test/unit/authRateLimit.test.ts against a limiter built with the same
 * options but without this skip.
 */
const skipInTest = () => env.NODE_ENV === 'test';

export function createLoginRateLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many login attempts. Please wait a few minutes and try again.',
      },
    },
  });
}

export function createRegisterRateLimiter() {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many registration attempts. Please wait a while and try again.',
      },
    },
  });
}

export const loginRateLimiter = createLoginRateLimiter();
export const registerRateLimiter = createRegisterRateLimiter();

/**
 * M3 external committee approval (design doc §9.4) — token-keyed, not
 * IP-keyed: the attacker-controlled dimension here is "how many OTPs can
 * be requested for one stolen/guessed link," which a per-IP limit alone
 * wouldn't bound (a single IP could still spray requests across many
 * tokens). `keyGenerator` reads the token straight out of the URL param,
 * so express-rate-limit's own store buckets attempts per token rather
 * than per client.
 */
export function createCommitteeOtpRequestRateLimiter() {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    keyGenerator: (req) => `committee-otp:${req.params.token}`,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many verification code requests for this link. Please wait before trying again.',
      },
    },
  });
}

/**
 * Defense in depth alongside the token-keyed limiter above — bounds pure
 * brute force against many different tokens from one source (§9.4's
 * "IP-based defense in depth" row). Separate instances for /request-otp
 * and /decide (same shape as createLoginRateLimiter, deliberately not the
 * shared `loginRateLimiter` singleton, so this subsystem's limits never
 * interact with /auth/login's).
 */
export function createCommitteeExternalIpRateLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many attempts from this network. Please wait a few minutes and try again.',
      },
    },
  });
}

/**
 * M4 — bounds a contractor's own clarification-reply endpoint, the one
 * new write rfq-public.routes.ts gains in this milestone (every other
 * route there has never had a limiter at all — see the M4 architecture
 * design doc's audit). Token-keyed, mirroring
 * createCommitteeOtpRequestRateLimiter's exact shape: a message thread is
 * lower-stakes than an OTP request, so the bound is looser (20/hour vs
 * 5/hour), but still a bound.
 */
export function createContractorClarificationRateLimiter() {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    keyGenerator: (req) => `rfq-clarification:${req.params.token}`,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many messages sent for this link. Please wait before trying again.',
      },
    },
  });
}

/**
 * M6 final remediation (design doc §20.8) — the public contractor
 * work-order-document link. Same two-layer shape as the committee external
 * routes: a per-IP bound against spraying guessed tokens, and a per-token
 * bound on how many short-lived download URLs one link can mint.
 */
export function createWorkOrderDocumentAccessIpRateLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many attempts from this network. Please wait a few minutes and try again.',
      },
    },
  });
}

export function createWorkOrderDocumentDownloadRateLimiter() {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    keyGenerator: (req) => `wo-document:${req.params.token}`,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many downloads for this link. Please wait before trying again.',
      },
    },
  });
}

/**
 * M7 (maintenance-m7-architecture-design.md §8.2) — the public contractor
 * work-order submission link. Same layered shape as the committee and M6
 * document-link limiters: a per-IP bound on every route (one instance per
 * route), a token-keyed bound on OTP requests (committee OTP shape), and a
 * token-keyed bound on upload URLs.
 */
export function createWorkOrderSubmissionIpRateLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many attempts from this network. Please wait a few minutes and try again.',
      },
    },
  });
}

export function createWorkOrderSubmissionOtpRateLimiter() {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    keyGenerator: (req) => `wo-submission-otp:${req.params.token}`,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many verification code requests for this link. Please wait before trying again.',
      },
    },
  });
}

export function createWorkOrderSubmissionUploadRateLimiter() {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest,
    keyGenerator: (req) => `wo-submission-upload:${req.params.token}`,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many uploads for this link. Please wait before trying again.',
      },
    },
  });
}

/**
 * Public website demo enquiries (docs/architecture/website-demo-enquiries.md)
 * — unauthenticated and reachable by anyone, so bounded per client IP at two
 * horizons: a short burst window (5 / 15 min) and a daily cap (20 / day).
 * Keyed by client IP (the default, IPv6-safe keyGenerator; each instance
 * has its own store). Same shape and test skip as every limiter above; `enforceInTest` and the
 * limit overrides exist only so the integration test can exercise the real
 * factory's 429 behaviour with a tiny budget.
 */
interface DemoEnquiryLimiterOptions {
  enforceInTest?: boolean;
  shortLimit?: number;
  dailyLimit?: number;
}

const DEMO_ENQUIRY_RATE_LIMITED = {
  error: {
    code: 'RATE_LIMITED',
    message: 'Too many enquiries from this network. Please wait a while and try again.',
  },
};

export function createDemoEnquiryRateLimiters(options: DemoEnquiryLimiterOptions = {}) {
  const skip = options.enforceInTest ? () => false : skipInTest;
  return [
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: options.shortLimit ?? 5,
      standardHeaders: true,
      legacyHeaders: false,
      skip,
      message: DEMO_ENQUIRY_RATE_LIMITED,
    }),
    rateLimit({
      windowMs: 24 * 60 * 60 * 1000,
      limit: options.dailyLimit ?? 20,
      standardHeaders: true,
      legacyHeaders: false,
      skip,
      message: DEMO_ENQUIRY_RATE_LIMITED,
    }),
  ];
}
