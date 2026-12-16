import crypto from 'node:crypto';
import type { ProviderBankAccountRecord } from '../../../db/schema.ts';
import {
  normalizeEnvValue,
  resolveAppMode,
  type AppModeResolution,
} from '../../../lib/security/app-mode.ts';
import {
  maskIdentityNumber,
  redactSensitiveText,
} from '../../../lib/security/redaction.ts';
import type {
  ProviderSandboxDiagnosticCode,
  SalaryAccountStatus,
  SalaryInflowStatus,
} from '../../../shared/types/domain.ts';
import { validateProviderFeeBreakdown } from '../payment-recording.service.ts';
import {
  SalaryProviderError,
  type NormalizedPaymentWebhookEvent,
  type ProviderProductAuthInfo,
  type ProviderTransactionItem,
  type ProviderTransactionPage,
  type ProvisionSalaryAccountInput,
  type ProvisionedSalaryAccountResult,
  type SalaryCollectionProvider,
  type SalaryProviderConfigStatus,
  type WebhookSignatureCheck,
} from '../salary-provider.interface.ts';

export interface HePaidProviderOptions {
  apiKey?: string;
  webhookSecret?: string;
  baseUrl?: string;
  environment?: 'sandbox' | 'production';
  appMode?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
export const HEPAID_WEBHOOK_TOLERANCE_SECONDS = 300;
export const HEPAID_LIVE_KEY_PREFIXES = ['hp_live_', 'sk_live_', 'live_'] as const;

const ALLOWED_EXACT_SANDBOX_HOSTS = new Set([
  'hepaid-be-dev-14573850302.europe-west1.run.app',
]);

export function hasHePaidLiveKeyPrefix(apiKey: string): boolean {
  const lower = normalizeEnvValue(apiKey).toLowerCase();
  return HEPAID_LIVE_KEY_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function isHePaidSandboxEnv(
  rawEnv: string | undefined | null,
): boolean {
  const normalized = normalizeEnvValue(rawEnv).toLowerCase();
  return normalized === 'sandbox' || normalized === 'test';
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Normalizes `HEPAID_BASE_URL` (stripping outer quotes/whitespace and trailing `/v1`)
 * so both:
 * - `https://hepaid-be-dev-14573850302.europe-west1.run.app`
 * - `https://hepaid-be-dev-14573850302.europe-west1.run.app/v1`
 * resolve to the origin without ever producing `/v1/v1/...`.
 */
export function normalizeHePaidBaseUrl(rawUrl: string): string {
  const trimmed = normalizeEnvValue(rawUrl).replace(/\/+$/, '');
  return trimmed.replace(/\/v1$/i, '');
}

export function validateHePaidSandboxBaseUrl(rawUrl: string):
  | { valid: true; baseUrl: string }
  | {
      valid: false;
      code: 'HEPAID_INVALID_BASE_URL' | 'HEPAID_LIVE_URL_FORBIDDEN';
      message: string;
    } {
  const normalized = normalizeHePaidBaseUrl(rawUrl);
  if (!normalized) {
    return {
      valid: false,
      code: 'HEPAID_INVALID_BASE_URL',
      message: 'HEPAID_BASE_URL is not configured on this server.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return {
      valid: false,
      code: 'HEPAID_INVALID_BASE_URL',
      message:
        'HEPAID_BASE_URL is not a valid URL. Configure the HTTPS HePaid sandbox base URL.',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      code: 'HEPAID_INVALID_BASE_URL',
      message:
        'HEPAID_BASE_URL must use HTTPS for server-to-provider communication.',
    };
  }

  const host = parsed.hostname.toLowerCase();
  const isExplicitLiveHost =
    host === 'api.hepaid.com' ||
    host === 'hepaid.com' ||
    /(^|[.-])(live|prod|production)([.-]|$)/.test(host);

  if (isExplicitLiveHost) {
    return {
      valid: false,
      code: 'HEPAID_LIVE_URL_FORBIDDEN',
      message:
        'Live or production HePaid base URLs are blocked in this sandbox-only assessment build.',
    };
  }

  const isAllowedSandboxHost =
    ALLOWED_EXACT_SANDBOX_HOSTS.has(host) ||
    host.includes('sandbox') ||
    host.includes('-dev') ||
    host.endsWith('.test') ||
    host.endsWith('.local');

  if (!isAllowedSandboxHost) {
    return {
      valid: false,
      code: 'HEPAID_LIVE_URL_FORBIDDEN',
      message:
        'HEPAID_BASE_URL does not match an approved HePaid sandbox/dev host. Use the official HePaid sandbox URL.',
    };
  }

  return { valid: true, baseUrl: normalized };
}

function extractHeader(
  headers: Record<string, string | string[] | undefined>,
  names: string[],
): string | undefined {
  for (const name of names) {
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === target) {
        if (Array.isArray(value)) {
          const first = value[0]?.trim();
          if (first) return first;
        } else if (value?.trim()) {
          return value.trim();
        }
      }
    }
  }
  return undefined;
}

function normalizeProviderAccountStatus(raw: unknown): SalaryAccountStatus {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'active') return 'active';
  if (val === 'pending' || val === 'provisioning') return 'provisioning';
  if (val === 'deallocated' || val === 'closed') return 'closed';
  if (val === 'frozen' || val === 'suspended') return 'frozen';
  if (val === 'failed') return 'failed';
  return 'provisioning';
}

function normalizeProviderMode(raw: unknown): 'Test' | 'Live' | null {
  if (typeof raw !== 'string') return null;
  const val = raw.trim().toLowerCase();
  if (val === 'test') return 'Test';
  if (val === 'live') return 'Live';
  return null;
}

function normalizeFeeBearer(raw: unknown): 'Organization' | 'Customer' | null {
  if (typeof raw !== 'string') return null;
  const val = raw.trim().toLowerCase();
  if (val === 'organization') return 'Organization';
  if (val === 'customer') return 'Customer';
  return null;
}

function parseIntegerMinor(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function maskAccountNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 4) return null;
  return maskIdentityNumber(digits);
}

function parseProviderBankAccounts(raw: unknown): ProviderBankAccountRecord[] {
  if (!Array.isArray(raw)) return [];
  const results: ProviderBankAccountRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const accountNumber =
      typeof rec['accountNumber'] === 'string'
        ? rec['accountNumber'].replace(/\D/g, '')
        : '';
    const bankName =
      typeof rec['bankName'] === 'string' ? rec['bankName'].trim() : '';
    const bankCode =
      typeof rec['bankCode'] === 'string' ? rec['bankCode'].trim() : '';
    const accountName =
      typeof rec['accountName'] === 'string' ? rec['accountName'].trim() : '';

    if (accountNumber && bankName) {
      results.push({
        bankCode,
        bankName,
        accountNumber,
        accountName,
      });
    }
  }
  return results;
}

/**
 * Parses `HePaid-Signature` header (`t=<unix_seconds>,v1=<hex>`).
 * Supports multiple `v1=` signatures for zero-downtime secret rotation.
 */
export function parseHePaidSignatureHeader(rawHeader: string): {
  timestampSeconds: number;
  signatures: string[];
} | null {
  const parts = rawHeader
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  let timestampStr: string | null = null;
  const signatures: string[] = [];

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim().toLowerCase();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't') {
      timestampStr = val;
    } else if (key === 'v1') {
      if (/^[a-fA-F0-9]{64}$/.test(val)) {
        signatures.push(val.toLowerCase());
      }
    }
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr) || signatures.length === 0) {
    return null;
  }

  const timestampSeconds = Number(timestampStr);
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) {
    return null;
  }

  return { timestampSeconds, signatures };
}

/**
 * Computes an official HePaid webhook signature (`t=<unix_seconds>,v1=<hex>`).
 * Uses HMAC-SHA256 with the FULL webhook secret (including `whsec_` prefix)
 * over `{timestampSeconds}.{exact raw body bytes}`.
 */
export function computeHePaidWebhookSignature(
  rawBody: Buffer | string,
  webhookSecret: string,
  timestampSeconds: number,
): string {
  const bodyBuf = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(rawBody, 'utf8');
  const signedPayload = Buffer.concat([
    Buffer.from(`${timestampSeconds}.`, 'utf8'),
    bodyBuf,
  ]);
  const digest = crypto
    .createHmac('sha256', webhookSecret)
    .update(signedPayload)
    .digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

/**
 * HePaid Dedicated Virtual Collection Account Provider Adapter.
 *
 * Implements the official HePaid Product API OpenAPI contract (`openapi/product.json`):
 * - `GET  /v1/product`
 * - `POST /v1/virtual-accounts` (with `Idempotency-Key`)
 * - `GET  /v1/virtual-accounts`
 * - `GET  /v1/virtual-accounts/{reference}`
 * - `GET  /v1/virtual-accounts/{reference}/transactions`
 * - `PUT  /v1/virtual-accounts/{reference}/identity`
 * - Webhooks: `HePaid-Signature` (`t=<ts>,v1=<hex>`), `HePaid-Event-Id`, `HePaid-Event-Type`,
 *   crediting ONLY `virtual_account.credited` events.
 *
 * Fail-closed design: never simulates account creation or payment confirmation when
 * credentials are absent. Throws `PROVIDER_NOT_CONFIGURED` (503) instead.
 */
export class HePaidSalaryCollectionProvider implements SalaryCollectionProvider {
  public readonly providerName = 'hepaid';
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly explicitOptions: HePaidProviderOptions;

  constructor(options: HePaidProviderOptions = {}) {
    this.explicitOptions = options;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private getConfig(): {
    apiKey: string;
    webhookSecret: string;
    baseUrl: string;
    environment: 'sandbox' | 'production';
    rawEnv: string;
    appModeResolution: AppModeResolution;
    liveKey: boolean;
    baseUrlValidation: ReturnType<typeof validateHePaidSandboxBaseUrl>;
    diagnosticCode: ProviderSandboxDiagnosticCode;
    diagnosticMessage: string;
    configured: boolean;
  } {
    const apiKey = normalizeEnvValue(
      this.explicitOptions.apiKey ?? process.env['HEPAID_API_KEY'],
    );
    const webhookSecret = normalizeEnvValue(
      this.explicitOptions.webhookSecret ?? process.env['HEPAID_WEBHOOK_SECRET'],
    );
    const baseUrl = normalizeHePaidBaseUrl(
      this.explicitOptions.baseUrl ?? process.env['HEPAID_BASE_URL'] ?? '',
    );
    const rawEnv = normalizeEnvValue(
      this.explicitOptions.environment ?? process.env['HEPAID_ENV'],
    ).toLowerCase();
    const environment: 'sandbox' | 'production' =
      rawEnv === 'production' || rawEnv === 'live' ? 'production' : 'sandbox';
    const appModeResolution = resolveAppMode(this.explicitOptions.appMode);
    const liveKey = Boolean(apiKey) && hasHePaidLiveKeyPrefix(apiKey);
    const baseUrlValidation = validateHePaidSandboxBaseUrl(baseUrl);

    let diagnosticCode: ProviderSandboxDiagnosticCode;
    let diagnosticMessage: string;

    if (appModeResolution.mode === 'live') {
      diagnosticCode = 'PAYSPLIT_LIVE_MODE_FORBIDDEN';
      diagnosticMessage = appModeResolution.message;
    } else if (!appModeResolution.ok) {
      diagnosticCode = 'PAYSPLIT_SANDBOX_MODE_REQUIRED';
      diagnosticMessage = appModeResolution.message;
    } else if (rawEnv === 'production' || rawEnv === 'live') {
      diagnosticCode = 'HEPAID_LIVE_ENV_FORBIDDEN';
      diagnosticMessage =
        'Production HePaid mode (HEPAID_ENV=production) is blocked in this sandbox-only assessment build. Set HEPAID_ENV="sandbox".';
    } else if (!isHePaidSandboxEnv(rawEnv)) {
      diagnosticCode = 'HEPAID_ENV_REQUIRED';
      diagnosticMessage =
        'HEPAID_ENV must be explicitly set to "sandbox" (or "test") on this server; PaySplit fails closed when HEPAID_ENV is unset or unrecognized.';
    } else if (liveKey) {
      diagnosticCode = 'HEPAID_LIVE_KEY_FORBIDDEN';
      diagnosticMessage =
        'Live HePaid API keys are blocked in this sandbox-only assessment build. Configure a HePaid sandbox API key.';
    } else if (!apiKey || !baseUrl) {
      diagnosticCode = 'HEPAID_MISSING_CREDENTIALS';
      diagnosticMessage =
        'HePaid salary collection provider is not configured on this server. Set HEPAID_BASE_URL and HEPAID_API_KEY in server environment variables.';
    } else if (!baseUrlValidation.valid) {
      diagnosticCode = baseUrlValidation.code;
      diagnosticMessage = baseUrlValidation.message;
    } else {
      diagnosticCode = 'HEPAID_SANDBOX_CONFIGURED';
      diagnosticMessage =
        'HePaid sandbox salary collection provider is configured and ready.';
    }

    const configured = diagnosticCode === 'HEPAID_SANDBOX_CONFIGURED';

    return {
      apiKey,
      webhookSecret,
      baseUrl,
      environment,
      rawEnv,
      appModeResolution,
      liveKey,
      baseUrlValidation,
      diagnosticCode,
      diagnosticMessage,
      configured,
    };
  }

  public isConfigured(): boolean {
    return this.getConfig().configured;
  }

  public getConfigurationStatus(): SalaryProviderConfigStatus {
    const cfg = this.getConfig();
    const missingEnvVars: string[] = [];
    if (!cfg.baseUrl) missingEnvVars.push('HEPAID_BASE_URL');
    if (!cfg.apiKey) missingEnvVars.push('HEPAID_API_KEY');
    if (cfg.appModeResolution.mode === 'missing') {
      missingEnvVars.push('PAYSPLIT_APP_MODE');
    }
    if (!cfg.rawEnv) {
      missingEnvVars.push('HEPAID_ENV');
    }

    return {
      providerName: this.providerName,
      configured: cfg.configured,
      webhookConfigured: Boolean(cfg.webhookSecret),
      environment: cfg.environment,
      missingEnvVars,
      diagnosticCode: cfg.diagnosticCode,
      diagnosticMessage: cfg.diagnosticMessage,
      appMode: cfg.appModeResolution.appMode,
    };
  }

  private assertConfigured(): ReturnType<
    HePaidSalaryCollectionProvider['getConfig']
  > {
    const cfg = this.getConfig();
    if (
      cfg.appModeResolution.mode === 'live' ||
      cfg.rawEnv === 'production' ||
      cfg.rawEnv === 'live' ||
      cfg.liveKey ||
      (Boolean(cfg.baseUrl) && !cfg.baseUrlValidation.valid)
    ) {
      throw new SalaryProviderError(
        cfg.diagnosticMessage,
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }

    if (!cfg.apiKey || !cfg.baseUrl) {
      throw new SalaryProviderError(
        'HePaid salary collection provider is not configured on this server. Set HEPAID_BASE_URL and HEPAID_API_KEY in server environment variables (HEPAID_WEBHOOK_SECRET is optional until webhooks are registered).',
        'PROVIDER_NOT_CONFIGURED',
        503,
        false,
      );
    }

    if (!cfg.appModeResolution.ok || !isHePaidSandboxEnv(cfg.rawEnv)) {
      throw new SalaryProviderError(
        cfg.diagnosticMessage,
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }

    return cfg;
  }

  private extractEnvelopeErrorMessage(
    envelope: Record<string, unknown>,
    fallback: string,
  ): string {
    const errObj =
      envelope['error'] &&
      typeof envelope['error'] === 'object' &&
      !Array.isArray(envelope['error'])
        ? (envelope['error'] as Record<string, unknown>)
        : null;
    if (errObj && typeof errObj['message'] === 'string' && errObj['message'].trim()) {
      return redactSensitiveText(errObj['message'].trim());
    }
    if (typeof envelope['message'] === 'string' && envelope['message'].trim()) {
      return redactSensitiveText(envelope['message'].trim());
    }
    return fallback;
  }

  private async requestJson(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'PUT';
      body?: Record<string, unknown>;
      idempotencyKey?: string;
      retryableGet?: boolean;
    },
  ): Promise<{
    status: number;
    envelope: Record<string, unknown>;
    requestId: string | null;
  }> {
    const cfg = this.assertConfigured();
    const maxAttempts =
      init.method === 'GET' && init.retryableGet ? this.maxRetries + 1 : 1;

    let lastError: SalaryProviderError | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${cfg.apiKey}`,
          Accept: 'application/json',
        };
        if (init.body !== undefined) {
          headers['Content-Type'] = 'application/json';
        }
        if (init.idempotencyKey) {
          headers['Idempotency-Key'] = init.idempotencyKey;
        }

        const response = await this.fetchImpl(`${cfg.baseUrl}${path}`, {
          method: init.method,
          headers,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          signal: controller.signal,
        });

        const requestId =
          response.headers.get('x-request-id') ??
          response.headers.get('x-hepaid-request-id') ??
          null;

        const rawText = await response.text();
        let parsed: unknown = {};
        if (rawText.trim().length > 0) {
          try {
            parsed = JSON.parse(rawText);
          } catch {
            if (response.status >= 500) {
              throw new SalaryProviderError(
                'HePaid salary collection service is temporarily unavailable. Please retry shortly.',
                'PROVIDER_UNAVAILABLE',
                503,
                true,
              );
            }
            throw new SalaryProviderError(
              'Received an unreadable response from HePaid.',
              'INVALID_PROVIDER_RESPONSE',
              502,
              true,
            );
          }
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new SalaryProviderError(
            'Received a malformed JSON response from HePaid.',
            'INVALID_PROVIDER_RESPONSE',
            502,
            true,
          );
        }

        if (response.status === 401 || response.status === 403) {
          throw new SalaryProviderError(
            'HePaid rejected server API credentials. Verify HEPAID_API_KEY and HEPAID_BASE_URL.',
            'PROVIDER_AUTH_ERROR',
            503,
            false,
          );
        }

        if (response.status === 404) {
          throw new SalaryProviderError(
            this.extractEnvelopeErrorMessage(
              parsed as Record<string, unknown>,
              'Requested resource was not found in HePaid.',
            ),
            'PROVIDER_NOT_FOUND',
            404,
            false,
          );
        }

        if (response.status === 429 || response.status >= 500) {
          throw new SalaryProviderError(
            'HePaid is temporarily unavailable. Please retry in a few moments.',
            'PROVIDER_UNAVAILABLE',
            503,
            true,
          );
        }

        return {
          status: response.status,
          envelope: parsed as Record<string, unknown>,
          requestId,
        };
      } catch (error) {
        const mappedError =
          error instanceof SalaryProviderError
            ? error
            : error instanceof Error &&
                (error.name === 'AbortError' ||
                  error.message.toLowerCase().includes('abort'))
              ? new SalaryProviderError(
                  'Request to HePaid timed out. Please try again.',
                  'PROVIDER_TIMEOUT',
                  504,
                  true,
                )
              : new SalaryProviderError(
                  'Could not reach HePaid due to a network error. Please retry.',
                  'PROVIDER_NETWORK_ERROR',
                  503,
                  true,
                );

        lastError = mappedError;
        const canRetry =
          mappedError.retryable && attempt + 1 < maxAttempts;
        if (!canRetry) {
          throw mappedError;
        }
        await delayMs(this.retryDelayMs * 2 ** attempt);
      } finally {
        clearTimeout(timer);
      }
    }

    throw (
      lastError ??
      new SalaryProviderError(
        'Could not reach HePaid due to a network error. Please retry.',
        'PROVIDER_NETWORK_ERROR',
        503,
        true,
      )
    );
  }

  private unwrapEnvelopeData(
    envelope: Record<string, unknown>,
    defaultErrorMsg: string,
  ): Record<string, unknown> {
    if (envelope['success'] === false) {
      throw new SalaryProviderError(
        this.extractEnvelopeErrorMessage(envelope, defaultErrorMsg),
        'ACCOUNT_PROVISIONING_REJECTED',
        422,
        false,
      );
    }

    const data = envelope['data'];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new SalaryProviderError(
        'HePaid response envelope is missing a valid data object.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }
    return data as Record<string, unknown>;
  }

  private parseVirtualAccountDto(
    dto: Record<string, unknown>,
    requestId: string | null,
    fallbackCurrency: string,
  ): ProvisionedSalaryAccountResult {
    const providerAccountId =
      typeof dto['id'] === 'string' && dto['id'].trim() ? dto['id'].trim() : '';
    const providerReference =
      (typeof dto['reference'] === 'string' && dto['reference'].trim()) ||
      requestId ||
      providerAccountId;

    if (!providerAccountId || !providerReference) {
      throw new SalaryProviderError(
        'HePaid returned a VirtualAccountDto missing id or reference.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const status = normalizeProviderAccountStatus(dto['status']);
    const providerAccounts = parseProviderBankAccounts(dto['accounts']);
    const primaryAccount = providerAccounts[0] ?? null;

    if (status === 'active' && !primaryAccount) {
      throw new SalaryProviderError(
        'HePaid returned an Active virtual account without any bank account numbers in accounts[].',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const customerObj =
      dto['customer'] &&
      typeof dto['customer'] === 'object' &&
      !Array.isArray(dto['customer'])
        ? (dto['customer'] as Record<string, unknown>)
        : null;

    const topAccountName =
      typeof dto['accountName'] === 'string' && dto['accountName'].trim()
        ? dto['accountName'].trim()
        : null;
    const providerMode = normalizeProviderMode(dto['mode']);
    if (providerMode === 'Live') {
      throw new SalaryProviderError(
        'HePaid returned a Live-mode virtual account while sandbox-only mode is enforced.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }

    return {
      providerName: this.providerName,
      providerReference,
      providerCustomerId:
        customerObj &&
        typeof customerObj['id'] === 'string' &&
        customerObj['id'].trim()
          ? customerObj['id'].trim()
          : null,
      providerAccountId,
      providerProductId:
        typeof dto['productId'] === 'string' && dto['productId'].trim()
          ? dto['productId'].trim()
          : null,
      providerMode,
      providerIdentityType:
        typeof dto['identityType'] === 'string' && dto['identityType'].trim()
          ? dto['identityType'].trim()
          : null,
      providerGateway:
        typeof dto['gateway'] === 'string' && dto['gateway'].trim()
          ? dto['gateway'].trim()
          : null,
      providerAccounts,
      accountNumber: primaryAccount?.accountNumber ?? null,
      accountName: primaryAccount?.accountName || topAccountName,
      bankName: primaryAccount?.bankName ?? null,
      bankCode: primaryAccount?.bankCode || null,
      currency:
        typeof dto['currency'] === 'string' && dto['currency'].trim()
          ? dto['currency'].trim().toUpperCase()
          : fallbackCurrency,
      status,
      failureReason:
        typeof dto['failureReason'] === 'string' && dto['failureReason'].trim()
          ? redactSensitiveText(dto['failureReason'].trim())
          : null,
    };
  }

  public async verifyProductAuth(): Promise<ProviderProductAuthInfo> {
    const { status, envelope } = await this.requestJson('/v1/product', {
      method: 'GET',
      retryableGet: true,
    });

    if (status < 200 || status >= 300) {
      throw new SalaryProviderError(
        'Failed to verify HePaid product API credentials.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const data = this.unwrapEnvelopeData(
      envelope,
      'HePaid product authentication check failed.',
    );
    const productId =
      typeof data['productId'] === 'string' ? data['productId'].trim() : '';
    const productName =
      typeof data['productName'] === 'string' ? data['productName'].trim() : '';
    const organizationId =
      typeof data['organizationId'] === 'string'
        ? data['organizationId'].trim()
        : '';
    const organizationName =
      typeof data['organizationName'] === 'string'
        ? data['organizationName'].trim()
        : '';
    const mode = normalizeProviderMode(data['mode']);
    const keyKind =
      data['keyKind'] === 'Secret' || data['keyKind'] === 'Public'
        ? data['keyKind']
        : null;

    if (!productId || !mode || !keyKind) {
      throw new SalaryProviderError(
        'HePaid /v1/product returned an incomplete product auth payload.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    if (mode === 'Live') {
      throw new SalaryProviderError(
        'HePaid authenticated in Live mode while sandbox-only mode is enforced.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }

    return {
      productId,
      productName,
      organizationId,
      organizationName,
      mode,
      keyKind,
    };
  }

  public async provisionCollectionAccount(
    input: ProvisionSalaryAccountInput,
  ): Promise<ProvisionedSalaryAccountResult> {
    const fullName = `${input.firstName} ${input.lastName}`.trim();
    const requestBody: Record<string, unknown> = {
      reference: input.reference,
      customer: {
        email: input.email,
        ...(fullName ? { name: fullName } : {}),
        externalId: input.profileId,
      },
      ...(fullName ? { accountName: fullName } : {}),
      currency: input.currency.toUpperCase(),
      metadata: {
        purpose: 'salary_collection',
        profileId: input.profileId,
        ...(input.metadata ?? {}),
      },
    };

    if (input.identity) {
      requestBody['identity'] = {
        type: input.identity.type,
        number: input.identity.number,
      };
    }
    if (input.preferredBanks && input.preferredBanks.length > 0) {
      requestBody['preferredBanks'] = input.preferredBanks;
    }

    const { status, envelope, requestId } = await this.requestJson(
      '/v1/virtual-accounts',
      {
        method: 'POST',
        idempotencyKey: input.idempotencyKey,
        body: requestBody,
      },
    );

    if (status === 400 || status === 409 || status === 422) {
      throw new SalaryProviderError(
        this.extractEnvelopeErrorMessage(
          envelope,
          'HePaid declined salary account provisioning for this profile.',
        ),
        'ACCOUNT_PROVISIONING_REJECTED',
        status === 409 ? 409 : 422,
        false,
      );
    }

    if (status < 200 || status >= 300) {
      throw new SalaryProviderError(
        'Unexpected status returned by HePaid during account provisioning.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const dto = this.unwrapEnvelopeData(
      envelope,
      'HePaid declined salary account provisioning.',
    );
    return this.parseVirtualAccountDto(dto, requestId, input.currency);
  }

  public async getCollectionAccount(
    reference: string,
  ): Promise<ProvisionedSalaryAccountResult> {
    const { status, envelope, requestId } = await this.requestJson(
      `/v1/virtual-accounts/${encodeURIComponent(reference)}`,
      { method: 'GET', retryableGet: true },
    );

    if (status < 200 || status >= 300) {
      throw new SalaryProviderError(
        'Could not refresh salary collection account status from HePaid.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const dto = this.unwrapEnvelopeData(
      envelope,
      'Could not load virtual account from HePaid.',
    );
    return this.parseVirtualAccountDto(dto, requestId, 'NGN');
  }

  public async listCollectionAccounts(params: {
    customerExternalId?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  }): Promise<ProvisionedSalaryAccountResult[]> {
    const query = new URLSearchParams();
    if (params.customerExternalId) {
      query.set('customerExternalId', params.customerExternalId);
    }
    if (params.status) {
      query.set('status', params.status);
    }
    if (params.page) {
      query.set('page', String(params.page));
    }
    if (params.pageSize) {
      query.set('pageSize', String(params.pageSize));
    }

    const qs = query.toString();
    const { status, envelope, requestId } = await this.requestJson(
      `/v1/virtual-accounts${qs ? `?${qs}` : ''}`,
      { method: 'GET', retryableGet: true },
    );

    if (status < 200 || status >= 300) {
      throw new SalaryProviderError(
        'Could not list virtual accounts from HePaid.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const data = this.unwrapEnvelopeData(
      envelope,
      'Could not list virtual accounts from HePaid.',
    );
    const items = Array.isArray(data['items']) ? data['items'] : [];
    const results: ProvisionedSalaryAccountResult[] = [];
    for (const item of items) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        results.push(
          this.parseVirtualAccountDto(
            item as Record<string, unknown>,
            requestId,
            'NGN',
          ),
        );
      }
    }
    return results;
  }

  public async listVirtualAccountTransactionsPage(
    reference: string,
    params?: { page?: number; pageSize?: number },
  ): Promise<ProviderTransactionPage> {
    const requestedPage = Math.max(1, Math.floor(params?.page ?? 1));
    const requestedPageSize = Math.min(
      100,
      Math.max(1, Math.floor(params?.pageSize ?? 50)),
    );

    const query = new URLSearchParams();
    query.set('page', String(requestedPage));
    query.set('pageSize', String(requestedPageSize));

    const { status, envelope } = await this.requestJson(
      `/v1/virtual-accounts/${encodeURIComponent(reference)}/transactions?${query.toString()}`,
      { method: 'GET', retryableGet: true },
    );

    if (status < 200 || status >= 300) {
      throw new SalaryProviderError(
        'Could not fetch virtual account transactions from HePaid.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const data = this.unwrapEnvelopeData(
      envelope,
      'Could not fetch virtual account transactions from HePaid.',
    );
    const rawItems = Array.isArray(data['items']) ? data['items'] : [];
    const results: ProviderTransactionItem[] = [];

    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        results.push({
          id: null,
          reference: null,
          status: 'Unknown',
          source: null,
          mode: null,
          productId: null,
          organizationId: null,
          virtualAccountId: null,
          virtualAccountReference: null,
          amountMinor: null,
          amountPaidMinor: null,
          feeMinor: null,
          feeBearer: null,
          rawFeeBearer: null,
          currency: null,
          payerName: null,
          payerAccountMasked: null,
          senderBankCode: null,
          senderSessionId: null,
          paidAt: null,
          createdAt: null,
          malformedReason: 'Provider transaction entry is not a JSON object.',
        });
        continue;
      }

      const item = raw as Record<string, unknown>;
      const id =
        typeof item['id'] === 'string' && item['id'].trim()
          ? item['id'].trim()
          : null;
      const ref =
        typeof item['reference'] === 'string' && item['reference'].trim()
          ? item['reference'].trim()
          : null;
      const txStatus =
        typeof item['status'] === 'string' && item['status'].trim()
          ? item['status'].trim()
          : 'Unknown';
      const source =
        typeof item['source'] === 'string' && item['source'].trim()
          ? item['source'].trim()
          : null;

      const amountMinor = parseIntegerMinor(item['amount']);
      const amountPaidRaw = item['amountPaid'];
      const amountPaidMinor =
        amountPaidRaw === undefined || amountPaidRaw === null
          ? null
          : parseIntegerMinor(amountPaidRaw);

      const feeRaw = item['fee'];
      const feeMinor =
        feeRaw === undefined || feeRaw === null ? 0 : parseIntegerMinor(feeRaw);

      const rawFeeBearer =
        typeof item['feeBearer'] === 'string' && item['feeBearer'].trim()
          ? item['feeBearer'].trim()
          : null;
      const feeBearer = normalizeFeeBearer(rawFeeBearer);

      const currency =
        typeof item['currency'] === 'string' && item['currency'].trim()
          ? item['currency'].trim().toUpperCase()
          : null;

      const vaNested =
        item['virtualAccount'] &&
        typeof item['virtualAccount'] === 'object' &&
        !Array.isArray(item['virtualAccount'])
          ? (item['virtualAccount'] as Record<string, unknown>)
          : null;

      const virtualAccountId =
        (typeof item['virtualAccountId'] === 'string' &&
          item['virtualAccountId'].trim()) ||
        (vaNested &&
        typeof vaNested['id'] === 'string' &&
        vaNested['id'].trim()
          ? vaNested['id'].trim()
          : null) ||
        null;

      const virtualAccountReference =
        (typeof item['virtualAccountReference'] === 'string' &&
          item['virtualAccountReference'].trim()) ||
        (vaNested &&
        typeof vaNested['reference'] === 'string' &&
        vaNested['reference'].trim()
          ? vaNested['reference'].trim()
          : null) ||
        null;

      const senderObj =
        item['sender'] &&
        typeof item['sender'] === 'object' &&
        !Array.isArray(item['sender'])
          ? (item['sender'] as Record<string, unknown>)
          : {};

      const payerName =
        typeof senderObj['accountName'] === 'string' &&
        senderObj['accountName'].trim()
          ? redactSensitiveText(senderObj['accountName'].trim())
          : null;
      const payerAccountMasked = maskAccountNumber(
        typeof senderObj['accountNumber'] === 'string'
          ? senderObj['accountNumber']
          : null,
      );
      const senderBankCode =
        typeof senderObj['bankCode'] === 'string' && senderObj['bankCode'].trim()
          ? senderObj['bankCode'].trim()
          : null;
      const senderSessionId =
        typeof senderObj['sessionId'] === 'string' &&
        senderObj['sessionId'].trim()
          ? senderObj['sessionId'].trim()
          : null;

      const malformedReasons: string[] = [];
      if (!id && !ref) {
        malformedReasons.push('Missing provider transaction id and reference');
      }
      if (amountMinor === null) {
        malformedReasons.push('Missing or non-integer transaction amount');
      }
      if (
        amountPaidRaw !== undefined &&
        amountPaidRaw !== null &&
        amountPaidMinor === null
      ) {
        malformedReasons.push('Non-integer amountPaid value');
      }
      if (feeMinor === null) {
        malformedReasons.push('Non-integer fee value');
      }

      results.push({
        id,
        reference: ref,
        status: txStatus,
        source,
        mode: normalizeProviderMode(item['mode']),
        productId:
          typeof item['productId'] === 'string' && item['productId'].trim()
            ? item['productId'].trim()
            : null,
        organizationId:
          typeof item['organizationId'] === 'string' &&
          item['organizationId'].trim()
            ? item['organizationId'].trim()
            : null,
        virtualAccountId,
        virtualAccountReference,
        amountMinor,
        amountPaidMinor,
        feeMinor,
        feeBearer,
        rawFeeBearer,
        currency,
        payerName,
        payerAccountMasked,
        senderBankCode,
        senderSessionId,
        paidAt: typeof item['paidAt'] === 'string' ? item['paidAt'] : null,
        createdAt:
          typeof item['createdAt'] === 'string' ? item['createdAt'] : null,
        malformedReason:
          malformedReasons.length > 0 ? malformedReasons.join('; ') : null,
      });
    }

    const page = parseIntegerMinor(data['page']) ?? requestedPage;
    const pageSize = parseIntegerMinor(data['pageSize']) ?? requestedPageSize;
    const totalCount =
      parseIntegerMinor(data['totalCount']) ??
      parseIntegerMinor(data['total']) ??
      null;
    const totalPages =
      parseIntegerMinor(data['totalPages']) ??
      (totalCount !== null && pageSize > 0
        ? Math.ceil(totalCount / pageSize)
        : null);

    let hasNextPage: boolean;
    if (typeof data['hasNextPage'] === 'boolean') {
      hasNextPage = data['hasNextPage'];
    } else if (typeof data['hasMore'] === 'boolean') {
      hasNextPage = data['hasMore'];
    } else if (totalPages !== null) {
      hasNextPage = page < totalPages;
    } else if (totalCount !== null && pageSize > 0) {
      hasNextPage = page * pageSize < totalCount;
    } else {
      hasNextPage = rawItems.length >= pageSize && rawItems.length > 0;
    }

    return {
      items: results,
      page,
      pageSize,
      totalCount,
      totalPages,
      hasNextPage,
    };
  }

  public async listVirtualAccountTransactions(
    reference: string,
    params?: { page?: number; pageSize?: number },
  ): Promise<ProviderTransactionItem[]> {
    const page = await this.listVirtualAccountTransactionsPage(
      reference,
      params,
    );
    return page.items;
  }

  public async updateVirtualAccountIdentity(
    reference: string,
    identity: { type: 'Bvn' | 'Nin'; number: string },
    idempotencyKey: string,
  ): Promise<ProvisionedSalaryAccountResult> {
    const { status, envelope, requestId } = await this.requestJson(
      `/v1/virtual-accounts/${encodeURIComponent(reference)}/identity`,
      {
        method: 'PUT',
        idempotencyKey,
        body: {
          identity: {
            type: identity.type,
            number: identity.number,
          },
        },
      },
    );

    if (status === 400 || status === 409 || status === 422) {
      throw new SalaryProviderError(
        this.extractEnvelopeErrorMessage(
          envelope,
          'HePaid rejected the virtual account identity update.',
        ),
        'ACCOUNT_PROVISIONING_REJECTED',
        status === 409 ? 409 : 422,
        false,
      );
    }

    if (status < 200 || status >= 300) {
      throw new SalaryProviderError(
        'Unexpected status returned by HePaid during identity update.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const dto = this.unwrapEnvelopeData(
      envelope,
      'HePaid rejected the virtual account identity update.',
    );
    return this.parseVirtualAccountDto(dto, requestId, 'NGN');
  }

  /**
   * Verifies the official HePaid webhook signature:
   * - Header: `HePaid-Signature` in format `t=<unix_seconds>,v1=<hex>`
   * - Signed payload: `{t}.{exact raw body bytes}`
   * - Secret: FULL `HEPAID_WEBHOOK_SECRET` (including `whsec_` prefix)
   * - Replay tolerance: ±300 seconds (5 minutes)
   */
  public verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    nowMs: number = Date.now(),
  ): WebhookSignatureCheck {
    const { webhookSecret } = this.getConfig();
    if (!webhookSecret) {
      return { valid: false, reason: 'WEBHOOK_SECRET_UNCONFIGURED' };
    }

    const rawHeader = extractHeader(headers, ['hepaid-signature']);
    if (!rawHeader) {
      return { valid: false, reason: 'MISSING_WEBHOOK_SIGNATURE' };
    }

    const parsed = parseHePaidSignatureHeader(rawHeader);
    if (!parsed) {
      return { valid: false, reason: 'INVALID_WEBHOOK_SIGNATURE' };
    }

    const nowSeconds = Math.floor(nowMs / 1000);
    if (
      Math.abs(nowSeconds - parsed.timestampSeconds) >
      HEPAID_WEBHOOK_TOLERANCE_SECONDS
    ) {
      return {
        valid: false,
        timestampSeconds: parsed.timestampSeconds,
        reason: 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE',
      };
    }

    const signedPayload = Buffer.concat([
      Buffer.from(`${parsed.timestampSeconds}.`, 'utf8'),
      rawBody,
    ]);
    const expectedHex = crypto
      .createHmac('sha256', webhookSecret)
      .update(signedPayload)
      .digest('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    for (const candidateHex of parsed.signatures) {
      const candidateBuf = Buffer.from(candidateHex, 'hex');
      if (
        candidateBuf.length === expectedBuf.length &&
        crypto.timingSafeEqual(candidateBuf, expectedBuf)
      ) {
        return { valid: true, timestampSeconds: parsed.timestampSeconds };
      }
    }

    return {
      valid: false,
      timestampSeconds: parsed.timestampSeconds,
      reason: 'INVALID_WEBHOOK_SIGNATURE',
    };
  }

  public async parsePaymentWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    nowMs: number = Date.now(),
  ): Promise<NormalizedPaymentWebhookEvent> {
    const cfg = this.getConfig();
    if (
      !cfg.appModeResolution.ok ||
      !isHePaidSandboxEnv(cfg.rawEnv) ||
      cfg.liveKey
    ) {
      throw new SalaryProviderError(
        cfg.diagnosticMessage,
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }

    const sig = this.verifyWebhookSignature(rawBody, headers, nowMs);
    if (!sig.valid || sig.timestampSeconds === undefined) {
      const code =
        sig.reason === 'WEBHOOK_SECRET_UNCONFIGURED'
          ? 'WEBHOOK_SECRET_UNCONFIGURED'
          : sig.reason === 'MISSING_WEBHOOK_SIGNATURE'
            ? 'MISSING_WEBHOOK_SIGNATURE'
            : sig.reason === 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE'
              ? 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE'
              : 'INVALID_WEBHOOK_SIGNATURE';
      throw new SalaryProviderError(
        code === 'WEBHOOK_SECRET_UNCONFIGURED'
          ? 'HePaid webhook secret is not configured on this server.'
          : code === 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE'
            ? 'HePaid webhook timestamp is outside the allowed 5-minute replay tolerance window.'
            : 'HePaid webhook signature verification failed.',
        code,
        code === 'WEBHOOK_SECRET_UNCONFIGURED' ? 503 : 401,
        false,
      );
    }

    const headerEventId = extractHeader(headers, ['hepaid-event-id']);
    const headerEventType = extractHeader(headers, ['hepaid-event-type']);
    if (!headerEventId || !headerEventType) {
      throw new SalaryProviderError(
        'HePaid webhook request is missing required HePaid-Event-Id or HePaid-Event-Type headers.',
        'WEBHOOK_HEADER_MISMATCH',
        400,
        false,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new SalaryProviderError(
        'Webhook body is not valid JSON.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SalaryProviderError(
        'Webhook payload must be a JSON object.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const root = parsed as Record<string, unknown>;
    const bodyEventId =
      typeof root['id'] === 'string' ? root['id'].trim() : '';
    const bodyEventType =
      typeof root['type'] === 'string' ? root['type'].trim() : '';

    if (!bodyEventId || !bodyEventType) {
      throw new SalaryProviderError(
        'HePaid webhook body must contain string id and type fields.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    if (
      bodyEventId !== headerEventId ||
      bodyEventType.toLowerCase() !== headerEventType.toLowerCase()
    ) {
      throw new SalaryProviderError(
        'HePaid webhook headers do not match payload id/type.',
        'WEBHOOK_HEADER_MISMATCH',
        400,
        false,
      );
    }

    const eventType = bodyEventType.toLowerCase();
    const providerMode = normalizeProviderMode(root['mode']);
    if (providerMode === 'Live') {
      throw new SalaryProviderError(
        'Rejected Live-mode HePaid webhook while sandbox-only mode is enforced.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }
    const parsedCreatedAt =
      typeof root['createdAt'] === 'string' ? new Date(root['createdAt']) : null;
    const eventCreatedAt =
      parsedCreatedAt && !Number.isNaN(parsedCreatedAt.getTime())
        ? parsedCreatedAt
        : null;

    const data =
      root['data'] &&
      typeof root['data'] === 'object' &&
      !Array.isArray(root['data'])
        ? (root['data'] as Record<string, unknown>)
        : {};

    // ONLY `virtual_account.credited` may credit a PaySplit salary collection account.
    // Events such as `ping`, `payment.succeeded` (hosted checkout), `payment.failed`,
    // `transfer.succeeded`, `transfer.failed`, `transfer.reversed`, and `transfer_batch.completed`
    // are strictly non-credit events here.
    if (eventType !== 'virtual_account.credited') {
      const fallbackRef =
        (typeof data['reference'] === 'string' && data['reference'].trim()) ||
        bodyEventId;
      return {
        providerName: this.providerName,
        providerEventId: bodyEventId,
        eventType,
        providerMode,
        providerProductId:
          typeof data['productId'] === 'string' ? data['productId'].trim() : null,
        eventCreatedAt,
        signatureTimestamp: sig.timestampSeconds,
        isCreditEvent: false,
        inflowStatus: 'pending',
        providerTransactionId: null,
        providerTransactionRef: fallbackRef,
        providerAccountId: null,
        providerAccountReference: null,
        accountNumber: null,
        candidateAccountNumbers: [],
        grossAmountMinor: 0,
        providerFeeMinor: 0,
        netAmountMinor: 0,
        feeBearer: null,
        amountMinor: 0,
        currency: 'NGN',
        payerName: null,
        payerAccountMasked: null,
        payerBankName: null,
        senderBankCode: null,
        senderSessionId: null,
        narration: null,
        confirmedAt: eventCreatedAt ?? new Date(),
        sanitizedSummary: redactSensitiveText(
          `HePaid webhook ${eventType} (${bodyEventId})`,
        ),
      };
    }

    const txObj =
      data['transaction'] &&
      typeof data['transaction'] === 'object' &&
      !Array.isArray(data['transaction'])
        ? (data['transaction'] as Record<string, unknown>)
        : null;
    const vaObj =
      data['virtualAccount'] &&
      typeof data['virtualAccount'] === 'object' &&
      !Array.isArray(data['virtualAccount'])
        ? (data['virtualAccount'] as Record<string, unknown>)
        : null;

    if (!txObj || !vaObj) {
      throw new SalaryProviderError(
        'virtual_account.credited webhook must include data.transaction and data.virtualAccount.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const txStatus =
      typeof txObj['status'] === 'string' ? txObj['status'].trim() : '';
    const txSource =
      typeof txObj['source'] === 'string' ? txObj['source'].trim() : null;

    if (
      txStatus.toLowerCase() !== 'succeeded' ||
      (txSource && txSource.toLowerCase() !== 'virtualaccount')
    ) {
      throw new SalaryProviderError(
        'virtual_account.credited webhook transaction must have status Succeeded and source VirtualAccount.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const providerTransactionId =
      typeof txObj['id'] === 'string' && txObj['id'].trim()
        ? txObj['id'].trim()
        : null;
    const providerTransactionRef =
      (typeof txObj['reference'] === 'string' && txObj['reference'].trim()) ||
      providerTransactionId ||
      '';
    if (!providerTransactionRef) {
      throw new SalaryProviderError(
        'virtual_account.credited webhook is missing transaction reference.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const txAmountMinor = parseIntegerMinor(txObj['amount']);
    const txAmountPaidMinor = parseIntegerMinor(txObj['amountPaid']);
    const parsedFeeMinor = parseIntegerMinor(txObj['fee']) ?? 0;
    const rawFeeBearer =
      typeof txObj['feeBearer'] === 'string' && txObj['feeBearer'].trim()
        ? txObj['feeBearer'].trim()
        : null;
    const normalizedFeeBearer = normalizeFeeBearer(txObj['feeBearer']);

    const feeValidation = validateProviderFeeBreakdown({
      amountMinor: txAmountMinor,
      amountPaidMinor: txAmountPaidMinor,
      feeMinor: parsedFeeMinor,
      feeBearer: normalizedFeeBearer,
      rawFeeBearer,
    });

    if (!feeValidation.ok) {
      throw new SalaryProviderError(
        `virtual_account.credited webhook failed fee-bearer validation: ${feeValidation.reason}`,
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const { grossAmountMinor, providerFeeMinor, netAmountMinor, feeBearer } =
      feeValidation.value;

    const currency =
      (typeof txObj['currency'] === 'string' && txObj['currency'].trim()) ||
      (typeof vaObj['currency'] === 'string' && vaObj['currency'].trim()) ||
      '';
    if (!currency) {
      throw new SalaryProviderError(
        'virtual_account.credited webhook is missing currency.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const providerAccountId =
      (typeof vaObj['id'] === 'string' && vaObj['id'].trim()) ||
      (typeof txObj['virtualAccountId'] === 'string' &&
        txObj['virtualAccountId'].trim()) ||
      null;
    const providerAccountReference =
      typeof vaObj['reference'] === 'string' && vaObj['reference'].trim()
        ? vaObj['reference'].trim()
        : null;

    const vaAccounts = parseProviderBankAccounts(vaObj['accounts']);
    const candidateAccountNumbers = vaAccounts.map((a) => a.accountNumber);
    const primaryAccountNumber = candidateAccountNumbers[0] ?? null;

    if (
      !providerAccountId &&
      !providerAccountReference &&
      candidateAccountNumbers.length === 0
    ) {
      throw new SalaryProviderError(
        'virtual_account.credited webhook must identify the destination virtual account.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const senderObj =
      txObj['sender'] &&
      typeof txObj['sender'] === 'object' &&
      !Array.isArray(txObj['sender'])
        ? (txObj['sender'] as Record<string, unknown>)
        : {};

    const payerName =
      typeof senderObj['accountName'] === 'string' &&
      senderObj['accountName'].trim()
        ? redactSensitiveText(senderObj['accountName'].trim())
        : null;
    const payerAccountMasked = maskAccountNumber(
      typeof senderObj['accountNumber'] === 'string'
        ? senderObj['accountNumber']
        : null,
    );
    const senderBankCode =
      typeof senderObj['bankCode'] === 'string' && senderObj['bankCode'].trim()
        ? senderObj['bankCode'].trim()
        : null;
    const senderSessionId =
      typeof senderObj['sessionId'] === 'string' &&
      senderObj['sessionId'].trim()
        ? senderObj['sessionId'].trim()
        : null;

    const providerProductId =
      (typeof txObj['productId'] === 'string' && txObj['productId'].trim()) ||
      (typeof vaObj['productId'] === 'string' && vaObj['productId'].trim()) ||
      null;

    const paidAtParsed =
      typeof txObj['paidAt'] === 'string' ? new Date(txObj['paidAt']) : null;
    const confirmedAt =
      paidAtParsed && !Number.isNaN(paidAtParsed.getTime())
        ? paidAtParsed
        : eventCreatedAt ?? new Date();

    const inflowStatus: SalaryInflowStatus = 'confirmed';

    const resolvedProviderMode =
      normalizeProviderMode(txObj['mode']) ??
      normalizeProviderMode(vaObj['mode']) ??
      providerMode;
    if (resolvedProviderMode === 'Live') {
      throw new SalaryProviderError(
        'Rejected Live-mode HePaid virtual_account.credited webhook while sandbox-only mode is enforced.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }

    return {
      providerName: this.providerName,
      providerEventId: bodyEventId,
      eventType,
      providerMode: resolvedProviderMode,
      providerProductId,
      eventCreatedAt,
      signatureTimestamp: sig.timestampSeconds,
      isCreditEvent: true,
      inflowStatus,
      providerTransactionId,
      providerTransactionRef,
      providerAccountId,
      providerAccountReference,
      accountNumber: primaryAccountNumber,
      candidateAccountNumbers,
      grossAmountMinor,
      providerFeeMinor,
      netAmountMinor,
      feeBearer,
      amountMinor: netAmountMinor,
      currency: currency.toUpperCase(),
      payerName,
      payerAccountMasked,
      payerBankName: senderBankCode ? `Bank (${senderBankCode})` : null,
      senderBankCode,
      senderSessionId,
      narration: payerName ? `Salary transfer from ${payerName}` : null,
      confirmedAt,
      sanitizedSummary: redactSensitiveText(
        `HePaid virtual_account.credited (${providerTransactionRef})`,
      ),
    };
  }
}
