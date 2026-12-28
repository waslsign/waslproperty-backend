/**
 * M6 final remediation (design doc §20.2) — READ-ONLY dev assessment of
 * legacy MANUAL purchase commitments on maintenance-linked work orders.
 * Prints every such commitment and what its controlled reconciliation path
 * is (reconciled at formal issuance with a LEGACY_RECONCILIATION event;
 * already lifecycle-managed after issuance; or released only through the
 * cancellation obligation assessment). Never writes anything — no
 * deletion, no relabelling of origin, no fabricated authorisation.
 *
 * Usage: npm run commitments:assess-legacy   (uses .env's DATABASE_URL)
 */
import { PrismaClient } from '@prisma/client';
import { PurchaseCommitmentService } from '../src/modules/financials/purchase-commitment.service.js';

const prisma = new PrismaClient();

async function main() {
  const rows = await new PurchaseCommitmentService(prisma).listLegacyManualCommitments();
  const byPath = new Map<string, number>();
  for (const row of rows) byPath.set(row.reconciliationPath, (byPath.get(row.reconciliationPath) ?? 0) + 1);
  console.log(`Legacy MANUAL commitments on maintenance-linked work orders: ${rows.length}`);
  for (const [path, count] of byPath) console.log(`  ${path}: ${count}`);
  console.table(
    rows.map((r) => ({
      commitment: r.publicReference,
      workOrder: r.workOrderPublicReference,
      workOrderStatus: r.workOrderStatus,
      status: r.status,
      committed: r.committedAmount,
      outstanding: r.outstandingAmount,
      path: r.reconciliationPath,
    })),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
