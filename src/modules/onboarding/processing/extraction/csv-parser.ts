/**
 * Minimal, dependency-free RFC4180-ish CSV parser — hand-rolled rather
 * than pulling in a third-party CSV library, for the same "narrower
 * security surface" reasoning that ruled out exceljs/npm-xlsx for
 * spreadsheets (see env.ts's ONBOARDING_XLSX_* doc comment): a CSV file is
 * trivial to parse correctly in a few dozen lines, so there is no reason
 * to inherit a whole library's attack surface for it. Handles quoted
 * fields (commas/newlines inside quotes) and doubled-quote escaping; does
 * NOT evaluate anything — every cell is returned as a plain string.
 */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/** Rows keyed by the (trimmed, lowercased) header row — the convention
 * every CategoryExtractionContract's parseRows function consumes, so a
 * contract never has to deal with positional column indices. */
/** How far down a sheet the header row is looked for. Exports often start
 * with a title or metadata line or two (for example a template name above
 * the real column headings); a header further down than this is not a
 * table header. */
const HEADER_SEARCH_ROWS = 10;
const MIN_HEADER_CELLS = 3;

/**
 * Finds the table's header row in a grid of cells: the first row, within
 * the first few, with at least three non-empty cells. Title or note lines
 * above the headings (for example "SP98390_LotRollTemplate", a single
 * cell) are skipped instead of being read as the column names. A file
 * that starts with its headings is unaffected (row 0). Deliberately does
 * not look for particular words: a data row lower down that happens to
 * mention a lot must never be taken for the header. Falls back to row 0.
 */
export function findHeaderRowIndex(rows: string[][]): number {
  const filled = (row: string[]) => row.filter((cell) => cell.trim().length > 0).length;
  const index = rows.slice(0, HEADER_SEARCH_ROWS).findIndex((row) => filled(row) >= MIN_HEADER_CELLS);
  return index >= 0 ? index : 0;
}

export function parseCsvAsRecords(text: string): Array<Record<string, string>> {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const headerIndex = findHeaderRowIndex(rows);
  const header = rows[headerIndex]!.map((h) => h.trim().toLowerCase());
  return rows.slice(headerIndex + 1).map((row) => {
    const record: Record<string, string> = {};
    header.forEach((key, index) => {
      record[key] = (row[index] ?? '').trim();
    });
    return record;
  });
}
