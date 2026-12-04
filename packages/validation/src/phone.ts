/**
 * International Phone Number utilities and validation for Kalpak Solutions
 * Uses libphonenumber-js for authoritative E.164 parsing, validation, and country code resolution.
 */

import {
  parsePhoneNumber,
  CountryCode,
  getCountries,
  getCountryCallingCode,
} from 'libphonenumber-js';

export { isValidPhoneNumber, parsePhoneNumber, type CountryCode } from 'libphonenumber-js';

export interface CountryCallingCodeOption {
  code: CountryCode; // 2-letter ISO, e.g. "IN", "US", "GB", "JP"
  name: string; // e.g. "India", "United States", "Japan"
  dialCode: string; // e.g. "+91", "+1", "+44", "+81"
  flag: string; // e.g. "🇮🇳", "🇺🇸", "🇬🇧", "🇯🇵"
}

/**
 * Returns the flag emoji corresponding to a 2-letter ISO country code.
 */
export function getFlagEmoji(countryCode: string): string {
  if (!countryCode || countryCode.length !== 2) return '🌐';
  try {
    return countryCode
      .toUpperCase()
      .replace(/./g, (char) => String.fromCodePoint(127397 + char.charCodeAt(0)));
  } catch {
    return '🌐';
  }
}

let cachedCountries: CountryCallingCodeOption[] | null = null;

/**
 * Returns dynamic list of all international countries with dial codes and flag emojis.
 */
export function getSupportedCountries(): CountryCallingCodeOption[] {
  if (cachedCountries) {
    return cachedCountries;
  }

  const rawCodes = getCountries();
  let regionNames: Intl.DisplayNames | null = null;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
    }
  } catch {
    regionNames = null;
  }

  const list: CountryCallingCodeOption[] = [];

  for (const code of rawCodes) {
    try {
      const dialCode = `+${getCountryCallingCode(code)}`;
      const name = regionNames?.of(code) || code;
      const flag = getFlagEmoji(code);

      list.push({
        code,
        name,
        dialCode,
        flag,
      });
    } catch {
      // Ignore unsupported codes
    }
  }

  // Priority common business countries first
  const priorityCodes: CountryCode[] = ['IN', 'US', 'GB', 'JP', 'SG', 'AU', 'CA', 'AE', 'DE'];

  list.sort((a, b) => {
    const aPriority = priorityCodes.indexOf(a.code);
    const bPriority = priorityCodes.indexOf(b.code);
    if (aPriority !== -1 && bPriority !== -1) return aPriority - bPriority;
    if (aPriority !== -1) return -1;
    if (bPriority !== -1) return 1;
    return a.name.localeCompare(b.name);
  });

  cachedCountries = list;
  return list;
}

export interface PhoneNormalizationResult {
  isValid: boolean;
  e164: string | null;
  nationalNumber: string | null;
  country: CountryCode | null;
  dialCode: string | null;
  error?: string;
}

/**
 * Parses and normalizes an input phone number into E.164 format.
 * Supports national input with a defaultCountry or full international format (+...).
 */
/**
 * Country code from a 2-letter code ("IN") or an English country name ("India"); undefined when
 * it cannot be recognised.
 */
export function countryCodeFrom(value?: string | null): CountryCode | undefined {
  const v = String(value ?? '').trim();
  if (!v) return undefined;
  const upper = v.toUpperCase();
  const list = getSupportedCountries();
  const byCode = list.find((c) => c.code === upper);
  if (byCode) return byCode.code;
  const lower = v.toLowerCase();
  return list.find((c) => c.name.toLowerCase() === lower)?.code;
}

/** Country assumed for a number typed without a "+" code (Kalpak is used mainly in India). */
export const DEFAULT_PHONE_COUNTRY: CountryCode = 'IN';

/** Library error codes in plain words. */
const PHONE_ERROR_TEXT: Record<string, string> = {
  INVALID_COUNTRY: 'Please add the country code to the phone number (for example +91 98765 43210).',
  NOT_A_NUMBER: 'Please enter a phone number using digits only (for example +91 98765 43210).',
  TOO_SHORT: 'This phone number is too short.',
  TOO_LONG: 'This phone number is too long.',
  INVALID_LENGTH: 'This phone number does not have the right number of digits.',
};

export function normalizePhoneNumber(
  input?: string | null,
  defaultCountryInput?: CountryCode | string | null
): PhoneNormalizationResult {
  // A number without "+" is read as a number of this country (India when none is known).
  const defaultCountry: CountryCode = countryCodeFrom(defaultCountryInput) ?? DEFAULT_PHONE_COUNTRY;
  if (!input || !input.trim()) {
    return {
      isValid: true,
      e164: null,
      nationalNumber: null,
      country: null,
      dialCode: null,
    };
  }

  const raw = input.trim();

  try {
    // Attempt parsing with libphonenumber-js
    const parsed = parsePhoneNumber(raw, defaultCountry);

    if (parsed && parsed.isValid()) {
      return {
        isValid: true,
        e164: parsed.format('E.164'),
        nationalNumber: parsed.nationalNumber,
        country: parsed.country || defaultCountry || null,
        dialCode: parsed.countryCallingCode ? `+${parsed.countryCallingCode}` : null,
      };
    }

    return {
      isValid: false,
      e164: null,
      nationalNumber: null,
      country: defaultCountry || null,
      dialCode: null,
      error: `Please enter a valid phone number for ${
        getSupportedCountries().find((c) => c.code === defaultCountry)?.name ?? defaultCountry
      }, or add the country code (for example +91 98765 43210).`,
    };
  } catch (err: any) {
    return {
      isValid: false,
      e164: null,
      nationalNumber: null,
      country: defaultCountry || null,
      dialCode: null,
      error: PHONE_ERROR_TEXT[String(err?.message)] || 'Please enter a valid phone number (for example +91 98765 43210).',
    };
  }
}
