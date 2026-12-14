import crypto from 'node:crypto';
import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import {
  withActorDbContext,
  type PaySplitDbTx,
} from '../../db/index.ts';
import {
  ledgerAccounts,
  ledgerJournals,
  ledgerTransactions,
  salaryInflows,
  wallets,
} from '../../db/schema.ts';
import type {
  CustomerDestinationType,
  DestinationType,
  LedgerAccountType,
  LedgerJournalType,
  LedgerOwnerScope,
  SystemDestinationType,
  UserRole,
} from '../../shared/types/domain.ts';

export class LedgerIntegrityError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'LedgerIntegrityError';
  }
}

export type LedgerEntryType =
  | 'salary_inflow'
  | 'internal_transfer'
  | 'wallet_allocation'
  | 'beneficiary_reservation'
  | 'beneficiary_payout'
  | 'reversal'
  | 'fee';

const CUSTOMER_DESTINATION_TYPES = new Set<CustomerDestinationType>([
  'salary_account',
  'wallet',
  'beneficiary',
  'beneficiary_reserve',
]);

const SYSTEM_DESTINATION_TYPES = new Set<SystemDestinationType>([
  'provider_collection_clearing',
]);

export function normalizeProviderModeForLedger(
  rawMode: string | null | undefined,
): 'Test' | 'Live' {
  const normalized = rawMode?.trim().toLowerCase();
  if (normalized === 'live' || normalized === 'production') {
    return 'Live';
  }
  if (normalized === 'test' || normalized === 'sandbox') {
    return 'Test';
  }
  if (!normalized) {
    return process.env['HEPAID_ENV']?.trim().toLowerCase() === 'production'
      ? 'Live'
      : 'Test';
  }
  throw new LedgerIntegrityError(
    `Unsupported provider mode "${rawMode}" for system ledger account.`,
    400,
    'INVALID_PROVIDER_MODE',
  );
}

export interface EnsureSystemLedgerAccountInput {
  accountType: LedgerAccountType;
  providerName: string;
  providerProductId?: string | null;
  providerMode: 'Test' | 'Live';
  currency: string;
}

export function buildSystemLedgerAccountCode(
  input: EnsureSystemLedgerAccountInput,
): string {
  const provider = input.providerName.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  const product = input.providerProductId?.trim() || 'DEFAULT';
  const mode = input.providerMode.toUpperCase();
  const currency = input.currency.trim().toUpperCase();
  return `ASSET:${input.accountType.toUpperCase()}:${provider}:${product}:${mode}:${currency}`;
}

/**
 * Concurrency-safe, idempotent resolution of a system-owned ledger account
 * scoped by `(account_type, provider_name, provider_product_id, provider_mode, currency)`.
 *
 * Uses `INSERT ... ON CONFLICT DO NOTHING` followed by an authoritative `SELECT`
 * so parallel webhook/polling deliveries always converge on the exact same account row.
 */
export async function ensureSystemLedgerAccount(
  tx: PaySplitDbTx,
  input: EnsureSystemLedgerAccountInput,
): Promise<typeof ledgerAccounts.$inferSelect> {
  const providerName = input.providerName.trim().toLowerCase();
  if (!providerName) {
    throw new LedgerIntegrityError(
      'System ledger account requires a non-empty providerName.',
      400,
      'INVALID_SYSTEM_ACCOUNT_PROVIDER',
    );
  }

  const providerMode = normalizeProviderModeForLedger(input.providerMode);
  const providerProductId = input.providerProductId?.trim() || null;
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new LedgerIntegrityError(
      `Invalid 3-letter ISO currency "${input.currency}" for system ledger account.`,
      400,
      'INVALID_CURRENCY',
    );
  }

  const code = buildSystemLedgerAccountCode({
    accountType: input.accountType,
    providerName,
    providerProductId,
    providerMode,
    currency,
  });

  const displayName = `${providerName.toUpperCase()} Collection Clearing (${providerMode}${
    providerProductId ? ` · ${providerProductId}` : ''
  } · ${currency})`;

  await tx
    .insert(ledgerAccounts)
    .values({
      code,
      name: displayName,
      accountClass: 'asset',
      normalBalance: 'debit',
      accountType: input.accountType,
      ownerScope: 'system',
      providerName,
      providerProductId,
      providerMode,
      currency,
      status: 'active',
    })
    .onConflictDoNothing();

  const [account] = await tx
    .select()
    .from(ledgerAccounts)
    .where(
      and(
        eq(ledgerAccounts.accountType, input.accountType),
        eq(ledgerAccounts.providerName, providerName),
        providerProductId === null
          ? isNull(ledgerAccounts.providerProductId)
          : eq(ledgerAccounts.providerProductId, providerProductId),
        eq(ledgerAccounts.providerMode, providerMode),
        eq(ledgerAccounts.currency, currency),
      ),
    )
    .limit(1);

  if (!account) {
    throw new LedgerIntegrityError(
      `Failed to resolve system ledger account "${code}".`,
      500,
      'SYSTEM_LEDGER_ACCOUNT_RESOLUTION_FAILED',
    );
  }

  if (account.status !== 'active') {
    throw new LedgerIntegrityError(
      `System ledger account "${account.code}" is ${account.status} and cannot accept postings.`,
      409,
      'SYSTEM_LEDGER_ACCOUNT_INACTIVE',
    );
  }

  return account;
}

export interface LedgerJournalLegInput {
  /** Ownership boundary for this leg. Defaults to 'customer'. */
  ownerScope?: LedgerOwnerScope;
  /** Customer profile ID (required for customer legs unless provided on journal input; MUST be null/omitted for system legs). */
  profileId?: string | null;
  /** System ledger_accounts.id (required for system legs; MUST be null/omitted for customer legs). */
  ledgerAccountId?: string | null;
  /** Optional non-owner audit link to a customer profile for system legs (never grants customer RLS visibility). */
  relatedProfileId?: string | null;
  reference: string;
  direction: 'credit' | 'debit';
  entryType: LedgerEntryType;
  category: string;
  destinationType: DestinationType;
  destinationId?: string | null;
  destinationLabel: string;
  amountMinor: number;
  status?: 'confirmed' | 'pending' | 'failed';
  inflowId?: string | null;
  allocationExecutionId?: string | null;
  providerReference?: string | null;
  narration?: string | null;
}

export interface PostDoubleEntryJournalInput {
  /** Default profile ID applied to customer legs that do not specify their own `profileId`. */
  profileId?: string | null;
  journalGroupId?: string;
  journalType: LedgerJournalType;
  currency?: string;
  status?: 'confirmed' | 'pending' | 'failed';
  inflowId?: string | null;
  allocationExecutionId?: string | null;
  providerReference?: string | null;
  description?: string | null;
  occurredAt?: Date;
  legs: LedgerJournalLegInput[];
}

export interface AccountScopedBalances {
  /** Confirmed net spendable balance available in the customer's salary collection account (minor units) */
  salaryAccountBalanceMinor: number;
  /** Backwards-compatible alias for available spendable salary account balance (minor units) */
  confirmedBalanceMinor: number;
  /** Explicit alias for unallocated spendable remainder available to the customer (minor units) */
  spendableBalanceMinor: number;
  /** Confirmed net ledger balance per wallet ID (minor units) */
  walletBalancesById: Record<string, number>;
  /** Sum of confirmed ledger balances across all customer wallets (minor units) */
  totalWalletLedgerBalanceMinor: number;
  /** Confirmed funds reserved in internal beneficiary payable reserve (NOT yet paid externally, NOT spendable) */
  reservedBeneficiaryBalanceMinor: number;
  /** Confirmed reserved funds scoped per beneficiary ID (minor units) */
  reservedBeneficiaryBalancesById: Record<string, number>;
  /** Total confirmed customer funds held in PaySplit = spendable + wallets + reserved beneficiary commitments */
  totalCustomerHoldingsMinor: number;
  /** Confirmed net ledger entries for settled external beneficiary payouts (0 in Batch 3B) */
  beneficiaryPayoutLedgerMinor: number;
  /** Sum of confirmed salary inflows received (minor units) */
  totalConfirmedInflowsMinor: number;
  /** Count of confirmed salary inflows received */
  confirmedInflowCount: number;
}

export interface SystemAccountBalance {
  ledgerAccountId: string;
  code: string;
  accountClass: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  normalBalance: 'debit' | 'credit';
  providerName: string;
  providerProductId: string | null;
  providerMode: string;
  currency: string;
  totalDebitsMinor: number;
  totalCreditsMinor: number;
  /** Signed balance in the account's normal balance convention (debits - credits for asset/expense; credits - debits for liability/equity/revenue) */
  netBalanceMinor: number;
  confirmedEntryCount: number;
}

/**
 * Computes account-scoped customer balances directly from confirmed customer-owned
 * `ledger_transactions` and `salary_inflows`.
 *
 * Strictly ignores any system-owned legs (`ownerScope === 'system'` or system destination types)
 * and strictly separates:
 * - `salary_account` (spendable remainder)
 * - `wallet` (internal wallet savings)
 * - `beneficiary_reserve` (reserved pending beneficiary payout obligations — NOT spendable, NOT paid out)
 * - `beneficiary` (settled external beneficiary payouts — Batch 3C+)
 */
export function computeBalancesFromRows(
  ledgerRows: Array<{
    ownerScope?: LedgerOwnerScope;
    direction: 'credit' | 'debit';
    destinationType: DestinationType;
    destinationId: string | null;
    amountMinor: number;
    status: 'confirmed' | 'pending' | 'failed';
  }>,
  inflowRows: Array<{
    amountMinor: number;
    status: 'confirmed' | 'pending' | 'failed' | 'reversed';
  }>,
): AccountScopedBalances {
  let salaryAccountBalanceMinor = 0;
  let reservedBeneficiaryBalanceMinor = 0;
  let beneficiaryPayoutLedgerMinor = 0;
  const walletBalancesById: Record<string, number> = {};
  const reservedBeneficiaryBalancesById: Record<string, number> = {};

  for (const row of ledgerRows) {
    if (row.status !== 'confirmed') continue;
    if (row.ownerScope === 'system') continue;
    if (!CUSTOMER_DESTINATION_TYPES.has(row.destinationType as CustomerDestinationType)) {
      continue;
    }

    const delta =
      row.direction === 'credit'
        ? Number(row.amountMinor)
        : -Number(row.amountMinor);

    if (row.destinationType === 'salary_account') {
      salaryAccountBalanceMinor += delta;
    } else if (row.destinationType === 'wallet') {
      const walletKey = row.destinationId ?? 'unassigned_wallet';
      walletBalancesById[walletKey] =
        (walletBalancesById[walletKey] ?? 0) + delta;
    } else if (row.destinationType === 'beneficiary_reserve') {
      reservedBeneficiaryBalanceMinor += delta;
      const benKey = row.destinationId ?? 'unassigned_beneficiary';
      reservedBeneficiaryBalancesById[benKey] =
        (reservedBeneficiaryBalancesById[benKey] ?? 0) + delta;
    } else if (row.destinationType === 'beneficiary') {
      beneficiaryPayoutLedgerMinor += delta;
    }
  }

  let totalWalletLedgerBalanceMinor = 0;
  for (const val of Object.values(walletBalancesById)) {
    totalWalletLedgerBalanceMinor += val;
  }

  let totalConfirmedInflowsMinor = 0;
  let confirmedInflowCount = 0;
  for (const inflow of inflowRows) {
    if (inflow.status !== 'confirmed') continue;
    totalConfirmedInflowsMinor += Number(inflow.amountMinor);
    confirmedInflowCount += 1;
  }

  return {
    salaryAccountBalanceMinor,
    confirmedBalanceMinor: salaryAccountBalanceMinor,
    spendableBalanceMinor: salaryAccountBalanceMinor,
    walletBalancesById,
    totalWalletLedgerBalanceMinor,
    reservedBeneficiaryBalanceMinor,
    reservedBeneficiaryBalancesById,
    totalCustomerHoldingsMinor:
      salaryAccountBalanceMinor +
      totalWalletLedgerBalanceMinor +
      reservedBeneficiaryBalanceMinor,
    beneficiaryPayoutLedgerMinor,
    totalConfirmedInflowsMinor,
    confirmedInflowCount,
  };
}

export async function computeAccountScopedBalancesInTx(
  tx: PaySplitDbTx,
  profileId: string,
): Promise<AccountScopedBalances> {
  const ledgerRows = await tx
    .select({
      ownerScope: ledgerTransactions.ownerScope,
      direction: ledgerTransactions.direction,
      destinationType: ledgerTransactions.destinationType,
      destinationId: ledgerTransactions.destinationId,
      amountMinor: ledgerTransactions.amountMinor,
      status: ledgerTransactions.status,
    })
    .from(ledgerTransactions)
    .where(
      and(
        eq(ledgerTransactions.profileId, profileId),
        eq(ledgerTransactions.ownerScope, 'customer'),
      ),
    );

  const inflowRows = await tx
    .select({
      amountMinor: salaryInflows.amountMinor,
      status: salaryInflows.status,
    })
    .from(salaryInflows)
    .where(eq(salaryInflows.profileId, profileId));

  return computeBalancesFromRows(ledgerRows, inflowRows);
}

export async function computeAccountScopedBalances(
  actor: { profileId: string; role: UserRole },
  profileId: string,
): Promise<AccountScopedBalances> {
  return withActorDbContext(actor, (tx) =>
    computeAccountScopedBalancesInTx(tx, profileId),
  );
}

/**
 * Computes the confirmed balance of a system-owned `ledger_accounts` row
 * strictly inside an admin or `system_auth` database transaction.
 */
export async function computeSystemAccountBalanceInTx(
  tx: PaySplitDbTx,
  ledgerAccountId: string,
): Promise<SystemAccountBalance> {
  const [account] = await tx
    .select()
    .from(ledgerAccounts)
    .where(eq(ledgerAccounts.id, ledgerAccountId))
    .limit(1);

  if (!account) {
    throw new LedgerIntegrityError(
      'System ledger account not found.',
      404,
      'SYSTEM_LEDGER_ACCOUNT_NOT_FOUND',
    );
  }

  const rows = await tx
    .select({
      direction: ledgerTransactions.direction,
      amountMinor: ledgerTransactions.amountMinor,
    })
    .from(ledgerTransactions)
    .where(
      and(
        eq(ledgerTransactions.ledgerAccountId, ledgerAccountId),
        eq(ledgerTransactions.ownerScope, 'system'),
        eq(ledgerTransactions.status, 'confirmed'),
      ),
    );

  let totalDebitsMinor = 0;
  let totalCreditsMinor = 0;
  for (const row of rows) {
    if (row.direction === 'debit') {
      totalDebitsMinor += Number(row.amountMinor);
    } else {
      totalCreditsMinor += Number(row.amountMinor);
    }
  }

  const netBalanceMinor =
    account.normalBalance === 'debit'
      ? totalDebitsMinor - totalCreditsMinor
      : totalCreditsMinor - totalDebitsMinor;

  return {
    ledgerAccountId: account.id,
    code: account.code,
    accountClass: account.accountClass,
    normalBalance: account.normalBalance,
    providerName: account.providerName,
    providerProductId: account.providerProductId,
    providerMode: account.providerMode,
    currency: account.currency,
    totalDebitsMinor,
    totalCreditsMinor,
    netBalanceMinor,
    confirmedEntryCount: rows.length,
  };
}

interface ResolvedLeg {
  ownerScope: LedgerOwnerScope;
  profileId: string | null;
  ledgerAccountId: string | null;
  relatedProfileId: string | null;
  destinationId: string | null;
  leg: LedgerJournalLegInput;
}

/**
 * Atomically posts a strictly balanced double-entry journal (`ledger_journals`
 * header + >= 2 `ledger_transactions` legs) inside an active `system_auth`
 * database transaction.
 *
 * Unconditional guarantees (no bypass flags):
 * - At least 2 legs are required for EVERY journal (including salary inflows).
 * - Every leg amount is a positive safe integer in minor units.
 * - `SUM(debits) > 0 && SUM(debits) === SUM(credits)` is ALWAYS enforced at both
 *   the application layer and PostgreSQL deferred constraint trigger layer.
 * - Single currency and uniform status across the journal header and all legs.
 * - Strict customer vs. system ownership isolation:
 *   - customer legs: `ownerScope = 'customer'`, `profileId != null`, `ledgerAccountId = null`,
 *     `destinationType IN ('salary_account', 'wallet', 'beneficiary', 'beneficiary_reserve')`.
 *   - system legs: `ownerScope = 'system'`, `profileId = null`, `ledgerAccountId != null`,
 *     `destinationType = 'provider_collection_clearing'`, `destinationId = ledgerAccountId`.
 * - Confirmed `salary_account` and `beneficiary_reserve` debits verify sufficient
 *   available customer balances so reserved funds and wallets can NEVER be overdrawn.
 * - Confirmed customer wallet legs atomically synchronize `wallets.balance_minor`.
 */
export async function postDoubleEntryJournal(
  tx: PaySplitDbTx,
  input: PostDoubleEntryJournalInput,
): Promise<{
  journal: typeof ledgerJournals.$inferSelect;
  journalGroupId: string;
  entries: Array<typeof ledgerTransactions.$inferSelect>;
}> {
  if (!input.legs.length) {
    throw new LedgerIntegrityError(
      'Ledger journal must contain at least two entry legs.',
      400,
      'EMPTY_LEDGER_JOURNAL',
    );
  }

  if (input.legs.length < 2) {
    throw new LedgerIntegrityError(
      'Every double-entry ledger journal requires at least two legs.',
      400,
      'UNBALANCED_LEDGER_JOURNAL',
    );
  }

  const currency = (input.currency ?? 'NGN').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new LedgerIntegrityError(
      `Invalid 3-letter ISO currency "${input.currency ?? ''}".`,
      400,
      'INVALID_CURRENCY',
    );
  }

  const journalStatus = input.status ?? input.legs[0]?.status ?? 'confirmed';

  let totalDebits = 0;
  let totalCredits = 0;
  const profilesRequiringBalanceCheck = new Set<string>();
  const resolvedLegs: ResolvedLeg[] = [];

  for (const leg of input.legs) {
    if (!Number.isSafeInteger(leg.amountMinor) || leg.amountMinor <= 0) {
      throw new LedgerIntegrityError(
        `Ledger entry "${leg.reference}" amount must be a positive integer in minor units.`,
        400,
        'INVALID_LEDGER_AMOUNT',
      );
    }

    const legStatus = leg.status ?? journalStatus;
    if (legStatus !== journalStatus) {
      throw new LedgerIntegrityError(
        `Ledger entry "${leg.reference}" status "${legStatus}" does not match journal status "${journalStatus}".`,
        400,
        'JOURNAL_STATUS_MISMATCH',
      );
    }

    const ownerScope: LedgerOwnerScope = leg.ownerScope ?? 'customer';
    let resolvedProfileId: string | null = null;
    let resolvedLedgerAccountId: string | null = null;
    let resolvedRelatedProfileId: string | null = leg.relatedProfileId ?? null;
    let resolvedDestinationId: string | null = leg.destinationId ?? null;

    if (ownerScope === 'customer') {
      resolvedProfileId = leg.profileId ?? input.profileId ?? null;
      if (!resolvedProfileId) {
        throw new LedgerIntegrityError(
          `Customer ledger leg "${leg.reference}" requires a non-null profileId.`,
          400,
          'INVALID_CUSTOMER_LEG_OWNER',
        );
      }
      if (leg.ledgerAccountId) {
        throw new LedgerIntegrityError(
          `Customer ledger leg "${leg.reference}" cannot specify a system ledgerAccountId.`,
          400,
          'INVALID_CUSTOMER_LEG_ACCOUNT',
        );
      }
      if (
        !CUSTOMER_DESTINATION_TYPES.has(
          leg.destinationType as CustomerDestinationType,
        )
      ) {
        throw new LedgerIntegrityError(
          `Customer ledger leg "${leg.reference}" cannot use system destinationType "${leg.destinationType}".`,
          400,
          'INVALID_CUSTOMER_DESTINATION_TYPE',
        );
      }
      resolvedRelatedProfileId = null;
    } else {
      if (leg.profileId) {
        throw new LedgerIntegrityError(
          `System ledger leg "${leg.reference}" must have profileId = null (use relatedProfileId for audit correlation).`,
          400,
          'INVALID_SYSTEM_LEG_OWNER',
        );
      }
      if (!leg.ledgerAccountId) {
        throw new LedgerIntegrityError(
          `System ledger leg "${leg.reference}" requires a non-null ledgerAccountId.`,
          400,
          'INVALID_SYSTEM_LEG_ACCOUNT',
        );
      }
      if (
        !SYSTEM_DESTINATION_TYPES.has(
          leg.destinationType as SystemDestinationType,
        )
      ) {
        throw new LedgerIntegrityError(
          `System ledger leg "${leg.reference}" must use a system destinationType (got "${leg.destinationType}").`,
          400,
          'INVALID_SYSTEM_DESTINATION_TYPE',
        );
      }
      if (leg.destinationId && leg.destinationId !== leg.ledgerAccountId) {
        throw new LedgerIntegrityError(
          `System ledger leg "${leg.reference}" destinationId must match ledgerAccountId.`,
          400,
          'INVALID_SYSTEM_DESTINATION_ID',
        );
      }
      resolvedLedgerAccountId = leg.ledgerAccountId;
      resolvedDestinationId = leg.ledgerAccountId;
    }

    if (leg.direction === 'debit') {
      totalDebits += leg.amountMinor;
      if (
        ownerScope === 'customer' &&
        resolvedProfileId &&
        legStatus === 'confirmed' &&
        (leg.destinationType === 'salary_account' ||
          leg.destinationType === 'beneficiary_reserve')
      ) {
        profilesRequiringBalanceCheck.add(resolvedProfileId);
      }
    } else {
      totalCredits += leg.amountMinor;
    }

    resolvedLegs.push({
      ownerScope,
      profileId: resolvedProfileId,
      ledgerAccountId: resolvedLedgerAccountId,
      relatedProfileId: resolvedRelatedProfileId,
      destinationId: resolvedDestinationId,
      leg,
    });
  }

  if (totalDebits <= 0 || totalDebits !== totalCredits) {
    throw new LedgerIntegrityError(
      `Unbalanced ledger journal: total debits (${totalDebits}) must equal total credits (${totalCredits}) and be positive.`,
      400,
      'UNBALANCED_LEDGER_JOURNAL',
    );
  }

  // Verify customer source-account balances before applying confirmed debits so neither
  // salary_account (spendable) nor beneficiary_reserve can ever go negative.
  const runningSalaryByProfile = new Map<string, number>();
  const runningReserveTotalByProfile = new Map<string, number>();
  const runningReserveByProfileAndBen = new Map<string, Record<string, number>>();

  for (const profileId of profilesRequiringBalanceCheck) {
    const preBalances = await computeAccountScopedBalancesInTx(tx, profileId);
    runningSalaryByProfile.set(profileId, preBalances.salaryAccountBalanceMinor);
    runningReserveTotalByProfile.set(
      profileId,
      preBalances.reservedBeneficiaryBalanceMinor,
    );
    runningReserveByProfileAndBen.set(profileId, {
      ...preBalances.reservedBeneficiaryBalancesById,
    });
  }

  const journalGroupId = input.journalGroupId ?? crypto.randomUUID();
  const occurredAt = input.occurredAt ?? new Date();

  const [journal] = await tx
    .insert(ledgerJournals)
    .values({
      id: journalGroupId,
      journalType: input.journalType,
      currency,
      status: journalStatus,
      inflowId: input.inflowId ?? null,
      allocationExecutionId: input.allocationExecutionId ?? null,
      providerReference: input.providerReference ?? null,
      description: input.description ?? null,
      occurredAt,
    })
    .returning();

  const entries: Array<typeof ledgerTransactions.$inferSelect> = [];

  for (const resolved of resolvedLegs) {
    const {
      ownerScope,
      profileId,
      ledgerAccountId,
      relatedProfileId,
      destinationId,
      leg,
    } = resolved;

    // Guard confirmed customer source debits against overdraft or spending reserved funds
    if (
      ownerScope === 'customer' &&
      profileId &&
      journalStatus === 'confirmed' &&
      leg.destinationType === 'salary_account'
    ) {
      const currentSalary = runningSalaryByProfile.get(profileId) ?? 0;
      if (leg.direction === 'debit') {
        if (currentSalary < leg.amountMinor) {
          throw new LedgerIntegrityError(
            'Insufficient available spendable balance in salary collection account. Reserved beneficiary funds and internal wallet balances cannot be spent.',
            409,
            'INSUFFICIENT_SPENDABLE_BALANCE',
          );
        }
        runningSalaryByProfile.set(profileId, currentSalary - leg.amountMinor);
      } else if (runningSalaryByProfile.has(profileId)) {
        runningSalaryByProfile.set(profileId, currentSalary + leg.amountMinor);
      }
    }

    if (
      ownerScope === 'customer' &&
      profileId &&
      journalStatus === 'confirmed' &&
      leg.destinationType === 'beneficiary_reserve'
    ) {
      const benKey = destinationId ?? 'unassigned_beneficiary';
      const currentTotal = runningReserveTotalByProfile.get(profileId) ?? 0;
      const byBen = runningReserveByProfileAndBen.get(profileId) ?? {};
      const currentBenReserve = byBen[benKey] ?? 0;

      if (leg.direction === 'debit') {
        if (
          currentTotal < leg.amountMinor ||
          currentBenReserve < leg.amountMinor
        ) {
          throw new LedgerIntegrityError(
            'Insufficient reserved beneficiary balance for ledger debit.',
            409,
            'INSUFFICIENT_BENEFICIARY_RESERVE',
          );
        }
        runningReserveTotalByProfile.set(profileId, currentTotal - leg.amountMinor);
        byBen[benKey] = currentBenReserve - leg.amountMinor;
        runningReserveByProfileAndBen.set(profileId, byBen);
      } else if (runningReserveTotalByProfile.has(profileId)) {
        runningReserveTotalByProfile.set(profileId, currentTotal + leg.amountMinor);
        byBen[benKey] = currentBenReserve + leg.amountMinor;
        runningReserveByProfileAndBen.set(profileId, byBen);
      }
    }

    const [inserted] = await tx
      .insert(ledgerTransactions)
      .values({
        profileId,
        ownerScope,
        ledgerAccountId,
        relatedProfileId,
        journalGroupId,
        reference: leg.reference,
        direction: leg.direction,
        entryType: leg.entryType,
        category: leg.category,
        destinationType: leg.destinationType,
        destinationId,
        destinationLabel: leg.destinationLabel,
        amountMinor: leg.amountMinor,
        currency,
        status: journalStatus,
        inflowId: leg.inflowId ?? input.inflowId ?? null,
        allocationExecutionId:
          leg.allocationExecutionId ?? input.allocationExecutionId ?? null,
        providerReference:
          leg.providerReference ?? input.providerReference ?? null,
        narration: leg.narration ?? null,
        occurredAt,
      })
      .returning();

    entries.push(inserted);

    // Atomically synchronize materialized wallet balance for confirmed customer wallet legs
    if (
      ownerScope === 'customer' &&
      profileId &&
      journalStatus === 'confirmed' &&
      leg.destinationType === 'wallet' &&
      destinationId
    ) {
      if (leg.direction === 'credit') {
        const updated = await tx
          .update(wallets)
          .set({
            balanceMinor: sql`${wallets.balanceMinor} + ${leg.amountMinor}`,
            updatedAt: new Date(),
          })
          .where(
            and(eq(wallets.id, destinationId), eq(wallets.profileId, profileId)),
          )
          .returning({ id: wallets.id });

        if (updated.length !== 1) {
          throw new LedgerIntegrityError(
            'Target wallet not found for ledger credit.',
            404,
            'WALLET_NOT_FOUND',
          );
        }
      } else {
        const updated = await tx
          .update(wallets)
          .set({
            balanceMinor: sql`${wallets.balanceMinor} - ${leg.amountMinor}`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(wallets.id, destinationId),
              eq(wallets.profileId, profileId),
              gte(wallets.balanceMinor, leg.amountMinor),
            ),
          )
          .returning({ id: wallets.id });

        if (updated.length !== 1) {
          throw new LedgerIntegrityError(
            'Insufficient wallet balance or wallet not found for ledger debit.',
            409,
            'INSUFFICIENT_WALLET_BALANCE',
          );
        }
      }
    }
  }

  return { journal, journalGroupId, entries };
}
