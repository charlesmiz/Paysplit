import { eq } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  kycVerifications,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  userRoles,
} from '../../db/schema.ts';
import { evaluateFinancialEligibility } from '../../lib/security/access-control.ts';
import { normalizeAndValidatePhone } from '../../shared/constants/countries.ts';
import type {
  AuthenticatedContextDTO,
  UserRole,
} from '../../shared/types/domain.ts';

export function buildAuthenticatedContext(record: {
  profile: typeof profiles.$inferSelect;
  roleRow: typeof userRoles.$inferSelect | null;
  onboardingRow: typeof onboardingProgress.$inferSelect | null;
  kycRow: typeof kycVerifications.$inferSelect | null;
  salaryRow: typeof salaryCollectionAccounts.$inferSelect | null;
}): AuthenticatedContextDTO {
  const role: UserRole = record.roleRow?.role ?? 'customer';
  const onboarding = record.onboardingRow ?? {
    currentStep: 'email_verification' as const,
    emailVerified: Boolean(record.profile.emailVerifiedAt),
    profileBasicsCompleted: false,
    profileBasicsSkipped: false,
    kycIdentityCompleted: false,
    kycLivenessCompleted: false,
    completedAt: null,
  };

  const kyc = record.kycRow ?? {
    status: 'not_started' as const,
    overallStatus: 'NOT_STARTED' as const,
    identityType: null,
    identityStatus: 'NOT_STARTED' as const,
    identityMaskedValue: null,
    identityVerifiedAt: null,
    livenessStatus: 'NOT_STARTED' as const,
    livenessVerifiedAt: null,
    faceMatchStatus: 'NOT_STARTED' as const,
    faceMatchVerifiedAt: null,
    challengeReference: null,
    challengeExpiresAt: null,
    providerName: null,
    providerReference: null,
    livenessProviderReference: null,
    failureCode: null,
    attemptCount: 0,
    tier: 'tier_0',
    submittedAt: null,
    reviewedAt: null,
    rejectionReason: null,
  };

  const salaryAccount = record.salaryRow ?? {
    status: 'not_provisioned' as const,
    currency: 'NGN',
    accountNumber: null,
    accountName: null,
    bankName: null,
    bankCode: null,
    providerName: null,
    providerReference: null,
    failureCode: null,
    failureReason: null,
    provisionedAt: null,
    lastSyncedAt: null,
  };

  const financialEligibility = evaluateFinancialEligibility({
    emailVerifiedAt: record.profile.emailVerifiedAt,
    accountStatus: record.profile.accountStatus,
    profileBasicsCompleted: onboarding.profileBasicsCompleted,
    kycStatus: kyc.status,
    kycOverallStatus: kyc.overallStatus,
    kycIdentityStatus: kyc.identityStatus,
    kycLivenessStatus: kyc.livenessStatus,
    kycFaceMatchStatus: kyc.faceMatchStatus,
    salaryAccountStatus: salaryAccount.status,
  });

  return {
    profile: {
      id: record.profile.id,
      email: record.profile.email,
      firstName: record.profile.firstName,
      lastName: record.profile.lastName,
      countryCode: record.profile.countryCode,
      phoneNumber: record.profile.phoneNumber,
      emailVerifiedAt: record.profile.emailVerifiedAt
        ? record.profile.emailVerifiedAt.toISOString()
        : null,
      accountStatus: record.profile.accountStatus,
      createdAt: record.profile.createdAt.toISOString(),
      updatedAt: record.profile.updatedAt.toISOString(),
    },
    role,
    onboarding: {
      currentStep: onboarding.currentStep,
      emailVerified: onboarding.emailVerified,
      profileBasicsCompleted: onboarding.profileBasicsCompleted,
      profileBasicsSkipped: onboarding.profileBasicsSkipped,
      kycIdentityCompleted: onboarding.kycIdentityCompleted,
      kycLivenessCompleted: onboarding.kycLivenessCompleted,
      completedAt: onboarding.completedAt
        ? onboarding.completedAt.toISOString()
        : null,
    },
    kyc: {
      status: kyc.status,
      overallStatus: kyc.overallStatus,
      identityType: kyc.identityType,
      identityStatus: kyc.identityStatus,
      identityMaskedValue: kyc.identityMaskedValue,
      identityVerifiedAt: kyc.identityVerifiedAt
        ? kyc.identityVerifiedAt.toISOString()
        : null,
      livenessStatus: kyc.livenessStatus,
      livenessVerifiedAt: kyc.livenessVerifiedAt
        ? kyc.livenessVerifiedAt.toISOString()
        : null,
      faceMatchStatus: kyc.faceMatchStatus,
      faceMatchVerifiedAt: kyc.faceMatchVerifiedAt
        ? kyc.faceMatchVerifiedAt.toISOString()
        : null,
      challengeRequired:
        kyc.identityStatus === 'ACTION_REQUIRED' &&
        Boolean(kyc.challengeReference),
      challengeExpiresAt: kyc.challengeExpiresAt
        ? kyc.challengeExpiresAt.toISOString()
        : null,
      providerName: kyc.providerName,
      providerReference: kyc.providerReference,
      livenessProviderReference: kyc.livenessProviderReference ?? null,
      failureCode: kyc.failureCode,
      attemptCount: kyc.attemptCount,
      tier: kyc.tier,
      submittedAt: kyc.submittedAt ? kyc.submittedAt.toISOString() : null,
      reviewedAt: kyc.reviewedAt ? kyc.reviewedAt.toISOString() : null,
      rejectionReason: kyc.rejectionReason,
    },
    salaryAccount: {
      status: salaryAccount.status,
      currency: salaryAccount.currency,
      accountNumber: salaryAccount.accountNumber ?? null,
      accountName: salaryAccount.accountName ?? null,
      bankName: salaryAccount.bankName ?? null,
      bankCode: salaryAccount.bankCode ?? null,
      providerName: salaryAccount.providerName ?? null,
      providerReference: salaryAccount.providerReference ?? null,
      failureCode: salaryAccount.failureCode ?? null,
      failureReason: salaryAccount.failureReason ?? null,
      provisionedAt: salaryAccount.provisionedAt
        ? salaryAccount.provisionedAt.toISOString()
        : null,
      lastSyncedAt: salaryAccount.lastSyncedAt
        ? salaryAccount.lastSyncedAt.toISOString()
        : null,
    },
    financialEligibility,
  };
}

async function queryContextInTx(
  tx: PaySplitDbTx,
  profileId: string,
): Promise<AuthenticatedContextDTO | null> {
  const [profile] = await tx
    .select()
    .from(profiles)
    .where(eq(profiles.id, profileId))
    .limit(1);

  if (!profile) {
    return null;
  }

  const [roleRow] = await tx
    .select()
    .from(userRoles)
    .where(eq(userRoles.profileId, profile.id))
    .limit(1);

  const [onboardingRow] = await tx
    .select()
    .from(onboardingProgress)
    .where(eq(onboardingProgress.profileId, profile.id))
    .limit(1);

  const [kycRow] = await tx
    .select()
    .from(kycVerifications)
    .where(eq(kycVerifications.profileId, profile.id))
    .limit(1);

  const [salaryRow] = await tx
    .select()
    .from(salaryCollectionAccounts)
    .where(eq(salaryCollectionAccounts.profileId, profile.id))
    .limit(1);

  return buildAuthenticatedContext({
    profile,
    roleRow: roleRow ?? null,
    onboardingRow: onboardingRow ?? null,
    kycRow: kycRow ?? null,
    salaryRow: salaryRow ?? null,
  });
}

/**
 * Hydrates a profile inside an explicit PostgreSQL RLS context.
 * When `actor` is provided, PostgreSQL itself enforces ownership / admin visibility.
 */
export async function getAuthenticatedContextByProfileId(
  profileId: string,
  actor?: { profileId: string; role: UserRole },
): Promise<AuthenticatedContextDTO | null> {
  try {
    if (actor) {
      return await withActorDbContext(actor, (tx) =>
        queryContextInTx(tx, profileId),
      );
    }
    return await withSystemAuthDbContext((tx) =>
      queryContextInTx(tx, profileId),
    );
  } catch (error) {
    console.error('Failed to load authenticated context:', error);
    throw new Error('Unable to load account details. Please try again.', {
      cause: error,
    });
  }
}

export async function updateOwnProfile(
  actor: { profileId: string; role: UserRole },
  input: {
    firstName: string;
    lastName: string;
    countryCode?: string;
    phoneNumber?: string;
  },
): Promise<AuthenticatedContextDTO> {
  try {
    let normalizedPhone: string | undefined;
    if (input.phoneNumber && input.countryCode) {
      const checked = normalizeAndValidatePhone(
        input.countryCode,
        input.phoneNumber,
      );
      if (!checked.valid) {
        throw new Error(checked.error);
      }
      normalizedPhone = checked.e164;
    }

    const updated = await withActorDbContext(actor, async (tx) => {
      await tx
        .update(profiles)
        .set({
          firstName: input.firstName,
          lastName: input.lastName,
          ...(input.countryCode ? { countryCode: input.countryCode } : {}),
          ...(normalizedPhone ? { phoneNumber: normalizedPhone } : {}),
          updatedAt: new Date(),
        })
        .where(eq(profiles.id, actor.profileId));

      return queryContextInTx(tx, actor.profileId);
    });

    if (!updated) {
      throw new Error('Profile not found.');
    }
    return updated;
  } catch (error) {
    console.error('Failed to update profile:', error);
    if (error instanceof Error && error.message.includes('valid')) {
      throw error;
    }
    throw new Error('Unable to update profile settings. Please try again.', {
      cause: error,
    });
  }
}
