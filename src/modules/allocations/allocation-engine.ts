import type {
  AllocationExecutionKind,
  AllocationMethod,
  AllocationRuleEvaluationDTO,
  AllocationSkipReason,
  PlannedBeneficiaryPayoutItemDTO,
  PlannedWalletAllocationItemDTO,
  SalaryPartitionSliceDTO,
  SplitDestinationType,
  SplitRuleStatus,
} from '../../shared/types/domain.ts';

/**
 * Provider-independent Salary Allocation Calculation & Validation Engine (Batch 3A).
 *
 * Guarantees:
 * - Pure, deterministic, side-effect-free (no DB, no HTTP, no provider calls).
 * - All monetary math uses integer minor units (kobo) and BigInt for
 *   intermediate multiplication/division — zero floating-point arithmetic.
 * - Skip-and-continue shortfall policy (PRD v1.2 FR-19 / §9.2): rules evaluate
 *   strictly in (priority ASC, createdAt ASC, id ASC) order; if remaining funds
 *   cannot fully satisfy an eligible active rule, that rule is skipped without
 *   partial fulfillment (`INSUFFICIENT_REMAINING_FUNDS`), and the engine
 *   continues evaluating subsequent lower-priority rules against remaining funds.
 * - Percentage rules always calculate against the original confirmed
 *   `netInflowMinor` baseline using `(BigInt(netInflowMinor) * BigInt(bps)) / 10000n`.
 * - Primary conservation invariant:
 *   `totalAllocatedToWalletsMinor + totalPlannedForBeneficiariesMinor + unallocatedRemainderMinor === netInflowMinor`.
 */

export const SUPPORTED_ALLOCATION_CURRENCY = 'NGN' as const;
export const MAX_ACTIVE_PERCENTAGE_BPS = 10_000;
export const SHORTFALL_POLICY = 'skip_and_continue' as const;

export class AllocationEngineError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'AllocationEngineError';
  }
}

export interface AllocationRuleInput {
  id: string;
  name: string;
  priority: number;
  destinationType: SplitDestinationType;
  walletId: string | null;
  beneficiaryId: string | null;
  allocationMethod: AllocationMethod;
  /** Minor units (kobo) when fixed; basis points (1..10000) when percentage */
  allocationValue: number;
  status: SplitRuleStatus;
  createdAt: Date | string;
}

export interface AllocationWalletTarget {
  id: string;
  name: string;
  status: 'active' | 'archived';
}

export interface AllocationBeneficiaryTarget {
  id: string;
  accountName: string;
  bankName: string;
  status: 'active' | 'paused';
}

export interface AllocationCalculationInput {
  netInflowMinor: number;
  currency?: string;
  rules: AllocationRuleInput[];
  walletsById: Record<string, AllocationWalletTarget>;
  beneficiariesById: Record<string, AllocationBeneficiaryTarget>;
  /**
   * Read-only preview mode may opt into evaluating `draft` rules alongside
   * `active` rules so pre-KYC and pre-activation users can preview planned splits.
   * Defaults to `false` so actual executions NEVER execute draft rules.
   */
  includeDraftRules?: boolean;
}

export interface AllocationCalculationSummary {
  totalRequestedCommitmentsMinor: number;
  totalAllocatedMinor: number;
  totalAllocatedToWalletsMinor: number;
  totalPlannedForBeneficiariesMinor: number;
  unallocatedRemainderMinor: number;
  isOvercommitted: boolean;
  overcommitmentMinor: number;
  shortfallTriggered: boolean;
  shortfallRuleId: string | null;
  shortfallAmountMinor: number;
  evaluatedRulesCount: number;
  allocatedRulesCount: number;
  skippedRulesCount: number;
}

export interface AllocationCalculationResult {
  currency: 'NGN';
  netInflowMinor: number;
  shortfallPolicy: typeof SHORTFALL_POLICY;
  summary: AllocationCalculationSummary;
  evaluations: AllocationRuleEvaluationDTO[];
  walletAllocations: PlannedWalletAllocationItemDTO[];
  plannedBeneficiaryPayouts: PlannedBeneficiaryPayoutItemDTO[];
  partitionSlices: SalaryPartitionSliceDTO[];
}

function toSafeNumberFromBigInt(value: bigint, contextLabel: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AllocationEngineError(
      `${contextLabel} exceeds supported safe integer monetary range.`,
      400,
      'MONETARY_RANGE_OVERFLOW',
    );
  }
  return Number(value);
}

function toTimestampMs(value: Date | string): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function computeSlicePercentInteger(amountMinor: number, totalMinor: number): number {
  if (totalMinor <= 0 || amountMinor <= 0) return 0;
  // Deterministic integer percentage (0..100) using BigInt
  const pctBig = (BigInt(amountMinor) * 100n) / BigInt(totalMinor);
  return Number(pctBig > 100n ? 100n : pctBig);
}

/**
 * Pure, deterministic provider-independent salary allocation calculation.
 */
export function calculateSalaryAllocation(
  input: AllocationCalculationInput,
): AllocationCalculationResult {
  const currency = (input.currency ?? SUPPORTED_ALLOCATION_CURRENCY)
    .trim()
    .toUpperCase();

  if (currency !== SUPPORTED_ALLOCATION_CURRENCY) {
    throw new AllocationEngineError(
      `Unsupported allocation currency "${currency}". Only NGN is supported.`,
      400,
      'UNSUPPORTED_CURRENCY',
    );
  }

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

  const inflowBig = BigInt(input.netInflowMinor);

  const includeDraftRules = input.includeDraftRules === true;

  // Defensive validation: combined active (and previewed draft) percentage rules cannot exceed 10,000 basis points (100%)
  let activePercentageBpsSum = 0n;
  for (const rule of input.rules) {
    const countsForPercentageCap =
      rule.status === 'active' ||
      (includeDraftRules && rule.status === 'draft');
    if (countsForPercentageCap && rule.allocationMethod === 'percentage') {
      if (
        Number.isSafeInteger(rule.allocationValue) &&
        rule.allocationValue > 0
      ) {
        activePercentageBpsSum += BigInt(rule.allocationValue);
      }
    }
  }
  if (activePercentageBpsSum > BigInt(MAX_ACTIVE_PERCENTAGE_BPS)) {
    throw new AllocationEngineError(
      'Combined active percentage split rules exceed 100% (10,000 basis points).',
      400,
      'SPLIT_PERCENTAGE_EXCEEDED',
    );
  }

  // Deterministic priority sort: priority ASC, createdAt ASC, id ASC
  const sortedRules = [...input.rules].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const timeDiff = toTimestampMs(a.createdAt) - toTimestampMs(b.createdAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });

  let remainingBig = inflowBig;
  let totalRequestedBig = 0n;
  let totalWalletBig = 0n;
  let totalBeneficiaryBig = 0n;

  let shortfallTriggered = false;
  let shortfallRuleId: string | null = null;
  let shortfallAmountBig = 0n;
  let allocatedRulesCount = 0;
  let skippedRulesCount = 0;

  const evaluations: AllocationRuleEvaluationDTO[] = [];
  const walletAllocations: PlannedWalletAllocationItemDTO[] = [];
  const plannedBeneficiaryPayouts: PlannedBeneficiaryPayoutItemDTO[] = [];

  for (const rule of sortedRules) {
    const executionKind: AllocationExecutionKind =
      rule.destinationType === 'wallet'
        ? 'internal_wallet_allocation'
        : 'planned_external_payout';

    const walletTarget =
      rule.destinationType === 'wallet' && rule.walletId
        ? input.walletsById[rule.walletId] ?? null
        : null;
    const beneficiaryTarget =
      rule.destinationType === 'beneficiary' && rule.beneficiaryId
        ? input.beneficiariesById[rule.beneficiaryId] ?? null
        : null;

    const destinationId =
      rule.destinationType === 'wallet' ? rule.walletId : rule.beneficiaryId;
    const destinationName =
      rule.destinationType === 'wallet'
        ? walletTarget?.name ?? 'Unavailable Wallet'
        : beneficiaryTarget?.accountName ?? 'Unavailable Beneficiary';

    const pushSkipped = (params: {
      skipReason: AllocationSkipReason;
      requestedBig: bigint;
      shortfallBig: bigint;
    }) => {
      skippedRulesCount += 1;
      const remNum = toSafeNumberFromBigInt(remainingBig, 'Remaining balance');
      evaluations.push({
        ruleId: rule.id,
        ruleName: rule.name,
        priority: rule.priority,
        destinationType: rule.destinationType,
        executionKind,
        destinationId,
        destinationName,
        allocationMethod: rule.allocationMethod,
        allocationValue: rule.allocationValue,
        ruleStatus: rule.status,
        outcome: 'skipped',
        skipReason: params.skipReason,
        requestedAmountMinor: toSafeNumberFromBigInt(
          params.requestedBig,
          'Requested rule amount',
        ),
        allocatedAmountMinor: 0,
        remainingBeforeMinor: remNum,
        remainingAfterMinor: remNum,
        shortfallMinor: toSafeNumberFromBigInt(
          params.shortfallBig,
          'Shortfall amount',
        ),
      });
    };

    // 1. Draft (when not previewing) and paused rules are skipped cleanly without consuming funds or triggering shortfall
    if (rule.status === 'draft' && !includeDraftRules) {
      pushSkipped({
        skipReason: 'RULE_DRAFT',
        requestedBig: 0n,
        shortfallBig: 0n,
      });
      continue;
    }
    if (rule.status === 'paused') {
      pushSkipped({
        skipReason: 'RULE_PAUSED',
        requestedBig: 0n,
        shortfallBig: 0n,
      });
      continue;
    }

    // 2. Destination validation (skipped without consuming funds or triggering shortfall)
    if (rule.destinationType === 'wallet') {
      if (!rule.walletId || !walletTarget) {
        pushSkipped({
          skipReason: 'INVALID_DESTINATION',
          requestedBig: 0n,
          shortfallBig: 0n,
        });
        continue;
      }
      if (walletTarget.status !== 'active') {
        pushSkipped({
          skipReason: 'WALLET_ARCHIVED',
          requestedBig: 0n,
          shortfallBig: 0n,
        });
        continue;
      }
    } else {
      if (!rule.beneficiaryId || !beneficiaryTarget) {
        pushSkipped({
          skipReason: 'INVALID_DESTINATION',
          requestedBig: 0n,
          shortfallBig: 0n,
        });
        continue;
      }
      if (beneficiaryTarget.status !== 'active') {
        pushSkipped({
          skipReason: 'BENEFICIARY_PAUSED',
          requestedBig: 0n,
          shortfallBig: 0n,
        });
        continue;
      }
    }

    // 3. Validate rule allocation value & compute exact requested minor units using BigInt
    let requestedBig: bigint;
    if (rule.allocationMethod === 'fixed') {
      if (
        typeof rule.allocationValue !== 'number' ||
        !Number.isSafeInteger(rule.allocationValue) ||
        rule.allocationValue <= 0
      ) {
        pushSkipped({
          skipReason: 'INVALID_ALLOCATION_VALUE',
          requestedBig: 0n,
          shortfallBig: 0n,
        });
        continue;
      }
      requestedBig = BigInt(rule.allocationValue);
    } else {
      if (
        typeof rule.allocationValue !== 'number' ||
        !Number.isSafeInteger(rule.allocationValue) ||
        rule.allocationValue <= 0 ||
        rule.allocationValue > MAX_ACTIVE_PERCENTAGE_BPS
      ) {
        pushSkipped({
          skipReason: 'INVALID_ALLOCATION_VALUE',
          requestedBig: 0n,
          shortfallBig: 0n,
        });
        continue;
      }
      // Exact BigInt multiplication + deterministic integer truncation against original net inflow
      requestedBig = (inflowBig * BigInt(rule.allocationValue)) / 10000n;
    }

    // Track full requested commitment for every eligible active rule (even after shortfall)
    totalRequestedBig += requestedBig;

    // 4. Explicit handling when a percentage rule truncates to 0 kobo on a small inflow
    if (requestedBig === 0n) {
      pushSkipped({
        skipReason: 'ZERO_COMPUTED_AMOUNT',
        requestedBig: 0n,
        shortfallBig: 0n,
      });
      continue;
    }

    // 5. Full-rule atomicity with skip-and-continue (PRD v1.2 FR-19):
    //    If remaining funds cannot cover this rule's full requested amount, skip it
    //    without partial fulfillment and continue evaluating subsequent rules.
    if (requestedBig > remainingBig) {
      const ruleShortfallBig = requestedBig - remainingBig;
      if (!shortfallTriggered) {
        shortfallTriggered = true;
        shortfallRuleId = rule.id;
        shortfallAmountBig = ruleShortfallBig;
      }
      pushSkipped({
        skipReason: 'INSUFFICIENT_REMAINING_FUNDS',
        requestedBig,
        shortfallBig: ruleShortfallBig,
      });
      continue;
    }

    // 7. Fully funded — allocate atomically from remaining balance
    const remainingBeforeBig = remainingBig;
    remainingBig -= requestedBig;
    allocatedRulesCount += 1;

    const requestedNum = toSafeNumberFromBigInt(
      requestedBig,
      'Allocated rule amount',
    );
    const remBeforeNum = toSafeNumberFromBigInt(
      remainingBeforeBig,
      'Remaining balance before rule',
    );
    const remAfterNum = toSafeNumberFromBigInt(
      remainingBig,
      'Remaining balance after rule',
    );

    evaluations.push({
      ruleId: rule.id,
      ruleName: rule.name,
      priority: rule.priority,
      destinationType: rule.destinationType,
      executionKind,
      destinationId,
      destinationName,
      allocationMethod: rule.allocationMethod,
      allocationValue: rule.allocationValue,
      ruleStatus: rule.status,
      outcome: 'allocated',
      skipReason: null,
      requestedAmountMinor: requestedNum,
      allocatedAmountMinor: requestedNum,
      remainingBeforeMinor: remBeforeNum,
      remainingAfterMinor: remAfterNum,
      shortfallMinor: 0,
    });

    if (rule.destinationType === 'wallet' && walletTarget) {
      totalWalletBig += requestedBig;
      walletAllocations.push({
        ruleId: rule.id,
        ruleName: rule.name,
        priority: rule.priority,
        walletId: walletTarget.id,
        walletName: walletTarget.name,
        amountMinor: requestedNum,
        status: 'planned_internal_not_executed',
      });
    } else if (rule.destinationType === 'beneficiary' && beneficiaryTarget) {
      totalBeneficiaryBig += requestedBig;
      plannedBeneficiaryPayouts.push({
        ruleId: rule.id,
        ruleName: rule.name,
        priority: rule.priority,
        beneficiaryId: beneficiaryTarget.id,
        beneficiaryName: beneficiaryTarget.accountName,
        bankName: beneficiaryTarget.bankName,
        amountMinor: requestedNum,
        status: 'planned_external_not_initiated',
      });
    }
  }

  // Primary Conservation Invariant Check (exact BigInt equality)
  if (totalWalletBig + totalBeneficiaryBig + remainingBig !== inflowBig) {
    throw new AllocationEngineError(
      'Allocation conservation invariant failed.',
      500,
      'ALLOCATION_CONSERVATION_VIOLATION',
    );
  }

  const totalAllocatedToWalletsMinor = toSafeNumberFromBigInt(
    totalWalletBig,
    'Total wallet allocations',
  );
  const totalPlannedForBeneficiariesMinor = toSafeNumberFromBigInt(
    totalBeneficiaryBig,
    'Total planned beneficiary payouts',
  );
  const totalAllocatedMinor = toSafeNumberFromBigInt(
    totalWalletBig + totalBeneficiaryBig,
    'Total allocated amount',
  );
  const unallocatedRemainderMinor = toSafeNumberFromBigInt(
    remainingBig,
    'Unallocated remainder',
  );
  const totalRequestedCommitmentsMinor = toSafeNumberFromBigInt(
    totalRequestedBig,
    'Total requested commitments',
  );
  const isOvercommitted = totalRequestedBig > inflowBig;
  const overcommitmentMinor = isOvercommitted
    ? toSafeNumberFromBigInt(totalRequestedBig - inflowBig, 'Overcommitment amount')
    : 0;
  const shortfallAmountMinor = toSafeNumberFromBigInt(
    shortfallAmountBig,
    'Shortfall amount',
  );

  const walletPct = computeSlicePercentInteger(
    totalAllocatedToWalletsMinor,
    input.netInflowMinor,
  );
  const beneficiaryPct = computeSlicePercentInteger(
    totalPlannedForBeneficiariesMinor,
    input.netInflowMinor,
  );
  const remainderPct = Math.max(0, 100 - walletPct - beneficiaryPct);

  const partitionSlices: SalaryPartitionSliceDTO[] = [
    {
      label: 'Planned Wallet Allocations',
      category: 'wallets',
      amountMinor: totalAllocatedToWalletsMinor,
      percentage: walletPct,
      color: '#2563EB',
    },
    {
      label: 'Planned Beneficiary Payouts (Not Initiated)',
      category: 'beneficiaries',
      amountMinor: totalPlannedForBeneficiariesMinor,
      percentage: beneficiaryPct,
      color: '#0D9488',
    },
    {
      label: 'Unallocated Spendable Remainder',
      category: 'spend_remainder',
      amountMinor: unallocatedRemainderMinor,
      percentage: remainderPct,
      color: '#CBD5E1',
    },
  ];

  return {
    currency: SUPPORTED_ALLOCATION_CURRENCY,
    netInflowMinor: input.netInflowMinor,
    shortfallPolicy: SHORTFALL_POLICY,
    summary: {
      totalRequestedCommitmentsMinor,
      totalAllocatedMinor,
      totalAllocatedToWalletsMinor,
      totalPlannedForBeneficiariesMinor,
      unallocatedRemainderMinor,
      isOvercommitted,
      overcommitmentMinor,
      shortfallTriggered,
      shortfallRuleId,
      shortfallAmountMinor,
      evaluatedRulesCount: evaluations.length,
      allocatedRulesCount,
      skippedRulesCount,
    },
    evaluations,
    walletAllocations,
    plannedBeneficiaryPayouts,
    partitionSlices,
  };
}

/**
 * Determines the overall execution status from rule evaluations (PRD v1.2 FR-19):
 * - Intentionally paused rules (`RULE_PAUSED`) are excluded from applicable rules.
 * - `completed`: zero applicable rules, OR every applicable rule was allocated.
 * - `partially_completed`: at least one applicable rule was allocated AND at
 *   least one applicable rule was skipped (e.g. insufficient remaining funds,
 *   archived wallet, paused beneficiary, etc.).
 * - `failed`: one or more applicable active rules existed and ZERO succeeded.
 */
export function determineAllocationExecutionStatus(
  evaluations: AllocationRuleEvaluationDTO[],
): 'completed' | 'partially_completed' | 'failed' {
  const applicable = evaluations.filter(
    (ev) => ev.skipReason !== 'RULE_PAUSED' && ev.skipReason !== 'RULE_DRAFT',
  );
  if (applicable.length === 0) {
    return 'completed';
  }
  const allocatedCount = applicable.filter(
    (ev) => ev.outcome === 'allocated',
  ).length;
  const skippedApplicableCount = applicable.length - allocatedCount;

  if (allocatedCount === 0) {
    return 'failed';
  }
  if (skippedApplicableCount > 0) {
    return 'partially_completed';
  }
  return 'completed';
}
