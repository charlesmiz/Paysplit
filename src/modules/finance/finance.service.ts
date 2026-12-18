import crypto from 'node:crypto';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import {
  withActorDbContext,
  withSystemAuthDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  allocationExecutions,
  beneficiaries,
  beneficiaryPayouts,
  beneficiaryReservations,
  kycVerifications,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  salaryProfiles,
  splitRules,
  wallets,
  walletWithdrawals,
} from '../../db/schema.ts';
import {
  ALLOCATION_EXECUTION_CORE_COLUMNS,
  hasWalletDescriptionColumn,
  hasWalletWithdrawalsTable,
  PROFILE_CORE_COLUMNS,
  SchemaMigrationRequiredError,
  WALLET_CORE_COLUMNS,
  type WalletCoreRow,
} from '../../db/schema-capabilities.ts';
import { evaluateFinancialEligibility } from '../../lib/security/access-control.ts';
import { maskIdentityNumber } from '../../lib/security/redaction.ts';
import type {
  AllocationMethod,
  AllocationSkipReason,
  AnalyticsBreakdownItemDTO,
  AnalyticsPeriod,
  BeneficiaryDetailDTO,
  BeneficiaryDTO,
  CashFlowMonthPointDTO,
  CustomerAnalyticsDTO,
  CustomerDashboardSummaryDTO,
  CustomerDestinationType,
  LedgerTransactionDTO,
  SalaryPartitionSliceDTO,
  SalaryProfileDTO,
  SplitDestinationType,
  SplitRuleDetailDTO,
  SplitRuleDTO,
  SplitRuleExecutionHistoryItemDTO,
  SplitRuleStatus,
  TransactionStatus,
  UserRole,
  WalletDetailDTO,
  WalletDTO,
  WalletWithdrawalResultDTO,
} from '../../shared/types/domain.ts';
import {
  calculateSalaryAllocation,
  type AllocationBeneficiaryTarget,
  type AllocationWalletTarget,
} from '../allocations/allocation-engine.ts';
import {
  mapBeneficiaryReservationRow,
  mapExecutionSummaryRow,
} from '../allocations/allocation.service.ts';
import { getSalaryCollectionProvider } from '../salary-accounts/salary-provider.registry.ts';
import {
  computeAccountScopedBalances,
  computeAccountScopedBalancesInTx,
  postDoubleEntryJournal,
} from './ledger.service.ts';
import { getAuthenticatedContextByProfileId } from '../users/users.service.ts';

export class FinanceServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FinanceServiceError';
  }
}

/**
 * Aggregates confirmed allocated minor units per split rule for the current
 * UTC calendar month from completed `allocation_executions` snapshots.
 */
export async function computeMonthlyAllocatedByRuleInTx(
  tx: PaySplitDbTx,
  profileId: string,
): Promise<Map<string, number>> {
  const now = new Date();
  const monthStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0),
  );

  const execRows = await tx
    .select({ snapshotJson: allocationExecutions.snapshotJson })
    .from(allocationExecutions)
    .where(
      and(
        eq(allocationExecutions.profileId, profileId),
        inArray(allocationExecutions.status, [
          'completed',
          'partially_completed',
        ]),
        gte(allocationExecutions.executedAt, monthStart),
      ),
    );

  const totals = new Map<string, number>();
  for (const row of execRows) {
    const evaluations = row.snapshotJson?.evaluations ?? [];
    for (const ev of evaluations) {
      if (ev.outcome === 'allocated' && ev.allocatedAmountMinor > 0) {
        totals.set(
          ev.ruleId,
          (totals.get(ev.ruleId) ?? 0) + Number(ev.allocatedAmountMinor),
        );
      }
    }
  }
  return totals;
}

type Actor = { profileId: string; role: UserRole };

function mapTransactionRow(
  row: typeof ledgerTransactions.$inferSelect,
): LedgerTransactionDTO {
  return {
    id: row.id,
    reference: row.reference,
    entryType: row.entryType,
    direction: row.direction,
    category: row.category,
    destinationType: row.destinationType,
    destinationId: row.destinationId,
    destinationLabel: row.destinationLabel,
    amountMinor: Number(row.amountMinor),
    currency: row.currency,
    status: row.status,
    inflowId: row.inflowId,
    allocationExecutionId: row.allocationExecutionId,
    providerReference: row.providerReference,
    narration: row.narration,
    occurredAt: row.occurredAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

function mapWalletRow(
  row: WalletCoreRow,
  linkedRulesCount = 0,
): WalletDTO {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description ?? null,
    targetAmountMinor:
      row.targetAmountMinor !== null ? Number(row.targetAmountMinor) : null,
    accentColor: row.accentColor,
    balanceMinor: Number(row.balanceMinor),
    status: row.status,
    linkedRulesCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapBeneficiaryRow(
  row: typeof beneficiaries.$inferSelect,
  linkedRulesCount = 0,
): BeneficiaryDTO {
  return {
    id: row.id,
    bankName: row.bankName,
    bankCode: row.bankCode,
    accountNumber: row.accountNumber,
    accountNumberMasked: maskIdentityNumber(row.accountNumber),
    accountName: row.accountName,
    category: row.category,
    defaultNarration: row.defaultNarration,
    status: row.status,
    linkedRulesCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function computeNextPaydayIso(dayOfMonth: number | null): string | null {
  if (!dayOfMonth || dayOfMonth < 1 || dayOfMonth > 31) return null;
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();

  const lastDayThisMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const targetDayThisMonth = Math.min(dayOfMonth, lastDayThisMonth);
  const candidateThisMonth = new Date(
    Date.UTC(year, month, targetDayThisMonth, 9, 0, 0),
  );

  if (candidateThisMonth.getTime() >= now.getTime()) {
    return candidateThisMonth.toISOString();
  }

  const lastDayNextMonth = new Date(Date.UTC(year, month + 2, 0)).getUTCDate();
  const targetDayNextMonth = Math.min(dayOfMonth, lastDayNextMonth);
  return new Date(
    Date.UTC(year, month + 1, targetDayNextMonth, 9, 0, 0),
  ).toISOString();
}

function buildCashFlowSeriesForRange(
  txRows: Array<typeof ledgerTransactions.$inferSelect>,
  startDate: Date,
  endDate: Date,
): CashFlowMonthPointDTO[] {
  const months: CashFlowMonthPointDTO[] = [];
  const byKey = new Map<string, CashFlowMonthPointDTO>();

  const cursor = new Date(
    Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), 1),
  );
  const endMonth = new Date(
    Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), 1),
  );

  // Cap at 24 monthly buckets to keep chart clean on wide custom ranges
  let guard = 0;
  while (cursor.getTime() <= endMonth.getTime() && guard < 24) {
    const key = `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, '0')}`;
    const label = cursor.toLocaleDateString('en-NG', {
      month: 'short',
      ...(startDate.getUTCFullYear() !== endDate.getUTCFullYear()
        ? { year: '2-digit' as const }
        : {}),
      timeZone: 'UTC',
    });
    const point: CashFlowMonthPointDTO = {
      monthKey: key,
      monthLabel: label,
      confirmedInflowMinor: 0,
      allocatedOutflowMinor: 0,
    };
    months.push(point);
    byKey.set(key, point);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    guard += 1;
  }

  for (const row of txRows) {
    if (row.status !== 'confirmed') continue;
    if (row.ownerScope !== 'customer') continue;
    const d = row.occurredAt;
    if (d.getTime() < startDate.getTime() || d.getTime() > endDate.getTime()) {
      continue;
    }
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const bucket = byKey.get(key);
    if (!bucket) continue;
    if (
      row.direction === 'credit' &&
      row.destinationType === 'salary_account' &&
      row.entryType === 'salary_inflow'
    ) {
      bucket.confirmedInflowMinor += Number(row.amountMinor);
    } else if (
      row.direction === 'credit' &&
      (row.entryType === 'wallet_allocation' ||
        row.entryType === 'beneficiary_reservation' ||
        row.entryType === 'salary_allocation')
    ) {
      bucket.allocatedOutflowMinor += Number(row.amountMinor);
    }
  }

  return months;
}

function buildSixMonthCashFlowSeries(
  txRows: Array<typeof ledgerTransactions.$inferSelect>,
): CashFlowMonthPointDTO[] {
  const now = new Date();
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1, 0, 0, 0, 0),
  );
  return buildCashFlowSeriesForRange(txRows, start, now);
}

function buildEstimatedSplitPlan(params: {
  expectedMonthlySalaryMinor: number | null;
  ruleRows: Array<typeof splitRules.$inferSelect>;
  walletList: WalletDTO[];
  beneficiaryRows: Array<{
    id: string;
    accountName: string;
    bankName: string;
    status: 'active' | 'paused';
  }>;
}): {
  plannedMonthlyAllocationMinor: number;
  plannedSpendRemainderMinor: number;
  plannedWalletAllocationMinor: number;
  plannedBeneficiaryPayoutMinor: number;
  plannedAllocationIsEstimate: boolean;
  plannedAllocationBasis: 'estimated_salary' | 'not_configured';
  plannedAllocationOvercommitted: boolean;
  plannedAllocationOvercommitmentMinor: number;
  partitionSlices: SalaryPartitionSliceDTO[];
} {
  const expectedMinor = params.expectedMonthlySalaryMinor;
  if (
    expectedMinor == null ||
    !Number.isSafeInteger(expectedMinor) ||
    expectedMinor <= 0
  ) {
    return {
      plannedMonthlyAllocationMinor: 0,
      plannedSpendRemainderMinor: 0,
      plannedWalletAllocationMinor: 0,
      plannedBeneficiaryPayoutMinor: 0,
      plannedAllocationIsEstimate: false,
      plannedAllocationBasis: 'not_configured',
      plannedAllocationOvercommitted: false,
      plannedAllocationOvercommitmentMinor: 0,
      partitionSlices: [],
    };
  }

  const walletsById: Record<string, AllocationWalletTarget> = {};
  for (const w of params.walletList) {
    walletsById[w.id] = { id: w.id, name: w.name, status: w.status };
  }

  const beneficiariesById: Record<string, AllocationBeneficiaryTarget> = {};
  for (const b of params.beneficiaryRows) {
    beneficiariesById[b.id] = {
      id: b.id,
      accountName: b.accountName,
      bankName: b.bankName,
      status: b.status,
    };
  }

  const calc = calculateSalaryAllocation({
    netInflowMinor: expectedMinor,
    currency: 'NGN',
    includeDraftRules: true,
    rules: params.ruleRows.map((r) => ({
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
    plannedMonthlyAllocationMinor: calc.summary.totalAllocatedMinor,
    plannedSpendRemainderMinor: calc.summary.unallocatedRemainderMinor,
    plannedWalletAllocationMinor: calc.summary.totalAllocatedToWalletsMinor,
    plannedBeneficiaryPayoutMinor: calc.summary.totalPlannedForBeneficiariesMinor,
    plannedAllocationIsEstimate: true,
    plannedAllocationBasis: 'estimated_salary',
    plannedAllocationOvercommitted: calc.summary.isOvercommitted,
    plannedAllocationOvercommitmentMinor: calc.summary.overcommitmentMinor,
    partitionSlices: calc.partitionSlices,
  };
}

// ============================================================================
// Salary Profile (Figma p18, p23, p42)
// ============================================================================

export async function getSalaryProfile(actor: Actor): Promise<SalaryProfileDTO> {
  const [row] = await withActorDbContext(actor, (tx) =>
    tx
      .select()
      .from(salaryProfiles)
      .where(eq(salaryProfiles.profileId, actor.profileId))
      .limit(1),
  );

  if (!row) {
    return {
      employerName: null,
      expectedMonthlySalaryMinor: null,
      paydayDayOfMonth: null,
      currency: 'NGN',
      updatedAt: null,
    };
  }

  return {
    employerName: row.employerName,
    expectedMonthlySalaryMinor:
      row.expectedMonthlySalaryMinor !== null
        ? Number(row.expectedMonthlySalaryMinor)
        : null,
    paydayDayOfMonth: row.paydayDayOfMonth,
    currency: row.currency,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function upsertSalaryProfile(
  actor: Actor,
  input: {
    employerName?: string;
    expectedMonthlySalaryNgn?: number | null;
    paydayDayOfMonth?: number | null;
  },
): Promise<SalaryProfileDTO> {
  const now = new Date();
  const employerName =
    input.employerName !== undefined
      ? input.employerName.trim() || null
      : undefined;
  const expectedMinor =
    input.expectedMonthlySalaryNgn !== undefined
      ? input.expectedMonthlySalaryNgn === null
        ? null
        : Math.round(input.expectedMonthlySalaryNgn * 100)
      : undefined;

  const saved = await withActorDbContext(actor, async (tx) => {
    const [existing] = await tx
      .select()
      .from(salaryProfiles)
      .where(eq(salaryProfiles.profileId, actor.profileId))
      .limit(1);

    if (existing) {
      const [updated] = await tx
        .update(salaryProfiles)
        .set({
          ...(employerName !== undefined ? { employerName } : {}),
          ...(expectedMinor !== undefined
            ? { expectedMonthlySalaryMinor: expectedMinor }
            : {}),
          ...(input.paydayDayOfMonth !== undefined
            ? { paydayDayOfMonth: input.paydayDayOfMonth }
            : {}),
          updatedAt: now,
        })
        .where(eq(salaryProfiles.profileId, actor.profileId))
        .returning();
      return updated;
    }

    const [created] = await tx
      .insert(salaryProfiles)
      .values({
        profileId: actor.profileId,
        employerName: employerName ?? null,
        expectedMonthlySalaryMinor: expectedMinor ?? null,
        paydayDayOfMonth: input.paydayDayOfMonth ?? null,
        currency: 'NGN',
        updatedAt: now,
      })
      .returning();
    return created;
  });

  return {
    employerName: saved.employerName,
    expectedMonthlySalaryMinor:
      saved.expectedMonthlySalaryMinor !== null
        ? Number(saved.expectedMonthlySalaryMinor)
        : null,
    paydayDayOfMonth: saved.paydayDayOfMonth,
    currency: saved.currency,
    updatedAt: saved.updatedAt.toISOString(),
  };
}

// ============================================================================
// Wallets (Figma p20, p27, p35, p37, p38)
// ============================================================================

export async function listWallets(actor: Actor): Promise<WalletDTO[]> {
  return withActorDbContext(actor, async (tx) => {
    const supportsDescription = await hasWalletDescriptionColumn(tx);
    const [walletRows, ruleRows] = await Promise.all([
      supportsDescription
        ? tx
            .select()
            .from(wallets)
            .where(eq(wallets.profileId, actor.profileId))
            .orderBy(desc(wallets.createdAt))
        : tx
            .select(WALLET_CORE_COLUMNS)
            .from(wallets)
            .where(eq(wallets.profileId, actor.profileId))
            .orderBy(desc(wallets.createdAt)),
      tx
        .select()
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.destinationType, 'wallet'),
          ),
        ),
    ]);

    const countByWallet = new Map<string, number>();
    for (const r of ruleRows) {
      if (r.walletId) {
        countByWallet.set(r.walletId, (countByWallet.get(r.walletId) ?? 0) + 1);
      }
    }

    return walletRows.map((w) => mapWalletRow(w, countByWallet.get(w.id) ?? 0));
  });
}

export async function getWalletDetail(
  actor: Actor,
  walletId: string,
): Promise<WalletDetailDTO> {
  return withActorDbContext(actor, async (tx) => {
    const supportsDescription = await hasWalletDescriptionColumn(tx);
    const [wallet] = supportsDescription
      ? await tx
          .select()
          .from(wallets)
          .where(
            and(eq(wallets.id, walletId), eq(wallets.profileId, actor.profileId)),
          )
          .limit(1)
      : await tx
          .select(WALLET_CORE_COLUMNS)
          .from(wallets)
          .where(
            and(eq(wallets.id, walletId), eq(wallets.profileId, actor.profileId)),
          )
          .limit(1);

    if (!wallet) {
      throw new FinanceServiceError('Wallet not found.', 404, 'WALLET_NOT_FOUND');
    }

    const [rulesRows, txRows, monthlyByRule] = await Promise.all([
      tx
        .select()
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.walletId, wallet.id),
          ),
        )
        .orderBy(asc(splitRules.priority)),
      tx
        .select()
        .from(ledgerTransactions)
        .where(
          and(
            eq(ledgerTransactions.profileId, actor.profileId),
            eq(ledgerTransactions.ownerScope, 'customer'),
            eq(ledgerTransactions.destinationType, 'wallet'),
            eq(ledgerTransactions.destinationId, wallet.id),
          ),
        )
        .orderBy(desc(ledgerTransactions.occurredAt)),
      computeMonthlyAllocatedByRuleInTx(tx, actor.profileId),
    ]);

    let totalAllocatedMinor = 0;
    let totalMovedOutMinor = 0;
    for (const row of txRows) {
      if (row.status !== 'confirmed') continue;
      if (row.direction === 'credit') {
        totalAllocatedMinor += Number(row.amountMinor);
      } else {
        totalMovedOutMinor += Number(row.amountMinor);
      }
    }

    const linkedRules: SplitRuleDTO[] = rulesRows.map((r) => ({
      id: r.id,
      name: r.name,
      priority: r.priority,
      destinationType: r.destinationType,
      walletId: r.walletId,
      beneficiaryId: r.beneficiaryId,
      destinationName: wallet.name,
      allocationMethod: r.allocationMethod,
      allocationValue: Number(r.allocationValue),
      status: r.status,
      allocatedThisMonthMinor: monthlyByRule.get(r.id) ?? 0,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));

    return {
      wallet: mapWalletRow(wallet, linkedRules.length),
      totalAllocatedMinor,
      totalMovedOutMinor,
      linkedRules,
      transactions: txRows.map(mapTransactionRow),
    };
  });
}

function normalizeWalletDescription(
  raw: string | null | undefined,
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 200) {
    throw new FinanceServiceError(
      'Wallet description must be 200 characters or fewer.',
      400,
      'WALLET_DESCRIPTION_TOO_LONG',
    );
  }
  return trimmed;
}

export async function createWallet(
  actor: Actor,
  input: {
    name: string;
    category: string;
    description?: string | null;
    targetAmountNgn?: number | null;
    accentColor: string;
  },
): Promise<WalletDTO> {
  const description = normalizeWalletDescription(input.description);

  const created = await withActorDbContext(actor, async (tx) => {
    const supportsDescription = await hasWalletDescriptionColumn(tx);
    if (!supportsDescription && description !== null) {
      throw new SchemaMigrationRequiredError(
        'Saving a wallet description requires database migration 0010_batch2_customer_workflows.sql to be applied.',
        'MIGRATION_0010_REQUIRED',
        503,
      );
    }

    const baseValues = {
      profileId: actor.profileId,
      name: input.name.trim(),
      category: input.category.trim(),
      targetAmountMinor:
        input.targetAmountNgn != null
          ? Math.round(input.targetAmountNgn * 100)
          : null,
      accentColor: input.accentColor,
      balanceMinor: 0,
      status: 'active' as const,
    };

    if (supportsDescription) {
      const [row] = await tx
        .insert(wallets)
        .values({ ...baseValues, description })
        .returning();
      return row;
    }

    const [row] = await tx
      .insert(wallets)
      .values(baseValues)
      .returning(WALLET_CORE_COLUMNS);
    return row;
  });

  return mapWalletRow(created, 0);
}

export async function updateWallet(
  actor: Actor,
  walletId: string,
  input: {
    name?: string;
    category?: string;
    description?: string | null;
    targetAmountNgn?: number | null;
    accentColor?: string;
    status?: 'active' | 'archived';
  },
): Promise<WalletDTO> {
  const normalizedDescription =
    input.description !== undefined
      ? normalizeWalletDescription(input.description)
      : undefined;

  // 1. Verify wallet ownership under customer RLS first.
  const { existing, linkedRulesCount } = await withActorDbContext(
    actor,
    async (tx) => {
      const [row] = await tx
        .select(WALLET_CORE_COLUMNS)
        .from(wallets)
        .where(
          and(eq(wallets.id, walletId), eq(wallets.profileId, actor.profileId)),
        )
        .limit(1);

      if (!row) {
        throw new FinanceServiceError(
          'Wallet not found.',
          404,
          'WALLET_NOT_FOUND',
        );
      }

      const [ruleCountRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.walletId, walletId),
          ),
        );

      return {
        existing: row,
        linkedRulesCount: Number(ruleCountRow?.count ?? 0),
      };
    },
  );

  // 2. wallets UPDATE RLS is strictly system_auth so customers cannot mutate balance_minor directly.
  //    Apply ONLY metadata fields (never balanceMinor) scoped strictly to the verified owner.
  const updated = await withSystemAuthDbContext(async (tx) => {
    const supportsDescription = await hasWalletDescriptionColumn(tx);
    if (
      !supportsDescription &&
      normalizedDescription !== undefined &&
      normalizedDescription !== null
    ) {
      throw new SchemaMigrationRequiredError(
        'Saving a wallet description requires database migration 0010_batch2_customer_workflows.sql to be applied.',
        'MIGRATION_0010_REQUIRED',
        503,
      );
    }

    const baseSet = {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.category !== undefined
        ? { category: input.category.trim() }
        : {}),
      ...(supportsDescription && normalizedDescription !== undefined
        ? { description: normalizedDescription }
        : {}),
      ...(input.targetAmountNgn !== undefined
        ? {
            targetAmountMinor:
              input.targetAmountNgn === null
                ? null
                : Math.round(input.targetAmountNgn * 100),
          }
        : {}),
      ...(input.accentColor !== undefined
        ? { accentColor: input.accentColor }
        : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      updatedAt: new Date(),
    };

    const [row] = supportsDescription
      ? await tx
          .update(wallets)
          .set(baseSet)
          .where(
            and(
              eq(wallets.id, existing.id),
              eq(wallets.profileId, actor.profileId),
            ),
          )
          .returning()
      : await tx
          .update(wallets)
          .set(baseSet)
          .where(
            and(
              eq(wallets.id, existing.id),
              eq(wallets.profileId, actor.profileId),
            ),
          )
          .returning(WALLET_CORE_COLUMNS);

    if (!row) {
      throw new FinanceServiceError('Wallet not found.', 404, 'WALLET_NOT_FOUND');
    }
    return row;
  });

  return mapWalletRow(updated, linkedRulesCount);
}

/**
 * Moves internal funds from a customer-owned savings wallet back to their
 * spendable salary collection account using a balanced double-entry journal
 * (PRD v1.2 FR-11).
 *
 * Guarantees:
 * - Serialized under row-level `FOR UPDATE` locks (`salary_collection_accounts` -> `wallets`).
 * - Persistent caller-scoped idempotency (`wallet_withdrawals` UNIQUE `(profile_id, idempotency_key)`):
 *   replays with identical payload return the original committed movement with zero duplicate postings;
 *   reusing a key with different parameters returns `409 IDEMPOTENCY_KEY_CONFLICT`.
 * - Rejects movements when the wallet has `pending` ledger transactions (`409 WALLET_HAS_PENDING_TRANSACTIONS`).
 * - Verifies both materialized `wallets.balance_minor` and committed ledger balance before debiting.
 */
export async function withdrawFromWalletToSalaryAccount(
  actor: Actor,
  walletId: string,
  input: {
    amountNgn?: number;
    amountMinor?: number;
    narration?: string | null;
    idempotencyKey?: string | null;
  },
): Promise<WalletWithdrawalResultDTO> {
  const amountMinor =
    input.amountMinor !== undefined
      ? Math.trunc(input.amountMinor)
      : input.amountNgn !== undefined
        ? Math.round(input.amountNgn * 100)
        : 0;

  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new FinanceServiceError(
      'Enter a positive withdrawal amount in NGN.',
      400,
      'INVALID_WITHDRAWAL_AMOUNT',
    );
  }

  const rawKey = input.idempotencyKey?.trim() || null;
  if (
    rawKey !== null &&
    (rawKey.length < 8 ||
      rawKey.length > 128 ||
      !/^[A-Za-z0-9._:-]+$/.test(rawKey))
  ) {
    throw new FinanceServiceError(
      'Invalid idempotency key format.',
      400,
      'INVALID_IDEMPOTENCY_KEY',
    );
  }
  const resolvedIdempotencyKey = rawKey ?? `auto-${crypto.randomUUID()}`;
  const normalizedNarrationInput = input.narration?.trim() ?? '';
  const payloadHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        walletId,
        amountMinor,
        narration: normalizedNarrationInput,
      }),
    )
    .digest('hex');

  return withSystemAuthDbContext(async (tx) => {
    // 1. Lock the customer's salary collection account first to serialize all
    //    concurrent wallet withdrawals and split allocations without deadlocks.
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
      throw new FinanceServiceError(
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
      throw new FinanceServiceError(
        'Moving funds between a wallet and your salary account requires an approved KYC profile and active salary account.',
        403,
        'FINANCIAL_ELIGIBILITY_REQUIRED',
      );
    }

    // 2. Persistent idempotency replay / conflict check BEFORE balance checks
    //    so exact replays of an already-committed full-balance move succeed cleanly.
    const withdrawalsTableAvailable = await hasWalletWithdrawalsTable(tx);
    if (withdrawalsTableAvailable && rawKey !== null) {
      const [existingWithdrawal] = await tx
        .select()
        .from(walletWithdrawals)
        .where(
          and(
            eq(walletWithdrawals.profileId, actor.profileId),
            eq(walletWithdrawals.idempotencyKey, resolvedIdempotencyKey),
          ),
        )
        .limit(1);

      if (existingWithdrawal) {
        if (
          existingWithdrawal.payloadHash !== payloadHash ||
          existingWithdrawal.walletId !== walletId
        ) {
          throw new FinanceServiceError(
            'This idempotency key was already used with different transfer details. Generate a new request to submit a different transfer.',
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
          );
        }

        const supportsDescription = await hasWalletDescriptionColumn(tx);
        const [existingWallet] = supportsDescription
          ? await tx
              .select()
              .from(wallets)
              .where(
                and(
                  eq(wallets.id, existingWithdrawal.walletId),
                  eq(wallets.profileId, actor.profileId),
                ),
              )
              .limit(1)
          : await tx
              .select(WALLET_CORE_COLUMNS)
              .from(wallets)
              .where(
                and(
                  eq(wallets.id, existingWithdrawal.walletId),
                  eq(wallets.profileId, actor.profileId),
                ),
              )
              .limit(1);

        const [ruleCountRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(splitRules)
          .where(
            and(
              eq(splitRules.profileId, actor.profileId),
              eq(splitRules.walletId, existingWithdrawal.walletId),
            ),
          );

        const fallbackWalletDto: WalletDTO = existingWallet
          ? mapWalletRow(existingWallet, Number(ruleCountRow?.count ?? 0))
          : {
              id: existingWithdrawal.walletId,
              name: 'Wallet',
              category: 'Savings',
              description: null,
              targetAmountMinor: null,
              accentColor: '#2563EB',
              balanceMinor: Number(existingWithdrawal.walletBalanceAfterMinor),
              status: 'active',
              linkedRulesCount: Number(ruleCountRow?.count ?? 0),
              createdAt: existingWithdrawal.createdAt.toISOString(),
              updatedAt: existingWithdrawal.createdAt.toISOString(),
            };

        return {
          wallet: fallbackWalletDto,
          amountMinor: Number(existingWithdrawal.amountMinor),
          feeMinor: Number(existingWithdrawal.feeMinor),
          currency: existingWithdrawal.currency,
          journalGroupId: existingWithdrawal.journalGroupId,
          reference: existingWithdrawal.reference,
          idempotencyKey: existingWithdrawal.idempotencyKey,
          idempotencyStatus: 'already_executed',
          newWalletBalanceMinor: Number(
            existingWithdrawal.walletBalanceAfterMinor,
          ),
          newSpendableBalanceMinor: Number(
            existingWithdrawal.spendableBalanceAfterMinor,
          ),
          narration: existingWithdrawal.narration,
          occurredAt: existingWithdrawal.occurredAt.toISOString(),
        };
      }
    }

    // 3. Row-lock target wallet
    const supportsDescription = await hasWalletDescriptionColumn(tx);
    const [wallet] = supportsDescription
      ? await tx
          .select()
          .from(wallets)
          .where(
            and(eq(wallets.id, walletId), eq(wallets.profileId, actor.profileId)),
          )
          .for('update')
          .limit(1)
      : await tx
          .select(WALLET_CORE_COLUMNS)
          .from(wallets)
          .where(
            and(eq(wallets.id, walletId), eq(wallets.profileId, actor.profileId)),
          )
          .for('update')
          .limit(1);

    if (!wallet) {
      throw new FinanceServiceError('Wallet not found.', 404, 'WALLET_NOT_FOUND');
    }

    // 4. Pending-transaction protection (PRD FR-11): block wallet debits while
    //    any pending ledger entry exists on this wallet.
    const [pendingTxRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(ledgerTransactions)
      .where(
        and(
          eq(ledgerTransactions.profileId, actor.profileId),
          eq(ledgerTransactions.ownerScope, 'customer'),
          eq(ledgerTransactions.destinationType, 'wallet'),
          eq(ledgerTransactions.destinationId, wallet.id),
          eq(ledgerTransactions.status, 'pending'),
        ),
      );

    if (Number(pendingTxRow?.count ?? 0) > 0) {
      throw new FinanceServiceError(
        'This wallet has pending transactions awaiting settlement. Wait for them to settle before moving funds to your salary account.',
        409,
        'WALLET_HAS_PENDING_TRANSACTIONS',
      );
    }

    // 5. Authoritative committed ledger balance + materialized wallet balance check
    const [walletLedgerBalRow] = await tx
      .select({
        netMinor: sql<string>`coalesce(sum(case when ${ledgerTransactions.direction} = 'credit' then ${ledgerTransactions.amountMinor} else -${ledgerTransactions.amountMinor} end), 0)::text`,
      })
      .from(ledgerTransactions)
      .where(
        and(
          eq(ledgerTransactions.profileId, actor.profileId),
          eq(ledgerTransactions.ownerScope, 'customer'),
          eq(ledgerTransactions.destinationType, 'wallet'),
          eq(ledgerTransactions.destinationId, wallet.id),
          eq(ledgerTransactions.status, 'confirmed'),
        ),
      );

    const committedWalletLedgerMinor = Number(walletLedgerBalRow?.netMinor ?? '0');
    const availableWalletMinor = Math.min(
      Number(wallet.balanceMinor),
      committedWalletLedgerMinor,
    );

    if (availableWalletMinor < amountMinor) {
      throw new FinanceServiceError(
        'Insufficient confirmed wallet balance for this internal transfer.',
        409,
        'INSUFFICIENT_WALLET_BALANCE',
      );
    }

    const now = new Date();
    const shortId = crypto
      .randomUUID()
      .replace(/-/g, '')
      .slice(0, 12)
      .toUpperCase();
    const reference = `WDR-${shortId}`;
    const maskedSalaryAcct = salaryAccount.accountNumber
      ? maskIdentityNumber(salaryAccount.accountNumber)
      : 'Salary Account';
    const salaryAccountLabel = salaryAccount.bankName
      ? `${salaryAccount.bankName} (${maskedSalaryAcct})`
      : `Salary Account (${maskedSalaryAcct})`;
    const narration =
      normalizedNarrationInput ||
      `Internal reallocation from ${wallet.name} wallet back to salary collection account`;

    const posted = await postDoubleEntryJournal(tx, {
      profileId: actor.profileId,
      journalType: 'internal_transfer',
      currency: 'NGN',
      status: 'confirmed',
      description: `Internal wallet transfer from ${wallet.name} to salary account (${reference})`,
      occurredAt: now,
      legs: [
        {
          reference: `${reference}-DEB`,
          direction: 'debit',
          entryType: 'internal_transfer',
          category: 'Wallet Withdrawal',
          destinationType: 'wallet',
          destinationId: wallet.id,
          destinationLabel: wallet.name,
          amountMinor,
          status: 'confirmed',
          narration,
        },
        {
          reference: `${reference}-CRD`,
          direction: 'credit',
          entryType: 'internal_transfer',
          category: 'Wallet Withdrawal',
          destinationType: 'salary_account',
          destinationId: salaryAccount.id,
          destinationLabel: salaryAccountLabel,
          amountMinor,
          status: 'confirmed',
          narration,
        },
      ],
    });

    const [updatedWallet] = supportsDescription
      ? await tx
          .select()
          .from(wallets)
          .where(
            and(eq(wallets.id, wallet.id), eq(wallets.profileId, actor.profileId)),
          )
          .limit(1)
      : await tx
          .select(WALLET_CORE_COLUMNS)
          .from(wallets)
          .where(
            and(eq(wallets.id, wallet.id), eq(wallets.profileId, actor.profileId)),
          )
          .limit(1);

    const [ruleCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(splitRules)
      .where(
        and(
          eq(splitRules.profileId, actor.profileId),
          eq(splitRules.walletId, wallet.id),
        ),
      );

    const balances = await computeAccountScopedBalancesInTx(tx, actor.profileId);
    const newWalletBalanceMinor = Number(updatedWallet?.balanceMinor ?? 0);
    const newSpendableBalanceMinor = balances.spendableBalanceMinor;

    if (withdrawalsTableAvailable) {
      await tx.insert(walletWithdrawals).values({
        profileId: actor.profileId,
        walletId: wallet.id,
        salaryAccountId: salaryAccount.id,
        idempotencyKey: resolvedIdempotencyKey,
        payloadHash,
        amountMinor,
        feeMinor: 0,
        currency: 'NGN',
        reference,
        journalGroupId: posted.journalGroupId,
        narration,
        walletBalanceAfterMinor: newWalletBalanceMinor,
        spendableBalanceAfterMinor: newSpendableBalanceMinor,
        occurredAt: now,
        createdAt: now,
      });
    }

    return {
      wallet: mapWalletRow(
        updatedWallet ?? wallet,
        Number(ruleCountRow?.count ?? 0),
      ),
      amountMinor,
      feeMinor: 0,
      currency: 'NGN',
      journalGroupId: posted.journalGroupId,
      reference,
      idempotencyKey: resolvedIdempotencyKey,
      idempotencyStatus: 'executed',
      newWalletBalanceMinor,
      newSpendableBalanceMinor,
      narration,
      occurredAt: now.toISOString(),
    };
  });
}

export async function deleteWallet(actor: Actor, walletId: string): Promise<void> {
  // 1. Verify ownership and inspect balance & pending activity under actor RLS
  const { existing, pendingCount } = await withActorDbContext(
    actor,
    async (tx) => {
      const [row] = await tx
        .select(WALLET_CORE_COLUMNS)
        .from(wallets)
        .where(
          and(eq(wallets.id, walletId), eq(wallets.profileId, actor.profileId)),
        )
        .limit(1);

      if (!row) {
        throw new FinanceServiceError(
          'Wallet not found.',
          404,
          'WALLET_NOT_FOUND',
        );
      }

      const [pendingRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(ledgerTransactions)
        .where(
          and(
            eq(ledgerTransactions.profileId, actor.profileId),
            eq(ledgerTransactions.ownerScope, 'customer'),
            eq(ledgerTransactions.destinationType, 'wallet'),
            eq(ledgerTransactions.destinationId, walletId),
            eq(ledgerTransactions.status, 'pending'),
          ),
        );

      return {
        existing: row,
        pendingCount: Number(pendingRow?.count ?? 0),
      };
    },
  );

  if (Number(existing.balanceMinor) !== 0) {
    throw new FinanceServiceError(
      'Wallets with a non-zero balance cannot be deleted. Archive this wallet instead or move funds out first.',
      409,
      'WALLET_NON_ZERO_BALANCE',
    );
  }

  if (pendingCount > 0) {
    throw new FinanceServiceError(
      'This wallet has pending ledger activity and cannot be deleted until settlement completes.',
      409,
      'WALLET_PENDING_ACTIVITY',
    );
  }

  // 2. Delete under system_auth RLS (which also enforces balance_minor = 0 at the DB layer)
  await withSystemAuthDbContext(async (tx) => {
    const deleted = await tx
      .delete(wallets)
      .where(
        and(
          eq(wallets.id, walletId),
          eq(wallets.profileId, actor.profileId),
          eq(wallets.balanceMinor, 0),
        ),
      )
      .returning({ id: wallets.id });

    if (deleted.length === 0) {
      throw new FinanceServiceError(
        'Wallet could not be deleted because its balance is no longer zero or it no longer exists.',
        409,
        'WALLET_NON_ZERO_BALANCE',
      );
    }
  });
}

// ============================================================================
// Beneficiaries (Figma p21, p48, p50, p51)
// ============================================================================

export async function listBeneficiaries(actor: Actor): Promise<BeneficiaryDTO[]> {
  return withActorDbContext(actor, async (tx) => {
    const [benRows, ruleRows] = await Promise.all([
      tx
        .select()
        .from(beneficiaries)
        .where(eq(beneficiaries.profileId, actor.profileId))
        .orderBy(desc(beneficiaries.createdAt)),
      tx
        .select()
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.destinationType, 'beneficiary'),
          ),
        ),
    ]);

    const countByBen = new Map<string, number>();
    for (const r of ruleRows) {
      if (r.beneficiaryId) {
        countByBen.set(
          r.beneficiaryId,
          (countByBen.get(r.beneficiaryId) ?? 0) + 1,
        );
      }
    }

    return benRows.map((b) => mapBeneficiaryRow(b, countByBen.get(b.id) ?? 0));
  });
}

export async function getBeneficiaryDetail(
  actor: Actor,
  beneficiaryId: string,
): Promise<BeneficiaryDetailDTO> {
  return withActorDbContext(actor, async (tx) => {
    const [ben] = await tx
      .select()
      .from(beneficiaries)
      .where(
        and(
          eq(beneficiaries.id, beneficiaryId),
          eq(beneficiaries.profileId, actor.profileId),
        ),
      )
      .limit(1);

    if (!ben) {
      throw new FinanceServiceError(
        'Beneficiary not found.',
        404,
        'BENEFICIARY_NOT_FOUND',
      );
    }

    const [rulesRows, txRows, monthlyByRule] = await Promise.all([
      tx
        .select()
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.beneficiaryId, ben.id),
          ),
        )
        .orderBy(asc(splitRules.priority)),
      tx
        .select()
        .from(ledgerTransactions)
        .where(
          and(
            eq(ledgerTransactions.profileId, actor.profileId),
            eq(ledgerTransactions.ownerScope, 'customer'),
            inArray(ledgerTransactions.destinationType, [
              'beneficiary',
              'beneficiary_reserve',
            ]),
            eq(ledgerTransactions.destinationId, ben.id),
          ),
        )
        .orderBy(desc(ledgerTransactions.occurredAt)),
      computeMonthlyAllocatedByRuleInTx(tx, actor.profileId),
    ]);

    const totalAllocatedMinor = txRows
      .filter((t) => t.status === 'confirmed' && t.direction === 'credit')
      .reduce((acc, t) => acc + Number(t.amountMinor), 0);

    const linkedRules: SplitRuleDTO[] = rulesRows.map((r) => ({
      id: r.id,
      name: r.name,
      priority: r.priority,
      destinationType: r.destinationType,
      walletId: r.walletId,
      beneficiaryId: r.beneficiaryId,
      destinationName: ben.accountName,
      allocationMethod: r.allocationMethod,
      allocationValue: Number(r.allocationValue),
      status: r.status,
      allocatedThisMonthMinor: monthlyByRule.get(r.id) ?? 0,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));

    return {
      beneficiary: mapBeneficiaryRow(ben, linkedRules.length),
      totalAllocatedMinor,
      linkedRules,
      transactions: txRows.map(mapTransactionRow),
    };
  });
}

export async function createBeneficiary(
  actor: Actor,
  input: {
    bankName: string;
    bankCode?: string;
    accountNumber: string;
    accountName: string;
    category: string;
    defaultNarration?: string;
  },
): Promise<BeneficiaryDTO> {
  const [created] = await withActorDbContext(actor, (tx) =>
    tx
      .insert(beneficiaries)
      .values({
        profileId: actor.profileId,
        bankName: input.bankName.trim(),
        bankCode: input.bankCode?.trim() || null,
        accountNumber: input.accountNumber.trim(),
        accountName: input.accountName.trim(),
        category: input.category.trim(),
        defaultNarration: input.defaultNarration?.trim() || null,
        status: 'active',
      })
      .returning(),
  );

  return mapBeneficiaryRow(created, 0);
}

export async function updateBeneficiary(
  actor: Actor,
  beneficiaryId: string,
  input: {
    bankName?: string;
    bankCode?: string;
    accountNumber?: string;
    accountName?: string;
    category?: string;
    defaultNarration?: string | null;
    status?: 'active' | 'paused';
  },
): Promise<BeneficiaryDTO> {
  const updated = await withActorDbContext(actor, async (tx) => {
    const [row] = await tx
      .update(beneficiaries)
      .set({
        ...(input.bankName !== undefined
          ? { bankName: input.bankName.trim() }
          : {}),
        ...(input.bankCode !== undefined
          ? { bankCode: input.bankCode.trim() || null }
          : {}),
        ...(input.accountNumber !== undefined
          ? { accountNumber: input.accountNumber.trim() }
          : {}),
        ...(input.accountName !== undefined
          ? { accountName: input.accountName.trim() }
          : {}),
        ...(input.category !== undefined
          ? { category: input.category.trim() }
          : {}),
        ...(input.defaultNarration !== undefined
          ? { defaultNarration: input.defaultNarration?.trim() || null }
          : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(beneficiaries.id, beneficiaryId),
          eq(beneficiaries.profileId, actor.profileId),
        ),
      )
      .returning();

    if (!row) {
      throw new FinanceServiceError(
        'Beneficiary not found.',
        404,
        'BENEFICIARY_NOT_FOUND',
      );
    }

    const [ruleCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(splitRules)
      .where(
        and(
          eq(splitRules.profileId, actor.profileId),
          eq(splitRules.beneficiaryId, beneficiaryId),
        ),
      );

    return { row, linkedRulesCount: Number(ruleCountRow?.count ?? 0) };
  });

  return mapBeneficiaryRow(updated.row, updated.linkedRulesCount);
}

export async function deleteBeneficiary(
  actor: Actor,
  beneficiaryId: string,
): Promise<void> {
  await withActorDbContext(actor, async (tx) => {
    const [activeRes] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(beneficiaryReservations)
      .where(
        and(
          eq(beneficiaryReservations.profileId, actor.profileId),
          eq(beneficiaryReservations.beneficiaryId, beneficiaryId),
          inArray(beneficiaryReservations.status, [
            'reserved_pending_payout',
            'payout_initiated',
          ]),
        ),
      );

    if (Number(activeRes?.count ?? 0) > 0) {
      throw new FinanceServiceError(
        'Cannot delete a beneficiary with pending reserved payout funds. Wait for settlement or release first.',
        409,
        'BENEFICIARY_HAS_RESERVED_FUNDS',
      );
    }

    const deleted = await tx
      .delete(beneficiaries)
      .where(
        and(
          eq(beneficiaries.id, beneficiaryId),
          eq(beneficiaries.profileId, actor.profileId),
        ),
      )
      .returning({ id: beneficiaries.id });

    if (deleted.length === 0) {
      throw new FinanceServiceError(
        'Beneficiary not found.',
        404,
        'BENEFICIARY_NOT_FOUND',
      );
    }
  });
}

// ============================================================================
// Split Rules (PRD v1.2 FR-06, FR-14, FR-15, FR-16, FR-17)
// ============================================================================

async function evaluateCustomerFinancialEligibilityInTx(
  tx: PaySplitDbTx,
  profileId: string,
) {
  const [[profileRow], [onboardingRow], [kycRow], [salaryAccountRow]] =
    await Promise.all([
      tx
        .select(PROFILE_CORE_COLUMNS)
        .from(profiles)
        .where(eq(profiles.id, profileId))
        .limit(1),
      tx
        .select()
        .from(onboardingProgress)
        .where(eq(onboardingProgress.profileId, profileId))
        .limit(1),
      tx
        .select()
        .from(kycVerifications)
        .where(eq(kycVerifications.profileId, profileId))
        .limit(1),
      tx
        .select()
        .from(salaryCollectionAccounts)
        .where(eq(salaryCollectionAccounts.profileId, profileId))
        .limit(1),
    ]);

  if (!profileRow) {
    throw new FinanceServiceError('Profile not found.', 404, 'PROFILE_NOT_FOUND');
  }

  return evaluateFinancialEligibility({
    emailVerifiedAt:
      profileRow.emailVerifiedAt ??
      (onboardingRow?.emailVerified ? new Date() : null),
    accountStatus: profileRow.accountStatus,
    profileBasicsCompleted: Boolean(onboardingRow?.profileBasicsCompleted),
    kycStatus: kycRow?.status ?? 'not_started',
    kycOverallStatus: kycRow?.overallStatus ?? 'NOT_STARTED',
    salaryAccountStatus: salaryAccountRow?.status ?? 'not_provisioned',
  });
}

function assertValidSplitRulePriority(priority: number): void {
  if (!Number.isInteger(priority) || priority < 1 || priority > 10) {
    throw new FinanceServiceError(
      'Split rule priority must be an integer between 1 and 10 (1 = highest, 10 = lowest).',
      400,
      'INVALID_SPLIT_PRIORITY',
    );
  }
}

export async function listSplitRules(
  actor: Actor,
  filter?: {
    status?: SplitRuleStatus;
    destinationType?: SplitDestinationType;
    allocationMethod?: AllocationMethod;
    search?: string;
  },
): Promise<SplitRuleDTO[]> {
  return withActorDbContext(actor, async (tx) => {
    const conditions = [eq(splitRules.profileId, actor.profileId)];
    if (filter?.status) {
      conditions.push(eq(splitRules.status, filter.status));
    }
    if (filter?.destinationType) {
      conditions.push(eq(splitRules.destinationType, filter.destinationType));
    }
    if (filter?.allocationMethod) {
      conditions.push(eq(splitRules.allocationMethod, filter.allocationMethod));
    }

    const [ruleRows, walletRows, benRows, monthlyByRule] = await Promise.all([
      tx
        .select()
        .from(splitRules)
        .where(and(...conditions))
        .orderBy(
          asc(splitRules.priority),
          asc(splitRules.createdAt),
          asc(splitRules.id),
        ),
      tx
        .select({ id: wallets.id, name: wallets.name })
        .from(wallets)
        .where(eq(wallets.profileId, actor.profileId)),
      tx
        .select({ id: beneficiaries.id, accountName: beneficiaries.accountName })
        .from(beneficiaries)
        .where(eq(beneficiaries.profileId, actor.profileId)),
      computeMonthlyAllocatedByRuleInTx(tx, actor.profileId),
    ]);

    const walletNames = new Map(walletRows.map((w) => [w.id, w.name]));
    const benNames = new Map(benRows.map((b) => [b.id, b.accountName]));
    const searchQ = filter?.search?.trim().toLowerCase() ?? '';

    const mapped = ruleRows.map((r) => ({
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
      allocatedThisMonthMinor: monthlyByRule.get(r.id) ?? 0,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));

    if (!searchQ) return mapped;
    return mapped.filter(
      (r) =>
        r.name.toLowerCase().includes(searchQ) ||
        r.destinationName.toLowerCase().includes(searchQ),
    );
  });
}

export async function getSplitRuleDetailWithHistory(
  actor: Actor,
  ruleId: string,
  pagination?: { limit?: number; offset?: number },
): Promise<SplitRuleDetailDTO> {
  const limit = Math.min(Math.max(Math.trunc(pagination?.limit ?? 20), 1), 100);
  const offset = Math.max(Math.trunc(pagination?.offset ?? 0), 0);

  return withActorDbContext(actor, async (tx) => {
    const [ruleRow] = await tx
      .select()
      .from(splitRules)
      .where(
        and(eq(splitRules.id, ruleId), eq(splitRules.profileId, actor.profileId)),
      )
      .limit(1);

    if (!ruleRow) {
      throw new FinanceServiceError(
        'Split rule not found.',
        404,
        'SPLIT_RULE_NOT_FOUND',
      );
    }

    const [walletRow, benRow, monthlyByRule, execRows, payoutRows] =
      await Promise.all([
        ruleRow.walletId
          ? tx
              .select({ name: wallets.name })
              .from(wallets)
              .where(
                and(
                  eq(wallets.id, ruleRow.walletId),
                  eq(wallets.profileId, actor.profileId),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null)
          : Promise.resolve(null),
        ruleRow.beneficiaryId
          ? tx
              .select({ accountName: beneficiaries.accountName })
              .from(beneficiaries)
              .where(
                and(
                  eq(beneficiaries.id, ruleRow.beneficiaryId),
                  eq(beneficiaries.profileId, actor.profileId),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null)
          : Promise.resolve(null),
        computeMonthlyAllocatedByRuleInTx(tx, actor.profileId),
        tx
          .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
          .from(allocationExecutions)
          .where(eq(allocationExecutions.profileId, actor.profileId))
          .orderBy(
            desc(allocationExecutions.executedAt),
            desc(allocationExecutions.createdAt),
          ),
        ruleRow.destinationType === 'beneficiary'
          ? tx
              .select({
                allocationExecutionId: beneficiaryPayouts.allocationExecutionId,
                status: beneficiaryPayouts.status,
                failureReason: beneficiaryPayouts.failureReason,
                beneficiaryId: beneficiaryPayouts.beneficiaryId,
              })
              .from(beneficiaryPayouts)
              .where(
                and(
                  eq(beneficiaryPayouts.profileId, actor.profileId),
                  ruleRow.beneficiaryId
                    ? eq(beneficiaryPayouts.beneficiaryId, ruleRow.beneficiaryId)
                    : sql`false`,
                ),
              )
          : Promise.resolve([]),
      ]);

    const destinationName =
      ruleRow.destinationType === 'wallet'
        ? walletRow?.name ?? 'Wallet'
        : benRow?.accountName ?? 'Beneficiary';

    const failedPayoutByExecId = new Map<string, string | null>();
    for (const p of payoutRows) {
      if (p.status === 'failed' || p.status === 'rejected') {
        failedPayoutByExecId.set(
          p.allocationExecutionId,
          p.failureReason ?? 'External beneficiary payout failed.',
        );
      }
    }

    const allHistory: SplitRuleExecutionHistoryItemDTO[] = [];
    for (const exec of execRows) {
      const snap = exec.snapshotJson;
      const evaluations = snap?.evaluations ?? [];
      const matchingEv = evaluations.find((ev) => ev.ruleId === ruleId);
      if (!matchingEv) continue;

      const failedPayoutReason = failedPayoutByExecId.get(exec.id);
      let outcome: 'allocated' | 'skipped' | 'failed';
      let failureReason: string | null = null;

      if (failedPayoutReason !== undefined) {
        outcome = 'failed';
        failureReason = failedPayoutReason;
      } else if (matchingEv.outcome === 'allocated') {
        outcome = 'allocated';
      } else if (
        exec.status === 'failed' &&
        exec.failureReason &&
        matchingEv.skipReason !== 'RULE_PAUSED' &&
        matchingEv.skipReason !== 'RULE_DRAFT'
      ) {
        outcome = 'failed';
        failureReason = exec.failureReason;
      } else {
        outcome = 'skipped';
      }

      const rawTrigger = (
        snap as { triggerType?: 'automatic' | 'manual' } | null
      )?.triggerType;

      allHistory.push({
        executionId: exec.id,
        inflowId: exec.inflowId,
        inflowProviderRef: exec.inflowProviderRef,
        executedAt: (exec.executedAt ?? exec.createdAt).toISOString(),
        triggerType: rawTrigger === 'automatic' ? 'automatic' : 'manual',
        executionStatus: exec.status,
        outcome,
        skipReason:
          outcome === 'skipped'
            ? ((matchingEv.skipReason as AllocationSkipReason | null) ?? null)
            : null,
        failureReason,
        requestedAmountMinor: Number(matchingEv.requestedAmountMinor),
        allocatedAmountMinor:
          outcome === 'allocated' ? Number(matchingEv.allocatedAmountMinor) : 0,
        currency: exec.currency,
        destinationName: matchingEv.destinationName || destinationName,
        destinationType: matchingEv.destinationType,
      });
    }

    const total = allHistory.length;
    const sliced = allHistory.slice(offset, offset + limit);

    return {
      rule: {
        id: ruleRow.id,
        name: ruleRow.name,
        priority: ruleRow.priority,
        destinationType: ruleRow.destinationType,
        walletId: ruleRow.walletId,
        beneficiaryId: ruleRow.beneficiaryId,
        destinationName,
        allocationMethod: ruleRow.allocationMethod,
        allocationValue: Number(ruleRow.allocationValue),
        status: ruleRow.status,
        allocatedThisMonthMinor: monthlyByRule.get(ruleRow.id) ?? 0,
        createdAt: ruleRow.createdAt.toISOString(),
        updatedAt: ruleRow.updatedAt.toISOString(),
      },
      history: sliced,
      pagination: {
        limit,
        offset,
        total,
        hasMore: offset + sliced.length < total,
      },
    };
  });
}

export async function createSplitRule(
  actor: Actor,
  input: {
    name: string;
    priority: number;
    destinationType: SplitDestinationType;
    walletId?: string | null;
    beneficiaryId?: string | null;
    allocationMethod: AllocationMethod;
    allocationAmountOrPercent: number;
    status?: 'draft' | 'active';
    confirmActivation?: boolean;
  },
): Promise<SplitRuleDTO> {
  assertValidSplitRulePriority(input.priority);

  const allocationValue =
    input.allocationMethod === 'percentage'
      ? Math.round(input.allocationAmountOrPercent * 100) // basis points (e.g. 25% -> 2500)
      : Math.round(input.allocationAmountOrPercent * 100); // minor units kobo

  return withActorDbContext(actor, async (tx) => {
    // Serialize concurrent split-rule mutations for this profile so active percentage
    // rules can never exceed 100% (10,000 basis points) under parallel requests.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`split_rules:${actor.profileId}`}))`,
    );

    const wantsActivation =
      input.status === 'active' || input.confirmActivation === true;

    let finalStatus: SplitRuleStatus = 'draft';
    if (wantsActivation) {
      const eligibility = await evaluateCustomerFinancialEligibilityInTx(
        tx,
        actor.profileId,
      );
      if (!eligibility.isEligible) {
        throw new FinanceServiceError(
          'Complete KYC verification and activate your dedicated salary collection account before activating split rules. Save your rule as a draft instead.',
          403,
          'FINANCIAL_ELIGIBILITY_REQUIRED',
          { blockers: eligibility.blockers },
        );
      }
      if (input.confirmActivation !== true) {
        throw new FinanceServiceError(
          'Review your split rule configuration and explicitly confirm activation (confirmActivation: true), or save as a draft.',
          400,
          'ACTIVATION_CONFIRMATION_REQUIRED',
        );
      }
      finalStatus = 'active';
    }

    let destinationName = '';
    if (input.destinationType === 'wallet') {
      const [w] = await tx
        .select({ id: wallets.id, name: wallets.name })
        .from(wallets)
        .where(
          and(
            eq(wallets.id, input.walletId ?? ''),
            eq(wallets.profileId, actor.profileId),
          ),
        )
        .limit(1);
      if (!w) {
        throw new FinanceServiceError(
          'Selected destination wallet was not found.',
          404,
          'WALLET_NOT_FOUND',
        );
      }
      // PRD v1.2 FR-09 / FR-14: Max one split rule per Wallet
      const [existingForWallet] = await tx
        .select({ id: splitRules.id, name: splitRules.name })
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.walletId, w.id),
          ),
        )
        .limit(1);
      if (existingForWallet) {
        throw new FinanceServiceError(
          `Wallet "${w.name}" already has split rule "${existingForWallet.name}". Each Wallet can have only one split rule — edit or reconfigure the existing rule instead.`,
          409,
          'DESTINATION_ALREADY_HAS_RULE',
          { existingRuleId: existingForWallet.id },
        );
      }
      destinationName = w.name;
    } else {
      const [b] = await tx
        .select()
        .from(beneficiaries)
        .where(
          and(
            eq(beneficiaries.id, input.beneficiaryId ?? ''),
            eq(beneficiaries.profileId, actor.profileId),
          ),
        )
        .limit(1);
      if (!b) {
        throw new FinanceServiceError(
          'Selected destination beneficiary was not found.',
          404,
          'BENEFICIARY_NOT_FOUND',
        );
      }
      // PRD v1.2 FR-12 / FR-14: Max one split rule per Beneficiary
      const [existingForBen] = await tx
        .select({ id: splitRules.id, name: splitRules.name })
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.beneficiaryId, b.id),
          ),
        )
        .limit(1);
      if (existingForBen) {
        throw new FinanceServiceError(
          `Beneficiary "${b.accountName}" already has split rule "${existingForBen.name}". Each Beneficiary can have only one split rule — edit or reconfigure the existing rule instead.`,
          409,
          'DESTINATION_ALREADY_HAS_RULE',
          { existingRuleId: existingForBen.id },
        );
      }
      destinationName = b.accountName;
    }

    if (
      (finalStatus === 'active' || finalStatus === 'draft') &&
      input.allocationMethod === 'percentage'
    ) {
      const existingPctRules = await tx
        .select({ allocationValue: splitRules.allocationValue })
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.allocationMethod, 'percentage'),
            inArray(splitRules.status, ['active', 'draft']),
          ),
        );
      const totalBps =
        existingPctRules.reduce(
          (sum, r) => sum + Number(r.allocationValue),
          0,
        ) + allocationValue;
      if (totalBps > 10_000) {
        throw new FinanceServiceError(
          'Combined active and draft percentage split rules cannot exceed 100%.',
          400,
          'SPLIT_PERCENTAGE_EXCEEDED',
        );
      }
    }

    const [created] = await tx
      .insert(splitRules)
      .values({
        profileId: actor.profileId,
        name: input.name.trim(),
        priority: input.priority,
        destinationType: input.destinationType,
        walletId: input.destinationType === 'wallet' ? input.walletId ?? null : null,
        beneficiaryId:
          input.destinationType === 'beneficiary'
            ? input.beneficiaryId ?? null
            : null,
        allocationMethod: input.allocationMethod,
        allocationValue,
        status: finalStatus,
      })
      .returning();

    return {
      id: created.id,
      name: created.name,
      priority: created.priority,
      destinationType: created.destinationType,
      walletId: created.walletId,
      beneficiaryId: created.beneficiaryId,
      destinationName,
      allocationMethod: created.allocationMethod,
      allocationValue: Number(created.allocationValue),
      status: created.status,
      allocatedThisMonthMinor: 0,
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
    };
  });
}

export async function updateSplitRule(
  actor: Actor,
  ruleId: string,
  input: {
    name?: string;
    priority?: number;
    destinationType?: SplitDestinationType;
    walletId?: string | null;
    beneficiaryId?: string | null;
    allocationMethod?: AllocationMethod;
    allocationAmountOrPercent?: number;
    status?: SplitRuleStatus;
    confirmActivation?: boolean;
  },
): Promise<SplitRuleDTO> {
  if (input.priority !== undefined) {
    assertValidSplitRulePriority(input.priority);
  }

  return withActorDbContext(actor, async (tx) => {
    // Serialize concurrent split-rule mutations for this profile
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`split_rules:${actor.profileId}`}))`,
    );

    const [existing] = await tx
      .select()
      .from(splitRules)
      .where(
        and(eq(splitRules.id, ruleId), eq(splitRules.profileId, actor.profileId)),
      )
      .limit(1);

    if (!existing) {
      throw new FinanceServiceError(
        'Split rule not found.',
        404,
        'SPLIT_RULE_NOT_FOUND',
      );
    }

    // Prevent silent semantic corruption when switching fixed <-> percentage without supplying a new value
    if (
      input.allocationMethod !== undefined &&
      input.allocationMethod !== existing.allocationMethod &&
      input.allocationAmountOrPercent === undefined
    ) {
      throw new FinanceServiceError(
        'Provide an explicit allocationAmountOrPercent when changing allocationMethod.',
        400,
        'ALLOCATION_VALUE_REQUIRED_ON_METHOD_CHANGE',
      );
    }

    const nextMethod = input.allocationMethod ?? existing.allocationMethod;
    const nextStatus = input.status ?? existing.status;
    const nextValue =
      input.allocationAmountOrPercent !== undefined
        ? Math.round(input.allocationAmountOrPercent * 100)
        : Number(existing.allocationValue);

    if (nextMethod === 'percentage' && nextValue > 10_000) {
      throw new FinanceServiceError(
        'Percentage allocation cannot exceed 100%.',
        400,
        'SPLIT_PERCENTAGE_EXCEEDED',
      );
    }

    // Server-side financial eligibility & explicit confirmation guard on activation
    if (nextStatus === 'active' && existing.status !== 'active') {
      const eligibility = await evaluateCustomerFinancialEligibilityInTx(
        tx,
        actor.profileId,
      );
      if (!eligibility.isEligible) {
        throw new FinanceServiceError(
          'Complete KYC verification and activate your dedicated salary collection account before activating split rules.',
          403,
          'FINANCIAL_ELIGIBILITY_REQUIRED',
          { blockers: eligibility.blockers },
        );
      }
      if (existing.status === 'draft' && input.confirmActivation !== true) {
        throw new FinanceServiceError(
          'Review your draft split rule and explicitly confirm activation (confirmActivation: true) before activating it.',
          400,
          'ACTIVATION_CONFIRMATION_REQUIRED',
        );
      }
    }

    // Resolve and validate destination updates
    const nextDestinationType =
      input.destinationType ?? existing.destinationType;
    let nextWalletId: string | null = existing.walletId;
    let nextBeneficiaryId: string | null = existing.beneficiaryId;

    if (
      input.destinationType !== undefined ||
      input.walletId !== undefined ||
      input.beneficiaryId !== undefined
    ) {
      if (nextDestinationType === 'wallet') {
        const candidateWalletId =
          input.walletId !== undefined ? input.walletId : existing.walletId;
        if (!candidateWalletId) {
          throw new FinanceServiceError(
            'Select a destination wallet for this split rule.',
            400,
            'WALLET_REQUIRED',
          );
        }
        const [w] = await tx
          .select({ id: wallets.id })
          .from(wallets)
          .where(
            and(
              eq(wallets.id, candidateWalletId),
              eq(wallets.profileId, actor.profileId),
            ),
          )
          .limit(1);
        if (!w) {
          throw new FinanceServiceError(
            'Selected destination wallet was not found.',
            404,
            'WALLET_NOT_FOUND',
          );
        }
        const [duplicateWalletRule] = await tx
          .select({ id: splitRules.id, name: splitRules.name })
          .from(splitRules)
          .where(
            and(
              eq(splitRules.profileId, actor.profileId),
              eq(splitRules.walletId, candidateWalletId),
              ne(splitRules.id, ruleId),
            ),
          )
          .limit(1);
        if (duplicateWalletRule) {
          throw new FinanceServiceError(
            `This wallet already has split rule "${duplicateWalletRule.name}". Each Wallet can have only one split rule.`,
            409,
            'DESTINATION_ALREADY_HAS_RULE',
            { existingRuleId: duplicateWalletRule.id },
          );
        }
        nextWalletId = candidateWalletId;
        nextBeneficiaryId = null;
      } else {
        const candidateBenId =
          input.beneficiaryId !== undefined
            ? input.beneficiaryId
            : existing.beneficiaryId;
        if (!candidateBenId) {
          throw new FinanceServiceError(
            'Select a destination beneficiary for this split rule.',
            400,
            'BENEFICIARY_REQUIRED',
          );
        }
        const [b] = await tx
          .select({ id: beneficiaries.id })
          .from(beneficiaries)
          .where(
            and(
              eq(beneficiaries.id, candidateBenId),
              eq(beneficiaries.profileId, actor.profileId),
            ),
          )
          .limit(1);
        if (!b) {
          throw new FinanceServiceError(
            'Selected destination beneficiary was not found.',
            404,
            'BENEFICIARY_NOT_FOUND',
          );
        }
        const [duplicateBenRule] = await tx
          .select({ id: splitRules.id, name: splitRules.name })
          .from(splitRules)
          .where(
            and(
              eq(splitRules.profileId, actor.profileId),
              eq(splitRules.beneficiaryId, candidateBenId),
              ne(splitRules.id, ruleId),
            ),
          )
          .limit(1);
        if (duplicateBenRule) {
          throw new FinanceServiceError(
            `This beneficiary already has split rule "${duplicateBenRule.name}". Each Beneficiary can have only one split rule.`,
            409,
            'DESTINATION_ALREADY_HAS_RULE',
            { existingRuleId: duplicateBenRule.id },
          );
        }
        nextBeneficiaryId = candidateBenId;
        nextWalletId = null;
      }
    }

    if (
      nextMethod === 'percentage' &&
      (nextStatus === 'active' || nextStatus === 'draft')
    ) {
      const otherRules = await tx
        .select({ id: splitRules.id, allocationValue: splitRules.allocationValue })
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.allocationMethod, 'percentage'),
            inArray(splitRules.status, ['active', 'draft']),
          ),
        );
      const totalBps =
        otherRules
          .filter((r) => r.id !== ruleId)
          .reduce((sum, r) => sum + Number(r.allocationValue), 0) + nextValue;
      if (totalBps > 10_000) {
        throw new FinanceServiceError(
          'Combined active and draft percentage split rules cannot exceed 100%.',
          400,
          'SPLIT_PERCENTAGE_EXCEEDED',
        );
      }
    }

    const [updated] = await tx
      .update(splitRules)
      .set({
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        destinationType: nextDestinationType,
        walletId: nextWalletId,
        beneficiaryId: nextBeneficiaryId,
        allocationMethod: nextMethod,
        allocationValue: nextValue,
        status: nextStatus,
        updatedAt: new Date(),
      })
      .where(
        and(eq(splitRules.id, ruleId), eq(splitRules.profileId, actor.profileId)),
      )
      .returning();

    let destinationName = 'Destination';
    if (updated.destinationType === 'wallet' && updated.walletId) {
      const [w] = await tx
        .select({ name: wallets.name })
        .from(wallets)
        .where(eq(wallets.id, updated.walletId))
        .limit(1);
      destinationName = w?.name ?? 'Wallet';
    } else if (updated.beneficiaryId) {
      const [b] = await tx
        .select({ accountName: beneficiaries.accountName })
        .from(beneficiaries)
        .where(eq(beneficiaries.id, updated.beneficiaryId))
        .limit(1);
      destinationName = b?.accountName ?? 'Beneficiary';
    }

    const monthlyByRule = await computeMonthlyAllocatedByRuleInTx(
      tx,
      actor.profileId,
    );

    return {
      id: updated.id,
      name: updated.name,
      priority: updated.priority,
      destinationType: updated.destinationType,
      walletId: updated.walletId,
      beneficiaryId: updated.beneficiaryId,
      destinationName,
      allocationMethod: updated.allocationMethod,
      allocationValue: Number(updated.allocationValue),
      status: updated.status,
      allocatedThisMonthMinor: monthlyByRule.get(updated.id) ?? 0,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    };
  });
}

export async function activateSplitRule(
  actor: Actor,
  ruleId: string,
  input: { confirmActivation: boolean },
): Promise<SplitRuleDTO> {
  if (input.confirmActivation !== true) {
    throw new FinanceServiceError(
      'You must review and explicitly confirm activation before enabling this split rule.',
      400,
      'ACTIVATION_CONFIRMATION_REQUIRED',
    );
  }

  return updateSplitRule(actor, ruleId, {
    status: 'active',
    confirmActivation: true,
  });
}

export async function deleteSplitRule(
  actor: Actor,
  ruleId: string,
): Promise<void> {
  await withActorDbContext(actor, async (tx) => {
    const deleted = await tx
      .delete(splitRules)
      .where(
        and(eq(splitRules.id, ruleId), eq(splitRules.profileId, actor.profileId)),
      )
      .returning({ id: splitRules.id });

    if (deleted.length === 0) {
      throw new FinanceServiceError(
        'Split rule not found.',
        404,
        'SPLIT_RULE_NOT_FOUND',
      );
    }
  });
}

// ============================================================================
// Transactions & Statement Export (Figma p32, p34)
// ============================================================================

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export interface TransactionPaginationResult {
  items: LedgerTransactionDTO[];
  pagination: {
    limit: number;
    offset: number;
    totalCount: number;
    hasMore: boolean;
  };
}

export async function listTransactionsPaginated(
  actor: Actor,
  filter?: {
    destinationType?: CustomerDestinationType;
    status?: TransactionStatus;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
    limit?: number;
    offset?: number;
  },
): Promise<TransactionPaginationResult> {
  const limit = Math.min(Math.max(Math.trunc(filter?.limit ?? 100), 1), 500);
  const offset = Math.max(Math.trunc(filter?.offset ?? 0), 0);

  const conditions = [
    eq(ledgerTransactions.profileId, actor.profileId),
    eq(ledgerTransactions.ownerScope, 'customer'),
  ];

  if (filter?.destinationType) {
    if (filter.destinationType === 'beneficiary') {
      conditions.push(
        inArray(ledgerTransactions.destinationType, [
          'beneficiary',
          'beneficiary_reserve',
        ]),
      );
    } else {
      conditions.push(
        eq(ledgerTransactions.destinationType, filter.destinationType),
      );
    }
  }

  if (filter?.status) {
    conditions.push(eq(ledgerTransactions.status, filter.status));
  }

  if (filter?.dateFrom) {
    const parsedFrom = new Date(filter.dateFrom);
    if (!Number.isNaN(parsedFrom.getTime())) {
      conditions.push(gte(ledgerTransactions.occurredAt, parsedFrom));
    }
  }

  if (filter?.dateTo) {
    const rawTo = filter.dateTo.trim();
    const parsedTo = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
      ? new Date(`${rawTo}T23:59:59.999Z`)
      : new Date(rawTo);
    if (!Number.isNaN(parsedTo.getTime())) {
      conditions.push(lte(ledgerTransactions.occurredAt, parsedTo));
    }
  }

  const trimmedSearch = filter?.search?.trim();
  if (trimmedSearch) {
    const pattern = `%${escapeLikePattern(trimmedSearch)}%`;
    const searchCond = or(
      ilike(ledgerTransactions.reference, pattern),
      ilike(ledgerTransactions.destinationLabel, pattern),
      ilike(ledgerTransactions.category, pattern),
      ilike(ledgerTransactions.narration, pattern),
    );
    if (searchCond) {
      conditions.push(searchCond);
    }
  }

  const whereClause = and(...conditions);

  return withActorDbContext(actor, async (tx) => {
    const [rows, countResult] = await Promise.all([
      tx
        .select()
        .from(ledgerTransactions)
        .where(whereClause)
        .orderBy(desc(ledgerTransactions.occurredAt), desc(ledgerTransactions.id))
        .limit(limit)
        .offset(offset),
      tx
        .select({ count: sql<number>`count(*)::int` })
        .from(ledgerTransactions)
        .where(whereClause),
    ]);

    const totalCount = Number(countResult[0]?.count ?? 0);
    return {
      items: rows.map(mapTransactionRow),
      pagination: {
        limit,
        offset,
        totalCount,
        hasMore: offset + rows.length < totalCount,
      },
    };
  });
}

export async function listTransactions(
  actor: Actor,
  filter?: {
    destinationType?: CustomerDestinationType;
    status?: TransactionStatus;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
    limit?: number;
    offset?: number;
  },
): Promise<LedgerTransactionDTO[]> {
  const result = await listTransactionsPaginated(actor, filter);
  return result.items;
}

export async function getTransactionById(
  actor: Actor,
  transactionId: string,
): Promise<LedgerTransactionDTO> {
  return withActorDbContext(actor, async (tx) => {
    const [row] = await tx
      .select()
      .from(ledgerTransactions)
      .where(
        and(
          eq(ledgerTransactions.id, transactionId),
          eq(ledgerTransactions.profileId, actor.profileId),
          eq(ledgerTransactions.ownerScope, 'customer'),
        ),
      )
      .limit(1);

    if (!row) {
      throw new FinanceServiceError(
        'Transaction not found.',
        404,
        'TRANSACTION_NOT_FOUND',
      );
    }

    const base = mapTransactionRow(row);

    const [siblingLegs, [salaryAccountRow], [inflowRow], [execRow], [payoutRow]] =
      await Promise.all([
        tx
          .select()
          .from(ledgerTransactions)
          .where(
            and(
              eq(ledgerTransactions.journalGroupId, row.journalGroupId),
              eq(ledgerTransactions.profileId, actor.profileId),
              eq(ledgerTransactions.ownerScope, 'customer'),
            ),
          ),
        tx
          .select({
            bankName: salaryCollectionAccounts.bankName,
            accountNumber: salaryCollectionAccounts.accountNumber,
          })
          .from(salaryCollectionAccounts)
          .where(eq(salaryCollectionAccounts.profileId, actor.profileId))
          .limit(1),
        row.inflowId
          ? tx
              .select({
                providerTransactionRef: salaryInflows.providerTransactionRef,
                grossAmountMinor: salaryInflows.grossAmountMinor,
                providerFeeMinor: salaryInflows.providerFeeMinor,
                payerName: salaryInflows.payerName,
                payerBankName: salaryInflows.payerBankName,
              })
              .from(salaryInflows)
              .where(
                and(
                  eq(salaryInflows.id, row.inflowId),
                  eq(salaryInflows.profileId, actor.profileId),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
        row.allocationExecutionId
          ? tx
              .select({
                id: allocationExecutions.id,
                inflowProviderRef: allocationExecutions.inflowProviderRef,
                snapshotJson: allocationExecutions.snapshotJson,
              })
              .from(allocationExecutions)
              .where(
                and(
                  eq(allocationExecutions.id, row.allocationExecutionId),
                  eq(allocationExecutions.profileId, actor.profileId),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
        row.entryType === 'beneficiary_payout'
          ? tx
              .select({
                providerFeeMinor: beneficiaryPayouts.providerFeeMinor,
                providerReference: beneficiaryPayouts.providerReference,
              })
              .from(beneficiaryPayouts)
              .where(
                and(
                  eq(beneficiaryPayouts.profileId, actor.profileId),
                  eq(
                    beneficiaryPayouts.settlementJournalGroupId,
                    row.journalGroupId,
                  ),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
      ]);

    const salaryAcctDisplay = salaryAccountRow
      ? salaryAccountRow.bankName && salaryAccountRow.accountNumber
        ? `${salaryAccountRow.bankName} · ${maskIdentityNumber(salaryAccountRow.accountNumber)}`
        : salaryAccountRow.bankName || 'PaySplit Salary Collection Account'
      : 'PaySplit Salary Collection Account';

    let sourceAccountLabel: string | null = null;
    let feeMinor: number | null = null;
    let grossAmountMinor: number | null = null;
    let splitRuleId: string | null = null;
    let splitRuleName: string | null = null;
    let allocationExecutionRef: string | null = execRow?.id ?? null;
    let inflowReference: string | null =
      inflowRow?.providerTransactionRef ?? execRow?.inflowProviderRef ?? null;
    let resolvedProviderRef: string | null =
      row.providerReference ??
      payoutRow?.providerReference ??
      inflowRow?.providerTransactionRef ??
      null;

    if (row.entryType === 'salary_inflow') {
      if (inflowRow?.payerName) {
        sourceAccountLabel = inflowRow.payerBankName
          ? `${inflowRow.payerName} (${inflowRow.payerBankName})`
          : inflowRow.payerName;
      }
      if (inflowRow) {
        feeMinor = Number(inflowRow.providerFeeMinor ?? 0);
        grossAmountMinor = Number(inflowRow.grossAmountMinor ?? row.amountMinor);
      }
    } else if (row.entryType === 'internal_transfer') {
      const debitLeg = siblingLegs.find((l) => l.direction === 'debit');
      sourceAccountLabel = debitLeg ? debitLeg.destinationLabel : null;
      feeMinor = 0;
    } else if (
      row.entryType === 'wallet_allocation' ||
      row.entryType === 'beneficiary_reservation' ||
      row.entryType === 'salary_allocation'
    ) {
      sourceAccountLabel = salaryAcctDisplay;
      feeMinor = 0;
      const evaluations = execRow?.snapshotJson?.evaluations ?? [];
      const matchingEv =
        evaluations.find(
          (ev) =>
            ev.outcome === 'allocated' &&
            ((row.destinationType === 'wallet' &&
              ev.destinationType === 'wallet' &&
              ev.destinationId === row.destinationId) ||
              ((row.destinationType === 'beneficiary_reserve' ||
                row.destinationType === 'beneficiary') &&
                ev.destinationType === 'beneficiary' &&
                ev.destinationId === row.destinationId)),
        ) ??
        evaluations.find(
          (ev) =>
            ev.outcome === 'allocated' &&
            Number(ev.allocatedAmountMinor) === Number(row.amountMinor),
        );
      if (matchingEv) {
        splitRuleId = matchingEv.ruleId;
        splitRuleName = matchingEv.ruleName;
      }
    } else if (row.entryType === 'beneficiary_payout') {
      sourceAccountLabel = 'Beneficiary Reserve';
      if (payoutRow) {
        feeMinor = Number(payoutRow.providerFeeMinor ?? 0);
      }
    } else {
      const debitLeg = siblingLegs.find(
        (l) => l.id !== row.id && l.direction === 'debit',
      );
      sourceAccountLabel = debitLeg?.destinationLabel ?? null;
    }

    return {
      ...base,
      providerReference: resolvedProviderRef,
      feeMinor,
      grossAmountMinor,
      sourceAccountLabel,
      splitRuleId,
      splitRuleName,
      allocationExecutionRef,
      inflowReference,
    };
  });
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const raw = value == null ? '' : String(value);
  // Prevent CSV formula injection in spreadsheet software
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function exportTransactionsCsv(
  actor: Actor,
  filter?: {
    destinationType?: CustomerDestinationType;
    status?: TransactionStatus;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
  },
): Promise<string> {
  const transactions = await listTransactions(actor, {
    ...filter,
    limit: 500,
    offset: 0,
  });
  const header = [
    'Reference',
    'Date (UTC)',
    'Direction',
    'Category',
    'Destination Type',
    'Destination',
    'Status',
    'Amount (NGN)',
    'Currency',
    'Narration',
  ].join(',');

  const lines = transactions.map((t) =>
    [
      escapeCsvCell(t.reference),
      escapeCsvCell(t.occurredAt),
      escapeCsvCell(t.direction),
      escapeCsvCell(t.category),
      escapeCsvCell(t.destinationType),
      escapeCsvCell(t.destinationLabel),
      escapeCsvCell(t.status),
      escapeCsvCell((t.amountMinor / 100).toFixed(2)),
      escapeCsvCell(t.currency),
      escapeCsvCell(t.narration ?? ''),
    ].join(','),
  );

  return [header, ...lines].join('\n');
}

// ============================================================================
// Dashboard Summary & Customer Analytics (Figma p27, p43, p45)
// ============================================================================

export async function getCustomerDashboardSummary(
  actor: Actor,
): Promise<CustomerDashboardSummaryDTO> {
  const context = await getAuthenticatedContextByProfileId(
    actor.profileId,
    actor,
  );
  if (!context) {
    throw new FinanceServiceError('Profile not found.', 404, 'PROFILE_NOT_FOUND');
  }

  const [
    balances,
    salaryProfile,
    walletList,
    benRows,
    ruleRows,
    txRows,
    inflowRows,
    executionRows,
    reservationRows,
  ] = await Promise.all([
    computeAccountScopedBalances(actor, actor.profileId),
    getSalaryProfile(actor),
    listWallets(actor),
    withActorDbContext(actor, (tx) =>
      tx
        .select({
          id: beneficiaries.id,
          accountName: beneficiaries.accountName,
          bankName: beneficiaries.bankName,
          status: beneficiaries.status,
        })
        .from(beneficiaries)
        .where(eq(beneficiaries.profileId, actor.profileId)),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(splitRules)
        .where(eq(splitRules.profileId, actor.profileId)),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select()
        .from(ledgerTransactions)
        .where(
          and(
            eq(ledgerTransactions.profileId, actor.profileId),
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
        .where(eq(salaryInflows.profileId, actor.profileId))
        .orderBy(desc(salaryInflows.createdAt))
        .limit(20),
    ),
    withActorDbContext(actor, (tx) =>
      tx
        .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
        .from(allocationExecutions)
        .where(eq(allocationExecutions.profileId, actor.profileId))
        .orderBy(desc(allocationExecutions.createdAt))
        .limit(20),
    ),
    withActorDbContext(actor, (tx) =>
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
        .limit(30),
    ),
  ]);

  const activeWallets = walletList.filter((w) => w.status === 'active');
  const totalInWalletsMinor = activeWallets.reduce(
    (sum, w) => sum + w.balanceMinor,
    0,
  );
  const activeRules = ruleRows.filter((r) => r.status === 'active');

  // Canonical Batch 3A allocation engine using ONLY expectedMonthlySalaryMinor
  // (never falls back to confirmed salary_account balance).
  const estimatedPlan = buildEstimatedSplitPlan({
    expectedMonthlySalaryMinor: salaryProfile.expectedMonthlySalaryMinor,
    ruleRows,
    walletList,
    beneficiaryRows: benRows,
  });
  const cashFlowSeries = buildSixMonthCashFlowSeries(txRows);

  const execByInflowId = new Map(executionRows.map((e) => [e.inflowId, e]));
  const eligibleConfirmedInflows = inflowRows
    .filter((inf) => inf.status === 'confirmed')
    .map((inf) => {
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
        executionStatus: (exec ? exec.status : 'unallocated') as
          | 'unallocated'
          | 'processing'
          | 'completed'
          | 'failed',
        executionId: exec?.id ?? null,
        executedAt: exec?.executedAt ? exec.executedAt.toISOString() : null,
      };
    });

  let fundStatus: 'available' | 'awaiting_deposit' | 'unavailable' =
    'unavailable';
  if (context.salaryAccount.status === 'active') {
    fundStatus =
      balances.totalCustomerHoldingsMinor > 0
        ? 'available'
        : 'awaiting_deposit';
  }

  const providerCfg = getSalaryCollectionProvider().getConfigurationStatus();

  return {
    confirmedBalanceMinor: balances.confirmedBalanceMinor,
    spendableBalanceMinor: balances.spendableBalanceMinor,
    reservedBeneficiaryBalanceMinor: balances.reservedBeneficiaryBalanceMinor,
    totalCustomerFundsMinor: balances.totalCustomerHoldingsMinor,
    totalConfirmedInflowsMinor: balances.totalConfirmedInflowsMinor,
    totalInWalletsMinor,
    plannedMonthlyAllocationMinor: estimatedPlan.plannedMonthlyAllocationMinor,
    plannedSpendRemainderMinor: estimatedPlan.plannedSpendRemainderMinor,
    plannedWalletAllocationMinor: estimatedPlan.plannedWalletAllocationMinor,
    plannedBeneficiaryPayoutMinor: estimatedPlan.plannedBeneficiaryPayoutMinor,
    plannedAllocationIsEstimate: estimatedPlan.plannedAllocationIsEstimate,
    plannedAllocationBasis: estimatedPlan.plannedAllocationBasis,
    plannedAllocationOvercommitted: estimatedPlan.plannedAllocationOvercommitted,
    plannedAllocationOvercommitmentMinor:
      estimatedPlan.plannedAllocationOvercommitmentMinor,
    expectedMonthlySalaryMinor: salaryProfile.expectedMonthlySalaryMinor,
    expectedNextSplitDate: computeNextPaydayIso(salaryProfile.paydayDayOfMonth),
    fundStatus,
    salaryAccount: context.salaryAccount,
    salaryProfile,
    cashFlowSeries,
    partitionSlices: estimatedPlan.partitionSlices,
    recentTransactions: txRows.slice(0, 8).map(mapTransactionRow),
    wallets: activeWallets,
    pendingBeneficiaryReservations: reservationRows.map(
      mapBeneficiaryReservationRow,
    ),
    eligibleConfirmedInflows,
    recentExecutions: executionRows.slice(0, 10).map(mapExecutionSummaryRow),
    activeSplitRulesCount: activeRules.length,
    savedBeneficiariesCount: benRows.length,
    providerStatus: {
      name: providerCfg.providerName,
      configured: providerCfg.configured,
      environment: providerCfg.environment,
    },
  };
}

const ANALYTICS_BREAKDOWN_PALETTE = [
  '#2563EB',
  '#0D9488',
  '#7C3AED',
  '#D97706',
  '#DC2626',
  '#0891B2',
  '#4F46E5',
  '#059669',
];

function resolveAnalyticsWindow(params?: {
  period?: AnalyticsPeriod;
  dateFrom?: string;
  dateTo?: string;
}): { period: AnalyticsPeriod; startDate: Date; endDate: Date } {
  const now = new Date();
  const period: AnalyticsPeriod = params?.period ?? '6m';

  if (period === 'custom') {
    const rawFrom = params?.dateFrom?.trim();
    const rawTo = params?.dateTo?.trim();
    if (!rawFrom || !rawTo) {
      throw new FinanceServiceError(
        'Both dateFrom and dateTo are required for a custom analytics date range.',
        400,
        'INVALID_DATE_RANGE',
      );
    }
    const startDate = /^\d{4}-\d{2}-\d{2}$/.test(rawFrom)
      ? new Date(`${rawFrom}T00:00:00.000Z`)
      : new Date(rawFrom);
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
      ? new Date(`${rawTo}T23:59:59.999Z`)
      : new Date(rawTo);

    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      throw new FinanceServiceError(
        'Provide valid ISO dates for custom analytics filtering.',
        400,
        'INVALID_DATE_RANGE',
      );
    }
    if (startDate.getTime() > endDate.getTime()) {
      throw new FinanceServiceError(
        'Start date cannot be after end date.',
        400,
        'INVALID_DATE_RANGE',
      );
    }
    return { period: 'custom', startDate, endDate };
  }

  const monthsCount = period === '3m' ? 3 : period === '12m' ? 12 : 6;
  const startDate = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth() - (monthsCount - 1),
      1,
      0,
      0,
      0,
      0,
    ),
  );
  return { period, startDate, endDate: now };
}

export async function getCustomerAnalytics(
  actor: Actor,
  params?: {
    period?: AnalyticsPeriod;
    dateFrom?: string;
    dateTo?: string;
  },
): Promise<CustomerAnalyticsDTO> {
  const { period, startDate, endDate } = resolveAnalyticsWindow(params);

  const [salaryProfile, walletList, benRows, ruleRows, txRows, execRows] =
    await Promise.all([
      getSalaryProfile(actor),
      listWallets(actor),
      withActorDbContext(actor, (tx) =>
        tx
          .select({
            id: beneficiaries.id,
            accountName: beneficiaries.accountName,
            bankName: beneficiaries.bankName,
            category: beneficiaries.category,
            status: beneficiaries.status,
          })
          .from(beneficiaries)
          .where(eq(beneficiaries.profileId, actor.profileId)),
      ),
      withActorDbContext(actor, (tx) =>
        tx
          .select()
          .from(splitRules)
          .where(eq(splitRules.profileId, actor.profileId)),
      ),
      withActorDbContext(actor, (tx) =>
        tx
          .select()
          .from(ledgerTransactions)
          .where(
            and(
              eq(ledgerTransactions.profileId, actor.profileId),
              eq(ledgerTransactions.ownerScope, 'customer'),
              gte(ledgerTransactions.occurredAt, startDate),
              lte(ledgerTransactions.occurredAt, endDate),
            ),
          )
          .orderBy(desc(ledgerTransactions.occurredAt))
          .limit(1000),
      ),
      withActorDbContext(actor, (tx) =>
        tx
          .select(ALLOCATION_EXECUTION_CORE_COLUMNS)
          .from(allocationExecutions)
          .where(
            and(
              eq(allocationExecutions.profileId, actor.profileId),
              gte(allocationExecutions.createdAt, startDate),
              lte(allocationExecutions.createdAt, endDate),
            ),
          )
          .orderBy(desc(allocationExecutions.createdAt))
          .limit(500),
      ),
    ]);

  // Confirmed inflows strictly within the selected period
  const totalConfirmedInflowMinor = txRows
    .filter(
      (t) =>
        t.status === 'confirmed' &&
        t.direction === 'credit' &&
        t.destinationType === 'salary_account' &&
        t.entryType === 'salary_inflow',
    )
    .reduce((sum, t) => sum + Number(t.amountMinor), 0);

  // Confirmed historical disbursement legs (credit into wallets or beneficiary reserves,
  // avoiding double-counting opposite debit/credit legs of the same double-entry journal)
  const confirmedDisbursementRows = txRows.filter(
    (t) =>
      t.status === 'confirmed' &&
      t.direction === 'credit' &&
      (t.entryType === 'wallet_allocation' ||
        t.entryType === 'beneficiary_reservation' ||
        t.entryType === 'salary_allocation'),
  );

  const totalFundsDistributedMinor = confirmedDisbursementRows.reduce(
    (sum, t) => sum + Number(t.amountMinor),
    0,
  );

  // Rule execution success rate from actual allocation executions in the selected period
  let applicableRulesEvaluated = 0;
  let allocatedRulesEvaluated = 0;
  for (const exec of execRows) {
    const evaluations = exec.snapshotJson?.evaluations ?? [];
    for (const ev of evaluations) {
      if (ev.skipReason === 'RULE_PAUSED' || ev.skipReason === 'RULE_DRAFT') {
        continue;
      }
      applicableRulesEvaluated += 1;
      if (ev.outcome === 'allocated') {
        allocatedRulesEvaluated += 1;
      }
    }
  }
  const ruleExecutionSuccessRate =
    applicableRulesEvaluated > 0
      ? Math.round((allocatedRulesEvaluated / applicableRulesEvaluated) * 100)
      : null;

  const targetedWallets = walletList.filter(
    (w) => w.status === 'active' && w.targetAmountMinor && w.targetAmountMinor > 0,
  );
  const totalTarget = targetedWallets.reduce(
    (sum, w) => sum + (w.targetAmountMinor ?? 0),
    0,
  );
  const totalWalletBal = targetedWallets.reduce(
    (sum, w) => sum + w.balanceMinor,
    0,
  );
  const monthlyTargetAttainmentRate =
    totalTarget > 0
      ? Math.min(100, Math.round((totalWalletBal / totalTarget) * 100))
      : null;

  // Actual Historical Disbursement Breakdown (by wallet, by beneficiary, by category)
  const walletMap = new Map(walletList.map((w) => [w.id, w]));
  const benMap = new Map(benRows.map((b) => [b.id, b]));

  const walletAgg = new Map<
    string,
    { label: string; category: string; amountMinor: number; count: number; color: string }
  >();
  const benAgg = new Map<
    string,
    { label: string; category: string; amountMinor: number; count: number; color: string }
  >();
  const catAgg = new Map<
    string,
    { label: string; amountMinor: number; count: number }
  >();

  let benPaletteIdx = 0;
  for (const row of confirmedDisbursementRows) {
    const amt = Number(row.amountMinor);
    if (row.destinationType === 'wallet') {
      const key = row.destinationId ?? row.destinationLabel;
      const w = row.destinationId ? walletMap.get(row.destinationId) : undefined;
      const category = w?.category ?? row.category ?? 'Wallet';
      const existing = walletAgg.get(key);
      if (existing) {
        existing.amountMinor += amt;
        existing.count += 1;
      } else {
        walletAgg.set(key, {
          label: w?.name ?? row.destinationLabel,
          category,
          amountMinor: amt,
          count: 1,
          color: w?.accentColor ?? '#2563EB',
        });
      }
      const catEntry = catAgg.get(category);
      if (catEntry) {
        catEntry.amountMinor += amt;
        catEntry.count += 1;
      } else {
        catAgg.set(category, { label: category, amountMinor: amt, count: 1 });
      }
    } else if (
      row.destinationType === 'beneficiary_reserve' ||
      row.destinationType === 'beneficiary'
    ) {
      const key = row.destinationId ?? row.destinationLabel;
      const b = row.destinationId ? benMap.get(row.destinationId) : undefined;
      const category = b?.category ?? row.category ?? 'Beneficiary';
      const existing = benAgg.get(key);
      if (existing) {
        existing.amountMinor += amt;
        existing.count += 1;
      } else {
        benAgg.set(key, {
          label: b?.accountName ?? row.destinationLabel,
          category,
          amountMinor: amt,
          count: 1,
          color:
            ANALYTICS_BREAKDOWN_PALETTE[
              (benPaletteIdx++ + 1) % ANALYTICS_BREAKDOWN_PALETTE.length
            ]!,
        });
      }
      const catEntry = catAgg.get(category);
      if (catEntry) {
        catEntry.amountMinor += amt;
        catEntry.count += 1;
      } else {
        catAgg.set(category, { label: category, amountMinor: amt, count: 1 });
      }
    }
  }

  const pctOfTotal = (amount: number) =>
    totalFundsDistributedMinor > 0
      ? Math.round((amount / totalFundsDistributedMinor) * 100)
      : 0;

  const byWallet: AnalyticsBreakdownItemDTO[] = Array.from(walletAgg.entries())
    .map(([id, item]) => ({
      id,
      label: item.label,
      type: 'wallet' as const,
      category: item.category,
      amountMinor: item.amountMinor,
      transactionCount: item.count,
      percentage: pctOfTotal(item.amountMinor),
      color: item.color,
    }))
    .sort((a, b) => b.amountMinor - a.amountMinor);

  const byBeneficiary: AnalyticsBreakdownItemDTO[] = Array.from(
    benAgg.entries(),
  )
    .map(([id, item]) => ({
      id,
      label: item.label,
      type: 'beneficiary' as const,
      category: item.category,
      amountMinor: item.amountMinor,
      transactionCount: item.count,
      percentage: pctOfTotal(item.amountMinor),
      color: item.color,
    }))
    .sort((a, b) => b.amountMinor - a.amountMinor);

  const byCategory: AnalyticsBreakdownItemDTO[] = Array.from(catAgg.entries())
    .sort((a, b) => b[1].amountMinor - a[1].amountMinor)
    .map(([id, item], idx) => ({
      id,
      label: item.label,
      type: 'category' as const,
      category: item.label,
      amountMinor: item.amountMinor,
      transactionCount: item.count,
      percentage: pctOfTotal(item.amountMinor),
      color: ANALYTICS_BREAKDOWN_PALETTE[idx % ANALYTICS_BREAKDOWN_PALETTE.length]!,
    }));

  const estimatedPlan = buildEstimatedSplitPlan({
    expectedMonthlySalaryMinor: salaryProfile.expectedMonthlySalaryMinor,
    ruleRows,
    walletList,
    beneficiaryRows: benRows,
  });

  return {
    period,
    dateFrom: startDate.toISOString().slice(0, 10),
    dateTo: endDate.toISOString().slice(0, 10),
    totalConfirmedInflowMinor,
    totalFundsDistributedMinor,
    ruleExecutionSuccessRate,
    monthlyTargetAttainmentRate,
    plannedAllocationIsEstimate: estimatedPlan.plannedAllocationIsEstimate,
    cashFlowSeries: buildCashFlowSeriesForRange(txRows, startDate, endDate),
    partitionSlices: estimatedPlan.partitionSlices,
    historicalDisbursements: {
      totalMinor: totalFundsDistributedMinor,
      transactionCount: confirmedDisbursementRows.length,
      byWallet,
      byBeneficiary,
      byCategory,
    },
  };
}

export async function listInflowsForCustomer(actor: Actor) {
  return withActorDbContext(actor, (tx) =>
    tx
      .select()
      .from(salaryInflows)
      .where(eq(salaryInflows.profileId, actor.profileId))
      .orderBy(desc(salaryInflows.createdAt))
      .limit(50),
  );
}
