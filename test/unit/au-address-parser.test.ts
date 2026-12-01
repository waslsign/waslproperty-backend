import { describe, expect, it } from 'vitest';
import { parseAuAddress } from '../../src/lib/au-address-parser.js';

describe('parseAuAddress', () => {
  it('splits a clean street, suburb, state, postcode address', () => {
    expect(parseAuAddress('25 Smith Street, Bondi, NSW 2026')).toEqual({
      addressLine1: '25 Smith Street',
      city: 'Bondi',
      state: 'NSW',
      postalCode: '2026',
    });
  });

  it('handles a trailing country and comma-separated state/postcode', () => {
    expect(parseAuAddress('123 George Street, Sydney, NSW, 2000, Australia')).toEqual({
      addressLine1: '123 George Street',
      city: 'Sydney',
      state: 'NSW',
      postalCode: '2000',
    });
  });

  it('is case-insensitive on the state abbreviation', () => {
    expect(parseAuAddress('1 Example Rd, Perth, wa 6000')).toMatchObject({
      state: 'WA',
      postalCode: '6000',
    });
  });

  it('falls back to the full raw string with no guessed split when there is no comma before the state', () => {
    expect(parseAuAddress('Bondi NSW 2026')).toEqual({
      addressLine1: 'Bondi',
      city: null,
      state: 'NSW',
      postalCode: '2026',
    });
  });

  it('returns an all-null split, never guessing, when no state/postcode is found at all', () => {
    expect(parseAuAddress('Some unparseable scrawl from a scanned document')).toEqual({
      addressLine1: 'Some unparseable scrawl from a scanned document',
      city: null,
      state: null,
      postalCode: null,
    });
  });

  it('still extracts suburb and postcode from a real registered-strata-plan address with no state token at all (SP98390)', () => {
    expect(parseAuAddress('49 Tungarra Road, Girraween 2145')).toEqual({
      addressLine1: '49 Tungarra Road',
      city: 'Girraween',
      state: null,
      postalCode: '2145',
    });
  });

  it('extracts only the postcode, never guessing a street/suburb split, when there is no comma to mark the boundary', () => {
    expect(parseAuAddress('49 Tungarra Road Girraween 2145')).toEqual({
      addressLine1: '49 Tungarra Road Girraween',
      city: null,
      state: null,
      postalCode: '2145',
    });
  });

  it('never fabricates a postcode shorter or longer than 4 digits', () => {
    expect(parseAuAddress('1 Example St, Nowhere, NSW 123')).toEqual({
      addressLine1: '1 Example St, Nowhere, NSW 123',
      city: null,
      state: null,
      postalCode: null,
    });
  });
});
