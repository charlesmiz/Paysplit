import {
  normalizeEnvValue,
  resolveAppMode,
} from '../../lib/security/app-mode.ts';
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
} from './kyc-provider.interface.ts';
import { BytidKycProvider } from './providers/bytid.provider.ts';
import { DojahKycProvider } from './providers/dojah.provider.ts';

export type SupportedKycProviderName = 'bytid' | 'dojah';

const DEFAULT_KYC_PROVIDER: SupportedKycProviderName = 'bytid';

/**
 * Fail-closed placeholder used when an unknown/unsupported `KYC_PROVIDER` value is configured.
 * Guarantees PaySplit NEVER silently falls back to Dojah or any other provider.
 */
class UnsupportedKycProvider implements KycVerificationProvider {
  constructor(public readonly providerName: string) {}

  private failClosed(): never {
    throw new KycProviderError(
      `Unsupported KYC_PROVIDER "${this.providerName}" configured on this server. Allowed values: "bytid", "dojah".`,
      'PROVIDER_NOT_CONFIGURED',
      503,
      false,
    );
  }

  public isConfigured(): boolean {
    return false;
  }

  public getConfigurationStatus(): ProviderConfigurationStatus {
    const appMode = resolveAppMode();
    return {
      providerName: this.providerName,
      configured: false,
      environment: 'sandbox',
      missingEnvVars: ['KYC_PROVIDER'],
      faceMatchSupported: false,
      livenessMode: 'hosted_active_liveness',
      supportsSandboxSimulation: false,
      supportsPassportRegistry: false,
      supportsPassportDocumentSandbox: false,
      diagnosticCode: 'UNSUPPORTED_KYC_PROVIDER',
      diagnosticMessage: `Unsupported KYC_PROVIDER "${this.providerName}" configured on this server. Set KYC_PROVIDER="bytid".`,
      appMode: appMode.appMode,
    };
  }

  public async startIdentityVerification(
    _input: StartIdentityVerificationInput,
  ): Promise<StartIdentityVerificationResult> {
    this.failClosed();
  }

  public async verifyIdentity(
    _input: VerifyIdentityInput,
  ): Promise<IdentityVerificationResult> {
    this.failClosed();
  }

  public async verifyChallenge(
    _input: VerifyChallengeInput,
  ): Promise<IdentityVerificationResult> {
    this.failClosed();
  }

  public async startLivenessVerification(
    _input: StartLivenessInput,
  ): Promise<StartLivenessResult> {
    this.failClosed();
  }

  public async verifyLiveness(
    _input: VerifyLivenessInput,
  ): Promise<LivenessVerificationResult> {
    this.failClosed();
  }

  public async verifyFaceMatch(
    _input: VerifyFaceMatchInput,
  ): Promise<FaceMatchVerificationResult> {
    this.failClosed();
  }

  public async getVerificationStatus(
    _referenceId: string,
  ): Promise<ProviderStatusResult> {
    this.failClosed();
  }

  public verifyWebhookSignature(): WebhookSignatureResult {
    return { valid: false, reason: 'PROVIDER_NOT_CONFIGURED' };
  }

  public async handleVerificationWebhook(): Promise<NormalizedWebhookEvent> {
    this.failClosed();
  }
}

const bytidSingleton = new BytidKycProvider();
const dojahSingleton = new DojahKycProvider();

let testProviderOverride: KycVerificationProvider | null = null;

/**
 * Resolves the configured server-side KYC provider name from `KYC_PROVIDER`.
 * Defaults to `bytid` when unset so Bytid is the active provider.
 */
export function resolveConfiguredKycProviderName(
  envValue: string | undefined = process.env['KYC_PROVIDER'],
): string {
  const normalized = normalizeEnvValue(envValue).toLowerCase();
  return normalized || DEFAULT_KYC_PROVIDER;
}

/**
 * Returns the active KYC verification provider selected by `KYC_PROVIDER`.
 * Never falls back to Dojah when Bytid is selected or when an unknown value is configured.
 */
export function getKycVerificationProvider(): KycVerificationProvider {
  if (testProviderOverride) {
    return testProviderOverride;
  }
  const selected = resolveConfiguredKycProviderName();
  if (selected === 'bytid') {
    return bytidSingleton;
  }
  if (selected === 'dojah') {
    return dojahSingleton;
  }
  return new UnsupportedKycProvider(selected);
}

/**
 * Returns a specific registered provider adapter by name (e.g. for provider-scoped webhook routes).
 */
export function getRegisteredKycProviderByName(
  name: SupportedKycProviderName,
): KycVerificationProvider {
  if (testProviderOverride && testProviderOverride.providerName === name) {
    return testProviderOverride;
  }
  return name === 'bytid' ? bytidSingleton : dojahSingleton;
}

/**
 * Allows dependency injection of an isolated provider implementation in automated tests.
 */
export function setKycVerificationProvider(
  provider: KycVerificationProvider,
): void {
  testProviderOverride = provider;
}

export function resetKycVerificationProvider(): void {
  testProviderOverride = null;
}
