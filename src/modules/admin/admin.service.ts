import crypto from 'node:crypto';
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { withActorDbContext, withSystemAuthDbContext } from '../../db/index.ts';
import {
  allocationExecutions,
  authCredentials,
  beneficiaries,
  beneficiaryPayouts,
  kycAuditEvents,
  kycVerifications,
  ledgerJournals,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  salaryProfiles,
  sandboxFundingRequests,
  splitRules,
  userRoles,
  wallets,
  walletWithdrawals,
} from '../../db/schema.ts';
import {
  ALLOCATION_EXECUTION_CORE_COLUMNS,
  hasProfilePortalScopeColumn,
  hasPublicTable,
  hasWalletDescriptionColumn,
  hasWalletWithdrawalsTable,
  SchemaMigrationRequiredError,
  WALLET_CORE_COLUMNS,
} from '../../db/schema-capabilities.ts';
import { hashPassword } from '../../lib/security/crypto.ts';
import { consumeDbRateLimit } from '../../lib/security/rate-limit.ts';
import { maskIdentityNumber } from '../../lib/security/redaction.ts';
import type {
  AdminCustomerOverviewDTO,
  AdminMetricsPeriod,
  AdminOverviewMetricsDTO,
  AdminTestRunDetailDTO,
  AdminTestRunEligibleCustomerDTO,
  AdminTestRunItemDTO,
  AdminTestRunKind,
  AdminTestRunsOverviewDTO,
  AdminTransactionDetailDTO,
  AdminTransactionListItemDTO,
  AdminTransactionSourceChannel,
  AdminTransactionsPageDTO,
  AllocationExecutionSummaryDTO,
  AllocationRuleEvaluationDTO,
  TransactionStatus,
  UserRole,
} from '../../shared/types/domain.ts';
import { AuthServiceError } from '../auth/auth.service.ts';
import { computeMonthlyAllocatedByRuleInTx } from '../finance/finance.service.ts';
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

      const supportsPortalScope = await hasProfilePortalScopeColumn(tx);
      const existingEmailRows = await tx
        .select({
          id: profiles.id,
          role: userRoles.role,
        })
        .from(profiles)
        .leftJoin(userRoles, eq(userRoles.profileId, profiles.id))
        .where(eq(profiles.email, normalizedEmail));

      const existingAdminWithEmail = existingEmailRows.find(
        (r) => r.role === 'admin' || r.role === 'super_admin',
      );
      if (existingAdminWithEmail) {
        throw new AuthServiceError(
          'An administrator account already exists for that email address.',
          409,
          'EMAIL_IN_USE',
        );
      }

      if (existingEmailRows.length > 0 && !supportsPortalScope) {
        throw new SchemaMigrationRequiredError(
          'Database migration 0009_batch1_auth_and_financial_integrity.sql must be applied before creating an administrator account that shares an email with an existing customer account.',
          'MIGRATION_0009_REQUIRED',
          503,
        );
      }

      let createdProfileId: string;
      if (supportsPortalScope) {
        const [created] = await tx
          .insert(profiles)
          .values({
            authUserId: `admin_${crypto.randomUUID()}`,
            email: normalizedEmail,
            portalScope: 'admin',
            firstName: input.firstName.trim(),
            lastName: input.lastName.trim(),
            emailVerifiedAt: now,
            accountStatus: 'active',
          })
          .returning({ id: profiles.id });
        createdProfileId = created.id;
      } else {
        const inserted = await tx.execute(sql`
          INSERT INTO public.profiles (auth_user_id, email, first_name, last_name, email_verified_at, account_status)
          VALUES (${`admin_${crypto.randomUUID()}`}, ${normalizedEmail}, ${input.firstName.trim()}, ${input.lastName.trim()}, ${now}, 'active'::account_status)
          RETURNING id
        `);
        createdProfileId = (inserted.rows[0] as { id: string }).id;
      }

      const created = { id: createdProfileId };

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
    if (
      error instanceof AuthServiceError ||
      error instanceof SchemaMigrationRequiredError
    ) {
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
    executionRows,
    monthlyAllocatedByRule,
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
    withActorDbContext(actor, async (tx) => {
      const supportsDescription = await hasWalletDescriptionColumn(tx);
      return supportsDescription
        ? tx
            .select()
            .from(wallets)
            .where(eq(wallets.profileId, targetProfileId))
            .orderBy(desc(wallets.createdAt))
        : tx
            .select(WALLET_CORE_COLUMNS)
            .from(wallets)
            .where(eq(wallets.profileId, targetProfileId))
            .orderBy(desc(wallets.createdAt));
    }),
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
    withActorDbContext(actor, (tx) =>
      tx
        .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
        .from(allocationExecutions)
        .where(eq(allocationExecutions.profileId, targetProfileId))
        .orderBy(desc(allocationExecutions.createdAt))
        .limit(20),
    ),
    withActorDbContext(actor, (tx) =>
      computeMonthlyAllocatedByRuleInTx(tx, targetProfileId),
    ),
  ]);

  const walletNames = new Map(walletRows.map((w) => [w.id, w.name]));
  const benNames = new Map(benRows.map((b) => [b.id, b.accountName]));
  const sp = spRows[0];

  const mappedExecutions: AllocationExecutionSummaryDTO[] = executionRows.map(
    (row) => ({
      executionId: row.id,
      inflowId: row.inflowId,
      salaryInflowRef: row.inflowProviderRef,
      status: row.status,
      triggerType:
        row.snapshotJson?.triggerType === 'automatic' ? 'automatic' : 'manual',
      currency: 'NGN',
      inflowNetAmountMinor: Number(row.inflowNetAmountMinor),
      totalAllocatedMinor: Number(row.totalAllocatedMinor),
      totalWalletAllocatedMinor: Number(row.totalWalletAllocatedMinor),
      totalBeneficiaryReservedMinor: Number(row.totalBeneficiaryReservedMinor),
      spendableRemainderMinor: Number(row.unallocatedRemainderMinor),
      shortfallTriggered: row.shortfallTriggered,
      evaluatedRulesCount: row.evaluatedRulesCount,
      allocatedRulesCount: row.allocatedRulesCount,
      skippedRulesCount: row.skippedRulesCount,
      executedAt: row.executedAt ? row.executedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    }),
  );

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
      allocatedThisMonthMinor: monthlyAllocatedByRule.get(r.id) ?? 0,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })),
    wallets: walletRows.map((w) => ({
      id: w.id,
      name: w.name,
      category: w.category,
      description: 'description' in w ? (w.description ?? null) : null,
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
    allocationExecutions: mappedExecutions,
    sandboxDepositEnabled: isSandboxAdminDepositEnabled(),
  };
}

function assertAdminRole(actor: { profileId: string; role: UserRole }): void {
  if (actor.role !== 'admin' && actor.role !== 'super_admin') {
    throw new AuthServiceError(
      'Administrator privileges are required for this action.',
      403,
      'ADMIN_ACCESS_REQUIRED',
    );
  }
}

function resolveMetricsWindow(period: AdminMetricsPeriod): {
  period: AdminMetricsPeriod;
  dateFrom: Date | null;
  dateTo: Date;
} {
  const dateTo = new Date();
  if (period === 'all') {
    return { period, dateFrom: null, dateTo };
  }
  const days = period === '7d' ? 7 : period === '30d' ? 30 : 90;
  const dateFrom = new Date(dateTo.getTime() - days * 24 * 60 * 60 * 1000);
  return { period, dateFrom, dateTo };
}

function classifyTransactionSourceChannel(input: {
  inflowProviderName: string | null;
  entryType: string;
  destinationType: string;
  hasPayoutLink: boolean;
}): AdminTransactionSourceChannel {
  if (input.inflowProviderName === 'sandbox_admin_deposit') {
    return 'sandbox_simulated';
  }
  if (
    input.inflowProviderName !== null ||
    input.entryType === 'salary_inflow' ||
    input.destinationType === 'beneficiary' ||
    input.hasPayoutLink
  ) {
    return 'provider';
  }
  return 'internal';
}

/**
 * FR-29: Real database-backed platform overview metrics with explicit UTC time boundaries.
 * Separates confirmed provider activity, simulated sandbox activity, pending/failed records,
 * and closed accounts. Zero fabricated figures.
 */
export async function getAdminOverviewMetrics(
  actor: { profileId: string; role: UserRole },
  options: { period?: AdminMetricsPeriod } = {},
): Promise<AdminOverviewMetricsDTO> {
  assertAdminRole(actor);
  const window = resolveMetricsWindow(options.period ?? '30d');

  return withActorDbContext(actor, async (tx) => {
    const [
      hasPayoutsTable,
      hasFundingReqTable,
      hasWithdrawalsTable,
    ] = await Promise.all([
      hasPublicTable(tx, 'beneficiary_payouts'),
      hasPublicTable(tx, 'sandbox_funding_requests'),
      hasWalletWithdrawalsTable(tx),
    ]);

    const [
      profileRows,
      walletRows,
      beneficiaryRows,
      ruleRows,
      inflowRows,
      executionRows,
      ledgerRows,
      payoutRows,
      fundingRows,
      withdrawalRows,
    ] = await Promise.all([
      tx
        .select({
          id: profiles.id,
          accountStatus: profiles.accountStatus,
          emailVerifiedAt: profiles.emailVerifiedAt,
          role: userRoles.role,
          kycStatus: kycVerifications.status,
          kycOverallStatus: kycVerifications.overallStatus,
          salaryAccountStatus: salaryCollectionAccounts.status,
        })
        .from(profiles)
        .leftJoin(userRoles, eq(userRoles.profileId, profiles.id))
        .leftJoin(kycVerifications, eq(kycVerifications.profileId, profiles.id))
        .leftJoin(
          salaryCollectionAccounts,
          eq(salaryCollectionAccounts.profileId, profiles.id),
        ),
      tx.select({ status: wallets.status }).from(wallets),
      tx.select({ id: beneficiaries.id }).from(beneficiaries),
      tx.select({ status: splitRules.status }).from(splitRules),
      tx
        .select({
          providerName: salaryInflows.providerName,
          amountMinor: salaryInflows.amountMinor,
          status: salaryInflows.status,
          confirmedAt: salaryInflows.confirmedAt,
          createdAt: salaryInflows.createdAt,
        })
        .from(salaryInflows)
        .where(
          window.dateFrom
            ? and(
                gte(salaryInflows.createdAt, window.dateFrom),
                lte(salaryInflows.createdAt, window.dateTo),
              )
            : lte(salaryInflows.createdAt, window.dateTo),
        ),
      tx
        .select({
          status: allocationExecutions.status,
          totalAllocatedMinor: allocationExecutions.totalAllocatedMinor,
          totalWalletAllocatedMinor:
            allocationExecutions.totalWalletAllocatedMinor,
          totalBeneficiaryReservedMinor:
            allocationExecutions.totalBeneficiaryReservedMinor,
          createdAt: allocationExecutions.createdAt,
        })
        .from(allocationExecutions)
        .where(
          window.dateFrom
            ? and(
                gte(allocationExecutions.createdAt, window.dateFrom),
                lte(allocationExecutions.createdAt, window.dateTo),
              )
            : lte(allocationExecutions.createdAt, window.dateTo),
        ),
      tx
        .select({
          status: ledgerTransactions.status,
        })
        .from(ledgerTransactions)
        .where(
          window.dateFrom
            ? and(
                eq(ledgerTransactions.ownerScope, 'customer'),
                gte(ledgerTransactions.occurredAt, window.dateFrom),
                lte(ledgerTransactions.occurredAt, window.dateTo),
              )
            : and(
                eq(ledgerTransactions.ownerScope, 'customer'),
                lte(ledgerTransactions.occurredAt, window.dateTo),
              ),
        ),
      hasPayoutsTable
        ? tx
            .select({
              status: beneficiaryPayouts.status,
              amountMinor: beneficiaryPayouts.amountMinor,
              initiatedAt: beneficiaryPayouts.initiatedAt,
            })
            .from(beneficiaryPayouts)
            .where(
              window.dateFrom
                ? and(
                    gte(beneficiaryPayouts.initiatedAt, window.dateFrom),
                    lte(beneficiaryPayouts.initiatedAt, window.dateTo),
                  )
                : lte(beneficiaryPayouts.initiatedAt, window.dateTo),
            )
        : Promise.resolve([]),
      hasFundingReqTable
        ? tx
            .select({
              status: sandboxFundingRequests.status,
              amountMinor: sandboxFundingRequests.amountMinor,
              createdAt: sandboxFundingRequests.createdAt,
            })
            .from(sandboxFundingRequests)
            .where(
              window.dateFrom
                ? and(
                    gte(sandboxFundingRequests.createdAt, window.dateFrom),
                    lte(sandboxFundingRequests.createdAt, window.dateTo),
                  )
                : lte(sandboxFundingRequests.createdAt, window.dateTo),
            )
        : Promise.resolve([]),
      hasWithdrawalsTable
        ? tx
            .select({
              amountMinor: walletWithdrawals.amountMinor,
              occurredAt: walletWithdrawals.occurredAt,
            })
            .from(walletWithdrawals)
            .where(
              window.dateFrom
                ? and(
                    gte(walletWithdrawals.occurredAt, window.dateFrom),
                    lte(walletWithdrawals.occurredAt, window.dateTo),
                  )
                : lte(walletWithdrawals.occurredAt, window.dateTo),
            )
        : Promise.resolve([]),
    ]);

    const customersOnly = profileRows.filter(
      (r) => (r.role ?? 'customer') === 'customer',
    );

    let confirmedProviderCount = 0;
    let confirmedProviderMinor = 0;
    let simulatedSandboxCount = 0;
    let simulatedSandboxMinor = 0;
    let pendingInflowsCount = 0;
    let failedOrReversedInflowsCount = 0;

    for (const inf of inflowRows) {
      const amt = Number(inf.amountMinor);
      if (inf.status === 'confirmed') {
        if (inf.providerName === 'sandbox_admin_deposit') {
          simulatedSandboxCount += 1;
          simulatedSandboxMinor += amt;
        } else {
          confirmedProviderCount += 1;
          confirmedProviderMinor += amt;
        }
      } else if (inf.status === 'pending') {
        pendingInflowsCount += 1;
      } else {
        failedOrReversedInflowsCount += 1;
      }
    }

    let execCompleted = 0;
    let execPartial = 0;
    let execFailed = 0;
    let execProcessing = 0;
    let totalAllocatedMinor = 0;
    let totalWalletAllocatedMinor = 0;
    let totalBeneficiaryReservedMinor = 0;

    for (const ex of executionRows) {
      if (ex.status === 'completed') execCompleted += 1;
      else if (ex.status === 'partially_completed') execPartial += 1;
      else if (ex.status === 'failed') execFailed += 1;
      else execProcessing += 1;

      if (ex.status === 'completed' || ex.status === 'partially_completed') {
        totalAllocatedMinor += Number(ex.totalAllocatedMinor);
        totalWalletAllocatedMinor += Number(ex.totalWalletAllocatedMinor);
        totalBeneficiaryReservedMinor += Number(
          ex.totalBeneficiaryReservedMinor,
        );
      }
    }

    let payoutsSucceededCount = 0;
    let payoutsSucceededMinor = 0;
    let payoutsInFlightCount = 0;
    let payoutsInFlightMinor = 0;
    let payoutsFailedOrRejectedCount = 0;

    for (const p of payoutRows) {
      const amt = Number(p.amountMinor);
      if (p.status === 'succeeded') {
        payoutsSucceededCount += 1;
        payoutsSucceededMinor += amt;
      } else if (
        p.status === 'initiated' ||
        p.status === 'pending' ||
        p.status === 'processing'
      ) {
        payoutsInFlightCount += 1;
        payoutsInFlightMinor += amt;
      } else {
        payoutsFailedOrRejectedCount += 1;
      }
    }

    let fundingPendingCount = 0;
    let fundingPendingMinor = 0;
    let fundingCreditedCount = 0;
    let fundingCreditedMinor = 0;
    let fundingRejectedCount = 0;

    for (const fr of fundingRows) {
      const amt = Number(fr.amountMinor);
      if (fr.status === 'pending' || fr.status === 'approved') {
        fundingPendingCount += 1;
        fundingPendingMinor += amt;
      } else if (fr.status === 'credited') {
        fundingCreditedCount += 1;
        fundingCreditedMinor += amt;
      } else if (fr.status === 'rejected') {
        fundingRejectedCount += 1;
      }
    }

    return {
      period: window.period,
      dateFrom: window.dateFrom ? window.dateFrom.toISOString() : null,
      dateTo: window.dateTo.toISOString(),
      users: {
        totalCustomers: customersOnly.length,
        verifiedEmails: customersOnly.filter((c) => Boolean(c.emailVerifiedAt))
          .length,
        activeAccounts: customersOnly.filter((c) => c.accountStatus === 'active')
          .length,
        closedAccounts: customersOnly.filter((c) => c.accountStatus === 'closed')
          .length,
        restrictedOrSuspendedAccounts: customersOnly.filter(
          (c) =>
            c.accountStatus === 'restricted' || c.accountStatus === 'suspended',
        ).length,
        kycApproved: customersOnly.filter(
          (c) =>
            c.kycStatus === 'approved' && c.kycOverallStatus === 'APPROVED',
        ).length,
        kycPendingOrInReview: customersOnly.filter(
          (c) =>
            c.kycOverallStatus !== 'APPROVED' &&
            c.kycOverallStatus !== 'REJECTED',
        ).length,
        kycRejected: customersOnly.filter(
          (c) => c.kycOverallStatus === 'REJECTED',
        ).length,
        activeSalaryAccounts: customersOnly.filter(
          (c) => c.salaryAccountStatus === 'active',
        ).length,
      },
      destinationsAndRules: {
        totalWallets: walletRows.length,
        activeWallets: walletRows.filter((w) => w.status === 'active').length,
        totalBeneficiaries: beneficiaryRows.length,
        totalSplitRules: ruleRows.length,
        activeSplitRules: ruleRows.filter((r) => r.status === 'active').length,
        draftSplitRules: ruleRows.filter((r) => r.status === 'draft').length,
        pausedSplitRules: ruleRows.filter((r) => r.status === 'paused').length,
      },
      inflows: {
        confirmedProviderCount,
        confirmedProviderMinor,
        simulatedSandboxCount,
        simulatedSandboxMinor,
        pendingCount: pendingInflowsCount,
        failedOrReversedCount: failedOrReversedInflowsCount,
        totalConfirmedCount: confirmedProviderCount + simulatedSandboxCount,
        totalConfirmedMinor: confirmedProviderMinor + simulatedSandboxMinor,
      },
      executions: {
        totalCount: executionRows.length,
        completedCount: execCompleted,
        partiallyCompletedCount: execPartial,
        failedCount: execFailed,
        processingCount: execProcessing,
        totalAllocatedMinor,
        totalWalletAllocatedMinor,
        totalBeneficiaryReservedMinor,
      },
      payouts: {
        succeededCount: payoutsSucceededCount,
        succeededMinor: payoutsSucceededMinor,
        inFlightCount: payoutsInFlightCount,
        inFlightMinor: payoutsInFlightMinor,
        failedOrRejectedCount: payoutsFailedOrRejectedCount,
      },
      fundingRequests: {
        pendingCount: fundingPendingCount,
        pendingMinor: fundingPendingMinor,
        creditedCount: fundingCreditedCount,
        creditedMinor: fundingCreditedMinor,
        rejectedCount: fundingRejectedCount,
      },
      walletWithdrawals: {
        count: withdrawalRows.length,
        totalMinor: withdrawalRows.reduce(
          (sum, w) => sum + Number(w.amountMinor),
          0,
        ),
      },
      ledger: {
        confirmedCustomerEntriesCount: ledgerRows.filter(
          (l) => l.status === 'confirmed',
        ).length,
        pendingCustomerEntriesCount: ledgerRows.filter(
          (l) => l.status === 'pending',
        ).length,
        failedCustomerEntriesCount: ledgerRows.filter(
          (l) => l.status === 'failed',
        ).length,
      },
    };
  });
}

/**
 * FR-31: Platform-wide read-only transaction explorer for Administrators.
 * Supports search, customer, category, status, sourceChannel, date range, and pagination.
 */
export async function listAdminTransactions(
  actor: { profileId: string; role: UserRole },
  filters: {
    search?: string;
    profileId?: string;
    category?: string;
    status?: TransactionStatus;
    sourceChannel?: AdminTransactionSourceChannel;
    dateFrom?: string;
    dateTo?: string;
    page?: number;
    pageSize?: number;
  } = {},
): Promise<AdminTransactionsPageDTO> {
  assertAdminRole(actor);

  const page = Math.max(1, Math.floor(filters.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(filters.pageSize ?? 20)));

  return withActorDbContext(actor, async (tx) => {
    const conditions = [eq(ledgerTransactions.ownerScope, 'customer')];

    if (filters.profileId) {
      conditions.push(eq(ledgerTransactions.profileId, filters.profileId));
    }
    if (filters.status) {
      conditions.push(eq(ledgerTransactions.status, filters.status));
    }
    if (filters.dateFrom) {
      const parsedFrom = new Date(filters.dateFrom);
      if (!Number.isNaN(parsedFrom.getTime())) {
        conditions.push(gte(ledgerTransactions.occurredAt, parsedFrom));
      }
    }
    if (filters.dateTo) {
      const parsedTo = new Date(filters.dateTo);
      if (!Number.isNaN(parsedTo.getTime())) {
        // If date-only YYYY-MM-DD, include entire UTC day
        if (/^\d{4}-\d{2}-\d{2}$/.test(filters.dateTo.trim())) {
          parsedTo.setUTCHours(23, 59, 59, 999);
        }
        conditions.push(lte(ledgerTransactions.occurredAt, parsedTo));
      }
    }

    const [txRows, profileRows, inflowRows, hasPayoutsTable] = await Promise.all([
      tx
        .select()
        .from(ledgerTransactions)
        .where(and(...conditions))
        .orderBy(desc(ledgerTransactions.occurredAt), desc(ledgerTransactions.createdAt))
        .limit(1000),
      tx
        .select({
          id: profiles.id,
          firstName: profiles.firstName,
          lastName: profiles.lastName,
          email: profiles.email,
        })
        .from(profiles),
      tx
        .select({
          id: salaryInflows.id,
          providerName: salaryInflows.providerName,
        })
        .from(salaryInflows),
      hasPublicTable(tx, 'beneficiary_payouts'),
    ]);

    const payoutJournalIds = new Set<string>();
    if (hasPayoutsTable) {
      const payoutLinks = await tx
        .select({
          settlementJournalGroupId: beneficiaryPayouts.settlementJournalGroupId,
          reversalJournalGroupId: beneficiaryPayouts.reversalJournalGroupId,
        })
        .from(beneficiaryPayouts);
      for (const pl of payoutLinks) {
        if (pl.settlementJournalGroupId) {
          payoutJournalIds.add(pl.settlementJournalGroupId);
        }
        if (pl.reversalJournalGroupId) {
          payoutJournalIds.add(pl.reversalJournalGroupId);
        }
      }
    }

    const profileMap = new Map(
      profileRows.map((p) => [
        p.id,
        {
          name: `${p.firstName} ${p.lastName}`.trim(),
          email: p.email,
        },
      ]),
    );
    const inflowProviderMap = new Map(
      inflowRows.map((inf) => [inf.id, inf.providerName]),
    );

    const searchLower = filters.search?.trim().toLowerCase() ?? '';
    const categoryLower = filters.category?.trim().toLowerCase() ?? '';

    const mappedAll: AdminTransactionListItemDTO[] = [];
    for (const row of txRows) {
      const owner = row.profileId ? profileMap.get(row.profileId) : undefined;
      const inflowProviderName = row.inflowId
        ? (inflowProviderMap.get(row.inflowId) ?? null)
        : null;
      const sourceChannel = classifyTransactionSourceChannel({
        inflowProviderName,
        entryType: row.entryType,
        destinationType: row.destinationType,
        hasPayoutLink: Boolean(
          row.journalGroupId && payoutJournalIds.has(row.journalGroupId),
        ),
      });

      if (filters.sourceChannel && sourceChannel !== filters.sourceChannel) {
        continue;
      }

      if (
        categoryLower &&
        !row.category.toLowerCase().includes(categoryLower) &&
        !row.entryType.toLowerCase().includes(categoryLower) &&
        !row.destinationType.toLowerCase().includes(categoryLower)
      ) {
        continue;
      }

      const item: AdminTransactionListItemDTO = {
        id: row.id,
        reference: row.reference,
        profileId: row.profileId ?? row.relatedProfileId ?? '',
        customerName: owner?.name ?? 'Customer',
        customerEmail: owner?.email ?? '',
        direction: row.direction,
        entryType: row.entryType,
        category: row.category,
        destinationType: row.destinationType,
        destinationId: row.destinationId,
        destinationLabel: row.destinationLabel,
        amountMinor: Number(row.amountMinor),
        currency: row.currency,
        status: row.status,
        sourceChannel,
        inflowId: row.inflowId,
        allocationExecutionId: row.allocationExecutionId,
        providerReference: row.providerReference,
        narration: row.narration,
        occurredAt: row.occurredAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
      };

      if (searchLower) {
        const haystack = [
          item.reference,
          item.customerName,
          item.customerEmail,
          item.category,
          item.entryType,
          item.destinationLabel,
          item.providerReference ?? '',
          item.narration ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(searchLower)) {
          continue;
        }
      }

      mappedAll.push(item);
    }

    const total = mappedAll.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const items = mappedAll.slice(
      (safePage - 1) * pageSize,
      safePage * pageSize,
    );

    return {
      items,
      pagination: {
        page: safePage,
        pageSize,
        total,
        totalPages,
      },
      summary: {
        totalCount: total,
        confirmedCount: mappedAll.filter((i) => i.status === 'confirmed')
          .length,
        pendingCount: mappedAll.filter((i) => i.status === 'pending').length,
        failedCount: mappedAll.filter((i) => i.status === 'failed').length,
        providerCount: mappedAll.filter((i) => i.sourceChannel === 'provider')
          .length,
        sandboxSimulatedCount: mappedAll.filter(
          (i) => i.sourceChannel === 'sandbox_simulated',
        ).length,
        internalCount: mappedAll.filter((i) => i.sourceChannel === 'internal')
          .length,
      },
    };
  });
}

/**
 * FR-31: Read-only detailed inspection of a single platform transaction with persisted
 * journal proof, inflow, allocation execution, payout, and wallet withdrawal links.
 */
export async function getAdminTransactionDetail(
  actor: { profileId: string; role: UserRole },
  transactionId: string,
): Promise<AdminTransactionDetailDTO | null> {
  assertAdminRole(actor);

  return withActorDbContext(actor, async (tx) => {
    const [row] = await tx
      .select()
      .from(ledgerTransactions)
      .where(
        and(
          eq(ledgerTransactions.id, transactionId),
          eq(ledgerTransactions.ownerScope, 'customer'),
        ),
      )
      .limit(1);

    if (!row) {
      return null;
    }

    const targetProfileId = row.profileId ?? row.relatedProfileId;
    if (!targetProfileId) {
      return null;
    }

    const [
      hasPayoutsTable,
      hasWithdrawalsTable,
      profileRows,
      kycRows,
      salaryAcctRows,
      inflowRows,
      executionRows,
      journalRows,
      journalEntryRows,
    ] = await Promise.all([
      hasPublicTable(tx, 'beneficiary_payouts'),
      hasWalletWithdrawalsTable(tx),
      tx
        .select({
          id: profiles.id,
          firstName: profiles.firstName,
          lastName: profiles.lastName,
          email: profiles.email,
          accountStatus: profiles.accountStatus,
        })
        .from(profiles)
        .where(eq(profiles.id, targetProfileId))
        .limit(1),
      tx
        .select({ overallStatus: kycVerifications.overallStatus })
        .from(kycVerifications)
        .where(eq(kycVerifications.profileId, targetProfileId))
        .limit(1),
      tx
        .select({
          status: salaryCollectionAccounts.status,
          accountNumber: salaryCollectionAccounts.accountNumber,
          bankName: salaryCollectionAccounts.bankName,
        })
        .from(salaryCollectionAccounts)
        .where(eq(salaryCollectionAccounts.profileId, targetProfileId))
        .limit(1),
      row.inflowId
        ? tx
            .select()
            .from(salaryInflows)
            .where(eq(salaryInflows.id, row.inflowId))
            .limit(1)
        : Promise.resolve([]),
      row.allocationExecutionId
        ? tx
            .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
            .from(allocationExecutions)
            .where(eq(allocationExecutions.id, row.allocationExecutionId))
            .limit(1)
        : Promise.resolve([]),
      row.journalGroupId
        ? tx
            .select()
            .from(ledgerJournals)
            .where(eq(ledgerJournals.id, row.journalGroupId))
            .limit(1)
        : Promise.resolve([]),
      row.journalGroupId
        ? tx
            .select({
              direction: ledgerTransactions.direction,
              amountMinor: ledgerTransactions.amountMinor,
            })
            .from(ledgerTransactions)
            .where(eq(ledgerTransactions.journalGroupId, row.journalGroupId))
        : Promise.resolve([]),
    ]);

    const [payoutRow, withdrawalRow] = await Promise.all([
      hasPayoutsTable && row.journalGroupId
        ? tx
            .select()
            .from(beneficiaryPayouts)
            .where(
              sql`${beneficiaryPayouts.settlementJournalGroupId} = ${row.journalGroupId} OR ${beneficiaryPayouts.reversalJournalGroupId} = ${row.journalGroupId}`,
            )
            .limit(1)
            .then((r) => r[0] ?? null)
        : Promise.resolve(null),
      hasWithdrawalsTable && row.journalGroupId
        ? tx
            .select()
            .from(walletWithdrawals)
            .where(eq(walletWithdrawals.journalGroupId, row.journalGroupId))
            .limit(1)
            .then((r) => r[0] ?? null)
        : Promise.resolve(null),
    ]);

    const customerRow = profileRows[0];
    const kycRow = kycRows[0];
    const acctRow = salaryAcctRows[0];
    const inflowRow = inflowRows[0] ?? null;
    const execRow = executionRows[0] ?? null;
    const journalRow = journalRows[0] ?? null;

    const totalDebitsMinor = journalEntryRows
      .filter((e) => e.direction === 'debit')
      .reduce((s, e) => s + Number(e.amountMinor), 0);
    const totalCreditsMinor = journalEntryRows
      .filter((e) => e.direction === 'credit')
      .reduce((s, e) => s + Number(e.amountMinor), 0);

    const sourceChannel = classifyTransactionSourceChannel({
      inflowProviderName: inflowRow?.providerName ?? null,
      entryType: row.entryType,
      destinationType: row.destinationType,
      hasPayoutLink: Boolean(payoutRow),
    });

    const fullName = customerRow
      ? `${customerRow.firstName} ${customerRow.lastName}`.trim()
      : 'Customer';

    return {
      readOnly: true,
      transaction: {
        id: row.id,
        reference: row.reference,
        profileId: targetProfileId,
        customerName: fullName,
        customerEmail: customerRow?.email ?? '',
        direction: row.direction,
        entryType: row.entryType,
        category: row.category,
        destinationType: row.destinationType,
        destinationId: row.destinationId,
        destinationLabel: row.destinationLabel,
        amountMinor: Number(row.amountMinor),
        currency: row.currency,
        status: row.status,
        sourceChannel,
        inflowId: row.inflowId,
        allocationExecutionId: row.allocationExecutionId,
        providerReference: row.providerReference,
        narration: row.narration,
        occurredAt: row.occurredAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
      },
      customer: {
        id: targetProfileId,
        fullName,
        email: customerRow?.email ?? '',
        accountStatus: customerRow?.accountStatus ?? 'active',
        kycOverallStatus: kycRow?.overallStatus ?? 'NOT_STARTED',
        salaryAccountStatus: acctRow?.status ?? 'not_provisioned',
        salaryAccountNumberMasked: acctRow?.accountNumber
          ? maskIdentityNumber(acctRow.accountNumber)
          : null,
        salaryAccountBankName: acctRow?.bankName ?? null,
      },
      journal: journalRow
        ? {
            journalGroupId: journalRow.id,
            journalType: journalRow.journalType,
            status: journalRow.status,
            balanced:
              totalDebitsMinor === totalCreditsMinor && totalDebitsMinor > 0,
            totalDebitsMinor,
            totalCreditsMinor,
            entryCount: journalEntryRows.length,
          }
        : null,
      inflow: inflowRow
        ? {
            id: inflowRow.id,
            providerName: inflowRow.providerName,
            providerMode: inflowRow.providerMode,
            providerTransactionRef: inflowRow.providerTransactionRef,
            grossAmountMinor:
              inflowRow.grossAmountMinor !== null
                ? Number(inflowRow.grossAmountMinor)
                : null,
            providerFeeMinor: Number(inflowRow.providerFeeMinor),
            netAmountMinor: Number(
              inflowRow.netAmountMinor ?? inflowRow.amountMinor,
            ),
            status: inflowRow.status,
            payerName: inflowRow.payerName,
            payerBankName: inflowRow.payerBankName,
            narration: inflowRow.narration,
            isSimulated: inflowRow.providerName === 'sandbox_admin_deposit',
            confirmedAt: inflowRow.confirmedAt
              ? inflowRow.confirmedAt.toISOString()
              : null,
          }
        : null,
      allocationExecution: execRow
        ? {
            id: execRow.id,
            status: execRow.status,
            triggerType:
              execRow.snapshotJson?.triggerType === 'automatic'
                ? 'automatic'
                : 'manual',
            inflowNetAmountMinor: Number(execRow.inflowNetAmountMinor),
            totalAllocatedMinor: Number(execRow.totalAllocatedMinor),
            totalWalletAllocatedMinor: Number(execRow.totalWalletAllocatedMinor),
            totalBeneficiaryReservedMinor: Number(
              execRow.totalBeneficiaryReservedMinor,
            ),
            spendableRemainderMinor: Number(execRow.unallocatedRemainderMinor),
            evaluatedRulesCount: execRow.evaluatedRulesCount,
            allocatedRulesCount: execRow.allocatedRulesCount,
            skippedRulesCount: execRow.skippedRulesCount,
            executedAt: execRow.executedAt
              ? execRow.executedAt.toISOString()
              : null,
          }
        : null,
      payout: payoutRow
        ? {
            id: payoutRow.id,
            operationReference: payoutRow.operationReference,
            providerReference: payoutRow.providerReference,
            providerMode: payoutRow.providerMode,
            status: payoutRow.status,
            verifiedBankName: payoutRow.verifiedBankName,
            verifiedAccountNumberMasked: payoutRow.verifiedAccountNumberMasked,
            verifiedAccountName: payoutRow.verifiedAccountName,
            amountMinor: Number(payoutRow.amountMinor),
            providerFeeMinor: Number(payoutRow.providerFeeMinor),
            failureCode: payoutRow.failureCode,
            failureReason: payoutRow.failureReason,
            initiatedAt: payoutRow.initiatedAt.toISOString(),
            completedAt: payoutRow.completedAt
              ? payoutRow.completedAt.toISOString()
              : null,
          }
        : null,
      walletWithdrawal: withdrawalRow
        ? {
            id: withdrawalRow.id,
            walletId: withdrawalRow.walletId,
            reference: withdrawalRow.reference,
            amountMinor: Number(withdrawalRow.amountMinor),
            feeMinor: Number(withdrawalRow.feeMinor),
            narration: withdrawalRow.narration,
            walletBalanceAfterMinor: Number(
              withdrawalRow.walletBalanceAfterMinor,
            ),
            spendableBalanceAfterMinor: Number(
              withdrawalRow.spendableBalanceAfterMinor,
            ),
            occurredAt: withdrawalRow.occurredAt.toISOString(),
          }
        : null,
    };
  });
}

function mapSnapshotEvaluations(
  snapshotJson: typeof allocationExecutions.$inferSelect['snapshotJson'],
): AllocationRuleEvaluationDTO[] {
  if (!snapshotJson || !Array.isArray(snapshotJson.evaluations)) {
    return [];
  }
  return snapshotJson.evaluations.map((ev) => ({
    ruleId: ev.ruleId,
    ruleName: ev.ruleName,
    priority: ev.priority,
    destinationType: ev.destinationType,
    executionKind: ev.executionKind,
    destinationId: ev.destinationId,
    destinationName: ev.destinationName,
    allocationMethod: ev.allocationMethod,
    allocationValue: Number(ev.allocationValue),
    ruleStatus: ev.ruleStatus,
    outcome: ev.outcome,
    skipReason: ev.skipReason as AllocationRuleEvaluationDTO['skipReason'],
    requestedAmountMinor: Number(ev.requestedAmountMinor),
    allocatedAmountMinor: Number(ev.allocatedAmountMinor),
    remainingBeforeMinor: Number(ev.remainingBeforeMinor),
    remainingAfterMinor: Number(ev.remainingAfterMinor),
    shortfallMinor: Number(ev.shortfallMinor),
  }));
}

/**
 * FR-32: Unified sandbox activity & admin test-run history + eligible-user selector.
 * Clearly distinguishes sandbox test runs from live customer records and enforces
 * eligibility criteria (verified, active, KYC approved, active non-live salary account).
 */
export async function listAdminTestRuns(
  actor: { profileId: string; role: UserRole },
  filters: {
    kind?: AdminTestRunKind;
    profileId?: string;
    search?: string;
  } = {},
): Promise<AdminTestRunsOverviewDTO> {
  assertAdminRole(actor);

  return withActorDbContext(actor, async (tx) => {
    const [hasFundingReqTable, hasPayoutsTable] = await Promise.all([
      hasPublicTable(tx, 'sandbox_funding_requests'),
      hasPublicTable(tx, 'beneficiary_payouts'),
    ]);

    const [
      profileRows,
      walletRows,
      beneficiaryRows,
      ruleRows,
      simInflowRows,
      executionRows,
      fundingRows,
      payoutRows,
    ] = await Promise.all([
      tx
        .select({
          id: profiles.id,
          firstName: profiles.firstName,
          lastName: profiles.lastName,
          email: profiles.email,
          accountStatus: profiles.accountStatus,
          emailVerifiedAt: profiles.emailVerifiedAt,
          role: userRoles.role,
          kycStatus: kycVerifications.status,
          kycOverallStatus: kycVerifications.overallStatus,
          salaryAccountStatus: salaryCollectionAccounts.status,
          salaryAccountNumber: salaryCollectionAccounts.accountNumber,
          salaryAccountBankName: salaryCollectionAccounts.bankName,
          salaryAccountProviderMode: salaryCollectionAccounts.providerMode,
        })
        .from(profiles)
        .leftJoin(userRoles, eq(userRoles.profileId, profiles.id))
        .leftJoin(kycVerifications, eq(kycVerifications.profileId, profiles.id))
        .leftJoin(
          salaryCollectionAccounts,
          eq(salaryCollectionAccounts.profileId, profiles.id),
        ),
      tx
        .select({ id: wallets.id, name: wallets.name })
        .from(wallets),
      tx
        .select({ id: beneficiaries.id, accountName: beneficiaries.accountName })
        .from(beneficiaries),
      tx
        .select()
        .from(splitRules)
        .where(eq(splitRules.status, 'active')),
      tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.providerName, 'sandbox_admin_deposit'))
        .orderBy(desc(salaryInflows.createdAt))
        .limit(200),
      tx
        .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
        .from(allocationExecutions),
      hasFundingReqTable
        ? tx
            .select()
            .from(sandboxFundingRequests)
            .orderBy(desc(sandboxFundingRequests.createdAt))
            .limit(200)
        : Promise.resolve([]),
      hasPayoutsTable
        ? tx
            .select()
            .from(beneficiaryPayouts)
            .orderBy(desc(beneficiaryPayouts.initiatedAt))
            .limit(200)
        : Promise.resolve([]),
    ]);

    const profileLookup = new Map(
      profileRows.map((p) => [
        p.id,
        {
          name: `${p.firstName} ${p.lastName}`.trim(),
          email: p.email,
        },
      ]),
    );
    const walletNames = new Map(walletRows.map((w) => [w.id, w.name]));
    const benNames = new Map(beneficiaryRows.map((b) => [b.id, b.accountName]));
    const executionByInflowId = new Map(
      executionRows.map((ex) => [ex.inflowId, ex]),
    );

    const activeRulesByProfile = new Map<
      string,
      AdminTestRunEligibleCustomerDTO['activeRulesPreview']
    >();
    for (const r of ruleRows) {
      const list = activeRulesByProfile.get(r.profileId) ?? [];
      list.push({
        id: r.id,
        priority: r.priority,
        name: r.name,
        destinationType: r.destinationType,
        destinationName:
          r.destinationType === 'wallet'
            ? (r.walletId ? walletNames.get(r.walletId) : null) ?? 'Wallet'
            : (r.beneficiaryId ? benNames.get(r.beneficiaryId) : null) ??
              'Beneficiary',
        allocationMethod: r.allocationMethod,
        allocationValue: Number(r.allocationValue),
      });
      activeRulesByProfile.set(r.profileId, list);
    }
    for (const list of activeRulesByProfile.values()) {
      list.sort((a, b) => a.priority - b.priority);
    }

    // Build eligible customer list + ineligible reason breakdown
    const eligibleCustomers: AdminTestRunEligibleCustomerDTO[] = [];
    const ineligibleCounts = new Map<
      string,
      { code: string; label: string; count: number }
    >();
    let totalIneligibleCustomers = 0;

    const bumpIneligible = (code: string, label: string) => {
      const existing = ineligibleCounts.get(code);
      if (existing) {
        existing.count += 1;
      } else {
        ineligibleCounts.set(code, { code, label, count: 1 });
      }
    };

    for (const row of profileRows) {
      if ((row.role ?? 'customer') !== 'customer') continue;
      if (row.accountStatus !== 'active') {
        totalIneligibleCustomers += 1;
        bumpIneligible(
          'ACCOUNT_NOT_ACTIVE',
          'Account is closed, pending verification, restricted, or suspended',
        );
        continue;
      }
      if (!row.emailVerifiedAt) {
        totalIneligibleCustomers += 1;
        bumpIneligible('EMAIL_NOT_VERIFIED', 'Email address not verified');
        continue;
      }
      if (row.kycStatus !== 'approved' || row.kycOverallStatus !== 'APPROVED') {
        totalIneligibleCustomers += 1;
        bumpIneligible(
          'KYC_NOT_APPROVED',
          'Nigerian KYC verification not yet approved',
        );
        continue;
      }
      if (row.salaryAccountStatus !== 'active' || !row.salaryAccountNumber) {
        totalIneligibleCustomers += 1;
        bumpIneligible(
          'NO_ACTIVE_SALARY_ACCOUNT',
          'No active dedicated salary collection account provisioned',
        );
        continue;
      }
      if (
        (row.salaryAccountProviderMode ?? '').trim().toLowerCase() === 'live'
      ) {
        totalIneligibleCustomers += 1;
        bumpIneligible(
          'LIVE_ACCOUNT_EXCLUDED',
          'Live provider salary accounts are excluded from sandbox simulation',
        );
        continue;
      }

      const activeRulesPreview = activeRulesByProfile.get(row.id) ?? [];
      eligibleCustomers.push({
        profileId: row.id,
        customerName: `${row.firstName} ${row.lastName}`.trim(),
        customerEmail: row.email,
        salaryAccountNumberMasked: maskIdentityNumber(row.salaryAccountNumber),
        salaryAccountBankName: row.salaryAccountBankName,
        salaryAccountProviderMode: row.salaryAccountProviderMode,
        activeRulesCount: activeRulesPreview.length,
        activeRulesPreview,
      });
    }

    const runs: AdminTestRunItemDTO[] = [];

    // 1. Admin simulated pay-ins
    for (const inf of simInflowRows) {
      const customer = profileLookup.get(inf.profileId);
      const exec = executionByInflowId.get(inf.id) ?? null;
      const adminIdMatch =
        inf.senderSessionId && inf.senderSessionId.startsWith('admin:')
          ? inf.senderSessionId.slice('admin:'.length)
          : null;
      const initiatingAdmin = adminIdMatch
        ? profileLookup.get(adminIdMatch)
        : null;

      let outcomeSummary = 'Simulated salary credited; no active split rules ran.';
      if (exec) {
        outcomeSummary =
          exec.status === 'completed'
            ? `Credited & split completed (${exec.allocatedRulesCount} rule${exec.allocatedRulesCount === 1 ? '' : 's'} allocated).`
            : exec.status === 'partially_completed'
              ? `Credited & split partially completed (${exec.allocatedRulesCount} allocated, ${exec.skippedRulesCount} skipped).`
              : `Credited; split execution status: ${exec.status}.`;
      }

      runs.push({
        id: `sim:${inf.id}`,
        kind: 'simulated_pay_in',
        isSandboxActivity: true,
        label: 'Simulated Pay-In',
        profileId: inf.profileId,
        customerName: customer?.name ?? 'Customer',
        customerEmail: customer?.email ?? '',
        reference: inf.providerTransactionRef,
        amountMinor: Number(inf.amountMinor),
        currency: inf.currency,
        status: inf.status,
        outcomeSummary,
        initiatedByLabel: initiatingAdmin
          ? `${initiatingAdmin.name} (Admin)`
          : 'Administrator',
        inflowId: inf.id,
        executionId: exec?.id ?? null,
        executionStatus: exec?.status ?? null,
        allocatedRulesCount: exec ? exec.allocatedRulesCount : null,
        skippedRulesCount: exec ? exec.skippedRulesCount : null,
        createdAt: inf.createdAt.toISOString(),
        completedAt: inf.confirmedAt ? inf.confirmedAt.toISOString() : null,
      });
    }

    // 2. Customer sandbox funding requests
    for (const fr of fundingRows) {
      const customer = profileLookup.get(fr.profileId);
      const reviewer = fr.reviewedByProfileId
        ? profileLookup.get(fr.reviewedByProfileId)
        : null;
      const exec = fr.inflowId
        ? (executionByInflowId.get(fr.inflowId) ?? null)
        : null;

      const outcomeSummary =
        fr.status === 'credited'
          ? exec
            ? `Approved & credited (${exec.allocatedRulesCount} rule${exec.allocatedRulesCount === 1 ? '' : 's'} allocated).`
            : 'Approved & credited to sandbox salary ledger.'
          : fr.status === 'rejected'
            ? `Rejected${fr.rejectionReason ? `: ${fr.rejectionReason}` : '.'}`
            : 'Awaiting administrator review.';

      runs.push({
        id: `req:${fr.id}`,
        kind: 'funding_request',
        isSandboxActivity: true,
        label: 'Sandbox Funding Request',
        profileId: fr.profileId,
        customerName: customer?.name ?? 'Customer',
        customerEmail: customer?.email ?? '',
        reference: fr.providerTransactionRef ?? fr.idempotencyReference,
        amountMinor: Number(fr.amountMinor),
        currency: fr.currency,
        status: fr.status,
        outcomeSummary,
        initiatedByLabel: reviewer
          ? `Reviewed by ${reviewer.name}`
          : 'Customer Request',
        inflowId: fr.inflowId,
        executionId: exec?.id ?? null,
        executionStatus: exec?.status ?? null,
        allocatedRulesCount: exec ? exec.allocatedRulesCount : null,
        skippedRulesCount: exec ? exec.skippedRulesCount : null,
        createdAt: fr.createdAt.toISOString(),
        completedAt: (fr.creditedAt ?? fr.rejectedAt)?.toISOString() ?? null,
      });
    }

    // 3. Sandbox beneficiary payouts (strictly non-live)
    const sandboxPayouts = payoutRows.filter(
      (p) => (p.providerMode ?? 'Test').toLowerCase() !== 'live',
    );
    for (const p of sandboxPayouts) {
      const customer = profileLookup.get(p.profileId);
      const initiator = profileLookup.get(p.initiatedByProfileId);
      const outcomeSummary =
        p.status === 'succeeded'
          ? `Sandbox payout settled to ${p.verifiedAccountName} (${p.verifiedBankName}).`
          : p.status === 'failed' || p.status === 'rejected' || p.status === 'reversed'
            ? `Payout ${p.status}${p.failureReason ? `: ${p.failureReason}` : '.'}`
            : `Payout ${p.status} with HePaid sandbox.`;

      runs.push({
        id: `pay:${p.id}`,
        kind: 'sandbox_payout',
        isSandboxActivity: true,
        label: 'Sandbox Beneficiary Payout',
        profileId: p.profileId,
        customerName: customer?.name ?? 'Customer',
        customerEmail: customer?.email ?? '',
        reference: p.operationReference,
        amountMinor: Number(p.amountMinor),
        currency: p.currency,
        status: p.status,
        outcomeSummary,
        initiatedByLabel: initiator
          ? `${initiator.name} (Admin)`
          : 'Administrator',
        inflowId: p.inflowId,
        executionId: p.allocationExecutionId,
        executionStatus: null,
        allocatedRulesCount: null,
        skippedRulesCount: null,
        createdAt: p.initiatedAt.toISOString(),
        completedAt: p.completedAt ? p.completedAt.toISOString() : null,
      });
    }

    runs.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const searchLower = filters.search?.trim().toLowerCase() ?? '';
    const filteredRuns = runs.filter((r) => {
      if (filters.kind && r.kind !== filters.kind) return false;
      if (filters.profileId && r.profileId !== filters.profileId) return false;
      if (!searchLower) return true;
      return (
        r.customerName.toLowerCase().includes(searchLower) ||
        r.customerEmail.toLowerCase().includes(searchLower) ||
        r.reference.toLowerCase().includes(searchLower) ||
        r.outcomeSummary.toLowerCase().includes(searchLower)
      );
    });

    return {
      sandboxDepositEnabled: isSandboxAdminDepositEnabled(),
      summary: {
        totalSandboxRuns: runs.length,
        simulatedPayInsCount: simInflowRows.length,
        simulatedPayInsMinor: simInflowRows.reduce(
          (sum, inf) => sum + Number(inf.amountMinor),
          0,
        ),
        fundingRequestsCount: fundingRows.length,
        fundingRequestsCreditedCount: fundingRows.filter(
          (fr) => fr.status === 'credited',
        ).length,
        sandboxPayoutsCount: sandboxPayouts.length,
        sandboxPayoutsSucceededCount: sandboxPayouts.filter(
          (p) => p.status === 'succeeded',
        ).length,
      },
      eligibleCustomers,
      ineligibleSummary: {
        totalIneligibleCustomers,
        reasons: Array.from(ineligibleCounts.values()).sort(
          (a, b) => b.count - a.count,
        ),
      },
      runs: filteredRuns,
    };
  });
}

/**
 * FR-32: Read-only detailed inspection of a single sandbox test run (simulated pay-in,
 * sandbox funding request, or sandbox beneficiary payout) with rule-by-rule execution breakdown.
 */
export async function getAdminTestRunDetail(
  actor: { profileId: string; role: UserRole },
  runId: string,
): Promise<AdminTestRunDetailDTO | null> {
  assertAdminRole(actor);

  const trimmed = runId.trim();
  let kindHint: AdminTestRunKind | null = null;
  let uuid = trimmed;

  if (trimmed.startsWith('sim:')) {
    kindHint = 'simulated_pay_in';
    uuid = trimmed.slice(4);
  } else if (trimmed.startsWith('req:')) {
    kindHint = 'funding_request';
    uuid = trimmed.slice(4);
  } else if (trimmed.startsWith('pay:')) {
    kindHint = 'sandbox_payout';
    uuid = trimmed.slice(4);
  }

  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(uuid)) {
    return null;
  }

  return withActorDbContext(actor, async (tx) => {
    const [hasFundingReqTable, hasPayoutsTable] = await Promise.all([
      hasPublicTable(tx, 'sandbox_funding_requests'),
      hasPublicTable(tx, 'beneficiary_payouts'),
    ]);

    const loadProfileLabel = async (id: string | null | undefined) => {
      if (!id) return null;
      const [p] = await tx
        .select({
          firstName: profiles.firstName,
          lastName: profiles.lastName,
          email: profiles.email,
        })
        .from(profiles)
        .where(eq(profiles.id, id))
        .limit(1);
      return p
        ? { name: `${p.firstName} ${p.lastName}`.trim(), email: p.email }
        : null;
    };

    const loadExecutionByInflowId = async (inflowId: string | null) => {
      if (!inflowId) return null;
      const [ex] = await tx
        .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
        .from(allocationExecutions)
        .where(eq(allocationExecutions.inflowId, inflowId))
        .limit(1);
      if (!ex) return null;
      return {
        executionId: ex.id,
        status: ex.status,
        triggerType:
          ex.snapshotJson?.triggerType === 'automatic'
            ? ('automatic' as const)
            : ('manual' as const),
        inflowNetAmountMinor: Number(ex.inflowNetAmountMinor),
        totalAllocatedMinor: Number(ex.totalAllocatedMinor),
        totalWalletAllocatedMinor: Number(ex.totalWalletAllocatedMinor),
        totalBeneficiaryReservedMinor: Number(ex.totalBeneficiaryReservedMinor),
        spendableRemainderMinor: Number(ex.unallocatedRemainderMinor),
        shortfallTriggered: ex.shortfallTriggered,
        evaluatedRulesCount: ex.evaluatedRulesCount,
        allocatedRulesCount: ex.allocatedRulesCount,
        skippedRulesCount: ex.skippedRulesCount,
        executedAt: ex.executedAt ? ex.executedAt.toISOString() : null,
        evaluations: mapSnapshotEvaluations(ex.snapshotJson),
      };
    };

    // Try simulated pay-in
    if (!kindHint || kindHint === 'simulated_pay_in') {
      const [inf] = await tx
        .select()
        .from(salaryInflows)
        .where(
          and(
            eq(salaryInflows.id, uuid),
            eq(salaryInflows.providerName, 'sandbox_admin_deposit'),
          ),
        )
        .limit(1);

      if (inf) {
        const customer = await loadProfileLabel(inf.profileId);
        const adminId =
          inf.senderSessionId && inf.senderSessionId.startsWith('admin:')
            ? inf.senderSessionId.slice('admin:'.length)
            : null;
        const initiator = await loadProfileLabel(adminId);
        const execution = await loadExecutionByInflowId(inf.id);

        return {
          simulatedLabel: 'Simulated Pay-In — Not an actual HePaid payment',
          run: {
            id: `sim:${inf.id}`,
            kind: 'simulated_pay_in',
            isSandboxActivity: true,
            label: 'Simulated Pay-In',
            profileId: inf.profileId,
            customerName: customer?.name ?? 'Customer',
            customerEmail: customer?.email ?? '',
            reference: inf.providerTransactionRef,
            amountMinor: Number(inf.amountMinor),
            currency: inf.currency,
            status: inf.status,
            outcomeSummary: execution
              ? `Credited & split ${execution.status.replace('_', ' ')} (${execution.allocatedRulesCount} allocated, ${execution.skippedRulesCount} skipped).`
              : 'Simulated salary credited; no active split rules executed.',
            initiatedByLabel: initiator
              ? `${initiator.name} (Admin)`
              : 'Administrator',
            inflowId: inf.id,
            executionId: execution?.executionId ?? null,
            executionStatus: execution?.status ?? null,
            allocatedRulesCount: execution?.allocatedRulesCount ?? null,
            skippedRulesCount: execution?.skippedRulesCount ?? null,
            createdAt: inf.createdAt.toISOString(),
            completedAt: inf.confirmedAt ? inf.confirmedAt.toISOString() : null,
          },
          inflow: {
            id: inf.id,
            providerName: inf.providerName,
            providerMode: inf.providerMode,
            providerTransactionRef: inf.providerTransactionRef,
            amountMinor: Number(inf.amountMinor),
            currency: inf.currency,
            status: inf.status,
            payerName: inf.payerName,
            narration: inf.narration,
            confirmedAt: inf.confirmedAt ? inf.confirmedAt.toISOString() : null,
          },
          execution,
          fundingRequest: null,
          payout: null,
        };
      }
    }

    // Try funding request
    if (hasFundingReqTable && (!kindHint || kindHint === 'funding_request')) {
      const [fr] = await tx
        .select()
        .from(sandboxFundingRequests)
        .where(eq(sandboxFundingRequests.id, uuid))
        .limit(1);

      if (fr) {
        const customer = await loadProfileLabel(fr.profileId);
        const reviewer = await loadProfileLabel(fr.reviewedByProfileId);
        const execution = await loadExecutionByInflowId(fr.inflowId);
        const inflowRow = fr.inflowId
          ? await tx
              .select()
              .from(salaryInflows)
              .where(eq(salaryInflows.id, fr.inflowId))
              .limit(1)
              .then((r) => r[0] ?? null)
          : null;

        return {
          simulatedLabel: 'Sandbox Funding Request — Educational Sandbox Only',
          run: {
            id: `req:${fr.id}`,
            kind: 'funding_request',
            isSandboxActivity: true,
            label: 'Sandbox Funding Request',
            profileId: fr.profileId,
            customerName: customer?.name ?? 'Customer',
            customerEmail: customer?.email ?? '',
            reference: fr.providerTransactionRef ?? fr.idempotencyReference,
            amountMinor: Number(fr.amountMinor),
            currency: fr.currency,
            status: fr.status,
            outcomeSummary:
              fr.status === 'credited'
                ? 'Approved and credited via sandbox deposit.'
                : fr.status === 'rejected'
                  ? `Rejected${fr.rejectionReason ? `: ${fr.rejectionReason}` : '.'}`
                  : 'Pending administrator review.',
            initiatedByLabel: reviewer
              ? `Reviewed by ${reviewer.name}`
              : 'Customer Request',
            inflowId: fr.inflowId,
            executionId: execution?.executionId ?? null,
            executionStatus: execution?.status ?? null,
            allocatedRulesCount: execution?.allocatedRulesCount ?? null,
            skippedRulesCount: execution?.skippedRulesCount ?? null,
            createdAt: fr.createdAt.toISOString(),
            completedAt: (fr.creditedAt ?? fr.rejectedAt)?.toISOString() ?? null,
          },
          inflow: inflowRow
            ? {
                id: inflowRow.id,
                providerName: inflowRow.providerName,
                providerMode: inflowRow.providerMode,
                providerTransactionRef: inflowRow.providerTransactionRef,
                amountMinor: Number(inflowRow.amountMinor),
                currency: inflowRow.currency,
                status: inflowRow.status,
                payerName: inflowRow.payerName,
                narration: inflowRow.narration,
                confirmedAt: inflowRow.confirmedAt
                  ? inflowRow.confirmedAt.toISOString()
                  : null,
              }
            : null,
          execution,
          fundingRequest: {
            id: fr.id,
            amountMinor: Number(fr.amountMinor),
            reason: fr.reason,
            status: fr.status,
            idempotencyReference: fr.idempotencyReference,
            rejectionReason: fr.rejectionReason,
            reviewedAt: fr.reviewedAt ? fr.reviewedAt.toISOString() : null,
            creditedAt: fr.creditedAt ? fr.creditedAt.toISOString() : null,
          },
          payout: null,
        };
      }
    }

    // Try sandbox payout
    if (hasPayoutsTable && (!kindHint || kindHint === 'sandbox_payout')) {
      const [p] = await tx
        .select()
        .from(beneficiaryPayouts)
        .where(eq(beneficiaryPayouts.id, uuid))
        .limit(1);

      if (p && (p.providerMode ?? 'Test').toLowerCase() !== 'live') {
        const customer = await loadProfileLabel(p.profileId);
        const initiator = await loadProfileLabel(p.initiatedByProfileId);
        const execution = await loadExecutionByInflowId(p.inflowId);

        return {
          simulatedLabel: 'HePaid Sandbox Beneficiary Payout — No Real Money',
          run: {
            id: `pay:${p.id}`,
            kind: 'sandbox_payout',
            isSandboxActivity: true,
            label: 'Sandbox Beneficiary Payout',
            profileId: p.profileId,
            customerName: customer?.name ?? 'Customer',
            customerEmail: customer?.email ?? '',
            reference: p.operationReference,
            amountMinor: Number(p.amountMinor),
            currency: p.currency,
            status: p.status,
            outcomeSummary:
              p.status === 'succeeded'
                ? `Settled to ${p.verifiedAccountName} (${p.verifiedBankName}).`
                : `Status: ${p.status}${p.failureReason ? ` — ${p.failureReason}` : ''}`,
            initiatedByLabel: initiator
              ? `${initiator.name} (Admin)`
              : 'Administrator',
            inflowId: p.inflowId,
            executionId: p.allocationExecutionId,
            executionStatus: execution?.status ?? null,
            allocatedRulesCount: execution?.allocatedRulesCount ?? null,
            skippedRulesCount: execution?.skippedRulesCount ?? null,
            createdAt: p.initiatedAt.toISOString(),
            completedAt: p.completedAt ? p.completedAt.toISOString() : null,
          },
          inflow: null,
          execution,
          fundingRequest: null,
          payout: {
            id: p.id,
            operationReference: p.operationReference,
            providerReference: p.providerReference,
            providerMode: p.providerMode,
            verifiedBankName: p.verifiedBankName,
            verifiedAccountNumberMasked: p.verifiedAccountNumberMasked,
            verifiedAccountName: p.verifiedAccountName,
            amountMinor: Number(p.amountMinor),
            providerFeeMinor: Number(p.providerFeeMinor),
            status: p.status,
            failureCode: p.failureCode,
            failureReason: p.failureReason,
            initiatedAt: p.initiatedAt.toISOString(),
            completedAt: p.completedAt ? p.completedAt.toISOString() : null,
          },
        };
      }
    }

    return null;
  });
}
