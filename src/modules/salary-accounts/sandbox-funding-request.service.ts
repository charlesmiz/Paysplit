import crypto from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
} from '../../db/index.ts';
import {
  kycVerifications,
  profiles,
  salaryCollectionAccounts,
  sandboxFundingRequests,
} from '../../db/schema.ts';
import type {
  AdminFundingRequestApproveResultDTO,
  AdminFundingRequestsOverviewDTO,
  AdminSandboxFundingRequestDTO,
  CustomerSandboxFundingRequestsResponseDTO,
  SandboxCreditBlocker,
  SandboxFundingRequestDTO,
  SandboxFundingRequestStatus,
  UserRole,
} from '../../shared/types/domain.ts';
import {
  isAdminRole,
  isCustomerRole,
} from '../../lib/security/access-control.ts';
import { tryAutoExecuteSalaryAllocationForInflow } from '../allocations/allocation.service.ts';
import { notifyCustomerByProfileId } from '../users/users.service.ts';
import {
  ensureSandboxTestSalaryAccountInTx,
  isSandboxAdminDepositEnabled,
  recordAdminSandboxSalaryDepositInTx,
  SANDBOX_ADMIN_DEPOSIT_SIMULATED_LABEL,
} from './salary-account.service.ts';

const MAX_SANDBOX_FUNDING_AMOUNT_MINOR = 50_000_000_000;
const MIGRATION_0006_REQUIRED_NOTICE =
  'Database migration 0006_sandbox_funding_requests.sql has not been applied yet. Apply the migration before creating or reviewing sandbox funding requests.';
const MIGRATION_0007_REQUIRED_NOTICE =
  'Database migration 0007_sandbox_funding_requests_nullable_account.sql has not been applied yet. Apply migration 0007 to allow pending sandbox funding requests before salary-account provisioning.';

export class SandboxFundingRequestError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'SandboxFundingRequestError';
  }
}

function isMissingFundingRequestsTableError(error: unknown): boolean {
  const inspect = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const record = err as { code?: unknown; message?: unknown; cause?: unknown };
    const code = typeof record.code === 'string' ? record.code : '';
    const message = typeof record.message === 'string' ? record.message : '';
    if (
      code === '42P01' &&
      message.toLowerCase().includes('sandbox_funding_requests')
    ) {
      return true;
    }
    if (
      message.toLowerCase().includes('relation') &&
      message.toLowerCase().includes('sandbox_funding_requests') &&
      message.toLowerCase().includes('does not exist')
    ) {
      return true;
    }
    if (record.cause && record.cause !== err) {
      return inspect(record.cause);
    }
    return false;
  };
  return inspect(error);
}

function isSalaryAccountNotNullViolation(error: unknown): boolean {
  const inspect = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const record = err as {
      code?: unknown;
      column?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    const code = typeof record.code === 'string' ? record.code : '';
    const column = typeof record.column === 'string' ? record.column : '';
    const message = typeof record.message === 'string' ? record.message : '';
    if (
      code === '23502' &&
      (column === 'salary_account_id' ||
        message.toLowerCase().includes('salary_account_id'))
    ) {
      return true;
    }
    if (record.cause && record.cause !== err) {
      return inspect(record.cause);
    }
    return false;
  };
  return inspect(error);
}

function maskAccountNumber(accountNumber: string | null): string | null {
  if (!accountNumber) return null;
  const trimmed = accountNumber.trim();
  if (trimmed.length <= 4) return trimmed;
  return `${'*'.repeat(Math.max(4, trimmed.length - 4))}${trimmed.slice(-4)}`;
}

function mapRequestRow(
  row: typeof sandboxFundingRequests.$inferSelect,
): SandboxFundingRequestDTO {
  return {
    id: row.id,
    profileId: row.profileId,
    salaryAccountId: row.salaryAccountId ?? null,
    amountMinor: Number(row.amountMinor),
    currency: row.currency,
    reason: row.reason,
    status: row.status,
    idempotencyReference: row.idempotencyReference,
    rejectionReason: row.rejectionReason ?? null,
    inflowId: row.inflowId ?? null,
    providerTransactionRef: row.providerTransactionRef ?? null,
    simulatedLabel: SANDBOX_ADMIN_DEPOSIT_SIMULATED_LABEL,
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    rejectedAt: row.rejectedAt ? row.rejectedAt.toISOString() : null,
    creditedAt: row.creditedAt ? row.creditedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function assertAdminRole(role: UserRole): void {
  if (!isAdminRole(role)) {
    throw new SandboxFundingRequestError(
      'Administrator privileges are required to review sandbox funding requests.',
      403,
      'ADMIN_ACCESS_REQUIRED',
    );
  }
}

/**
 * Dedicated request-submission eligibility for sandbox funding requests.
 * Intentionally decoupled from live financial execution (`evaluateFinancialEligibility`),
 * KYC approval, and salary-account provisioning so active verified customers can submit
 * pending requests in sandbox mode even before provisioning completes.
 *
 * Shared identically between GET /api/v1/sandbox-funding-requests and
 * POST /api/v1/sandbox-funding-requests to prevent GET/POST eligibility drift.
 */
export function evaluateSandboxFundingRequestEligibility(params: {
  sandboxEnabled: boolean;
  role: UserRole;
  emailVerifiedAt: Date | null;
  accountStatus: string;
  salaryAccountProviderMode: string | null;
}): {
  eligibleToRequest: boolean;
  code: string | null;
  ineligibilityReason: string | null;
} {
  if (!params.sandboxEnabled) {
    return {
      eligibleToRequest: false,
      code: 'SANDBOX_FUNDING_DISABLED',
      ineligibilityReason:
        'Sandbox funding requests are currently disabled in this environment. Require PAYSPLIT_APP_MODE="sandbox", HEPAID_ENV="sandbox", and ENABLE_SANDBOX_ADMIN_DEPOSIT="true".',
    };
  }
  if (!isCustomerRole(params.role)) {
    return {
      eligibleToRequest: false,
      code: 'CUSTOMER_ROLE_REQUIRED',
      ineligibilityReason:
        'Only customer accounts can submit sandbox funding requests.',
    };
  }
  if (!params.emailVerifiedAt) {
    return {
      eligibleToRequest: false,
      code: 'EMAIL_NOT_VERIFIED',
      ineligibilityReason:
        'Verify your email address before requesting sandbox funding.',
    };
  }
  if (params.accountStatus !== 'active') {
    return {
      eligibleToRequest: false,
      code: 'ACCOUNT_NOT_ACTIVE',
      ineligibilityReason:
        'Your PaySplit account must be active to request sandbox funding.',
    };
  }
  if (
    params.salaryAccountProviderMode &&
    params.salaryAccountProviderMode.trim().toLowerCase() === 'live'
  ) {
    return {
      eligibleToRequest: false,
      code: 'LIVE_ACCOUNT_SIMULATION_FORBIDDEN',
      ineligibilityReason:
        'Sandbox funding requests cannot target a Live-mode salary collection account.',
    };
  }
  return {
    eligibleToRequest: true,
    code: null,
    ineligibilityReason: null,
  };
}

/**
 * Strict simulated-credit eligibility enforced before an administrator can
 * approve and post a simulated sandbox deposit to the customer's ledger.
 */
export function evaluateSandboxSimulatedCreditEligibility(params: {
  sandboxEnabled: boolean;
  emailVerifiedAt: Date | null;
  accountStatus: string;
  kycStatus: string | null;
  kycOverallStatus: string | null;
  salaryAccountStatus: string | null;
  salaryAccountProviderMode: string | null;
}): {
  canReceiveSimulatedCredit: boolean;
  creditBlockers: SandboxCreditBlocker[];
  creditIneligibilityReason: string | null;
} {
  const creditBlockers: SandboxCreditBlocker[] = [];
  const reasons: string[] = [];

  if (!params.sandboxEnabled) {
    creditBlockers.push('sandbox_funding_disabled');
    reasons.push(
      'Sandbox deposit environment safeguards are disabled (require PAYSPLIT_APP_MODE="sandbox", HEPAID_ENV="sandbox", and ENABLE_SANDBOX_ADMIN_DEPOSIT="true").',
    );
  }
  if (!params.emailVerifiedAt) {
    creditBlockers.push('email_not_verified');
    reasons.push('Customer email address must be verified.');
  }
  if (params.accountStatus !== 'active') {
    creditBlockers.push('account_not_active');
    reasons.push('Customer profile must be active.');
  }
  if (
    params.kycStatus !== 'approved' ||
    params.kycOverallStatus !== 'APPROVED'
  ) {
    creditBlockers.push('kyc_not_approved');
    reasons.push(
      'Approved KYC verification is required before an administrator can credit a simulated deposit.',
    );
  }
  if (
    params.salaryAccountStatus === 'frozen' ||
    params.salaryAccountStatus === 'closed'
  ) {
    creditBlockers.push('salary_account_not_provisioned');
    reasons.push(
      `Customer salary collection account is ${params.salaryAccountStatus} and cannot receive a simulated deposit.`,
    );
  }
  if (
    params.salaryAccountProviderMode &&
    params.salaryAccountProviderMode.trim().toLowerCase() === 'live'
  ) {
    creditBlockers.push('live_account_excluded');
    reasons.push(
      'Simulated credits are strictly blocked for Live-mode salary collection accounts.',
    );
  }

  return {
    canReceiveSimulatedCredit: creditBlockers.length === 0,
    creditBlockers,
    creditIneligibilityReason: reasons.length > 0 ? reasons.join(' ') : null,
  };
}

export async function listCustomerSandboxFundingRequests(actor: {
  profileId: string;
  role: UserRole;
}): Promise<CustomerSandboxFundingRequestsResponseDTO> {
  const sandboxFundingEnabled = isSandboxAdminDepositEnabled();

  try {
    return await withActorDbContext(actor, async (tx) => {
      const [profileRow] = await tx
        .select({
          id: profiles.id,
          emailVerifiedAt: profiles.emailVerifiedAt,
          accountStatus: profiles.accountStatus,
        })
        .from(profiles)
        .where(eq(profiles.id, actor.profileId))
        .limit(1);

      const [kycRow] = await tx
        .select({
          status: kycVerifications.status,
          overallStatus: kycVerifications.overallStatus,
        })
        .from(kycVerifications)
        .where(eq(kycVerifications.profileId, actor.profileId))
        .limit(1);

      const [salaryAccount] = await tx
        .select({
          id: salaryCollectionAccounts.id,
          status: salaryCollectionAccounts.status,
          providerMode: salaryCollectionAccounts.providerMode,
        })
        .from(salaryCollectionAccounts)
        .where(eq(salaryCollectionAccounts.profileId, actor.profileId))
        .limit(1);

      const requestEligibility = evaluateSandboxFundingRequestEligibility({
        sandboxEnabled: sandboxFundingEnabled,
        role: actor.role,
        emailVerifiedAt: profileRow?.emailVerifiedAt ?? null,
        accountStatus: profileRow?.accountStatus ?? 'pending_verification',
        salaryAccountProviderMode: salaryAccount?.providerMode ?? null,
      });

      const creditEligibility = evaluateSandboxSimulatedCreditEligibility({
        sandboxEnabled: sandboxFundingEnabled,
        emailVerifiedAt: profileRow?.emailVerifiedAt ?? null,
        accountStatus: profileRow?.accountStatus ?? 'pending_verification',
        kycStatus: kycRow?.status ?? null,
        kycOverallStatus: kycRow?.overallStatus ?? null,
        salaryAccountStatus: salaryAccount?.status ?? null,
        salaryAccountProviderMode: salaryAccount?.providerMode ?? null,
      });

      const rows = await tx
        .select()
        .from(sandboxFundingRequests)
        .where(eq(sandboxFundingRequests.profileId, actor.profileId))
        .orderBy(desc(sandboxFundingRequests.createdAt));

      return {
        actorRole: actor.role,
        sandboxFundingEnabled,
        eligibleToRequest: requestEligibility.eligibleToRequest,
        ineligibilityReason: requestEligibility.ineligibilityReason,
        canReceiveSimulatedCredit: creditEligibility.canReceiveSimulatedCredit,
        creditBlockers: creditEligibility.creditBlockers,
        creditIneligibilityReason: creditEligibility.creditIneligibilityReason,
        migrationRequired: false,
        migrationNotice: null,
        requests: rows.map(mapRequestRow),
      };
    });
  } catch (error) {
    if (isMissingFundingRequestsTableError(error)) {
      return {
        actorRole: actor.role,
        sandboxFundingEnabled,
        eligibleToRequest: false,
        ineligibilityReason: MIGRATION_0006_REQUIRED_NOTICE,
        canReceiveSimulatedCredit: false,
        creditBlockers: [],
        creditIneligibilityReason: MIGRATION_0006_REQUIRED_NOTICE,
        migrationRequired: true,
        migrationNotice: MIGRATION_0006_REQUIRED_NOTICE,
        requests: [],
      };
    }
    throw error;
  }
}

export async function createCustomerSandboxFundingRequest(
  actor: { profileId: string; role: UserRole },
  input: { amountMinor: number; reason: string },
): Promise<SandboxFundingRequestDTO> {
  const sandboxFundingEnabled = isSandboxAdminDepositEnabled();
  if (!sandboxFundingEnabled) {
    throw new SandboxFundingRequestError(
      'Sandbox funding requests are disabled. Require PAYSPLIT_APP_MODE="sandbox", HEPAID_ENV="sandbox", and ENABLE_SANDBOX_ADMIN_DEPOSIT="true".',
      403,
      'SANDBOX_FUNDING_DISABLED',
    );
  }

  if (
    !Number.isSafeInteger(input.amountMinor) ||
    input.amountMinor <= 0 ||
    input.amountMinor > MAX_SANDBOX_FUNDING_AMOUNT_MINOR
  ) {
    throw new SandboxFundingRequestError(
      'Requested amount must be a positive amount within the sandbox ceiling.',
      400,
      'INVALID_REQUEST_AMOUNT',
    );
  }

  const cleanReason = input.reason.trim();
  if (cleanReason.length < 3 || cleanReason.length > 300) {
    throw new SandboxFundingRequestError(
      'Provide a funding request reason between 3 and 300 characters.',
      400,
      'INVALID_REQUEST_REASON',
    );
  }

  try {
    return await withSystemAuthDbContext(async (tx) => {
      const [profileRow] = await tx
        .select({
          id: profiles.id,
          emailVerifiedAt: profiles.emailVerifiedAt,
          accountStatus: profiles.accountStatus,
        })
        .from(profiles)
        .where(eq(profiles.id, actor.profileId))
        .limit(1);

      if (!profileRow) {
        throw new SandboxFundingRequestError(
          'Customer profile not found.',
          404,
          'CUSTOMER_NOT_FOUND',
        );
      }

      const [salaryAccount] = await tx
        .select()
        .from(salaryCollectionAccounts)
        .where(eq(salaryCollectionAccounts.profileId, actor.profileId))
        .limit(1);

      const requestEligibility = evaluateSandboxFundingRequestEligibility({
        sandboxEnabled: true,
        role: actor.role,
        emailVerifiedAt: profileRow.emailVerifiedAt,
        accountStatus: profileRow.accountStatus,
        salaryAccountProviderMode: salaryAccount?.providerMode ?? null,
      });

      if (!requestEligibility.eligibleToRequest) {
        throw new SandboxFundingRequestError(
          requestEligibility.ineligibilityReason ??
            'You are not eligible to submit a sandbox funding request.',
          403,
          requestEligibility.code ?? 'SANDBOX_REQUEST_NOT_ELIGIBLE',
        );
      }

      const idempotencyReference = `REQ-${crypto
        .randomUUID()
        .replace(/-/g, '')
        .slice(0, 20)
        .toUpperCase()}`;
      const now = new Date();

      const hasActiveSalaryAccount = salaryAccount?.status === 'active';

      const [inserted] = await tx
        .insert(sandboxFundingRequests)
        .values({
          profileId: actor.profileId,
          salaryAccountId: hasActiveSalaryAccount ? salaryAccount.id : null,
          amountMinor: input.amountMinor,
          currency: hasActiveSalaryAccount ? salaryAccount.currency : 'NGN',
          reason: cleanReason,
          status: 'pending',
          idempotencyReference,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return mapRequestRow(inserted);
    });
  } catch (error) {
    if (isMissingFundingRequestsTableError(error)) {
      throw new SandboxFundingRequestError(
        MIGRATION_0006_REQUIRED_NOTICE,
        503,
        'MIGRATION_REQUIRED',
      );
    }
    if (isSalaryAccountNotNullViolation(error)) {
      throw new SandboxFundingRequestError(
        MIGRATION_0007_REQUIRED_NOTICE,
        503,
        'MIGRATION_REQUIRED',
      );
    }
    throw error;
  }
}

async function hydrateAdminFundingRequests(
  rows: Array<typeof sandboxFundingRequests.$inferSelect>,
  tx: Parameters<Parameters<typeof withActorDbContext>[1]>[0],
  sandboxDepositEnabled: boolean,
): Promise<AdminSandboxFundingRequestDTO[]> {
  if (rows.length === 0) return [];

  const profileIds = Array.from(new Set(rows.map((r) => r.profileId)));
  const reviewerIds = Array.from(
    new Set(
      rows
        .map((r) => r.reviewedByProfileId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const allProfileIds = Array.from(new Set([...profileIds, ...reviewerIds]));

  const [profileRows, kycRows, accountRows] = await Promise.all([
    tx
      .select({
        id: profiles.id,
        firstName: profiles.firstName,
        lastName: profiles.lastName,
        email: profiles.email,
        emailVerifiedAt: profiles.emailVerifiedAt,
        accountStatus: profiles.accountStatus,
      })
      .from(profiles)
      .where(inArray(profiles.id, allProfileIds)),
    tx
      .select({
        profileId: kycVerifications.profileId,
        status: kycVerifications.status,
        overallStatus: kycVerifications.overallStatus,
      })
      .from(kycVerifications)
      .where(inArray(kycVerifications.profileId, profileIds)),
    tx
      .select({
        id: salaryCollectionAccounts.id,
        profileId: salaryCollectionAccounts.profileId,
        status: salaryCollectionAccounts.status,
        providerMode: salaryCollectionAccounts.providerMode,
        accountNumber: salaryCollectionAccounts.accountNumber,
        bankName: salaryCollectionAccounts.bankName,
      })
      .from(salaryCollectionAccounts)
      .where(inArray(salaryCollectionAccounts.profileId, profileIds)),
  ]);

  const profileMap = new Map(profileRows.map((p) => [p.id, p]));
  const kycMap = new Map(kycRows.map((k) => [k.profileId, k]));
  const accountByIdMap = new Map(accountRows.map((a) => [a.id, a]));
  const accountByProfileMap = new Map(accountRows.map((a) => [a.profileId, a]));

  return rows.map((row) => {
    const customer = profileMap.get(row.profileId);
    const reviewer = row.reviewedByProfileId
      ? profileMap.get(row.reviewedByProfileId)
      : undefined;
    const kyc = kycMap.get(row.profileId);
    const salaryAccount =
      (row.salaryAccountId
        ? accountByIdMap.get(row.salaryAccountId)
        : undefined) ?? accountByProfileMap.get(row.profileId);

    const creditEligibility = evaluateSandboxSimulatedCreditEligibility({
      sandboxEnabled: sandboxDepositEnabled,
      emailVerifiedAt: customer?.emailVerifiedAt ?? null,
      accountStatus: customer?.accountStatus ?? 'pending_verification',
      kycStatus: kyc?.status ?? null,
      kycOverallStatus: kyc?.overallStatus ?? null,
      salaryAccountStatus: salaryAccount?.status ?? null,
      salaryAccountProviderMode: salaryAccount?.providerMode ?? null,
    });

    const base = mapRequestRow(row);
    return {
      ...base,
      customerName: customer
        ? `${customer.firstName} ${customer.lastName}`.trim()
        : 'Unknown Customer',
      customerEmail: customer?.email ?? '',
      salaryAccountNumberMasked: maskAccountNumber(
        salaryAccount?.accountNumber ?? null,
      ),
      salaryAccountBankName: salaryAccount?.bankName ?? null,
      salaryAccountStatus: salaryAccount?.status ?? 'not_provisioned',
      salaryAccountProviderMode: salaryAccount?.providerMode ?? null,
      kycOverallStatus: kyc?.overallStatus ?? 'NOT_STARTED',
      canApproveCredit: creditEligibility.canReceiveSimulatedCredit,
      creditBlockers: creditEligibility.creditBlockers,
      creditIneligibilityReason: creditEligibility.creditIneligibilityReason,
      reviewedByName: reviewer
        ? `${reviewer.firstName} ${reviewer.lastName}`.trim()
        : null,
    };
  });
}

export async function listAdminSandboxFundingRequests(
  adminActor: { profileId: string; role: UserRole },
  options?: { status?: SandboxFundingRequestStatus },
): Promise<AdminFundingRequestsOverviewDTO> {
  assertAdminRole(adminActor.role);
  const sandboxDepositEnabled = isSandboxAdminDepositEnabled();

  try {
    return await withActorDbContext(adminActor, async (tx) => {
      const allRows = await tx
        .select()
        .from(sandboxFundingRequests)
        .orderBy(desc(sandboxFundingRequests.createdAt));

      const summary = {
        pendingCount: 0,
        pendingAmountMinor: 0,
        approvedCount: 0,
        creditedCount: 0,
        creditedAmountMinor: 0,
        rejectedCount: 0,
      };

      for (const row of allRows) {
        const amount = Number(row.amountMinor);
        if (row.status === 'pending') {
          summary.pendingCount += 1;
          summary.pendingAmountMinor += amount;
        } else if (row.status === 'approved') {
          summary.approvedCount += 1;
        } else if (row.status === 'credited') {
          summary.creditedCount += 1;
          summary.creditedAmountMinor += amount;
        } else if (row.status === 'rejected') {
          summary.rejectedCount += 1;
        }
      }

      const filteredRows = options?.status
        ? allRows.filter((row) => row.status === options.status)
        : allRows;

      const hydrated = await hydrateAdminFundingRequests(
        filteredRows,
        tx,
        sandboxDepositEnabled,
      );

      return {
        sandboxDepositEnabled,
        migrationRequired: false,
        migrationNotice: null,
        summary,
        requests: hydrated,
      };
    });
  } catch (error) {
    if (isMissingFundingRequestsTableError(error)) {
      return {
        sandboxDepositEnabled,
        migrationRequired: true,
        migrationNotice: MIGRATION_0006_REQUIRED_NOTICE,
        summary: {
          pendingCount: 0,
          pendingAmountMinor: 0,
          approvedCount: 0,
          creditedCount: 0,
          creditedAmountMinor: 0,
          rejectedCount: 0,
        },
        requests: [],
      };
    }
    throw error;
  }
}

export async function approveSandboxFundingRequest(
  adminActor: { profileId: string; role: UserRole },
  requestId: string,
): Promise<AdminFundingRequestApproveResultDTO> {
  assertAdminRole(adminActor.role);

  const sandboxDepositEnabled = isSandboxAdminDepositEnabled();
  if (!sandboxDepositEnabled) {
    throw new SandboxFundingRequestError(
      'Sandbox admin funding approvals are disabled. Require PAYSPLIT_APP_MODE="sandbox", HEPAID_ENV="sandbox", and ENABLE_SANDBOX_ADMIN_DEPOSIT="true".',
      403,
      'SANDBOX_DEPOSIT_FORBIDDEN',
    );
  }

  try {
    const approvedResult = await withSystemAuthDbContext(async (tx) => {
      const [existing] = await tx
        .select()
        .from(sandboxFundingRequests)
        .where(eq(sandboxFundingRequests.id, requestId))
        .limit(1);

      if (!existing) {
        throw new SandboxFundingRequestError(
          'Sandbox funding request not found.',
          404,
          'FUNDING_REQUEST_NOT_FOUND',
        );
      }

      const now = new Date();

      // Atomic conditional transition: only ONE concurrent approval can win the row lock.
      // Any error thrown below rolls back the entire PostgreSQL transaction so the
      // request remains strictly 'pending' with zero inflows or ledger entries.
      const [claimed] = await tx
        .update(sandboxFundingRequests)
        .set({
          status: 'approved',
          reviewedByProfileId: adminActor.profileId,
          reviewedAt: now,
          approvedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(sandboxFundingRequests.id, requestId),
            eq(sandboxFundingRequests.status, 'pending'),
          ),
        )
        .returning();

      if (!claimed) {
        const [latest] = await tx
          .select({ status: sandboxFundingRequests.status })
          .from(sandboxFundingRequests)
          .where(eq(sandboxFundingRequests.id, requestId))
          .limit(1);
        const currentStatus = latest?.status ?? existing.status;

        if (currentStatus === 'credited' || currentStatus === 'approved') {
          throw new SandboxFundingRequestError(
            'This funding request has already been approved and credited.',
            409,
            'DUPLICATE_APPROVAL',
          );
        }
        throw new SandboxFundingRequestError(
          `Funding request cannot be approved because its status is "${currentStatus}".`,
          409,
          'INVALID_STATUS_TRANSITION',
        );
      }

      // Strictly enforce ALL credit prerequisites atomically before crediting.
      const [[customerProfile], [kycRow], [salaryAccount]] = await Promise.all([
        tx
          .select({
            id: profiles.id,
            firstName: profiles.firstName,
            lastName: profiles.lastName,
            accountStatus: profiles.accountStatus,
            emailVerifiedAt: profiles.emailVerifiedAt,
          })
          .from(profiles)
          .where(eq(profiles.id, claimed.profileId))
          .limit(1),
        tx
          .select({
            status: kycVerifications.status,
            overallStatus: kycVerifications.overallStatus,
          })
          .from(kycVerifications)
          .where(eq(kycVerifications.profileId, claimed.profileId))
          .limit(1),
        tx
          .select({
            id: salaryCollectionAccounts.id,
            status: salaryCollectionAccounts.status,
            providerMode: salaryCollectionAccounts.providerMode,
          })
          .from(salaryCollectionAccounts)
          .where(eq(salaryCollectionAccounts.profileId, claimed.profileId))
          .limit(1),
      ]);

      const creditEligibility = evaluateSandboxSimulatedCreditEligibility({
        sandboxEnabled: sandboxDepositEnabled,
        emailVerifiedAt: customerProfile?.emailVerifiedAt ?? null,
        accountStatus: customerProfile?.accountStatus ?? 'pending_verification',
        kycStatus: kycRow?.status ?? null,
        kycOverallStatus: kycRow?.overallStatus ?? null,
        salaryAccountStatus: salaryAccount?.status ?? null,
        salaryAccountProviderMode: salaryAccount?.providerMode ?? null,
      });

      if (!creditEligibility.canReceiveSimulatedCredit) {
        const blockers = creditEligibility.creditBlockers;
        if (blockers.includes('live_account_excluded')) {
          throw new SandboxFundingRequestError(
            creditEligibility.creditIneligibilityReason ??
              'Simulated credits cannot target a Live-mode salary collection account.',
            403,
            'LIVE_ACCOUNT_SIMULATION_FORBIDDEN',
          );
        }
        if (blockers.includes('kyc_not_approved')) {
          throw new SandboxFundingRequestError(
            creditEligibility.creditIneligibilityReason ??
              'Customer must have APPROVED KYC before an administrator can credit a sandbox funding request. Request remains pending.',
            403,
            'KYC_APPROVAL_REQUIRED',
          );
        }
        if (blockers.includes('salary_account_not_provisioned')) {
          throw new SandboxFundingRequestError(
            creditEligibility.creditIneligibilityReason ??
              'Customer salary collection account is not eligible to receive a simulated deposit. Request remains pending.',
            409,
            'SALARY_ACCOUNT_NOT_ACTIVE',
          );
        }
        throw new SandboxFundingRequestError(
          creditEligibility.creditIneligibilityReason ??
            'Customer does not meet the prerequisites to receive a simulated credit. Request remains pending.',
          403,
          'CUSTOMER_NOT_ELIGIBLE',
        );
      }

      if (!customerProfile) {
        throw new SandboxFundingRequestError(
          'Customer profile not found.',
          404,
          'CUSTOMER_NOT_FOUND',
        );
      }

      // In sandbox mode, if the KYC-approved customer does not yet have an active
      // dedicated salary collection account, auto-provision an internal Test-mode
      // Sandbox Salary Account atomically inside this same transaction.
      await ensureSandboxTestSalaryAccountInTx(tx, {
        id: customerProfile.id,
        firstName: customerProfile.firstName,
        lastName: customerProfile.lastName,
      });

      const compactReason = claimed.reason.slice(0, 80);
      const deposit = await recordAdminSandboxSalaryDepositInTx(tx, adminActor, {
        profileId: claimed.profileId,
        amountMinor: Number(claimed.amountMinor),
        reference: claimed.idempotencyReference,
        payerName: 'Sandbox Funding Request (Simulated)',
        narration: `Approved sandbox funding request: ${compactReason} — Simulated Pay-In — Not an actual HePaid payment`,
      });

      const creditedAt = new Date(deposit.confirmedAt);

      const [creditedRow] = await tx
        .update(sandboxFundingRequests)
        .set({
          status: 'credited',
          salaryAccountId: deposit.salaryAccountId,
          inflowId: deposit.inflowId,
          providerTransactionRef: deposit.providerTransactionRef,
          creditedAt,
          updatedAt: creditedAt,
        })
        .where(
          and(
            eq(sandboxFundingRequests.id, requestId),
            eq(sandboxFundingRequests.status, 'approved'),
          ),
        )
        .returning();

      if (!creditedRow) {
        throw new SandboxFundingRequestError(
          'Unable to finalize funding request credited state.',
          409,
          'INVALID_STATUS_TRANSITION',
        );
      }

      const [hydrated] = await hydrateAdminFundingRequests(
        [creditedRow],
        tx,
        sandboxDepositEnabled,
      );
      return {
        request: hydrated,
        deposit,
      };
    });

    const formattedAmount = (
      approvedResult.deposit.amountMinor / 100
    ).toLocaleString('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    void notifyCustomerByProfileId({
      profileId: approvedResult.deposit.profileId,
      preferenceKey: 'salaryArrivalAlerts',
      kind: 'salary_received',
      subject: `PaySplit salary received: ${approvedResult.deposit.currency} ${formattedAmount}`,
      text: `Your sandbox funding request has been approved and credited (${approvedResult.deposit.currency} ${formattedAmount}, Ref: ${approvedResult.deposit.providerTransactionRef}).`,
    });

    // PRD v1.2 FR-18: Automatically execute active split rules when confirmed salary arrives
    const autoExecution = await tryAutoExecuteSalaryAllocationForInflow(
      approvedResult.deposit.profileId,
      approvedResult.deposit.inflowId,
    );

    return {
      request: approvedResult.request,
      deposit: {
        ...approvedResult.deposit,
        splitAutoExecuted: Boolean(autoExecution),
        autoExecution,
      },
    };
  } catch (error) {
    if (isMissingFundingRequestsTableError(error)) {
      throw new SandboxFundingRequestError(
        MIGRATION_0006_REQUIRED_NOTICE,
        503,
        'MIGRATION_REQUIRED',
      );
    }
    throw error;
  }
}

export async function rejectSandboxFundingRequest(
  adminActor: { profileId: string; role: UserRole },
  requestId: string,
  input?: { rejectionReason?: string },
): Promise<AdminSandboxFundingRequestDTO> {
  assertAdminRole(adminActor.role);
  const sandboxDepositEnabled = isSandboxAdminDepositEnabled();

  const cleanRejectionReason = input?.rejectionReason?.trim() || null;
  if (cleanRejectionReason && cleanRejectionReason.length > 300) {
    throw new SandboxFundingRequestError(
      'Rejection reason must be 300 characters or fewer.',
      400,
      'INVALID_REJECTION_REASON',
    );
  }

  try {
    return await withSystemAuthDbContext(async (tx) => {
      const [existing] = await tx
        .select()
        .from(sandboxFundingRequests)
        .where(eq(sandboxFundingRequests.id, requestId))
        .limit(1);

      if (!existing) {
        throw new SandboxFundingRequestError(
          'Sandbox funding request not found.',
          404,
          'FUNDING_REQUEST_NOT_FOUND',
        );
      }

      const now = new Date();
      const [rejectedRow] = await tx
        .update(sandboxFundingRequests)
        .set({
          status: 'rejected',
          reviewedByProfileId: adminActor.profileId,
          reviewedAt: now,
          rejectedAt: now,
          rejectionReason: cleanRejectionReason,
          updatedAt: now,
        })
        .where(
          and(
            eq(sandboxFundingRequests.id, requestId),
            eq(sandboxFundingRequests.status, 'pending'),
          ),
        )
        .returning();

      if (!rejectedRow) {
        const [latest] = await tx
          .select({ status: sandboxFundingRequests.status })
          .from(sandboxFundingRequests)
          .where(eq(sandboxFundingRequests.id, requestId))
          .limit(1);
        const currentStatus = latest?.status ?? existing.status;

        throw new SandboxFundingRequestError(
          `Funding request cannot be rejected because its status is "${currentStatus}".`,
          409,
          'INVALID_STATUS_TRANSITION',
        );
      }

      const [hydrated] = await hydrateAdminFundingRequests(
        [rejectedRow],
        tx,
        sandboxDepositEnabled,
      );
      return hydrated;
    });
  } catch (error) {
    if (isMissingFundingRequestsTableError(error)) {
      throw new SandboxFundingRequestError(
        MIGRATION_0006_REQUIRED_NOTICE,
        503,
        'MIGRATION_REQUIRED',
      );
    }
    throw error;
  }
}
