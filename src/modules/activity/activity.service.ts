import type { Prisma, PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import type { PaginatedResult, PaginationQuery } from '../../lib/pagination.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { activityVisibilityFilter } from './activity-visibility.js';

export interface ActivityQuery extends PaginationQuery {
  entityId?: string;
}

export class ActivityService {
  constructor(private readonly prisma: PrismaClient) {}

  /** M7 (design §18.4) — every list takes the caller's AuthContext and
   * hides the event types the caller is not entitled to (see
   * activity-visibility.ts). */
  async listForProperty(auth: AuthContext, organisationId: string, propertyId: string, query: ActivityQuery) {
    const property = await this.prisma.property.findFirst({
      where: { id: propertyId, organisationId },
    });
    if (!property) {
      throw new NotFoundError('Property not found');
    }

    return this.paginate(auth, { organisationId, propertyId }, query);
  }

  async listForSpace(auth: AuthContext, organisationId: string, spaceId: string, query: ActivityQuery) {
    const space = await this.prisma.space.findFirst({ where: { id: spaceId, organisationId } });
    if (!space) {
      throw new NotFoundError('Space not found');
    }

    return this.paginate(auth, { organisationId, spaceId }, query);
  }

  /**
   * Org-wide feed, crossing property boundaries within the same org — used
   * by the dashboard. `propertyIds`, when given, scopes the feed to only
   * those properties — used for a property-scoped manager's portfolio
   * dashboard so their "recent activity" never leaks events from
   * properties they aren't assigned to. `undefined` means unrestricted
   * (org staff).
   */
  async listForOrganisation(auth: AuthContext, organisationId: string, query: ActivityQuery, propertyIds?: string[]) {
    return this.paginate(
      auth,
      { organisationId, ...(propertyIds ? { propertyId: { in: propertyIds } } : {}) },
      query,
    );
  }

  private async paginate(
    auth: AuthContext,
    where: Prisma.ActivityEventWhereInput,
    query: ActivityQuery,
  ): Promise<PaginatedResult<Prisma.ActivityEventGetPayload<object>>> {
    const visibility = await activityVisibilityFilter(this.prisma, auth);
    const fullWhere: Prisma.ActivityEventWhereInput = {
      ...where,
      ...(query.entityId ? { entityId: query.entityId } : {}),
      ...(visibility.length ? { AND: visibility } : {}),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.activityEvent.findMany({
        where: fullWhere,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.activityEvent.count({ where: fullWhere }),
    ]);

    return { items, page: query.page, pageSize: query.pageSize, total };
  }
}
