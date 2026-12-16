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
import { stripImageDataUriPrefix } from '../../../lib/validation/kyc.ts';
import type {
  KycProviderDiagnosticCode,
  VerificationStatus,
} from '../../../shared/types/domain.ts';
import {
  KycProviderError,
  type FaceMatchVerificationResult,
  type IdentityVerificationResult,
  type KycVerificationProvider,
  type LivenessSessionPollResult,
  type LivenessVerificationResult,
  type NormalizedWebhookEvent,
  type ProviderConfigurationStatus,
  type ProviderStatusResult,
  type SimulateLivenessInput,
  type StartIdentityVerificationInput,
  type StartIdentityVerificationResult,
  type StartLivenessInput,
  type StartLivenessResult,
  type VerifyChallengeInput,
  type VerifyFaceMatchInput,
  type VerifyIdentityInput,
  type VerifyLivenessInput,
  type WebhookSignatureResult,
} from '../kyc-provider.interface.ts';

export interface BytidProviderOptions {
  apiKey?: string;
  webhookSecret?: string;
  baseUrl?: string;
  appMode?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  nowImpl?: () => Date;
}

const BYTID_DEFAULT_BASE_URL = 'https://api.bytid.com/v1';
const DEFAULT_TIMEOUT_MS = 15_000;
const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300; // 5 minutes per Bytid specification

function extractHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) {
        return value[0]?.trim();
      }
      return value?.trim();
    }
  }
  return undefined;
}

function normalizeNameToken(value: string | undefined | null): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .trim();
}

function parseIsoDateOrNull(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function validateSafeUrl(
  rawUrl: string,
  options: { allowLocalhostHttp: boolean },
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new KycProviderError(
      'Invalid redirect or hosted verification URL.',
      'INVALID_PROVIDER_RESPONSE',
      502,
      false,
    );
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    options.allowLocalhostHttp &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (!isHttps && !isLocalHttp) {
    throw new KycProviderError(
      'Verification URLs must use HTTPS.',
      'INVALID_PROVIDER_RESPONSE',
      502,
      false,
    );
  }

  return parsed.toString();
}

function evaluateBytidFieldMatches(params: {
  fieldMatches: Record<string, unknown> | null;
  expectedFirstName: string;
  expectedLastName: string;
  dateOfBirth?: string | null;
  returnedData: Record<string, unknown> | null;
}): {
  outcome: 'matched' | 'review' | 'mismatch';
  failureCode?: string;
  rejectionReason?: string;
} {
  const fm = params.fieldMatches;
  if (fm) {
    const firstMatch =
      typeof fm['first_name'] === 'boolean' ? fm['first_name'] : null;
    const lastMatch =
      typeof fm['last_name'] === 'boolean' ? fm['last_name'] : null;
    const dobMatch =
      typeof fm['date_of_birth'] === 'boolean' ? fm['date_of_birth'] : null;

    if (params.dateOfBirth && dobMatch === false) {
      return {
        outcome: 'mismatch',
        failureCode: 'DOB_MISMATCH',
        rejectionReason:
          'The date of birth on your account does not match the official government identity record.',
      };
    }

    if (firstMatch === true && lastMatch === true) {
      return { outcome: 'matched' };
    }

    if (firstMatch === false && lastMatch === false) {
      return {
        outcome: 'mismatch',
        failureCode: 'NAME_MISMATCH',
        rejectionReason:
          'The legal name on your PaySplit profile does not match the official identity record. Check your name and try again.',
      };
    }

    if (firstMatch === false || lastMatch === false) {
      return {
        outcome: 'review',
        failureCode: 'NAME_PARTIAL_MISMATCH',
      };
    }
  }

  // Fallback when field_matches booleans are absent: check returned identity record names strictly.
  if (params.returnedData) {
    const expFirst = normalizeNameToken(params.expectedFirstName);
    const expLast = normalizeNameToken(params.expectedLastName);
    const provTokens = [
      normalizeNameToken(
        typeof params.returnedData['first_name'] === 'string'
          ? params.returnedData['first_name']
          : undefined,
      ),
      normalizeNameToken(
        typeof params.returnedData['last_name'] === 'string'
          ? params.returnedData['last_name']
          : undefined,
      ),
      normalizeNameToken(
        typeof params.returnedData['middle_name'] === 'string'
          ? params.returnedData['middle_name']
          : undefined,
      ),
    ].filter(Boolean);

    if (provTokens.length > 0) {
      const firstHit = Boolean(expFirst) && provTokens.includes(expFirst);
      const lastHit = Boolean(expLast) && provTokens.includes(expLast);
      if (firstHit && lastHit) {
        return { outcome: 'matched' };
      }
      if (firstHit || lastHit) {
        return {
          outcome: 'review',
          failureCode: 'NAME_PARTIAL_MISMATCH',
        };
      }
      return {
        outcome: 'mismatch',
        failureCode: 'NAME_MISMATCH',
        rejectionReason:
          'The legal name on your PaySplit profile does not match the official identity record.',
      };
    }
  }

  // Never auto-approve when neither field_matches nor returned name attributes confirm identity match.
  return {
    outcome: 'review',
    failureCode: 'FIELD_MATCHES_UNAVAILABLE',
  };
}

function mapBytidErrorToProviderError(
  httpStatus: number,
  errorCodeRaw: string | null,
  errorMessageRaw: string | null,
): KycProviderError {
  const codeLower = (errorCodeRaw ?? '').toLowerCase();
  const safeMsg = redactSensitiveText(
    errorMessageRaw?.trim() || 'Identity verification provider rejected the request.',
  );

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    codeLower.includes('unauthorized') ||
    codeLower.includes('invalid_api_key') ||
    codeLower.includes('forbidden')
  ) {
    return new KycProviderError(
      'Bytid API authentication failed. Verify BYTID_API_KEY configuration on the server.',
      'PROVIDER_AUTH_ERROR',
      502,
      false,
    );
  }

  if (
    httpStatus === 409 ||
    codeLower.includes('duplicate_reference') ||
    codeLower.includes('idempotency')
  ) {
    return new KycProviderError(
      'Duplicate verification reference detected by Bytid. Start a fresh verification attempt.',
      'DUPLICATE_REFERENCE',
      409,
      false,
    );
  }

  if (httpStatus === 429 || codeLower.includes('rate_limit')) {
    return new KycProviderError(
      'Identity verification provider is temporarily rate-limiting requests. Please try again shortly.',
      'PROVIDER_RATE_LIMITED',
      429,
      true,
    );
  }

  if (
    codeLower.includes('liveness_session_expired') ||
    codeLower.includes('session_expired')
  ) {
    return new KycProviderError(
      'Your active liveness session expired. Please launch a new liveness session.',
      'LIVENESS_SESSION_EXPIRED',
      400,
      true,
    );
  }

  if (
    codeLower.includes('liveness_not_passed') ||
    codeLower.includes('liveness_not_usable')
  ) {
    return new KycProviderError(
      'Active liveness verification must pass before face matching can proceed.',
      'LIVENESS_NOT_PASSED',
      400,
      true,
    );
  }

  if (
    httpStatus === 400 ||
    httpStatus === 422 ||
    codeLower.includes('validation') ||
    codeLower.includes('invalid_')
  ) {
    return new KycProviderError(safeMsg, 'INVALID_IDENTITY_DETAILS', 400, false);
  }

  if (httpStatus >= 500) {
    return new KycProviderError(
      'Bytid verification service is temporarily unavailable. Please try again shortly.',
      'PROVIDER_UNAVAILABLE',
      502,
      true,
    );
  }

  return new KycProviderError(safeMsg, 'PROVIDER_UNAVAILABLE', 502, true);
}

/**
 * Official Bytid Server-Side KYC & Hosted Active Liveness Adapter.
 *
 * Official REST API contract (https://www.bytid.com/docs):
 * - Base URL:             https://api.bytid.com/v1
 * - Authentication:       Authorization: Bearer BYTID_API_KEY (uvk_test_* sandbox / uvk_live_* production)
 * - BVN Lookup:           POST /identity/bvn
 * - NIN Lookup:           POST /identity/nin
 * - BVN + Face Match:     POST /identity/bvn/face-match (requires liveness_session_id)
 * - NIN + Face Match:     POST /identity/nin/face-match (requires liveness_session_id)
 * - Create Liveness:      POST /liveness/sessions
 * - Poll Liveness:        GET  /liveness/sessions/{id}
 * - Sandbox Simulate:     POST /liveness/sessions/{id}/simulate (sandbox uvk_test_ + non-production ONLY)
 * - Optional Webhooks:    Bytid-Signature (t=...,v1=...), Bytid-Event, Bytid-Event-Id (5-min tolerance)
 *
 * Security guarantees:
 * - Never persists or logs raw BVN, NIN, photographs, or BYTID_API_KEY.
 * - Never accepts raw selfie uploads for face matching; requires a passed, usable liveness_session_id.
 * - Always checks BOTH top-level `success` AND `data.status` / `field_matches` / `face_match`.
 */
export class BytidKycProvider implements KycVerificationProvider {
  public readonly providerName = 'bytid';
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowImpl: () => Date;
  private readonly explicitOptions: BytidProviderOptions;

  constructor(options: BytidProviderOptions = {}) {
    this.explicitOptions = options;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, Math.min(options.maxRetries ?? 1, 2));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowImpl = options.nowImpl ?? (() => new Date());
  }

  private getCredentials(): {
    apiKey: string;
    webhookSecret: string;
    baseUrl: string;
    environment: 'sandbox' | 'production';
    keyFormatValid: boolean;
    isSandboxKey: boolean;
    isLiveKey: boolean;
    appModeResolution: AppModeResolution;
    diagnosticCode: KycProviderDiagnosticCode;
    diagnosticMessage: string;
    configured: boolean;
  } {
    const apiKey = normalizeEnvValue(
      this.explicitOptions.apiKey ?? process.env['BYTID_API_KEY'],
    );
    const webhookSecret = normalizeEnvValue(
      this.explicitOptions.webhookSecret ?? process.env['BYTID_WEBHOOK_SECRET'],
    );
    const normalizedBase = normalizeEnvValue(
      this.explicitOptions.baseUrl ?? process.env['BYTID_BASE_URL'],
    );
    const baseUrl = (normalizedBase || BYTID_DEFAULT_BASE_URL).replace(
      /\/+$/,
      '',
    );
    const appModeResolution = resolveAppMode(this.explicitOptions.appMode);

    const isSandboxKey = apiKey.startsWith('uvk_test_');
    const isLiveKey = apiKey.startsWith('uvk_live_');
    const keyFormatValid = isSandboxKey;
    const environment: 'sandbox' | 'production' = isLiveKey
      ? 'production'
      : 'sandbox';

    let diagnosticCode: KycProviderDiagnosticCode;
    let diagnosticMessage: string;

    if (!apiKey) {
      diagnosticCode = 'MISSING_BYTID_API_KEY';
      diagnosticMessage =
        'Server-side Bytid API key (BYTID_API_KEY) is not configured in this environment yet.';
    } else if (isLiveKey) {
      diagnosticCode = 'BYTID_LIVE_KEY_FORBIDDEN';
      diagnosticMessage =
        'BYTID_API_KEY uses a live key (uvk_live_...), which is blocked in this sandbox-only assessment build. Replace BYTID_API_KEY with a Bytid sandbox key starting with uvk_test_.';
    } else if (!isSandboxKey) {
      diagnosticCode = 'INVALID_BYTID_API_KEY_FORMAT';
      diagnosticMessage =
        'BYTID_API_KEY is present on the server, but its format is invalid for Bytid sandbox verification (expected a key starting with uvk_test_).';
    } else if (!appModeResolution.ok) {
      diagnosticCode = 'PAYSPLIT_SANDBOX_MODE_REQUIRED';
      diagnosticMessage = appModeResolution.message;
    } else {
      diagnosticCode = 'BYTID_SANDBOX_CONFIGURED';
      diagnosticMessage =
        'Bytid sandbox KYC verification is configured with a uvk_test_ key under PAYSPLIT_APP_MODE=sandbox.';
    }

    const configured = Boolean(apiKey && isSandboxKey && appModeResolution.ok);

    return {
      apiKey,
      webhookSecret,
      baseUrl,
      environment,
      keyFormatValid,
      isSandboxKey,
      isLiveKey,
      appModeResolution,
      diagnosticCode,
      diagnosticMessage,
      configured,
    };
  }

  public isConfigured(): boolean {
    return this.getCredentials().configured;
  }

  public getConfigurationStatus(): ProviderConfigurationStatus {
    const creds = this.getCredentials();
    const missingEnvVars: string[] = [];
    if (!creds.apiKey) {
      missingEnvVars.push('BYTID_API_KEY');
    }
    if (!creds.appModeResolution.ok && creds.appModeResolution.mode === 'missing') {
      missingEnvVars.push('PAYSPLIT_APP_MODE');
    }

    return {
      providerName: this.providerName,
      configured: creds.configured,
      environment: creds.environment,
      missingEnvVars,
      faceMatchSupported: true,
      livenessMode: 'hosted_active_liveness',
      supportsSandboxSimulation: creds.configured,
      supportsPassportRegistry: false,
      supportsPassportDocumentSandbox: false,
      diagnosticCode: creds.diagnosticCode,
      diagnosticMessage: creds.diagnosticMessage,
      appMode: creds.appModeResolution.appMode,
    };
  }

  private assertConfigured(): ReturnType<BytidKycProvider['getCredentials']> {
    const creds = this.getCredentials();
    if (!creds.apiKey) {
      throw new KycProviderError(
        'Identity verification provider (Bytid) is not configured on this server. Configure BYTID_API_KEY in server environment variables.',
        'PROVIDER_NOT_CONFIGURED',
        503,
        false,
      );
    }
    if (creds.isLiveKey) {
      throw new KycProviderError(
        'Live Bytid API keys (uvk_live_...) are forbidden in this sandbox-only assessment build. Configure a uvk_test_ sandbox key.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }
    if (!creds.isSandboxKey) {
      throw new KycProviderError(
        'BYTID_API_KEY has an invalid format. Expected a Bytid sandbox API key starting with uvk_test_.',
        'PROVIDER_AUTH_ERROR',
        503,
        false,
      );
    }
    if (!creds.appModeResolution.ok) {
      throw new KycProviderError(
        creds.appModeResolution.message,
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }
    return creds;
  }

  private generateUniqueReference(prefix: string, profileId: string): string {
    const cleanProfile = profileId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'usr';
    return `ps_${prefix}_${cleanProfile}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }

  private async requestBytidJson(
    path: string,
    init: {
      method: 'GET' | 'POST';
      body?: Record<string, unknown>;
      retryUncertain?: boolean;
    },
  ): Promise<{
    httpStatus: number;
    body: Record<string, unknown>;
  }> {
    const { apiKey, baseUrl } = this.assertConfigured();
    const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const maxAttempts = init.retryUncertain ? 1 + this.maxRetries : 1;

    let lastError: KycProviderError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await this.fetchImpl(url, {
          method: init.method,
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
            ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: init.body ? JSON.stringify(init.body) : undefined,
          signal: controller.signal,
        });

        const rawText = await response.text();
        let parsed: Record<string, unknown> = {};
        if (rawText.trim()) {
          try {
            const json = JSON.parse(rawText);
            if (json && typeof json === 'object' && !Array.isArray(json)) {
              parsed = json as Record<string, unknown>;
            } else {
              throw new KycProviderError(
                'Bytid returned a non-object JSON payload.',
                'INVALID_PROVIDER_RESPONSE',
                502,
                true,
              );
            }
          } catch (parseErr) {
            if (parseErr instanceof KycProviderError) {
              throw parseErr;
            }
            if (response.status >= 500) {
              throw new KycProviderError(
                'Bytid verification service returned an unexpected server error.',
                'PROVIDER_UNAVAILABLE',
                502,
                true,
              );
            }
            throw new KycProviderError(
              'Bytid returned malformed JSON data.',
              'INVALID_PROVIDER_RESPONSE',
              502,
              true,
            );
          }
        }

        // Retry transient 5xx responses while reusing the exact same body/reference for idempotency
        if (response.status >= 500 && attempt < maxAttempts) {
          lastError = new KycProviderError(
            'Bytid verification service is temporarily unavailable. Please try again shortly.',
            'PROVIDER_UNAVAILABLE',
            502,
            true,
          );
          continue;
        }

        return {
          httpStatus: response.status,
          body: parsed,
        };
      } catch (err) {
        if (err instanceof KycProviderError) {
          if (err.retryable && attempt < maxAttempts) {
            lastError = err;
            continue;
          }
          throw err;
        }
        const isAbort =
          err instanceof Error &&
          (err.name === 'AbortError' || err.message.toLowerCase().includes('abort'));
        lastError = isAbort
          ? new KycProviderError(
              'Bytid identity verification timed out. Please try again.',
              'PROVIDER_TIMEOUT',
              504,
              true,
            )
          : new KycProviderError(
              'Unable to reach Bytid verification service due to a network error.',
              'PROVIDER_NETWORK_ERROR',
              502,
              true,
            );
        if (attempt < maxAttempts) {
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timeoutHandle);
      }
    }

    throw (
      lastError ??
      new KycProviderError(
        'Bytid verification request failed unexpectedly.',
        'PROVIDER_UNAVAILABLE',
        502,
        true,
      )
    );
  }

  private assertBytidEnvelopeSuccess(
    httpStatus: number,
    body: Record<string, unknown>,
  ): Record<string, unknown> {
    const errorObj =
      body['error'] && typeof body['error'] === 'object'
        ? (body['error'] as Record<string, unknown>)
        : null;
    const errorCode =
      typeof errorObj?.['code'] === 'string'
        ? errorObj['code']
        : typeof body['code'] === 'string'
          ? body['code']
          : null;
    const errorMessage =
      typeof errorObj?.['message'] === 'string'
        ? errorObj['message']
        : typeof body['message'] === 'string'
          ? body['message']
          : null;

    if (httpStatus >= 400 || body['success'] !== true) {
      throw mapBytidErrorToProviderError(httpStatus, errorCode, errorMessage);
    }

    const data = body['data'];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new KycProviderError(
        'Bytid response omitted the expected verification data object.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    return data as Record<string, unknown>;
  }

  public async startIdentityVerification(
    input: StartIdentityVerificationInput,
  ): Promise<StartIdentityVerificationResult> {
    this.assertConfigured();
    return {
      providerName: this.providerName,
      providerReference: this.generateUniqueReference(
        `start_${input.identityType.toLowerCase()}`,
        input.profileId,
      ),
      status: 'IN_PROGRESS',
    };
  }

  private assertSandboxOutcomePermitted(
    sandboxOutcome: string | undefined,
  ): void {
    if (!sandboxOutcome) return;
    const creds = this.getCredentials();
    if (!creds.apiKey) {
      this.assertConfigured();
    }
    if (creds.isLiveKey || !creds.appModeResolution.ok) {
      throw new KycProviderError(
        'Bytid sandbox_outcome simulation is strictly forbidden outside PAYSPLIT_APP_MODE=sandbox or with live API keys.',
        'SANDBOX_SIMULATION_FORBIDDEN',
        403,
        false,
      );
    }
    this.assertConfigured();
  }

  private mapDocumentNegativeOutcome(
    rawStatus: string,
    rawRejectionCode: string,
  ): { failureCode: string; rejectionReason: string } | null {
    const combined = `${rawStatus} ${rawRejectionCode}`.toLowerCase();
    if (combined.includes('unreadable') || combined.includes('blur')) {
      return {
        failureCode: 'DOCUMENT_UNREADABLE',
        rejectionReason:
          'The uploaded passport biodata page could not be read clearly. Upload a bright, flat, glare-free photo and try again.',
      };
    }
    if (combined.includes('expired')) {
      return {
        failureCode: 'DOCUMENT_EXPIRED',
        rejectionReason:
          'The submitted international passport appears to be expired. Use a valid, unexpired passport.',
      };
    }
    if (combined.includes('tamper') || combined.includes('forged')) {
      return {
        failureCode: 'DOCUMENT_TAMPERED',
        rejectionReason:
          'Document authenticity checks detected possible alteration or tampering on the passport image.',
      };
    }
    if (combined.includes('not_in_registry') || combined.includes('not_found')) {
      return {
        failureCode: 'DOCUMENT_NOT_IN_REGISTRY',
        rejectionReason:
          'The document check reported that the identifier was not found in the checked registry.',
      };
    }
    if (combined.includes('other_person') || combined.includes('holder_mismatch')) {
      return {
        failureCode: 'DOCUMENT_HOLDER_MISMATCH',
        rejectionReason:
          'The passport details appear to belong to another person and do not match your PaySplit profile.',
      };
    }
    if (combined.includes('face_mismatch') || combined.includes('not_matched')) {
      return {
        failureCode: 'FACE_MATCH_MISMATCH',
        rejectionReason:
          'Your live biometric session did not match the photograph on the submitted passport biodata page.',
      };
    }
    if (
      rawStatus === 'failed' ||
      rawStatus === 'rejected' ||
      rawStatus === 'invalid'
    ) {
      return {
        failureCode: 'DOCUMENT_VERIFICATION_FAILED',
        rejectionReason:
          'International passport document inspection did not pass. Please upload a clear, valid passport biodata page and retry.',
      };
    }
    return null;
  }

  /**
   * Verifies a Nigerian BVN, NIN, Nigerian International Passport (POST /identity/passport),
   * or International Passport document inspection (POST /documents/verify).
   * Checks BOTH top-level `success` AND `data.status`, plus `data.field_matches`.
   */
  public async verifyIdentity(
    input: VerifyIdentityInput,
  ): Promise<IdentityVerificationResult> {
    this.assertConfigured();

    // -----------------------------------------------------------------------
    // Branch 1: International Passport Document Inspection (POST /documents/verify)
    // Explicitly does NOT perform a global passport registry lookup.
    // -----------------------------------------------------------------------
    const isDocumentInspection =
      input.identityType === 'PASSPORT' &&
      (input.passportMode === 'document_inspection' ||
        Boolean(input.documentImageBase64));

    if (isDocumentInspection) {
      this.assertSandboxOutcomePermitted(input.sandboxOutcome);

      if (!input.documentImageBase64?.trim()) {
        throw new KycProviderError(
          'A base64-encoded photo of your passport biodata page is required for document inspection.',
          'INVALID_IDENTITY_DETAILS',
          400,
          false,
        );
      }

      const reference =
        input.idempotencyReference?.trim() ||
        this.generateUniqueReference('doc_passport', input.profileId);

      const payload: Record<string, unknown> = {
        document_type: 'passport',
        front_image: stripImageDataUriPrefix(input.documentImageBase64),
        verify_with_registry: false,
        reference,
      };
      if (input.sandboxOutcome) {
        payload['sandbox_outcome'] = input.sandboxOutcome;
      }

      const { httpStatus, body } = await this.requestBytidJson(
        '/documents/verify',
        {
          method: 'POST',
          body: payload,
          retryUncertain: true,
        },
      );

      const data = this.assertBytidEnvelopeSuccess(httpStatus, body);
      const rawRef =
        typeof data['id'] === 'string' && data['id'].trim()
          ? data['id'].trim()
          : typeof data['reference'] === 'string' && data['reference'].trim()
            ? data['reference'].trim()
            : reference;
      // Prefix with `doc:` so downstream steps deterministically know this is
      // document-inspection-only (never registry-verified).
      const providerReference = rawRef.startsWith('doc:')
        ? rawRef
        : `doc:${rawRef}`;

      const extracted =
        data['extracted_data'] && typeof data['extracted_data'] === 'object'
          ? (data['extracted_data'] as Record<string, unknown>)
          : data['data'] && typeof data['data'] === 'object'
            ? (data['data'] as Record<string, unknown>)
            : null;
      const extractedDocNumber =
        typeof extracted?.['document_number'] === 'string' &&
        extracted['document_number'].trim()
          ? extracted['document_number'].trim()
          : typeof extracted?.['id_number'] === 'string' &&
              extracted['id_number'].trim()
            ? extracted['id_number'].trim()
            : input.identityNumber?.trim() || '';
      const maskedIdentifier = extractedDocNumber
        ? maskIdentityNumber(extractedDocNumber)
        : 'DOC-PASSPORT';

      const rawStatus =
        typeof data['status'] === 'string'
          ? data['status'].trim().toLowerCase()
          : '';
      const rawOutcome =
        typeof data['outcome'] === 'string'
          ? data['outcome'].trim().toLowerCase()
          : typeof data['reason'] === 'string'
            ? data['reason'].trim().toLowerCase()
            : typeof data['failure_reason'] === 'string'
              ? data['failure_reason'].trim().toLowerCase()
              : '';

      const negative = this.mapDocumentNegativeOutcome(rawStatus, rawOutcome);
      if (negative) {
        return {
          providerName: this.providerName,
          providerReference,
          identityStatus: 'REJECTED',
          maskedIdentifier,
          challengeRequired: false,
          failureCode: negative.failureCode,
          rejectionReason: negative.rejectionReason,
          registryVerified: false,
          verificationMethod: 'document_inspection',
          summary: `Bytid international passport document inspection (${maskedIdentifier}) rejected (${negative.failureCode}). Document inspection does not perform global registry lookup.`,
        };
      }

      if (rawStatus === 'pending' || rawStatus === 'in_review' || rawStatus === 'manual_review') {
        return {
          providerName: this.providerName,
          providerReference,
          identityStatus: 'PENDING_REVIEW',
          maskedIdentifier,
          challengeRequired: false,
          failureCode: 'DOCUMENT_INSPECTION_PENDING_REVIEW',
          registryVerified: false,
          verificationMethod: 'document_inspection',
          summary: `Bytid international passport document inspection (${maskedIdentifier}) routed to manual review (not registry-verified).`,
        };
      }

      if (rawStatus !== 'verified' && rawStatus !== 'passed') {
        throw new KycProviderError(
          `Bytid document verification returned an unrecognized status (${rawStatus || 'empty'}).`,
          'INVALID_PROVIDER_RESPONSE',
          502,
          true,
        );
      }

      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'APPROVED',
        maskedIdentifier,
        challengeRequired: false,
        registryVerified: false,
        verificationMethod: 'document_inspection',
        summary: `Bytid international passport document inspection (${maskedIdentifier}) passed visual/OCR checks (document inspection only — NOT global government registry-verified).`,
      };
    }

    // -----------------------------------------------------------------------
    // Branch 2: Nigerian Registry Lookups (BVN, NIN, Nigerian Passport via NIS)
    // -----------------------------------------------------------------------
    const identityNumber = input.identityNumber?.trim() ?? '';
    if (!identityNumber) {
      throw new KycProviderError(
        `A valid ${input.identityType} number is required for registry verification.`,
        'INVALID_IDENTITY_DETAILS',
        400,
        false,
      );
    }

    const endpoint =
      input.identityType === 'BVN'
        ? '/identity/bvn'
        : input.identityType === 'NIN'
          ? '/identity/nin'
          : '/identity/passport';
    const reference =
      input.idempotencyReference?.trim() ||
      this.generateUniqueReference(
        input.identityType.toLowerCase(),
        input.profileId,
      );
    const maskedIdentifier = maskIdentityNumber(identityNumber);

    const payload: Record<string, unknown> = {
      id_number: identityNumber,
      first_name: input.expectedFirstName.trim(),
      last_name: input.expectedLastName.trim(),
      reference,
    };
    if (input.dateOfBirth?.trim()) {
      payload['dob'] = input.dateOfBirth.trim();
    }

    const { httpStatus, body } = await this.requestBytidJson(endpoint, {
      method: 'POST',
      body: payload,
      retryUncertain: true,
    });

    const data = this.assertBytidEnvelopeSuccess(httpStatus, body);
    const providerReference =
      typeof data['id'] === 'string' && data['id'].trim()
        ? data['id'].trim()
        : typeof data['reference'] === 'string' && data['reference'].trim()
          ? data['reference'].trim()
          : reference;
    const rawStatus =
      typeof data['status'] === 'string' ? data['status'].trim().toLowerCase() : '';
    const displayLabel =
      input.identityType === 'PASSPORT'
        ? 'Nigerian International Passport'
        : input.identityType;

    if (rawStatus === 'not_found') {
      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'REJECTED',
        maskedIdentifier,
        challengeRequired: false,
        failureCode: 'IDENTITY_NOT_FOUND',
        rejectionReason:
          input.identityType === 'PASSPORT'
            ? `We could not find a matching Nigerian International Passport record (${maskedIdentifier}). Note: registry lookup covers Nigerian passports only.`
            : `We could not find a matching ${input.identityType} record (${maskedIdentifier}). Check the 11 digits and try again.`,
        registryVerified: false,
        verificationMethod: 'registry_lookup',
        summary: `Bytid ${displayLabel} lookup (${maskedIdentifier}) returned not_found.`,
      };
    }

    if (rawStatus === 'failed') {
      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'REJECTED',
        maskedIdentifier,
        challengeRequired: false,
        failureCode: 'IDENTITY_VERIFICATION_FAILED',
        rejectionReason: `${displayLabel} verification could not be confirmed with the registry. Please try again or use an alternate Nigerian ID.`,
        registryVerified: false,
        verificationMethod: 'registry_lookup',
        summary: `Bytid ${displayLabel} lookup (${maskedIdentifier}) returned failed.`,
      };
    }

    if (rawStatus !== 'verified') {
      throw new KycProviderError(
        `Bytid returned an unrecognized identity verification status (${rawStatus || 'empty'}).`,
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const fieldMatches =
      data['field_matches'] && typeof data['field_matches'] === 'object'
        ? (data['field_matches'] as Record<string, unknown>)
        : null;
    const returnedData =
      data['data'] && typeof data['data'] === 'object'
        ? (data['data'] as Record<string, unknown>)
        : null;

    const matchEval = evaluateBytidFieldMatches({
      fieldMatches,
      expectedFirstName: input.expectedFirstName,
      expectedLastName: input.expectedLastName,
      dateOfBirth: input.dateOfBirth,
      returnedData,
    });

    if (matchEval.outcome === 'mismatch') {
      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'REJECTED',
        maskedIdentifier,
        challengeRequired: false,
        failureCode: matchEval.failureCode ?? 'NAME_MISMATCH',
        rejectionReason:
          matchEval.rejectionReason ??
          'The details on your PaySplit profile do not match the official identity record.',
        registryVerified: false,
        verificationMethod: 'registry_lookup',
        summary: `Bytid ${displayLabel} (${maskedIdentifier}) verified by registry but rejected due to ${matchEval.failureCode ?? 'FIELD_MISMATCH'}.`,
      };
    }

    if (matchEval.outcome === 'review') {
      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'PENDING_REVIEW',
        maskedIdentifier,
        challengeRequired: false,
        failureCode: matchEval.failureCode ?? 'NAME_PARTIAL_MISMATCH',
        registryVerified: false,
        verificationMethod: 'registry_lookup',
        summary: `Bytid ${displayLabel} (${maskedIdentifier}) verified by registry and routed to review (${matchEval.failureCode ?? 'PARTIAL_MATCH'}).`,
      };
    }

    return {
      providerName: this.providerName,
      providerReference,
      identityStatus: 'APPROVED',
      maskedIdentifier,
      challengeRequired: false,
      registryVerified: true,
      verificationMethod: 'registry_lookup',
      summary: `Bytid ${displayLabel} (${maskedIdentifier}) verified against Nigerian registry and matched profile details.`,
    };
  }

  public async verifyChallenge(
    _input: VerifyChallengeInput,
  ): Promise<IdentityVerificationResult> {
    throw new KycProviderError(
      'Bytid does not use a separate OTP identity challenge step.',
      'CHALLENGE_INVALID',
      400,
      false,
    );
  }

  /**
   * Creates a Bytid hosted active liveness session:
   * POST /liveness/sessions { reference, redirect_url }
   */
  public async startLivenessVerification(
    input: StartLivenessInput,
  ): Promise<StartLivenessResult> {
    const creds = this.assertConfigured();
    const reference =
      input.idempotencyReference?.trim() ||
      this.generateUniqueReference('live', input.profileId);

    const payload: Record<string, unknown> = { reference };
    if (input.redirectUrl?.trim()) {
      const safeRedirect = validateSafeUrl(input.redirectUrl.trim(), {
        allowLocalhostHttp: creds.environment === 'sandbox',
      });
      payload['redirect_url'] = safeRedirect;
    }

    const { httpStatus, body } = await this.requestBytidJson(
      '/liveness/sessions',
      {
        method: 'POST',
        body: payload,
        retryUncertain: true,
      },
    );

    const data = this.assertBytidEnvelopeSuccess(httpStatus, body);
    const sessionId =
      typeof data['id'] === 'string' && data['id'].trim()
        ? data['id'].trim()
        : '';
    const rawHostedUrl =
      typeof data['url'] === 'string' && data['url'].trim()
        ? data['url'].trim()
        : '';

    if (!sessionId || !rawHostedUrl) {
      throw new KycProviderError(
        'Bytid liveness session response was missing session id or hosted verification url.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const safeHostedUrl = validateSafeUrl(rawHostedUrl, {
      allowLocalhostHttp: false,
    });
    const expiresAt = parseIsoDateOrNull(data['expires_at']);

    return {
      providerName: this.providerName,
      providerReference: sessionId,
      sessionId,
      hostedUrl: safeHostedUrl,
      expiresAt,
      livenessStatus: 'IN_PROGRESS',
      captureMode: 'hosted_redirect',
      instructions: [
        'Click the button below to open Bytid’s secure active liveness camera check.',
        'Follow the on-screen head movement and lighting prompts without glasses or hats.',
        'You will be redirected back to PaySplit automatically to complete face matching.',
      ],
    };
  }

  private normalizeLivenessSessionData(
    sessionIdFallback: string,
    data: Record<string, unknown>,
  ): LivenessSessionPollResult {
    const sessionId =
      typeof data['id'] === 'string' && data['id'].trim()
        ? data['id'].trim()
        : sessionIdFallback;
    const reference =
      typeof data['reference'] === 'string' && data['reference'].trim()
        ? data['reference'].trim()
        : null;
    const rawStatus =
      typeof data['status'] === 'string' ? data['status'].trim().toLowerCase() : '';
    const usableFlag = data['usable_for_face_match'] === true;
    const expiresAt = parseIsoDateOrNull(data['expires_at']);

    if (rawStatus === 'pending' || rawStatus === 'in_progress') {
      return {
        providerName: this.providerName,
        sessionId,
        reference,
        sessionStatus: rawStatus,
        livenessStatus: 'IN_PROGRESS',
        usableForFaceMatch: false,
        expiresAt,
        summary: `Bytid active liveness session (${sessionId}) is ${rawStatus}.`,
      };
    }

    if (rawStatus === 'passed') {
      if (!usableFlag) {
        return {
          providerName: this.providerName,
          sessionId,
          reference,
          sessionStatus: 'passed',
          livenessStatus: 'REJECTED',
          usableForFaceMatch: false,
          expiresAt,
          failureCode: 'LIVENESS_NOT_USABLE_FOR_FACE_MATCH',
          rejectionReason:
            'Your liveness check completed, but the captured biometric session cannot be used for face matching. Please start a new liveness session.',
          summary: `Bytid liveness session (${sessionId}) passed but usable_for_face_match is false.`,
        };
      }
      return {
        providerName: this.providerName,
        sessionId,
        reference,
        sessionStatus: 'passed',
        livenessStatus: 'APPROVED',
        usableForFaceMatch: true,
        expiresAt,
        summary: `Bytid active liveness session (${sessionId}) passed and is usable for face matching.`,
      };
    }

    if (rawStatus === 'failed') {
      return {
        providerName: this.providerName,
        sessionId,
        reference,
        sessionStatus: 'failed',
        livenessStatus: 'REJECTED',
        usableForFaceMatch: false,
        expiresAt,
        failureCode: 'LIVENESS_CHECK_FAILED',
        rejectionReason:
          'Active liveness verification did not pass. Ensure good lighting, remove obstructions, and start a fresh liveness session.',
        summary: `Bytid active liveness session (${sessionId}) failed.`,
      };
    }

    if (rawStatus === 'expired') {
      return {
        providerName: this.providerName,
        sessionId,
        reference,
        sessionStatus: 'expired',
        livenessStatus: 'REVERIFICATION_REQUIRED',
        usableForFaceMatch: false,
        expiresAt,
        failureCode: 'LIVENESS_SESSION_EXPIRED',
        rejectionReason:
          'Your active liveness session expired before face matching completed. Please launch a new liveness session.',
        summary: `Bytid active liveness session (${sessionId}) expired.`,
      };
    }

    throw new KycProviderError(
      `Bytid returned an unrecognized liveness session status (${rawStatus || 'empty'}).`,
      'INVALID_PROVIDER_RESPONSE',
      502,
      true,
    );
  }

  /**
   * Polls Bytid hosted active liveness session status:
   * GET /liveness/sessions/{id}
   */
  public async getLivenessSessionStatus(
    sessionId: string,
  ): Promise<LivenessSessionPollResult> {
    this.assertConfigured();
    const cleanId = sessionId.trim();
    if (!cleanId) {
      throw new KycProviderError(
        'A valid liveness session ID is required to poll status.',
        'INVALID_IDENTITY_DETAILS',
        400,
        false,
      );
    }

    const { httpStatus, body } = await this.requestBytidJson(
      `/liveness/sessions/${encodeURIComponent(cleanId)}`,
      {
        method: 'GET',
        retryUncertain: true,
      },
    );

    const data = this.assertBytidEnvelopeSuccess(httpStatus, body);
    return this.normalizeLivenessSessionData(cleanId, data);
  }

  /**
   * Sandbox-only active liveness simulation:
   * POST /liveness/sessions/{id}/simulate { outcome, face? }
   * Strictly blocked whenever PAYSPLIT_APP_MODE !== 'sandbox' OR API key is not a verified `uvk_test_` sandbox key.
   * Runtime NODE_ENV=production does NOT block legitimate sandbox operation when PAYSPLIT_APP_MODE=sandbox.
   */
  public async simulateSandboxLivenessSession(
    input: SimulateLivenessInput,
  ): Promise<LivenessSessionPollResult> {
    const creds = this.getCredentials();
    if (!creds.apiKey) {
      this.assertConfigured();
    }
    if (creds.isLiveKey || !creds.appModeResolution.ok) {
      throw new KycProviderError(
        'Sandbox liveness simulation is strictly forbidden outside PAYSPLIT_APP_MODE=sandbox with a uvk_test_ key.',
        'SANDBOX_SIMULATION_FORBIDDEN',
        403,
        false,
      );
    }
    this.assertConfigured();

    const cleanId = input.sessionId.trim();
    if (!cleanId) {
      throw new KycProviderError(
        'A valid liveness session ID is required for sandbox simulation.',
        'INVALID_IDENTITY_DETAILS',
        400,
        false,
      );
    }

    const payload: Record<string, unknown> = {
      outcome: input.outcome,
    };
    if (input.face?.trim()) {
      payload['face'] = input.face.trim();
    }

    const { httpStatus, body } = await this.requestBytidJson(
      `/liveness/sessions/${encodeURIComponent(cleanId)}/simulate`,
      {
        method: 'POST',
        body: payload,
        retryUncertain: false,
      },
    );

    const data = this.assertBytidEnvelopeSuccess(httpStatus, body);
    return this.normalizeLivenessSessionData(cleanId, data);
  }

  /**
   * Bytid uses hosted active liveness sessions rather than raw passive selfie uploads.
   * Fail closed if called directly with a raw selfie image.
   */
  public async verifyLiveness(
    _input: VerifyLivenessInput,
  ): Promise<LivenessVerificationResult> {
    throw new KycProviderError(
      'Bytid requires a hosted active liveness session; raw passive selfie verification is not supported.',
      'LIVENESS_NOT_PASSED',
      400,
      false,
    );
  }

  /**
   * Matches a completed Bytid active liveness session against:
   * - POST /identity/bvn/face-match
   * - POST /identity/nin/face-match
   * - POST /identity/passport (Nigerian International Passport with liveness_session_id)
   * - POST /documents/verify (International Passport document inspection with liveness_session_id)
   *
   * Strictly requires `livenessSessionId` and NEVER transmits raw `selfie_image` uploads.
   */
  public async verifyFaceMatch(
    input: VerifyFaceMatchInput,
  ): Promise<FaceMatchVerificationResult> {
    this.assertConfigured();

    const livenessSessionId = input.livenessSessionId?.trim() ?? '';
    if (!livenessSessionId) {
      throw new KycProviderError(
        'A passed Bytid active liveness session ID is required for face matching. Raw selfie uploads are not permitted.',
        'LIVENESS_NOT_PASSED',
        400,
        false,
      );
    }

    // -----------------------------------------------------------------------
    // Branch 1: International Passport Document Inspection + Liveness Face Match
    // POST /documents/verify (NEVER marks as registry-verified or APPROVED tier_1)
    // -----------------------------------------------------------------------
    const isDocumentInspection =
      input.identityType === 'PASSPORT' &&
      (input.passportMode === 'document_inspection' ||
        Boolean(input.documentImageBase64) ||
        Boolean(input.existingReference?.startsWith('doc:')));

    if (isDocumentInspection) {
      this.assertSandboxOutcomePermitted(input.sandboxOutcome);

      if (!input.documentImageBase64?.trim()) {
        throw new KycProviderError(
          'Re-upload your passport biodata page image to compare it with your completed active liveness session.',
          'INVALID_IDENTITY_DETAILS',
          400,
          false,
        );
      }

      const reference =
        input.idempotencyReference?.trim() ||
        this.generateUniqueReference('fm_doc_passport', input.profileId);

      const payload: Record<string, unknown> = {
        document_type: 'passport',
        front_image: stripImageDataUriPrefix(input.documentImageBase64),
        liveness_session_id: livenessSessionId,
        verify_with_registry: false,
        reference,
      };
      if (input.sandboxOutcome) {
        payload['sandbox_outcome'] = input.sandboxOutcome;
      }

      const { httpStatus, body } = await this.requestBytidJson(
        '/documents/verify',
        {
          method: 'POST',
          body: payload,
          retryUncertain: true,
        },
      );

      const data = this.assertBytidEnvelopeSuccess(httpStatus, body);
      const rawRef =
        typeof data['id'] === 'string' && data['id'].trim()
          ? data['id'].trim()
          : typeof data['reference'] === 'string' && data['reference'].trim()
            ? data['reference'].trim()
            : reference;
      const providerReference = rawRef.startsWith('doc:')
        ? rawRef
        : `doc:${rawRef}`;
      const rawStatus =
        typeof data['status'] === 'string'
          ? data['status'].trim().toLowerCase()
          : '';
      const rawOutcome =
        typeof data['outcome'] === 'string'
          ? data['outcome'].trim().toLowerCase()
          : typeof data['reason'] === 'string'
            ? data['reason'].trim().toLowerCase()
            : '';

      const negative = this.mapDocumentNegativeOutcome(rawStatus, rawOutcome);
      if (negative) {
        return {
          providerName: this.providerName,
          providerReference,
          faceMatchStatus: 'REJECTED',
          failureCode: negative.failureCode,
          rejectionReason: negative.rejectionReason,
          registryVerified: false,
          verificationMethod: 'document_inspection',
          summary: `Bytid international passport document face match rejected (${negative.failureCode}).`,
        };
      }

      const faceMatchObj =
        data['face_match'] && typeof data['face_match'] === 'object'
          ? (data['face_match'] as Record<string, unknown>)
          : null;
      const faceMatchLiveness =
        typeof faceMatchObj?.['liveness'] === 'string'
          ? faceMatchObj['liveness'].trim().toLowerCase()
          : '';
      const faceMatchStatusRaw =
        typeof faceMatchObj?.['status'] === 'string'
          ? faceMatchObj['status'].trim().toLowerCase()
          : '';
      const confidenceValue =
        typeof faceMatchObj?.['score'] === 'number' &&
        Number.isFinite(faceMatchObj['score'])
          ? faceMatchObj['score']
          : null;

      if (faceMatchLiveness === 'not_checked' || faceMatchLiveness === 'failed') {
        return {
          providerName: this.providerName,
          providerReference,
          faceMatchStatus: 'REJECTED',
          confidenceValue,
          failureCode: 'LIVENESS_NOT_VERIFIED_ON_FACE_MATCH',
          rejectionReason:
            'Active liveness could not be confirmed for this passport face match. Start a fresh active liveness session.',
          registryVerified: false,
          verificationMethod: 'document_inspection',
          summary: `Bytid passport document face match rejected because liveness=${faceMatchLiveness}.`,
        };
      }

      if (
        faceMatchStatusRaw === 'not_matched' ||
        faceMatchStatusRaw === 'face_mismatch'
      ) {
        return {
          providerName: this.providerName,
          providerReference,
          faceMatchStatus: 'REJECTED',
          confidenceValue,
          failureCode: 'FACE_MATCH_MISMATCH',
          rejectionReason:
            'Your live biometric session did not match the photograph on your passport biodata page.',
          registryVerified: false,
          verificationMethod: 'document_inspection',
          summary: `Bytid passport document face match did not match${confidenceValue !== null ? ` (score ${Math.round(confidenceValue)}%)` : ''}.`,
        };
      }

      if (rawStatus !== 'verified' && rawStatus !== 'passed') {
        throw new KycProviderError(
          `Bytid document face match returned an unrecognized status (${rawStatus || 'empty'}).`,
          'INVALID_PROVIDER_RESPONSE',
          502,
          true,
        );
      }

      // CRITICAL: International passport document inspection does NOT perform a global
      // government registry lookup. Route completed document + liveness checks to
      // PENDING_REVIEW so PaySplit never falsely reports registry-verified APPROVED
      // status or bypasses NGN salary-account eligibility gates.
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'PENDING_REVIEW',
        confidenceValue,
        failureCode: 'DOCUMENT_INSPECTION_ONLY_NOT_REGISTRY_VERIFIED',
        rejectionReason: null,
        registryVerified: false,
        verificationMethod: 'document_inspection',
        summary: `Bytid international passport document inspection & active liveness face match completed${confidenceValue !== null ? ` (score ${Math.round(confidenceValue)}%)` : ''}. Document inspection only — NOT global government registry-verified; routed to compliance review.`,
      };
    }

    // -----------------------------------------------------------------------
    // Branch 2: Nigerian Registry Face Match (BVN, NIN, Nigerian Passport)
    // -----------------------------------------------------------------------
    const identityNumber = input.identityNumber?.trim() ?? '';
    if (!identityNumber) {
      throw new KycProviderError(
        `A verified ${input.identityType} number is required for registry face matching.`,
        'INVALID_IDENTITY_DETAILS',
        400,
        false,
      );
    }

    const endpoint =
      input.identityType === 'BVN'
        ? '/identity/bvn/face-match'
        : input.identityType === 'NIN'
          ? '/identity/nin/face-match'
          : '/identity/passport';
    const reference =
      input.idempotencyReference?.trim() ||
      this.generateUniqueReference(
        `fm_${input.identityType.toLowerCase()}`,
        input.profileId,
      );
    const maskedIdentifier = maskIdentityNumber(identityNumber);

    const payload: Record<string, unknown> = {
      id_number: identityNumber,
      liveness_session_id: livenessSessionId,
      first_name: input.expectedFirstName.trim(),
      last_name: input.expectedLastName.trim(),
      reference,
    };
    if (input.dateOfBirth?.trim()) {
      payload['dob'] = input.dateOfBirth.trim();
    }

    const { httpStatus, body } = await this.requestBytidJson(endpoint, {
      method: 'POST',
      body: payload,
      retryUncertain: true,
    });

    const data = this.assertBytidEnvelopeSuccess(httpStatus, body);
    const providerReference =
      typeof data['id'] === 'string' && data['id'].trim()
        ? data['id'].trim()
        : typeof data['reference'] === 'string' && data['reference'].trim()
          ? data['reference'].trim()
          : reference;
    const rawStatus =
      typeof data['status'] === 'string' ? data['status'].trim().toLowerCase() : '';

    if (rawStatus === 'not_found') {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'REJECTED',
        failureCode: 'IDENTITY_NOT_FOUND',
        rejectionReason: `We could not locate your ${input.identityType} record (${maskedIdentifier}) for face matching.`,
        registryVerified: false,
        verificationMethod: 'registry_lookup',
        summary: `Bytid ${input.identityType} face match (${maskedIdentifier}) returned not_found.`,
      };
    }

    if (rawStatus === 'failed') {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'REJECTED',
        failureCode: 'IDENTITY_VERIFICATION_FAILED',
        rejectionReason: `${input.identityType} biometric face match failed at the identity registry. Please try again.`,
        registryVerified: false,
        verificationMethod: 'registry_lookup',
        summary: `Bytid ${input.identityType} face match (${maskedIdentifier}) returned failed.`,
      };
    }

    if (rawStatus !== 'verified') {
      throw new KycProviderError(
        `Bytid face match returned an unrecognized verification status (${rawStatus || 'empty'}).`,
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const fieldMatches =
      data['field_matches'] && typeof data['field_matches'] === 'object'
        ? (data['field_matches'] as Record<string, unknown>)
        : null;
    const returnedData =
      data['data'] && typeof data['data'] === 'object'
        ? (data['data'] as Record<string, unknown>)
        : null;
    const fieldEval = evaluateBytidFieldMatches({
      fieldMatches,
      expectedFirstName: input.expectedFirstName,
      expectedLastName: input.expectedLastName,
      dateOfBirth: input.dateOfBirth,
      returnedData,
    });

    if (fieldEval.outcome === 'mismatch') {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'REJECTED',
        failureCode: fieldEval.failureCode ?? 'NAME_MISMATCH',
        rejectionReason:
          fieldEval.rejectionReason ??
          'Profile identity fields did not match the government registry during face matching.',
        registryVerified: false,
        verificationMethod: 'registry_lookup',
        summary: `Bytid ${input.identityType} face match (${maskedIdentifier}) rejected due to ${fieldEval.failureCode ?? 'FIELD_MISMATCH'}.`,
      };
    }

    const faceMatchObj =
      data['face_match'] && typeof data['face_match'] === 'object'
        ? (data['face_match'] as Record<string, unknown>)
        : null;
    if (!faceMatchObj) {
      if (input.identityType === 'PASSPORT') {
        return {
          providerName: this.providerName,
          providerReference,
          faceMatchStatus: 'PENDING_REVIEW',
          failureCode: 'FACE_MATCH_UNAVAILABLE',
          registryVerified: true,
          verificationMethod: 'registry_lookup',
          summary: `Bytid Nigerian Passport (${maskedIdentifier}) registry record verified, but biometric photo match was unavailable; routed to compliance review.`,
        };
      }
      throw new KycProviderError(
        'Bytid face-match response omitted the face_match result object.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const faceMatchLiveness =
      typeof faceMatchObj['liveness'] === 'string'
        ? faceMatchObj['liveness'].trim().toLowerCase()
        : '';
    const faceMatchStatusRaw =
      typeof faceMatchObj['status'] === 'string'
        ? faceMatchObj['status'].trim().toLowerCase()
        : '';
    const confidenceValue =
      typeof faceMatchObj['score'] === 'number' &&
      Number.isFinite(faceMatchObj['score'])
        ? faceMatchObj['score']
        : null;

    // Never allow approval if liveness was not checked or failed on the face-match response
    if (faceMatchLiveness === 'not_checked' || faceMatchLiveness === 'failed') {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'REJECTED',
        confidenceValue,
        failureCode: 'LIVENESS_NOT_VERIFIED_ON_FACE_MATCH',
        rejectionReason:
          'Active liveness could not be confirmed for this face match. Please complete a fresh active liveness session.',
        summary: `Bytid ${input.identityType} face match (${maskedIdentifier}) rejected because liveness=${faceMatchLiveness}.`,
      };
    }

    if (faceMatchStatusRaw === 'not_matched') {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'REJECTED',
        confidenceValue,
        failureCode: 'FACE_MATCH_MISMATCH',
        rejectionReason: `Your live biometric session did not match the official ${input.identityType} photograph. Start a new liveness session in clear lighting and try again.`,
        summary: `Bytid ${input.identityType} face match (${maskedIdentifier}) did not match${confidenceValue !== null ? ` (score ${Math.round(confidenceValue)}%)` : ''}.`,
      };
    }

    if (faceMatchStatusRaw === 'unavailable') {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'PENDING_REVIEW',
        confidenceValue,
        failureCode: 'FACE_MATCH_UNAVAILABLE',
        summary: `Bytid ${input.identityType} face match (${maskedIdentifier}) could not be completed because the registry photograph was unavailable; queued for review.`,
      };
    }

    if (faceMatchStatusRaw !== 'matched') {
      throw new KycProviderError(
        `Bytid returned an unrecognized face_match status (${faceMatchStatusRaw || 'empty'}).`,
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const duplicateCheck =
      data['duplicate_check'] && typeof data['duplicate_check'] === 'object'
        ? (data['duplicate_check'] as Record<string, unknown>)
        : null;
    const duplicateStatus =
      typeof duplicateCheck?.['status'] === 'string'
        ? duplicateCheck['status'].trim().toLowerCase()
        : '';

    if (duplicateStatus === 'other_id' || duplicateStatus === 'flagged') {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'PENDING_REVIEW',
        confidenceValue,
        failureCode: 'DUPLICATE_BIOMETRIC_FLAGGED',
        summary: `Bytid ${input.identityType} face match (${maskedIdentifier}) flagged by duplicate_check (${duplicateStatus}); routed to manual review.`,
      };
    }

    if (fieldEval.outcome === 'review') {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'PENDING_REVIEW',
        confidenceValue,
        failureCode: fieldEval.failureCode ?? 'NAME_PARTIAL_MISMATCH',
        summary: `Bytid ${input.identityType} face match (${maskedIdentifier}) matched biometrics but routed to review due to partial name match.`,
      };
    }

    return {
      providerName: this.providerName,
      providerReference,
      faceMatchStatus: 'APPROVED',
      confidenceValue,
      summary: `Bytid ${input.identityType} active liveness & face match (${maskedIdentifier}) approved${confidenceValue !== null ? ` (score ${Math.round(confidenceValue)}%)` : ''}.`,
    };
  }

  public async getVerificationStatus(
    referenceId: string,
  ): Promise<ProviderStatusResult> {
    const poll = await this.getLivenessSessionStatus(referenceId);
    return {
      providerName: this.providerName,
      providerReference: poll.sessionId,
      livenessStatus: poll.livenessStatus,
      failureCode: poll.failureCode ?? null,
      rejectionReason: poll.rejectionReason ?? null,
      eventTimestamp: this.nowImpl(),
      summary: poll.summary,
    };
  }

  /**
   * Optional Bytid webhook signature verification:
   * - Header: `Bytid-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>`
   * - Signed payload: `${t}.${rawBody}`
   * - Enforces 5-minute replay tolerance and constant-time comparison.
   */
  public verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): WebhookSignatureResult {
    const { webhookSecret } = this.getCredentials();
    if (!webhookSecret) {
      return {
        valid: false,
        reason: 'WEBHOOK_SECRET_UNCONFIGURED',
      };
    }

    const sigHeader = extractHeader(headers, 'bytid-signature');
    if (!sigHeader) {
      return {
        valid: false,
        reason: 'MISSING_WEBHOOK_SIGNATURE',
      };
    }

    let timestampRaw: string | null = null;
    const v1Signatures: string[] = [];

    for (const part of sigHeader.split(',')) {
      const [key, ...rest] = part.trim().split('=');
      const val = rest.join('=').trim();
      if (key === 't' && val) {
        timestampRaw = val;
      } else if (key === 'v1' && val) {
        v1Signatures.push(val.toLowerCase());
      }
    }

    if (!timestampRaw || !/^\d+$/.test(timestampRaw) || v1Signatures.length === 0) {
      return {
        valid: false,
        reason: 'INVALID_WEBHOOK_SIGNATURE',
      };
    }

    const timestampSeconds = Number(timestampRaw);
    const nowSeconds = Math.floor(this.nowImpl().getTime() / 1000);
    if (
      !Number.isFinite(timestampSeconds) ||
      Math.abs(nowSeconds - timestampSeconds) > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS
    ) {
      return {
        valid: false,
        reason: 'WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE',
      };
    }

    const signedPayload = `${timestampRaw}.${rawBody.toString('utf8')}`;
    const expectedHex = crypto
      .createHmac('sha256', webhookSecret)
      .update(signedPayload, 'utf8')
      .digest('hex')
      .toLowerCase();

    const expectedBuf = Buffer.from(expectedHex, 'utf8');
    const matched = v1Signatures.some((candidate) => {
      const candidateBuf = Buffer.from(candidate, 'utf8');
      if (candidateBuf.length !== expectedBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(candidateBuf, expectedBuf);
    });

    if (!matched) {
      return {
        valid: false,
        reason: 'INVALID_WEBHOOK_SIGNATURE',
      };
    }

    return { valid: true };
  }

  public async handleVerificationWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<NormalizedWebhookEvent> {
    const verification = this.verifyWebhookSignature(rawBody, headers);
    if (!verification.valid) {
      if (verification.reason === 'WEBHOOK_SECRET_UNCONFIGURED') {
        throw new KycProviderError(
          'Bytid webhook secret (BYTID_WEBHOOK_SECRET) is not configured on this server.',
          'WEBHOOK_SECRET_UNCONFIGURED',
          503,
          false,
        );
      }
      if (verification.reason === 'MISSING_WEBHOOK_SIGNATURE') {
        throw new KycProviderError(
          'Missing Bytid-Signature webhook header.',
          'MISSING_WEBHOOK_SIGNATURE',
          401,
          false,
        );
      }
      throw new KycProviderError(
        'Invalid or expired Bytid webhook signature.',
        'INVALID_WEBHOOK_SIGNATURE',
        401,
        false,
      );
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('non-object');
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      throw new KycProviderError(
        'Bytid webhook payload is not valid JSON.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const eventType =
      extractHeader(headers, 'bytid-event') ??
      (typeof payload['event'] === 'string' ? payload['event'].trim() : 'liveness.completed');
    const providerEventId =
      extractHeader(headers, 'bytid-event-id') ??
      (typeof payload['id'] === 'string' && payload['id'].trim()
        ? payload['id'].trim()
        : crypto.createHash('sha256').update(rawBody).digest('hex'));

    const data =
      payload['data'] && typeof payload['data'] === 'object'
        ? (payload['data'] as Record<string, unknown>)
        : payload;

    const sessionId =
      typeof data['id'] === 'string' && data['id'].trim()
        ? data['id'].trim()
        : typeof data['session_id'] === 'string' && data['session_id'].trim()
          ? data['session_id'].trim()
          : '';
    if (!sessionId) {
      throw new KycProviderError(
        'Bytid webhook payload is missing session/verification identifier.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const eventTimestamp =
      parseIsoDateOrNull(payload['timestamp']) ??
      parseIsoDateOrNull(data['updated_at']) ??
      this.nowImpl();

    let livenessStatus: VerificationStatus | undefined;
    let failureCode: string | null = null;
    let rejectionReason: string | null = null;

    if (eventType.startsWith('liveness.')) {
      const poll = this.normalizeLivenessSessionData(sessionId, data);
      livenessStatus = poll.livenessStatus;
      failureCode = poll.failureCode ?? null;
      rejectionReason = poll.rejectionReason ?? null;
    }

    return {
      providerName: this.providerName,
      providerEventId,
      providerReference: sessionId,
      eventType,
      eventTimestamp,
      livenessStatus,
      failureCode,
      rejectionReason,
      sanitizedSummary: redactSensitiveText(
        `Bytid webhook ${eventType} received for ${sessionId}.`,
      ),
    };
  }
}
