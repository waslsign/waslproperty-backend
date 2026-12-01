import type { OnboardingDocumentCategory } from '@prisma/client';
import type { ValidationIssueInput } from './extraction.types.js';

/** Generalises nsw-strata-plan/validation.ts's severity-tagged issues[]
 * pattern across categories — each check here is pure and deterministic,
 * reading only the already-extracted (fieldPath -> value) map, never
 * re-deriving anything from raw document bytes. Never auto-resolves
 * anything; a check either reports an issue or it doesn't. */

function num(fields: Map<string, unknown>, path: string): number | null {
  const v = fields.get(path);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const CENTS_TOLERANCE = 0.01;

function closeEnough(a: number, b: number): boolean {
  return Math.abs(a - b) <= CENTS_TOLERANCE;
}

export function validateExtractedFields(
  category: OnboardingDocumentCategory,
  fields: Map<string, unknown>,
): ValidationIssueInput[] {
  const issues: ValidationIssueInput[] = [];

  if (category === 'BALANCE_SHEET') {
    const totalAssets = num(fields, 'totalAssets');
    const totalLiabilities = num(fields, 'totalLiabilities');
    const equity = num(fields, 'ownersFundsOrEquity');
    if (totalAssets !== null && totalLiabilities !== null && equity !== null) {
      if (!closeEnough(totalAssets, totalLiabilities + equity)) {
        issues.push({
          code: 'BALANCE_SHEET_DOES_NOT_BALANCE',
          severity: 'BLOCKING',
          message: `Total assets (${totalAssets}) does not equal total liabilities + equity (${totalLiabilities + equity}) as extracted.`,
        });
      }
    } else {
      issues.push({
        code: 'BALANCE_SHEET_INCOMPLETE',
        severity: 'REVIEW',
        message: 'One or more of totalAssets/totalLiabilities/ownersFundsOrEquity could not be extracted.',
      });
    }
    const cash = num(fields, 'totalCashAtBank');
    if (cash !== null && totalAssets !== null && cash > totalAssets) {
      issues.push({
        code: 'CASH_EXCEEDS_TOTAL_ASSETS',
        severity: 'BLOCKING',
        message: `Extracted cash-at-bank (${cash}) exceeds extracted total assets (${totalAssets}) — likely a mislabelled or misread figure.`,
      });
    }
  }

  if (category === 'INCOME_AND_EXPENDITURE_STATEMENT') {
    const income = num(fields, 'totalIncome');
    const expenditure = num(fields, 'totalExpenditure');
    const net = num(fields, 'netSurplusOrDeficit');
    if (income !== null && expenditure !== null && net !== null) {
      if (!closeEnough(income - expenditure, net)) {
        issues.push({
          code: 'INCOME_EXPENDITURE_NET_MISMATCH',
          severity: 'REVIEW',
          message: `Income (${income}) minus expenditure (${expenditure}) does not equal the reported net surplus/deficit (${net}).`,
        });
      }
    }
  }

  if (category === 'LEVY_AND_ARREARS_REPORT') {
    const total = num(fields, 'totalArrears');
    if (total !== null && total < 0) {
      issues.push({
        code: 'NEGATIVE_TOTAL_ARREARS',
        severity: 'REVIEW',
        message: `Total arrears extracted as negative (${total}) — confirm this is a credit balance, not a misread figure.`,
      });
    }
  }

  if (category === 'LOT_ENTITLEMENT_SCHEDULE') {
    const lotNumbers = new Set<string>();
    let rowIndex = 0;
    while (fields.has(`lots[${rowIndex}].lotNumber`)) {
      const lotNumber = String(fields.get(`lots[${rowIndex}].lotNumber`) ?? '');
      if (lotNumbers.has(lotNumber)) {
        issues.push({
          code: 'DUPLICATE_LOT_NUMBER',
          severity: 'BLOCKING',
          message: `Lot "${lotNumber}" appears more than once in the extracted schedule.`,
          fieldPath: `lots[${rowIndex}].lotNumber`,
        });
      }
      lotNumbers.add(lotNumber);
      rowIndex += 1;
    }
    if (rowIndex === 0) {
      issues.push({
        code: 'NO_LOTS_EXTRACTED',
        severity: 'BLOCKING',
        message: 'No lot/entitlement rows could be extracted from this document.',
      });
    }
  }

  return issues;
}
