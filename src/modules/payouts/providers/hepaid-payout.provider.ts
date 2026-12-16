import crypto from 'node:crypto';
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
  PayoutBankOptionDTO,
  ProviderSandboxDiagnosticCode,
} from '../../../shared/types/domain.ts';
import {
  hasHePaidLiveKeyPrefix,
  HEPAID_WEBHOOK_TOLERANCE_SECONDS,
  isHePaidSandboxEnv,
  normalizeHePaidBaseUrl,
  parseHePaidSignatureHeader,
  validateHePaidSandboxBaseUrl,
} from '../../salary-accounts/providers/hepaid.provider.ts';
import {
  PayoutProviderError,
  type ExternalPayoutProvider,
  type InitiateTransferInput,
  type NormalizedTransferWebhookEvent,
  type PayoutProviderConfigStatus,
  type ProviderBalanceItem,
  type ProviderTransferResult,
  type ProviderTransferStatus,
  type ResolvedBankAccountResult,
} from '../payout-provider.interface.ts';

export interface HePaidPayoutProviderOptions {
  apiKey?: string;
  webhookSecret?: string;
  baseUrl?: string;
  environment?: 'sandbox' | 'production';
  appMode?: string;
  /** Batch 3C / Batch A is strictly sandbox-only. */
  enforceSandboxOnly?: boolean;
  timeoutMs?: number;
  maxGetRetries?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_GET_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;

const LIVE_KEY_PREFIXES = ['hp_live_', 'sk_live_', 'live_'];
const TRANSFER_WEBHOOK_EVENT_TYPES = new Set([
  'transfer.succeeded',
  'transfer.failed',
  'transfer.reversed',
]);

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function normalizeMode(raw: unknown): 'Test' | 'Live' | null {
  if (typeof raw !== 'string') return null;
  const val = raw.trim().toLowerCase();
  if (val === 'test' || val === 'sandbox') return 'Test';
  if (val === 'live' || val === 'production') return 'Live';
  return null;
}

function normalizeTransferStatus(raw: unknown): ProviderTransferStatus {
  if (typeof raw !== 'string') return 'Unknown';
  const val = raw.trim().toLowerCase();
  if (val === 'pending') return 'Pending';
  if (val === 'processing') return 'Processing';
  if (val === 'succeeded' || val === 'success' || val === 'completed') {
    return 'Succeeded';
  }
  if (val === 'failed') return 'Failed';
  if (val === 'reversed') return 'Reversed';
  return 'Unknown';
}

function parseIsoDate(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function maskAccountNumberSafe(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 4) return null;
  return maskIdentityNumber(digits);
}

/**
 * HePaid External Beneficiary Payout Provider (Batch 3C — Sandbox Only).
 *
 * Implements the official HePaid Product API v1 OpenAPI contract (`/swagger/product/swagger.json`):
 * - `GET  /v1/banks?currency=NGN`
 * - `GET  /v1/banks/resolve?currency=NGN&bankCode=...&accountNumber=...`
 * - `GET  /v1/balances`
 * - `POST /v1/transfers` (with `Idempotency-Key` header, NEVER auto-retried on ambiguity)
 * - `GET  /v1/transfers/{reference}`
 * - Signed webhooks: `transfer.succeeded`, `transfer.failed`, `transfer.reversed`
 *   using `HePaid-Signature` (`t=<unix_seconds>,v1=<hex>`), `HePaid-Event-Id`, and `HePaid-Event-Type`.
 */
export class HePaidPayoutProvider implements ExternalPayoutProvider {
  public readonly providerName = 'hepaid';
  private readonly explicitOptions: HePaidPayoutProviderOptions;
  private readonly enforceSandboxOnly: boolean;
  private readonly timeoutMs: number;
  private readonly maxGetRetries: number;
  private readonly retryDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HePaidPayoutProviderOptions = {}) {
    this.explicitOptions = options;
    this.enforceSandboxOnly = options.enforceSandboxOnly ?? true;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxGetRetries = Math.max(
      0,
      options.maxGetRetries ?? DEFAULT_MAX_GET_RETRIES,
    );
    this.retryDelayMs = Math.max(
      0,
      options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    );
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
    const liveKey =
      Boolean(apiKey) &&
      (hasHePaidLiveKeyPrefix(apiKey) ||
        LIVE_KEY_PREFIXES.some((prefix) =>
          apiKey.toLowerCase().startsWith(prefix),
        ));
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
        'Production payouts are blocked in this sandbox-only assessment build. Set HEPAID_ENV="sandbox".';
    } else if (!isHePaidSandboxEnv(rawEnv)) {
      diagnosticCode = 'HEPAID_ENV_REQUIRED';
      diagnosticMessage =
        'HEPAID_ENV must be explicitly set to "sandbox" (or "test") before sandbox payouts can run.';
    } else if (liveKey) {
      diagnosticCode = 'HEPAID_LIVE_KEY_FORBIDDEN';
      diagnosticMessage =
        'Live HePaid API keys are blocked in this sandbox-only assessment build.';
    } else if (!apiKey || !baseUrl) {
      diagnosticCode = 'HEPAID_MISSING_CREDENTIALS';
      diagnosticMessage =
        'HePaid payout provider is not configured on this server. Set HEPAID_BASE_URL and HEPAID_API_KEY in server secrets.';
    } else if (!baseUrlValidation.valid) {
      diagnosticCode = baseUrlValidation.code;
      diagnosticMessage = baseUrlValidation.message;
    } else {
      diagnosticCode = 'HEPAID_SANDBOX_CONFIGURED';
      diagnosticMessage =
        'HePaid sandbox payout provider is configured and ready.';
    }

    const configured =
      diagnosticCode === 'HEPAID_SANDBOX_CONFIGURED' &&
      this.enforceSandboxOnly;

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

  public getConfigurationStatus(): PayoutProviderConfigStatus {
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
      sandboxOnlyEnforced: this.enforceSandboxOnly,
      missingEnvVars,
      diagnosticCode: cfg.diagnosticCode,
      diagnosticMessage: cfg.diagnosticMessage,
      appMode: cfg.appModeResolution.appMode,
    };
  }

  private assertConfiguredForSandbox(): ReturnType<
    HePaidPayoutProvider['getConfig']
  > {
    const cfg = this.getConfig();
    if (
      cfg.appModeResolution.mode === 'live' ||
      cfg.rawEnv === 'production' ||
      cfg.rawEnv === 'live' ||
      cfg.liveKey ||
      (Boolean(cfg.baseUrl) && !cfg.baseUrlValidation.valid)
    ) {
      throw new PayoutProviderError(
        cfg.diagnosticMessage,
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
        false,
      );
    }

    if (!cfg.apiKey || !cfg.baseUrl) {
      throw new PayoutProviderError(
        'HePaid payout provider is not configured on this server. Set HEPAID_BASE_URL and HEPAID_API_KEY in server secrets.',
        'PROVIDER_NOT_CONFIGURED',
        503,
        false,
        false,
      );
    }

    if (!cfg.appModeResolution.ok || !isHePaidSandboxEnv(cfg.rawEnv)) {
      throw new PayoutProviderError(
        cfg.diagnosticMessage,
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
        false,
      );
    }

    return cfg;
  }

  private extractErrorInfo(
    envelope: Record<string, unknown>,
    fallbackMessage: string,
  ): { providerCode: string | null; message: string } {
    const errObj =
      envelope['error'] &&
      typeof envelope['error'] === 'object' &&
      !Array.isArray(envelope['error'])
        ? (envelope['error'] as Record<string, unknown>)
        : null;

    const providerCode =
      errObj && typeof errObj['code'] === 'string' && errObj['code'].trim()
        ? errObj['code'].trim().toLowerCase()
        : null;

    if (
      errObj &&
      typeof errObj['message'] === 'string' &&
      errObj['message'].trim()
    ) {
      return {
        providerCode,
        message: redactSensitiveText(errObj['message'].trim()),
      };
    }

    if (typeof envelope['message'] === 'string' && envelope['message'].trim()) {
      return {
        providerCode,
        message: redactSensitiveText(envelope['message'].trim()),
      };
    }

    return { providerCode, message: fallbackMessage };
  }

  private async requestJson(
    path: string,
    init: {
      method: 'GET' | 'POST';
      body?: Record<string, unknown>;
      idempotencyKey?: string;
      retryableGet?: boolean;
    },
  ): Promise<{
    status: number;
    envelope: Record<string, unknown>;
  }> {
    const cfg = this.assertConfiguredForSandbox();
    // NEVER retry POST /v1/transfers inside the HTTP layer
    const maxAttempts =
      init.method === 'GET' && init.retryableGet ? this.maxGetRetries + 1 : 1;

    let lastError: PayoutProviderError | null = null;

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

        const rawText = await response.text();
        let parsed: unknown = {};
        if (rawText.trim().length > 0) {
          try {
            parsed = JSON.parse(rawText);
          } catch {
            throw new PayoutProviderError(
              response.status >= 500
                ? 'HePaid payout service returned a temporary server error.'
                : 'Received an unreadable response from HePaid.',
              response.status >= 500
                ? 'PROVIDER_UNAVAILABLE'
                : 'INVALID_PROVIDER_RESPONSE',
              response.status >= 500 ? 503 : 502,
              true,
              true,
            );
          }
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new PayoutProviderError(
            'Received a malformed JSON response from HePaid.',
            'INVALID_PROVIDER_RESPONSE',
            502,
            true,
            true,
          );
        }

        const envelope = parsed as Record<string, unknown>;

        if (response.status === 401 || response.status === 403) {
          throw new PayoutProviderError(
            'HePaid rejected server API credentials. Verify HEPAID_API_KEY and HEPAID_BASE_URL.',
            'PROVIDER_AUTH_ERROR',
            503,
            false,
            false,
          );
        }

        if (response.status === 404) {
          const errInfo = this.extractErrorInfo(
            envelope,
            'Requested resource was not found in HePaid.',
          );
          throw new PayoutProviderError(
            errInfo.message,
            'PROVIDER_NOT_FOUND',
            404,
            false,
            false,
          );
        }

        if (response.status === 429 || response.status >= 500) {
          throw new PayoutProviderError(
            'HePaid is temporarily unavailable. Reconcile status before retrying.',
            'PROVIDER_UNAVAILABLE',
            503,
            true,
            true,
          );
        }

        return { status: response.status, envelope };
      } catch (error) {
        const mappedError =
          error instanceof PayoutProviderError
            ? error
            : error instanceof Error &&
                (error.name === 'AbortError' ||
                  error.message.toLowerCase().includes('abort'))
              ? new PayoutProviderError(
                  'Request to HePaid timed out. Do not retry with a new reference; reconcile transfer status first.',
                  'PROVIDER_TIMEOUT',
                  504,
                  true,
                  true,
                )
              : new PayoutProviderError(
                  'Could not reach HePaid due to a network error. Reconcile transfer status before retrying.',
                  'PROVIDER_NETWORK_ERROR',
                  503,
                  true,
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
      new PayoutProviderError(
        'Could not reach HePaid due to a network error.',
        'PROVIDER_NETWORK_ERROR',
        503,
        true,
        true,
      )
    );
  }

  private parseTransferDto(
    dto: Record<string, unknown>,
    fallbackReference?: string,
  ): ProviderTransferResult {
    const providerTransferId =
      typeof dto['id'] === 'string' && dto['id'].trim() ? dto['id'].trim() : '';
    const reference =
      (typeof dto['reference'] === 'string' && dto['reference'].trim()) ||
      fallbackReference ||
      providerTransferId;

    if (!providerTransferId || !reference) {
      throw new PayoutProviderError(
        'HePaid transfer payload is missing required id or reference.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        true,
      );
    }

    const mode = normalizeMode(dto['mode']);
    if (this.enforceSandboxOnly && mode === 'Live') {
      throw new PayoutProviderError(
        'HePaid returned a Live-mode transfer while sandbox-only mode is enforced.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
        false,
      );
    }

    const amountMinor = parseIntegerMinor(dto['amount']);
    const feeMinor = parseIntegerMinor(dto['fee']) ?? 0;
    if (amountMinor === null || amountMinor <= 0 || feeMinor < 0) {
      throw new PayoutProviderError(
        'HePaid transfer payload has an invalid integer minor-unit amount or fee.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        true,
      );
    }

    const currency =
      typeof dto['currency'] === 'string' && dto['currency'].trim()
        ? dto['currency'].trim().toUpperCase()
        : 'NGN';

    const recipientObj =
      dto['recipient'] &&
      typeof dto['recipient'] === 'object' &&
      !Array.isArray(dto['recipient'])
        ? (dto['recipient'] as Record<string, unknown>)
        : null;

    return {
      providerName: this.providerName,
      providerTransferId,
      reference,
      mode,
      status: normalizeTransferStatus(dto['status']),
      amountMinor,
      feeMinor,
      currency,
      gateway:
        typeof dto['gateway'] === 'string' && dto['gateway'].trim()
          ? dto['gateway'].trim()
          : null,
      failureReason:
        typeof dto['failureReason'] === 'string' && dto['failureReason'].trim()
          ? redactSensitiveText(dto['failureReason'].trim())
          : null,
      recipientBankCode:
        recipientObj &&
        typeof recipientObj['bankCode'] === 'string' &&
        recipientObj['bankCode'].trim()
          ? recipientObj['bankCode'].trim()
          : null,
      recipientBankName:
        recipientObj &&
        typeof recipientObj['bankName'] === 'string' &&
        recipientObj['bankName'].trim()
          ? recipientObj['bankName'].trim()
          : null,
      recipientAccountNumberMasked: recipientObj
        ? maskAccountNumberSafe(recipientObj['accountNumber'])
        : null,
      recipientAccountName:
        recipientObj &&
        typeof recipientObj['accountName'] === 'string' &&
        recipientObj['accountName'].trim()
          ? recipientObj['accountName'].trim()
          : null,
      createdAt: parseIsoDate(dto['createdAt']),
      completedAt: parseIsoDate(dto['completedAt']),
    };
  }

  public async listBanks(currency = 'NGN'): Promise<PayoutBankOptionDTO[]> {
    const normalizedCurrency = currency.trim().toUpperCase() || 'NGN';
    const { status, envelope } = await this.requestJson(
      `/v1/banks?currency=${encodeURIComponent(normalizedCurrency)}`,
      { method: 'GET', retryableGet: true },
    );

    if (status < 200 || status >= 300 || envelope['success'] === false) {
      const errInfo = this.extractErrorInfo(
        envelope,
        'Unable to load bank list from HePaid.',
      );
      throw new PayoutProviderError(
        errInfo.message,
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        false,
      );
    }

    const rawList = Array.isArray(envelope['data']) ? envelope['data'] : [];
    const banks: PayoutBankOptionDTO[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const code = typeof rec['code'] === 'string' ? rec['code'].trim() : '';
      const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
      const logoUrl =
        typeof rec['logoUrl'] === 'string' && rec['logoUrl'].trim()
          ? rec['logoUrl'].trim()
          : null;
      if (code && name) {
        banks.push({ code, name, logoUrl });
      }
    }
    return banks;
  }

  public async resolveBankAccount(input: {
    bankCode: string;
    accountNumber: string;
    currency?: string;
  }): Promise<ResolvedBankAccountResult> {
    const cfg = this.assertConfiguredForSandbox();
    const normalizedCurrency = (input.currency ?? 'NGN').trim().toUpperCase();
    const cleanBankCode = input.bankCode.trim();
    const cleanAccountNumber = input.accountNumber.replace(/\D/g, '');

    if (!cleanBankCode || !/^\d{10}$/.test(cleanAccountNumber)) {
      throw new PayoutProviderError(
        'Beneficiary bank code and a 10-digit NGN account number are required for bank verification.',
        'BANK_ACCOUNT_RESOLUTION_FAILED',
        422,
        false,
        false,
      );
    }

    const qs = new URLSearchParams({
      currency: normalizedCurrency,
      bankCode: cleanBankCode,
      accountNumber: cleanAccountNumber,
    });

    const { status, envelope } = await this.requestJson(
      `/v1/banks/resolve?${qs.toString()}`,
      { method: 'GET', retryableGet: false },
    );

    if (
      status === 400 ||
      status === 404 ||
      status === 422 ||
      envelope['success'] === false
    ) {
      const errInfo = this.extractErrorInfo(
        envelope,
        'HePaid could not verify the beneficiary bank account details.',
      );
      throw new PayoutProviderError(
        errInfo.message,
        'BANK_ACCOUNT_RESOLUTION_FAILED',
        422,
        false,
        false,
      );
    }

    if (status < 200 || status >= 300) {
      throw new PayoutProviderError(
        'Unexpected response from HePaid during bank account verification.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        false,
      );
    }

    const data = envelope['data'];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new PayoutProviderError(
        'HePaid bank verification response is missing account data.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        false,
      );
    }

    const rec = data as Record<string, unknown>;
    const resolvedMode = normalizeMode(rec['mode']);
    if (resolvedMode === 'Live') {
      throw new PayoutProviderError(
        'HePaid returned a Live-mode bank verification response while sandbox-only mode is enforced.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
        false,
      );
    }
    const accountName =
      typeof rec['accountName'] === 'string' ? rec['accountName'].trim() : '';
    if (!accountName) {
      throw new PayoutProviderError(
        'HePaid bank verification did not return a verified account name.',
        'BANK_ACCOUNT_RESOLUTION_FAILED',
        422,
        false,
        false,
      );
    }

    return {
      bankCode:
        typeof rec['bankCode'] === 'string' && rec['bankCode'].trim()
          ? rec['bankCode'].trim()
          : cleanBankCode,
      bankName:
        typeof rec['bankName'] === 'string' && rec['bankName'].trim()
          ? rec['bankName'].trim()
          : null,
      accountNumberMasked: maskIdentityNumber(cleanAccountNumber),
      accountName,
      providerMode: cfg.environment === 'production' ? 'Live' : 'Test',
    };
  }

  public async getBalances(): Promise<ProviderBalanceItem[]> {
    const { status, envelope } = await this.requestJson('/v1/balances', {
      method: 'GET',
      retryableGet: true,
    });

    if (status < 200 || status >= 300 || envelope['success'] === false) {
      const errInfo = this.extractErrorInfo(
        envelope,
        'Unable to retrieve HePaid organization balances.',
      );
      throw new PayoutProviderError(
        errInfo.message,
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        false,
      );
    }

    const items = Array.isArray(envelope['data']) ? envelope['data'] : [];
    const results: ProviderBalanceItem[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const currency =
        typeof rec['currency'] === 'string'
          ? rec['currency'].trim().toUpperCase()
          : '';
      const mode = normalizeMode(rec['mode']);
      const availableMinor = parseIntegerMinor(rec['available']);
      const inTransitMinor = parseIntegerMinor(rec['inTransit']) ?? 0;
      if (this.enforceSandboxOnly && mode !== 'Test') {
        continue;
      }
      if (currency && mode && availableMinor !== null) {
        results.push({
          currency,
          mode,
          availableMinor,
          inTransitMinor,
        });
      }
    }
    return results;
  }

  public async initiateTransfer(
    input: InitiateTransferInput,
  ): Promise<ProviderTransferResult> {
    this.assertConfiguredForSandbox();

    const cleanAccountNumber = input.recipient.accountNumber.replace(/\D/g, '');
    const cleanNarration = input.narration.trim().slice(0, 100);

    const requestBody: Record<string, unknown> = {
      reference: input.reference,
      amount: input.amountMinor,
      currency: input.currency.trim().toUpperCase(),
      recipient: {
        bankCode: input.recipient.bankCode.trim(),
        bankName: input.recipient.bankName?.trim() || null,
        accountNumber: cleanAccountNumber,
        accountName: input.recipient.accountName.trim(),
      },
      narration: cleanNarration || 'PaySplit beneficiary payout',
      metadata: input.metadata ?? null,
    };

    const { status, envelope } = await this.requestJson('/v1/transfers', {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      body: requestBody,
    });

    if (
      status === 400 ||
      status === 409 ||
      status === 422 ||
      envelope['success'] === false
    ) {
      const errInfo = this.extractErrorInfo(
        envelope,
        'HePaid rejected the beneficiary payout request.',
      );
      const code =
        errInfo.providerCode === 'insufficient_balance' ||
        errInfo.providerCode === 'insufficient_funds'
          ? 'INSUFFICIENT_PROVIDER_BALANCE'
          : errInfo.providerCode === 'idempotency_key_reused' || status === 409
            ? 'IDEMPOTENCY_CONFLICT'
            : 'TRANSFER_REJECTED';

      throw new PayoutProviderError(
        errInfo.message,
        code,
        status === 409 ? 409 : 422,
        false,
        false,
      );
    }

    if (status < 200 || status >= 300) {
      throw new PayoutProviderError(
        'Unexpected status returned by HePaid when initiating transfer. Reconcile status before retrying.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        true,
      );
    }

    const data = envelope['data'];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new PayoutProviderError(
        'HePaid transfer response is missing data payload. Reconcile status before retrying.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        true,
      );
    }

    return this.parseTransferDto(
      data as Record<string, unknown>,
      input.reference,
    );
  }

  public async getTransferByReference(
    reference: string,
  ): Promise<ProviderTransferResult> {
    this.assertConfiguredForSandbox();
    const { status, envelope } = await this.requestJson(
      `/v1/transfers/${encodeURIComponent(reference)}`,
      { method: 'GET', retryableGet: true },
    );

    if (status < 200 || status >= 300 || envelope['success'] === false) {
      const errInfo = this.extractErrorInfo(
        envelope,
        'Could not load transfer status from HePaid.',
      );
      throw new PayoutProviderError(
        errInfo.message,
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        true,
      );
    }

    const data = envelope['data'];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new PayoutProviderError(
        'HePaid transfer status lookup returned an empty data payload.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
        true,
      );
    }

    return this.parseTransferDto(data as Record<string, unknown>, reference);
  }

  /**
   * Verifies `HePaid-Signature` (`t=<unix_seconds>,v1=<hex>`), ±300s replay window,
   * and `HePaid-Event-Id` / `HePaid-Event-Type` header-body match, then parses
   * `transfer.succeeded`, `transfer.failed`, or `transfer.reversed` payloads.
   * Returns `null` if the authenticated event is not a transfer payout event.
   */
  public async parseTransferWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    nowMs: number = Date.now(),
  ): Promise<NormalizedTransferWebhookEvent | null> {
    const cfg = this.getConfig();
    if (
      !cfg.appModeResolution.ok ||
      !isHePaidSandboxEnv(cfg.rawEnv) ||
      cfg.liveKey
    ) {
      throw new PayoutProviderError(
        cfg.diagnosticMessage,
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
        false,
      );
    }
    const { webhookSecret } = cfg;
    if (!webhookSecret) {
      throw new PayoutProviderError(
        'HePaid webhook secret is not configured on this server.',
        'WEBHOOK_SECRET_UNCONFIGURED',
        503,
        false,
        false,
      );
    }

    const rawHeader = extractHeader(headers, ['hepaid-signature']);
    if (!rawHeader) {
      throw new PayoutProviderError(
        'Missing HePaid-Signature header.',
        'MISSING_WEBHOOK_SIGNATURE',
        401,
        false,
        false,
      );
    }

    const parsedSig = parseHePaidSignatureHeader(rawHeader);
    if (!parsedSig) {
      throw new PayoutProviderError(
        'Invalid HePaid-Signature header format.',
        'INVALID_WEBHOOK_SIGNATURE',
        401,
        false,
        false,
      );
    }

    const nowSeconds = Math.floor(nowMs / 1000);
    if (
      Math.abs(nowSeconds - parsedSig.timestampSeconds) >
      HEPAID_WEBHOOK_TOLERANCE_SECONDS
    ) {
      throw new PayoutProviderError(
        'HePaid webhook timestamp is outside the allowed 5-minute replay tolerance window.',
        'WEBHOOK_TIMESTAMP_OUT_OF_RANGE',
        401,
        false,
        false,
      );
    }

    const signedPayload = Buffer.concat([
      Buffer.from(`${parsedSig.timestampSeconds}.`, 'utf8'),
      rawBody,
    ]);
    const expectedHex = crypto
      .createHmac('sha256', webhookSecret)
      .update(signedPayload)
      .digest('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    let signatureMatched = false;
    for (const candidateHex of parsedSig.signatures) {
      const candidateBuf = Buffer.from(candidateHex, 'hex');
      if (
        candidateBuf.length === expectedBuf.length &&
        crypto.timingSafeEqual(candidateBuf, expectedBuf)
      ) {
        signatureMatched = true;
        break;
      }
    }

    if (!signatureMatched) {
      throw new PayoutProviderError(
        'HePaid webhook signature verification failed.',
        'INVALID_WEBHOOK_SIGNATURE',
        401,
        false,
        false,
      );
    }

    const headerEventId = extractHeader(headers, ['hepaid-event-id']);
    const headerEventType = extractHeader(headers, ['hepaid-event-type']);
    if (!headerEventId || !headerEventType) {
      throw new PayoutProviderError(
        'HePaid webhook request is missing required HePaid-Event-Id or HePaid-Event-Type headers.',
        'WEBHOOK_HEADER_MISMATCH',
        400,
        false,
        false,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new PayoutProviderError(
        'Webhook body is not valid JSON.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
        false,
      );
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PayoutProviderError(
        'Webhook payload must be a JSON object.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
        false,
      );
    }

    const root = parsed as Record<string, unknown>;
    const bodyEventId =
      typeof root['id'] === 'string' ? root['id'].trim() : '';
    const bodyEventType =
      typeof root['type'] === 'string' ? root['type'].trim() : '';

    if (
      !bodyEventId ||
      !bodyEventType ||
      bodyEventId !== headerEventId ||
      bodyEventType.toLowerCase() !== headerEventType.toLowerCase()
    ) {
      throw new PayoutProviderError(
        'HePaid webhook headers do not match payload id/type.',
        'WEBHOOK_HEADER_MISMATCH',
        400,
        false,
        false,
      );
    }

    const eventType = bodyEventType.toLowerCase();
    if (!TRANSFER_WEBHOOK_EVENT_TYPES.has(eventType)) {
      return null;
    }

    const providerMode = normalizeMode(root['mode']);
    if (this.enforceSandboxOnly && providerMode === 'Live') {
      throw new PayoutProviderError(
        'Rejected Live-mode transfer webhook while sandbox-only mode is enforced.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
        false,
      );
    }

    const dataObj =
      root['data'] &&
      typeof root['data'] === 'object' &&
      !Array.isArray(root['data'])
        ? (root['data'] as Record<string, unknown>)
        : null;

    if (!dataObj) {
      throw new PayoutProviderError(
        'HePaid transfer webhook is missing data payload.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
        false,
      );
    }

    const transferObj =
      dataObj['transfer'] &&
      typeof dataObj['transfer'] === 'object' &&
      !Array.isArray(dataObj['transfer'])
        ? (dataObj['transfer'] as Record<string, unknown>)
        : dataObj;

    const parsedTransfer = this.parseTransferDto(transferObj);

    // Enforce consistency between webhook event type and transfer payload status
    const expectedStatus: ProviderTransferStatus =
      eventType === 'transfer.succeeded'
        ? 'Succeeded'
        : eventType === 'transfer.failed'
          ? 'Failed'
          : 'Reversed';

    if (
      parsedTransfer.status !== 'Unknown' &&
      parsedTransfer.status !== expectedStatus
    ) {
      throw new PayoutProviderError(
        `HePaid webhook event type "${eventType}" conflicts with transfer status "${parsedTransfer.status}".`,
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
        false,
      );
    }

    const normalizedTransfer: ProviderTransferResult = {
      ...parsedTransfer,
      status: expectedStatus,
      mode: parsedTransfer.mode ?? providerMode,
    };

    return {
      providerName: this.providerName,
      providerEventId: bodyEventId,
      eventType: eventType as
        | 'transfer.succeeded'
        | 'transfer.failed'
        | 'transfer.reversed',
      providerMode: normalizedTransfer.mode,
      eventCreatedAt: parseIsoDate(root['createdAt']),
      signatureTimestamp: parsedSig.timestampSeconds,
      transfer: normalizedTransfer,
      sanitizedSummary: redactSensitiveText(
        `HePaid ${eventType} ref=${normalizedTransfer.reference} amount=${normalizedTransfer.amountMinor} ${normalizedTransfer.currency}`,
      ),
    };
  }
}
