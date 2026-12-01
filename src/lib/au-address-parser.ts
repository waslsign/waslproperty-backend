const AU_STATE_ABBREVIATIONS = ['NSW', 'VIC', 'QLD', 'SA', 'WA', 'TAS', 'NT', 'ACT'] as const;

/** `<state> <4-digit postcode>` anchored at (or near) the end, e.g.
 * "... Bondi NSW 2026" or "... Bondi, NSW, 2026, Australia". */
const STATE_POSTCODE_PATTERN = new RegExp(
  `\\b(${AU_STATE_ABBREVIATIONS.join('|')})\\b,?\\s*(\\d{4})\\b`,
  'i',
);

export interface ParsedAuAddress {
  addressLine1: string;
  city: string | null;
  state: string | null;
  postalCode: string | null;
}

/**
 * Best-effort split of a single raw address string (as extracted from a
 * strata document — plan.address/schemeName's address field, or an intake
 * form's `address`) into WaslProp's structured Property fields. Always a
 * SUGGESTION, never trusted silently — the caller shows it next to the
 * original raw text and lets the reviewer correct it (see Phase 3's
 * Scheme & Lots step). No AU address-validation API involved, just a
 * state+postcode anchor: whatever precedes it (split on the last comma)
 * is the suburb/city, and everything before that is addressLine1.
 *
 * Returns an all-null split (addressLine1 falling back to the full raw
 * string) when no state+postcode is found — never guesses past that
 * point.
 */
export function parseAuAddress(raw: string): ParsedAuAddress {
  const trimmed = raw.trim();
  const match = STATE_POSTCODE_PATTERN.exec(trimmed);
  if (!match || match.index === undefined || !match[1] || !match[2]) {
    return { addressLine1: trimmed, city: null, state: null, postalCode: null };
  }

  const state = match[1].toUpperCase();
  const postalCode = match[2];
  const before = trimmed.slice(0, match.index).replace(/[,\s]+$/, '');

  const lastComma = before.lastIndexOf(',');
  if (lastComma === -1) {
    // No comma before the state — the whole prefix is ambiguous between
    // street and suburb, so it's left as addressLine1 rather than guessed.
    return { addressLine1: before || trimmed, city: null, state, postalCode };
  }

  const addressLine1 = before.slice(0, lastComma).trim();
  const city = before.slice(lastComma + 1).trim();
  return {
    addressLine1: addressLine1 || before,
    city: city || null,
    state,
    postalCode,
  };
}
