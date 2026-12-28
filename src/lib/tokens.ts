import { createHash, randomBytes, randomInt } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import type { OrgRole, PlatformRole } from '@prisma/client';

export interface AccessTokenPayload {
  sub: string;
  sessionType: 'CUSTOMER';
  organisationId: string;
  /** null for a resident session — see AuthService for the staff/resident distinction. */
  orgRole: OrgRole | null;
  /** Set only for a resident session (a User linked to a PropertyContact, not an OrganisationMembership). */
  propertyContactId?: string | null;
}

/**
 * A Backoffice session for a WaslProperty Employee — never carries an
 * organisationId or orgRole, and `sub` is an Employee.id, never a User.id
 * (Employee is a fully separate identity, not a User extension — see the
 * Employee model). Capabilities are resolved once, at issue time, from the
 * central role->capability map (see src/platform/capabilities.ts) and
 * embedded here so the backend never has to re-derive them ad hoc per
 * request, while still checking them on every request.
 */
export interface PlatformAccessTokenPayload {
  sub: string;
  sessionType: 'PLATFORM';
  username: string;
  platformRole: PlatformRole;
  platformCapabilities: string[];
}

export type AnyAccessTokenPayload = AccessTokenPayload | PlatformAccessTokenPayload;

export function signAccessToken(payload: AccessTokenPayload): string {
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

export function signPlatformAccessToken(payload: PlatformAccessTokenPayload): string {
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

/**
 * Verifies the JWT signature only — does not assume either payload shape.
 * `authenticate` and `authenticatePlatform` each narrow by `sessionType`
 * and reject the shape they don't expect; this is what makes a customer
 * token unusable on `/backoffice/*` and a platform token unusable on every
 * existing customer route.
 */
export function verifyAnyAccessToken(token: string): AnyAccessTokenPayload {
  return jwt.verify(token, env.JWT_ACCESS_SECRET) as unknown as AnyAccessTokenPayload;
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  const payload = verifyAnyAccessToken(token);
  if (payload.sessionType !== 'CUSTOMER') {
    throw new Error('Not a customer session token');
  }
  return payload;
}

export function verifyPlatformAccessToken(token: string): PlatformAccessTokenPayload {
  const payload = verifyAnyAccessToken(token);
  if (payload.sessionType !== 'PLATFORM') {
    throw new Error('Not a platform session token');
  }
  return payload;
}

export function generateRefreshToken(): string {
  return randomBytes(48).toString('hex');
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function refreshTokenExpiresAt(): Date {
  const days = env.JWT_REFRESH_EXPIRES_IN_DAYS;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

/**
 * Raw invite tokens are only ever emailed to the resident and returned once
 * at issuance — only their sha256 hash is persisted (ContactInvite.tokenHash),
 * mirroring the refresh-token hashing above.
 */
export function generateInviteToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function inviteTokenExpiresAt(): Date {
  const hours = env.INVITE_TOKEN_EXPIRES_IN_HOURS;
  return new Date(Date.now() + hours * 60 * 60 * 1000);
}

/**
 * A contractor's own secure link into one QuoteRoundInvitation — same
 * shape/security posture as an invite token (high-entropy, sha256-hashed
 * at rest, only the raw value ever leaves the server in the RFQ
 * notification), scoped to exactly that one invitation via
 * QuoteRoundInvitation.tokenHash, never anything broader.
 */
export function generateRfqToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashRfqToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function rfqTokenExpiresAt(): Date {
  const days = env.RFQ_TOKEN_EXPIRES_IN_DAYS;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

/**
 * A committee member's own secure link into one CommitteeApprovalRequest
 * (M3 design doc §3.6/§9) — same hashed-at-rest shape as the RFQ token
 * above, but, per §9.1, bearer possession alone is never sufficient to
 * cast a binding decision through it; see requestOtp/verifyOtp below for
 * the added identity step this token's OTP fields exist for.
 */
export function generateCommitteeApprovalToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashCommitteeApprovalToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 6-digit numeric, zero-padded, uniform over [0, 999999] via
 * crypto.randomInt — deliberately not alphanumeric, since it's read
 * aloud/typed from an email on a phone (§9.2 step 3). */
export function generateCommitteeOtp(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function hashCommitteeOtp(otp: string): string {
  return createHash('sha256').update(otp).digest('hex');
}

/**
 * M5 final-acceptance §4 — a short-lived, per-browser verification-session
 * secret, minted fresh on each successful verifyOtp/decide. Binds "this
 * browser has verified" to the specific caller rather than to the shared,
 * durable otpVerifiedAt row flag (which every holder of the same raw
 * invitation link could otherwise ride on after someone else verifies).
 * Same generate/hash shape as the committee approval token above —
 * returned once in the response body, hashed at rest, never logged.
 */
export function generateCommitteeVerificationSessionToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashCommitteeVerificationSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * M6 final remediation (design doc §20.8) — a contractor's link to ONE
 * formal work order issuance document version. Same hashed-at-rest shape as
 * the RFQ and committee tokens above: high-entropy, only the sha256 hash is
 * persisted (WorkOrderDocumentAccessToken.tokenHash), the raw value only
 * ever leaves the server inside the delivery email.
 */
export const WORK_ORDER_DOCUMENT_TOKEN_TTL_DAYS = 30;

export function generateWorkOrderDocumentAccessToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashWorkOrderDocumentAccessToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function workOrderDocumentAccessTokenExpiresAt(from: Date = new Date()): Date {
  return new Date(from.getTime() + WORK_ORDER_DOCUMENT_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
}
