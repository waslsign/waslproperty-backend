import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, GovernanceErrorCode, NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';

/**
 * M7 (maintenance-m7-architecture-design.md §5, client §4) — the reusable,
 * explicit relationship between the organisation-scoped Contractor who does
 * the work and the property-scoped Supplier who is paid (ADR-031). At most
 * one ACTIVE link per (contractor, property) — partial unique index
 * `contractor_supplier_links_active_contractor_property_key`.
 *
 * - Created only by staff with financials.manage, from ids they selected.
 *   Never inferred, merged or suggested server-side from names, emails or
 *   unverified ABNs.
 * - Reads and writes no supplier bank field; supplier payment details stay
 *   on the existing supplier endpoints and their controls.
 * - Ending is refused while a DRAFT work-order invoice on the property uses
 *   that supplier for that contractor's work orders.
 */

const linkInclude = {
  contractor: { select: { id: true, name: true, companyName: true, businessNumber: true, status: true } },
  supplier: { select: { id: true, publicReference: true, name: true, legalIdentityType: true, legalIdentityValue: true, status: true } },
  linkedBy: { select: { id: true, firstName: true, lastName: true } },
  endedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.ContractorSupplierLinkInclude;

type LinkRow = Prisma.ContractorSupplierLinkGetPayload<{ include: typeof linkInclude }>;

export function contractorSupplierLinkView(link: LinkRow) {
  return {
    id: link.id,
    propertyId: link.propertyId,
    contractor: link.contractor,
    supplier: link.supplier,
    active: link.endedAt === null,
    linkedAt: link.linkedAt,
    linkedBy: link.linkedBy,
    endedAt: link.endedAt,
    endedBy: link.endedBy,
    endReason: link.endReason,
  };
}

function linkExists(): ConflictError {
  return new ConflictError(
    'This contractor already has an active supplier link on this property — end it first.',
    undefined,
    GovernanceErrorCode.CONTRACTOR_SUPPLIER_LINK_EXISTS,
  );
}

export class ContractorSupplierLinksService {
  constructor(private readonly prisma: PrismaClient) {}

  /** Another organisation's (or an unknown) property is a 404, never an
   * empty list. */
  private async assertOwnedProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({ where: { id: propertyId, organisationId }, select: { id: true } });
    if (!property) throw new NotFoundError('Property not found');
  }

  async list(
    organisationId: string,
    propertyId: string,
    query: { contractorId?: string; supplierId?: string; includeEnded?: boolean },
  ) {
    await this.assertOwnedProperty(organisationId, propertyId);
    const links = await this.prisma.contractorSupplierLink.findMany({
      where: {
        organisationId,
        propertyId,
        ...(query.contractorId ? { contractorId: query.contractorId } : {}),
        ...(query.supplierId ? { supplierId: query.supplierId } : {}),
        ...(query.includeEnded ? {} : { endedAt: null }),
      },
      orderBy: { linkedAt: 'desc' },
      include: linkInclude,
    });
    return { items: links.map(contractorSupplierLinkView) };
  }

  async create(organisationId: string, userId: string, propertyId: string, input: { contractorId: string; supplierId: string }) {
    await this.assertOwnedProperty(organisationId, propertyId);
    const contractor = await this.prisma.contractor.findFirst({ where: { id: input.contractorId, organisationId } });
    if (!contractor) throw new NotFoundError('Contractor not found');
    if (contractor.status !== 'ACTIVE') {
      throw new ConflictError('Only an active contractor can be linked to a supplier.');
    }
    const supplier = await this.prisma.supplier.findFirst({ where: { id: input.supplierId, organisationId } });
    if (!supplier) throw new NotFoundError('Supplier not found');
    if (supplier.propertyId !== propertyId || supplier.status !== 'ACTIVE') {
      throw new ConflictError(
        supplier.propertyId !== propertyId
          ? 'That supplier belongs to a different property — suppliers are scoped to one scheme.'
          : 'That supplier is not active.',
        undefined,
        GovernanceErrorCode.SUPPLIER_NOT_ELIGIBLE,
      );
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const active = await tx.contractorSupplierLink.findFirst({ where: { contractorId: contractor.id, propertyId, endedAt: null } });
        if (active) throw linkExists();
        const link = await tx.contractorSupplierLink.create({
          data: { organisationId, propertyId, contractorId: contractor.id, supplierId: supplier.id, linkedByUserId: userId },
          include: linkInclude,
        });
        await recordActivity(tx, {
          organisationId,
          propertyId,
          actorUserId: userId,
          eventType: 'CONTRACTOR_SUPPLIER_LINKED',
          entityType: 'ContractorSupplierLink',
          entityId: link.id,
          title: `${contractor.name} linked to supplier ${supplier.name}`,
          metadata: { contractorId: contractor.id, supplierId: supplier.id },
        });
        return contractorSupplierLinkView(link);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw linkExists();
      throw error;
    }
  }

  async end(organisationId: string, userId: string, propertyId: string, linkId: string, reason: string) {
    const link = await this.prisma.contractorSupplierLink.findFirst({ where: { id: linkId, organisationId, propertyId }, include: linkInclude });
    if (!link) throw new NotFoundError('Contractor supplier link not found');
    return this.prisma.$transaction(async (tx) => {
      const inUse = await tx.workOrderInvoiceMatch.count({
        where: {
          propertyId,
          status: 'DRAFT',
          workOrder: { contractorId: link.contractorId },
          supplierInvoice: { supplierId: link.supplierId },
        },
      });
      if (inUse > 0) {
        throw new ConflictError(
          `${inUse} draft work order invoice${inUse === 1 ? '' : 's'} for this contractor use this supplier — approve, reject or unlink ${inUse === 1 ? 'it' : 'them'} first.`,
          { draftInvoiceCount: inUse },
          GovernanceErrorCode.CONTRACTOR_SUPPLIER_LINK_IN_USE,
        );
      }
      const ended = await tx.contractorSupplierLink.updateMany({
        where: { id: linkId, endedAt: null },
        data: { endedAt: new Date(), endedByUserId: userId, endReason: reason },
      });
      if (ended.count === 0) throw new ConflictError('This link has already ended.');
      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId: userId,
        eventType: 'CONTRACTOR_SUPPLIER_UNLINKED',
        entityType: 'ContractorSupplierLink',
        entityId: linkId,
        title: `${link.contractor.name} unlinked from supplier ${link.supplier.name}`,
        description: reason,
        metadata: { contractorId: link.contractorId, supplierId: link.supplierId },
      });
      return contractorSupplierLinkView(await tx.contractorSupplierLink.findUniqueOrThrow({ where: { id: linkId }, include: linkInclude }));
    });
  }
}
