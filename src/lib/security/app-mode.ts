export type AppModeDiagnosticCode =
  | 'PAYSPLIT_SANDBOX_ACTIVE'
  | 'PAYSPLIT_SANDBOX_MODE_REQUIRED'
  | 'PAYSPLIT_LIVE_MODE_FORBIDDEN';

export interface AppModeResolution {
  ok: boolean;
  mode: 'sandbox' | 'missing' | 'live' | 'invalid';
  appMode: 'sandbox' | 'unconfigured' | 'live' | 'invalid';
  code: AppModeDiagnosticCode;
  message: string;
}

/**
 * Normalizes an environment variable value by trimming outer whitespace and
 * stripping a single matching pair of surrounding single or double quotes.
 * Does not mutate internal characters or log secret values.
 */
export function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function normalizeEnvValue(value: string | undefined | null): string {
  if (typeof value !== 'string') return '';
  return stripOuterQuotes(value);
}

/**
 * Resolves PaySplit's explicit financial/provider operating mode (`PAYSPLIT_APP_MODE`).
 *
 * Runtime environment (`NODE_ENV=development|test|production`) is intentionally
 * decoupled from financial provider mode (`PAYSPLIT_APP_MODE=sandbox` only).
 *
 * Fail-closed rules:
 * - Only `"sandbox"` permits provider operations (Bytid KYC, HePaid collection, HePaid payouts).
 * - Unset, `"production"`, `"live"`, `"prod"`, or unrecognized values fail closed.
 * - Never reads mode from `VITE_*` client env vars or request payloads.
 */
export function resolveAppMode(explicitMode?: string): AppModeResolution {
  const raw =
    explicitMode !== undefined
      ? explicitMode
      : process.env['PAYSPLIT_APP_MODE'];
  const normalized = normalizeEnvValue(raw).toLowerCase();

  if (normalized === 'sandbox') {
    return {
      ok: true,
      mode: 'sandbox',
      appMode: 'sandbox',
      code: 'PAYSPLIT_SANDBOX_ACTIVE',
      message:
        'PaySplit application mode is configured for sandbox-only provider operation.',
    };
  }

  if (!normalized) {
    return {
      ok: false,
      mode: 'missing',
      appMode: 'unconfigured',
      code: 'PAYSPLIT_SANDBOX_MODE_REQUIRED',
      message:
        'PAYSPLIT_APP_MODE is not set. Set PAYSPLIT_APP_MODE="sandbox" on the server; PaySplit fails closed without explicit sandbox configuration.',
    };
  }

  if (
    normalized === 'production' ||
    normalized === 'live' ||
    normalized === 'prod'
  ) {
    return {
      ok: false,
      mode: 'live',
      appMode: 'live',
      code: 'PAYSPLIT_LIVE_MODE_FORBIDDEN',
      message:
        'Live or production provider mode (PAYSPLIT_APP_MODE) is blocked in this assessment build. Set PAYSPLIT_APP_MODE="sandbox".',
    };
  }

  return {
    ok: false,
    mode: 'invalid',
    appMode: 'invalid',
    code: 'PAYSPLIT_SANDBOX_MODE_REQUIRED',
    message:
      'PAYSPLIT_APP_MODE has an invalid value on this server. Only PAYSPLIT_APP_MODE="sandbox" is permitted.',
  };
}

export function isSandboxAppModeActive(explicitMode?: string): boolean {
  return resolveAppMode(explicitMode).ok;
}

export function validateStrongHmacSecret(
  rawValue: string | undefined | null,
  minLength = 32,
):
  | { valid: true; secret: string }
  | { valid: false; reason: 'missing' | 'too_short' } {
  const secret = normalizeEnvValue(rawValue);
  if (!secret) {
    return { valid: false, reason: 'missing' };
  }
  if (secret.length < minLength) {
    return { valid: false, reason: 'too_short' };
  }
  return { valid: true, secret };
}
