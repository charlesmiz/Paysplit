import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import { withActorDbContext, withSystemAuthDbContext } from '../../db/index.ts';
import {
  allocationExecutions,
  beneficiaries,
  beneficiaryReservations,
  ledgerTransactions,
  salaryInflows,
  salaryProfiles,
  splitRules,
  wallets,
} from '../../db/schema.ts';
import { maskIdentityNumber } from '../../lib/security/redaction.ts';
import type {
  AllocationMethod,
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
  SplitRuleDTO,
  UserRole,
  WalletDetailDTO,
  WalletDTO,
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
import { computeAccountScopedBalances } from './ledger.service.ts';
import { getAuthenticatedContextByProfileId } from '../users/users.service.ts';

export class FinanceServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'FinanceServiceError';
  }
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
  row: typeof wallets.$inferSelect,
  linkedRulesCount = 0,
): WalletDTO {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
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

function buildSixMonthCashFlowSeries(
  txRows: Array<typeof ledgerTransactions.$inferSelect>,
): CashFlowMonthPointDTO[] {
  const now = new Date();
  const months: CashFlowMonthPointDTO[] = [];
  const byKey = new Map<string, CashFlowMonthPointDTO>();

  for (let offset = 5; offset >= 0; offset -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString('en-NG', {
      month: 'short',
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
  }

  for (const row of txRows) {
    if (row.status !== 'confirmed') continue;
    if (row.ownerScope !== 'customer') continue;
    const d = row.occurredAt;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const bucket = byKey.get(key);
    if (!bucket) continue;
    if (row.direction === 'credit' && row.destinationType === 'salary_account') {
      bucket.confirmedInflowMinor += Number(row.amountMinor);
    } else if (row.direction === 'debit') {
      bucket.allocatedOutflowMinor += Number(row.amountMinor);
    }
  }

  return months;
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
    const [walletRows, ruleRows] = await Promise.all([
      tx
        .select()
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
    const [wallet] = await tx
      .select()
      .from(wallets)
      .where(
        and(eq(wallets.id, walletId), eq(wallets.profileId, actor.profileId)),
      )
      .limit(1);

    if (!wallet) {
      throw new FinanceServiceError('Wallet not found.', 404, 'WALLET_NOT_FOUND');
    }

    const [rulesRows, txRows] = await Promise.all([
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
      allocatedThisMonthMinor: 0,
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

export async function createWallet(
  actor: Actor,
  input: {
    name: string;
    category: string;
    targetAmountNgn?: number | null;
    accentColor: string;
  },
): Promise<WalletDTO> {
  const [created] = await withActorDbContext(actor, (tx) =>
    tx
      .insert(wallets)
      .values({
        profileId: actor.profileId,
        name: input.name.trim(),
        category: input.category.trim(),
        targetAmountMinor:
          input.targetAmountNgn != null
            ? Math.round(input.targetAmountNgn * 100)
            : null,
        accentColor: input.accentColor,
        balanceMinor: 0,
        status: 'active',
      })
      .returning(),
  );

  return mapWalletRow(created, 0);
}

export async function updateWallet(
  actor: Actor,
  walletId: string,
  input: {
    name?: string;
    category?: string;
    targetAmountNgn?: number | null;
    accentColor?: string;
    status?: 'active' | 'archived';
  },
): Promise<WalletDTO> {
  // 1. Verify wallet ownership under customer RLS first.
  const { existing, linkedRulesCount } = await withActorDbContext(
    actor,
    async (tx) => {
      const [row] = await tx
        .select()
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
    const [row] = await tx
      .update(wallets)
      .set({
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.category !== undefined
          ? { category: input.category.trim() }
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
      })
      .where(
        and(eq(wallets.id, existing.id), eq(wallets.profileId, actor.profileId)),
      )
      .returning();

    if (!row) {
      throw new FinanceServiceError('Wallet not found.', 404, 'WALLET_NOT_FOUND');
    }
    return row;
  });

  return mapWalletRow(updated, linkedRulesCount);
}

export async function deleteWallet(actor: Actor, walletId: string): Promise<void> {
  // 1. Verify ownership and inspect balance & pending activity under actor RLS
  const { existing, pendingCount } = await withActorDbContext(
    actor,
    async (tx) => {
      const [row] = await tx
        .select()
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

    const [rulesRows, txRows] = await Promise.all([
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
            eq(ledgerTransactions.destinationType, 'beneficiary'),
            eq(ledgerTransactions.destinationId, ben.id),
          ),
        )
        .orderBy(desc(ledgerTransactions.occurredAt)),
    ]);

    const totalAllocatedMinor = txRows
      .filter((t) => t.status === 'confirmed')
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
      allocatedThisMonthMinor: 0,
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
// Split Rules (Figma p22, p39, p41, p59)
// ============================================================================

export async function listSplitRules(actor: Actor): Promise<SplitRuleDTO[]> {
  return withActorDbContext(actor, async (tx) => {
    const [ruleRows, walletRows, benRows] = await Promise.all([
      tx
        .select()
        .from(splitRules)
        .where(eq(splitRules.profileId, actor.profileId))
        .orderBy(asc(splitRules.priority), desc(splitRules.createdAt)),
      tx
        .select({ id: wallets.id, name: wallets.name })
        .from(wallets)
        .where(eq(wallets.profileId, actor.profileId)),
      tx
        .select({ id: beneficiaries.id, accountName: beneficiaries.accountName })
        .from(beneficiaries)
        .where(eq(beneficiaries.profileId, actor.profileId)),
    ]);

    const walletNames = new Map(walletRows.map((w) => [w.id, w.name]));
    const benNames = new Map(benRows.map((b) => [b.id, b.accountName]));

    return ruleRows.map((r) => ({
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
    }));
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
  },
): Promise<SplitRuleDTO> {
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

    let destinationName = '';
    if (input.destinationType === 'wallet') {
      const [w] = await tx
        .select()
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
      destinationName = b.accountName;
    }

    if (input.allocationMethod === 'percentage') {
      const existingPctRules = await tx
        .select({ allocationValue: splitRules.allocationValue })
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.allocationMethod, 'percentage'),
            eq(splitRules.status, 'active'),
          ),
        );
      const totalBps =
        existingPctRules.reduce(
          (sum, r) => sum + Number(r.allocationValue),
          0,
        ) + allocationValue;
      if (totalBps > 10_000) {
        throw new FinanceServiceError(
          'Combined active percentage split rules cannot exceed 100%.',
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
        status: 'active',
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
    status?: 'active' | 'paused';
  },
): Promise<SplitRuleDTO> {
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
        nextBeneficiaryId = candidateBenId;
        nextWalletId = null;
      }
    }

    if (nextMethod === 'percentage' && nextStatus === 'active') {
      const otherRules = await tx
        .select({ id: splitRules.id, allocationValue: splitRules.allocationValue })
        .from(splitRules)
        .where(
          and(
            eq(splitRules.profileId, actor.profileId),
            eq(splitRules.allocationMethod, 'percentage'),
            eq(splitRules.status, 'active'),
          ),
        );
      const totalBps =
        otherRules
          .filter((r) => r.id !== ruleId)
          .reduce((sum, r) => sum + Number(r.allocationValue), 0) + nextValue;
      if (totalBps > 10_000) {
        throw new FinanceServiceError(
          'Combined active percentage split rules cannot exceed 100%.',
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
      allocatedThisMonthMinor: 0,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    };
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
    conditions.push(
      eq(ledgerTransactions.destinationType, filter.destinationType),
    );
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
  const [row] = await withActorDbContext(actor, (tx) =>
    tx
      .select()
      .from(ledgerTransactions)
      .where(
        and(
          eq(ledgerTransactions.id, transactionId),
          eq(ledgerTransactions.profileId, actor.profileId),
          eq(ledgerTransactions.ownerScope, 'customer'),
        ),
      )
      .limit(1),
  );

  if (!row) {
    throw new FinanceServiceError(
      'Transaction not found.',
      404,
      'TRANSACTION_NOT_FOUND',
    );
  }

  return mapTransactionRow(row);
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const raw = value == null ? '' : String(value);
  // Prevent CSV formula injection in spreadsheet software
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function exportTransactionsCsv(actor: Actor): Promise<string> {
  const transactions = await listTransactions(actor, { limit: 500 });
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
        .select()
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

export async function getCustomerAnalytics(
  actor: Actor,
): Promise<CustomerAnalyticsDTO> {
  const [balances, salaryProfile, walletList, benRows, ruleRows, txRows] =
    await Promise.all([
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
          .limit(200),
      ),
    ]);

  const debitRows = txRows.filter((t) => t.direction === 'debit');
  const confirmedDebits = debitRows.filter((t) => t.status === 'confirmed');
  const totalFundsDistributedMinor = confirmedDebits.reduce(
    (sum, t) => sum + Number(t.amountMinor),
    0,
  );
  const ruleExecutionSuccessRate =
    debitRows.length > 0
      ? Math.round((confirmedDebits.length / debitRows.length) * 100)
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

  const estimatedPlan = buildEstimatedSplitPlan({
    expectedMonthlySalaryMinor: salaryProfile.expectedMonthlySalaryMinor,
    ruleRows,
    walletList,
    beneficiaryRows: benRows,
  });

  return {
    totalConfirmedInflowMinor: balances.totalConfirmedInflowsMinor,
    totalFundsDistributedMinor,
    ruleExecutionSuccessRate,
    monthlyTargetAttainmentRate,
    plannedAllocationIsEstimate: estimatedPlan.plannedAllocationIsEstimate,
    cashFlowSeries: buildSixMonthCashFlowSeries(txRows),
    partitionSlices: estimatedPlan.partitionSlices,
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
