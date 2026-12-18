import { desc, eq } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  kycAuditEvents,
  kycVerifications,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  userRoles,
  type NotificationPreferencesRecord,
} from '../../db/schema.ts';
import {
  PROFILE_CORE_COLUMNS,
  readNotificationPreferencesInTx,
  writeNotificationPreferencesInTx,
} from '../../db/schema-capabilities.ts';
import {
  evaluateFinancialEligibility,
  isAdminRole,
  resolveNextOnboardingStep,
} from '../../lib/security/access-control.ts';
import { isSandboxAppModeActive } from '../../lib/security/app-mode.ts';
import {
  sendTransactionalNotificationEmailSafe,
  type TransactionalEmailKind,
} from '../auth/email.adapter.ts';
import { auditEventsIndicateSandboxApproval } from '../kyc/providers/bytid-sandbox-fixtures.ts';
import {
  getCountryByCode,
  normalizeAndValidatePhone,
  normalizeCountryCode,
} from '../../shared/constants/countries.ts';
import type {
  AuthenticatedContextDTO,
  NotificationPreferencesDTO,
  UserRole,
} from '../../shared/types/domain.ts';

export function normalizeNotificationPreferences(
  raw: Partial<NotificationPreferencesDTO> | null | undefined,
): NotificationPreferencesDTO {
  return {
    salaryArrivalAlerts:
      raw?.salaryArrivalAlerts ?? DEFAULT_NOTIFICATION_PREFERENCES.salaryArrivalAlerts,
    disbursementReceipts:
      raw?.disbursementReceipts ?? DEFAULT_NOTIFICATION_PREFERENCES.disbursementReceipts,
    failedTransferAlerts:
      raw?.failedTransferAlerts ?? DEFAULT_NOTIFICATION_PREFERENCES.failedTransferAlerts,
    kycStatusUpdates:
      raw?.kycStatusUpdates ?? DEFAULT_NOTIFICATION_PREFERENCES.kycStatusUpdates,
    monthlySplitSummary:
      raw?.monthlySplitSummary ?? DEFAULT_NOTIFICATION_PREFERENCES.monthlySplitSummary,
  };
}

export function buildAuthenticatedContext(record: {
  profile: Pick<
    typeof profiles.$inferSelect,
    keyof typeof PROFILE_CORE_COLUMNS
  >;
  notificationPreferences?: Partial<NotificationPreferencesRecord> | null;
  roleRow: typeof userRoles.$inferSelect | null;
  onboardingRow: typeof onboardingProgress.$inferSelect | null;
  kycRow: typeof kycVerifications.$inferSelect | null;
  salaryRow: typeof salaryCollectionAccounts.$inferSelect | null;
  kycSandboxOnly?: boolean;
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
    kycSandboxOnly: record.kycSandboxOnly,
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
      notificationPreferences: normalizeNotificationPreferences(
        record.notificationPreferences,
      ),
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
    .select(PROFILE_CORE_COLUMNS)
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

  let kycSandboxOnly = false;
  if (kycRow?.overallStatus === 'APPROVED' && !isSandboxAppModeActive()) {
    const recentAudits = await tx
      .select({
        eventType: kycAuditEvents.eventType,
        summary: kycAuditEvents.summary,
      })
      .from(kycAuditEvents)
      .where(eq(kycAuditEvents.profileId, profile.id))
      .orderBy(desc(kycAuditEvents.createdAt))
      .limit(20);
    kycSandboxOnly = auditEventsIndicateSandboxApproval(recentAudits);
  }

  const notificationPreferences = await readNotificationPreferencesInTx(
    tx,
    profile.id,
  );

  return buildAuthenticatedContext({
    profile,
    notificationPreferences,
    roleRow: roleRow ?? null,
    onboardingRow: onboardingRow ?? null,
    kycRow: kycRow ?? null,
    salaryRow: salaryRow ?? null,
    kycSandboxOnly,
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
    const canonicalCountry = input.countryCode
      ? normalizeCountryCode(input.countryCode)
      : undefined;
    if (input.countryCode && !canonicalCountry) {
      throw new Error('Please select a valid supported country.');
    }

    let normalizedPhone: string | undefined;
    if (input.phoneNumber && canonicalCountry) {
      const checked = normalizeAndValidatePhone(
        canonicalCountry,
        input.phoneNumber,
      );
      if (!checked.valid) {
        throw new Error(checked.error);
      }
      normalizedPhone = checked.e164;
    }

    const now = new Date();
    const existing = await getAuthenticatedContextByProfileId(
      actor.profileId,
      actor,
    );
    if (!existing) {
      throw new Error('Profile not found.');
    }

    const effectiveCountryCode = canonicalCountry ?? existing.profile.countryCode;
    const effectivePhone = normalizedPhone ?? existing.profile.phoneNumber;
    const countryMeta = effectiveCountryCode
      ? getCountryByCode(effectiveCountryCode)
      : undefined;
    const shouldMarkProfileBasicsCompleted = Boolean(
      existing.onboarding.emailVerified &&
        countryMeta &&
        effectivePhone &&
        !existing.onboarding.profileBasicsCompleted,
    );

    await withActorDbContext(actor, async (tx) => {
      await tx
        .update(profiles)
        .set({
          firstName: input.firstName,
          lastName: input.lastName,
          ...(canonicalCountry ? { countryCode: canonicalCountry } : {}),
          ...(normalizedPhone ? { phoneNumber: normalizedPhone } : {}),
          updatedAt: now,
        })
        .where(eq(profiles.id, actor.profileId));

      if (shouldMarkProfileBasicsCompleted) {
        const nextStep = resolveNextOnboardingStep({
          emailVerified: existing.onboarding.emailVerified,
          profileBasicsCompleted: true,
          kycIdentityCompleted: existing.onboarding.kycIdentityCompleted,
          kycLivenessCompleted: existing.onboarding.kycLivenessCompleted,
        });
        await tx
          .update(onboardingProgress)
          .set({
            profileBasicsCompleted: true,
            profileBasicsSkipped: false,
            currentStep: nextStep,
            updatedAt: now,
          })
          .where(eq(onboardingProgress.profileId, actor.profileId));
      }
    });

    // Keep server-controlled currency (before account provisioning) and initial KYC status in sync
    if (countryMeta) {
      await withSystemAuthDbContext(async (tx) => {
        if (
          existing.salaryAccount.status === 'not_provisioned' ||
          existing.salaryAccount.status === 'pending_kyc'
        ) {
          await tx
            .update(salaryCollectionAccounts)
            .set({
              currency: countryMeta.currency,
              status:
                shouldMarkProfileBasicsCompleted &&
                existing.salaryAccount.status === 'not_provisioned'
                  ? 'pending_kyc'
                  : existing.salaryAccount.status,
              updatedAt: now,
            })
            .where(eq(salaryCollectionAccounts.profileId, actor.profileId));
        }

        if (
          shouldMarkProfileBasicsCompleted &&
          existing.kyc.status === 'not_started'
        ) {
          await tx
            .update(kycVerifications)
            .set({
              status: 'pending_submission',
              updatedAt: now,
            })
            .where(eq(kycVerifications.profileId, actor.profileId));
        }
      });
    }

    const updated = await getAuthenticatedContextByProfileId(
      actor.profileId,
      actor,
    );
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

export async function getNotificationPreferencesForUser(actor: {
  profileId: string;
  role: UserRole;
}): Promise<NotificationPreferencesDTO> {
  const raw = await withActorDbContext(actor, (tx) =>
    readNotificationPreferencesInTx(tx, actor.profileId),
  );
  return normalizeNotificationPreferences(raw);
}

export async function updateNotificationPreferencesForUser(
  actor: { profileId: string; role: UserRole },
  patch: Partial<NotificationPreferencesDTO>,
): Promise<NotificationPreferencesDTO> {
  return withActorDbContext(actor, async (tx) => {
    const existing = await readNotificationPreferencesInTx(tx, actor.profileId);

    const current = normalizeNotificationPreferences(existing);
    const merged: NotificationPreferencesDTO = {
      salaryArrivalAlerts:
        typeof patch.salaryArrivalAlerts === 'boolean'
          ? patch.salaryArrivalAlerts
          : current.salaryArrivalAlerts,
      disbursementReceipts:
        typeof patch.disbursementReceipts === 'boolean'
          ? patch.disbursementReceipts
          : current.disbursementReceipts,
      failedTransferAlerts:
        typeof patch.failedTransferAlerts === 'boolean'
          ? patch.failedTransferAlerts
          : current.failedTransferAlerts,
      kycStatusUpdates:
        typeof patch.kycStatusUpdates === 'boolean'
          ? patch.kycStatusUpdates
          : current.kycStatusUpdates,
      monthlySplitSummary:
        typeof patch.monthlySplitSummary === 'boolean'
          ? patch.monthlySplitSummary
          : current.monthlySplitSummary,
    };

    await writeNotificationPreferencesInTx(tx, actor.profileId, merged);

    return merged;
  });
}

export async function updateAdminOwnProfile(
  actor: { profileId: string; role: UserRole },
  input: {
    firstName: string;
    lastName: string;
    phoneNumber?: string | null;
  },
): Promise<AuthenticatedContextDTO> {
  if (!isAdminRole(actor.role)) {
    throw new Error('Administrator privileges are required.');
  }

  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  if (firstName.length < 2 || lastName.length < 2) {
    throw new Error('First name and last name must be at least 2 characters.');
  }

  let normalizedPhone: string | null | undefined;
  if (input.phoneNumber !== undefined) {
    const raw = (input.phoneNumber ?? '').trim();
    if (!raw) {
      normalizedPhone = null;
    } else {
      const checked = normalizeAndValidatePhone('NG', raw);
      if (checked.valid) {
        normalizedPhone = checked.e164;
      } else if (/^\+?[0-9\s\-()]{7,20}$/.test(raw)) {
        normalizedPhone = raw;
      } else {
        throw new Error('Please provide a valid contact phone number.');
      }
    }
  }

  const now = new Date();
  await withActorDbContext(actor, async (tx) => {
    await tx
      .update(profiles)
      .set({
        firstName,
        lastName,
        ...(normalizedPhone !== undefined
          ? { phoneNumber: normalizedPhone }
          : {}),
        updatedAt: now,
      })
      .where(eq(profiles.id, actor.profileId));
  });

  console.info('[PaySplit Audit] Administrator profile updated', {
    profileId: actor.profileId,
    role: actor.role,
    updatedAt: now.toISOString(),
  });

  const updated = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!updated) {
    throw new Error('Administrator profile could not be reloaded.');
  }
  return updated;
}

/**
 * Non-blocking preference-aware transactional email notification helper (PRD v1.2 FR-24).
 * Never throws or rolls back financial transactions.
 */
export async function notifyCustomerByProfileId(params: {
  profileId: string;
  preferenceKey: keyof NotificationPreferencesDTO;
  kind: Exclude<
    TransactionalEmailKind,
    'email_verification' | 'password_reset' | 'security_notice'
  >;
  subject: string;
  text: string;
  actionUrl?: string;
}): Promise<void> {
  try {
    const target = await withSystemAuthDbContext(async (tx) => {
      const [row] = await tx
        .select({
          email: profiles.email,
          firstName: profiles.firstName,
        })
        .from(profiles)
        .where(eq(profiles.id, params.profileId))
        .limit(1);
      if (!row?.email) return null;
      const rawPrefs = await readNotificationPreferencesInTx(tx, params.profileId);
      return {
        email: row.email,
        firstName: row.firstName,
        prefs: normalizeNotificationPreferences(rawPrefs),
      };
    });
    if (!target) return;

    if (!target.prefs[params.preferenceKey]) return;

    const bodyLines = [
      params.text,
      ...(params.actionUrl ? [`Details: ${params.actionUrl}`] : []),
    ];

    await sendTransactionalNotificationEmailSafe({
      to: target.email,
      firstName: target.firstName,
      subject: params.subject,
      headline: params.subject,
      bodyLines,
      kind: params.kind,
    });
  } catch (err) {
    console.warn(
      `[PaySplit Notification] Non-blocking ${params.kind} notification failed:`,
      err instanceof Error ? err.message : 'Unknown error',
    );
  }
}
