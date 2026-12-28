import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AI_TOOLS } from '../../src/modules/ai/tools/tools.js';
import { INVOICE_EXTRACTION_FIELD_PATHS, invoiceAiInterpreterContract } from '../../src/modules/work-orders/invoice-extraction.contract.js';

/**
 * M7 B3b — design §17.3 (client §7). Static guarantees that AI can never
 * approve invoices, authorise expenditure, change supplier banking details,
 * create ledger entries, consume or release commitments, or initiate
 * payments:
 *  - every registered AI tool is READ-only and its module imports none of
 *    the financial mutation services;
 *  - the extraction job module cannot reach those services even
 *    transitively, and writes only extraction rows (+ activity);
 *  - the AI contract has no banking field;
 *  - the human-only extraction service never calls an approval, reversal,
 *    consumption, release or payment path.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const src = (p: string) => join(ROOT, 'src', p);
const read = (p: string) => readFileSync(src(p), 'utf8');

const FORBIDDEN_MODULES = [
  'modules/financials/supplier-invoices.service.ts',
  'modules/financials/supplier-payments.service.ts',
  'modules/financials/purchase-commitment.service.ts',
  'modules/financials/ledger-posting.service.ts',
  'modules/work-orders/work-order-invoices.service.ts',
  'modules/work-orders/work-order-closeout.service.ts',
  'modules/work-orders/invoice-extraction.service.ts',
];

function relativeImports(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of text.matchAll(/(?:import|export)\s[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    // `import type` never exists at runtime.
    if (/^import\s+type\s/.test(m[0]) || /^export\s+type\s/.test(m[0])) continue;
    const target = resolve(dirname(file), m[1]!.replace(/\.js$/, '.ts'));
    if (existsSync(target)) out.push(target);
  }
  return out;
}

function closure(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    stack.push(...relativeImports(file));
  }
  return seen;
}

describe('M7 B3b — AI guarantees (static, design §17.3)', () => {
  it('every AI tool is a READ tool and the tool registry imports no financial mutation service', () => {
    expect(AI_TOOLS.length).toBeGreaterThan(0);
    for (const tool of AI_TOOLS) {
      expect(tool.riskLevel, tool.name).toBe('READ');
      expect(tool.name, tool.name).toMatch(/^get_/);
    }
    const direct = relativeImports(src('modules/ai/tools/tools.ts')).map((f) => f.replace(`${ROOT}/src/`, ''));
    for (const forbidden of FORBIDDEN_MODULES) expect(direct).not.toContain(forbidden);
  });

  it('the invoice extraction job cannot reach supplier invoices, payments, commitments, the ledger or work order invoices — even transitively', () => {
    const reachable = [...closure(src('modules/work-orders/invoice-extraction.worker.ts'))].map((f) => f.replace(`${ROOT}/src/`, ''));
    // Sanity: the walk really follows the reused M5 pipeline.
    expect(reachable).toEqual(expect.arrayContaining(['modules/onboarding/processing/extraction/ai-interpreter.ts', 'modules/quotes/quote-extraction-worker.ts']));
    for (const forbidden of FORBIDDEN_MODULES) expect(reachable, forbidden).not.toContain(forbidden);
  });

  it('the extraction job writes only extraction rows (and activity)', () => {
    const allowed = new Set(['workOrderInvoiceExtraction', 'workOrderInvoiceExtractedField']);
    for (const file of ['modules/work-orders/invoice-extraction.worker.ts', 'modules/work-orders/invoice-extraction.budget.ts', 'modules/work-orders/invoice-extraction.contract.ts']) {
      const text = read(file);
      const writes = [...text.matchAll(/\.(\w+)\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/g)].map((m) => m[1]!);
      for (const model of writes) expect(allowed.has(model), `${file} writes ${model}`).toBe(true);
      expect(text).not.toMatch(/\$executeRaw|\$queryRaw/);
    }
  });

  it('the AI contract never asks for banking or payment-instruction details', () => {
    const keys = Object.keys(invoiceAiInterpreterContract.rawSchema.shape);
    const all = [...keys, ...INVOICE_EXTRACTION_FIELD_PATHS];
    for (const key of all) expect(key).not.toMatch(/bank|bsb|account|iban|swift|payee|card/i);
    expect(invoiceAiInterpreterContract.schemaInstruction).not.toMatch(/bsb|bank account|iban/i);
  });

  it('the (human-only) extraction service never approves, reverses, consumes, releases, posts or pays', () => {
    const text = read('modules/work-orders/invoice-extraction.service.ts');
    expect(text).not.toMatch(/\.approve\(|\.reverse\(|consumeForInvoice|closeLifecycle|release\w*\(|postApprovalWithinTransaction|supplierPayment|journalEntry|bankAccount|legalIdentity/);
    // Its only financial write path is the ordinary DRAFT edit.
    expect(text).toMatch(/this\.invoices\.update\(/);
  });
});
