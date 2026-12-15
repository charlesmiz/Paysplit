export interface CountryOption {
  code: string;
  name: string;
  dialCode: string;
  currency: string;
  exampleLocal: string;
  localPattern: RegExp;
  localHint: string;
  isPrimaryLaunchMarket: boolean;
}

/**
 * Nigeria (NG) is the initial primary launch market for PaySplit.
 * Additional corridors are included with country-specific phone validation rules.
 */
export const SUPPORTED_COUNTRIES: readonly CountryOption[] = [
  {
    code: 'NG',
    name: 'Nigeria',
    dialCode: '+234',
    currency: 'NGN',
    exampleLocal: '0803 123 4567',
    // Accepts 10 digits without leading 0 (e.g. 8031234567) or 11 digits starting with 0 (e.g. 08031234567)
    // Standard Nigerian mobile prefixes: 070, 080, 081, 090, 091
    localPattern: /^(?:0)?(?:70|80|81|90|91)\d{8}$/,
    localHint: 'Enter a valid 11-digit Nigerian mobile number (e.g., 0803 123 4567).',
    isPrimaryLaunchMarket: true,
  },
  {
    code: 'GH',
    name: 'Ghana',
    dialCode: '+233',
    currency: 'GHS',
    exampleLocal: '024 123 4567',
    localPattern: /^(?:0)?[235]\d{8}$/,
    localHint: 'Enter a valid Ghanaian phone number (e.g., 024 123 4567).',
    isPrimaryLaunchMarket: false,
  },
  {
    code: 'KE',
    name: 'Kenya',
    dialCode: '+254',
    currency: 'KES',
    exampleLocal: '0712 345 678',
    localPattern: /^(?:0)?[17]\d{8}$/,
    localHint: 'Enter a valid Kenyan mobile number (e.g., 0712 345 678).',
    isPrimaryLaunchMarket: false,
  },
  {
    code: 'ZA',
    name: 'South Africa',
    dialCode: '+27',
    currency: 'ZAR',
    exampleLocal: '082 123 4567',
    localPattern: /^(?:0)?[678]\d{8}$/,
    localHint: 'Enter a valid South African mobile number (e.g., 082 123 4567).',
    isPrimaryLaunchMarket: false,
  },
  {
    code: 'GB',
    name: 'United Kingdom',
    dialCode: '+44',
    currency: 'GBP',
    exampleLocal: '07700 900123',
    localPattern: /^(?:0)?7\d{9}$/,
    localHint: 'Enter a valid UK mobile number (e.g., 07700 900123).',
    isPrimaryLaunchMarket: false,
  },
  {
    code: 'US',
    name: 'United States',
    dialCode: '+1',
    currency: 'USD',
    exampleLocal: '415 555 0199',
    localPattern: /^[2-9]\d{2}[2-9]\d{6}$/,
    localHint: 'Enter a valid 10-digit US phone number (e.g., 415 555 0199).',
    isPrimaryLaunchMarket: false,
  },
] as const;

const COUNTRY_ALIASES: Record<string, string> = {
  NG: 'NG',
  NGA: 'NG',
  NIGERIA: 'NG',
  GH: 'GH',
  GHA: 'GH',
  GHANA: 'GH',
  KE: 'KE',
  KEN: 'KE',
  KENYA: 'KE',
  ZA: 'ZA',
  ZAF: 'ZA',
  'SOUTH AFRICA': 'ZA',
  GB: 'GB',
  GBR: 'GB',
  UK: 'GB',
  'UNITED KINGDOM': 'GB',
  US: 'US',
  USA: 'US',
  'UNITED STATES': 'US',
  'UNITED STATES OF AMERICA': 'US',
};

/**
 * Normalizes a stored or submitted country value into its canonical ISO-3166-1 alpha-2
 * code (`NG`, `GH`, `KE`, `ZA`, `GB`, `US`). Never infers country from phone numbers.
 */
export function normalizeCountryCode(
  rawCode: string | null | undefined,
): string | null {
  if (!rawCode) return null;
  const cleaned = rawCode.trim().replace(/\s+/g, ' ').toUpperCase();
  if (!cleaned) return null;
  return COUNTRY_ALIASES[cleaned] ?? null;
}

export function isNigeriaCountryCode(
  rawCode: string | null | undefined,
): boolean {
  return normalizeCountryCode(rawCode) === 'NG';
}

export function getCountryByCode(
  code: string | null | undefined,
): CountryOption | undefined {
  const canonical = normalizeCountryCode(code);
  if (!canonical) return undefined;
  return SUPPORTED_COUNTRIES.find((country) => country.code === canonical);
}

/**
 * Strips formatting characters, strips country dial code if pasted,
 * validates against the selected country's rule, and returns E.164 format.
 */
export function normalizeAndValidatePhone(
  countryCode: string,
  rawPhone: string,
): { valid: true; e164: string } | { valid: false; error: string } {
  const country = getCountryByCode(countryCode);
  if (!country) {
    return { valid: false, error: 'Please select a supported country.' };
  }

  let cleaned = rawPhone.replace(/[\s\-().]/g, '');
  const dialDigits = country.dialCode.slice(1);

  if (cleaned.startsWith(country.dialCode)) {
    cleaned = cleaned.slice(country.dialCode.length);
  } else if (cleaned.startsWith('00' + dialDigits)) {
    cleaned = cleaned.slice(dialDigits.length + 2);
  } else if (
    cleaned.startsWith(dialDigits) &&
    cleaned.length > 10 &&
    !cleaned.startsWith('0')
  ) {
    cleaned = cleaned.slice(dialDigits.length);
  }

  if (!country.localPattern.test(cleaned)) {
    return { valid: false, error: country.localHint };
  }

  const nationalDigits = cleaned.startsWith('0') ? cleaned.slice(1) : cleaned;
  return {
    valid: true,
    e164: `${country.dialCode}${nationalDigits}`,
  };
}
