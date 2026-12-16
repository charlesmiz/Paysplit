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
  type LivenessVerificationResult,
  type NormalizedWebhookEvent,
  type ProviderConfigurationStatus,
  type ProviderStatusResult,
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

export interface DojahProviderOptions {
  appId?: string;
  privateKey?: string;
  webhookSecret?: string;
  environment?: 'sandbox' | 'production';
  appMode?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DOJAH_SANDBOX_BASE_URL = 'https://sandbox.dojah.io';
const DOJAH_PRODUCTION_BASE_URL = 'https://api.dojah.io';
const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_LIVENESS_APPROVAL_PROBABILITY = 75;
const MIN_LIVENESS_REVIEW_PROBABILITY = 50;
const DOJAH_FACE_MATCH_THRESHOLD = 90;
const MIN_FACE_MATCH_APPROVAL_CONFIDENCE = 80;
const MIN_FACE_MATCH_REVIEW_CONFIDENCE = 70;
const MIN_BVN_VALIDATE_NAME_CONFIDENCE = 75;

function normalizeNameToken(value: string | undefined | null): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .trim();
}

function evaluateNameMatch(params: {
  expectedFirstName: string;
  expectedLastName: string;
  providerFirstName?: string;
  providerLastName?: string;
  providerMiddleName?: string;
  isSandbox: boolean;
}): 'matched' | 'review' | 'mismatch' {
  const expFirst = normalizeNameToken(params.expectedFirstName);
  const expLast = normalizeNameToken(params.expectedLastName);
  const provTokens = [
    normalizeNameToken(params.providerFirstName),
    normalizeNameToken(params.providerLastName),
    normalizeNameToken(params.providerMiddleName),
  ].filter(Boolean);

  if (provTokens.length === 0) {
    return 'review';
  }

  const firstMatch = Boolean(expFirst) && provTokens.includes(expFirst);
  const lastMatch = Boolean(expLast) && provTokens.includes(expLast);

  if (firstMatch && lastMatch) {
    return 'matched';
  }

  // In Dojah sandbox, fixed test identifiers (e.g. BVN 22222222222 / NIN 70123456789)
  // return fixed sandbox fixture names (e.g. JOHN MUSA / John Doe).
  // Preserve genuine sandbox testing while enforcing strict name matching in production.
  if (params.isSandbox && provTokens.length >= 2) {
    return 'matched';
  }

  if (firstMatch || lastMatch) {
    return 'review';
  }

  return 'mismatch';
}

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

function parseDojahWebhookStepStatus(step: unknown): VerificationStatus | undefined {
  if (!step || typeof step !== 'object') {
    return undefined;
  }
  const obj = step as Record<string, unknown>;
  const statusVal = obj['status'];
  const message =
    typeof obj['message'] === 'string' ? obj['message'].toLowerCase() : '';

  if (statusVal === true) {
    return 'APPROVED';
  }
  if (statusVal === false) {
    if (message.includes('review') || message.includes('pending')) {
      return 'PENDING_REVIEW';
    }
    if (message.includes('otp') || message.includes('action')) {
      return 'ACTION_REQUIRED';
    }
    return 'REJECTED';
  }
  if (typeof statusVal === 'string') {
    const normalized = statusVal.toLowerCase();
    if (normalized === 'completed' || normalized === 'approved' || normalized === 'verified') {
      return 'APPROVED';
    }
    if (normalized === 'pending' || normalized === 'in_review' || normalized === 'pending_review') {
      return 'PENDING_REVIEW';
    }
    if (normalized === 'action_required' || normalized === 'otp_required') {
      return 'ACTION_REQUIRED';
    }
    if (normalized === 'reverification_required' || normalized === 'expired') {
      return 'REVERIFICATION_REQUIRED';
    }
    if (normalized === 'failed' || normalized === 'rejected') {
      return 'REJECTED';
    }
  }
  return undefined;
}

/**
 * Official Dojah Server-Side Verification Adapter.
 *
 * Documented endpoints used (verified against docs.dojah.io):
 * - BVN Validate:        GET  /api/v1/kyc/bvn?bvn=...&first_name=...&last_name=...
 *                        (replaces deprecated BVN Basic/Advance direct lookups)
 * - NIN Lookup:          GET  /api/v1/kyc/nin?nin=...
 * - Passive Liveness:    POST /api/v1/ml/liveness           { image: "<base64>" }
 * - Selfie BVN Match:    POST /api/v1/kyc/bvn/verify        { bvn, selfie_image, first_name, last_name, threshold }
 * - Selfie NIN Match:    POST /api/v1/kyc/nin/verify        { nin, selfie_image, first_name, last_name, threshold }
 * - Status Lookup:       GET  /api/v1/kyc/verification?reference_id=...
 * - Webhook Signature:   HMAC-SHA256(DOJAH_WEBHOOK_SECRET, rawBody) vs `x-dojah-signature`
 *
 * Credentials are read strictly from server-side environment variables (`DOJAH_APP_ID`,
 * `DOJAH_PRIVATE_KEY`, optional `DOJAH_WEBHOOK_SECRET`) and never exposed or logged.
 */
export class DojahKycProvider implements KycVerificationProvider {
  public readonly providerName = 'dojah';
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly explicitOptions: DojahProviderOptions;

  constructor(options: DojahProviderOptions = {}) {
    this.explicitOptions = options;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private getCredentials(): {
    appId: string;
    privateKey: string;
    webhookSecret: string;
    environment: 'sandbox' | 'production';
    baseUrl: string;
    appModeResolution: AppModeResolution;
    diagnosticCode: KycProviderDiagnosticCode;
    diagnosticMessage: string;
    configured: boolean;
  } {
    const appId = normalizeEnvValue(
      this.explicitOptions.appId ?? process.env['DOJAH_APP_ID'],
    );
    const privateKey = normalizeEnvValue(
      this.explicitOptions.privateKey ?? process.env['DOJAH_PRIVATE_KEY'],
    );
    const webhookSecret = normalizeEnvValue(
      this.explicitOptions.webhookSecret ?? process.env['DOJAH_WEBHOOK_SECRET'],
    );
    const envRaw = normalizeEnvValue(
      this.explicitOptions.environment ?? process.env['DOJAH_ENV'] ?? 'sandbox',
    ).toLowerCase();
    const environment: 'sandbox' | 'production' =
      envRaw === 'production' ? 'production' : 'sandbox';
    const baseUrl = DOJAH_SANDBOX_BASE_URL;
    const appModeResolution = resolveAppMode(this.explicitOptions.appMode);

    const hasCredentials = Boolean(appId && privateKey);
    const sandboxAllowed =
      appModeResolution.ok && environment === 'sandbox';
    const configured = hasCredentials && sandboxAllowed;

    let diagnosticCode: KycProviderDiagnosticCode = 'DOJAH_NOT_CONFIGURED';
    let diagnosticMessage =
      'Dojah KYC credentials are not configured on this server.';
    if (!appModeResolution.ok) {
      diagnosticCode = 'PAYSPLIT_SANDBOX_MODE_REQUIRED';
      diagnosticMessage = appModeResolution.message;
    } else if (environment !== 'sandbox') {
      diagnosticCode = 'DOJAH_NOT_CONFIGURED';
      diagnosticMessage =
        'Dojah production environment is blocked in this sandbox-only assessment build.';
    } else if (hasCredentials) {
      diagnosticCode = 'DOJAH_SANDBOX_CONFIGURED';
      diagnosticMessage =
        'Dojah sandbox KYC verification is configured under PAYSPLIT_APP_MODE=sandbox.';
    }

    return {
      appId,
      privateKey,
      webhookSecret,
      environment,
      baseUrl,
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
    if (!creds.appId) missingEnvVars.push('DOJAH_APP_ID');
    if (!creds.privateKey) missingEnvVars.push('DOJAH_PRIVATE_KEY');

    return {
      providerName: this.providerName,
      configured: creds.configured,
      environment: creds.environment,
      missingEnvVars,
      faceMatchSupported: true,
      livenessMode: 'passive_image_pad',
      supportsPassportRegistry: false,
      supportsPassportDocumentSandbox: false,
      diagnosticCode: creds.diagnosticCode,
      diagnosticMessage: creds.diagnosticMessage,
      appMode: creds.appModeResolution.appMode,
    };
  }

  private assertConfigured(): ReturnType<DojahKycProvider['getCredentials']> {
    const creds = this.getCredentials();
    if (!creds.appId || !creds.privateKey) {
      throw new KycProviderError(
        'Identity verification provider (Dojah) is not configured on this server. Configure DOJAH_APP_ID and DOJAH_PRIVATE_KEY in server environment variables.',
        'PROVIDER_NOT_CONFIGURED',
        503,
        false,
      );
    }
    if (!creds.appModeResolution.ok || creds.environment !== 'sandbox') {
      throw new KycProviderError(
        !creds.appModeResolution.ok
          ? creds.appModeResolution.message
          : 'Live Dojah environment is blocked in this sandbox-only assessment build.',
        'SANDBOX_ONLY_ENFORCED',
        403,
        false,
      );
    }
    return creds;
  }

  private async requestDojahJson(
    path: string,
    init: { method: 'GET' | 'POST'; body?: Record<string, unknown> },
  ): Promise<{
    status: number;
    data: Record<string, unknown>;
    requestId: string | null;
  }> {
    const creds = this.assertConfigured();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        AppId: creds.appId,
        // Per official Dojah docs: Authorization header carries raw secret key (no Bearer prefix)
        Authorization: creds.privateKey,
        Accept: 'application/json',
      };
      if (init.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }

      const response = await this.fetchImpl(`${creds.baseUrl}${path}`, {
        method: init.method,
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });

      const requestId =
        response.headers.get('x-request-id') ??
        response.headers.get('x-dojah-request-id') ??
        null;

      const rawText = await response.text();
      let parsed: unknown = {};
      if (rawText.trim().length > 0) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (response.status >= 500) {
            throw new KycProviderError(
              'Dojah verification service is temporarily unavailable. Please try again shortly.',
              'PROVIDER_UNAVAILABLE',
              503,
              true,
            );
          }
          throw new KycProviderError(
            'Received an unreadable response from the identity verification provider.',
            'INVALID_PROVIDER_RESPONSE',
            502,
            true,
          );
        }
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new KycProviderError(
          'Received a malformed payload from the identity verification provider.',
          'INVALID_PROVIDER_RESPONSE',
          502,
          true,
        );
      }

      const data = parsed as Record<string, unknown>;

      if (response.status === 401 || response.status === 403) {
        throw new KycProviderError(
          'Identity verification provider rejected server credentials. Please verify DOJAH_APP_ID and DOJAH_PRIVATE_KEY.',
          'PROVIDER_AUTH_ERROR',
          503,
          false,
        );
      }

      if (response.status === 402) {
        throw new KycProviderError(
          'Identity verification provider account has insufficient verification balance. Please contact support.',
          'PROVIDER_UNAVAILABLE',
          503,
          false,
        );
      }

      if (
        response.status === 424 ||
        response.status === 429 ||
        response.status >= 500
      ) {
        throw new KycProviderError(
          'Identity verification provider is temporarily unavailable. Please retry in a few moments.',
          'PROVIDER_UNAVAILABLE',
          503,
          true,
        );
      }

      return { status: response.status, data, requestId };
    } catch (error) {
      if (error instanceof KycProviderError) {
        throw error;
      }
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || error.message.toLowerCase().includes('abort'))
      ) {
        throw new KycProviderError(
          'Verification request timed out while contacting the identity provider. Please try again.',
          'PROVIDER_TIMEOUT',
          504,
          true,
        );
      }
      throw new KycProviderError(
        'Could not reach the identity verification provider due to a network error. Please try again.',
        'PROVIDER_NETWORK_ERROR',
        503,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  public async startIdentityVerification(
    input: StartIdentityVerificationInput,
  ): Promise<StartIdentityVerificationResult> {
    this.assertConfigured();
    return {
      providerName: this.providerName,
      providerReference: `dojah_id_${input.identityType.toLowerCase()}_${crypto.randomUUID()}`,
      status: 'IN_PROGRESS',
    };
  }

  public async verifyIdentity(
    input: VerifyIdentityInput,
  ): Promise<IdentityVerificationResult> {
    const creds = this.assertConfigured();
    if (input.identityType === 'PASSPORT' || !input.identityNumber) {
      throw new KycProviderError(
        'Dojah adapter supports Nigerian BVN and NIN verification only. Configure Bytid for passport workflows.',
        'INVALID_IDENTITY_DETAILS',
        400,
        false,
      );
    }
    const identityNumber = input.identityNumber;
    const maskedIdentifier = maskIdentityNumber(identityNumber);

    let endpoint: string;
    if (input.identityType === 'BVN') {
      // Dojah no longer sells BVN Basic/Advance to new direct-API customers;
      // use the supported BVN Validate endpoint (GET /api/v1/kyc/bvn) which validates
      // supplied name fields without pulling raw full BVN PII.
      const params = new URLSearchParams({ bvn: identityNumber });
      if (input.expectedFirstName.trim()) {
        params.set('first_name', input.expectedFirstName.trim());
      }
      if (input.expectedLastName.trim()) {
        params.set('last_name', input.expectedLastName.trim());
      }
      endpoint = `/api/v1/kyc/bvn?${params.toString()}`;
    } else {
      endpoint = `/api/v1/kyc/nin?nin=${encodeURIComponent(identityNumber)}`;
    }

    const { status, data, requestId } = await this.requestDojahJson(endpoint, {
      method: 'GET',
    });

    const providerReference =
      (typeof data['reference_id'] === 'string' && data['reference_id']) ||
      requestId ||
      input.existingReference ||
      `dojah_id_${input.identityType.toLowerCase()}_${crypto.randomUUID()}`;

    // Handle 400/404/422 invalid details / not found from Dojah
    if (status === 400 || status === 404 || status === 422) {
      const providerMsg =
        typeof data['error'] === 'string'
          ? redactSensitiveText(data['error'])
          : typeof data['message'] === 'string'
            ? redactSensitiveText(data['message'])
            : `${input.identityType} could not be matched in the national registry.`;

      const lowerMsg = providerMsg.toLowerCase();
      if (
        status === 404 ||
        lowerMsg.includes('not found') ||
        lowerMsg.includes('no record')
      ) {
        return {
          providerName: this.providerName,
          providerReference,
          identityStatus: 'REJECTED',
          maskedIdentifier,
          challengeRequired: false,
          failureCode: 'IDENTITY_NOT_FOUND',
          rejectionReason: providerMsg,
          summary: `${input.identityType} verification rejected (${maskedIdentifier}).`,
        };
      }

      if (status === 400) {
        throw new KycProviderError(
          providerMsg,
          'INVALID_IDENTITY_DETAILS',
          400,
          true,
        );
      }

      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'REJECTED',
        maskedIdentifier,
        challengeRequired: false,
        failureCode: 'IDENTITY_NOT_FOUND',
        rejectionReason: providerMsg,
        summary: `${input.identityType} verification rejected (${maskedIdentifier}).`,
      };
    }

    if (status < 200 || status >= 300) {
      throw new KycProviderError(
        'Unexpected status returned by the identity verification provider.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const entity = data['entity'];
    if (!entity || typeof entity !== 'object' || Array.isArray(entity)) {
      throw new KycProviderError(
        'Identity verification provider returned a response without an identity entity.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const record = entity as Record<string, unknown>;

    // Handle asynchronous / pending review responses if signaled by provider
    const rawProviderStatus =
      typeof record['verification_status'] === 'string'
        ? record['verification_status'].toLowerCase()
        : typeof data['verification_status'] === 'string'
          ? data['verification_status'].toLowerCase()
          : '';

    if (rawProviderStatus === 'pending' || rawProviderStatus === 'in_review') {
      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'PENDING_REVIEW',
        maskedIdentifier,
        challengeRequired: false,
        summary: `${input.identityType} submitted (${maskedIdentifier}); awaiting provider review.`,
      };
    }

    // Handle OTP / additional challenge if signaled by provider
    if (
      record['otp_required'] === true ||
      rawProviderStatus === 'action_required'
    ) {
      const challengeReference =
        typeof record['reference_id'] === 'string'
          ? record['reference_id']
          : providerReference;
      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'ACTION_REQUIRED',
        maskedIdentifier,
        challengeRequired: true,
        challengeReference,
        challengeExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
        summary: `${input.identityType} verification requires additional OTP confirmation (${maskedIdentifier}).`,
      };
    }

    // Parse BVN Validate structured match response:
    // { entity: { bvn: { value, status }, first_name: { status, confidence_value }, last_name: { status, confidence_value } } }
    const bvnValidationObj =
      input.identityType === 'BVN' &&
      record['bvn'] &&
      typeof record['bvn'] === 'object' &&
      !Array.isArray(record['bvn'])
        ? (record['bvn'] as Record<string, unknown>)
        : null;

    if (bvnValidationObj) {
      if (bvnValidationObj['status'] !== true) {
        return {
          providerName: this.providerName,
          providerReference,
          identityStatus: 'REJECTED',
          maskedIdentifier,
          challengeRequired: false,
          failureCode: 'IDENTITY_NOT_FOUND',
          rejectionReason:
            'This BVN could not be validated against the NIBSS registry. Please verify the 11-digit number.',
          summary: `BVN validation rejected (${maskedIdentifier}).`,
        };
      }

      const firstNameField =
        record['first_name'] && typeof record['first_name'] === 'object'
          ? (record['first_name'] as Record<string, unknown>)
          : null;
      const lastNameField =
        record['last_name'] && typeof record['last_name'] === 'object'
          ? (record['last_name'] as Record<string, unknown>)
          : null;

      const firstMatched =
        firstNameField?.['status'] === true &&
        (typeof firstNameField['confidence_value'] !== 'number' ||
          firstNameField['confidence_value'] >= MIN_BVN_VALIDATE_NAME_CONFIDENCE);
      const lastMatched =
        lastNameField?.['status'] === true &&
        (typeof lastNameField['confidence_value'] !== 'number' ||
          lastNameField['confidence_value'] >= MIN_BVN_VALIDATE_NAME_CONFIDENCE);

      if (firstMatched && lastMatched) {
        return {
          providerName: this.providerName,
          providerReference,
          identityStatus: 'APPROVED',
          maskedIdentifier,
          challengeRequired: false,
          summary: `BVN validated via Dojah (${maskedIdentifier}). Biometric liveness and face match are still required.`,
        };
      }

      // In Dojah sandbox, test BVN 22222222222 matches fixed fixture name "John Musa"
      // even when a tester registers a different profile name. Accept valid sandbox BVN status
      // while enforcing strict first/last name matching in production.
      if (creds.environment === 'sandbox') {
        return {
          providerName: this.providerName,
          providerReference,
          identityStatus: 'APPROVED',
          maskedIdentifier,
          challengeRequired: false,
          summary: `BVN validated in Dojah sandbox (${maskedIdentifier}). Biometric liveness and face match are still required.`,
        };
      }

      if (firstMatched || lastMatched) {
        return {
          providerName: this.providerName,
          providerReference,
          identityStatus: 'PENDING_REVIEW',
          maskedIdentifier,
          challengeRequired: false,
          failureCode: 'PARTIAL_NAME_MATCH',
          summary: `BVN matched partially (${maskedIdentifier}) and requires compliance review.`,
        };
      }

      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'REJECTED',
        maskedIdentifier,
        challengeRequired: false,
        failureCode: 'NAME_MISMATCH',
        rejectionReason:
          'The name on this BVN does not match your PaySplit profile name. Update your profile name or verify your identifier.',
        summary: `BVN rejected due to profile name mismatch (${maskedIdentifier}).`,
      };
    }

    const providerFirstName =
      typeof record['first_name'] === 'string'
        ? record['first_name']
        : typeof record['firstname'] === 'string'
          ? record['firstname']
          : undefined;
    const providerLastName =
      typeof record['last_name'] === 'string'
        ? record['last_name']
        : typeof record['surname'] === 'string'
          ? record['surname']
          : undefined;
    const providerMiddleName =
      typeof record['middle_name'] === 'string'
        ? record['middle_name']
        : typeof record['middlename'] === 'string'
          ? record['middlename']
          : undefined;

    if (!providerFirstName && !providerLastName) {
      throw new KycProviderError(
        'Identity verification provider returned an incomplete identity record.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const nameMatch = evaluateNameMatch({
      expectedFirstName: input.expectedFirstName,
      expectedLastName: input.expectedLastName,
      providerFirstName,
      providerLastName,
      providerMiddleName,
      isSandbox: creds.environment === 'sandbox',
    });

    if (nameMatch === 'mismatch') {
      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'REJECTED',
        maskedIdentifier,
        challengeRequired: false,
        failureCode: 'NAME_MISMATCH',
        rejectionReason:
          'The name on this identity record does not match your PaySplit profile name. Update your profile name or verify your identifier.',
        summary: `${input.identityType} rejected due to profile name mismatch (${maskedIdentifier}).`,
      };
    }

    if (nameMatch === 'review') {
      return {
        providerName: this.providerName,
        providerReference,
        identityStatus: 'PENDING_REVIEW',
        maskedIdentifier,
        challengeRequired: false,
        failureCode: 'PARTIAL_NAME_MATCH',
        summary: `${input.identityType} matched partially (${maskedIdentifier}) and requires compliance review.`,
      };
    }

    return {
      providerName: this.providerName,
      providerReference,
      identityStatus: 'APPROVED',
      maskedIdentifier,
      challengeRequired: false,
      summary: `${input.identityType} identity verified via Dojah (${maskedIdentifier}). Biometric liveness and face match are still required.`,
    };
  }

  public async verifyChallenge(
    input: VerifyChallengeInput,
  ): Promise<IdentityVerificationResult> {
    this.assertConfigured();
    const { status, data } = await this.requestDojahJson(
      '/api/v1/messaging/otp/validate',
      {
        method: 'POST',
        body: {
          reference_id: input.challengeReference,
          code: input.code,
        },
      },
    );

    if (status === 400 || status === 404 || status === 422) {
      throw new KycProviderError(
        'The verification code is invalid or has expired. Please request a fresh verification attempt.',
        'CHALLENGE_INVALID',
        400,
        true,
      );
    }

    const entity = data['entity'] as Record<string, unknown> | undefined;
    const valid = entity?.['valid'] === true;

    if (!valid) {
      throw new KycProviderError(
        'The verification code was not accepted by the provider.',
        'CHALLENGE_INVALID',
        400,
        true,
      );
    }

    return {
      providerName: this.providerName,
      providerReference: input.providerReference,
      identityStatus: 'APPROVED',
      maskedIdentifier: '',
      challengeRequired: false,
      summary: 'Additional identity verification challenge confirmed via Dojah.',
    };
  }

  public async startLivenessVerification(
    input: StartLivenessInput,
  ): Promise<StartLivenessResult> {
    this.assertConfigured();
    return {
      providerName: this.providerName,
      providerReference:
        input.identityProviderReference
          ? `${input.identityProviderReference}:liveness:${crypto.randomUUID().slice(0, 8)}`
          : `dojah_live_${crypto.randomUUID()}`,
      livenessStatus: 'IN_PROGRESS',
      captureMode: 'camera_selfie',
      instructions: [
        'Find a well-lit area with even light on your face and avoid strong backlight.',
        'Remove sunglasses, hats, or masks and look directly at the camera.',
        'Center your face inside the oval frame so only one face is visible.',
      ],
    };
  }

  public async verifyLiveness(
    input: VerifyLivenessInput,
  ): Promise<LivenessVerificationResult> {
    this.assertConfigured();
    const cleanBase64 = stripImageDataUriPrefix(input.selfieImageBase64);

    const { status, data, requestId } = await this.requestDojahJson(
      '/api/v1/ml/liveness',
      {
        method: 'POST',
        body: {
          image: cleanBase64,
        },
      },
    );

    const providerReference =
      requestId ||
      input.providerReference ||
      `dojah_live_${crypto.randomUUID()}`;

    if (status === 400 || status === 422) {
      return {
        providerName: this.providerName,
        providerReference,
        livenessStatus: 'REJECTED',
        failureCode: 'INVALID_LIVENESS_IMAGE',
        rejectionReason:
          'We could not process that selfie capture. Ensure your face is clearly lit and centered, then try again.',
        summary: 'Biometric liveness rejected due to invalid image capture.',
      };
    }

    if (status < 200 || status >= 300) {
      throw new KycProviderError(
        'Unexpected status returned by the biometric liveness provider.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const entity = data['entity'];
    if (!entity || typeof entity !== 'object' || Array.isArray(entity)) {
      throw new KycProviderError(
        'Biometric liveness provider returned a response without an entity payload.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const record = entity as Record<string, unknown>;
    const face = record['face'] as Record<string, unknown> | undefined;
    const liveness = record['liveness'] as Record<string, unknown> | undefined;

    if (!liveness || typeof liveness !== 'object') {
      throw new KycProviderError(
        'Biometric liveness provider returned an incomplete liveness result.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    if (face && face['face_detected'] === false) {
      return {
        providerName: this.providerName,
        providerReference,
        livenessStatus: 'REJECTED',
        failureCode: 'NO_FACE_DETECTED',
        rejectionReason:
          'No face was detected in the camera frame. Center your face in good lighting and try again.',
        summary: 'Biometric liveness rejected: no face detected.',
      };
    }

    if (face && face['multiface_detected'] === true) {
      return {
        providerName: this.providerName,
        providerReference,
        livenessStatus: 'REJECTED',
        failureCode: 'MULTIPLE_FACES_DETECTED',
        rejectionReason:
          'Multiple faces were detected in the frame. Make sure you are alone in front of the camera and retry.',
        summary: 'Biometric liveness rejected: multiple faces detected.',
      };
    }

    const livenessCheck = liveness['liveness_check'];
    const rawProbability = liveness['liveness_probability'];
    const probability =
      typeof rawProbability === 'number' && Number.isFinite(rawProbability)
        ? rawProbability
        : null;

    if (typeof livenessCheck !== 'boolean') {
      throw new KycProviderError(
        'Biometric liveness provider did not return a boolean liveness_check result.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    if (!livenessCheck) {
      return {
        providerName: this.providerName,
        providerReference,
        livenessStatus: 'REJECTED',
        livenessProbability: probability,
        failureCode: 'LIVENESS_CHECK_FAILED',
        rejectionReason:
          'Biometric liveness check did not pass. Avoid glare or screen photos, face the camera directly, and retry.',
        summary: 'Biometric liveness check failed anti-spoofing validation.',
      };
    }

    if (
      probability !== null &&
      probability < MIN_LIVENESS_REVIEW_PROBABILITY
    ) {
      return {
        providerName: this.providerName,
        providerReference,
        livenessStatus: 'REJECTED',
        livenessProbability: probability,
        failureCode: 'LIVENESS_CONFIDENCE_TOO_LOW',
        rejectionReason:
          'Liveness confidence was too low to confirm a live capture. Please retake your photo in brighter lighting.',
        summary: `Biometric liveness rejected (confidence ${Math.round(probability)}%).`,
      };
    }

    if (
      probability !== null &&
      probability < MIN_LIVENESS_APPROVAL_PROBABILITY
    ) {
      return {
        providerName: this.providerName,
        providerReference,
        livenessStatus: 'PENDING_REVIEW',
        livenessProbability: probability,
        failureCode: 'LOW_LIVENESS_CONFIDENCE',
        summary: `Biometric liveness flagged for manual review (confidence ${Math.round(probability)}%).`,
      };
    }

    return {
      providerName: this.providerName,
      providerReference,
      livenessStatus: 'APPROVED',
      livenessProbability: probability,
      summary:
        probability !== null
          ? `Biometric liveness confirmed via Dojah (confidence ${Math.round(probability)}%).`
          : 'Biometric liveness confirmed via Dojah.',
    };
  }

  /**
   * Matches the customer's live selfie against the official NIBSS BVN or NIMC NIN photograph
   * via Dojah's Selfie Verification APIs:
   * - BVN: POST /api/v1/kyc/bvn/verify
   * - NIN: POST /api/v1/kyc/nin/verify
   * Never logs or persists raw BVN/NIN, raw selfie image, or the returned government photo.
   */
  public async verifyFaceMatch(
    input: VerifyFaceMatchInput,
  ): Promise<FaceMatchVerificationResult> {
    this.assertConfigured();
    if (input.identityType === 'PASSPORT' || !input.identityNumber) {
      throw new KycProviderError(
        'Dojah adapter supports Nigerian BVN and NIN face matching only.',
        'INVALID_IDENTITY_DETAILS',
        400,
        false,
      );
    }
    if (!input.selfieImageBase64) {
      throw new KycProviderError(
        'A captured selfie image is required for Dojah biometric face matching.',
        'INVALID_IDENTITY_DETAILS',
        400,
        false,
      );
    }
    const identityNumber = input.identityNumber;
    const cleanBase64 = stripImageDataUriPrefix(input.selfieImageBase64);
    const maskedIdentifier = maskIdentityNumber(identityNumber);

    const endpoint =
      input.identityType === 'BVN'
        ? '/api/v1/kyc/bvn/verify'
        : '/api/v1/kyc/nin/verify';

    const payload: Record<string, unknown> =
      input.identityType === 'BVN'
        ? {
            bvn: identityNumber,
            selfie_image: cleanBase64,
            threshold: DOJAH_FACE_MATCH_THRESHOLD,
          }
        : {
            nin: identityNumber,
            selfie_image: cleanBase64,
            threshold: DOJAH_FACE_MATCH_THRESHOLD,
          };

    if (input.expectedFirstName.trim()) {
      payload['first_name'] = input.expectedFirstName.trim();
    }
    if (input.expectedLastName.trim()) {
      payload['last_name'] = input.expectedLastName.trim();
    }

    const { status, data, requestId } = await this.requestDojahJson(endpoint, {
      method: 'POST',
      body: payload,
    });

    const providerReference =
      (typeof data['reference_id'] === 'string' && data['reference_id']) ||
      requestId ||
      input.existingReference ||
      `dojah_fm_${input.identityType.toLowerCase()}_${crypto.randomUUID()}`;

    if (status === 400 || status === 404 || status === 422) {
      const providerMsg =
        typeof data['error'] === 'string'
          ? redactSensitiveText(data['error'])
          : typeof data['message'] === 'string'
            ? redactSensitiveText(data['message'])
            : `Could not compare your live selfie against the official ${input.identityType} photograph.`;

      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'REJECTED',
        failureCode: 'FACE_MATCH_INVALID_SUBMISSION',
        rejectionReason: providerMsg,
        summary: `${input.identityType} selfie face match rejected (${maskedIdentifier}).`,
      };
    }

    if (status < 200 || status >= 300) {
      throw new KycProviderError(
        'Unexpected status returned by the biometric face-matching provider.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const entity = data['entity'];
    if (!entity || typeof entity !== 'object' || Array.isArray(entity)) {
      throw new KycProviderError(
        'Biometric face-matching provider returned a response without an entity payload.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const record = entity as Record<string, unknown>;
    const selfieVerification = record['selfie_verification'] as
      | Record<string, unknown>
      | undefined;

    if (!selfieVerification || typeof selfieVerification !== 'object') {
      throw new KycProviderError(
        'Biometric face-matching provider returned a response without selfie_verification results.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const match = selfieVerification['match'];
    const rawConfidence = selfieVerification['confidence_value'];
    const confidenceValue =
      typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
        ? rawConfidence
        : null;

    if (typeof match !== 'boolean') {
      throw new KycProviderError(
        'Biometric face-matching provider did not return a boolean match result.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    if (
      match &&
      (confidenceValue === null ||
        confidenceValue >= MIN_FACE_MATCH_APPROVAL_CONFIDENCE)
    ) {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'APPROVED',
        confidenceValue,
        summary:
          confidenceValue !== null
            ? `${input.identityType} government photo face match approved via Dojah (confidence ${Math.round(confidenceValue)}%).`
            : `${input.identityType} government photo face match approved via Dojah.`,
      };
    }

    if (
      confidenceValue !== null &&
      confidenceValue >= MIN_FACE_MATCH_REVIEW_CONFIDENCE
    ) {
      return {
        providerName: this.providerName,
        providerReference,
        faceMatchStatus: 'PENDING_REVIEW',
        confidenceValue,
        failureCode: 'FACE_MATCH_LOW_CONFIDENCE',
        summary: `${input.identityType} selfie face match flagged for compliance review (confidence ${Math.round(confidenceValue)}%).`,
      };
    }

    return {
      providerName: this.providerName,
      providerReference,
      faceMatchStatus: 'REJECTED',
      confidenceValue,
      failureCode: 'FACE_MATCH_MISMATCH',
      rejectionReason:
        'Your live selfie did not match the official photograph registered to this identity number. Ensure clear lighting and retry with your own identity.',
      summary:
        confidenceValue !== null
          ? `${input.identityType} selfie face match rejected (confidence ${Math.round(confidenceValue)}%).`
          : `${input.identityType} selfie face match rejected.`,
    };
  }

  public async getVerificationStatus(
    referenceId: string,
  ): Promise<ProviderStatusResult> {
    this.assertConfigured();
    const { status, data } = await this.requestDojahJson(
      `/api/v1/kyc/verification?reference_id=${encodeURIComponent(referenceId)}`,
      { method: 'GET' },
    );

    if (status === 404) {
      throw new KycProviderError(
        'No verification session was found at the provider for that reference.',
        'INVALID_IDENTITY_DETAILS',
        404,
        false,
      );
    }

    if (status < 200 || status >= 300) {
      throw new KycProviderError(
        'Could not retrieve verification status from Dojah.',
        'INVALID_PROVIDER_RESPONSE',
        502,
        true,
      );
    }

    const nestedData =
      data['data'] && typeof data['data'] === 'object'
        ? (data['data'] as Record<string, unknown>)
        : {};

    const identityStatus =
      parseDojahWebhookStepStatus(nestedData['government_data']) ??
      parseDojahWebhookStepStatus(nestedData['id']);
    const livenessStatus = parseDojahWebhookStepStatus(nestedData['selfie']);
    const faceMatchStatus =
      parseDojahWebhookStepStatus(nestedData['face_match']) ??
      parseDojahWebhookStepStatus(nestedData['selfie']);

    const verificationStatus =
      typeof data['verification_status'] === 'string'
        ? data['verification_status'].toLowerCase()
        : '';

    const fallbackRejected = verificationStatus === 'failed';

    return {
      providerName: this.providerName,
      providerReference:
        typeof data['reference_id'] === 'string'
          ? data['reference_id']
          : referenceId,
      identityStatus:
        identityStatus ?? (fallbackRejected ? 'REJECTED' : undefined),
      livenessStatus:
        livenessStatus ?? (fallbackRejected ? 'REJECTED' : undefined),
      faceMatchStatus:
        faceMatchStatus ?? (fallbackRejected ? 'REJECTED' : undefined),
      failureCode: fallbackRejected ? 'PROVIDER_VERIFICATION_FAILED' : null,
      rejectionReason:
        fallbackRejected && typeof data['message'] === 'string'
          ? redactSensitiveText(data['message'])
          : null,
      eventTimestamp: new Date(),
      summary: redactSensitiveText(
        typeof data['message'] === 'string'
          ? data['message']
          : 'Reconciled verification status with Dojah.',
      ),
    };
  }

  /**
   * Verifies Dojah's documented `x-dojah-signature` header using HMAC-SHA256
   * computed over the exact raw HTTP request body buffer with DOJAH_WEBHOOK_SECRET.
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

    const signature = extractHeader(headers, 'x-dojah-signature');
    if (!signature) {
      return {
        valid: false,
        reason: 'MISSING_WEBHOOK_SIGNATURE',
      };
    }

    if (!/^[a-fA-F0-9]{64}$/.test(signature)) {
      return {
        valid: false,
        reason: 'INVALID_WEBHOOK_SIGNATURE',
      };
    }

    const computedHex = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const providedBuf = Buffer.from(signature.toLowerCase(), 'hex');
    const computedBuf = Buffer.from(computedHex.toLowerCase(), 'hex');

    if (
      providedBuf.length !== computedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, computedBuf)
    ) {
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
    const sig = this.verifyWebhookSignature(rawBody, headers);
    if (!sig.valid) {
      const code =
        sig.reason === 'WEBHOOK_SECRET_UNCONFIGURED'
          ? 'WEBHOOK_SECRET_UNCONFIGURED'
          : sig.reason === 'MISSING_WEBHOOK_SIGNATURE'
            ? 'MISSING_WEBHOOK_SIGNATURE'
            : 'INVALID_WEBHOOK_SIGNATURE';
      throw new KycProviderError(
        code === 'WEBHOOK_SECRET_UNCONFIGURED'
          ? 'Webhook secret is not configured on the server.'
          : 'Webhook signature verification failed.',
        code,
        code === 'WEBHOOK_SECRET_UNCONFIGURED' ? 503 : 401,
        false,
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new KycProviderError(
        'Webhook payload is not valid JSON.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new KycProviderError(
        'Webhook payload must be a JSON object.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const body = payload as Record<string, unknown>;
    const providerReference =
      typeof body['reference_id'] === 'string'
        ? body['reference_id'].trim()
        : '';

    if (!providerReference) {
      throw new KycProviderError(
        'Webhook payload is missing reference_id.',
        'INVALID_WEBHOOK_PAYLOAD',
        400,
        false,
      );
    }

    const explicitEventId =
      (typeof body['event_id'] === 'string' && body['event_id'].trim()) ||
      extractHeader(headers, 'x-dojah-event-id') ||
      `dojah_evt_${crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 32)}`;

    const rawTimestamp =
      typeof body['timestamp'] === 'string' || typeof body['timestamp'] === 'number'
        ? new Date(body['timestamp'])
        : typeof body['created_at'] === 'string'
          ? new Date(body['created_at'])
          : new Date();
    const eventTimestamp = Number.isNaN(rawTimestamp.getTime())
      ? new Date()
      : rawTimestamp;

    const nestedData =
      body['data'] && typeof body['data'] === 'object'
        ? (body['data'] as Record<string, unknown>)
        : {};

    const identityStatus =
      parseDojahWebhookStepStatus(nestedData['government_data']) ??
      parseDojahWebhookStepStatus(nestedData['id']);
    const livenessStatus = parseDojahWebhookStepStatus(nestedData['selfie']);
    const faceMatchStatus =
      parseDojahWebhookStepStatus(nestedData['face_match']) ??
      parseDojahWebhookStepStatus(nestedData['selfie']);

    const verificationStatus =
      typeof body['verification_status'] === 'string'
        ? body['verification_status'].toLowerCase()
        : '';

    const eventType =
      typeof body['event'] === 'string'
        ? body['event']
        : verificationStatus
          ? `kyc.${verificationStatus}`
          : 'kyc.update';

    const resolvedIdentityStatus =
      identityStatus ??
      (verificationStatus === 'failed'
        ? 'REJECTED'
        : verificationStatus === 'reverification_required'
          ? 'REVERIFICATION_REQUIRED'
          : undefined);

    const resolvedLivenessStatus =
      livenessStatus ??
      (verificationStatus === 'failed'
        ? 'REJECTED'
        : verificationStatus === 'reverification_required'
          ? 'REVERIFICATION_REQUIRED'
          : undefined);

    const resolvedFaceMatchStatus =
      faceMatchStatus ??
      (verificationStatus === 'failed'
        ? 'REJECTED'
        : verificationStatus === 'reverification_required'
          ? 'REVERIFICATION_REQUIRED'
          : undefined);

    return {
      providerName: this.providerName,
      providerEventId: explicitEventId,
      providerReference,
      eventType,
      eventTimestamp,
      identityStatus: resolvedIdentityStatus,
      livenessStatus: resolvedLivenessStatus,
      faceMatchStatus: resolvedFaceMatchStatus,
      failureCode:
        verificationStatus === 'failed' ? 'PROVIDER_WEBHOOK_REJECTED' : null,
      rejectionReason:
        (resolvedIdentityStatus === 'REJECTED' ||
          resolvedLivenessStatus === 'REJECTED' ||
          resolvedFaceMatchStatus === 'REJECTED') &&
        typeof body['message'] === 'string'
          ? redactSensitiveText(body['message'])
          : null,
      sanitizedSummary: redactSensitiveText(
        typeof body['message'] === 'string'
          ? body['message']
          : `Processed Dojah webhook (${eventType}) for reference ${providerReference}.`,
      ),
    };
  }
}
