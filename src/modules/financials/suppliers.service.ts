import type { Prisma, PrismaClient, SupplierStatus } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { recordActivity } from '../activity/activity.js';
import { maskAccountIdentifier } from './bank-accounts.service.js';
import { invalidateFinancialApprovalForProperty } from '../onboarding/onboarding-financial-approval.js';
import type { CreateSupplierInput, UpdateSupplierInput } from './suppliers.schemas.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). Plain CRUD, no ledger
 * posting — see SupplierInvoiceService/SupplierPaymentService for the
 * actual ACCOUNTS_PAYABLE producers. Bank details, if supplied, are masked
 * via the existing maskAccountIdentifier (bank-accounts.service.ts) before
 * persisting — the raw value never touches a DB column or a response body,
 * same discipline as BankAccount.
 */

export interface SupplierView {
  id: string;
  publicReference: string;
  propertyId: string;
  name: string;
  legalIdentityType: string | null;
  legalIdentityValue: string | null;
  bankInstitutionName: string | null;
  bankAccountName: string | null;
  bankAccountIdentifierMasked: string | null;
  defaultExpenseAccountId: string | null;
  status: SupplierStatus;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

function toView(s: {
  id: string;
  publicReference: string;
  propertyId: string;
  name: string;
  legalIdentityType: string | null;
  legalIdentityValue: string | null;
  bankInstitutionName: string | null;
  bankAccountName: string | null;
  bankAccountIdentifierMasked: string | null;
  defaultExpenseAccountId: string | null;
  status: SupplierStatus;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): SupplierView {
  return {
    id: s.id,
    publicReference: s.publicReference,
    propertyId: s.propertyId,
    name: s.name,
    legalIdentityType: s.legalIdentityType,
    legalIdentityValue: s.legalIdentityValue,
    bankInstitutionName: s.bankInstitutionName,
    bankAccountName: s.bankAccountName,
    bankAccountIdentifierMasked: s.bankAccountIdentifierMasked,
    defaultExpenseAccountId: s.defaultExpenseAccountId,
    status: s.status,
    createdByUserId: s.createdByUserId,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

export class SuppliersService {
  constructor(private readonly prisma: PrismaClient) {}

  private async getOwnedProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({ where: { id: propertyId, organisationId } });
    if (!property) throw new NotFoundError('Property not found');
    return property;
  }

  private async assertExpenseAccount(
    tx: Prisma.TransactionClient,
    organisationId: string,
    propertyId: string,
    accountId: string,
  ) {
    const account = await tx.accountingAccount.findFirst({ where: { id: accountId, organisationId, propertyId } });
    if (!account) throw new NotFoundError('Expense account not found');
    if (account.classification !== 'EXPENSE') {
      throw new ConflictError(`${account.code} — ${account.name} is not an EXPENSE-classified account.`);
    }
    if (!account.isActive) {
      throw new ConflictError(`Account ${account.code} — ${account.name} is deactivated.`);
    }
  }

  async create(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: CreateSupplierInput,
  ): Promise<SupplierView> {
    await this.getOwnedProperty(organisationId, propertyId);

    const supplier = await this.prisma.$transaction(async (tx) => {
      const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId } });
      if (!configuration) {
        throw new ConflictError('Start financial setup for this property before adding a supplier.');
      }

      if (input.defaultExpenseAccountId) {
        await this.assertExpenseAccount(tx, organisationId, propertyId, input.defaultExpenseAccountId);
      }

      const duplicate = await tx.supplier.findFirst({ where: { propertyId, name: input.name } });
      if (duplicate) {
        throw new ConflictError(`A supplier named "${input.name}" already exists on this property.`);
      }

      const created = await withPublicReference('SUPP', (publicReference) =>
        tx.supplier.create({
          data: {
            publicReference,
            organisationId,
            propertyId,
            financialConfigurationId: configuration.id,
            name: input.name,
            legalIdentityType: input.legalIdentityType ?? null,
            legalIdentityValue: input.legalIdentityValue ?? null,
            bankInstitutionName: input.bankDetails?.bankInstitutionName ?? null,
            bankAccountName: input.bankDetails?.bankAccountName ?? null,
            bankAccountIdentifierMasked: input.bankDetails
              ? maskAccountIdentifier(input.bankDetails.bankAccountIdentifier)
              : null,
            defaultExpenseAccountId: input.defaultExpenseAccountId ?? null,
            createdByUserId: actorUserId,
          },
        }),
      );

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_CREATED',
        entityType: 'Supplier',
        entityId: created.id,
        title: `Supplier added: ${created.name}`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);

      return created;
    });

    return toView(supplier);
  }

  async update(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    supplierId: string,
    input: UpdateSupplierInput,
  ): Promise<SupplierView> {
    await this.getOwnedProperty(organisationId, propertyId);

    const supplier = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.supplier.findFirst({ where: { id: supplierId, organisationId, propertyId } });
      if (!existing) throw new NotFoundError('Supplier not found');

      if (input.defaultExpenseAccountId) {
        await this.assertExpenseAccount(tx, organisationId, propertyId, input.defaultExpenseAccountId);
      }

      if (input.name && input.name !== existing.name) {
        const duplicate = await tx.supplier.findFirst({ where: { propertyId, name: input.name } });
        if (duplicate) {
          throw new ConflictError(`A supplier named "${input.name}" already exists on this property.`);
        }
      }

      const updated = await tx.supplier.update({
        where: { id: supplierId },
        data: {
          name: input.name,
          legalIdentityType: input.legalIdentityType,
          legalIdentityValue: input.legalIdentityValue,
          defaultExpenseAccountId: input.defaultExpenseAccountId,
          status: input.status,
          ...(input.bankDetails !== undefined
            ? {
                bankInstitutionName: input.bankDetails?.bankInstitutionName ?? null,
                bankAccountName: input.bankDetails?.bankAccountName ?? null,
                bankAccountIdentifierMasked: input.bankDetails
                  ? maskAccountIdentifier(input.bankDetails.bankAccountIdentifier)
                  : null,
              }
            : {}),
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_UPDATED',
        entityType: 'Supplier',
        entityId: updated.id,
        title: `Supplier updated: ${updated.name}`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);

      return updated;
    });

    return toView(supplier);
  }

  async list(organisationId: string, propertyId: string, filters: { status?: SupplierStatus }): Promise<SupplierView[]> {
    await this.getOwnedProperty(organisationId, propertyId);
    const suppliers = await this.prisma.supplier.findMany({
      where: { organisationId, propertyId, status: filters.status },
      orderBy: { name: 'asc' },
    });
    return suppliers.map(toView);
  }

  async get(organisationId: string, propertyId: string, supplierId: string): Promise<SupplierView> {
    await this.getOwnedProperty(organisationId, propertyId);
    const supplier = await this.prisma.supplier.findFirst({ where: { id: supplierId, organisationId, propertyId } });
    if (!supplier) throw new NotFoundError('Supplier not found');
    return toView(supplier);
  }
}
