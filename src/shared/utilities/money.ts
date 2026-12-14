/**
 * Decimal-safe Naira (major unit) <-> Kobo (minor unit) parsing utilities.
 *
 * Uses exact string + BigInt integer arithmetic so UI inputs and API payloads
 * never suffer from IEEE-754 binary floating-point rounding drift.
 */

export const MAX_SUPPORTED_MINOR_UNITS = 9_000_000_000_000_000; // <= Number.MAX_SAFE_INTEGER (₦90 trillion)

export type MoneyParseResult =
  | { ok: true; minor: number }
  | { ok: false; code: string; message: string };

const DECIMAL_NAIRA_REGEX = /^(\d+)(?:\.(\d+))?$/;

/**
 * Parses a Naira decimal string or finite number into an exact positive safe
 * integer in minor units (kobo), rejecting scientific notation, negative
 * values, zero, and values with more than 2 decimal places.
 */
export function parseNairaToMinorSafe(
  raw: string | number,
  options: { maxMinor?: number } = {},
): MoneyParseResult {
  const maxMinor = options.maxMinor ?? MAX_SUPPORTED_MINOR_UNITS;

  let text: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT_FORMAT',
        message: 'Enter a valid finite Naira amount.',
      };
    }
    text = String(raw);
    if (/[eE]/.test(text)) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT_FORMAT',
        message: 'Scientific notation is not supported for monetary amounts.',
      };
    }
  } else if (typeof raw === 'string') {
    text = raw.trim().replace(/^₦\s*/, '').replace(/,/g, '');
  } else {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_FORMAT',
      message: 'Enter a valid Naira amount.',
    };
  }

  if (!text) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_FORMAT',
      message: 'Enter a valid Naira amount.',
    };
  }

  if (text.startsWith('-')) {
    return {
      ok: false,
      code: 'NON_POSITIVE_AMOUNT',
      message: 'Amount must be greater than zero.',
    };
  }

  const match = DECIMAL_NAIRA_REGEX.exec(text);
  if (!match) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_FORMAT',
      message: 'Enter a valid Naira amount with at most 2 decimal places.',
    };
  }

  const nairaPart = match[1];
  const fracPart = match[2] ?? '';

  if (fracPart.length > 2) {
    return {
      ok: false,
      code: 'TOO_MANY_DECIMAL_PLACES',
      message: 'NGN amounts support at most 2 decimal places (kobo).',
    };
  }

  const koboPart = fracPart.padEnd(2, '0');
  const minorBig = BigInt(nairaPart) * 100n + BigInt(koboPart);

  if (minorBig <= 0n) {
    return {
      ok: false,
      code: 'NON_POSITIVE_AMOUNT',
      message: 'Amount must be greater than zero.',
    };
  }

  if (minorBig > BigInt(maxMinor) || minorBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    return {
      ok: false,
      code: 'AMOUNT_EXCEEDS_LIMIT',
      message: 'Amount exceeds the maximum supported safe integer limit.',
    };
  }

  return { ok: true, minor: Number(minorBig) };
}

/**
 * Formats an exact minor-unit integer as a clean decimal Naira string suitable
 * for controlled form inputs (e.g. 50000050 -> "500000.50", 50000000 -> "500000").
 */
export function formatMinorToEditableNaira(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) return '';
  const naira = Math.trunc(minor / 100);
  const kobo = minor % 100;
  return kobo === 0 ? String(naira) : `${naira}.${String(kobo).padStart(2, '0')}`;
}
