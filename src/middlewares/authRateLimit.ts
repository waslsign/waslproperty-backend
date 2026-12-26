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
