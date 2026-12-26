import type { Prisma, PrismaClient } from '@prisma/client';
import { recordActivity } from '../activity/activity.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { notifyUser } from '../notifications/notifications.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import type { PaginatedResult, PaginationQuery } from '../../lib/pagination.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import type {
  AddPersonInput,
  AssignExistingPersonInput,
  PeopleDirectoryQuery,
  UpdateMembershipInput,
} from './people.schemas.js';

const membershipInclude = {
  contact: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      status: true,
      userId: true,
      invites: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { status: true, expiresAt: true },
      },
    },
  },
  property: { select: { id: true, name: true, code: true } },
  space: { select: { id: true, name: true, code: true } },
} satisfies Prisma.PropertyMembershipInclude;

function formatRoleLabel(role: string): string {
  return role
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}


export class PeopleService {
  private readonly authz: AuthorizationService;

  constructor(private readonly prisma: PrismaClient) {
    this.authz = new AuthorizationService(prisma);
  }

  private async assertPropertyInOrg(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, organisationId },
    });
    if (!property) {
      throw new NotFoundError('Property not found');
    }
    return property;
  }

  private async assertSpaceInProperty(organisationId: string, propertyId: string, spaceId: string) {
    const space = await this.prisma.space.findFirst({
      where: { id: spaceId, propertyId, organisationId },
    });
    if (!space) {
      throw new NotFoundError('Space not found on this property');
    }
    return space;
  }

  /** Sums every ACTIVE OWNER membership's non-null ownershipSharePercent
   * for one lot (excluding excludeMembershipId, for an in-place update)
   * plus the share about to be written, and rejects if that KNOWN sum
   * exceeds 100 — checked unconditionally, regardless of how many other
   * owners on the same lot have no share recorded (an unknown share is
   * never treated as 0, but known shares alone can already overflow and
   * must still be caught). Locks the space row first so two concurrent
   * share writes on the same lot can't both pass a check that's
   * individually true but jointly invalid. */
  private async assertOwnershipShareFits(
    tx: Prisma.TransactionClient,
    spaceId: string,
    newShare: number | null | undefined,
    excludeMembershipId?: string,
  ): Promise<void> {
    if (newShare === null || newShare === undefined) return;

    await tx.$queryRaw`SELECT id FROM "spaces" WHERE id = ${spaceId} FOR UPDATE`;

    const existing = await tx.propertyMembership.findMany({
      where: {
        spaceId,
        role: 'OWNER',
        status: 'ACTIVE',
        ...(excludeMembershipId ? { id: { not: excludeMembershipId } } : {}),
      },
      select: { ownershipSharePercent: true },
    });

    const knownSum = existing.reduce(
      (sum, m) => sum + (m.ownershipSharePercent !== null ? Number(m.ownershipSharePercent) : 0),
      newShare,
    );
    if (knownSum > 100) {
      throw new ValidationError(
        `Known ownership shares for this lot would total ${knownSum.toFixed(2)}%, which exceeds 100%.`,
      );
    }
  }

  private async findOrCreateContact(
    tx: Prisma.TransactionClient,
    organisationId: string,
    email: string | null,
    firstName: string,
    lastName: string,
  ) {
    if (!email) {
      // No reliable key to dedupe on without an email — always a new
      // contact. Never auto-links to an existing User either (nothing to
      // match against), so this person gets no portal access until an
      // email is added later through the ordinary People directory.
      return tx.propertyContact.create({
        data: { organisationId, email: null, firstName, lastName },
      });
    }

    const existing = await tx.propertyContact.findUnique({
      where: { organisationId_email: { organisationId, email } },
    });
    if (existing) {
      return existing;
    }

    const matchingUser = await tx.user.findUnique({ where: { email } });

    // PropertyContact.userId is unique per organisation, not globally — a
    // User may be the portal identity for at most one contact *within this
    // organisation*, but may separately hold that same kind of identity in
    // any number of other organisations (see AuthService.listAccessOptions,
    // which already returns one login option per such contact). The only
    // thing that must never happen is two contacts in the *same*
    // organisation both claiming to be this user — that would make "which
    // one did they mean" ambiguous for every property-scoped request here.
    const alreadyLinkedInThisOrg =
      matchingUser &&
      (await tx.propertyContact.findUnique({
        where: { organisationId_userId: { organisationId, userId: matchingUser.id } },
      }));

    return tx.propertyContact.create({
      data: {
        organisationId,
        email,
        firstName,
        lastName,
        userId: alreadyLinkedInThisOrg ? undefined : matchingUser?.id,
      },
    });
  }

  async addPerson(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: AddPersonInput,
  ) {
    const property = await this.assertPropertyInOrg(organisationId, propertyId);
    if (
      input.ownershipSharePercent !== undefined &&
      input.ownershipSharePercent !== null &&
      input.role !== 'OWNER'
    ) {
      throw new ValidationError('Ownership share only applies to an OWNER membership');
    }
    if (
      input.committeePosition !== undefined &&
      input.committeePosition !== null &&
      input.role !== 'COMMITTEE_MEMBER'
    ) {
      throw new ValidationError('A committee position only applies to a COMMITTEE_MEMBER membership');
    }

    const space = input.spaceId
      ? await this.assertSpaceInProperty(organisationId, propertyId, input.spaceId)
      : null;

    return this.prisma.$transaction(async (tx) => {
      const contact = await this.findOrCreateContact(
        tx,
        organisationId,
        input.email ?? null,
        input.firstName,
        input.lastName,
      );

      const existingActive = await tx.propertyMembership.findFirst({
        where: {
          contactId: contact.id,
          propertyId,
          spaceId: input.spaceId ?? null,
          role: input.role,
          status: 'ACTIVE',
        },
      });
      if (existingActive) {
        throw new ConflictError('This person already has this role for this property or space');
      }

      if (input.role === 'OWNER' && input.spaceId) {
        await this.assertOwnershipShareFits(tx, input.spaceId, input.ownershipSharePercent);
      }

      const membership = await tx.propertyMembership.create({
        data: {
          organisationId,
          propertyId,
          spaceId: input.spaceId ?? null,
          contactId: contact.id,
          role: input.role,
          status: 'ACTIVE',
          startDate: new Date(),
          ownershipSharePercent: input.ownershipSharePercent ?? null,
          committeePosition: input.committeePosition ?? null,
        },
        include: membershipInclude,
      });

      const fullName = `${contact.firstName} ${contact.lastName}`;
      const title = space
        ? `${fullName} added to ${space.name}`
        : `${fullName} added as ${formatRoleLabel(input.role)} to ${property.name}`;

      await recordActivity(tx, {
        organisationId,
        propertyId,
        spaceId: input.spaceId ?? null,
        actorUserId,
        eventType: input.role === 'COMMITTEE_MEMBER' ? 'COMMITTEE_MEMBER_ADDED' : 'PERSON_ADDED',
        entityType: 'PropertyMembership',
        entityId: membership.id,
        title,
        metadata: { role: input.role, contactId: contact.id },
      });

      return membership;
    });
  }

  /** Attaches a contact that already exists in the organisation's directory
   * to this property/space — the counterpart to addPerson, which always
   * creates a brand-new contact. Never lets a manager recreate a person
   * just to associate them elsewhere. */
  async assignExistingPerson(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: AssignExistingPersonInput,
  ) {
    const property = await this.assertPropertyInOrg(organisationId, propertyId);
    if (
      input.ownershipSharePercent !== undefined &&
      input.ownershipSharePercent !== null &&
      input.role !== 'OWNER'
    ) {
      throw new ValidationError('Ownership share only applies to an OWNER membership');
    }
    // M3 — purely descriptive, carries no capability (see
    // PropertyMembership.committeePosition's own doc comment); still only
    // meaningful for the role it describes, same validation shape as
    // ownershipSharePercent/OWNER above.
    if (
      input.committeePosition !== undefined &&
      input.committeePosition !== null &&
      input.role !== 'COMMITTEE_MEMBER'
    ) {
      throw new ValidationError('A committee position only applies to a COMMITTEE_MEMBER membership');
    }
    const contact = await this.prisma.propertyContact.findFirst({
      where: { id: input.contactId, organisationId },
    });
    if (!contact) {
      throw new NotFoundError('Person not found');
    }

    const space = input.spaceId
      ? await this.assertSpaceInProperty(organisationId, propertyId, input.spaceId)
      : null;

    return this.prisma.$transaction(async (tx) => {
      const existingActive = await tx.propertyMembership.findFirst({
        where: {
          contactId: contact.id,
          propertyId,
          spaceId: input.spaceId ?? null,
          role: input.role,
          status: 'ACTIVE',
        },
      });
      if (existingActive) {
        throw new ConflictError('This person already has this role for this property or space');
      }

      if (input.role === 'OWNER' && input.spaceId) {
        await this.assertOwnershipShareFits(tx, input.spaceId, input.ownershipSharePercent);
      }

      const membership = await tx.propertyMembership.create({
        data: {
          organisationId,
          propertyId,
          spaceId: input.spaceId ?? null,
          contactId: contact.id,
          role: input.role,
          status: 'ACTIVE',
          // M3 — every pre-M3 caller omits startDate, so this stays
          // `new Date()` for them exactly as before; see
          // AuthorizationService.effectiveMembershipWhere for how a future
          // date (COMMITTEE_MEMBER only, in practice) is enforced.
          startDate: input.startDate ?? new Date(),
          ownershipSharePercent: input.ownershipSharePercent ?? null,
          committeePosition: input.committeePosition ?? null,
        },
        include: membershipInclude,
      });

      const fullName = `${contact.firstName} ${contact.lastName}`;
      const title = space
        ? `${fullName} added to ${space.name}`
        : `${fullName} added as ${formatRoleLabel(input.role)} to ${property.name}`;

      await recordActivity(tx, {
        organisationId,
        propertyId,
        spaceId: input.spaceId ?? null,
        actorUserId,
        eventType: input.role === 'COMMITTEE_MEMBER' ? 'COMMITTEE_MEMBER_ADDED' : 'PERSON_ADDED',
        entityType: 'PropertyMembership',
        entityId: membership.id,
        title,
        metadata: { role: input.role, contactId: contact.id },
      });

      if (contact.userId) {
        await notifyUser(tx, {
          organisationId,
          userId: contact.userId,
          title: `You've been added to ${property.name}${space ? ` · ${space.name}` : ''}`,
          entityType: 'Property',
          entityId: propertyId,
        });
      }

      return membership;
    });
  }

  /** Free-text search across the organisation's contact directory —
   * independent of any existing membership, so a person with zero current
   * memberships is still findable (e.g. to assign them somewhere new). */
  async searchContacts(organisationId: string, search: string) {
    return this.prisma.propertyContact.findMany({
      where: {
        organisationId,
        status: 'ACTIVE',
        OR: [
          { firstName: { contains: search, mode: 'insensitive' } },
          { lastName: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
        ],
      },
      take: 20,
      orderBy: { firstName: 'asc' },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        memberships: {
          where: { status: 'ACTIVE' },
          take: 1,
          orderBy: { createdAt: 'asc' },
          select: {
            role: true,
            property: { select: { id: true, name: true } },
            space: { select: { id: true, name: true } },
          },
        },
      },
    });
  }

  /** Changes a membership's role and/or space assignment. The property and
   * the person it belongs to never change here — that's a different
   * membership, not an edit of this one. */
  async updateMembership(
    organisationId: string,
    actorUserId: string,
    membershipId: string,
    input: UpdateMembershipInput,
  ) {
    const membership = await this.prisma.propertyMembership.findFirst({
      where: { id: membershipId, organisationId },
      include: { contact: true },
    });
    if (!membership) {
      throw new NotFoundError('Membership not found');
    }
    if (membership.status !== 'ACTIVE') {
      throw new ConflictError('Cannot change a membership that has already ended');
    }

    const effectiveRole = input.role ?? membership.role;
    const effectiveSpaceId = input.spaceId !== undefined ? input.spaceId : membership.spaceId;

    const effectiveShare =
      input.ownershipSharePercent !== undefined
        ? input.ownershipSharePercent
        : membership.ownershipSharePercent !== null
          ? Number(membership.ownershipSharePercent)
          : null;
    if (effectiveShare !== null && effectiveRole !== 'OWNER') {
      throw new ValidationError('Ownership share only applies to an OWNER membership');
    }

    const effectiveCommitteePosition =
      input.committeePosition !== undefined ? input.committeePosition : membership.committeePosition;
    if (effectiveCommitteePosition !== null && effectiveRole !== 'COMMITTEE_MEMBER') {
      throw new ValidationError('A committee position only applies to a COMMITTEE_MEMBER membership');
    }

    // M3 — a scheduled future expiry only; "end now" always goes through
    // endMembership, keeping exactly one way to immediately end a
    // membership (see updateMembershipSchema's own doc comment).
    if (input.endDate !== undefined && input.endDate !== null && input.endDate.getTime() <= Date.now()) {
      throw new ValidationError('endDate must be in the future — use the end-membership action to end it now');
    }

    if (input.spaceId) {
      await this.assertSpaceInProperty(organisationId, membership.propertyId, input.spaceId);
    }

    return this.prisma.$transaction(async (tx) => {
      if (effectiveRole === 'OWNER' && effectiveSpaceId && input.ownershipSharePercent !== undefined) {
        await this.assertOwnershipShareFits(
          tx,
          effectiveSpaceId,
          input.ownershipSharePercent,
          membershipId,
        );
      }

      const updated = await tx.propertyMembership.update({
        where: { id: membershipId },
        data: {
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
          ...(input.ownershipSharePercent !== undefined
            ? { ownershipSharePercent: input.ownershipSharePercent }
            : {}),
          ...(input.committeePosition !== undefined
            ? { committeePosition: input.committeePosition }
            : {}),
          ...(input.endDate !== undefined ? { endDate: input.endDate } : {}),
        },
        include: membershipInclude,
      });

      // M3 design doc §9.6 — moving a committee member off the role
      // entirely is an immediate authority change (unlike a scheduled
      // future endDate, which the live effectiveness re-check already
      // handles once it arrives), so any outstanding external link must
      // stop working now, not merely once the role check inside
      // recordDecision/resolve-by-token independently rejects it.
      if (membership.role === 'COMMITTEE_MEMBER' && input.role !== undefined && input.role !== 'COMMITTEE_MEMBER') {
        await tx.committeeApprovalToken.updateMany({
          where: { propertyMembershipId: membershipId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }

      const fullName = `${membership.contact.firstName} ${membership.contact.lastName}`;
      await recordActivity(tx, {
        organisationId,
        propertyId: membership.propertyId,
        spaceId: updated.spaceId,
        actorUserId,
        eventType:
          input.committeePosition !== undefined ? 'COMMITTEE_POSITION_CHANGED' : 'MEMBERSHIP_UPDATED',
        entityType: 'PropertyMembership',
        entityId: membershipId,
        title: `${fullName}'s membership updated`,
        metadata: { role: updated.role, spaceId: updated.spaceId },
      });

      return updated;
    });
  }

  /** Ends a membership — never a hard delete, so the relationship's history
   * stays knowable (important later for tenancy/ownership history). Every
   * resident-facing query already filters to status: 'ACTIVE', so this is
   * enough on its own to remove the person's access to this specific
   * property/space — without touching their account or any other,
   * still-valid membership they may separately hold. */
  async endMembership(organisationId: string, actorUserId: string, membershipId: string) {
    const membership = await this.prisma.propertyMembership.findFirst({
      where: { id: membershipId, organisationId },
      include: {
        contact: true,
        property: { select: { id: true, name: true } },
        space: { select: { id: true, name: true } },
      },
    });
    if (!membership) {
      throw new NotFoundError('Membership not found');
    }
    if (membership.status === 'ENDED') {
      throw new ConflictError('This membership has already ended');
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.propertyMembership.update({
        where: { id: membershipId },
        data: { status: 'ENDED', endDate: new Date() },
        include: membershipInclude,
      });

      // M3 design doc §9.6 — a committee member's external approval link
      // must stop working the instant their authority ends, not merely the
      // next time someone happens to check endDate; revoke every
      // not-yet-revoked token tied to this membership explicitly, rather
      // than relying solely on the live effectiveness re-check every token
      // resolution already performs (defense in depth, and makes a
      // revoked-due-to-membership-end token distinguishable in the audit
      // trail from one that simply expired).
      if (membership.role === 'COMMITTEE_MEMBER') {
        await tx.committeeApprovalToken.updateMany({
          where: { propertyMembershipId: membershipId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }

      const fullName = `${membership.contact.firstName} ${membership.contact.lastName}`;
      await recordActivity(tx, {
        organisationId,
        propertyId: membership.propertyId,
        spaceId: membership.spaceId,
        actorUserId,
        eventType: membership.role === 'COMMITTEE_MEMBER' ? 'COMMITTEE_MEMBERSHIP_ENDED' : 'MEMBERSHIP_ENDED',
        entityType: 'PropertyMembership',
        entityId: membershipId,
        title: `${fullName}'s membership ended`,
        metadata: { role: membership.role },
      });

      if (membership.contact.userId) {
        await notifyUser(tx, {
          organisationId,
          userId: membership.contact.userId,
          title: `Your access to ${membership.property.name}${membership.space ? ` · ${membership.space.name}` : ''} has ended`,
          entityType: 'Property',
          entityId: membership.propertyId,
        });
      }

      return updated;
    });
  }

  /** Idempotent owner upsert for one lot — the capability
   * OnboardingPromotionService.confirmPeople needs that neither addPerson
   * nor assignExistingPerson provide: re-confirming after a correction
   * must be able to patch an already-created owner's ownershipSharePercent
   * in place, not just reject a duplicate. Finds or creates the contact
   * (by email when present, otherwise always new — see
   * findOrCreateContact), then finds an ACTIVE OWNER membership for
   * (contactId, propertyId, spaceId): patches its share if one already
   * exists, creates it via the same shape addPerson uses otherwise. Always
   * re-validates the ownership-share rule for the lot first. Safe to call
   * repeatedly with the same input. */
  async upsertOwnerMembership(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: {
      email?: string | null;
      firstName: string;
      lastName: string;
      phone?: string | null;
      spaceId: string;
      ownershipSharePercent?: number | null;
    },
  ) {
    const property = await this.assertPropertyInOrg(organisationId, propertyId);
    await this.assertSpaceInProperty(organisationId, propertyId, input.spaceId);

    return this.prisma.$transaction(async (tx) => {
      const contact = await this.findOrCreateContact(
        tx,
        organisationId,
        input.email ?? null,
        input.firstName,
        input.lastName,
      );
      if (input.phone !== undefined && contact.phone !== input.phone) {
        await tx.propertyContact.update({
          where: { id: contact.id },
          data: { phone: input.phone },
        });
      }

      const existing = await tx.propertyMembership.findFirst({
        where: {
          contactId: contact.id,
          propertyId,
          spaceId: input.spaceId,
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      await this.assertOwnershipShareFits(
        tx,
        input.spaceId,
        input.ownershipSharePercent,
        existing?.id,
      );

      const newShare = input.ownershipSharePercent ?? null;

      if (existing) {
        const existingShare =
          existing.ownershipSharePercent !== null ? Number(existing.ownershipSharePercent) : null;
        if (existingShare === newShare) {
          return tx.propertyMembership.findUniqueOrThrow({
            where: { id: existing.id },
            include: membershipInclude,
          });
        }
        const updated = await tx.propertyMembership.update({
          where: { id: existing.id },
          data: { ownershipSharePercent: newShare },
          include: membershipInclude,
        });
        await recordActivity(tx, {
          organisationId,
          propertyId,
          spaceId: input.spaceId,
          actorUserId,
          eventType: 'MEMBERSHIP_UPDATED',
          entityType: 'PropertyMembership',
          entityId: existing.id,
          title: `${contact.firstName} ${contact.lastName}'s ownership share updated`,
          metadata: { ownershipSharePercent: newShare },
        });
        return updated;
      }

      const membership = await tx.propertyMembership.create({
        data: {
          organisationId,
          propertyId,
          spaceId: input.spaceId,
          contactId: contact.id,
          role: 'OWNER',
          status: 'ACTIVE',
          startDate: new Date(),
          ownershipSharePercent: newShare,
        },
        include: membershipInclude,
      });
      await recordActivity(tx, {
        organisationId,
        propertyId,
        spaceId: input.spaceId,
        actorUserId,
        eventType: 'PERSON_ADDED',
        entityType: 'PropertyMembership',
        entityId: membership.id,
        title: `${contact.firstName} ${contact.lastName} added as Owner to ${property.name}`,
        metadata: { role: 'OWNER', contactId: contact.id },
      });
      return membership;
    });
  }

  /** Tenant counterpart to upsertOwnerMembership — same find-or-create
   * contact + upsert-by-(contactId, propertyId, spaceId, role) shape, but
   * TENANT has no ownership share to validate; it has a lease end date
   * instead, which a repeat call (e.g. the reviewer edits the lease end
   * date and resubmits) patches in place rather than creating a second
   * membership for the same tenant on the same lot. */
  async upsertTenantMembership(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: {
      email?: string | null;
      firstName: string;
      lastName: string;
      phone?: string | null;
      spaceId: string;
      startDate?: Date | null;
      endDate?: Date | null;
    },
  ) {
    const property = await this.assertPropertyInOrg(organisationId, propertyId);
    await this.assertSpaceInProperty(organisationId, propertyId, input.spaceId);

    return this.prisma.$transaction(async (tx) => {
      const contact = await this.findOrCreateContact(
        tx,
        organisationId,
        input.email ?? null,
        input.firstName,
        input.lastName,
      );
      if (input.phone !== undefined && contact.phone !== input.phone) {
        await tx.propertyContact.update({
          where: { id: contact.id },
          data: { phone: input.phone },
        });
      }

      const existing = await tx.propertyMembership.findFirst({
        where: {
          contactId: contact.id,
          propertyId,
          spaceId: input.spaceId,
          role: 'TENANT',
          status: 'ACTIVE',
        },
      });

      const newEndDate = input.endDate ?? null;

      if (existing) {
        const existingEndDate = existing.endDate ? existing.endDate.getTime() : null;
        const newEndDateTime = newEndDate ? newEndDate.getTime() : null;
        if (existingEndDate === newEndDateTime) {
          return tx.propertyMembership.findUniqueOrThrow({
            where: { id: existing.id },
            include: membershipInclude,
          });
        }
        const updated = await tx.propertyMembership.update({
          where: { id: existing.id },
          data: { endDate: newEndDate },
          include: membershipInclude,
        });
        await recordActivity(tx, {
          organisationId,
          propertyId,
          spaceId: input.spaceId,
          actorUserId,
          eventType: 'MEMBERSHIP_UPDATED',
          entityType: 'PropertyMembership',
          entityId: existing.id,
          title: `${contact.firstName} ${contact.lastName}'s lease end date updated`,
          metadata: { endDate: newEndDate },
        });
        return updated;
      }

      const membership = await tx.propertyMembership.create({
        data: {
          organisationId,
          propertyId,
          spaceId: input.spaceId,
          contactId: contact.id,
          role: 'TENANT',
          status: 'ACTIVE',
          startDate: input.startDate ?? new Date(),
          endDate: newEndDate,
        },
        include: membershipInclude,
      });
      await recordActivity(tx, {
        organisationId,
        propertyId,
        spaceId: input.spaceId,
        actorUserId,
        eventType: 'PERSON_ADDED',
        entityType: 'PropertyMembership',
        entityId: membership.id,
        title: `${contact.firstName} ${contact.lastName} added as Tenant to ${property.name}`,
        metadata: { role: 'TENANT', contactId: contact.id },
      });
      return membership;
    });
  }

  async listForProperty(organisationId: string, propertyId: string, query: PaginationQuery) {
    await this.assertPropertyInOrg(organisationId, propertyId);
    return this.paginateMemberships({ organisationId, propertyId }, query);
  }

  async listForSpace(organisationId: string, spaceId: string, query: PaginationQuery) {
    const space = await this.prisma.space.findFirst({ where: { id: spaceId, organisationId } });
    if (!space) {
      throw new NotFoundError('Space not found');
    }
    return this.paginateMemberships({ organisationId, spaceId }, query);
  }

  /** The caller's own active memberships — used to preselect a resident's property/space. */
  async listMyMemberships(organisationId: string, userId: string) {
    const contact = await this.prisma.propertyContact.findFirst({
      where: { organisationId, userId },
    });
    if (!contact) {
      return [];
    }

    return this.prisma.propertyMembership.findMany({
      // Excludes a property still mid-onboarding (status: INACTIVE) — a
      // resident/owner never sees it via "my properties" until Phase 6
      // activation, even if their contact happened to auto-link to an
      // existing WaslProp account at creation time.
      where: { contactId: contact.id, status: 'ACTIVE', property: { status: 'ACTIVE' } },
      include: {
        property: { select: { id: true, name: true, code: true } },
        space: { select: { id: true, name: true, code: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async listDirectory(organisationId: string, auth: AuthContext, query: PeopleDirectoryQuery) {
    if (query.propertyId) {
      await this.assertPropertyInOrg(organisationId, query.propertyId);
    }

    const accessible = await this.authz.getAccessiblePropertyIds(auth, 'people.view');
    if (accessible !== 'ALL' && accessible.length === 0) {
      return { items: [], page: query.page, pageSize: query.pageSize, total: 0 };
    }
    if (query.propertyId && accessible !== 'ALL' && !accessible.includes(query.propertyId)) {
      throw new ForbiddenError('You do not have access to this property');
    }

    const where: Prisma.PropertyMembershipWhereInput = {
      organisationId,
      ...(query.propertyId
        ? { propertyId: query.propertyId }
        : accessible !== 'ALL'
          ? { propertyId: { in: accessible } }
          : {}),
      ...(query.role ? { role: query.role } : {}),
      ...(query.search
        ? {
            contact: {
              OR: [
                { firstName: { contains: query.search, mode: 'insensitive' } },
                { lastName: { contains: query.search, mode: 'insensitive' } },
                { email: { contains: query.search, mode: 'insensitive' } },
              ],
            },
          }
        : {}),
    };

    return this.paginateMemberships(where, query);
  }

  private async paginateMemberships(
    where: Prisma.PropertyMembershipWhereInput,
    query: PaginationQuery,
  ): Promise<
    PaginatedResult<Prisma.PropertyMembershipGetPayload<{ include: typeof membershipInclude }>>
  > {
    const [items, total] = await this.prisma.$transaction([
      this.prisma.propertyMembership.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        include: membershipInclude,
      }),
      this.prisma.propertyMembership.count({ where }),
    ]);

    return { items, page: query.page, pageSize: query.pageSize, total };
  }
}
