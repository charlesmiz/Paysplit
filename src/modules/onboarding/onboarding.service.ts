import { eq } from 'drizzle-orm';
import { withActorDbContext, withSystemAuthDbContext } from '../../db/index.ts';
import {
  kycVerifications,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
} from '../../db/schema.ts';
import { resolveNextOnboardingStep } from '../../lib/security/access-control.ts';
import {
  getCountryByCode,
  normalizeAndValidatePhone,
} from '../../shared/constants/countries.ts';
import type {
  AuthenticatedContextDTO,
  UserRole,
} from '../../shared/types/domain.ts';
import { AuthServiceError } from '../auth/auth.service.ts';
import { getAuthenticatedContextByProfileId } from '../users/users.service.ts';

/**
 * Saves Profile Basics (country + validated phone number) under the customer's
 * own PostgreSQL RLS context. Requires verified email first; never approves KYC.
 */
export async function completeProfileBasics(
  actor: { profileId: string; role: UserRole },
  input: { countryCode: string; phoneNumber: string },
): Promise<AuthenticatedContextDTO> {
  const existing = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!existing) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }

  if (!existing.onboarding.emailVerified) {
    throw new AuthServiceError(
      'Verify your email address before completing your profile setup.',
      403,
      'EMAIL_NOT_VERIFIED',
    );
  }

  const country = getCountryByCode(input.countryCode);
  if (!country) {
    throw new AuthServiceError(
      'Selected country is not currently supported.',
      400,
      'UNSUPPORTED_COUNTRY',
    );
  }

  const normalizedPhone = normalizeAndValidatePhone(
    country.code,
    input.phoneNumber,
  );
  if (!normalizedPhone.valid) {
    throw new AuthServiceError(
      normalizedPhone.error,
      400,
      'INVALID_PHONE_NUMBER',
    );
  }

  const now = new Date();

  try {
    const nextStep = resolveNextOnboardingStep({
      emailVerified: true,
      profileBasicsCompleted: true,
      kycIdentityCompleted: existing.onboarding.kycIdentityCompleted,
      kycLivenessCompleted: existing.onboarding.kycLivenessCompleted,
    });

    await withActorDbContext(actor, async (tx) => {
      await tx
        .update(profiles)
        .set({
          countryCode: country.code,
          phoneNumber: normalizedPhone.e164,
          updatedAt: now,
        })
        .where(eq(profiles.id, actor.profileId));

      await tx
        .update(onboardingProgress)
        .set({
          profileBasicsCompleted: true,
          profileBasicsSkipped: false,
          currentStep: nextStep,
          updatedAt: now,
        })
        .where(eq(onboardingProgress.profileId, actor.profileId));
    });

    // salary_collection_accounts and kyc_verifications UPDATE policies are strictly
    // restricted to system_auth so customers cannot self-approve KYC or alter account numbers.
    // Execute the server-controlled onboarding transition under system_auth and assert 1 row updated.
    await withSystemAuthDbContext(async (tx) => {
      const updatedSalaryRows = await tx
        .update(salaryCollectionAccounts)
        .set({
          currency: country.currency,
          status:
            existing.salaryAccount.status === 'not_provisioned'
              ? 'pending_kyc'
              : existing.salaryAccount.status,
          updatedAt: now,
        })
        .where(eq(salaryCollectionAccounts.profileId, actor.profileId))
        .returning({ id: salaryCollectionAccounts.id });

      if (updatedSalaryRows.length !== 1) {
        throw new Error(
          `Expected exactly 1 salary_collection_accounts row updated for profile ${actor.profileId}, got ${updatedSalaryRows.length}.`,
        );
      }

      if (existing.kyc.status === 'not_started') {
        const updatedKycRows = await tx
          .update(kycVerifications)
          .set({
            status: 'pending_submission',
            updatedAt: now,
          })
          .where(eq(kycVerifications.profileId, actor.profileId))
          .returning({ id: kycVerifications.id });

        if (updatedKycRows.length !== 1) {
          throw new Error(
            `Expected exactly 1 kyc_verifications row updated for profile ${actor.profileId}, got ${updatedKycRows.length}.`,
          );
        }
      }
    });

    const updated = await getAuthenticatedContextByProfileId(
      actor.profileId,
      actor,
    );
    if (!updated) {
      throw new Error('Could not reload updated account.');
    }
    return updated;
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error('Failed to save profile basics:', error);
    throw new Error('Unable to save profile basics. Please try again.', {
      cause: error,
    });
  }
}

/**
 * Allows an email-verified customer to defer Profile Basics and view the dashboard.
 * Skipping NEVER marks profileBasicsCompleted = true, approves KYC, or grants financial permissions.
 */
export async function skipProfileBasicsForNow(actor: {
  profileId: string;
  role: UserRole;
}): Promise<AuthenticatedContextDTO> {
  const existing = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!existing) {
    throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
  }

  if (!existing.onboarding.emailVerified) {
    throw new AuthServiceError(
      'Verify your email address before continuing to your dashboard.',
      403,
      'EMAIL_NOT_VERIFIED',
    );
  }

  try {
    await withActorDbContext(actor, async (tx) => {
      await tx
        .update(onboardingProgress)
        .set({
          profileBasicsSkipped: !existing.onboarding.profileBasicsCompleted,
          updatedAt: new Date(),
        })
        .where(eq(onboardingProgress.profileId, actor.profileId));
    });

    const updated = await getAuthenticatedContextByProfileId(
      actor.profileId,
      actor,
    );
    if (!updated) {
      throw new Error('Could not reload account state.');
    }
    return updated;
  } catch (error) {
    console.error('Failed to record onboarding skip:', error);
    throw new Error('Unable to update onboarding state. Please try again.', {
      cause: error,
    });
  }
}
