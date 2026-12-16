import type {
  AppModeState,
  BytidDocumentSandboxOutcome,
  KycPassportMode,
  KycProviderDiagnosticCode,
  NigerianIdentityType,
  VerificationStatus,
} from '../../shared/types/domain.ts';

export type KycProviderErrorCode =
  | 'PROVIDER_NOT_CONFIGURED'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_NETWORK_ERROR'
  | 'PROVIDER_AUTH_ERROR'
  | 'PROVIDER_RATE_LIMITED'
  | 'DUPLICATE_REFERENCE'
  | 'INVALID_IDENTITY_DETAILS'
  | 'INVALID_PROVIDER_RESPONSE'
  | 'CHALLENGE_INVALID'
  | 'CHALLENGE_EXPIRED'
  | 'LIVENESS_SESSION_EXPIRED'
  | 'LIVENESS_NOT_PASSED'
  | 'SANDBOX_SIMULATION_FORBIDDEN'
  | 'SANDBOX_ONLY_ENFORCED'
  | 'WEBHOOK_SECRET_UNCONFIGURED'
  | 'MISSING_WEBHOOK_SIGNATURE'
  | 'INVALID_WEBHOOK_SIGNATURE'
  | 'INVALID_WEBHOOK_PAYLOAD';

export class KycProviderError extends Error {
  constructor(
    message: string,
    public readonly code: KycProviderErrorCode,
    public readonly statusCode = 502,
    public readonly retryable = true,
  ) {
    super(message);
    this.name = 'KycProviderError';
  }
}

export interface ProviderConfigurationStatus {
  providerName: string;
  configured: boolean;
  environment: 'sandbox' | 'production';
  missingEnvVars: string[];
  faceMatchSupported: boolean;
  livenessMode: 'passive_image_pad' | 'active_challenge' | 'hosted_active_liveness';
  supportsSandboxSimulation?: boolean;
  supportsPassportRegistry?: boolean;
  supportsPassportDocumentSandbox?: boolean;
  diagnosticCode: KycProviderDiagnosticCode;
  diagnosticMessage: string;
  appMode: AppModeState;
}

export interface StartIdentityVerificationInput {
  profileId: string;
  identityType: NigerianIdentityType;
  countryCode: string;
}

export interface StartIdentityVerificationResult {
  providerName: string;
  providerReference: string;
  status: VerificationStatus;
}

export interface VerifyIdentityInput {
  profileId: string;
  identityType: NigerianIdentityType;
  identityNumber?: string;
  passportMode?: KycPassportMode;
  documentImageBase64?: string;
  sandboxOutcome?: BytidDocumentSandboxOutcome;
  expectedFirstName: string;
  expectedLastName: string;
  dateOfBirth?: string | null;
  existingReference?: string | null;
  idempotencyReference?: string | null;
}

export interface IdentityVerificationResult {
  providerName: string;
  providerReference: string;
  identityStatus: VerificationStatus;
  maskedIdentifier: string;
  challengeRequired: boolean;
  challengeReference?: string | null;
  challengeExpiresAt?: Date | null;
  failureCode?: string | null;
  rejectionReason?: string | null;
  registryVerified?: boolean;
  verificationMethod?: 'registry_lookup' | 'document_inspection';
  summary: string;
}

export interface VerifyChallengeInput {
  profileId: string;
  providerReference: string;
  challengeReference: string;
  code: string;
}

export interface StartLivenessInput {
  profileId: string;
  identityProviderReference: string | null;
  redirectUrl?: string | null;
  idempotencyReference?: string | null;
}

export interface StartLivenessResult {
  providerName: string;
  providerReference: string;
  livenessStatus: VerificationStatus;
  captureMode: 'camera_selfie' | 'hosted_redirect';
  instructions: string[];
  sessionId?: string | null;
  hostedUrl?: string | null;
  expiresAt?: Date | null;
}

export interface LivenessSessionPollResult {
  providerName: string;
  sessionId: string;
  reference: string | null;
  sessionStatus: 'pending' | 'in_progress' | 'passed' | 'failed' | 'expired';
  livenessStatus: VerificationStatus;
  usableForFaceMatch: boolean;
  expiresAt?: Date | null;
  failureCode?: string | null;
  rejectionReason?: string | null;
  summary: string;
}

export interface SimulateLivenessInput {
  sessionId: string;
  outcome: 'passed' | 'failed' | 'expired';
  face?: string;
}

export interface VerifyLivenessInput {
  profileId: string;
  providerReference?: string | null;
  selfieImageBase64: string;
}

export interface LivenessVerificationResult {
  providerName: string;
  providerReference: string;
  livenessStatus: VerificationStatus;
  livenessProbability?: number | null;
  failureCode?: string | null;
  rejectionReason?: string | null;
  summary: string;
}

export interface VerifyFaceMatchInput {
  profileId: string;
  identityType: NigerianIdentityType;
  identityNumber?: string;
  passportMode?: KycPassportMode;
  documentImageBase64?: string;
  sandboxOutcome?: BytidDocumentSandboxOutcome;
  expectedFirstName: string;
  expectedLastName: string;
  dateOfBirth?: string | null;
  selfieImageBase64?: string;
  livenessSessionId?: string | null;
  existingReference?: string | null;
  idempotencyReference?: string | null;
}

export interface FaceMatchVerificationResult {
  providerName: string;
  providerReference: string;
  faceMatchStatus: VerificationStatus;
  confidenceValue?: number | null;
  failureCode?: string | null;
  rejectionReason?: string | null;
  registryVerified?: boolean;
  verificationMethod?: 'registry_lookup' | 'document_inspection';
  summary: string;
}

export interface ProviderStatusResult {
  providerName: string;
  providerReference: string;
  identityStatus?: VerificationStatus;
  livenessStatus?: VerificationStatus;
  faceMatchStatus?: VerificationStatus;
  failureCode?: string | null;
  rejectionReason?: string | null;
  eventTimestamp: Date;
  summary: string;
}

export interface WebhookSignatureResult {
  valid: boolean;
  reason?: string;
}

export interface NormalizedWebhookEvent {
  providerName: string;
  providerEventId: string;
  providerReference: string;
  eventType: string;
  eventTimestamp: Date;
  identityStatus?: VerificationStatus;
  livenessStatus?: VerificationStatus;
  faceMatchStatus?: VerificationStatus;
  failureCode?: string | null;
  rejectionReason?: string | null;
  sanitizedSummary: string;
}

/**
 * Provider-independent KYC & Biometric Liveness adapter contract.
 * Core onboarding & KYC orchestration communicates exclusively with this interface.
 */
export interface KycVerificationProvider {
  readonly providerName: string;

  isConfigured(): boolean;

  getConfigurationStatus(): ProviderConfigurationStatus;

  startIdentityVerification(
    input: StartIdentityVerificationInput,
  ): Promise<StartIdentityVerificationResult>;

  verifyIdentity(
    input: VerifyIdentityInput,
  ): Promise<IdentityVerificationResult>;

  verifyChallenge(
    input: VerifyChallengeInput,
  ): Promise<IdentityVerificationResult>;

  startLivenessVerification(
    input: StartLivenessInput,
  ): Promise<StartLivenessResult>;

  getLivenessSessionStatus?(
    sessionId: string,
  ): Promise<LivenessSessionPollResult>;

  simulateSandboxLivenessSession?(
    input: SimulateLivenessInput,
  ): Promise<LivenessSessionPollResult>;

  verifyLiveness(
    input: VerifyLivenessInput,
  ): Promise<LivenessVerificationResult>;

  verifyFaceMatch(
    input: VerifyFaceMatchInput,
  ): Promise<FaceMatchVerificationResult>;

  getVerificationStatus(referenceId: string): Promise<ProviderStatusResult>;

  verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): WebhookSignatureResult;

  handleVerificationWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<NormalizedWebhookEvent>;
}
