import crypto from 'node:crypto';
import { desc, eq, or } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  kycAuditEvents,
  kycVerifications,
  kycWebhookEvents,
  onboardingProgress,
} from '../../db/schema.ts';
import { resolveNextOnboardingStep } from '../../lib/security/access-control.ts';
import { isSandboxAppModeActive } from '../../lib/security/app-mode.ts';
import {
  computeKycIdentifierHmac,
  verifyKycIdentifierHmac,
} from '../../lib/security/crypto.ts';
import { consumeDbRateLimit } from '../../lib/security/rate-limit.ts';
import {
  redactSensitiveText,
} from '../../lib/security/redaction.ts';
import { stripImageDataUriPrefix } from '../../lib/validation/kyc.ts';
import {
  isNigeriaCountryCode,
  normalizeCountryCode,
} from '../../shared/constants/countries.ts';
import type {
  AuthenticatedContextDTO,
  BytidDocumentSandboxOutcome,
  KycAuditEventDTO,
  KycLivenessSessionDTO,
  KycLivenessSessionPollDTO,
  KycPassportMode,
  KycStatusResponseDTO,
  NigerianIdentityType,
  UserRole,
  VerificationStatus,
} from '../../shared/types/domain.ts';
import { AuthServiceError } from '../auth/auth.service.ts';
import {
  getAuthenticatedContextByProfileId,
  notifyCustomerByProfileId,
} from '../users/users.service.ts';
import {
  KycProviderError,
  type KycVerificationProvider,
  type LivenessSessionPollResult,
} from './kyc-provider.interface.ts';
import {
  getKycVerificationProvider,
  getRegisteredKycProviderByName,
  resetKycVerificationProvider,
  resolveConfiguredKycProviderName,
  setKycVerificationProvider,
} from './kyc-provider.registry.ts';
import {
  computeOverallKycStatus,
  mapOverallToLegacyKycStatus,
  shouldApplyWebhookStateTransition,
} from './kyc-status.ts';
import {
  buildKycSandboxGuideForCustomer,
  formatKycAuditTraceTag,
  getBytidSandboxFixtureById,
  parseSandboxFixtureIdFromAuditSummary,
  type ServerBytidSandboxFixture,
} from './providers/bytid-sandbox-fixtures.ts';

export {
  getKycVerificationProvider,
  getRegisteredKycProviderByName,
  resetKycVerificationProvider,
  resolveConfiguredKycProviderName,
  setKycVerificationProvider,
};

function resolveSafeLivenessRedirectUrl(
  requestOrigin: string | undefined,
  environment: 'sandbox' | 'production',
): string {
  const candidates = [process.env['APP_URL'], requestOrigin].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );

  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate.trim());
      const isHttps = parsed.protocol === 'https:';
      const isSandboxLocal =
        environment === 'sandbox' &&
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
      if (isHttps || isSandboxLocal) {
        return new URL('/onboarding/kyc?liveness_return=1', parsed.origin).toString();
      }
    } catch {
      // Ignore malformed origin candidate
    }
  }

  if (environment === 'sandbox') {
    return 'http://localhost:3000/onboarding/kyc?liveness_return=1';
  }

  throw new KycServiceError(
    'Server APP_URL must be configured with HTTPS to launch hosted active liveness verification.',
    503,
    'APP_URL_HTTPS_REQUIRED',
    false,
  );
}

function toLivenessPollDto(poll: LivenessSessionPollResult): KycLivenessSessionPollDTO {
  return {
    sessionId: poll.sessionId,
    reference: poll.reference,
    sessionStatus: poll.sessionStatus,
    livenessStatus: poll.livenessStatus,
    usableForFaceMatch: poll.usableForFaceMatch,
    expiresAt: poll.expiresAt ? poll.expiresAt.toISOString() : null,
    failureCode: poll.failureCode ?? null,
    rejectionReason: poll.rejectionReason ?? null,
    summary: poll.summary,
  };
}

async function resolveActiveSandboxFixtureForProfile(
  profileId: string,
  identityProviderReference: string | null | undefined,
): Promise<ServerBytidSandboxFixture | null> {
  const rows = await withSystemAuthDbContext(async (tx) =>
    tx
      .select({
        eventType: kycAuditEvents.eventType,
        providerReference: kycAuditEvents.providerReference,
        summary: kycAuditEvents.summary,
      })
      .from(kycAuditEvents)
      .where(eq(kycAuditEvents.profileId, profileId))
      .orderBy(desc(kycAuditEvents.createdAt))
      .limit(20),
  );

  const approvedEvents = rows.filter(
    (row) => row.eventType === 'kyc.identity_approved',
  );
  const matched =
    (identityProviderReference
      ? approvedEvents.find(
          (row) => row.providerReference === identityProviderReference,
        )
      : undefined) ?? approvedEvents[0];

  if (!matched) {
    return null;
  }
  const fixtureId = parseSandboxFixtureIdFromAuditSummary(matched.summary);
  return getBytidSandboxFixtureById(fixtureId);
}

export class KycServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'KycServiceError';
  }
}

function mapProviderErrorToServiceError(error: unknown): KycServiceError {
  if (error instanceof KycServiceError) {
    return error;
  }
  if (error instanceof KycProviderError) {
    return new KycServiceError(
      redactSensitiveText(error.message),
      error.statusCode,
      error.code,
      error.retryable,
    );
  }
  return new KycServiceError(
    'Unable to complete verification right now. Please try again shortly.',
    500,
    'KYC_INTERNAL_ERROR',
    true,
  );
}

async function appendKycAuditEvent(
  tx: PaySplitDbTx,
  entry: {
    profileId: string;
    kycVerificationId: string;
    eventType: string;
    actorType: 'customer' | 'provider_webhook' | 'system' | 'admin';
    previousOverallStatus: VerificationStatus | null;
    nextOverallStatus: VerificationStatus;
    previousIdentityStatus: VerificationStatus | null;
    nextIdentityStatus: VerificationStatus;
    previousLivenessStatus: VerificationStatus | null;
    nextLivenessStatus: VerificationStatus;
    previousFaceMatchStatus: VerificationStatus | null;
    nextFaceMatchStatus: VerificationStatus;
    providerName: string | null;
    providerReference: string | null;
    reasonCode?: string | null;
    summary: string;
  },
): Promise<void> {
  await tx.insert(kycAuditEvents).values({
    profileId: entry.profileId,
    kycVerificationId: entry.kycVerificationId,
    eventType: entry.eventType,
    actorType: entry.actorType,
    previousOverallStatus: entry.previousOverallStatus,
    nextOverallStatus: entry.nextOverallStatus,
    previousIdentityStatus: entry.previousIdentityStatus,
    nextIdentityStatus: entry.nextIdentityStatus,
    previousLivenessStatus: entry.previousLivenessStatus,
    nextLivenessStatus: entry.nextLivenessStatus,
    previousFaceMatchStatus: entry.previousFaceMatchStatus,
    nextFaceMatchStatus: entry.nextFaceMatchStatus,
    providerName: entry.providerName,
    providerReference: entry.providerReference,
    reasonCode: entry.reasonCode ?? null,
    summary: redactSensitiveText(entry.summary),
  });
}

async function syncOnboardingProgressForKyc(
  tx: PaySplitDbTx,
  params: {
    profileId: string;
    emailVerified: boolean;
    profileBasicsCompleted: boolean;
    identityStatus: VerificationStatus;
    livenessStatus: VerificationStatus;
    faceMatchStatus: VerificationStatus;
    now: Date;
  },
): Promise<void> {
  const kycIdentityCompleted = params.identityStatus === 'APPROVED';
  const kycLivenessCompleted =
    kycIdentityCompleted &&
    params.livenessStatus === 'APPROVED' &&
    params.faceMatchStatus === 'APPROVED';

  const nextStep = resolveNextOnboardingStep({
    emailVerified: params.emailVerified,
    profileBasicsCompleted: params.profileBasicsCompleted,
    kycIdentityCompleted,
    kycLivenessCompleted,
  });

  await tx
    .update(onboardingProgress)
    .set({
      kycIdentityCompleted,
      kycLivenessCompleted,
      currentStep: nextStep,
      completedAt:
        kycIdentityCompleted && kycLivenessCompleted ? params.now : null,
      updatedAt: params.now,
    })
    .where(eq(onboardingProgress.profileId, params.profileId));
}

function isDocumentInspectionRecord(kyc: {
  identityType: NigerianIdentityType | null;
  providerReference: string | null;
}): boolean {
  return (
    kyc.identityType === 'PASSPORT' &&
    Boolean(kyc.providerReference?.startsWith('doc:'))
  );
}

function assertCustomerEligibleForKyc(
  context: AuthenticatedContextDTO,
  options: { allowInternationalDocumentSandbox?: boolean } = {},
): void {
  if (!context.onboarding.emailVerified) {
    throw new KycServiceError(
      'Verify your email address before starting identity verification.',
      403,
      'EMAIL_NOT_VERIFIED',
    );
  }
  const canonicalCountry = normalizeCountryCode(context.profile.countryCode);
  if (!context.onboarding.profileBasicsCompleted || !canonicalCountry) {
    throw new KycServiceError(
      'Complete Profile Basics (select your operating country and mobile phone number) before starting identity verification.',
      400,
      'PROFILE_BASICS_REQUIRED',
    );
  }
  if (
    !options.allowInternationalDocumentSandbox &&
    !isNigeriaCountryCode(canonicalCountry)
  ) {
    throw new KycServiceError(
      `Your profile operating country is currently set to ${canonicalCountry}. Nigerian BVN and NIN verification require Nigeria (NG). Update your operating country in Profile Basics or Settings.`,
      400,
      'UNSUPPORTED_KYC_REGION',
    );
  }
}

async function ensureKycRowInSystemTx(
  tx: PaySplitDbTx,
  profileId: string,
): Promise<typeof kycVerifications.$inferSelect> {
  const [existing] = await tx
    .select()
    .from(kycVerifications)
    .where(eq(kycVerifications.profileId, profileId))
    .limit(1);

  if (existing) {
    return existing;
  }

  const [created] = await tx
    .insert(kycVerifications)
    .values({
      profileId,
      status: 'pending_submission',
      overallStatus: 'NOT_STARTED',
      identityStatus: 'NOT_STARTED',
      livenessStatus: 'NOT_STARTED',
      faceMatchStatus: 'NOT_STARTED',
      tier: 'tier_0',
    })
    .returning();

  return created;
}

/**
 * Returns the authenticated customer's KYC summary, provider readiness, and redacted audit trail.
 * Enforces PostgreSQL RLS via actor DB context.
 */
export async function getKycStatusForCustomer(
  actor: { profileId: string; role: UserRole },
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<KycStatusResponseDTO> {
  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }

  const auditRows = await withActorDbContext(actor, async (tx) =>
    tx
      .select()
      .from(kycAuditEvents)
      .where(eq(kycAuditEvents.profileId, actor.profileId))
      .orderBy(desc(kycAuditEvents.createdAt))
      .limit(15),
  );

  const auditEvents: KycAuditEventDTO[] = auditRows.map((row) => ({
    id: row.id,
    eventType: row.eventType,
    actorType: row.actorType,
    previousOverallStatus: row.previousOverallStatus,
    nextOverallStatus: row.nextOverallStatus,
    previousIdentityStatus: row.previousIdentityStatus,
    nextIdentityStatus: row.nextIdentityStatus,
    previousLivenessStatus: row.previousLivenessStatus,
    nextLivenessStatus: row.nextLivenessStatus,
    previousFaceMatchStatus: row.previousFaceMatchStatus,
    nextFaceMatchStatus: row.nextFaceMatchStatus,
    providerName: row.providerName,
    providerReference: row.providerReference,
    reasonCode: row.reasonCode,
    summary: row.summary,
    createdAt: row.createdAt.toISOString(),
  }));

  const configStatus = provider.getConfigurationStatus();
  const includeSandboxGuide =
    isSandboxAppModeActive() &&
    configStatus.configured &&
    configStatus.environment === 'sandbox' &&
    configStatus.providerName === 'bytid';

  return {
    kyc: context.kyc,
    onboarding: context.onboarding,
    financialEligibility: context.financialEligibility,
    provider: {
      name: configStatus.providerName,
      configured: configStatus.configured,
      environment: configStatus.environment,
      supportedIdentityTypes: ['BVN', 'NIN'],
      faceMatchSupported: configStatus.faceMatchSupported,
      livenessMode: configStatus.livenessMode,
      supportsSandboxSimulation: Boolean(configStatus.supportsSandboxSimulation),
      supportsPassportRegistry: false,
      supportsPassportDocumentSandbox: false,
      diagnosticCode: configStatus.diagnosticCode,
      diagnosticMessage: configStatus.diagnosticMessage,
      appMode: configStatus.appMode,
    },
    sandboxGuide: includeSandboxGuide
      ? buildKycSandboxGuideForCustomer({
          profileId: context.profile.id,
          firstName: context.profile.firstName,
          lastName: context.profile.lastName,
        })
      : null,
    auditEvents,
  };
}

/**
 * Step 1: Records the user's selected Nigerian identity type (BVN or NIN) and starts a provider trace reference.
 */
export async function startNigerianIdentityVerification(
  actor: { profileId: string; role: UserRole },
  input: { identityType: NigerianIdentityType },
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<AuthenticatedContextDTO> {
  if (input.identityType === 'PASSPORT') {
    throw new KycServiceError(
      'Passport KYC verification is disabled in this Nigerian BVN/NIN sandbox assessment build. Use BVN or NIN.',
      400,
      'PASSPORT_KYC_DISABLED',
      false,
    );
  }

  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }
  assertCustomerEligibleForKyc(context);

  if (context.kyc.overallStatus === 'APPROVED') {
    throw new KycServiceError(
      'Your identity and biometric liveness verification are already approved.',
      409,
      'KYC_ALREADY_APPROVED',
    );
  }

  let startResult;
  try {
    startResult = await provider.startIdentityVerification({
      profileId: actor.profileId,
      identityType: input.identityType,
      countryCode: normalizeCountryCode(context.profile.countryCode) ?? 'NG',
    });
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  const now = new Date();

  await withSystemAuthDbContext(async (tx) => {
    const existing = await ensureKycRowInSystemTx(tx, actor.profileId);
    const nextIdentityStatus: VerificationStatus = 'IN_PROGRESS';
    const nextLivenessStatus: VerificationStatus = 'NOT_STARTED';
    const nextFaceMatchStatus: VerificationStatus = 'NOT_STARTED';
    const nextOverallStatus = computeOverallKycStatus(
      nextIdentityStatus,
      nextLivenessStatus,
      nextFaceMatchStatus,
    );
    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      context.onboarding.profileBasicsCompleted,
    );

    await tx
      .update(kycVerifications)
      .set({
        identityType: input.identityType,
        identityStatus: nextIdentityStatus,
        identityMaskedValue: null,
        identityNumberHmac: null,
        identityVerifiedAt: null,
        livenessStatus: nextLivenessStatus,
        livenessProviderReference: null,
        livenessVerifiedAt: null,
        faceMatchStatus: nextFaceMatchStatus,
        faceMatchProviderReference: null,
        faceMatchVerifiedAt: null,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        tier: 'tier_0',
        providerName: startResult.providerName,
        providerReference: startResult.providerReference,
        identityProviderReference: startResult.providerReference,
        failureCode: null,
        rejectionReason: null,
        challengeReference: null,
        challengeExpiresAt: null,
        reviewedAt: null,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, existing.id));

    await syncOnboardingProgressForKyc(tx, {
      profileId: actor.profileId,
      emailVerified: context.onboarding.emailVerified,
      profileBasicsCompleted: context.onboarding.profileBasicsCompleted,
      identityStatus: nextIdentityStatus,
      livenessStatus: nextLivenessStatus,
      faceMatchStatus: nextFaceMatchStatus,
      now,
    });

    const traceTag = formatKycAuditTraceTag({
      mode: isSandboxAppModeActive() ? 'sandbox' : 'live',
    });
    await appendKycAuditEvent(tx, {
      profileId: actor.profileId,
      kycVerificationId: existing.id,
      eventType: 'kyc.identity_started',
      actorType: 'customer',
      previousOverallStatus: existing.overallStatus,
      nextOverallStatus,
      previousIdentityStatus: existing.identityStatus,
      nextIdentityStatus,
      previousLivenessStatus: existing.livenessStatus,
      nextLivenessStatus,
      previousFaceMatchStatus: existing.faceMatchStatus,
      nextFaceMatchStatus,
      providerName: startResult.providerName,
      providerReference: startResult.providerReference,
      summary: `Customer started a new ${input.identityType} verification session. ${traceTag}`,
    });
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Failed to reload account context after starting KYC.');
  }
  return updated;
}

/**
 * Step 2 & 3: Submits either BVN or NIN (never both) securely to the provider adapter.
 * Never logs or persists the raw 11-digit number; stores ONLY masked last-4 digits and provider reference.
 * Never marks overall KYC APPROVED because biometric liveness is still mandatory.
 */
export async function submitNigerianIdentityVerification(
  actor: { profileId: string; role: UserRole },
  input: {
    identityType: NigerianIdentityType;
    identityNumber?: string;
    passportMode?: KycPassportMode;
    documentImageBase64?: string;
    sandboxOutcome?: BytidDocumentSandboxOutcome;
    sandboxFixtureId?: string;
    dateOfBirth?: string;
  },
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<AuthenticatedContextDTO> {
  const rate = await consumeDbRateLimit(
    `kyc-identity:${actor.profileId}`,
    8,
    1000 * 60 * 15,
  );
  if (!rate.allowed) {
    throw new KycServiceError(
      `Too many identity verification attempts. Please try again in ${Math.ceil(rate.retryAfterSeconds / 60)} minute(s).`,
      429,
      'RATE_LIMITED',
      true,
    );
  }

  if (input.identityType === 'PASSPORT') {
    throw new KycServiceError(
      'Passport KYC verification is disabled in this Nigerian BVN/NIN sandbox assessment build. Use BVN or NIN.',
      400,
      'PASSPORT_KYC_DISABLED',
      false,
    );
  }

  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }

  const configStatus = provider.getConfigurationStatus();

  if (
    input.sandboxOutcome &&
    (!isSandboxAppModeActive() || !configStatus.supportsSandboxSimulation)
  ) {
    throw new KycServiceError(
      'Sandbox simulation is strictly forbidden outside PAYSPLIT_APP_MODE=sandbox or with live provider keys.',
      403,
      'SANDBOX_SIMULATION_FORBIDDEN',
      false,
    );
  }

  let selectedFixture: ServerBytidSandboxFixture | null = null;
  if (input.sandboxFixtureId) {
    if (
      !isSandboxAppModeActive() ||
      !configStatus.configured ||
      configStatus.environment !== 'sandbox' ||
      configStatus.providerName !== 'bytid'
    ) {
      throw new KycServiceError(
        'Sandbox test fixtures are strictly restricted to configured Bytid sandbox environments.',
        403,
        'SANDBOX_SIMULATION_FORBIDDEN',
        false,
      );
    }
    selectedFixture = getBytidSandboxFixtureById(input.sandboxFixtureId);
    if (!selectedFixture) {
      throw new KycServiceError(
        'Selected sandbox test fixture is not supported in the Bytid fixture catalogue.',
        400,
        'INVALID_SANDBOX_FIXTURE',
        false,
      );
    }
  }

  const resolvedPassportMode: KycPassportMode | undefined = undefined;
  const isDocumentInspection = false;

  assertCustomerEligibleForKyc(context);

  if (context.kyc.overallStatus === 'APPROVED') {
    throw new KycServiceError(
      'Your identity and biometric liveness verification are already approved.',
      409,
      'KYC_ALREADY_APPROVED',
    );
  }

  // Derive non-PII continuity token for HMAC Step 1 -> Step 2 integrity check
  const continuityValue = isDocumentInspection
    ? (input.identityNumber?.trim() ||
      `DOC${crypto
        .createHash('sha256')
        .update(stripImageDataUriPrefix(input.documentImageBase64 ?? ''))
        .digest('hex')
        .slice(0, 24)
        .toUpperCase()}`)
    : (input.identityNumber?.trim() ?? '');

  // Fail closed if the server-side KYC HMAC secret is missing before invoking provider or persisting Step 1
  const identityNumberHmac = computeKycIdentifierHmac(
    input.identityType,
    continuityValue,
  );
  if (!identityNumberHmac) {
    throw new KycServiceError(
      'KYC identity continuity secret (KYC_IDENTIFIER_HMAC_SECRET) is not configured on this server.',
      503,
      'KYC_HMAC_SECRET_UNCONFIGURED',
      false,
    );
  }

  const expectedFirstName = selectedFixture
    ? selectedFixture.expectedFirstName
    : context.profile.firstName;
  const expectedLastName = selectedFixture
    ? selectedFixture.expectedLastName
    : context.profile.lastName;

  let providerResult;
  try {
    providerResult = await provider.verifyIdentity({
      profileId: actor.profileId,
      identityType: input.identityType,
      identityNumber: input.identityNumber,
      passportMode: resolvedPassportMode,
      documentImageBase64: input.documentImageBase64,
      sandboxOutcome: input.sandboxOutcome,
      expectedFirstName,
      expectedLastName,
      dateOfBirth: input.dateOfBirth ?? null,
      existingReference: context.kyc.providerReference,
    });
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  const now = new Date();

  await withSystemAuthDbContext(async (tx) => {
    const existing = await ensureKycRowInSystemTx(tx, actor.profileId);

    const nextIdentityStatus = providerResult.identityStatus;
    const sameIdentityRecord =
      existing.identityType === input.identityType &&
      typeof existing.identityNumberHmac === 'string' &&
      verifyKycIdentifierHmac(
        input.identityType,
        continuityValue,
        existing.identityNumberHmac,
      ) === true;

    // Reset liveness & face match if user changed identity type/number or restarted after rejection
    const nextLivenessStatus: VerificationStatus =
      sameIdentityRecord &&
      existing.livenessStatus === 'APPROVED' &&
      nextIdentityStatus === 'APPROVED'
        ? 'APPROVED'
        : 'NOT_STARTED';
    const nextFaceMatchStatus: VerificationStatus =
      sameIdentityRecord &&
      existing.faceMatchStatus === 'APPROVED' &&
      nextIdentityStatus === 'APPROVED'
        ? 'APPROVED'
        : 'NOT_STARTED';

    const nextOverallStatus = computeOverallKycStatus(
      nextIdentityStatus,
      nextLivenessStatus,
      nextFaceMatchStatus,
    );
    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      context.onboarding.profileBasicsCompleted,
    );

    await tx
      .update(kycVerifications)
      .set({
        identityType: input.identityType,
        identityStatus: nextIdentityStatus,
        identityMaskedValue: providerResult.maskedIdentifier,
        identityNumberHmac,
        identityProviderReference: providerResult.providerReference,
        identityVerifiedAt:
          nextIdentityStatus === 'APPROVED' ? now : null,
        livenessStatus: nextLivenessStatus,
        livenessProviderReference:
          nextLivenessStatus === 'APPROVED'
            ? existing.livenessProviderReference
            : null,
        livenessVerifiedAt:
          nextLivenessStatus === 'APPROVED'
            ? existing.livenessVerifiedAt
            : null,
        faceMatchStatus: nextFaceMatchStatus,
        faceMatchProviderReference:
          nextFaceMatchStatus === 'APPROVED'
            ? existing.faceMatchProviderReference
            : null,
        faceMatchVerifiedAt:
          nextFaceMatchStatus === 'APPROVED'
            ? existing.faceMatchVerifiedAt
            : null,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        providerName: providerResult.providerName,
        providerReference: providerResult.providerReference,
        challengeReference: providerResult.challengeRequired
          ? (providerResult.challengeReference ?? providerResult.providerReference)
          : null,
        challengeExpiresAt: providerResult.challengeRequired
          ? (providerResult.challengeExpiresAt ?? new Date(now.getTime() + 10 * 60_000))
          : null,
        failureCode: providerResult.failureCode ?? null,
        rejectionReason: providerResult.rejectionReason ?? null,
        submittedAt: now,
        reviewedAt:
          nextOverallStatus === 'APPROVED' || nextOverallStatus === 'REJECTED'
            ? now
            : null,
        tier: nextOverallStatus === 'APPROVED' ? 'tier_1' : 'tier_0',
        attemptCount: existing.attemptCount + 1,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, existing.id));

    await syncOnboardingProgressForKyc(tx, {
      profileId: actor.profileId,
      emailVerified: context.onboarding.emailVerified,
      profileBasicsCompleted: context.onboarding.profileBasicsCompleted,
      identityStatus: nextIdentityStatus,
      livenessStatus: nextLivenessStatus,
      faceMatchStatus: nextFaceMatchStatus,
      now,
    });

    const traceTag = formatKycAuditTraceTag({
      mode: isSandboxAppModeActive() ? 'sandbox' : 'live',
      fixture: selectedFixture,
    });
    await appendKycAuditEvent(tx, {
      profileId: actor.profileId,
      kycVerificationId: existing.id,
      eventType: `kyc.identity_${nextIdentityStatus.toLowerCase()}`,
      actorType: 'customer',
      previousOverallStatus: existing.overallStatus,
      nextOverallStatus,
      previousIdentityStatus: existing.identityStatus,
      nextIdentityStatus,
      previousLivenessStatus: existing.livenessStatus,
      nextLivenessStatus,
      previousFaceMatchStatus: existing.faceMatchStatus,
      nextFaceMatchStatus,
      providerName: providerResult.providerName,
      providerReference: providerResult.providerReference,
      reasonCode: providerResult.failureCode ?? null,
      summary: `${providerResult.summary} ${traceTag}`,
    });
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Failed to reload account context after identity verification.');
  }
  return updated;
}

/**
 * Step 4: Completes an OTP / additional challenge when the provider flow returns ACTION_REQUIRED.
 * Explicitly validates challenge existence and expiration.
 */
export async function submitVerificationChallenge(
  actor: { profileId: string; role: UserRole },
  input: { code: string },
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<AuthenticatedContextDTO> {
  const rate = await consumeDbRateLimit(
    `kyc-challenge:${actor.profileId}`,
    8,
    1000 * 60 * 10,
  );
  if (!rate.allowed) {
    throw new KycServiceError(
      'Too many verification code attempts. Please wait before retrying.',
      429,
      'RATE_LIMITED',
      true,
    );
  }

  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }
  assertCustomerEligibleForKyc(context, {
    allowInternationalDocumentSandbox: isDocumentInspectionRecord(context.kyc),
  });

  const existing = await withSystemAuthDbContext(async (tx) => {
    const [row] = await tx
      .select()
      .from(kycVerifications)
      .where(eq(kycVerifications.profileId, actor.profileId))
      .limit(1);
    return row ?? null;
  });

  if (
    !existing ||
    existing.identityStatus !== 'ACTION_REQUIRED' ||
    !existing.challengeReference
  ) {
    throw new KycServiceError(
      'There is no active identity verification challenge waiting for confirmation.',
      400,
      'NO_ACTIVE_CHALLENGE',
    );
  }

  const now = new Date();
  if (
    existing.challengeExpiresAt &&
    existing.challengeExpiresAt.getTime() < now.getTime()
  ) {
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(kycVerifications)
        .set({
          identityStatus: 'REJECTED',
          overallStatus: 'REJECTED',
          status: 'rejected',
          failureCode: 'CHALLENGE_EXPIRED',
          rejectionReason:
            'Your verification challenge expired before it was completed. Please start a fresh verification attempt.',
          challengeReference: null,
          challengeExpiresAt: null,
          updatedAt: now,
        })
        .where(eq(kycVerifications.id, existing.id));

      await appendKycAuditEvent(tx, {
        profileId: actor.profileId,
        kycVerificationId: existing.id,
        eventType: 'kyc.challenge_expired',
        actorType: 'system',
        previousOverallStatus: existing.overallStatus,
        nextOverallStatus: 'REJECTED',
        previousIdentityStatus: existing.identityStatus,
        nextIdentityStatus: 'REJECTED',
        previousLivenessStatus: existing.livenessStatus,
        nextLivenessStatus: existing.livenessStatus,
        previousFaceMatchStatus: existing.faceMatchStatus,
        nextFaceMatchStatus: existing.faceMatchStatus,
        providerName: existing.providerName,
        providerReference: existing.providerReference,
        reasonCode: 'CHALLENGE_EXPIRED',
        summary: 'Identity verification challenge expired.',
      });
    });

    throw new KycServiceError(
      'Your verification code has expired. Please restart identity verification to receive a fresh challenge.',
      400,
      'CHALLENGE_EXPIRED',
      true,
    );
  }

  let challengeResult;
  try {
    challengeResult = await provider.verifyChallenge({
      profileId: actor.profileId,
      providerReference: existing.providerReference ?? existing.challengeReference,
      challengeReference: existing.challengeReference,
      code: input.code,
    });
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  await withSystemAuthDbContext(async (tx) => {
    const nextIdentityStatus = challengeResult.identityStatus;
    const nextOverallStatus = computeOverallKycStatus(
      nextIdentityStatus,
      existing.livenessStatus,
      existing.faceMatchStatus,
    );
    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      context.onboarding.profileBasicsCompleted,
    );

    await tx
      .update(kycVerifications)
      .set({
        identityStatus: nextIdentityStatus,
        identityVerifiedAt:
          nextIdentityStatus === 'APPROVED' ? now : existing.identityVerifiedAt,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        challengeReference: null,
        challengeExpiresAt: null,
        failureCode: challengeResult.failureCode ?? null,
        rejectionReason: challengeResult.rejectionReason ?? null,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, existing.id));

    await syncOnboardingProgressForKyc(tx, {
      profileId: actor.profileId,
      emailVerified: context.onboarding.emailVerified,
      profileBasicsCompleted: context.onboarding.profileBasicsCompleted,
      identityStatus: nextIdentityStatus,
      livenessStatus: existing.livenessStatus,
      faceMatchStatus: existing.faceMatchStatus,
      now,
    });

    await appendKycAuditEvent(tx, {
      profileId: actor.profileId,
      kycVerificationId: existing.id,
      eventType: `kyc.challenge_${nextIdentityStatus.toLowerCase()}`,
      actorType: 'customer',
      previousOverallStatus: existing.overallStatus,
      nextOverallStatus,
      previousIdentityStatus: existing.identityStatus,
      nextIdentityStatus,
      previousLivenessStatus: existing.livenessStatus,
      nextLivenessStatus: existing.livenessStatus,
      previousFaceMatchStatus: existing.faceMatchStatus,
      nextFaceMatchStatus: existing.faceMatchStatus,
      providerName: challengeResult.providerName,
      providerReference: challengeResult.providerReference,
      reasonCode: challengeResult.failureCode ?? null,
      summary: challengeResult.summary,
    });
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Failed to reload account context after challenge check.');
  }
  return updated;
}

/**
 * Step 5a: Initializes the biometric liveness capture session.
 * For hosted active liveness providers (Bytid), creates a hosted liveness session and returns
 * a validated HTTPS hostedUrl with a server-computed return redirect_url.
 * Strictly requires identityStatus === APPROVED first.
 */
export async function startBiometricLiveness(
  actor: { profileId: string; role: UserRole },
  provider: KycVerificationProvider = getKycVerificationProvider(),
  options?: { requestOrigin?: string },
): Promise<{
  context: AuthenticatedContextDTO;
  livenessSession: KycLivenessSessionDTO;
}> {
  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }
  assertCustomerEligibleForKyc(context, {
    allowInternationalDocumentSandbox: isDocumentInspectionRecord(context.kyc),
  });

  if (context.kyc.identityStatus !== 'APPROVED') {
    throw new KycServiceError(
      'Complete and pass BVN or NIN identity verification before starting biometric liveness.',
      400,
      'IDENTITY_VERIFICATION_REQUIRED',
    );
  }

  const configStatus = provider.getConfigurationStatus();
  const isHostedLiveness = configStatus.livenessMode === 'hosted_active_liveness';
  const redirectUrl = isHostedLiveness
    ? resolveSafeLivenessRedirectUrl(
        options?.requestOrigin,
        configStatus.environment,
      )
    : undefined;

  let livenessStart;
  try {
    livenessStart = await provider.startLivenessVerification({
      profileId: actor.profileId,
      identityProviderReference: context.kyc.providerReference,
      redirectUrl,
    });
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  const now = new Date();

  await withSystemAuthDbContext(async (tx) => {
    const existing = await ensureKycRowInSystemTx(tx, actor.profileId);
    const nextLivenessStatus: VerificationStatus = 'IN_PROGRESS';
    const nextFaceMatchStatus: VerificationStatus =
      existing.faceMatchStatus === 'APPROVED'
        ? 'APPROVED'
        : isHostedLiveness
          ? 'NOT_STARTED'
          : 'IN_PROGRESS';
    const nextOverallStatus = computeOverallKycStatus(
      existing.identityStatus,
      nextLivenessStatus,
      nextFaceMatchStatus,
    );
    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      context.onboarding.profileBasicsCompleted,
    );

    await tx
      .update(kycVerifications)
      .set({
        livenessStatus: nextLivenessStatus,
        faceMatchStatus: nextFaceMatchStatus,
        livenessProviderReference:
          livenessStart.sessionId ?? livenessStart.providerReference,
        providerName: livenessStart.providerName,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        failureCode: null,
        rejectionReason: null,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, existing.id));

    await appendKycAuditEvent(tx, {
      profileId: actor.profileId,
      kycVerificationId: existing.id,
      eventType: 'kyc.liveness_started',
      actorType: 'customer',
      previousOverallStatus: existing.overallStatus,
      nextOverallStatus,
      previousIdentityStatus: existing.identityStatus,
      nextIdentityStatus: existing.identityStatus,
      previousLivenessStatus: existing.livenessStatus,
      nextLivenessStatus,
      previousFaceMatchStatus: existing.faceMatchStatus,
      nextFaceMatchStatus,
      providerName: livenessStart.providerName,
      providerReference:
        livenessStart.sessionId ?? livenessStart.providerReference,
      summary: isHostedLiveness
        ? 'Customer launched hosted active liveness verification session.'
        : 'Customer started biometric liveness & face-match capture session.',
    });
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Failed to reload account context after starting liveness.');
  }

  return {
    context: updated,
    livenessSession: {
      providerName: livenessStart.providerName,
      providerReference: livenessStart.providerReference,
      captureMode: livenessStart.captureMode,
      instructions: livenessStart.instructions,
      sessionId: livenessStart.sessionId ?? livenessStart.providerReference,
      hostedUrl: livenessStart.hostedUrl ?? null,
      expiresAt: livenessStart.expiresAt
        ? livenessStart.expiresAt.toISOString()
        : null,
    },
  };
}

/**
 * Polls the authenticated customer's hosted active liveness session status
 * (e.g. GET /liveness/sessions/{id} on Bytid) until terminal state (`passed`, `failed`, `expired`).
 * Strictly verifies ownership against the customer's persisted `livenessProviderReference`.
 * Never marks overall KYC APPROVED because biometric face matching is still mandatory.
 */
export async function pollBiometricLivenessSession(
  actor: { profileId: string; role: UserRole },
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<{
  context: AuthenticatedContextDTO;
  session: KycLivenessSessionPollDTO;
}> {
  const rate = await consumeDbRateLimit(
    `kyc-liveness-poll:${actor.profileId}`,
    60,
    1000 * 60 * 5,
  );
  if (!rate.allowed) {
    throw new KycServiceError(
      'Too many liveness status checks. Please wait a few seconds before polling again.',
      429,
      'RATE_LIMITED',
      true,
    );
  }

  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }
  assertCustomerEligibleForKyc(context, {
    allowInternationalDocumentSandbox: isDocumentInspectionRecord(context.kyc),
  });

  if (typeof provider.getLivenessSessionStatus !== 'function') {
    throw new KycServiceError(
      'Active KYC provider does not support hosted liveness session polling.',
      400,
      'LIVENESS_POLLING_UNSUPPORTED',
      false,
    );
  }

  const storedKycRow = await withSystemAuthDbContext(async (tx) => {
    const [row] = await tx
      .select({
        id: kycVerifications.id,
        livenessProviderReference: kycVerifications.livenessProviderReference,
      })
      .from(kycVerifications)
      .where(eq(kycVerifications.profileId, actor.profileId))
      .limit(1);
    return row ?? null;
  });

  const sessionId = storedKycRow?.livenessProviderReference?.trim() ?? '';
  if (!sessionId) {
    throw new KycServiceError(
      'No active liveness session exists yet. Launch active liveness verification first.',
      400,
      'NO_LIVENESS_SESSION',
      true,
    );
  }

  let pollResult: LivenessSessionPollResult;
  try {
    pollResult = await provider.getLivenessSessionStatus(sessionId);
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  const now = new Date();

  await withSystemAuthDbContext(async (tx) => {
    const existing = await ensureKycRowInSystemTx(tx, actor.profileId);

    const nextLivenessStatus = pollResult.livenessStatus;
    const nextFaceMatchStatus: VerificationStatus =
      existing.faceMatchStatus === 'APPROVED'
        ? 'APPROVED'
        : nextLivenessStatus === 'REVERIFICATION_REQUIRED' ||
            nextLivenessStatus === 'REJECTED'
          ? 'NOT_STARTED'
          : existing.faceMatchStatus;
    const nextOverallStatus = computeOverallKycStatus(
      existing.identityStatus,
      nextLivenessStatus,
      nextFaceMatchStatus,
    );
    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      context.onboarding.profileBasicsCompleted,
    );

    const statusChanged = existing.livenessStatus !== nextLivenessStatus;

    await tx
      .update(kycVerifications)
      .set({
        livenessStatus: nextLivenessStatus,
        livenessVerifiedAt:
          nextLivenessStatus === 'APPROVED' ? now : existing.livenessVerifiedAt,
        faceMatchStatus: nextFaceMatchStatus,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        tier: nextOverallStatus === 'APPROVED' ? 'tier_1' : 'tier_0',
        failureCode:
          nextLivenessStatus === 'APPROVED'
            ? null
            : (pollResult.failureCode ?? existing.failureCode),
        rejectionReason:
          nextLivenessStatus === 'APPROVED'
            ? null
            : (pollResult.rejectionReason ?? existing.rejectionReason),
        lastProviderEventAt: now,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, existing.id));

    await syncOnboardingProgressForKyc(tx, {
      profileId: actor.profileId,
      emailVerified: context.onboarding.emailVerified,
      profileBasicsCompleted: context.onboarding.profileBasicsCompleted,
      identityStatus: existing.identityStatus,
      livenessStatus: nextLivenessStatus,
      faceMatchStatus: nextFaceMatchStatus,
      now,
    });

    if (statusChanged) {
      await appendKycAuditEvent(tx, {
        profileId: actor.profileId,
        kycVerificationId: existing.id,
        eventType: `kyc.liveness_session_${pollResult.sessionStatus}`,
        actorType: 'system',
        previousOverallStatus: existing.overallStatus,
        nextOverallStatus,
        previousIdentityStatus: existing.identityStatus,
        nextIdentityStatus: existing.identityStatus,
        previousLivenessStatus: existing.livenessStatus,
        nextLivenessStatus,
        previousFaceMatchStatus: existing.faceMatchStatus,
        nextFaceMatchStatus,
        providerName: pollResult.providerName,
        providerReference: pollResult.sessionId,
        reasonCode: pollResult.failureCode ?? null,
        summary: pollResult.summary,
      });
    }
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Failed to reload account context after liveness poll.');
  }

  return {
    context: updated,
    session: toLivenessPollDto(pollResult),
  };
}

/**
 * Sandbox-only active liveness simulation helper.
 * Strictly rejected whenever PAYSPLIT_APP_MODE !== 'sandbox' OR the active provider
 * does not verify sandbox mode (`uvk_test_` key prefix).
 * Runtime NODE_ENV=production does NOT block sandbox operation when PAYSPLIT_APP_MODE=sandbox.
 */
export async function simulateSandboxBiometricLiveness(
  actor: { profileId: string; role: UserRole },
  input: { outcome: 'passed' | 'failed' | 'expired'; face?: string },
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<{
  context: AuthenticatedContextDTO;
  session: KycLivenessSessionPollDTO;
}> {
  const configStatus = provider.getConfigurationStatus();

  if (
    !isSandboxAppModeActive() ||
    !configStatus.supportsSandboxSimulation ||
    typeof provider.simulateSandboxLivenessSession !== 'function'
  ) {
    throw new KycServiceError(
      'Sandbox liveness simulation is strictly forbidden outside PAYSPLIT_APP_MODE=sandbox with a uvk_test_ key.',
      403,
      'SANDBOX_SIMULATION_FORBIDDEN',
      false,
    );
  }

  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }
  assertCustomerEligibleForKyc(context, {
    allowInternationalDocumentSandbox: isDocumentInspectionRecord(context.kyc),
  });

  const storedKycRow = await withSystemAuthDbContext(async (tx) => {
    const [row] = await tx
      .select({
        livenessProviderReference: kycVerifications.livenessProviderReference,
      })
      .from(kycVerifications)
      .where(eq(kycVerifications.profileId, actor.profileId))
      .limit(1);
    return row ?? null;
  });

  const sessionId = storedKycRow?.livenessProviderReference?.trim() ?? '';
  if (!sessionId) {
    throw new KycServiceError(
      'Start a hosted active liveness session before simulating an outcome.',
      400,
      'NO_LIVENESS_SESSION',
      true,
    );
  }

  let simResult: LivenessSessionPollResult;
  try {
    simResult = await provider.simulateSandboxLivenessSession({
      sessionId,
      outcome: input.outcome,
      face: input.face,
    });
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  const now = new Date();
  await withSystemAuthDbContext(async (tx) => {
    const existing = await ensureKycRowInSystemTx(tx, actor.profileId);
    const nextLivenessStatus = simResult.livenessStatus;
    const nextFaceMatchStatus: VerificationStatus =
      existing.faceMatchStatus === 'APPROVED' ? 'APPROVED' : 'NOT_STARTED';
    const nextOverallStatus = computeOverallKycStatus(
      existing.identityStatus,
      nextLivenessStatus,
      nextFaceMatchStatus,
    );
    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      context.onboarding.profileBasicsCompleted,
    );

    await tx
      .update(kycVerifications)
      .set({
        livenessStatus: nextLivenessStatus,
        livenessVerifiedAt:
          nextLivenessStatus === 'APPROVED' ? now : existing.livenessVerifiedAt,
        faceMatchStatus: nextFaceMatchStatus,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        tier: nextOverallStatus === 'APPROVED' ? 'tier_1' : 'tier_0',
        failureCode:
          nextLivenessStatus === 'APPROVED'
            ? null
            : (simResult.failureCode ?? null),
        rejectionReason:
          nextLivenessStatus === 'APPROVED'
            ? null
            : (simResult.rejectionReason ?? null),
        lastProviderEventAt: now,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, existing.id));

    const simTraceTag = formatKycAuditTraceTag({ mode: 'sandbox' });
    await appendKycAuditEvent(tx, {
      profileId: actor.profileId,
      kycVerificationId: existing.id,
      eventType: `kyc.liveness_sandbox_simulated_${input.outcome}`,
      actorType: 'system',
      previousOverallStatus: existing.overallStatus,
      nextOverallStatus,
      previousIdentityStatus: existing.identityStatus,
      nextIdentityStatus: existing.identityStatus,
      previousLivenessStatus: existing.livenessStatus,
      nextLivenessStatus,
      previousFaceMatchStatus: existing.faceMatchStatus,
      nextFaceMatchStatus,
      providerName: simResult.providerName,
      providerReference: simResult.sessionId,
      reasonCode: simResult.failureCode ?? null,
      summary: `${simResult.summary} ${simTraceTag}`,
    });
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Failed to reload account context after sandbox simulation.');
  }

  return {
    context: updated,
    session: toLivenessPollDto(simResult),
  };
}

/**
 * Step 5b & 6: Completes biometric liveness & government-photo face matching.
 *
 * - For hosted active-liveness providers (Bytid):
 *   1. Cryptographically verifies `identityNumber` matches the Step 1 HMAC record.
 *   2. Verifies ownership of the customer's stored `livenessProviderReference` (blocking cross-user session reuse).
 *   3. Authoritatively polls `GET /liveness/sessions/{id}` and requires `sessionStatus === 'passed'`
 *      AND `usableForFaceMatch === true`.
 *   4. Invokes `verifyFaceMatch` with `livenessSessionId` (NEVER a raw uploaded selfie).
 * - For passive selfie providers (Dojah):
 *   Runs the existing `verifyLiveness` + `verifyFaceMatch` flow with `selfieImageBase64`.
 *
 * Marks overall KYC APPROVED ONLY when identityStatus, livenessStatus, AND faceMatchStatus are ALL APPROVED.
 */
export async function submitBiometricLiveness(
  actor: { profileId: string; role: UserRole },
  input: {
    identityNumber?: string;
    selfieImageBase64?: string;
    documentImageBase64?: string;
    sandboxOutcome?: BytidDocumentSandboxOutcome;
    livenessSessionId?: string;
  },
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<AuthenticatedContextDTO> {
  const rate = await consumeDbRateLimit(
    `kyc-liveness:${actor.profileId}`,
    10,
    1000 * 60 * 15,
  );
  if (!rate.allowed) {
    throw new KycServiceError(
      `Too many liveness verification attempts. Please try again in ${Math.ceil(rate.retryAfterSeconds / 60)} minute(s).`,
      429,
      'RATE_LIMITED',
      true,
    );
  }

  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }

  const configStatus = provider.getConfigurationStatus();

  if (
    input.sandboxOutcome &&
    (!isSandboxAppModeActive() || !configStatus.supportsSandboxSimulation)
  ) {
    throw new KycServiceError(
      'Sandbox document simulation is strictly forbidden outside PAYSPLIT_APP_MODE=sandbox or with live provider keys.',
      403,
      'SANDBOX_SIMULATION_FORBIDDEN',
      false,
    );
  }

  const isDocInspectionFlow = isDocumentInspectionRecord(context.kyc);
  assertCustomerEligibleForKyc(context, {
    allowInternationalDocumentSandbox: isDocInspectionFlow,
  });

  if (
    context.kyc.identityStatus !== 'APPROVED' ||
    !context.kyc.identityType
  ) {
    throw new KycServiceError(
      'Identity verification must be approved before submitting biometric liveness and face matching.',
      400,
      'IDENTITY_VERIFICATION_REQUIRED',
    );
  }

  if (context.kyc.overallStatus === 'APPROVED') {
    throw new KycServiceError(
      'Your identity, biometric liveness, and face match verification are already approved.',
      409,
      'KYC_ALREADY_APPROVED',
    );
  }

  // Cryptographically verify continuity against Step 1 record
  const storedKycRow = await withSystemAuthDbContext(async (tx) => {
    const [row] = await tx
      .select({
        identityNumberHmac: kycVerifications.identityNumberHmac,
        identityMaskedValue: kycVerifications.identityMaskedValue,
        livenessProviderReference: kycVerifications.livenessProviderReference,
      })
      .from(kycVerifications)
      .where(eq(kycVerifications.profileId, actor.profileId))
      .limit(1);
    return row ?? null;
  });

  if (!storedKycRow?.identityNumberHmac) {
    throw new KycServiceError(
      `Your ${context.kyc.identityType} identity record must be re-verified before completing biometric liveness.`,
      400,
      'IDENTITY_VERIFICATION_REQUIRED',
      true,
    );
  }

  if (isDocInspectionFlow) {
    if (!input.documentImageBase64?.trim()) {
      throw new KycServiceError(
        'Upload your passport biodata page image to match it against your active liveness session.',
        400,
        'DOCUMENT_IMAGE_REQUIRED',
        true,
      );
    }
  } else {
    if (!input.identityNumber?.trim()) {
      throw new KycServiceError(
        `Re-enter your verified ${context.kyc.identityType} (${storedKycRow.identityMaskedValue ?? '****'}) to complete biometric face matching.`,
        400,
        'IDENTITY_NUMBER_REQUIRED',
        true,
      );
    }

    const hmacMatches = verifyKycIdentifierHmac(
      context.kyc.identityType,
      input.identityNumber,
      storedKycRow.identityNumberHmac,
    );
    if (hmacMatches === null) {
      throw new KycServiceError(
        'KYC identity continuity secret (KYC_IDENTIFIER_HMAC_SECRET) is not configured on this server.',
        503,
        'KYC_HMAC_SECRET_UNCONFIGURED',
        false,
      );
    }
    if (!hmacMatches) {
      throw new KycServiceError(
        `The ${context.kyc.identityType} entered does not match your verified identifier (${storedKycRow.identityMaskedValue ?? '****'}).`,
        400,
        'IDENTITY_NUMBER_MISMATCH',
        true,
      );
    }
  }

  const isHostedLiveness = configStatus.livenessMode === 'hosted_active_liveness';

  // -------------------------------------------------------------------------
  // Branch A: Hosted Active Liveness (Bytid)
  // -------------------------------------------------------------------------
  if (isHostedLiveness) {
    const storedSessionId = storedKycRow.livenessProviderReference?.trim() ?? '';
    if (!storedSessionId) {
      throw new KycServiceError(
        'Launch and complete an active liveness session before running face matching.',
        400,
        'LIVENESS_NOT_PASSED',
        true,
      );
    }

    if (
      input.livenessSessionId &&
      input.livenessSessionId.trim() !== storedSessionId
    ) {
      throw new KycServiceError(
        'The submitted liveness session does not match your account’s active liveness session.',
        403,
        'LIVENESS_SESSION_MISMATCH',
        false,
      );
    }

    if (typeof provider.getLivenessSessionStatus !== 'function') {
      throw new KycServiceError(
        'Active KYC provider cannot verify hosted liveness session state.',
        503,
        'PROVIDER_NOT_CONFIGURED',
        false,
      );
    }

    // Authoritative server-side liveness verification before face match
    let pollResult: LivenessSessionPollResult;
    try {
      pollResult = await provider.getLivenessSessionStatus(storedSessionId);
    } catch (error) {
      throw mapProviderErrorToServiceError(error);
    }

    const nowPoll = new Date();

    if (pollResult.sessionStatus !== 'passed' || !pollResult.usableForFaceMatch) {
      await withSystemAuthDbContext(async (tx) => {
        const existing = await ensureKycRowInSystemTx(tx, actor.profileId);
        const nextLivenessStatus = pollResult.livenessStatus;
        const nextOverallStatus = computeOverallKycStatus(
          existing.identityStatus,
          nextLivenessStatus,
          existing.faceMatchStatus === 'APPROVED' ? 'APPROVED' : 'NOT_STARTED',
        );
        const legacyStatus = mapOverallToLegacyKycStatus(
          nextOverallStatus,
          context.onboarding.profileBasicsCompleted,
        );

        await tx
          .update(kycVerifications)
          .set({
            livenessStatus: nextLivenessStatus,
            overallStatus: nextOverallStatus,
            status: legacyStatus,
            tier: 'tier_0',
            failureCode: pollResult.failureCode ?? null,
            rejectionReason: pollResult.rejectionReason ?? null,
            lastProviderEventAt: nowPoll,
            updatedAt: nowPoll,
          })
          .where(eq(kycVerifications.id, existing.id));

        await appendKycAuditEvent(tx, {
          profileId: actor.profileId,
          kycVerificationId: existing.id,
          eventType: `kyc.liveness_blocked_${pollResult.sessionStatus}`,
          actorType: 'system',
          previousOverallStatus: existing.overallStatus,
          nextOverallStatus,
          previousIdentityStatus: existing.identityStatus,
          nextIdentityStatus: existing.identityStatus,
          previousLivenessStatus: existing.livenessStatus,
          nextLivenessStatus,
          previousFaceMatchStatus: existing.faceMatchStatus,
          nextFaceMatchStatus:
            existing.faceMatchStatus === 'APPROVED' ? 'APPROVED' : 'NOT_STARTED',
          providerName: pollResult.providerName,
          providerReference: pollResult.sessionId,
          reasonCode: pollResult.failureCode ?? 'LIVENESS_NOT_PASSED',
          summary: pollResult.summary,
        });
      });

      if (pollResult.sessionStatus === 'expired') {
        throw new KycServiceError(
          pollResult.rejectionReason ??
            'Your active liveness session expired. Please launch a fresh liveness session.',
          400,
          'LIVENESS_SESSION_EXPIRED',
          true,
        );
      }

      throw new KycServiceError(
        pollResult.rejectionReason ??
          'Active liveness verification has not passed or is not usable for face matching yet.',
        400,
        pollResult.failureCode ?? 'LIVENESS_NOT_PASSED',
        true,
      );
    }

    // Authoritatively resolve any sandbox fixture used during Step 1 from the audit trail
    // so Step 3 face-match compares against the exact synthetic fixture without modifying user profile
    const activeSandboxFixture =
      isSandboxAppModeActive() &&
      configStatus.environment === 'sandbox' &&
      configStatus.providerName === 'bytid'
        ? await resolveActiveSandboxFixtureForProfile(
            actor.profileId,
            context.kyc.providerReference,
          )
        : null;

    // Liveness is authoritatively passed AND usable_for_face_match === true -> run liveness-backed face match
    let faceMatchResult;
    try {
      faceMatchResult = await provider.verifyFaceMatch({
        profileId: actor.profileId,
        identityType: context.kyc.identityType,
        identityNumber: input.identityNumber,
        passportMode: isDocInspectionFlow
          ? 'document_inspection'
          : context.kyc.identityType === 'PASSPORT'
            ? 'nigerian_registry'
            : undefined,
        documentImageBase64: input.documentImageBase64,
        sandboxOutcome: input.sandboxOutcome,
        expectedFirstName: activeSandboxFixture
          ? activeSandboxFixture.expectedFirstName
          : context.profile.firstName,
        expectedLastName: activeSandboxFixture
          ? activeSandboxFixture.expectedLastName
          : context.profile.lastName,
        livenessSessionId: storedSessionId,
        existingReference: context.kyc.providerReference,
      });
    } catch (error) {
      throw mapProviderErrorToServiceError(error);
    }

    const now = new Date();
    await withSystemAuthDbContext(async (tx) => {
      const existing = await ensureKycRowInSystemTx(tx, actor.profileId);

      const nextLivenessStatus: VerificationStatus = 'APPROVED';
      // Defense-in-depth: international passport document inspection is NEVER registry-verified
      // and must never resolve into tier_1 APPROVED financial eligibility.
      const nextFaceMatchStatus: VerificationStatus =
        isDocInspectionFlow && faceMatchResult.faceMatchStatus === 'APPROVED'
          ? 'PENDING_REVIEW'
          : faceMatchResult.faceMatchStatus;
      const nextOverallStatus = computeOverallKycStatus(
        existing.identityStatus,
        nextLivenessStatus,
        nextFaceMatchStatus,
      );
      const legacyStatus = mapOverallToLegacyKycStatus(
        nextOverallStatus,
        context.onboarding.profileBasicsCompleted,
      );

      await tx
        .update(kycVerifications)
        .set({
          livenessStatus: nextLivenessStatus,
          livenessProviderReference: storedSessionId,
          livenessVerifiedAt: existing.livenessVerifiedAt ?? now,
          faceMatchStatus: nextFaceMatchStatus,
          faceMatchProviderReference: faceMatchResult.providerReference,
          faceMatchVerifiedAt:
            nextFaceMatchStatus === 'APPROVED'
              ? now
              : existing.faceMatchVerifiedAt,
          overallStatus: nextOverallStatus,
          status: legacyStatus,
          tier:
            nextOverallStatus === 'APPROVED' && !isDocInspectionFlow
              ? 'tier_1'
              : 'tier_0',
          failureCode: faceMatchResult.failureCode ?? null,
          rejectionReason: faceMatchResult.rejectionReason ?? null,
          reviewedAt:
            nextOverallStatus === 'APPROVED' || nextOverallStatus === 'REJECTED'
              ? now
              : existing.reviewedAt,
          lastProviderEventAt: now,
          attemptCount: existing.attemptCount + 1,
          updatedAt: now,
        })
        .where(eq(kycVerifications.id, existing.id));

      await syncOnboardingProgressForKyc(tx, {
        profileId: actor.profileId,
        emailVerified: context.onboarding.emailVerified,
        profileBasicsCompleted: context.onboarding.profileBasicsCompleted,
        identityStatus: existing.identityStatus,
        livenessStatus: nextLivenessStatus,
        faceMatchStatus: nextFaceMatchStatus,
        now,
      });

      const biometricTraceTag = formatKycAuditTraceTag({
        mode: isSandboxAppModeActive() ? 'sandbox' : 'live',
        fixture: activeSandboxFixture,
      });
      await appendKycAuditEvent(tx, {
        profileId: actor.profileId,
        kycVerificationId: existing.id,
        eventType: `kyc.biometric_${nextOverallStatus.toLowerCase()}`,
        actorType: 'customer',
        previousOverallStatus: existing.overallStatus,
        nextOverallStatus,
        previousIdentityStatus: existing.identityStatus,
        nextIdentityStatus: existing.identityStatus,
        previousLivenessStatus: existing.livenessStatus,
        nextLivenessStatus,
        previousFaceMatchStatus: existing.faceMatchStatus,
        nextFaceMatchStatus,
        providerName: faceMatchResult.providerName,
        providerReference: faceMatchResult.providerReference,
        reasonCode: faceMatchResult.failureCode ?? null,
        summary: `${pollResult.summary} ${faceMatchResult.summary} ${biometricTraceTag}`,
      });
    });

    const updated = await getAuthenticatedContextByProfileId(
      actor.profileId,
      actor,
    );
    if (!updated) {
      throw new Error('Failed to reload account context after biometric face match.');
    }
    if (
      updated.kyc.overallStatus === 'APPROVED' ||
      updated.kyc.overallStatus === 'REJECTED'
    ) {
      const approved = updated.kyc.overallStatus === 'APPROVED';
      void notifyCustomerByProfileId({
        profileId: actor.profileId,
        preferenceKey: 'kycStatusUpdates',
        kind: 'kyc_status_update',
        subject: approved
          ? 'PaySplit KYC approved — your account is verified'
          : 'PaySplit KYC update — action required',
        text: approved
          ? 'Your Nigerian identity and biometric liveness verification have been approved. You can now provision your dedicated salary collection account and execute automated salary splits.'
          : `Your identity verification could not be approved${updated.kyc.rejectionReason ? `: ${updated.kyc.rejectionReason}` : '.'} Sign in to PaySplit to review and retry.`,
      });
    }
    return updated;
  }

  // -------------------------------------------------------------------------
  // Branch B: Passive Selfie Liveness (Dojah)
  // -------------------------------------------------------------------------
  if (!input.selfieImageBase64) {
    throw new KycServiceError(
      'A captured live selfie image is required for biometric liveness and face matching.',
      400,
      'SELFIE_REQUIRED',
      true,
    );
  }

  // 1. Run passive anti-spoofing liveness check first (POST /api/v1/ml/liveness)
  let livenessResult;
  try {
    livenessResult = await provider.verifyLiveness({
      profileId: actor.profileId,
      providerReference: context.kyc.providerReference,
      selfieImageBase64: input.selfieImageBase64,
    });
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  // 2. If liveness passed (or flagged for review), compare live selfie against official BVN/NIN photo
  let faceMatchResult:
    | Awaited<ReturnType<KycVerificationProvider['verifyFaceMatch']>>
    | null = null;
  if (livenessResult.livenessStatus !== 'REJECTED') {
    try {
      faceMatchResult = await provider.verifyFaceMatch({
        profileId: actor.profileId,
        identityType: context.kyc.identityType,
        identityNumber: input.identityNumber,
        expectedFirstName: context.profile.firstName,
        expectedLastName: context.profile.lastName,
        selfieImageBase64: input.selfieImageBase64,
        existingReference: context.kyc.providerReference,
      });
    } catch (error) {
      throw mapProviderErrorToServiceError(error);
    }
  }

  const now = new Date();

  await withSystemAuthDbContext(async (tx) => {
    const existing = await ensureKycRowInSystemTx(tx, actor.profileId);

    const nextLivenessStatus = livenessResult.livenessStatus;
    const nextFaceMatchStatus: VerificationStatus = faceMatchResult
      ? faceMatchResult.faceMatchStatus
      : existing.faceMatchStatus === 'APPROVED'
        ? 'APPROVED'
        : 'NOT_STARTED';

    const nextOverallStatus = computeOverallKycStatus(
      existing.identityStatus,
      nextLivenessStatus,
      nextFaceMatchStatus,
    );
    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      context.onboarding.profileBasicsCompleted,
    );

    const effectiveFailureCode =
      livenessResult.failureCode ?? faceMatchResult?.failureCode ?? null;
    const effectiveRejectionReason =
      livenessResult.rejectionReason ?? faceMatchResult?.rejectionReason ?? null;

    await tx
      .update(kycVerifications)
      .set({
        livenessStatus: nextLivenessStatus,
        livenessProviderReference: livenessResult.providerReference,
        livenessVerifiedAt:
          nextLivenessStatus === 'APPROVED' ? now : existing.livenessVerifiedAt,
        faceMatchStatus: nextFaceMatchStatus,
        faceMatchProviderReference:
          faceMatchResult?.providerReference ??
          existing.faceMatchProviderReference,
        faceMatchVerifiedAt:
          nextFaceMatchStatus === 'APPROVED'
            ? now
            : existing.faceMatchVerifiedAt,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        tier: nextOverallStatus === 'APPROVED' ? 'tier_1' : 'tier_0',
        failureCode: effectiveFailureCode,
        rejectionReason: effectiveRejectionReason,
        reviewedAt:
          nextOverallStatus === 'APPROVED' || nextOverallStatus === 'REJECTED'
            ? now
            : existing.reviewedAt,
        attemptCount: existing.attemptCount + 1,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, existing.id));

    await syncOnboardingProgressForKyc(tx, {
      profileId: actor.profileId,
      emailVerified: context.onboarding.emailVerified,
      profileBasicsCompleted: context.onboarding.profileBasicsCompleted,
      identityStatus: existing.identityStatus,
      livenessStatus: nextLivenessStatus,
      faceMatchStatus: nextFaceMatchStatus,
      now,
    });

    await appendKycAuditEvent(tx, {
      profileId: actor.profileId,
      kycVerificationId: existing.id,
      eventType: faceMatchResult
        ? `kyc.biometric_${nextOverallStatus.toLowerCase()}`
        : `kyc.liveness_${nextLivenessStatus.toLowerCase()}`,
      actorType: 'customer',
      previousOverallStatus: existing.overallStatus,
      nextOverallStatus,
      previousIdentityStatus: existing.identityStatus,
      nextIdentityStatus: existing.identityStatus,
      previousLivenessStatus: existing.livenessStatus,
      nextLivenessStatus,
      previousFaceMatchStatus: existing.faceMatchStatus,
      nextFaceMatchStatus,
      providerName: faceMatchResult?.providerName ?? livenessResult.providerName,
      providerReference:
        faceMatchResult?.providerReference ?? livenessResult.providerReference,
      reasonCode: effectiveFailureCode,
      summary: faceMatchResult
        ? `${livenessResult.summary} ${faceMatchResult.summary}`
        : livenessResult.summary,
    });
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Failed to reload account context after biometric submission.');
  }
  if (
    updated.kyc.overallStatus === 'APPROVED' ||
    updated.kyc.overallStatus === 'REJECTED'
  ) {
    const approved = updated.kyc.overallStatus === 'APPROVED';
    void notifyCustomerByProfileId({
      profileId: actor.profileId,
      preferenceKey: 'kycStatusUpdates',
      kind: 'kyc_status_update',
      subject: approved
        ? 'PaySplit KYC approved — your account is verified'
        : 'PaySplit KYC update — action required',
      text: approved
        ? 'Your Nigerian identity and biometric liveness verification have been approved. You can now provision your dedicated salary collection account and execute automated salary splits.'
        : `Your identity verification could not be approved${updated.kyc.rejectionReason ? `: ${updated.kyc.rejectionReason}` : '.'} Sign in to PaySplit to review and retry.`,
    });
  }
  return updated;
}

/**
 * Reconciles pending KYC status directly against the active provider's status endpoint
 * (or hosted active-liveness polling endpoint for Bytid).
 */
export async function refreshVerificationStatusForCustomer(
  actor: { profileId: string; role: UserRole },
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<AuthenticatedContextDTO> {
  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }

  if (
    provider.getConfigurationStatus().livenessMode === 'hosted_active_liveness' &&
    context.kyc.livenessProviderReference &&
    typeof provider.getLivenessSessionStatus === 'function'
  ) {
    const polled = await pollBiometricLivenessSession(actor, provider);
    return polled.context;
  }

  if (!context.kyc.providerReference) {
    throw new KycServiceError(
      'No provider verification reference exists yet to refresh.',
      400,
      'NO_VERIFICATION_REFERENCE',
    );
  }

  let statusResult;
  try {
    statusResult = await provider.getVerificationStatus(
      context.kyc.providerReference,
    );
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  const now = new Date();

  await withSystemAuthDbContext(async (tx) => {
    const existing = await ensureKycRowInSystemTx(tx, actor.profileId);

    const nextIdentityStatus =
      statusResult.identityStatus ?? existing.identityStatus;
    const nextLivenessStatus =
      statusResult.livenessStatus ?? existing.livenessStatus;
    const nextFaceMatchStatus =
      statusResult.faceMatchStatus ?? existing.faceMatchStatus;
    const nextOverallStatus = computeOverallKycStatus(
      nextIdentityStatus,
      nextLivenessStatus,
      nextFaceMatchStatus,
    );
    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      context.onboarding.profileBasicsCompleted,
    );

    const transition = shouldApplyWebhookStateTransition({
      currentStatus: existing.overallStatus,
      incomingStatus: nextOverallStatus,
      lastEventAt: existing.lastProviderEventAt,
      incomingEventAt: statusResult.eventTimestamp,
    });

    if (!transition.apply) {
      return;
    }

    await tx
      .update(kycVerifications)
      .set({
        identityStatus: nextIdentityStatus,
        identityVerifiedAt:
          nextIdentityStatus === 'APPROVED' && !existing.identityVerifiedAt
            ? now
            : existing.identityVerifiedAt,
        livenessStatus: nextLivenessStatus,
        livenessVerifiedAt:
          nextLivenessStatus === 'APPROVED' && !existing.livenessVerifiedAt
            ? now
            : existing.livenessVerifiedAt,
        faceMatchStatus: nextFaceMatchStatus,
        faceMatchVerifiedAt:
          nextFaceMatchStatus === 'APPROVED' && !existing.faceMatchVerifiedAt
            ? now
            : existing.faceMatchVerifiedAt,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        tier: nextOverallStatus === 'APPROVED' ? 'tier_1' : existing.tier,
        failureCode: statusResult.failureCode ?? existing.failureCode,
        rejectionReason: statusResult.rejectionReason ?? existing.rejectionReason,
        reviewedAt:
          nextOverallStatus === 'APPROVED' || nextOverallStatus === 'REJECTED'
            ? now
            : existing.reviewedAt,
        lastProviderEventAt: statusResult.eventTimestamp,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, existing.id));

    await syncOnboardingProgressForKyc(tx, {
      profileId: actor.profileId,
      emailVerified: context.onboarding.emailVerified,
      profileBasicsCompleted: context.onboarding.profileBasicsCompleted,
      identityStatus: nextIdentityStatus,
      livenessStatus: nextLivenessStatus,
      faceMatchStatus: nextFaceMatchStatus,
      now,
    });

    await appendKycAuditEvent(tx, {
      profileId: actor.profileId,
      kycVerificationId: existing.id,
      eventType: 'kyc.status_refreshed',
      actorType: 'system',
      previousOverallStatus: existing.overallStatus,
      nextOverallStatus,
      previousIdentityStatus: existing.identityStatus,
      nextIdentityStatus,
      previousLivenessStatus: existing.livenessStatus,
      nextLivenessStatus,
      previousFaceMatchStatus: existing.faceMatchStatus,
      nextFaceMatchStatus,
      providerName: statusResult.providerName,
      providerReference: statusResult.providerReference,
      reasonCode: statusResult.failureCode ?? null,
      summary: statusResult.summary,
    });
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Failed to reload account context after status refresh.');
  }
  return updated;
}

/**
 * Verifies, deduplicates, and safely applies asynchronous provider webhook notifications.
 * Guarantees:
 * - Signature verification via provider adapter over exact raw request body
 * - Idempotent duplicate event prevention via unique `provider_event_id`
 * - Safe out-of-order protection so stale events cannot regress newer states
 * - Immutable audit logging without persisting raw PII
 */
export async function processKycProviderWebhook(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  provider: KycVerificationProvider = getKycVerificationProvider(),
): Promise<{
  accepted: boolean;
  duplicate: boolean;
  processingStatus: 'processed' | 'duplicate' | 'ignored_out_of_order' | 'unmatched';
  providerEventId: string;
}> {
  let event;
  try {
    event = await provider.handleVerificationWebhook(rawBody, headers);
  } catch (error) {
    throw mapProviderErrorToServiceError(error);
  }

  const now = new Date();

  const webhookResult = await withSystemAuthDbContext(async (tx) => {
    // Atomic deduplication via ON CONFLICT DO NOTHING on unique provider_event_id
    const insertedEvents = await tx
      .insert(kycWebhookEvents)
      .values({
        providerName: event.providerName,
        providerEventId: event.providerEventId,
        providerReference: event.providerReference,
        eventType: event.eventType,
        eventTimestamp: event.eventTimestamp,
        signatureVerified: true,
        processingStatus: 'processing',
        sanitizedSummary: event.sanitizedSummary,
        receivedAt: now,
      })
      .onConflictDoNothing({ target: kycWebhookEvents.providerEventId })
      .returning({ id: kycWebhookEvents.id });

    if (insertedEvents.length === 0) {
      return {
        accepted: true,
        duplicate: true,
        processingStatus: 'duplicate' as const,
        providerEventId: event.providerEventId,
      };
    }

    const webhookEventRowId = insertedEvents[0].id;

    const [kycRow] = await tx
      .select()
      .from(kycVerifications)
      .where(
        or(
          eq(kycVerifications.providerReference, event.providerReference),
          eq(kycVerifications.identityProviderReference, event.providerReference),
          eq(kycVerifications.livenessProviderReference, event.providerReference),
          eq(kycVerifications.faceMatchProviderReference, event.providerReference),
        ),
      )
      .limit(1);

    if (!kycRow) {
      await tx
        .update(kycWebhookEvents)
        .set({
          processingStatus: 'unmatched',
          processedAt: now,
        })
        .where(eq(kycWebhookEvents.id, webhookEventRowId));

      return {
        accepted: true,
        duplicate: false,
        processingStatus: 'unmatched' as const,
        providerEventId: event.providerEventId,
      };
    }

    const nextIdentityStatus = event.identityStatus ?? kycRow.identityStatus;
    const nextLivenessStatus = event.livenessStatus ?? kycRow.livenessStatus;
    const nextFaceMatchStatus = event.faceMatchStatus ?? kycRow.faceMatchStatus;
    const nextOverallStatus = computeOverallKycStatus(
      nextIdentityStatus,
      nextLivenessStatus,
      nextFaceMatchStatus,
    );

    const transition = shouldApplyWebhookStateTransition({
      currentStatus: kycRow.overallStatus,
      incomingStatus: nextOverallStatus,
      lastEventAt: kycRow.lastProviderEventAt,
      incomingEventAt: event.eventTimestamp,
    });

    if (!transition.apply) {
      await tx
        .update(kycWebhookEvents)
        .set({
          processingStatus: 'ignored_out_of_order',
          processedAt: now,
        })
        .where(eq(kycWebhookEvents.id, webhookEventRowId));

      await appendKycAuditEvent(tx, {
        profileId: kycRow.profileId,
        kycVerificationId: kycRow.id,
        eventType: 'kyc.webhook_ignored_out_of_order',
        actorType: 'provider_webhook',
        previousOverallStatus: kycRow.overallStatus,
        nextOverallStatus: kycRow.overallStatus,
        previousIdentityStatus: kycRow.identityStatus,
        nextIdentityStatus: kycRow.identityStatus,
        previousLivenessStatus: kycRow.livenessStatus,
        nextLivenessStatus: kycRow.livenessStatus,
        previousFaceMatchStatus: kycRow.faceMatchStatus,
        nextFaceMatchStatus: kycRow.faceMatchStatus,
        providerName: event.providerName,
        providerReference: event.providerReference,
        reasonCode: transition.reason,
        summary: `Ignored out-of-order webhook event ${event.providerEventId} (${transition.reason}).`,
      });

      return {
        accepted: true,
        duplicate: false,
        processingStatus: 'ignored_out_of_order' as const,
        providerEventId: event.providerEventId,
      };
    }

    const [onboardingRow] = await tx
      .select()
      .from(onboardingProgress)
      .where(eq(onboardingProgress.profileId, kycRow.profileId))
      .limit(1);

    const legacyStatus = mapOverallToLegacyKycStatus(
      nextOverallStatus,
      Boolean(onboardingRow?.profileBasicsCompleted),
    );

    await tx
      .update(kycVerifications)
      .set({
        identityStatus: nextIdentityStatus,
        identityVerifiedAt:
          nextIdentityStatus === 'APPROVED' && !kycRow.identityVerifiedAt
            ? now
            : kycRow.identityVerifiedAt,
        livenessStatus: nextLivenessStatus,
        livenessVerifiedAt:
          nextLivenessStatus === 'APPROVED' && !kycRow.livenessVerifiedAt
            ? now
            : kycRow.livenessVerifiedAt,
        faceMatchStatus: nextFaceMatchStatus,
        faceMatchVerifiedAt:
          nextFaceMatchStatus === 'APPROVED' && !kycRow.faceMatchVerifiedAt
            ? now
            : kycRow.faceMatchVerifiedAt,
        overallStatus: nextOverallStatus,
        status: legacyStatus,
        tier: nextOverallStatus === 'APPROVED' ? 'tier_1' : 'tier_0',
        failureCode: event.failureCode ?? kycRow.failureCode,
        rejectionReason: event.rejectionReason ?? kycRow.rejectionReason,
        reviewedAt:
          nextOverallStatus === 'APPROVED' || nextOverallStatus === 'REJECTED'
            ? now
            : kycRow.reviewedAt,
        lastProviderEventAt: event.eventTimestamp,
        updatedAt: now,
      })
      .where(eq(kycVerifications.id, kycRow.id));

    if (onboardingRow) {
      await syncOnboardingProgressForKyc(tx, {
        profileId: kycRow.profileId,
        emailVerified: onboardingRow.emailVerified,
        profileBasicsCompleted: onboardingRow.profileBasicsCompleted,
        identityStatus: nextIdentityStatus,
        livenessStatus: nextLivenessStatus,
        faceMatchStatus: nextFaceMatchStatus,
        now,
      });
    }

    await appendKycAuditEvent(tx, {
      profileId: kycRow.profileId,
      kycVerificationId: kycRow.id,
      eventType: `kyc.webhook_${event.eventType}`,
      actorType: 'provider_webhook',
      previousOverallStatus: kycRow.overallStatus,
      nextOverallStatus,
      previousIdentityStatus: kycRow.identityStatus,
      nextIdentityStatus,
      previousLivenessStatus: kycRow.livenessStatus,
      nextLivenessStatus,
      previousFaceMatchStatus: kycRow.faceMatchStatus,
      nextFaceMatchStatus,
      providerName: event.providerName,
      providerReference: event.providerReference,
      reasonCode: event.failureCode ?? null,
      summary: event.sanitizedSummary,
    });

    await tx
      .update(kycWebhookEvents)
      .set({
        processingStatus: 'processed',
        processedAt: now,
      })
      .where(eq(kycWebhookEvents.id, webhookEventRowId));

    return {
      accepted: true,
      duplicate: false,
      processingStatus: 'processed' as const,
      providerEventId: event.providerEventId,
      notifiableTransition:
        nextOverallStatus !== kycRow.overallStatus &&
        (nextOverallStatus === 'APPROVED' || nextOverallStatus === 'REJECTED')
          ? {
              profileId: kycRow.profileId,
              status: nextOverallStatus,
              reason: event.rejectionReason ?? null,
            }
          : null,
    };
  });

  if (
    'notifiableTransition' in webhookResult &&
    webhookResult.notifiableTransition
  ) {
    const t = webhookResult.notifiableTransition;
    const approved = t.status === 'APPROVED';
    void notifyCustomerByProfileId({
      profileId: t.profileId,
      preferenceKey: 'kycStatusUpdates',
      kind: 'kyc_status_update',
      subject: approved
        ? 'PaySplit KYC approved — your account is verified'
        : 'PaySplit KYC update — action required',
      text: approved
        ? 'Your Nigerian identity and biometric liveness verification have been approved. You can now provision your dedicated salary collection account and execute automated salary splits.'
        : `Your identity verification could not be approved${t.reason ? `: ${t.reason}` : '.'} Sign in to PaySplit to review and retry.`,
    });
  }

  return {
    accepted: webhookResult.accepted,
    duplicate: webhookResult.duplicate,
    processingStatus: webhookResult.processingStatus,
    providerEventId: webhookResult.providerEventId,
  };
}
