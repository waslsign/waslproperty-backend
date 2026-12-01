import { z } from 'zod';
import type { ExtractionSourceType, OnboardingDocumentCategory } from '@prisma/client';
import type { ExtractedPage } from '../../../property-documents/extraction-provider.interface.js';

/** One flattened (fieldPath, value, source page) triple, before confidence
 * is derived — the generic equivalent of nsw-strata-plan's per-field
 * `{value, pageNumber}` wrapping, produced by flattenRawInterpretation()
 * for any AI_INTERPRETER contract's raw output, or directly by a
 * deterministic (CSV/XLSX) parser. */
export interface FlatExtractedValue {
  fieldPath: string;
  value: unknown;
  pageNumber: number | null;
  /** Row/sheet context for a deterministic parse — never set for AI
   * interpretation (which only ever knows a page number). */
  sourceSheet?: string | null;
  sourceRow?: number | null;
}

export interface ValidationIssueInput {
  code: string;
  severity: 'INFO' | 'REVIEW' | 'BLOCKING';
  message: string;
  fieldPath?: string;
}

/**
 * How one onboarding document category is turned into FlatExtractedValue[].
 * Deliberately data, not code-per-category sprawl: adding a 15th category
 * (or changing a prompt) means adding/editing one contract object here,
 * never touching the job handler, the confidence/provenance logic, or the
 * persistence layer. Reusable, never SP98390/Stratafy-layout-specific —
 * every prompt and schema here describes the GENERAL shape of a document
 * type (e.g. "a balance sheet has fund balances, assets, liabilities"),
 * never a specific scheme's numbers.
 *
 * A category is NOT bound to one fixed method — the same logical document
 * (e.g. a lot entitlement schedule) can arrive as a structured CSV/XLSX
 * export OR a scanned PDF, and the orchestrator (extract-document.ts)
 * picks whichever of these a contract actually offers for the uploaded
 * file's real content type, falling back to the AI interpreter path for
 * anything PDF/image. REGISTERED_STRATA_PLAN has no entry here at all —
 * it is special-cased straight onto the existing, complete
 * property-documents/nsw-strata-plan pipeline instead of a contract.
 */
export interface CategoryExtractionContract {
  category: OnboardingDocumentCategory;
  /** Parses a CSV export's header-keyed rows into flat extracted values —
   * no AI call, no provenance guessing. The caller wraps each result with
   * sourceType CSV_PARSE and HIGH confidence (deterministic parsing has
   * no OCR-style uncertainty). Omitted for a category with no realistic
   * structured-export form. */
  parseCsvRows?: (rows: Array<Record<string, string>>) => FlatExtractedValue[];
  /** Same contract as parseCsvRows, for an XLSX export's sheets (each
   * already read into header-keyed rows by xlsx-reader.ts). */
  parseXlsxSheets?: (
    sheets: Array<{ sheetName: string; rows: Array<Record<string, string>> }>,
  ) => FlatExtractedValue[];
  /** The AI-interpretation path, for a scanned/native-text PDF (or an
   * image) with no structured export available. Present on every category
   * that can plausibly arrive as a PDF — in practice, all of them. */
  aiInterpreter?: {
    /** zod schema the model's raw JSON must match — every leaf/row must
     * follow the `{value, pageNumber}` or `{...primitiveFields, pageNumber}`
     * convention documented on flattenRawInterpretation() below. */
    rawSchema: z.ZodTypeAny;
    /** The literal "Respond with EXACTLY this JSON shape: ..." text for
     * the prompt — written out explicitly (not derived from rawSchema) so
     * the model sees a human-readable shape, same convention as
     * nsw-strata-plan/interpreter.ts. */
    schemaInstruction: string;
    /** Category-specific extraction guidance appended to the shared
     * system prompt (what this document type is, what to look for) —
     * never scheme-specific values or layouts. */
    promptHints: string;
    /** Overrides env.DOCUMENT_ANALYSIS_MAX_AI_OUTPUT_TOKENS for this
     * category only — an open-ended "capture every other labelled field"
     * catch-all (the two intake-form contracts) can genuinely need more
     * than the M15-shared default sized for a handful of named fields.
     * Confirmed necessary, not speculative: a real SP98390 financial
     * intake form repeatedly hit the shared default, truncating mid-JSON
     * and burning through every retry before finally succeeding with an
     * empty formFields array — valid JSON, but silently incomplete. */
    maxOutputTokens?: number;
  };
}

/** Walks an AI_INTERPRETER contract's raw parsed JSON into flat
 * (fieldPath, value, pageNumber) triples. Two leaf shapes are recognised,
 * matching every contract's rawSchema convention:
 *   1. `{value, pageNumber}` — a single wrapped field.
 *   2. `{field1, field2, ..., pageNumber}` — a row object (e.g. one
 *      creditor, one lot) whose primitive sibling fields all share that
 *      row's one pageNumber, exactly like nsw-strata-plan's own
 *      `lots: [{lotNumber, unitsOfEntitlement, pageNumber}]` shape.
 * Arrays recurse with a `[i]` path segment; anything else recurses by key.
 * A primitive value reached with no `pageNumber` anywhere in its ancestry
 * is a contract bug (every contract's own test should catch this), so it
 * is reported with pageNumber null rather than silently dropped. */
export function flattenRawInterpretation(node: unknown, path = ''): FlatExtractedValue[] {
  const out: FlatExtractedValue[] = [];

  function walk(value: unknown, currentPath: string) {
    if (value === null || value === undefined) return;

    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${currentPath}[${index}]`));
      return;
    }

    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);

      if (keys.length === 2 && 'value' in obj && 'pageNumber' in obj) {
        out.push({
          fieldPath: currentPath,
          value: obj.value,
          pageNumber: (obj.pageNumber as number | null) ?? null,
        });
        return;
      }

      if ('pageNumber' in obj) {
        const pageNumber = (obj.pageNumber as number | null) ?? null;
        for (const [key, child] of Object.entries(obj)) {
          if (key === 'pageNumber') continue;
          const childPath = currentPath ? `${currentPath}.${key}` : key;
          if (child !== null && typeof child === 'object') {
            walk(child, childPath);
          } else {
            out.push({ fieldPath: childPath, value: child, pageNumber });
          }
        }
        return;
      }

      for (const [key, child] of Object.entries(obj)) {
        walk(child, currentPath ? `${currentPath}.${key}` : key);
      }
      return;
    }

    // A bare primitive with no pageNumber in its ancestry — the contract
    // didn't follow either convention. Reported, not dropped, so a
    // contract bug shows up as a LOW-confidence/no-source field rather
    // than silently vanishing data.
    out.push({ fieldPath: currentPath, value, pageNumber: null });
  }

  walk(node, path);
  return out.filter((f) => f.fieldPath.length > 0);
}

/** Looks up the OCR/native-text confidence for the page a value came
 * from — the same "confidence is derived from measurable signals, never
 * asked of the model" principle as nsw-strata-plan/confidence.ts, just
 * generalised to any page set instead of one document's own. */
export function pageConfidence(pages: ExtractedPage[], pageNumber: number | null): number | null {
  if (pageNumber === null) return null;
  return pages.find((p) => p.pageNumber === pageNumber)?.confidence ?? null;
}

export type { ExtractionSourceType };

// --- Shared zod building blocks for every AI_INTERPRETER contract's
// rawSchema — keeps every category's schema visibly following the same
// two conventions flattenRawInterpretation() understands, instead of each
// contract file reinventing the wrapping. ---

/** A single wrapped leaf field: `{value, pageNumber}`. */
export function wrappedField<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.object({
    value: valueSchema.nullable(),
    pageNumber: z.number().int().positive().nullable(),
  });
}

/** A repeating row whose primitive fields all share one pageNumber, e.g.
 * one creditor or one lot — `{...shape, pageNumber}`. */
export function rowWithPage<T extends z.ZodRawShape>(shape: T) {
  return z.object({ ...shape, pageNumber: z.number().int().positive().nullable() });
}
