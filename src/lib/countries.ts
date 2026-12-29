import { z } from 'zod';

/**
 * The set of ISO 3166-1 alpha-2 country codes an organisation may set as its
 * jurisdiction — an explicit, hand-maintained allowlist (not free text or
 * the full ISO list), matching the existing currency-code precedent
 * (src/lib/currencies.ts). Extend this when the business genuinely starts
 * operating in a new country, not speculatively — jurisdiction-specific
 * features (see organisation-features.ts) are keyed off this same set.
 */
export const SUPPORTED_COUNTRY_CODES = ['AU', 'US', 'GB', 'AE', 'SA', 'NZ', 'CA', 'SG'] as const;

export type CountryCode = (typeof SUPPORTED_COUNTRY_CODES)[number];

export function isSupportedCountryCode(code: string): code is CountryCode {
  return (SUPPORTED_COUNTRY_CODES as readonly string[]).includes(code);
}

export const countryCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .refine(isSupportedCountryCode, { message: 'Unsupported country code' });

/**
 * Every officially assigned ISO 3166-1 alpha-2 code (249). Distinct from
 * SUPPORTED_COUNTRY_CODES above: this is for free-standing "where are you
 * based" inputs (e.g. the public website demo enquiry form), where any real
 * country is valid — never for jurisdiction-specific behaviour.
 */
const ISO_3166_1_ALPHA2 = new Set(
  (
    'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
    'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
    'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
    'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT ' +
    'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
    'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ ' +
    'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
  ).split(' '),
);

export function isIso3166Alpha2(code: string): boolean {
  return ISO_3166_1_ALPHA2.has(code);
}
