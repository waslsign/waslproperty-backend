import type { Prisma, PrismaClient } from '@prisma/client';
import { env } from '../../config/env.js';
import { ConflictError, NotFoundError, UnauthorizedError } from '../../errors/AppError.js';
import { emailService } from '../../lib/email.js';
import { logger } from '../../lib/logger.js';
import { presignGet } from '../../lib/s3.js';
import {
  generateCommitteeApprovalToken,
  generateCommitteeOtp,
  generateCommitteeVerificationSessionToken,
  hashCommitteeApprovalToken,
  hashCommitteeOtp,
  hashCommitteeVerificationSessionToken,
} from '../../lib/tokens.js';
import { isMembershipCurrentlyEffective } from '../authorization/authorization.service.js';
import { CommitteeCommentService } from './committee-comment.service.js';
import { CommitteeDecisionService } from './committee-decision.service.js';
import { renderCommitteeApprovalInvitationEmail, renderCommitteeOtpEmail } from './committee.email.js';
import type { RecordCommitteeDecisionInput } from './committee.schemas.js';

const OTP_EXPIRY_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
/** M5 final-acceptance §4 — independent of OTP_EXPIRY_MS: the OTP itself
 * is for proving identity once; the verification session this unlocks is
 * a separate, deliberately short-lived window during which this specific
 * browser may view pack/document content without re-entering a code. */
const VERIFICATION_SESSION_EXPIRY_MS = 30 * 60 * 1000;

export interface CommitteeTokenRecipient {
  contactEmail: string;
  contactName: string;
  rawToken: string;
}

/**
 * M3 design doc §9 — the external, unauthenticated committee-approval
 * subsystem. Every public method here resolves identity and scope purely
 * from the high-entropy token in the URL (mirrors
 * QuoteRoundsService.getInvitationByRawToken's own pattern — see §9.1 for
 * why, unlike the RFQ case, a bearer token alone is never treated as
 * sufficient for the one binding action (`decide`): see requestOtp/decide
 * below).
 */
export class CommitteeExternalAccessService {
  private readonly decisions: CommitteeDecisionService;
  private readonly comments: CommitteeCommentService;

  constructor(private readonly prisma: PrismaClient) {
    this.decisions = new CommitteeDecisionService(prisma);
    this.comments = new CommitteeCommentService(prisma);
  }

  /**
   * Called by CommitteeApprovalRequestService inside its own
   * request-creation transaction, right after eligible approvers are
   * snapshotted (design doc §9.2 step 1). Persists one
   * CommitteeApprovalToken per eligible member who has a contact email on
   * file — a member with no email has no external link at all and must
   * use the authenticated portal instead, consistent with §9.2's own
   * precondition ("send a notification email to that membership's
   * PropertyContact.email"). Returns the raw tokens so the caller can
   * email them once the transaction has actually committed (see
   * sendInvitationEmails below).
   */
  async issueTokensForRequest(
    tx: Prisma.TransactionClient,
    organisationId: string,
    requestId: string,
    actorUserId: string,
    tokenExpiresAt: Date,
    eligible: Array<{
      id: string;
      contact: { email: string | null; firstName: string; lastName: string };
    }>,
  ): Promise<CommitteeTokenRecipient[]> {
    const toEmail: CommitteeTokenRecipient[] = [];
    for (const membership of eligible) {
      if (!membership.contact.email) continue;
      const rawToken = generateCommitteeApprovalToken();
      await tx.committeeApprovalToken.create({
        data: {
          organisationId,
          requestId,
          propertyMembershipId: membership.id,
          tokenHash: hashCommitteeApprovalToken(rawToken),
          tokenExpiresAt,
          createdByUserId: actorUserId,
        },
      });
      toEmail.push({
        contactEmail: membership.contact.email,
        contactName: `${membership.contact.firstName} ${membership.contact.lastName}`,
        rawToken,
      });
    }
    return toEmail;
  }

  /**
   * Deliberately called AFTER the request-creation transaction commits,
   * never from inside it — mirrors QuoteRoundsService.sendInvitationEmail's
   * own placement: a transient mail-provider failure must never roll back
   * the already-persisted tokens, which are themselves the recovery path
   * (a member who never received the email can still be resent one on
   * resubmission, or simply use the authenticated portal).
   */
  async sendInvitationEmails(
    organisationName: string,
    propertyName: string,
    subjectLabel: string,
    amountLine: string,
    recipients: CommitteeTokenRecipient[],
  ) {
    for (const recipient of recipients) {
      const responseUrl = `${env.FRONTEND_URL}/committee-approval/${recipient.rawToken}`;
      const { subject, html, text } = renderCommitteeApprovalInvitationEmail({
        memberName: recipient.contactName,
        organisationName,
        propertyName,
        subjectLabel,
        amountLine,
        responseUrl,
      });
      try {
        await emailService.send({ to: recipient.contactEmail, subject, html, text });
      } catch (error) {
        logger.error({ err: error }, 'Failed to send committee approval invitation email');
      }
    }
  }

  private async getTokenByRawToken(rawToken: string) {
    const tokenHash = hashCommitteeApprovalToken(rawToken);
    const token = await this.prisma.committeeApprovalToken.findUnique({
      where: { tokenHash },
      include: {
        membership: { include: { contact: true } },
        request: {
          include: {
            submissionPack: true,
            organisation: { select: { name: true } },
            property: { select: { name: true } },
          },
        },
      },
    });
    if (!token || token.revokedAt) {
      throw new NotFoundError('This link is invalid or has been revoked');
    }
    if (token.tokenExpiresAt.getTime() < Date.now()) {
      throw new NotFoundError('This link has expired');
    }
    // §9.6 — a membership whose authority has lapsed (endDate elapsed,
    // suspended, etc.) since the token was issued must stop working
    // immediately, without waiting for a separate revocation pass; the
    // explicit revokes in people.service.ts/committee-decision.service.ts
    // are defense in depth on top of this live check, not a substitute
    // for it.
    if (!isMembershipCurrentlyEffective(token.membership)) {
      throw new NotFoundError('This link is no longer valid');
    }
    return token;
  }

  /**
   * A deliberately minimal, non-confidential envelope — identifies that a
   * decision is pending and who/where it's for, but carries no amount, no
   * scope/quote/variation detail, and no document references. This is the
   * one thing GET .../{token} returns with no OTP at all. Per the client's
   * explicit instruction that confidential submission details/documents
   * must sit behind OTP verification (tightening §9.2 step 2's original
   * "viewing never requires an OTP" text, which this supersedes for the
   * pack's actual CONTENT — only the bare fact that a request exists and
   * its own non-sensitive status is ever shown pre-verification): see
   * getVerifiedPack below for the full pack, gated on `verified`.
   */
  async getPreview(rawToken: string) {
    const token = await this.getTokenByRawToken(rawToken);
    return {
      organisationName: token.request.organisation.name,
      propertyName: token.request.property.name,
      memberName: `${token.membership.contact.firstName} ${token.membership.contact.lastName}`,
      request: {
        id: token.request.id,
        status: token.request.status,
        outcome: token.request.outcome,
        requiredApprovalCount: token.request.requiredApprovalCount,
        expiresAt: token.request.expiresAt,
      },
      // True once this token's own otpVerifiedAt is set — by a prior
      // verifyOtp call, or by having already decided (decide() sets the
      // same column). The external approval page uses this to decide
      // whether to show "verify to view details" or the full pack.
      verified: token.otpVerifiedAt !== null,
    };
  }

  /**
   * M5 final-acceptance §4 — the one place both halves of "verified access"
   * are checked together: the durable, row-level otpVerifiedAt flag (proof
   * that SOME browser verified an OTP for this token), AND a valid,
   * unexpired verifiedSessionHash matching the caller-supplied session
   * secret (proof that THIS caller is the browser that did so, or has
   * otherwise been issued a session by decide()). Checking otpVerifiedAt
   * alone is exactly the gap this closes: a second browser holding only
   * the raw invitation link, with no session secret of its own, must now
   * fail here even though the row's otpVerifiedAt is already set by the
   * legitimate recipient.
   */
  private assertHasVerifiedSession(
    token: { otpVerifiedAt: Date | null; verifiedSessionHash: string | null; verifiedSessionExpiresAt: Date | null },
    sessionToken: string | undefined,
  ) {
    if (!token.otpVerifiedAt) {
      throw new UnauthorizedError('Verify a one-time code before viewing the full submission pack');
    }
    if (
      !sessionToken ||
      !token.verifiedSessionHash ||
      !token.verifiedSessionExpiresAt ||
      token.verifiedSessionExpiresAt.getTime() < Date.now() ||
      token.verifiedSessionHash !== hashCommitteeVerificationSessionToken(sessionToken)
    ) {
      throw new UnauthorizedError(
        'Your verification session has expired or belongs to a different browser — request and verify a new code',
      );
    }
  }

  /** Mints a fresh verification-session secret for this token row, hashed
   * at rest, with its own short expiry independent of the OTP's. Called on
   * every successful verifyOtp/decide — never reused across calls, so an
   * older session from a different browser (or an earlier session in the
   * same browser) is superseded, not merely supplemented. */
  private async mintVerificationSession(
    client: Prisma.TransactionClient | PrismaClient,
    tokenId: string,
  ): Promise<{ sessionToken: string; sessionExpiresAt: Date }> {
    const sessionToken = generateCommitteeVerificationSessionToken();
    const sessionExpiresAt = new Date(Date.now() + VERIFICATION_SESSION_EXPIRY_MS);
    await client.committeeApprovalToken.update({
      where: { id: tokenId },
      data: {
        verifiedSessionHash: hashCommitteeVerificationSessionToken(sessionToken),
        verifiedSessionExpiresAt: sessionExpiresAt,
      },
    });
    return { sessionToken, sessionExpiresAt };
  }

  /**
   * The full submission pack — scope, quotes/variation detail, budget
   * impact, financial allocation. Requires this token's OTP to have been
   * verified at least once AND a currently-valid verification session
   * bound to the calling browser (assertHasVerifiedSession) — otherwise
   * 401. Document CONTENT was never proxied through this path in M3 (a
   * member had to use the authenticated portal instead) — M5 §7 closed
   * that gap with getVerifiedAttachment below, reusing this exact same
   * gate.
   *
   * M5 final-acceptance §2 — also surfaces the frozen
   * comparisonSummaryId/comparisonSummarySnapshot already stored on the
   * pack (CommitteeSubmissionPackService.tryFreezeComparison), which this
   * method previously omitted even though the authenticated portal's
   * wholesale `include: { submissionPack: true }` already exposed them —
   * this was a real gap, not an intentional asymmetry: an external
   * committee member could not see the AI comparison a manager explicitly
   * attached. Always the pack's own frozen snapshot, never a live
   * re-fetch of the current comparison.
   */
  async getVerifiedPack(rawToken: string, sessionToken: string | undefined) {
    const token = await this.getTokenByRawToken(rawToken);
    this.assertHasVerifiedSession(token, sessionToken);
    const pack = token.request.submissionPack;
    return {
      version: pack.version,
      scopeDescription: pack.scopeDescription,
      managerNotes: pack.managerNotes,
      financialAllocationSnapshot: pack.financialAllocationSnapshot,
      budgetAvailabilitySnapshot: pack.budgetAvailabilitySnapshot,
      quotesSnapshot: pack.quotesSnapshot,
      selectedQuoteId: pack.selectedQuoteId,
      variationId: pack.variationId,
      variationSnapshot: pack.variationSnapshot,
      propertyAndLocationSnapshot: pack.propertyAndLocationSnapshot,
      comparisonSummaryId: pack.comparisonSummaryId,
      comparisonSummarySnapshot: pack.comparisonSummarySnapshot,
    };
  }

  /**
   * M5 §7 — resolves the M4-documented "external, unauthenticated OTP path
   * never proxies document content at all" limitation, using the existing
   * architecture with no material redesign: the same `otpVerifiedAt` gate
   * `getVerifiedPack` already requires, plus the exact same frozen
   * `quotesSnapshot[].attachmentIds` allow-list
   * `CommitteeApprovalRequestService.getAttachment` already enforces for
   * the authenticated portal (never a live `ContractorQuote.attachments`
   * query — a document added to the quote after this pack was prepared
   * stays unreachable here too). Never returns a presigned URL before the
   * token's OTP has been verified at least once.
   */
  async getVerifiedAttachment(rawToken: string, attachmentId: string, sessionToken: string | undefined) {
    const token = await this.getTokenByRawToken(rawToken);
    this.assertHasVerifiedSession(token, sessionToken);

    const quotesSnapshot = (token.request.submissionPack.quotesSnapshot ?? []) as Array<{
      attachmentIds?: string[];
    }>;
    const allowedIds = new Set(quotesSnapshot.flatMap((q) => q.attachmentIds ?? []));
    if (!allowedIds.has(attachmentId)) {
      throw new NotFoundError('Attachment not found in this submission pack');
    }

    const attachment = await this.prisma.contractorQuoteAttachment.findFirst({
      where: { id: attachmentId, organisationId: token.organisationId },
    });
    if (!attachment) throw new NotFoundError('Attachment not found');

    return {
      id: attachment.id,
      fileName: attachment.fileName,
      contentType: attachment.contentType,
      documentType: attachment.documentType,
      url: await presignGet(attachment.storageKey),
    };
  }

  /**
   * Verifies a previously-requested OTP WITHOUT consuming it — unlocks
   * getVerifiedPack (sets otpVerifiedAt) but deliberately leaves
   * otpCodeHash intact, so the exact same code can still be used for the
   * actual `decide()` call afterwards (which performs its own, separate,
   * single-use consume in the same transaction as the decision itself —
   * see decide's own doc comment). A member who only wants to view never
   * needs to request a second code just to then decide. Shares its
   * hash/expiry/attempt-budget checks with decide's preCheck via
   * assertOtpValid below.
   */
  async verifyOtp(rawToken: string, otp: string) {
    const token = await this.getTokenByRawToken(rawToken);
    const result = await this.checkAndRecordOtpAttempt(token.id, otp, { consume: false });
    this.throwIfOtpRejected(result);
    // M5 final-acceptance §4 — mint a session secret for THIS browser,
    // the one that just proved it holds the OTP. Returned once in the
    // response body only; the caller must hold it in memory and send it
    // back on every subsequent getVerifiedPack/getVerifiedAttachment call.
    const session = await this.mintVerificationSession(this.prisma, token.id);
    return { verified: true, ...session };
  }

  /**
   * The one place an OTP's hash/expiry/attempt-budget is actually checked,
   * shared by verifyOtp and decide. Deliberately runs as ONE transaction
   * that ALWAYS COMMITS, regardless of outcome, and reports success/failure
   * through its return value rather than by throwing — Prisma's
   * `$transaction` rolls back every write the callback made the instant it
   * throws, which would silently undo the very attempt-counter increment
   * this exists to persist if a "wrong code → increment → throw" shape were
   * used instead (a real bug caught by
   * committee-external-access.test.ts's lockout test during development).
   * Throwing the actual domain error happens in the caller, strictly AFTER
   * this has already committed — see throwIfOtpRejected.
   */
  private async checkAndRecordOtpAttempt(
    tokenId: string,
    otp: string,
    { consume }: { consume: boolean },
  ): Promise<
    | { ok: true }
    | { ok: false; reason: 'EXPIRED' | 'NO_CODE' | 'TOO_MANY_ATTEMPTS' | 'INCORRECT' }
  > {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "committee_approval_tokens" WHERE id = ${tokenId} FOR UPDATE`;
      const current = await tx.committeeApprovalToken.findUniqueOrThrow({ where: { id: tokenId } });
      if (current.revokedAt || current.tokenExpiresAt.getTime() < Date.now()) {
        return { ok: false, reason: 'EXPIRED' };
      }
      if (!current.otpCodeHash || !current.otpExpiresAt || current.otpExpiresAt.getTime() < Date.now()) {
        return { ok: false, reason: 'NO_CODE' };
      }
      if (current.otpAttempts >= MAX_OTP_ATTEMPTS) {
        return { ok: false, reason: 'TOO_MANY_ATTEMPTS' };
      }
      if (current.otpCodeHash !== hashCommitteeOtp(otp)) {
        await tx.committeeApprovalToken.update({
          where: { id: tokenId },
          data: { otpAttempts: { increment: 1 } },
        });
        return { ok: false, reason: 'INCORRECT' };
      }
      // Verified. `consume: false` (verifyOtp) deliberately leaves
      // otpCodeHash intact so the exact same code can still complete
      // `decide()` afterwards; `consume: true` (decide) clears it —
      // single-use at the moment it actually authorises a decision.
      await tx.committeeApprovalToken.update({
        where: { id: tokenId },
        data: consume
          ? { otpCodeHash: null, otpExpiresAt: null, otpVerifiedAt: new Date() }
          : { otpVerifiedAt: new Date() },
      });
      return { ok: true };
    });
  }

  private throwIfOtpRejected(result: { ok: boolean; reason?: string }) {
    if (result.ok) return;
    switch (result.reason) {
      case 'EXPIRED':
        throw new NotFoundError('This link is invalid or has expired');
      case 'NO_CODE':
        throw new ConflictError('Request a new verification code');
      case 'TOO_MANY_ATTEMPTS':
        throw new ConflictError('Too many incorrect verification code attempts — request a new code');
      default:
        throw new UnauthorizedError('Incorrect verification code');
    }
  }

  /** §9.2 step 3 — rate-limited at the route layer (token-keyed + IP,
   * see authRateLimit.ts); this method itself only enforces the OTP's own
   * single-use/expiry invariants once requested. */
  async requestOtp(rawToken: string) {
    const token = await this.getTokenByRawToken(rawToken);
    const contactEmail = token.membership.contact.email;
    if (!contactEmail) {
      // Should never happen — issueTokensForRequest only ever creates a
      // token for a membership with an email on file. Defensive only.
      throw new ConflictError('No email address on file for this committee member');
    }

    const otp = generateCommitteeOtp();
    const { subject, html, text } = renderCommitteeOtpEmail({
      memberName: `${token.membership.contact.firstName} ${token.membership.contact.lastName}`,
      organisationName: token.request.organisation.name,
      otp,
    });
    try {
      await emailService.send({ to: contactEmail, subject, html, text });
    } catch (error) {
      logger.error({ err: error }, 'Failed to send committee OTP email');
      throw new ConflictError('Could not send the verification code — please try again shortly');
    }

    // Only persisted once the email attempt has succeeded — a failed send
    // must never leave the member locked out, stuck with a code they were
    // never actually given.
    await this.prisma.committeeApprovalToken.update({
      where: { id: token.id },
      data: {
        otpCodeHash: hashCommitteeOtp(otp),
        otpExpiresAt: new Date(Date.now() + OTP_EXPIRY_MS),
        otpAttempts: 0,
        otpRequestedAt: new Date(),
        otpVerifiedAt: null,
        // M5 final-acceptance §4 — a fresh OTP request invalidates any
        // outstanding verification session too, mirroring the existing
        // otpVerifiedAt reset: requesting a new code is a strong signal
        // this is a new/different verification attempt that should not
        // inherit a prior browser's still-valid session.
        verifiedSessionHash: null,
        verifiedSessionExpiresAt: null,
      },
    });
    return { sent: true };
  }

  /**
   * §9.2 step 4 / §9.3 — verify-and-decide. The OTP is verified and
   * atomically consumed in its own transaction (checkAndRecordOtpAttempt,
   * `consume: true`) BEFORE CommitteeDecisionService.recordDecision ever
   * runs — if verification fails, recordDecision is never called, so no
   * decision state is ever touched. These are necessarily two sequential
   * transactions rather than one (see checkAndRecordOtpAttempt's own doc
   * comment for why one combined transaction can't both persist a failed
   * attempt AND roll back on failure), which leaves one narrow residual
   * gap versus a single-transaction ideal: if recordDecision's own
   * transaction then fails for an unrelated reason (e.g. the request
   * resolved moments earlier), the now-consumed OTP is simply spent and a
   * new one must be requested to retry — a UX inconvenience, not a
   * security gap, since the code can never be reused by anyone once
   * consumed.
   */
  async decide(rawToken: string, otp: string, input: RecordCommitteeDecisionInput) {
    const token = await this.getTokenByRawToken(rawToken);
    const result = await this.checkAndRecordOtpAttempt(token.id, otp, { consume: true });
    this.throwIfOtpRejected(result);

    const decisionResult = await this.decisions.recordDecision(
      token.organisationId,
      token.membership.contactId,
      token.requestId,
      input,
      'EXTERNAL_LINK',
    );

    // M5 final-acceptance §4 — mint a fresh session here too, so the
    // member who just decided can keep viewing the pack afterwards
    // without being forced to request yet another OTP purely to read
    // what they just acted on. Merged additively so the existing
    // RecordCommitteeDecisionResult shape other consumers rely on is
    // unchanged.
    const session = await this.mintVerificationSession(this.prisma, token.id);
    return { ...decisionResult, verification: session };
  }

  /** §11.5 — "no OTP required — a question is not a binding decision."
   * Scoped entirely by the token's own membership, same as every other
   * method here; delegates to CommitteeCommentService so the "notify the
   * manager who opened the request" side effect isn't duplicated between
   * the portal and external comment paths. */
  async addComment(rawToken: string, body: string) {
    const token = await this.getTokenByRawToken(rawToken);
    return this.comments.addExternalComment(
      token.organisationId,
      token.propertyMembershipId,
      token.requestId,
      body,
    );
  }
}
