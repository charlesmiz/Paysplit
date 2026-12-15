import crypto from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { withActorDbContext, withSystemAuthDbContext } from '../../db/index.ts';
import {
  authCredentials,
  beneficiaries,
  kycAuditEvents,
  kycVerifications,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  salaryProfiles,
  splitRules,
  userRoles,
  wallets,
} from '../../db/schema.ts';
import { hashPassword } from '../../lib/security/crypto.ts';
import { consumeDbRateLimit } from '../../lib/security/rate-limit.ts';
import { maskIdentityNumber } from '../../lib/security/redaction.ts';
import type {
  AdminCustomerOverviewDTO,
  UserRole,
} from '../../shared/types/domain.ts';
import { AuthServiceError } from '../auth/auth.service.ts';
import {
  computeConfirmedLedgerBalanceMinor,
  isSandboxAdminDepositEnabled,
} from '../salary-accounts/salary-account.service.ts';
import { getAuthenticatedContextByProfileId } from '../users/users.service.ts';

// Advisory lock key for serializing initial Super Administrator bootstrap across concurrent requests
const ADMIN_BOOTSTRAP_ADVISORY_LOCK_KEY = 7297754801;

// Minimum length enforced for ADMIN_BOOTSTRAP_SECRET in every environment
export const MIN_ADMIN_BOOTSTRAP_SECRET_LENGTH = 32;

const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function timingSafeStringMatch(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Resolves the server-side allowlisted administrator email.
 * ADMIN_EMAIL must be explicitly configured in ALL environments; fails closed when unset or malformed.
 */
export function getAllowlistedAdminEmail(): string | null {
  const configured = process.env['ADMIN_EMAIL']?.trim().toLowerCase();
  if (!configured || !SIMPLE_EMAIL_REGEX.test(configured)) {
    return null;
  }
  return configured;
}

/**
 * Administrator bootstrap ALWAYS requires ADMIN_BOOTSTRAP_SECRET in every environment.
 */
export function isBootstrapSecretRequired(): boolean {
  return true;
}

export function verifyAdminBootstrapAuthorization(input: {
  email: string;
  bootstrapSecret?: string;
}): { allowed: true } | { allowed: false; statusCode: number; code: string; message: string } {
  const normalizedEmail = input.email.trim().toLowerCase();
  const allowlistedEmail = getAllowlistedAdminEmail();

  if (!allowlistedEmail) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'ADMIN_BOOTSTRAP_DISABLED',
      message:
        'Administrator bootstrap is disabled until ADMIN_EMAIL and ADMIN_BOOTSTRAP_SECRET are configured on the server.',
    };
  }

  const configuredSecret = process.env['ADMIN_BOOTSTRAP_SECRET']?.trim();
  if (!configuredSecret) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'ADMIN_BOOTSTRAP_SECRET_UNCONFIGURED',
      message:
        'ADMIN_BOOTSTRAP_SECRET must be configured on the server before administrator bootstrap can run.',
    };
  }

  if (configuredSecret.length < MIN_ADMIN_BOOTSTRAP_SECRET_LENGTH) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'ADMIN_BOOTSTRAP_SECRET_TOO_SHORT',
      message: `ADMIN_BOOTSTRAP_SECRET must be at least ${MIN_ADMIN_BOOTSTRAP_SECRET_LENGTH} characters long.`,
    };
  }

  if (!timingSafeStringMatch(normalizedEmail, allowlistedEmail)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'ADMIN_EMAIL_NOT_ALLOWLISTED',
      message:
        'This email address is not authorised for initial administrator setup.',
    };
  }

  const supplied = (input.bootstrapSecret ?? '').trim();
  if (!supplied || !timingSafeStringMatch(supplied, configuredSecret)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'INVALID_BOOTSTRAP_SECRET',
      message: 'Invalid administrator bootstrap secret.',
    };
  }

  return { allowed: true };
}

export async function hasAnyAdministrator(): Promise<boolean> {
  try {
    return await withSystemAuthDbContext(async (tx) => {
      const existingAdmins = await tx
        .select({ id: userRoles.id })
        .from(userRoles)
        .where(inArray(userRoles.role, ['admin', 'super_admin']))
        .limit(1);
      return existingAdmins.length > 0;
    });
  } catch (error) {
    console.error(
      'Failed to check administrator existence:',
      error instanceof Error ? error.message : 'Unknown error',
    );
    throw new Error('Unable to verify administrator configuration.', {
      cause: error,
    });
  }
}

/**
 * Protected, one-time, concurrency-safe initial Super Administrator bootstrap.
 * - Requires both server-side ADMIN_EMAIL and a 32+ char ADMIN_BOOTSTRAP_SECRET in ALL environments.
 * - Uses PostgreSQL transaction-scoped advisory lock to eliminate concurrent double-bootstrap races.
 * - Permanently locks as soon as the first administrator exists.
 */
export async function bootstrapInitialAdministrator(input: {
  firstName: string;
  lastName: string;
  email: string;
  password: string;
  bootstrapSecret?: string;
  clientIp?: string;
}): Promise<{ profileId: string }> {
  if (input.clientIp) {
    const rate = await consumeDbRateLimit(
      `admin-bootstrap-ip:${input.clientIp}`,
      5,
      1000 * 60 * 15,
    );
    if (!rate.allowed) {
      throw new AuthServiceError(
        `Too many administrator setup attempts. Please try again in ${Math.ceil(rate.retryAfterSeconds / 60)} minute(s).`,
        429,
        'RATE_LIMITED',
      );
    }
  }

  const authz = verifyAdminBootstrapAuthorization({
    email: input.email,
    bootstrapSecret: input.bootstrapSecret,
  });
  if (!authz.allowed) {
    throw new AuthServiceError(authz.message, authz.statusCode, authz.code);
  }

  const normalizedEmail = input.email.trim().toLowerCase();

  try {
    const passwordHash = await hashPassword(input.password);
    const now = new Date();

    const profileId = await withSystemAuthDbContext(async (tx) => {
      // Serialize concurrent bootstrap attempts across serverless instances using a PostgreSQL advisory lock
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${ADMIN_BOOTSTRAP_ADVISORY_LOCK_KEY})`,
      );

      const adminsInsideTx = await tx
        .select({ id: userRoles.id })
        .from(userRoles)
        .where(inArray(userRoles.role, ['admin', 'super_admin']))
        .limit(1);

      if (adminsInsideTx.length > 0) {
        throw new AuthServiceError(
          'Initial administrator setup has already been completed and is permanently locked.',
          409,
          'ADMIN_ALREADY_INITIALIZED',
        );
      }

      const existingEmail = await tx
        .select({ id: profiles.id })
        .from(profiles)
        .where(eq(profiles.email, normalizedEmail))
        .limit(1);

      if (existingEmail.length > 0) {
        throw new AuthServiceError(
          'That email is already registered as a customer account. Use a dedicated allowlisted administrator email.',
          409,
          'EMAIL_IN_USE',
        );
      }

      const [created] = await tx
        .insert(profiles)
        .values({
          authUserId: `admin_${crypto.randomUUID()}`,
          email: normalizedEmail,
          firstName: input.firstName.trim(),
          lastName: input.lastName.trim(),
          emailVerifiedAt: now,
          accountStatus: 'active',
        })
        .returning({ id: profiles.id });

      await tx.insert(authCredentials).values({
        profileId: created.id,
        passwordHash,
      });

      await tx.insert(userRoles).values({
        profileId: created.id,
        role: 'super_admin',
      });

      await tx.insert(onboardingProgress).values({
        profileId: created.id,
        currentStep: 'completed',
        emailVerified: true,
        profileBasicsCompleted: true,
        kycIdentityCompleted: false,
        kycLivenessCompleted: false,
      });

      await tx.insert(kycVerifications).values({
        profileId: created.id,
        status: 'not_started',
        tier: 'tier_0',
      });

      await tx.insert(salaryCollectionAccounts).values({
        profileId: created.id,
        status: 'not_provisioned',
        currency: 'NGN',
      });

      return created.id;
    });

    return { profileId };
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error(
      'Admin bootstrap failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );
    throw new Error('Unable to complete administrator setup.', { cause: error });
  }
}

export async function listCustomersForAdmin(actor: {
  profileId: string;
  role: UserRole;
}): Promise<{
  customers: AdminCustomerOverviewDTO[];
  recentInflows: import('../../shared/types/domain.ts').AdminRecentInflowDTO[];
  summary: {
    totalCustomers: number;
    verifiedEmails: number;
    profileBasicsCompleted: number;
    kycApproved: number;
    kycPending: number;
    activeSalaryAccounts: number;
    totalConfirmedInflowsMinor: number;
  };
}> {
  try {
    const data = await withActorDbContext(actor, async (tx) => {
      const [
        rows,
        inflowTotalsByProfile,
        recentInflowRows,
        salaryProfRows,
        walletRows,
        benRows,
        ruleRows,
      ] = await Promise.all([
        tx
          .select({
            id: profiles.id,
            email: profiles.email,
            firstName: profiles.firstName,
            lastName: profiles.lastName,
            countryCode: profiles.countryCode,
            accountStatus: profiles.accountStatus,
            emailVerifiedAt: profiles.emailVerifiedAt,
            createdAt: profiles.createdAt,
            role: userRoles.role,
            onboardingStep: onboardingProgress.currentStep,
            profileBasicsCompleted: onboardingProgress.profileBasicsCompleted,
            kycStatus: kycVerifications.status,
            kycOverallStatus: kycVerifications.overallStatus,
            kycIdentityType: kycVerifications.identityType,
            kycIdentityStatus: kycVerifications.identityStatus,
            kycLivenessStatus: kycVerifications.livenessStatus,
            kycFaceMatchStatus: kycVerifications.faceMatchStatus,
            salaryAccountStatus: salaryCollectionAccounts.status,
            salaryAccountNumber: salaryCollectionAccounts.accountNumber,
            salaryAccountBankName: salaryCollectionAccounts.bankName,
          })
          .from(profiles)
          .leftJoin(userRoles, eq(userRoles.profileId, profiles.id))
          .leftJoin(
            onboardingProgress,
            eq(onboardingProgress.profileId, profiles.id),
          )
          .leftJoin(kycVerifications, eq(kycVerifications.profileId, profiles.id))
          .leftJoin(
            salaryCollectionAccounts,
            eq(salaryCollectionAccounts.profileId, profiles.id),
          )
          .orderBy(desc(profiles.createdAt)),
        // Unbounded SQL GROUP BY aggregation so confirmed inflow totals are never truncated by display limits
        tx
          .select({
            profileId: salaryInflows.profileId,
            totalConfirmedMinor: sql<string>`COALESCE(SUM(${salaryInflows.amountMinor}), 0)`,
          })
          .from(salaryInflows)
          .where(eq(salaryInflows.status, 'confirmed'))
          .groupBy(salaryInflows.profileId),
        tx
          .select()
          .from(salaryInflows)
          .orderBy(desc(salaryInflows.createdAt))
          .limit(20),
        tx.select().from(salaryProfiles),
        tx
          .select({
            profileId: wallets.profileId,
            status: wallets.status,
          })
          .from(wallets),
        tx
          .select({ profileId: beneficiaries.profileId })
          .from(beneficiaries),
        tx
          .select({
            profileId: splitRules.profileId,
            status: splitRules.status,
          })
          .from(splitRules),
      ]);

      return {
        rows,
        inflowTotalsByProfile,
        recentInflowRows,
        salaryProfRows,
        walletRows,
        benRows,
        ruleRows,
      };
    });

    const inflowByProfile = new Map<string, number>();
    for (const agg of data.inflowTotalsByProfile) {
      inflowByProfile.set(agg.profileId, Number(agg.totalConfirmedMinor ?? 0));
    }

    const salaryProfByProfile = new Map(
      data.salaryProfRows.map((sp) => [sp.profileId, sp]),
    );
    const activeWalletsByProfile = new Map<string, number>();
    for (const w of data.walletRows) {
      if (w.status === 'active') {
        activeWalletsByProfile.set(
          w.profileId,
          (activeWalletsByProfile.get(w.profileId) ?? 0) + 1,
        );
      }
    }
    const bensByProfile = new Map<string, number>();
    for (const b of data.benRows) {
      bensByProfile.set(b.profileId, (bensByProfile.get(b.profileId) ?? 0) + 1);
    }
    const activeRulesByProfile = new Map<string, number>();
    for (const r of data.ruleRows) {
      if (r.status === 'active') {
        activeRulesByProfile.set(
          r.profileId,
          (activeRulesByProfile.get(r.profileId) ?? 0) + 1,
        );
      }
    }

    const profileLookup = new Map(
      data.rows.map((r) => [
        r.id,
        { name: `${r.firstName} ${r.lastName}`.trim(), email: r.email },
      ]),
    );

    const customers: AdminCustomerOverviewDTO[] = data.rows.map((row) => {
      const sp = salaryProfByProfile.get(row.id);
      return {
        id: row.id,
        email: row.email,
        firstName: row.firstName,
        lastName: row.lastName,
        countryCode: row.countryCode,
        role: row.role ?? 'customer',
        accountStatus: row.accountStatus,
        emailVerified: Boolean(row.emailVerifiedAt),
        onboardingStep: row.onboardingStep ?? 'email_verification',
        profileBasicsCompleted: Boolean(row.profileBasicsCompleted),
        kycStatus: row.kycStatus ?? 'not_started',
        kycOverallStatus: row.kycOverallStatus ?? 'NOT_STARTED',
        kycIdentityType: row.kycIdentityType ?? null,
        kycIdentityStatus: row.kycIdentityStatus ?? 'NOT_STARTED',
        kycLivenessStatus: row.kycLivenessStatus ?? 'NOT_STARTED',
        kycFaceMatchStatus: row.kycFaceMatchStatus ?? 'NOT_STARTED',
        salaryAccountStatus: row.salaryAccountStatus ?? 'not_provisioned',
        salaryAccountNumber: row.salaryAccountNumber ?? null,
        salaryAccountBankName: row.salaryAccountBankName ?? null,
        totalConfirmedInflowsMinor: inflowByProfile.get(row.id) ?? 0,
        expectedMonthlySalaryMinor:
          sp?.expectedMonthlySalaryMinor != null
            ? Number(sp.expectedMonthlySalaryMinor)
            : null,
        paydayDayOfMonth: sp?.paydayDayOfMonth ?? null,
        activeWalletsCount: activeWalletsByProfile.get(row.id) ?? 0,
        activeSplitRulesCount: activeRulesByProfile.get(row.id) ?? 0,
        savedBeneficiariesCount: bensByProfile.get(row.id) ?? 0,
        createdAt: row.createdAt.toISOString(),
      };
    });

    const recentInflows = data.recentInflowRows.map((inf) => {
      const owner = profileLookup.get(inf.profileId);
      return {
        id: inf.id,
        profileId: inf.profileId,
        customerName: owner?.name ?? 'Customer',
        customerEmail: owner?.email ?? '',
        providerTransactionRef: inf.providerTransactionRef,
        amountMinor: Number(inf.amountMinor),
        currency: inf.currency,
        status: inf.status,
        payerName: inf.payerName,
        confirmedAt: inf.confirmedAt ? inf.confirmedAt.toISOString() : null,
        createdAt: inf.createdAt.toISOString(),
      };
    });

    const onlyCustomers = customers.filter((c) => c.role === 'customer');
    const totalConfirmedInflowsMinor = onlyCustomers.reduce(
      (sum, c) => sum + c.totalConfirmedInflowsMinor,
      0,
    );

    return {
      customers,
      recentInflows,
      summary: {
        totalCustomers: onlyCustomers.length,
        verifiedEmails: onlyCustomers.filter((c) => c.emailVerified).length,
        profileBasicsCompleted: onlyCustomers.filter(
          (c) => c.profileBasicsCompleted,
        ).length,
        kycApproved: onlyCustomers.filter(
          (c) =>
            c.kycStatus === 'approved' && c.kycOverallStatus === 'APPROVED',
        ).length,
        kycPending: onlyCustomers.filter(
          (c) =>
            c.kycOverallStatus !== 'APPROVED' &&
            c.kycOverallStatus !== 'REJECTED',
        ).length,
        activeSalaryAccounts: onlyCustomers.filter(
          (c) => c.salaryAccountStatus === 'active',
        ).length,
        totalConfirmedInflowsMinor,
      },
    };
  } catch (error) {
    console.error('Admin customer listing failed:', error);
    throw new Error('Unable to load customer records.', { cause: error });
  }
}

export async function getAdminCustomerDetail(
  actor: { profileId: string; role: UserRole },
  targetProfileId: string,
): Promise<import('../../shared/types/domain.ts').AdminCustomerDetailDTO | null> {
  const context = await getAuthenticatedContextByProfileId(
    targetProfileId,
    actor,
  );
  if (!context) {
    return null;
  }

  const [
    balances,
    txRows,
    inflowRows,
    walletRows,
    benRows,
    ruleRows,
    spRows,
    auditRows,
  ] = await Promise.all([
    computeConfirmedLedgerBalanceMinor(actor, targetProfileId),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(ledgerTransactions)
        .where(
          and(
            eq(ledgerTransactions.profileId, targetProfileId),
            eq(ledgerTransactions.ownerScope, 'customer'),
          ),
        )
        .orderBy(desc(ledgerTransactions.occurredAt))
        .limit(100),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, targetProfileId))
        .orderBy(desc(salaryInflows.createdAt))
        .limit(50),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(wallets)
        .where(eq(wallets.profileId, targetProfileId))
        .orderBy(desc(wallets.createdAt)),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(beneficiaries)
        .where(eq(beneficiaries.profileId, targetProfileId))
        .orderBy(desc(beneficiaries.createdAt)),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(splitRules)
        .where(eq(splitRules.profileId, targetProfileId)),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(salaryProfiles)
        .where(eq(salaryProfiles.profileId, targetProfileId))
        .limit(1),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(kycAuditEvents)
        .where(eq(kycAuditEvents.profileId, targetProfileId))
        .orderBy(desc(kycAuditEvents.createdAt))
        .limit(25),
    ),
  ]);

  const walletNames = new Map(walletRows.map((w) => [w.id, w.name]));
  const benNames = new Map(benRows.map((b) => [b.id, b.accountName]));
  const sp = spRows[0];

  return {
    context,
    salaryProfile: {
      employerName: sp?.employerName ?? null,
      expectedMonthlySalaryMinor:
        sp?.expectedMonthlySalaryMinor != null
          ? Number(sp.expectedMonthlySalaryMinor)
          : null,
      paydayDayOfMonth: sp?.paydayDayOfMonth ?? null,
      currency: sp?.currency ?? 'NGN',
      updatedAt: sp?.updatedAt ? sp.updatedAt.toISOString() : null,
    },
    confirmedBalanceMinor: balances.confirmedBalanceMinor,
    totalConfirmedInflowsMinor: balances.totalConfirmedInflowsMinor,
    transactions: txRows.map((row) => ({
      id: row.id,
      reference: row.reference,
      direction: row.direction,
      category: row.category,
      destinationType: row.destinationType,
      destinationId: row.destinationId,
      destinationLabel: row.destinationLabel,
      amountMinor: Number(row.amountMinor),
      currency: row.currency,
      status: row.status,
      inflowId: row.inflowId,
      providerReference: row.providerReference,
      narration: row.narration,
      occurredAt: row.occurredAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    })),
    inflows: inflowRows.map((row) => ({
      id: row.id,
      providerName: row.providerName,
      providerTransactionRef: row.providerTransactionRef,
      amountMinor: Number(row.amountMinor),
      currency: row.currency,
      status: row.status,
      payerName: row.payerName,
      payerAccountMasked: row.payerAccountMasked,
      payerBankName: row.payerBankName,
      narration: row.narration,
      confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    })),
    splitRules: ruleRows.map((r) => ({
      id: r.id,
      name: r.name,
      priority: r.priority,
      destinationType: r.destinationType,
      walletId: r.walletId,
      beneficiaryId: r.beneficiaryId,
      destinationName:
        r.destinationType === 'wallet'
          ? (r.walletId ? walletNames.get(r.walletId) : null) ?? 'Wallet'
          : (r.beneficiaryId ? benNames.get(r.beneficiaryId) : null) ??
            'Beneficiary',
      allocationMethod: r.allocationMethod,
      allocationValue: Number(r.allocationValue),
      status: r.status,
      allocatedThisMonthMinor: 0,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })),
    wallets: walletRows.map((w) => ({
      id: w.id,
      name: w.name,
      category: w.category,
      targetAmountMinor:
        w.targetAmountMinor !== null ? Number(w.targetAmountMinor) : null,
      accentColor: w.accentColor,
      balanceMinor: Number(w.balanceMinor),
      status: w.status,
      linkedRulesCount: ruleRows.filter((r) => r.walletId === w.id).length,
      createdAt: w.createdAt.toISOString(),
      updatedAt: w.updatedAt.toISOString(),
    })),
    beneficiaries: benRows.map((b) => ({
      id: b.id,
      bankName: b.bankName,
      bankCode: b.bankCode,
      accountNumber: b.accountNumber,
      accountNumberMasked: maskIdentityNumber(b.accountNumber),
      accountName: b.accountName,
      category: b.category,
      defaultNarration: b.defaultNarration,
      status: b.status,
      linkedRulesCount: ruleRows.filter((r) => r.beneficiaryId === b.id).length,
      createdAt: b.createdAt.toISOString(),
      updatedAt: b.updatedAt.toISOString(),
    })),
    kycAuditEvents: auditRows.map((e) => ({
      id: e.id,
      eventType: e.eventType,
      actorType: e.actorType,
      previousOverallStatus: e.previousOverallStatus,
      nextOverallStatus: e.nextOverallStatus,
      previousIdentityStatus: e.previousIdentityStatus,
      nextIdentityStatus: e.nextIdentityStatus,
      previousLivenessStatus: e.previousLivenessStatus,
      nextLivenessStatus: e.nextLivenessStatus,
      previousFaceMatchStatus: e.previousFaceMatchStatus,
      nextFaceMatchStatus: e.nextFaceMatchStatus,
      providerName: e.providerName,
      providerReference: e.providerReference,
      reasonCode: e.reasonCode,
      summary: e.summary,
      createdAt: e.createdAt.toISOString(),
    })),
    sandboxDepositEnabled: isSandboxAdminDepositEnabled(),
  };
}
