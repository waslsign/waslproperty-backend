import type { Prisma, PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { ACTIVITY_EVENT_VISIBILITY, activityVisibilityFilter } from '../activity/activity-visibility.js';
import { AuthorizationService } from '../authorization/authorization.service.js';

/**
 * M7 — maintenance-m7-architecture-design.md §21 (client §14). The complete
 * maintenance history is a READ-TIME MERGE of records that already exist:
 * activity events (by entity id), document references (never copies — each
 * points at its existing authorised download/list route), ledger journal
 * references, purchase commitment events and supplier payment allocations.
 * Nothing is stored, so there is no separate archive and no duplicated
 * document or personal information.
 *
 * Visibility (backend-enforced, independent of the UI):
 *  - the route needs work_orders.view (residents / lot owners never reach it);
 *  - activity passes through the §18.4 ACTIVITY_EVENT_VISIBILITY filter, so
 *    invoice / payment / commitment / closeout / cancellation events need
 *    financials.view (and work_orders.* as mapped);
 *  - event types outside the map need activity.view (the activity feed's
 *    own gate); committee events additionally need committee.view or
 *    maintenance.manage;
 *  - activity descriptions are operational notes (§18.3) — stripped for
 *    callers without work_orders.manage;
 *  - quote documents need quotes.view; invoice documents, journals,
 *    commitment events and payments need financials.view.
 */

export type HistoryEntryKind = 'ACTIVITY' | 'DOCUMENT' | 'LEDGER' | 'COMMITMENT_EVENT' | 'PAYMENT';

export interface HistoryEntry {
  at: string;
  kind: HistoryEntryKind;
  eventType: string | null;
  title: string;
  description: string | null;
  actor: { id: string; firstName: string; lastName: string } | null;
  refs: {
    entityType: string;
    entityId: string;
    downloadPath?: string;
    journalPublicReference?: string;
  };
}

export interface WorkOrderHistory {
  workOrderId: string;
  publicReference: string;
  viewer: { financialDetails: boolean; operationalNotes: boolean };
  entries: HistoryEntry[];
}

const actorSelect = { select: { id: true, firstName: true, lastName: true } } as const;

export class WorkOrderHistoryService {
  private readonly authz: AuthorizationService;

  constructor(private readonly prisma: PrismaClient) {
    this.authz = new AuthorizationService(prisma);
  }

  async getHistory(organisationId: string, auth: AuthContext, workOrderId: string): Promise<WorkOrderHistory> {
    const workOrder = await this.prisma.workOrder.findFirst({ where: { id: workOrderId, organisationId } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    const propertyId = workOrder.propertyId;
    const [canFinancials, canManage, canActivity, canQuotes, canCommittee, canMaintenanceManage] = await Promise.all([
      this.authz.can(auth, 'financials.view', propertyId),
      this.authz.can(auth, 'work_orders.manage', propertyId),
      this.authz.can(auth, 'activity.view', propertyId),
      this.authz.can(auth, 'quotes.view', propertyId),
      this.authz.can(auth, 'committee.view', propertyId),
      this.authz.can(auth, 'maintenance.manage', propertyId),
    ]);

    const mr = workOrder.maintenanceRequestId;
    const [quotes, variations, commitment, matches, closeout, extractions, committeeRequests, rounds] = await Promise.all([
      this.prisma.contractorQuote.findMany({
        where: { organisationId, OR: [{ workOrderId }, ...(mr ? [{ quoteRound: { maintenanceRequestId: mr } }] : [])] },
        select: { id: true },
      }),
      this.prisma.workOrderVariation.findMany({ where: { workOrderId }, select: { id: true } }),
      this.prisma.purchaseCommitment.findUnique({ where: { workOrderId }, select: { id: true } }),
      this.prisma.workOrderInvoiceMatch.findMany({ where: { workOrderId }, select: { supplierInvoiceId: true } }),
      this.prisma.workOrderFinancialCloseout.findUnique({ where: { workOrderId }, select: { id: true } }),
      this.prisma.workOrderInvoiceExtraction.findMany({ where: { workOrderId }, select: { id: true } }),
      mr ? this.prisma.committeeApprovalRequest.findMany({ where: { maintenanceRequestId: mr }, select: { id: true } }) : Promise.resolve([]),
      mr ? this.prisma.quoteRound.findMany({ where: { maintenanceRequestId: mr }, select: { id: true } }) : Promise.resolve([]),
    ]);
    const invoiceIds = matches.map((m) => m.supplierInvoiceId);
    const allocations = canFinancials && invoiceIds.length
      ? await this.prisma.supplierPaymentAllocation.findMany({
          where: { supplierInvoiceId: { in: invoiceIds } },
          include: {
            payment: { select: { id: true, publicReference: true, paymentDate: true } },
            invoice: { select: { invoiceNumber: true } },
            journalEntry: { select: { id: true, publicReference: true } },
            createdByUser: actorSelect,
          },
        })
      : [];

    const entityIds = [
      workOrderId,
      ...(mr ? [mr] : []),
      ...quotes.map((q) => q.id),
      ...rounds.map((r) => r.id),
      ...variations.map((v) => v.id),
      ...committeeRequests.map((c) => c.id),
      ...(commitment ? [commitment.id] : []),
      ...invoiceIds,
      ...allocations.map((a) => a.id),
      ...(closeout ? [closeout.id] : []),
      ...extractions.map((e) => e.id),
    ];

    // --- activity -----------------------------------------------------------
    const visibility = await activityVisibilityFilter(this.prisma, auth);
    const extra: Prisma.ActivityEventWhereInput[] = [];
    if (!canActivity) extra.push({ eventType: { in: Object.keys(ACTIVITY_EVENT_VISIBILITY) as Prisma.EnumActivityEventTypeFilter['in'] } });
    if (!canCommittee && !canMaintenanceManage) {
      extra.push({
        eventType: {
          notIn: [
            'COMMITTEE_SUBMISSION_PACK_PREPARED',
            'COMMITTEE_APPROVAL_REQUESTED',
            'COMMITTEE_DECISION_RECORDED',
            'COMMITTEE_APPROVAL_RESOLVED',
            'COMMITTEE_APPROVAL_SUPERSEDED',
          ],
        },
      });
    }
    const activity = await this.prisma.activityEvent.findMany({
      where: { organisationId, entityId: { in: entityIds }, AND: [...visibility, ...extra] },
      include: { actorUser: actorSelect },
      orderBy: { createdAt: 'asc' },
    });

    const entries: HistoryEntry[] = activity.map((e) => ({
      at: e.createdAt.toISOString(),
      kind: 'ACTIVITY',
      eventType: e.eventType,
      title: e.title,
      description: canManage ? e.description : null,
      actor: e.actorUser,
      refs: { entityType: e.entityType ?? 'Unknown', entityId: e.entityId ?? workOrderId },
    }));

    // --- documents (references only) -----------------------------------------
    const [issuanceDocs, variationDocs, woAttachments, quoteDocs] = await Promise.all([
      this.prisma.workOrderIssuanceDocument.findMany({
        where: { workOrderId, status: 'GENERATED' },
        select: { id: true, version: true, createdAt: true, generatedAt: true },
      }),
      variations.length
        ? this.prisma.workOrderVariationAttachment.findMany({
            where: { workOrderVariationId: { in: variations.map((v) => v.id) } },
            include: { uploadedBy: actorSelect },
          })
        : Promise.resolve([]),
      this.prisma.workOrderAttachment.findMany({
        where: { workOrderId, ...(canFinancials ? {} : { kind: { not: 'SUPPLIER_INVOICE' } }) },
        include: { uploadedBy: actorSelect },
      }),
      canQuotes && quotes.length
        ? this.prisma.contractorQuoteAttachment.findMany({
            where: { contractorQuoteId: { in: quotes.map((q) => q.id) } },
            include: { uploadedBy: actorSelect },
          })
        : Promise.resolve([]),
    ]);
    for (const d of issuanceDocs) {
      entries.push({
        at: (d.generatedAt ?? d.createdAt).toISOString(),
        kind: 'DOCUMENT',
        eventType: null,
        title: `Formal work order version ${d.version}`,
        description: null,
        actor: null,
        refs: { entityType: 'WorkOrderIssuanceDocument', entityId: d.id, downloadPath: `/api/v1/work-orders/${workOrderId}/issuance/documents/${d.id}/download` },
      });
    }
    for (const d of variationDocs) {
      entries.push({
        at: d.createdAt.toISOString(),
        kind: 'DOCUMENT',
        eventType: null,
        title: `Variation document: ${d.fileName}`,
        description: null,
        actor: d.uploadedBy,
        refs: { entityType: 'WorkOrderVariationAttachment', entityId: d.id, downloadPath: `/api/v1/work-order-variations/${d.workOrderVariationId}/attachments` },
      });
    }
    for (const d of woAttachments) {
      entries.push({
        at: d.createdAt.toISOString(),
        kind: 'DOCUMENT',
        eventType: null,
        title: `${d.kind === 'SUPPLIER_INVOICE' ? 'Invoice document' : 'Evidence'}: ${d.fileName}${d.status === 'REJECTED' ? ' (rejected)' : ''}`,
        description: null,
        actor: d.uploadedBy,
        refs: { entityType: 'WorkOrderAttachment', entityId: d.id, downloadPath: `/api/v1/work-orders/${workOrderId}/attachments/${d.id}/download` },
      });
    }
    for (const d of quoteDocs) {
      entries.push({
        at: d.createdAt.toISOString(),
        kind: 'DOCUMENT',
        eventType: null,
        title: `Quotation document: ${d.fileName}${d.status === 'REMOVED' ? ' (replaced/removed)' : ''}`,
        description: null,
        actor: d.uploadedBy,
        refs: { entityType: 'ContractorQuoteAttachment', entityId: d.id, downloadPath: `/api/v1/quote-rounds/quotes/${d.contractorQuoteId}/attachments` },
      });
    }

    // --- financial references (financials.view) ------------------------------
    if (canFinancials) {
      const [invoices, commitmentEvents] = await Promise.all([
        invoiceIds.length
          ? this.prisma.supplierInvoice.findMany({
              where: { id: { in: invoiceIds } },
              select: {
                id: true,
                invoiceNumber: true,
                journalEntry: { select: { id: true, publicReference: true, postedAt: true } },
                reversalJournalEntry: { select: { id: true, publicReference: true, postedAt: true } },
              },
            })
          : Promise.resolve([]),
        commitment
          ? this.prisma.purchaseCommitmentEvent.findMany({
              where: { purchaseCommitmentId: commitment.id },
              include: { performedByUser: actorSelect },
              orderBy: { createdAt: 'asc' },
            })
          : Promise.resolve([]),
      ]);
      for (const inv of invoices) {
        for (const [journal, label] of [
          [inv.journalEntry, 'Invoice approval journal'],
          [inv.reversalJournalEntry, 'Invoice reversal journal'],
        ] as const) {
          if (!journal) continue;
          entries.push({
            at: journal.postedAt.toISOString(),
            kind: 'LEDGER',
            eventType: null,
            title: `${label} ${journal.publicReference} (invoice ${inv.invoiceNumber})`,
            description: null,
            actor: null,
            refs: { entityType: 'JournalEntry', entityId: journal.id, journalPublicReference: journal.publicReference },
          });
        }
      }
      for (const a of allocations) {
        entries.push({
          at: a.createdAt.toISOString(),
          kind: 'PAYMENT',
          eventType: null,
          title: `Payment ${a.payment.publicReference}: ${a.amount.toFixed(2)} allocated to invoice ${a.invoice.invoiceNumber}${a.status === 'REVERSED' ? ' (reversed)' : ''}`,
          description: null,
          actor: a.createdByUser,
          refs: { entityType: 'SupplierPaymentAllocation', entityId: a.id, journalPublicReference: a.journalEntry.publicReference },
        });
      }
      for (const ev of commitmentEvents) {
        entries.push({
          at: ev.createdAt.toISOString(),
          kind: 'COMMITMENT_EVENT',
          eventType: ev.eventType,
          title: `Commitment ${ev.eventType.toLowerCase().replace(/_/g, ' ')}: ${ev.amount.toFixed(2)}`,
          description: canManage ? ev.reason : null,
          actor: ev.performedByUser,
          refs: { entityType: 'PurchaseCommitmentEvent', entityId: ev.id },
        });
      }
    }

    entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    return {
      workOrderId,
      publicReference: workOrder.publicReference,
      viewer: { financialDetails: canFinancials, operationalNotes: canManage },
      entries,
    };
  }
}
