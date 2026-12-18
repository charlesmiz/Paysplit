import crypto from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  allocationExecutions,
  beneficiaries,
  beneficiaryReservations,
  kycVerifications,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  salaryProfiles,
  splitRules,
  wallets,
  type AllocationExecutionBeneficiaryReservationSnapshotRecord,
  type AllocationExecutionRuleSnapshotRecord,
  type AllocationExecutionSnapshotRecord,
  type AllocationExecutionWalletItemSnapshotRecord,
} from '../../db/schema.ts';
import {
  ALLOCATION_EXECUTION_CORE_COLUMNS,
  hasAllocationTriggerTypeColumn,
  PROFILE_CORE_COLUMNS,
  readNotificationPreferencesInTx,
  syncAllocationTriggerTypeColumnInTx,
  type AllocationExecutionCoreRow,
} from '../../db/schema-capabilities.ts';
import { evaluateFinancialEligibility } from '../../lib/security/access-control.ts';
import { maskIdentityNumber } from '../../lib/security/redaction.ts';
import type {
  AllocationExecutionResponseDTO,
  AllocationExecutionsOverviewDTO,
  AllocationExecutionSummaryDTO,
  AllocationPreviewResponseDTO,
  AllocationRuleEvaluationDTO,
  AllocationShortfallPolicy,
  AllocationSkipReason,
  AllocationTriggerType,
  BeneficiaryReservationDTO,
  ExecuteSplitInflowCandidateDTO,
  FinancialEligibilityBlocker,
  UserRole,
} from '../../shared/types/domain.ts';
import { parseNairaToMinorSafe } from '../../shared/utilities/money.ts';
import { sendTransactionalNotificationEmailSafe } from '../auth/email.adapter.ts';
import {
  computeAccountScopedBalancesInTx,
  postDoubleEntryJournal,
  type AccountScopedBalances,
  type LedgerJournalLegInput,
} from '../finance/ledger.service.ts';
import {
  getAuthenticatedContextByProfileId,
  normalizeNotificationPreferences,
} from '../users/users.service.ts';
import {
  AllocationEngineError,
  calculateSalaryAllocation,
  determineAllocationExecutionStatus,
  SHORTFALL_POLICY,
  SUPPORTED_ALLOCATION_CURRENCY,
  type AllocationBeneficiaryTarget,
  type AllocationWalletTarget,
} from './allocation-engine.ts';

type Actor = { profileId: string; role: UserRole };

export class AllocationExecutionError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly blockers?: FinancialEligibilityBlocker[],
  ) {
    super(message);
    this.name = 'AllocationExecutionError';
  }
}

export interface AllocationPreviewInput {
  netInflowMinor?: number;
  netInflowNgn?: string | number;
  currency?: string;
}

export interface ExecuteSalaryAllocationInput {
  inflowId?: string;
  providerTransactionRef?: string;
  triggerType?: AllocationTriggerType;
}

export interface ExecuteSalaryAllocationInternalOptions {
  /**
   * Internal-only transaction failure injection hook used exclusively by
   * PostgreSQL rollback integration tests. Never exposed over HTTP.
   */
  _onBeforeCommitForTest?: (tx: PaySplitDbTx) => Promise<void>;
}

/**
 * Strictly read-only salary allocation calculation and preview service (Batch 3A).
 *
 * - Reads ONLY the authenticated customer's rules, wallets, beneficiaries, and
 *   salary profile under customer-scoped PostgreSQL RLS (`withActorDbContext`).
 * - Never writes to `ledger_transactions`, `wallets`, `salary_inflows`, or any
 *   other business table.
 * - Never initiates external payouts or calls payment/KYC providers.
 * - Uses explicit `netInflowMinor` (or decimal-safe `netInflowNgn`) as canonical
 *   input, with optional fallback ONLY to `salary_profiles.expectedMonthlySalaryMinor`
 *   (clearly labelled as an estimate — NEVER falling back to confirmed account balance).
 */
export async function previewSalaryAllocationForCustomer(
  actor: Actor,
  input: AllocationPreviewInput,
): Promise<AllocationPreviewResponseDTO> {
  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new AllocationEngineError(
      'Customer profile not found.',
      404,
      'PROFILE_NOT_FOUND',
    );
  }

  // Strictly read-only customer-scoped RLS query
  const { ruleRows, walletRows, beneficiaryRows, salaryProfileRow } =
    await withActorDbContext(actor, async (tx) => {
      const rulesRes = await tx
        .select()
        .from(splitRules)
        .where(eq(splitRules.profileId, actor.profileId));
      const walletsRes = await tx
        .select({
          id: wallets.id,
          name: wallets.name,
          status: wallets.status,
        })
        .from(wallets)
        .where(eq(wallets.profileId, actor.profileId));
      const bensRes = await tx
        .select({
          id: beneficiaries.id,
          accountName: beneficiaries.accountName,
          bankName: beneficiaries.bankName,
          status: beneficiaries.status,
        })
        .from(beneficiaries)
        .where(eq(beneficiaries.profileId, actor.profileId));
      const spRes = await tx
        .select({
          expectedMonthlySalaryMinor:
            salaryProfiles.expectedMonthlySalaryMinor,
        })
        .from(salaryProfiles)
        .where(eq(salaryProfiles.profileId, actor.profileId))
        .limit(1);

      return {
        ruleRows: rulesRes,
        walletRows: walletsRes,
        beneficiaryRows: bensRes,
        salaryProfileRow: spRes[0] ?? null,
      };
    });

  // Resolve canonical netInflowMinor input (never falls back to confirmed salary_account balance)
  let netInflowMinor: number;
  let inputSource: 'explicit_net_inflow' | 'expected_monthly_salary_estimate';
  let isEstimate: boolean;

  if (input.netInflowMinor !== undefined) {
    if (
      typeof input.netInflowMinor !== 'number' ||
      !Number.isSafeInteger(input.netInflowMinor) ||
      input.netInflowMinor <= 0
    ) {
      throw new AllocationEngineError(
        'netInflowMinor must be a positive safe integer in minor units (kobo).',
        400,
        'INVALID_INFLOW_AMOUNT',
      );
    }
    netInflowMinor = input.netInflowMinor;
    inputSource = 'explicit_net_inflow';
    isEstimate = false;
  } else if (input.netInflowNgn !== undefined) {
    const parsed = parseNairaToMinorSafe(input.netInflowNgn);
    if (!parsed.ok) {
      throw new AllocationEngineError(parsed.message, 400, parsed.code);
    }
    netInflowMinor = parsed.minor;
    inputSource = 'explicit_net_inflow';
    isEstimate = false;
  } else {
    const expectedMinor =
      salaryProfileRow?.expectedMonthlySalaryMinor != null
        ? Number(salaryProfileRow.expectedMonthlySalaryMinor)
        : null;
    if (
      expectedMinor == null ||
      !Number.isSafeInteger(expectedMinor) ||
      expectedMinor <= 0
    ) {
      throw new AllocationEngineError(
        'Provide a positive netInflowMinor amount or configure an expected monthly salary in Profile & Settings.',
        400,
        'INFLOW_AMOUNT_REQUIRED',
      );
    }
    netInflowMinor = expectedMinor;
    inputSource = 'expected_monthly_salary_estimate';
    isEstimate = true;
  }

  const walletsById: Record<string, AllocationWalletTarget> = {};
  for (const w of walletRows) {
    walletsById[w.id] = {
      id: w.id,
      name: w.name,
      status: w.status,
    };
  }

  const beneficiariesById: Record<string, AllocationBeneficiaryTarget> = {};
  for (const b of beneficiaryRows) {
    beneficiariesById[b.id] = {
      id: b.id,
      accountName: b.accountName,
      bankName: b.bankName,
      status: b.status,
    };
  }

  const calculation = calculateSalaryAllocation({
    netInflowMinor,
    currency: input.currency ?? SUPPORTED_ALLOCATION_CURRENCY,
    includeDraftRules: true,
    rules: ruleRows.map((r) => ({
      id: r.id,
      name: r.name,
      priority: r.priority,
      destinationType: r.destinationType,
      walletId: r.walletId,
      beneficiaryId: r.beneficiaryId,
      allocationMethod: r.allocationMethod,
      allocationValue: Number(r.allocationValue),
      status: r.status,
      createdAt: r.createdAt,
    })),
    walletsById,
    beneficiariesById,
  });

  return {
    mode: 'preview_only',
    executed: false,
    sideEffectsPerformed: false,
    currency: calculation.currency,
    inputSource,
    isEstimate,
    netInflowMinor: calculation.netInflowMinor,
    shortfallPolicy: calculation.shortfallPolicy,
    summary: calculation.summary,
    evaluations: calculation.evaluations,
    walletAllocations: calculation.walletAllocations,
    plannedBeneficiaryPayouts: calculation.plannedBeneficiaryPayouts,
    partitionSlices: calculation.partitionSlices,
    financialEligibility: context.financialEligibility,
  };
}

// ============================================================================
// Batch 3B: Mapping Helpers for Persisted Executions & Beneficiary Reservations
// ============================================================================

export function mapBeneficiaryReservationRow(
  row: typeof beneficiaryReservations.$inferSelect,
): BeneficiaryReservationDTO {
  return {
    reservationId: row.id,
    allocationExecutionId: row.allocationExecutionId,
    inflowId: row.inflowId,
    ruleId: row.ruleIdSnapshot,
    ruleName: row.ruleNameSnapshot,
    priority: row.rulePrioritySnapshot,
    beneficiaryId: row.beneficiaryId ?? row.beneficiaryIdSnapshot,
    beneficiaryName: row.beneficiaryNameSnapshot,
    bankName: row.bankNameSnapshot,
    accountNumberMasked: row.accountNumberMaskedSnapshot,
    amountMinor: Number(row.amountMinor),
    currency: row.currency,
    status: row.status,
    externalPayoutInitiated:
      row.status === 'payout_initiated' || row.status === 'paid',
    journalGroupId: row.journalGroupId,
    ledgerDebitReference: row.ledgerDebitReference,
    ledgerCreditReference: row.ledgerCreditReference,
    narration: row.narration,
    reservedAt: row.reservedAt.toISOString(),
  };
}

export function mapExecutionSummaryRow(
  row: AllocationExecutionCoreRow,
): AllocationExecutionSummaryDTO {
  return {
    executionId: row.id,
    inflowId: row.inflowId,
    salaryInflowRef: row.inflowProviderRef,
    status: row.status,
    triggerType: (row.snapshotJson?.triggerType === 'automatic'
      ? 'automatic'
      : 'manual') as AllocationTriggerType,
    currency: SUPPORTED_ALLOCATION_CURRENCY,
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
  };
}

function buildExecutionResponseFromPersisted(params: {
  execution: AllocationExecutionCoreRow;
  reservationRows: Array<typeof beneficiaryReservations.$inferSelect>;
  balances: AccountScopedBalances;
  idempotencyStatus: 'executed' | 'already_executed';
}): AllocationExecutionResponseDTO {
  const { execution, reservationRows, balances, idempotencyStatus } = params;
  const snapshot = execution.snapshotJson;

  const evaluations: AllocationRuleEvaluationDTO[] = (
    snapshot.evaluations ?? []
  ).map((ev) => ({
    ...ev,
    skipReason: (ev.skipReason ?? null) as AllocationSkipReason | null,
  }));
  const skippedRules = evaluations.filter((ev) => ev.outcome === 'skipped');

  const reservationsById = new Map(
    reservationRows.map((row) => [row.id, mapBeneficiaryReservationRow(row)]),
  );

  // Preserve exact historical snapshot ordering; enrich with live reservation row status if present
  const beneficiaryReservationsDto: BeneficiaryReservationDTO[] = (
    snapshot.beneficiaryReservations ?? []
  ).map((snapItem) => {
    const liveRow = reservationsById.get(snapItem.reservationId);
    if (liveRow) return liveRow;
    return {
      reservationId: snapItem.reservationId,
      allocationExecutionId: execution.id,
      inflowId: execution.inflowId,
      ruleId: snapItem.ruleId,
      ruleName: snapItem.ruleName,
      priority: snapItem.priority,
      beneficiaryId: snapItem.beneficiaryId,
      beneficiaryName: snapItem.beneficiaryName,
      bankName: snapItem.bankName,
      accountNumberMasked: snapItem.accountNumberMasked,
      amountMinor: snapItem.amountMinor,
      currency: execution.currency,
      status: snapItem.status,
      externalPayoutInitiated: false,
      journalGroupId: execution.journalGroupId ?? '',
      ledgerDebitReference: snapItem.ledgerDebitReference,
      ledgerCreditReference: snapItem.ledgerCreditReference,
      narration: null,
      reservedAt: (execution.executedAt ?? execution.createdAt).toISOString(),
    };
  });

  const persistedPolicy: AllocationShortfallPolicy =
    execution.shortfallPolicy === 'full_rule_atomic_stop'
      ? 'full_rule_atomic_stop'
      : SHORTFALL_POLICY;

  return {
    executionId: execution.id,
    inflowId: execution.inflowId,
    salaryInflowRef: execution.inflowProviderRef,
    status: execution.status,
    triggerType: (snapshot?.triggerType === 'automatic'
      ? 'automatic'
      : 'manual') as AllocationTriggerType,
    idempotencyStatus,
    currency: SUPPORTED_ALLOCATION_CURRENCY,
    inflowNetAmountMinor: Number(execution.inflowNetAmountMinor),
    shortfallPolicy: persistedPolicy,
    walletAllocationsCompleted: snapshot.walletAllocations ?? [],
    beneficiaryReservations: beneficiaryReservationsDto,
    skippedRules,
    evaluations,
    spendableRemainderMinor: Number(execution.unallocatedRemainderMinor),
    accountingSummary: {
      journalGroupId: execution.journalGroupId,
      ledgerEntryCount: snapshot.accountingSummary?.ledgerEntryCount ?? 0,
      totalDebitsMinor: snapshot.accountingSummary?.totalDebitsMinor ?? 0,
      totalCreditsMinor: snapshot.accountingSummary?.totalCreditsMinor ?? 0,
      balanced: true,
      totalConfirmedFundsMinor: balances.totalCustomerHoldingsMinor,
      internalWalletSavingsMinor: balances.totalWalletLedgerBalanceMinor,
      reservedBeneficiaryCommitmentsMinor:
        balances.reservedBeneficiaryBalanceMinor,
      spendableBalanceMinor: balances.spendableBalanceMinor,
      settledBeneficiaryPayoutsMinor: balances.beneficiaryPayoutLedgerMinor,
      externalBeneficiaryPayoutsInitiated: false,
    },
    summary: {
      totalRequestedCommitmentsMinor:
        snapshot.summary?.totalRequestedCommitmentsMinor ??
        Number(execution.totalRequestedMinor),
      totalAllocatedMinor: Number(execution.totalAllocatedMinor),
      totalAllocatedToWalletsMinor: Number(execution.totalWalletAllocatedMinor),
      totalReservedForBeneficiariesMinor: Number(
        execution.totalBeneficiaryReservedMinor,
      ),
      unallocatedRemainderMinor: Number(execution.unallocatedRemainderMinor),
      isOvercommitted: snapshot.summary?.isOvercommitted ?? false,
      overcommitmentMinor: snapshot.summary?.overcommitmentMinor ?? 0,
      shortfallTriggered: execution.shortfallTriggered,
      shortfallRuleId: execution.shortfallRuleId,
      shortfallAmountMinor: Number(execution.shortfallAmountMinor),
      evaluatedRulesCount: execution.evaluatedRulesCount,
      allocatedRulesCount: execution.allocatedRulesCount,
      skippedRulesCount: execution.skippedRulesCount,
    },
    executedAt: (execution.executedAt ?? execution.createdAt).toISOString(),
    createdAt: execution.createdAt.toISOString(),
  };
}

// ============================================================================
// Batch 3B: Internal Financial Allocation Execution & Double-Entry Posting
// ============================================================================

/**
 * Executes an internal salary allocation against a genuinely confirmed,
 * customer-owned `salary_inflows` record inside a single atomic `system_auth`
 * PostgreSQL transaction.
 *
 * Financial & concurrency guarantees:
 * 1. Serializes concurrent customer executions via row-level `FOR UPDATE` locks
 *    in strict deterministic order: `salary_collection_accounts` -> `salary_inflows`.
 * 2. Re-verifies full customer financial eligibility (verified email, active
 *    account, completed profile basics, approved identity + liveness + face match,
 *    active salary collection account) inside the transaction.
 * 3. Rejects pending, failed, reversed, or non-owned inflows.
 * 4. Computes allocations exclusively with Batch 3A `calculateSalaryAllocation`.
 * 5. Posts a single balanced double-entry journal via `postDoubleEntryJournal`:
 *    - Wallet rules: DR `salary_account` / CR `wallet` (synchronizing `wallets.balance_minor` atomically).
 *    - Beneficiary rules: DR `salary_account` / CR `beneficiary_reserve` + inserts
 *      `beneficiary_reservations` in `reserved_pending_payout` state (NEVER paid out externally).
 * 6. Persists an immutable `allocation_executions` snapshot (DB-enforced uniqueness
 *    per inflow + RLS-enforced immutability once `status = 'completed'`).
 * 7. Idempotent: repeated or concurrent requests for an already executed inflow
 *    return the persisted immutable snapshot with `idempotencyStatus: 'already_executed'`
 *    and zero duplicate ledger entries.
 * 8. Atomic rollback: any error during posting rolls back all journal entries,
 *    wallet synchronizations, reservations, and execution state changes cleanly.
 */
export async function executeSalaryAllocationForCustomer(
  actor: Actor,
  input: ExecuteSalaryAllocationInput,
  options?: ExecuteSalaryAllocationInternalOptions,
): Promise<AllocationExecutionResponseDTO> {
  if (!input.inflowId && !input.providerTransactionRef) {
    throw new AllocationExecutionError(
      'Identify a confirmed salary inflow using inflowId or providerTransactionRef.',
      400,
      'INFLOW_IDENTIFIER_REQUIRED',
    );
  }

  const triggerType: AllocationTriggerType =
    input.triggerType === 'automatic' ? 'automatic' : 'manual';

  const notifyRef: {
    current: {
      email: string;
      firstName: string;
      enabled: boolean;
    } | null;
  } = { current: null };

  const result = await withSystemAuthDbContext(async (tx) => {
    // 1. Lock the customer's salary collection account first to serialize all
    //    balance-affecting allocation executions for this profile without deadlocks.
    const [salaryAccount] = await tx
      .select()
      .from(salaryCollectionAccounts)
      .where(eq(salaryCollectionAccounts.profileId, actor.profileId))
      .for('update')
      .limit(1);

    const [profileRow] = await tx
      .select(PROFILE_CORE_COLUMNS)
      .from(profiles)
      .where(eq(profiles.id, actor.profileId))
      .limit(1);

    if (!profileRow) {
      throw new AllocationExecutionError(
        'Customer profile not found.',
        404,
        'PROFILE_NOT_FOUND',
      );
    }

    const [onboardingRow] = await tx
      .select()
      .from(onboardingProgress)
      .where(eq(onboardingProgress.profileId, actor.profileId))
      .limit(1);

    const [kycRow] = await tx
      .select()
      .from(kycVerifications)
      .where(eq(kycVerifications.profileId, actor.profileId))
      .limit(1);

    // 2. Enforce full financial eligibility server-side inside the transaction
    const eligibility = evaluateFinancialEligibility({
      emailVerifiedAt: profileRow.emailVerifiedAt,
      accountStatus: profileRow.accountStatus,
      profileBasicsCompleted: Boolean(onboardingRow?.profileBasicsCompleted),
      kycStatus: kycRow?.status ?? 'not_started',
      kycOverallStatus: kycRow?.overallStatus ?? 'NOT_STARTED',
      kycIdentityStatus: kycRow?.identityStatus ?? 'NOT_STARTED',
      kycLivenessStatus: kycRow?.livenessStatus ?? 'NOT_STARTED',
      kycFaceMatchStatus: kycRow?.faceMatchStatus ?? 'NOT_STARTED',
      salaryAccountStatus: salaryAccount?.status ?? 'not_provisioned',
    });

    if (!eligibility.isEligible || !salaryAccount) {
      throw new AllocationExecutionError(
        'Financial execution requires a verified email, completed profile, approved identity, liveness, and face match verification, and an active dedicated salary collection account.',
        403,
        'FINANCIAL_ELIGIBILITY_REQUIRED',
        eligibility.blockers,
      );
    }

    // 3. Locate and row-lock the customer-owned salary inflow (never leaks other customers' inflows)
    const inflowConditions = [eq(salaryInflows.profileId, actor.profileId)];
    if (input.inflowId) {
      inflowConditions.push(eq(salaryInflows.id, input.inflowId));
    }
    if (input.providerTransactionRef) {
      inflowConditions.push(
        eq(
          salaryInflows.providerTransactionRef,
          input.providerTransactionRef.trim(),
        ),
      );
    }

    const [inflow] = await tx
      .select()
      .from(salaryInflows)
      .where(and(...inflowConditions))
      .for('update')
      .limit(1);

    if (!inflow) {
      throw new AllocationExecutionError(
        'Confirmed salary inflow not found for your account.',
        404,
        'INFLOW_NOT_FOUND',
      );
    }

    if (inflow.salaryAccountId !== salaryAccount.id) {
      throw new AllocationExecutionError(
        'Salary inflow does not belong to your active salary collection account.',
        403,
        'INFLOW_ACCOUNT_MISMATCH',
      );
    }

    // 4. Idempotency check (already serialized by FOR UPDATE locks on salary_collection_accounts + salary_inflows).
    // Note: Do NOT attach FOR UPDATE here because PostgreSQL applies the UPDATE RLS policy
    // (`status::text NOT IN ('completed', 'partially_completed')`) to SELECT ... FOR UPDATE,
    // which would filter out finalized immutable rows.
    const [existingExecution] = await tx
      .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
      .from(allocationExecutions)
      .where(eq(allocationExecutions.inflowId, inflow.id))
      .limit(1);

    if (
      existingExecution &&
      (existingExecution.status === 'completed' ||
        existingExecution.status === 'partially_completed')
    ) {
      const existingReservations = await tx
        .select()
        .from(beneficiaryReservations)
        .where(
          eq(
            beneficiaryReservations.allocationExecutionId,
            existingExecution.id,
          ),
        );
      const postBalances = await computeAccountScopedBalancesInTx(
        tx,
        actor.profileId,
      );

      return buildExecutionResponseFromPersisted({
        execution: existingExecution,
        reservationRows: existingReservations,
        balances: postBalances,
        idempotencyStatus: 'already_executed',
      });
    }

    // 5. Reject non-confirmed inflows (pending, failed, reversed)
    if (inflow.status === 'pending') {
      throw new AllocationExecutionError(
        'Pending salary inflows cannot be allocated until confirmed.',
        409,
        'INFLOW_NOT_CONFIRMED',
      );
    }
    if (inflow.status === 'reversed') {
      throw new AllocationExecutionError(
        'Reversed salary inflows cannot be allocated.',
        409,
        'INFLOW_REVERSED',
      );
    }
    if (inflow.status === 'failed') {
      throw new AllocationExecutionError(
        'Failed salary inflows cannot be allocated.',
        409,
        'INFLOW_FAILED',
      );
    }
    if (inflow.status !== 'confirmed') {
      throw new AllocationExecutionError(
        'Only confirmed salary inflows are eligible for allocation execution.',
        409,
        'INFLOW_NOT_CONFIRMED',
      );
    }

    const inflowCurrency = inflow.currency.trim().toUpperCase();
    const accountCurrency = salaryAccount.currency.trim().toUpperCase();
    if (
      inflowCurrency !== accountCurrency ||
      inflowCurrency !== SUPPORTED_ALLOCATION_CURRENCY
    ) {
      throw new AllocationExecutionError(
        `Inflow currency "${inflowCurrency}" is not eligible for NGN allocation execution.`,
        409,
        'CURRENCY_MISMATCH',
      );
    }

    const netInflowMinor = Number(inflow.netAmountMinor ?? inflow.amountMinor);
    if (!Number.isSafeInteger(netInflowMinor) || netInflowMinor <= 0) {
      throw new AllocationExecutionError(
        'Confirmed salary inflow net amount is invalid.',
        409,
        'INVALID_INFLOW_AMOUNT',
      );
    }

    // 6. Load customer-owned rules, wallets, and beneficiaries sequentially on the locked tx client
    const ruleRows = await tx
      .select()
      .from(splitRules)
      .where(eq(splitRules.profileId, actor.profileId));
    const walletRows = await tx
      .select()
      .from(wallets)
      .where(eq(wallets.profileId, actor.profileId));
    const beneficiaryRows = await tx
      .select()
      .from(beneficiaries)
      .where(eq(beneficiaries.profileId, actor.profileId));

    const walletsById: Record<string, AllocationWalletTarget> = {};
    for (const w of walletRows) {
      walletsById[w.id] = { id: w.id, name: w.name, status: w.status };
    }

    const beneficiariesById: Record<string, AllocationBeneficiaryTarget> = {};
    const beneficiaryDetailsById = new Map(
      beneficiaryRows.map((b) => [b.id, b]),
    );
    for (const b of beneficiaryRows) {
      beneficiariesById[b.id] = {
        id: b.id,
        accountName: b.accountName,
        bankName: b.bankName,
        status: b.status,
      };
    }

    // Canonical Batch 3A calculation — zero duplicated allocation math
    const calculation = calculateSalaryAllocation({
      netInflowMinor,
      currency: inflowCurrency,
      rules: ruleRows.map((r) => ({
        id: r.id,
        name: r.name,
        priority: r.priority,
        destinationType: r.destinationType,
        walletId: r.walletId,
        beneficiaryId: r.beneficiaryId,
        allocationMethod: r.allocationMethod,
        allocationValue: Number(r.allocationValue),
        status: r.status,
        createdAt: r.createdAt,
      })),
      walletsById,
      beneficiariesById,
    });

    // 7. Verify authoritative available spendable balance in salary_account before posting
    const preBalances = await computeAccountScopedBalancesInTx(
      tx,
      actor.profileId,
    );
    if (
      preBalances.salaryAccountBalanceMinor <
      calculation.summary.totalAllocatedMinor
    ) {
      throw new AllocationExecutionError(
        'Insufficient available spendable balance in your salary collection account to execute this allocation.',
        409,
        'INSUFFICIENT_SALARY_ACCOUNT_BALANCE',
      );
    }

    const now = new Date();
    const maskedSalaryAcct = salaryAccount.accountNumber
      ? maskIdentityNumber(salaryAccount.accountNumber)
      : 'Salary Account';
    const salaryAccountLabel = salaryAccount.bankName
      ? `${salaryAccount.bankName} (${maskedSalaryAcct})`
      : `Salary Account (${maskedSalaryAcct})`;

    // Build immutable snapshot of all input rules evaluated
    const rulesSnapshot: AllocationExecutionRuleSnapshotRecord[] = ruleRows.map(
      (r) => ({
        ruleId: r.id,
        ruleName: r.name,
        priority: r.priority,
        destinationType: r.destinationType,
        walletId: r.walletId,
        beneficiaryId: r.beneficiaryId,
        destinationName:
          r.destinationType === 'wallet'
            ? (r.walletId ? walletsById[r.walletId]?.name : null) ??
              'Unavailable Wallet'
            : (r.beneficiaryId
                ? beneficiariesById[r.beneficiaryId]?.accountName
                : null) ?? 'Unavailable Beneficiary',
        allocationMethod: r.allocationMethod,
        allocationValue: Number(r.allocationValue),
        ruleStatus: r.status,
        createdAt: r.createdAt.toISOString(),
      }),
    );

    // 8. Claim or reuse failed execution row so ledger & reservation FKs link cleanly
    const executionId = existingExecution?.id ?? crypto.randomUUID();
    const execShort = executionId.replace(/-/g, '').slice(0, 12).toUpperCase();

    const initialSnapshot: AllocationExecutionSnapshotRecord = {
      engineVersion: 'batch_3b_v1',
      inflowId: inflow.id,
      inflowProviderRef: inflow.providerTransactionRef,
      currency: SUPPORTED_ALLOCATION_CURRENCY,
      inflowNetAmountMinor: netInflowMinor,
      shortfallPolicy: SHORTFALL_POLICY,
      triggerType,
      calculatedAt: now.toISOString(),
      rulesSnapshot,
      evaluations: calculation.evaluations,
      walletAllocations: [],
      beneficiaryReservations: [],
      accountingSummary: {
        journalGroupId: null,
        ledgerEntryCount: 0,
        totalDebitsMinor: 0,
        totalCreditsMinor: 0,
        balanced: true,
        externalBeneficiaryPayoutsInitiated: false,
      },
      summary: {
        totalRequestedCommitmentsMinor:
          calculation.summary.totalRequestedCommitmentsMinor,
        totalAllocatedMinor: calculation.summary.totalAllocatedMinor,
        totalAllocatedToWalletsMinor:
          calculation.summary.totalAllocatedToWalletsMinor,
        totalReservedForBeneficiariesMinor:
          calculation.summary.totalPlannedForBeneficiariesMinor,
        unallocatedRemainderMinor:
          calculation.summary.unallocatedRemainderMinor,
        isOvercommitted: calculation.summary.isOvercommitted,
        overcommitmentMinor: calculation.summary.overcommitmentMinor,
        shortfallTriggered: calculation.summary.shortfallTriggered,
        shortfallRuleId: calculation.summary.shortfallRuleId,
        shortfallAmountMinor: calculation.summary.shortfallAmountMinor,
        evaluatedRulesCount: calculation.summary.evaluatedRulesCount,
        allocatedRulesCount: calculation.summary.allocatedRulesCount,
        skippedRulesCount: calculation.summary.skippedRulesCount,
      },
    };

    if (existingExecution) {
      await tx
        .update(allocationExecutions)
        .set({
          status: 'processing',
          attemptCount: existingExecution.attemptCount + 1,
          failureCode: null,
          failureReason: null,
          snapshotJson: initialSnapshot,
          updatedAt: now,
        })
        .where(eq(allocationExecutions.id, executionId));
    } else {
      const supportsTriggerType = await hasAllocationTriggerTypeColumn(tx);
      if (supportsTriggerType) {
        await tx.insert(allocationExecutions).values({
          id: executionId,
          profileId: actor.profileId,
          salaryAccountId: salaryAccount.id,
          inflowId: inflow.id,
          inflowProviderRef: inflow.providerTransactionRef,
          status: 'processing',
          triggerType,
          currency: SUPPORTED_ALLOCATION_CURRENCY,
          inflowNetAmountMinor: netInflowMinor,
          totalRequestedMinor:
            calculation.summary.totalRequestedCommitmentsMinor,
          totalAllocatedMinor: calculation.summary.totalAllocatedMinor,
          totalWalletAllocatedMinor:
            calculation.summary.totalAllocatedToWalletsMinor,
          totalBeneficiaryReservedMinor:
            calculation.summary.totalPlannedForBeneficiariesMinor,
          unallocatedRemainderMinor:
            calculation.summary.unallocatedRemainderMinor,
          shortfallPolicy: SHORTFALL_POLICY,
          shortfallTriggered: calculation.summary.shortfallTriggered,
          shortfallRuleId: calculation.summary.shortfallRuleId,
          shortfallAmountMinor: calculation.summary.shortfallAmountMinor,
          evaluatedRulesCount: calculation.summary.evaluatedRulesCount,
          allocatedRulesCount: calculation.summary.allocatedRulesCount,
          skippedRulesCount: calculation.summary.skippedRulesCount,
          attemptCount: 1,
          snapshotJson: initialSnapshot,
          initiatedByProfileId: actor.profileId,
          createdAt: now,
          updatedAt: now,
        });
      } else {
        const serializedSnapshot = JSON.stringify(initialSnapshot);
        await tx.execute(sql`
          INSERT INTO public.allocation_executions (
            id,
            profile_id,
            salary_account_id,
            inflow_id,
            inflow_provider_ref,
            status,
            currency,
            inflow_net_amount_minor,
            total_requested_minor,
            total_allocated_minor,
            total_wallet_allocated_minor,
            total_beneficiary_reserved_minor,
            unallocated_remainder_minor,
            shortfall_policy,
            shortfall_triggered,
            shortfall_rule_id,
            shortfall_amount_minor,
            evaluated_rules_count,
            allocated_rules_count,
            skipped_rules_count,
            attempt_count,
            snapshot_json,
            initiated_by_profile_id,
            created_at,
            updated_at
          ) VALUES (
            ${executionId}::uuid,
            ${actor.profileId}::uuid,
            ${salaryAccount.id}::uuid,
            ${inflow.id}::uuid,
            ${inflow.providerTransactionRef},
            'processing'::allocation_execution_status,
            ${SUPPORTED_ALLOCATION_CURRENCY},
            ${netInflowMinor},
            ${calculation.summary.totalRequestedCommitmentsMinor},
            ${calculation.summary.totalAllocatedMinor},
            ${calculation.summary.totalAllocatedToWalletsMinor},
            ${calculation.summary.totalPlannedForBeneficiariesMinor},
            ${calculation.summary.unallocatedRemainderMinor},
            ${SHORTFALL_POLICY},
            ${calculation.summary.shortfallTriggered},
            ${calculation.summary.shortfallRuleId ? sql`${calculation.summary.shortfallRuleId}::uuid` : sql`NULL`},
            ${calculation.summary.shortfallAmountMinor},
            ${calculation.summary.evaluatedRulesCount},
            ${calculation.summary.allocatedRulesCount},
            ${calculation.summary.skippedRulesCount},
            1,
            ${serializedSnapshot}::jsonb,
            ${actor.profileId}::uuid,
            ${now},
            ${now}
          )
        `);
      }
    }

    await syncAllocationTriggerTypeColumnInTx(tx, executionId, triggerType);

    // 9. Build balanced double-entry journal legs for wallet allocations & beneficiary reservations
    const legs: LedgerJournalLegInput[] = [];
    const walletSnapshots: AllocationExecutionWalletItemSnapshotRecord[] = [];
    const beneficiarySnapshots: AllocationExecutionBeneficiaryReservationSnapshotRecord[] =
      [];
    const pendingReservationInserts: Array<
      typeof beneficiaryReservations.$inferInsert
    > = [];

    const hasMovements =
      calculation.walletAllocations.length > 0 ||
      calculation.plannedBeneficiaryPayouts.length > 0;
    const journalGroupId = hasMovements ? crypto.randomUUID() : null;

    calculation.walletAllocations.forEach((item, index) => {
      const seq = index + 1;
      const debitRef = `EXEC-${execShort}-W${seq}-DEB`;
      const creditRef = `EXEC-${execShort}-W${seq}-CRD`;

      legs.push(
        {
          reference: debitRef,
          direction: 'debit',
          entryType: 'wallet_allocation',
          category: 'Wallet Allocation',
          destinationType: 'salary_account',
          destinationId: salaryAccount.id,
          destinationLabel: salaryAccountLabel,
          amountMinor: item.amountMinor,
          status: 'confirmed',
          inflowId: inflow.id,
          allocationExecutionId: executionId,
          providerReference: inflow.providerTransactionRef,
          narration: `Split allocation to wallet ${item.walletName} (${item.ruleName})`,
        },
        {
          reference: creditRef,
          direction: 'credit',
          entryType: 'wallet_allocation',
          category: 'Wallet Allocation',
          destinationType: 'wallet',
          destinationId: item.walletId,
          destinationLabel: item.walletName,
          amountMinor: item.amountMinor,
          status: 'confirmed',
          inflowId: inflow.id,
          allocationExecutionId: executionId,
          providerReference: inflow.providerTransactionRef,
          narration: `Internal salary split from ${inflow.providerTransactionRef} (${item.ruleName})`,
        },
      );

      walletSnapshots.push({
        ruleId: item.ruleId,
        ruleName: item.ruleName,
        priority: item.priority,
        walletId: item.walletId,
        walletName: item.walletName,
        amountMinor: item.amountMinor,
        status: 'completed_internal_transfer',
        ledgerDebitReference: debitRef,
        ledgerCreditReference: creditRef,
      });
    });

    calculation.plannedBeneficiaryPayouts.forEach((item, index) => {
      const seq = index + 1;
      const debitRef = `EXEC-${execShort}-B${seq}-DEB`;
      const creditRef = `EXEC-${execShort}-B${seq}-CRD`;
      const reservationId = crypto.randomUUID();
      const benDetails = beneficiaryDetailsById.get(item.beneficiaryId);
      const maskedAcct = benDetails?.accountNumber
        ? maskIdentityNumber(benDetails.accountNumber)
        : '****';

      legs.push(
        {
          reference: debitRef,
          direction: 'debit',
          entryType: 'beneficiary_reservation',
          category: 'Beneficiary Reservation',
          destinationType: 'salary_account',
          destinationId: salaryAccount.id,
          destinationLabel: salaryAccountLabel,
          amountMinor: item.amountMinor,
          status: 'confirmed',
          inflowId: inflow.id,
          allocationExecutionId: executionId,
          providerReference: inflow.providerTransactionRef,
          narration: `Reserved for beneficiary ${item.beneficiaryName} (${item.ruleName}) — pending external payout`,
        },
        {
          reference: creditRef,
          direction: 'credit',
          entryType: 'beneficiary_reservation',
          category: 'Beneficiary Reserve (Pending Payout)',
          destinationType: 'beneficiary_reserve',
          destinationId: item.beneficiaryId,
          destinationLabel: `${item.beneficiaryName} (${item.bankName}) [Reserved]`,
          amountMinor: item.amountMinor,
          status: 'confirmed',
          inflowId: inflow.id,
          allocationExecutionId: executionId,
          providerReference: inflow.providerTransactionRef,
          narration:
            benDetails?.defaultNarration ??
            `Pending payout reserve for ${item.beneficiaryName} — external transfer not initiated`,
        },
      );

      beneficiarySnapshots.push({
        reservationId,
        ruleId: item.ruleId,
        ruleName: item.ruleName,
        priority: item.priority,
        beneficiaryId: item.beneficiaryId,
        beneficiaryName: item.beneficiaryName,
        bankName: item.bankName,
        accountNumberMasked: maskedAcct,
        amountMinor: item.amountMinor,
        status: 'reserved_pending_payout',
        externalPayoutInitiated: false,
        ledgerDebitReference: debitRef,
        ledgerCreditReference: creditRef,
      });

      pendingReservationInserts.push({
        id: reservationId,
        profileId: actor.profileId,
        allocationExecutionId: executionId,
        inflowId: inflow.id,
        splitRuleId: item.ruleId,
        ruleIdSnapshot: item.ruleId,
        ruleNameSnapshot: item.ruleName,
        rulePrioritySnapshot: item.priority,
        beneficiaryId: item.beneficiaryId,
        beneficiaryIdSnapshot: item.beneficiaryId,
        beneficiaryNameSnapshot: item.beneficiaryName,
        bankNameSnapshot: item.bankName,
        bankCodeSnapshot: benDetails?.bankCode ?? null,
        accountNumberMaskedSnapshot: maskedAcct,
        amountMinor: item.amountMinor,
        currency: SUPPORTED_ALLOCATION_CURRENCY,
        status: 'reserved_pending_payout',
        journalGroupId: journalGroupId!,
        ledgerDebitReference: debitRef,
        ledgerCreditReference: creditRef,
        narration:
          benDetails?.defaultNarration ??
          `Reserved from ${inflow.providerTransactionRef} (${item.ruleName}) — payout pending`,
        reservedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    });

    let postedEntryCount = 0;
    if (legs.length > 0 && journalGroupId) {
      const posted = await postDoubleEntryJournal(tx, {
        profileId: actor.profileId,
        journalGroupId,
        journalType: 'salary_allocation',
        currency: SUPPORTED_ALLOCATION_CURRENCY,
        status: 'confirmed',
        inflowId: inflow.id,
        allocationExecutionId: executionId,
        providerReference: inflow.providerTransactionRef,
        description: `Internal salary allocation execution for inflow ${inflow.providerTransactionRef}`,
        occurredAt: now,
        legs,
      });
      postedEntryCount = posted.entries.length;
    }

    let insertedReservations: Array<typeof beneficiaryReservations.$inferSelect> =
      [];
    if (pendingReservationInserts.length > 0) {
      insertedReservations = await tx
        .insert(beneficiaryReservations)
        .values(pendingReservationInserts)
        .returning();
    }

    // 10. Finalize immutable completed execution snapshot
    const finalSnapshot: AllocationExecutionSnapshotRecord = {
      ...initialSnapshot,
      walletAllocations: walletSnapshots,
      beneficiaryReservations: beneficiarySnapshots,
      accountingSummary: {
        journalGroupId,
        ledgerEntryCount: postedEntryCount,
        totalDebitsMinor: calculation.summary.totalAllocatedMinor,
        totalCreditsMinor: calculation.summary.totalAllocatedMinor,
        balanced: true,
        externalBeneficiaryPayoutsInitiated: false,
      },
    };

    const finalStatus = determineAllocationExecutionStatus(
      calculation.evaluations,
    );

    const [completedExecution] = await tx
      .update(allocationExecutions)
      .set({
        journalGroupId,
        status: finalStatus,
        failureCode:
          finalStatus === 'failed' ? 'NO_APPLICABLE_RULES_ALLOCATED' : null,
        failureReason:
          finalStatus === 'failed'
            ? 'No applicable active split rules could be funded or routed for this inflow.'
            : null,
        totalRequestedMinor: calculation.summary.totalRequestedCommitmentsMinor,
        totalAllocatedMinor: calculation.summary.totalAllocatedMinor,
        totalWalletAllocatedMinor:
          calculation.summary.totalAllocatedToWalletsMinor,
        totalBeneficiaryReservedMinor:
          calculation.summary.totalPlannedForBeneficiariesMinor,
        unallocatedRemainderMinor:
          calculation.summary.unallocatedRemainderMinor,
        shortfallTriggered: calculation.summary.shortfallTriggered,
        shortfallRuleId: calculation.summary.shortfallRuleId,
        shortfallAmountMinor: calculation.summary.shortfallAmountMinor,
        evaluatedRulesCount: calculation.summary.evaluatedRulesCount,
        allocatedRulesCount: calculation.summary.allocatedRulesCount,
        skippedRulesCount: calculation.summary.skippedRulesCount,
        snapshotJson: finalSnapshot,
        executedAt: now,
        updatedAt: now,
      })
      .where(eq(allocationExecutions.id, executionId))
      .returning(ALLOCATION_EXECUTION_CORE_COLUMNS);

    // Internal rollback test hook (strictly unavailable over HTTP)
    if (options?._onBeforeCommitForTest) {
      await options._onBeforeCommitForTest(tx);
    }

    // 11. Compute authoritative post-commit account-scoped balances inside tx
    const postBalances = await computeAccountScopedBalancesInTx(
      tx,
      actor.profileId,
    );

    const notifPrefs = normalizeNotificationPreferences(
      await readNotificationPreferencesInTx(tx, actor.profileId),
    );
    notifyRef.current = {
      email: profileRow.email,
      firstName: profileRow.firstName,
      enabled: notifPrefs.disbursementReceipts !== false,
    };

    return buildExecutionResponseFromPersisted({
      execution: completedExecution,
      reservationRows: insertedReservations,
      balances: postBalances,
      idempotencyStatus: 'executed',
    });
  });

  const target = notifyRef.current;
  if (result.idempotencyStatus === 'executed' && target && target.enabled) {
    const modeWord =
      result.triggerType === 'automatic' ? 'automatic' : 'manual';
    const headline =
      result.status === 'partially_completed'
        ? `Your ${modeWord} salary split allocation partially completed — some rules were skipped.`
        : result.status === 'failed'
          ? `Your ${modeWord} salary split allocation could not allocate any active rules.`
          : `Your ${modeWord} salary split allocation has completed.`;

    void sendTransactionalNotificationEmailSafe({
      to: target.email,
      firstName: target.firstName,
      kind: 'disbursement_receipt',
      subject: `PaySplit Allocation Receipt (${result.salaryInflowRef})`,
      headline,
      amountMinor: result.summary.totalAllocatedMinor,
      reference: result.executionId,
      bodyLines: [
        `Inflow Reference: ${result.salaryInflowRef}`,
        `Execution Status: ${result.status.replace('_', ' ')}`,
        `Rules Allocated: ${result.summary.allocatedRulesCount} | Skipped: ${result.summary.skippedRulesCount}`,
        `Wallets Funded: NGN ${(result.summary.totalAllocatedToWalletsMinor / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`,
        `Beneficiaries Reserved: NGN ${(result.summary.totalReservedForBeneficiariesMinor / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`,
        `Spendable Remainder: NGN ${(result.spendableRemainderMinor / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`,
      ],
    });
  }

  return result;
}

/**
 * Automatic split execution hook invoked immediately after a genuinely confirmed
 * salary inflow is committed (PRD v1.2 FR-18 & FR-32).
 *
 * - Runs ONLY when the customer has at least one active split rule.
 * - Reuses `executeSalaryAllocationForCustomer` with `triggerType: 'automatic'`,
 *   inheriting full row locking, eligibility checks, idempotency, and double-entry integrity.
 * - Never throws or rolls back the already-committed salary inflow if the customer
 *   has no active rules or is not yet eligible.
 */
export async function tryAutoExecuteSalaryAllocationForInflow(
  profileId: string,
  inflowId: string,
): Promise<AllocationExecutionResponseDTO | null> {
  try {
    const hasActiveRules = await withSystemAuthDbContext(async (tx) => {
      const [row] = await tx
        .select({ id: splitRules.id })
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, profileId),
            eq(splitRules.status, 'active'),
          ),
        )
        .limit(1);
      return Boolean(row);
    });

    if (!hasActiveRules) {
      return null;
    }

    return await executeSalaryAllocationForCustomer(
      { profileId, role: 'customer' },
      { inflowId, triggerType: 'automatic' },
    );
  } catch (err) {
    console.warn(
      '[PaySplit Auto-Allocation] Skipped automatic split execution for inflow:',
      err instanceof Error ? err.message : 'Unknown error',
    );
    return null;
  }
}

// ============================================================================
// Batch 3B: Customer Read-Only Execution & Inflow Overview (RLS-Scoped)
// ============================================================================

export async function listAllocationExecutionsOverviewForCustomer(
  actor: Actor,
): Promise<AllocationExecutionsOverviewDTO> {
  return withActorDbContext(actor, async (tx) => {
    const [balances, inflowRows, executionRows, reservationRows] =
      await Promise.all([
        computeAccountScopedBalancesInTx(tx, actor.profileId),
        tx
          .select()
          .from(salaryInflows)
          .where(eq(salaryInflows.profileId, actor.profileId))
          .orderBy(desc(salaryInflows.createdAt))
          .limit(25),
        tx
          .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
          .from(allocationExecutions)
          .where(eq(allocationExecutions.profileId, actor.profileId))
          .orderBy(desc(allocationExecutions.createdAt))
          .limit(25),
        tx
          .select()
          .from(beneficiaryReservations)
          .where(
            and(
              eq(beneficiaryReservations.profileId, actor.profileId),
              inArray(beneficiaryReservations.status, [
                'reserved_pending_payout',
                'payout_initiated',
              ]),
            ),
          )
          .orderBy(desc(beneficiaryReservations.reservedAt))
          .limit(50),
      ]);

    const execByInflowId = new Map(executionRows.map((e) => [e.inflowId, e]));

    const inflows: ExecuteSplitInflowCandidateDTO[] = inflowRows.map((inf) => {
      const exec = execByInflowId.get(inf.id);
      return {
        id: inf.id,
        providerName: inf.providerName,
        providerTransactionRef: inf.providerTransactionRef,
        netAmountMinor: Number(inf.netAmountMinor ?? inf.amountMinor),
        currency: inf.currency,
        status: inf.status,
        payerName: inf.payerName,
        narration: inf.narration,
        confirmedAt: inf.confirmedAt ? inf.confirmedAt.toISOString() : null,
        createdAt: inf.createdAt.toISOString(),
        executionStatus: exec ? exec.status : 'unallocated',
        executionId: exec?.id ?? null,
        executedAt: exec?.executedAt ? exec.executedAt.toISOString() : null,
      };
    });

    return {
      balances: {
        totalConfirmedFundsMinor: balances.totalCustomerHoldingsMinor,
        internalWalletSavingsMinor: balances.totalWalletLedgerBalanceMinor,
        reservedBeneficiaryCommitmentsMinor:
          balances.reservedBeneficiaryBalanceMinor,
        spendableBalanceMinor: balances.spendableBalanceMinor,
        settledBeneficiaryPayoutsMinor: balances.beneficiaryPayoutLedgerMinor,
        totalConfirmedInflowsMinor: balances.totalConfirmedInflowsMinor,
      },
      inflows,
      executions: executionRows.map(mapExecutionSummaryRow),
      pendingReservations: reservationRows.map(mapBeneficiaryReservationRow),
    };
  });
}

export async function getAllocationExecutionDetailForCustomer(
  actor: Actor,
  executionId: string,
): Promise<AllocationExecutionResponseDTO> {
  return withActorDbContext(actor, async (tx) => {
    const [execution] = await tx
      .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
      .from(allocationExecutions)
      .where(
        and(
          eq(allocationExecutions.id, executionId),
          eq(allocationExecutions.profileId, actor.profileId),
        ),
      )
      .limit(1);

    if (
      !execution ||
      (execution.status !== 'completed' &&
        execution.status !== 'partially_completed' &&
        execution.status !== 'failed')
    ) {
      throw new AllocationExecutionError(
        'Allocation execution record not found.',
        404,
        'EXECUTION_NOT_FOUND',
      );
    }

    const [reservationRows, balances] = await Promise.all([
      tx
        .select()
        .from(beneficiaryReservations)
        .where(eq(beneficiaryReservations.allocationExecutionId, execution.id)),
      computeAccountScopedBalancesInTx(tx, actor.profileId),
    ]);

    return buildExecutionResponseFromPersisted({
      execution,
      reservationRows,
      balances,
      idempotencyStatus: 'already_executed',
    });
  });
}
