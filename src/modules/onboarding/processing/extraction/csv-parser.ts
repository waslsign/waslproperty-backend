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
export function parseCsv(text: string): string[][] {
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
export function parseCsvAsRecords(text: string): Array<Record<string, string>> {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((row) => {
    const record: Record<string, string> = {};
    header.forEach((key, index) => {
      record[key] = (row[index] ?? '').trim();
    });
    return record;
  });
}
