/**
 * Strips Australian tax/banking identifiers out of document text BEFORE
 * it ever reaches an AI provider — this is the real finding this module
 * exists to close: a strata scheme's financial intake form routinely
 * states its TFN, ABN, BSB and bank account number in plain text, and
 * the onboarding module's "capture every other labelled field" catch-all
 * contracts (see onboarding/processing/extraction/category-contracts/
 * roll-and-intake-forms.contract.ts) would otherwise faithfully extract
 * (and a naive implementation would transmit to the AI provider) exactly
 * those numbers. Replacing them with a labelled placeholder BEFORE
 * building the AI prompt means the provider never sees the real value at
 * all — not "redacted after the fact", genuinely never transmitted — and
 * the model still correctly reports that a labelled field (e.g. "TFN")
 * was present on the form, honestly, without inventing or losing the
 * presence of that field.
 *
 * Lives in `lib/`, not the `onboarding` module, deliberately — it is also
 * used by `property-documents/nsw-strata-plan/vision-fallback.ts` to
 * decide which page IMAGES are safe to send to a vision model (see
 * `redactSensitiveIdentifiers`'s use there), and `property-documents` is
 * the more foundational module `onboarding` already builds on top of;
 * having that module import FROM `onboarding` would invert the
 * dependency direction. A shared `lib/` utility has no such direction.
 *
 * Deliberately pattern-based, not a registered-field-name allowlist like
 * platform/privacy-policy.ts's maskPiiFields — that function masks known
 * COLUMNS on fixed models; this has to find identifiers embedded in
 * free-text OCR/native-text content and in an open-ended "any label on
 * this form" catch-all, where no fixed field name exists to key off.
 */

export interface RedactionMatch {
  type: 'TFN' | 'ABN' | 'BSB' | 'BANK_ACCOUNT_NUMBER' | 'CREDIT_CARD';
}

const PLACEHOLDER: Record<RedactionMatch['type'], string> = {
  TFN: '[REDACTED-TFN]',
  ABN: '[REDACTED-ABN]',
  BSB: '[REDACTED-BSB]',
  BANK_ACCOUNT_NUMBER: '[REDACTED-ACCOUNT-NUMBER]',
  CREDIT_CARD: '[REDACTED-CARD-NUMBER]',
};

/** ATO's published TFN check-digit algorithm (weights 1,4,3,7,5,8,6,9,10
 * over the first 9 digits, sum mod 11 === 0) — real checksum validation,
 * not just "9 digits", so an arbitrary 9-digit number (an invoice total,
 * a phone number) isn't flagged as a false positive. */
function isValidTfn(digits: string): boolean {
  if (digits.length !== 9) return false;
  const weights = [1, 4, 3, 7, 5, 8, 6, 9, 10];
  const sum = digits.split('').reduce((acc, d, i) => acc + Number(d) * weights[i]!, 0);
  return sum % 11 === 0;
}

/** ABR's published ABN check-digit algorithm: subtract 1 from the first
 * digit, weight all 11 digits (10,1,3,5,7,9,11,13,15,17,19), sum must be
 * divisible by 89. Exported for quote-extraction's ABN pre-pass
 * (`findAbnCandidates` below) — same checksum, reused, never reimplemented. */
export function isValidAbn(digits: string): boolean {
  if (digits.length !== 11) return false;
  const weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  const adjusted = [Number(digits[0]) - 1, ...digits.slice(1).split('').map(Number)];
  const sum = adjusted.reduce((acc, d, i) => acc + d * weights[i]!, 0);
  return sum % 89 === 0;
}

/** BSB/account numbers have no public checksum — flagged only in the
 * context of their own label. A naive "label, then up to N characters,
 * then a number" proximity regex looked plausible but broke on a real
 * form whose actual OCR layout was two labels sharing one line followed
 * by both their values on the NEXT line — "BSB Account Number\n182222
 * 243240074" — which a same-line adjacency window can't bridge, and
 * worse, let a later pattern grab the WRONG column's number. Rather than
 * build a more elaborate column-aligner (fragile against other layouts
 * this hasn't been tested against), this works line-by-line instead:
 * find any line carrying one of these labels, and redact every digit
 * run of 4+ on THAT line and the line immediately after it. It can't
 * always tell BSB's number from Account Number's when both are labelled
 * together — both get redacted either way (every type whose label
 * appeared on that line is recorded as found, accepting imprecise
 * attribution over a missed number), and erring toward redacting a
 * nearby non-sensitive 4+ digit number is the acceptable cost for never
 * missing a real one. */
const LABELLED_NUMBER_TYPES: Array<{ type: 'BSB' | 'BANK_ACCOUNT_NUMBER' | 'TFN' | 'ABN'; label: RegExp }> = [
  { type: 'BSB', label: /\bBSB\b/i },
  { type: 'BANK_ACCOUNT_NUMBER', label: /\b(?:account\s*(?:number|no\.?|#)|acc\.?\s*no\.?|a\/c\s*no\.?)\b/i },
  { type: 'TFN', label: /\bT\.?F\.?N\.?\b|\btax\s*file\s*number\b/i },
  { type: 'ABN', label: /\bA\.?B\.?N\.?\b|\baustralian\s*business\s*number\b/i },
];

function redactLabelledLines(text: string, found: Set<RedactionMatch['type']>): string {
  const lines = text.split('\n');
  const redactNumbersOnLine = (lineIndex: number) => {
    if (lineIndex < 0 || lineIndex >= lines.length) return;
    lines[lineIndex] = lines[lineIndex]!.replace(/\d{4,}/g, () => '[REDACTED-NUMBER]');
  };

  for (let i = 0; i < lines.length; i++) {
    const matchedTypes = LABELLED_NUMBER_TYPES.filter((t) => t.label.test(lines[i]!));
    if (matchedTypes.length === 0) continue;
    matchedTypes.forEach((t) => found.add(t.type));
    redactNumbersOnLine(i);
    redactNumbersOnLine(i + 1);
  }
  return lines.join('\n');
}

const CREDIT_CARD_PATTERN = /\b(?:\d[ -]?){13,16}\b/g;

function luhnValid(digitsOnly: string): boolean {
  let sum = 0;
  let alternate = false;
  for (let i = digitsOnly.length - 1; i >= 0; i--) {
    let d = Number(digitsOnly[i]);
    if (alternate) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

/** Redacts every recognised identifier in `text`, returning the redacted
 * text and which types were found (for logging/review — never the raw
 * values themselves). The labelled line-sweep runs first (it's the more
 * reliable signal — an explicit "BSB"/"TFN"/etc. label — and handles
 * numbers a bare checksum scan can't, like a 6-digit BSB with no
 * checksum of its own); the checksum-validated bare-digit scans below
 * then catch a TFN/ABN with no label at all. */
export function redactSensitiveIdentifiers(text: string): { redacted: string; found: RedactionMatch['type'][] } {
  const found = new Set<RedactionMatch['type']>();
  let redacted = redactLabelledLines(text, found);

  redacted = redacted.replace(/\b\d{9}\b/g, (match) => {
    if (isValidTfn(match)) {
      found.add('TFN');
      return PLACEHOLDER.TFN;
    }
    return match;
  });

  redacted = redacted.replace(/\b\d{2}[\s]?\d{3}[\s]?\d{3}[\s]?\d{3}\b/g, (match) => {
    const digits = match.replace(/\s/g, '');
    if (digits.length === 11 && isValidAbn(digits)) {
      found.add('ABN');
      return PLACEHOLDER.ABN;
    }
    return match;
  });

  redacted = redacted.replace(CREDIT_CARD_PATTERN, (match) => {
    const digits = match.replace(/[\s-]/g, '');
    if (digits.length >= 13 && digits.length <= 16 && luhnValid(digits)) {
      found.add('CREDIT_CARD');
      return PLACEHOLDER.CREDIT_CARD;
    }
    return match;
  });

  return { redacted, found: [...found] };
}

/** Same redaction, applied to an already-extracted value before it's
 * persisted — defense in depth for the case a value reached this far
 * some other way (a human-typed correction, a deterministic CSV/XLSX
 * cell that was never routed through the AI prompt redaction above). */
export function redactSensitiveValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return redactSensitiveIdentifiers(value).redacted;
}

const ABN_LABEL = /\bA\.?B\.?N\.?\b|\baustralian\s*business\s*number\b/i;
const BARE_ABN_PATTERN = /\b\d{2}[\s]?\d{3}[\s]?\d{3}[\s]?\d{3}\b/g;

export interface AbnCandidate {
  /** Normalised 11-digit ABN, formatted "NN NNN NNN NNN" for display. */
  abn: string;
  pageNumber: number;
  /** The matched line, trimmed — never the surrounding document, and never
   * anything beyond what's needed to show a reviewer where this came from. */
  evidence: string;
}

/**
 * M5 quotation-extraction ABN pre-pass — deliberately separate from (and
 * run strictly BEFORE) redactSensitiveIdentifiers. Reuses this module's
 * own isValidAbn checksum; this is additive only — redactSensitiveIdentifiers
 * itself is completely unchanged, so every existing caller (onboarding's
 * own document categories) keeps redacting ABNs with no extraction
 * attempt, exactly as before.
 *
 * A bare checksum-valid 11-digit run is NOT enough on its own — plenty of
 * unrelated numbers (invoice numbers, phone numbers) pass the ABN checksum
 * by coincidence. Only a checksum-valid number sitting near an explicit
 * "ABN"/"Australian Business Number" label (same line, or the line
 * immediately after the label — mirroring redactLabelledLines's own
 * line-adjacency window, since real-world OCR layouts routinely put a
 * label on one line and its value on the next) is reported as a
 * candidate. Checksum validity proves the number is a well-formed ABN,
 * never that it is genuinely this contractor's own registered ABN, that
 * the business is currently registered, or that the contractor's claimed
 * identity is verified — callers must never present it as such.
 */
export function findAbnCandidates(pageText: string, pageNumber: number): AbnCandidate[] {
  const lines = pageText.split('\n');
  const candidates: AbnCandidate[] = [];
  const seen = new Set<string>();

  const scanLineForAbn = (lineIndex: number) => {
    if (lineIndex < 0 || lineIndex >= lines.length) return;
    const line = lines[lineIndex]!;
    for (const match of line.matchAll(BARE_ABN_PATTERN)) {
      const digits = match[0].replace(/\s/g, '');
      if (digits.length !== 11 || !isValidAbn(digits)) continue;
      const formatted = `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8, 11)}`;
      const dedupeKey = `${pageNumber}:${digits}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      candidates.push({ abn: formatted, pageNumber, evidence: line.trim().slice(0, 200) });
    }
  };

  for (let i = 0; i < lines.length; i++) {
    if (!ABN_LABEL.test(lines[i]!)) continue;
    scanLineForAbn(i);
    scanLineForAbn(i + 1);
  }

  return candidates;
}
