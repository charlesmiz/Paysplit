import { describe, expect, it } from 'vitest';
import {
  AllocationEngineError,
  calculateSalaryAllocation,
  type AllocationBeneficiaryTarget,
  type AllocationRuleInput,
  type AllocationWalletTarget,
} from '../src/modules/allocations/allocation-engine.ts';
import {
  formatMinorToEditableNaira,
  parseNairaToMinorSafe,
} from '../src/shared/utilities/money.ts';

const WALLETS: Record<string, AllocationWalletTarget> = {
  'w-rent': { id: 'w-rent', name: 'Rent Vault', status: 'active' },
  'w-save': { id: 'w-save', name: 'Emergency Savings', status: 'active' },
  'w-arch': { id: 'w-arch', name: 'Archived Old Goal', status: 'archived' },
};

const BENEFICIARIES: Record<string, AllocationBeneficiaryTarget> = {
  'b-mom': {
    id: 'b-mom',
    accountName: 'Ngozi Okafor',
    bankName: 'GTBank',
    status: 'active',
  },
  'b-paused': {
    id: 'b-paused',
    accountName: 'Paused Recipient',
    bankName: 'Access Bank',
    status: 'paused',
  },
};

function assertConservationInvariant(
  result: ReturnType<typeof calculateSalaryAllocation>,
) {
  expect(
    result.summary.totalAllocatedToWalletsMinor +
      result.summary.totalPlannedForBeneficiariesMinor +
      result.summary.unallocatedRemainderMinor,
  ).toBe(result.netInflowMinor);
  expect(result.summary.totalAllocatedMinor).toBe(
    result.summary.totalAllocatedToWalletsMinor +
      result.summary.totalPlannedForBeneficiariesMinor,
  );
  expect(result.summary.unallocatedRemainderMinor).toBeGreaterThanOrEqual(0);
}

describe('Batch 3A Unit Suite — Provider-Independent Salary Allocation Engine & Money Parser', () => {
  it('enforces FR-19 skip_and_continue: skips unfundable higher-priority rules without partial fulfillment and continues evaluating subsequent lower-priority rules', () => {
    const rules: AllocationRuleInput[] = [
      {
        id: 'r-1',
        name: 'Rent Fixed',
        priority: 1,
        destinationType: 'wallet',
        walletId: 'w-rent',
        beneficiaryId: null,
        allocationMethod: 'fixed',
        allocationValue: 30_000_000, // ₦300,000
        status: 'active',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'r-2',
        name: 'Family Support Fixed',
        priority: 2,
        destinationType: 'beneficiary',
        walletId: null,
        beneficiaryId: 'b-mom',
        allocationMethod: 'fixed',
        allocationValue: 25_000_000, // ₦250,000 (exceeds remaining ₦200,000 -> skipped without partial fulfillment)
        status: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 'r-3',
        name: 'Small Savings Fixed',
        priority: 3,
        destinationType: 'wallet',
        walletId: 'w-save',
        beneficiaryId: null,
        allocationMethod: 'fixed',
        allocationValue: 5_000_000, // ₦50,000 (fits in remaining ₦200,000 -> funded under FR-19!)
        status: 'active',
        createdAt: '2026-01-03T00:00:00Z',
      },
    ];

    const res = calculateSalaryAllocation({
      netInflowMinor: 50_000_000, // ₦500,000
      rules,
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    assertConservationInvariant(res);
    expect(res.shortfallPolicy).toBe('skip_and_continue');
    expect(res.summary.totalRequestedCommitmentsMinor).toBe(60_000_000);
    expect(res.summary.isOvercommitted).toBe(true);
    expect(res.summary.overcommitmentMinor).toBe(10_000_000);
    expect(res.summary.shortfallTriggered).toBe(true);
    expect(res.summary.shortfallRuleId).toBe('r-2');
    expect(res.summary.shortfallAmountMinor).toBe(5_000_000); // ₦250k - ₦200k = ₦50k
    expect(res.summary.totalAllocatedToWalletsMinor).toBe(35_000_000); // ₦300k + ₦50k
    expect(res.summary.totalPlannedForBeneficiariesMinor).toBe(0);
    expect(res.summary.unallocatedRemainderMinor).toBe(15_000_000); // ₦500k - ₦350k

    expect(res.evaluations[0]).toMatchObject({
      ruleId: 'r-1',
      outcome: 'allocated',
      skipReason: null,
      requestedAmountMinor: 30_000_000,
      allocatedAmountMinor: 30_000_000,
      remainingBeforeMinor: 50_000_000,
      remainingAfterMinor: 20_000_000,
      shortfallMinor: 0,
    });
    expect(res.evaluations[1]).toMatchObject({
      ruleId: 'r-2',
      outcome: 'skipped',
      skipReason: 'INSUFFICIENT_REMAINING_FUNDS',
      requestedAmountMinor: 25_000_000,
      allocatedAmountMinor: 0,
      remainingBeforeMinor: 20_000_000,
      remainingAfterMinor: 20_000_000,
      shortfallMinor: 5_000_000,
    });
    expect(res.evaluations[2]).toMatchObject({
      ruleId: 'r-3',
      outcome: 'allocated',
      skipReason: null,
      requestedAmountMinor: 5_000_000,
      allocatedAmountMinor: 5_000_000,
      remainingBeforeMinor: 20_000_000,
      remainingAfterMinor: 15_000_000,
      shortfallMinor: 0,
    });
  });

  it('skips paused rules, archived wallets, paused beneficiaries, and missing destinations without consuming funds or triggering shortfall', () => {
    const rules: AllocationRuleInput[] = [
      {
        id: 'r-paused',
        name: 'Paused Rule',
        priority: 1,
        destinationType: 'wallet',
        walletId: 'w-rent',
        beneficiaryId: null,
        allocationMethod: 'fixed',
        allocationValue: 99_000_000,
        status: 'paused',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'r-archived-wallet',
        name: 'Archived Goal',
        priority: 2,
        destinationType: 'wallet',
        walletId: 'w-arch',
        beneficiaryId: null,
        allocationMethod: 'fixed',
        allocationValue: 99_000_000,
        status: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 'r-paused-ben',
        name: 'Paused Beneficiary',
        priority: 3,
        destinationType: 'beneficiary',
        walletId: null,
        beneficiaryId: 'b-paused',
        allocationMethod: 'fixed',
        allocationValue: 99_000_000,
        status: 'active',
        createdAt: '2026-01-03T00:00:00Z',
      },
      {
        id: 'r-missing-dest',
        name: 'Deleted Destination',
        priority: 4,
        destinationType: 'wallet',
        walletId: 'w-does-not-exist',
        beneficiaryId: null,
        allocationMethod: 'fixed',
        allocationValue: 99_000_000,
        status: 'active',
        createdAt: '2026-01-04T00:00:00Z',
      },
      {
        id: 'r-valid',
        name: 'Active Savings',
        priority: 5,
        destinationType: 'wallet',
        walletId: 'w-save',
        beneficiaryId: null,
        allocationMethod: 'fixed',
        allocationValue: 10_000_000, // ₦100,000
        status: 'active',
        createdAt: '2026-01-05T00:00:00Z',
      },
    ];

    const res = calculateSalaryAllocation({
      netInflowMinor: 25_000_000, // ₦250,000
      rules,
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    assertConservationInvariant(res);
    expect(res.summary.shortfallTriggered).toBe(false);
    expect(res.evaluations.map((e) => [e.ruleId, e.outcome, e.skipReason])).toEqual([
      ['r-paused', 'skipped', 'RULE_PAUSED'],
      ['r-archived-wallet', 'skipped', 'WALLET_ARCHIVED'],
      ['r-paused-ben', 'skipped', 'BENEFICIARY_PAUSED'],
      ['r-missing-dest', 'skipped', 'INVALID_DESTINATION'],
      ['r-valid', 'allocated', null],
    ]);
    expect(res.summary.totalAllocatedToWalletsMinor).toBe(10_000_000);
    expect(res.summary.unallocatedRemainderMinor).toBe(15_000_000);
  });

  it('skips missing beneficiaries without consuming funds or triggering shortfall', () => {
    const rules: AllocationRuleInput[] = [
      {
        id: 'r-missing-ben',
        name: 'Removed Beneficiary Payout',
        priority: 1,
        destinationType: 'beneficiary',
        walletId: null,
        beneficiaryId: 'b-does-not-exist',
        allocationMethod: 'fixed',
        allocationValue: 40_000_000,
        status: 'active',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'r-valid-ben',
        name: 'Active Family Payout',
        priority: 2,
        destinationType: 'beneficiary',
        walletId: null,
        beneficiaryId: 'b-mom',
        allocationMethod: 'fixed',
        allocationValue: 10_000_000,
        status: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
    ];

    const res = calculateSalaryAllocation({
      netInflowMinor: 25_000_000,
      rules,
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    assertConservationInvariant(res);
    expect(res.summary.shortfallTriggered).toBe(false);
    expect(res.evaluations[0]).toMatchObject({
      ruleId: 'r-missing-ben',
      destinationType: 'beneficiary',
      destinationId: 'b-does-not-exist',
      destinationName: 'Unavailable Beneficiary',
      outcome: 'skipped',
      skipReason: 'INVALID_DESTINATION',
      requestedAmountMinor: 0,
      allocatedAmountMinor: 0,
      remainingBeforeMinor: 25_000_000,
      remainingAfterMinor: 25_000_000,
      shortfallMinor: 0,
    });
    expect(res.evaluations[1]).toMatchObject({
      ruleId: 'r-valid-ben',
      outcome: 'allocated',
      skipReason: null,
      allocatedAmountMinor: 10_000_000,
    });
    expect(res.plannedBeneficiaryPayouts).toHaveLength(1);
    expect(res.summary.totalPlannedForBeneficiariesMinor).toBe(10_000_000);
    expect(res.summary.unallocatedRemainderMinor).toBe(15_000_000);
  });

  it('skips rules with invalid, null, or mismatched wallet/beneficiary destinations as INVALID_DESTINATION without halting subsequent rules', () => {
    const rules: AllocationRuleInput[] = [
      {
        id: 'r-wallet-null-id',
        name: 'Wallet With Null ID',
        priority: 1,
        destinationType: 'wallet',
        walletId: null,
        beneficiaryId: 'b-mom', // mismatched foreign key for wallet destination
        allocationMethod: 'fixed',
        allocationValue: 90_000_000,
        status: 'active',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'r-ben-null-id',
        name: 'Beneficiary With Null ID',
        priority: 2,
        destinationType: 'beneficiary',
        walletId: 'w-rent', // mismatched foreign key for beneficiary destination
        beneficiaryId: null,
        allocationMethod: 'percentage',
        allocationValue: 5000,
        status: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 'r-valid-after-invalid',
        name: 'Valid Rent Allocation',
        priority: 3,
        destinationType: 'wallet',
        walletId: 'w-rent',
        beneficiaryId: null,
        allocationMethod: 'fixed',
        allocationValue: 12_000_000,
        status: 'active',
        createdAt: '2026-01-03T00:00:00Z',
      },
    ];

    const res = calculateSalaryAllocation({
      netInflowMinor: 30_000_000,
      rules,
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    assertConservationInvariant(res);
    expect(res.summary.shortfallTriggered).toBe(false);
    expect(res.summary.totalRequestedCommitmentsMinor).toBe(12_000_000);
    expect(res.evaluations.map((e) => [e.ruleId, e.outcome, e.skipReason])).toEqual([
      ['r-wallet-null-id', 'skipped', 'INVALID_DESTINATION'],
      ['r-ben-null-id', 'skipped', 'INVALID_DESTINATION'],
      ['r-valid-after-invalid', 'allocated', null],
    ]);
    expect(res.summary.totalAllocatedToWalletsMinor).toBe(12_000_000);
    expect(res.summary.totalPlannedForBeneficiariesMinor).toBe(0);
    expect(res.summary.unallocatedRemainderMinor).toBe(18_000_000);
  });

  it('leaves the entire inflow unallocated when there are no split rules or no active split rules', () => {
    const emptyRes = calculateSalaryAllocation({
      netInflowMinor: 45_000_000,
      rules: [],
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    assertConservationInvariant(emptyRes);
    expect(emptyRes.summary).toMatchObject({
      totalRequestedCommitmentsMinor: 0,
      totalAllocatedMinor: 0,
      totalAllocatedToWalletsMinor: 0,
      totalPlannedForBeneficiariesMinor: 0,
      unallocatedRemainderMinor: 45_000_000,
      isOvercommitted: false,
      overcommitmentMinor: 0,
      shortfallTriggered: false,
      shortfallRuleId: null,
      shortfallAmountMinor: 0,
      evaluatedRulesCount: 0,
      allocatedRulesCount: 0,
      skippedRulesCount: 0,
    });
    expect(emptyRes.evaluations).toEqual([]);
    expect(emptyRes.walletAllocations).toEqual([]);
    expect(emptyRes.plannedBeneficiaryPayouts).toEqual([]);

    const allPausedRes = calculateSalaryAllocation({
      netInflowMinor: 45_000_000,
      rules: [
        {
          id: 'r-paused-only-1',
          name: 'Paused Rent',
          priority: 1,
          destinationType: 'wallet',
          walletId: 'w-rent',
          beneficiaryId: null,
          allocationMethod: 'percentage',
          allocationValue: 4000,
          status: 'paused',
          createdAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'r-paused-only-2',
          name: 'Paused Family Support',
          priority: 2,
          destinationType: 'beneficiary',
          walletId: null,
          beneficiaryId: 'b-mom',
          allocationMethod: 'fixed',
          allocationValue: 15_000_000,
          status: 'paused',
          createdAt: '2026-01-02T00:00:00Z',
        },
      ],
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    assertConservationInvariant(allPausedRes);
    expect(allPausedRes.summary).toMatchObject({
      totalRequestedCommitmentsMinor: 0,
      totalAllocatedMinor: 0,
      totalAllocatedToWalletsMinor: 0,
      totalPlannedForBeneficiariesMinor: 0,
      unallocatedRemainderMinor: 45_000_000,
      shortfallTriggered: false,
      evaluatedRulesCount: 2,
      allocatedRulesCount: 0,
      skippedRulesCount: 2,
    });
    expect(allPausedRes.evaluations.map((e) => [e.ruleId, e.outcome, e.skipReason])).toEqual([
      ['r-paused-only-1', 'skipped', 'RULE_PAUSED'],
      ['r-paused-only-2', 'skipped', 'RULE_PAUSED'],
    ]);
    expect(allPausedRes.walletAllocations).toEqual([]);
    expect(allPausedRes.plannedBeneficiaryPayouts).toEqual([]);
  });

  it('computes all percentage rules against the original confirmed net inflow (not reducing balance) and handles mixed fixed+percentage overcommitment', () => {
    const rules: AllocationRuleInput[] = [
      {
        id: 'r-fixed',
        name: 'Rent Fixed',
        priority: 1,
        destinationType: 'wallet',
        walletId: 'w-rent',
        beneficiaryId: null,
        allocationMethod: 'fixed',
        allocationValue: 40_000_000, // ₦400,000 (40% of ₦1M)
        status: 'active',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'r-pct-1',
        name: 'Savings 30%',
        priority: 2,
        destinationType: 'wallet',
        walletId: 'w-save',
        beneficiaryId: null,
        allocationMethod: 'percentage',
        allocationValue: 3000, // 30% of original ₦1,000,000 = ₦300,000 (NOT 30% of remaining ₦600k = ₦180k!)
        status: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 'r-pct-2',
        name: 'Family 40%',
        priority: 3,
        destinationType: 'beneficiary',
        walletId: null,
        beneficiaryId: 'b-mom',
        allocationMethod: 'percentage',
        allocationValue: 4000, // 40% of original ₦1,000,000 = ₦400,000 (exceeds remaining ₦300,000!)
        status: 'active',
        createdAt: '2026-01-03T00:00:00Z',
      },
    ];

    // Active pct sum is 7000 bps (<= 10000), but fixed + pct = ₦1,100,000 > ₦1,000,000!
    const res = calculateSalaryAllocation({
      netInflowMinor: 100_000_000, // ₦1,000,000
      rules,
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    assertConservationInvariant(res);
    expect(res.evaluations[1].requestedAmountMinor).toBe(30_000_000);
    expect(res.evaluations[1].allocatedAmountMinor).toBe(30_000_000);
    expect(res.evaluations[2].requestedAmountMinor).toBe(40_000_000);
    expect(res.evaluations[2].outcome).toBe('skipped');
    expect(res.evaluations[2].skipReason).toBe('INSUFFICIENT_REMAINING_FUNDS');
    expect(res.evaluations[2].shortfallMinor).toBe(10_000_000);

    expect(res.summary.totalRequestedCommitmentsMinor).toBe(110_000_000);
    expect(res.summary.isOvercommitted).toBe(true);
    expect(res.summary.overcommitmentMinor).toBe(10_000_000);
    expect(res.summary.totalAllocatedToWalletsMinor).toBe(70_000_000);
    expect(res.summary.totalPlannedForBeneficiariesMinor).toBe(0);
    expect(res.summary.unallocatedRemainderMinor).toBe(30_000_000);
  });

  it('allows exact 10,000 basis-point boundary (100%) and rejects 10,001 basis points', () => {
    const exact100 = calculateSalaryAllocation({
      netInflowMinor: 10_001, // ₦100.01 (indivisible by 3 to also verify kobo conservation!)
      rules: [
        {
          id: 'r-a',
          name: 'Third A',
          priority: 1,
          destinationType: 'wallet',
          walletId: 'w-rent',
          beneficiaryId: null,
          allocationMethod: 'percentage',
          allocationValue: 3333,
          status: 'active',
          createdAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'r-b',
          name: 'Third B',
          priority: 2,
          destinationType: 'wallet',
          walletId: 'w-save',
          beneficiaryId: null,
          allocationMethod: 'percentage',
          allocationValue: 3333,
          status: 'active',
          createdAt: '2026-01-02T00:00:00Z',
        },
        {
          id: 'r-c',
          name: 'Third C',
          priority: 3,
          destinationType: 'beneficiary',
          walletId: null,
          beneficiaryId: 'b-mom',
          allocationMethod: 'percentage',
          allocationValue: 3334, // 3333 + 3333 + 3334 = 10,000 bps exact!
          status: 'active',
          createdAt: '2026-01-03T00:00:00Z',
        },
      ],
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    // floor(10001*3333/10000) = 3333, floor(10001*3333/10000) = 3333, floor(10001*3334/10000) = 3334 -> sum 10000, remainder = 1 kobo conserved!
    expect(exact100.evaluations.map((e) => e.allocatedAmountMinor)).toEqual([
      3333, 3333, 3334,
    ]);
    expect(exact100.summary.unallocatedRemainderMinor).toBe(1);
    assertConservationInvariant(exact100);

    // 10,001 bps MUST be rejected
    expect(() =>
      calculateSalaryAllocation({
        netInflowMinor: 100_000,
        rules: [
          {
            id: 'r-over-1',
            name: 'Rule 1',
            priority: 1,
            destinationType: 'wallet',
            walletId: 'w-rent',
            beneficiaryId: null,
            allocationMethod: 'percentage',
            allocationValue: 6000,
            status: 'active',
            createdAt: '2026-01-01T00:00:00Z',
          },
          {
            id: 'r-over-2',
            name: 'Rule 2',
            priority: 2,
            destinationType: 'wallet',
            walletId: 'w-save',
            beneficiaryId: null,
            allocationMethod: 'percentage',
            allocationValue: 4001,
            status: 'active',
            createdAt: '2026-01-02T00:00:00Z',
          },
        ],
        walletsById: WALLETS,
        beneficiariesById: BENEFICIARIES,
      }),
    ).toThrow(AllocationEngineError);
  });

  it('maintains exact BigInt integer precision on very large valid minor-unit amounts where IEEE-754 float math would drift', () => {
    // 9,000,000,000,000,003 is a valid safe integer (<= Number.MAX_SAFE_INTEGER = 9,007,199,254,740,991).
    // Multiplying by 3333 in Number overflows 2^53 and loses low-order digits, whereas BigInt is exact!
    const hugeInflow = 9_000_000_000_000_003;
    const expectedBps3333 = Number((BigInt(hugeInflow) * 3333n) / 10000n);
    const expectedBps6667 = Number((BigInt(hugeInflow) * 6667n) / 10000n);

    const res = calculateSalaryAllocation({
      netInflowMinor: hugeInflow,
      rules: [
        {
          id: 'r-big-1',
          name: 'Big Wallet Split',
          priority: 1,
          destinationType: 'wallet',
          walletId: 'w-rent',
          beneficiaryId: null,
          allocationMethod: 'percentage',
          allocationValue: 3333,
          status: 'active',
          createdAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'r-big-2',
          name: 'Big Beneficiary Split',
          priority: 2,
          destinationType: 'beneficiary',
          walletId: null,
          beneficiaryId: 'b-mom',
          allocationMethod: 'percentage',
          allocationValue: 6667,
          status: 'active',
          createdAt: '2026-01-02T00:00:00Z',
        },
      ],
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    expect(res.summary.totalAllocatedToWalletsMinor).toBe(expectedBps3333);
    expect(res.summary.totalPlannedForBeneficiariesMinor).toBe(expectedBps6667);
    assertConservationInvariant(res);
  });

  it('handles percentage results that truncate to zero kobo explicitly without creating invalid allocations or stopping later rules', () => {
    // On 50 kobo (₦0.50), 1% (100 bps) => floor(50 * 100 / 10000) = 0 kobo!
    const res = calculateSalaryAllocation({
      netInflowMinor: 50,
      rules: [
        {
          id: 'r-tiny-pct',
          name: '1% Micro Rule',
          priority: 1,
          destinationType: 'wallet',
          walletId: 'w-rent',
          beneficiaryId: null,
          allocationMethod: 'percentage',
          allocationValue: 100, // 1.00% -> 0 kobo
          status: 'active',
          createdAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'r-half',
          name: '50% Savings',
          priority: 2,
          destinationType: 'wallet',
          walletId: 'w-save',
          beneficiaryId: null,
          allocationMethod: 'percentage',
          allocationValue: 5000, // 50.00% -> 25 kobo
          status: 'active',
          createdAt: '2026-01-02T00:00:00Z',
        },
      ],
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    assertConservationInvariant(res);
    expect(res.evaluations[0]).toMatchObject({
      ruleId: 'r-tiny-pct',
      outcome: 'skipped',
      skipReason: 'ZERO_COMPUTED_AMOUNT',
      requestedAmountMinor: 0,
      allocatedAmountMinor: 0,
    });
    expect(res.evaluations[1]).toMatchObject({
      ruleId: 'r-half',
      outcome: 'allocated',
      allocatedAmountMinor: 25,
    });
    expect(res.walletAllocations).toHaveLength(1);
    expect(res.summary.unallocatedRemainderMinor).toBe(25);
  });

  it('breaks priority ties deterministically by createdAt ASC then id ASC', () => {
    const res = calculateSalaryAllocation({
      netInflowMinor: 10_000,
      rules: [
        {
          id: 'r-z',
          name: 'Rule Z',
          priority: 1,
          destinationType: 'wallet',
          walletId: 'w-rent',
          beneficiaryId: null,
          allocationMethod: 'fixed',
          allocationValue: 4_000,
          status: 'active',
          createdAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'r-a',
          name: 'Rule A',
          priority: 1,
          destinationType: 'wallet',
          walletId: 'w-save',
          beneficiaryId: null,
          allocationMethod: 'fixed',
          allocationValue: 4_000,
          status: 'active',
          createdAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'r-early',
          name: 'Rule Earlier',
          priority: 1,
          destinationType: 'beneficiary',
          walletId: null,
          beneficiaryId: 'b-mom',
          allocationMethod: 'fixed',
          allocationValue: 3_000,
          status: 'active',
          createdAt: '2025-12-31T23:59:59Z',
        },
      ],
      walletsById: WALLETS,
      beneficiariesById: BENEFICIARIES,
    });

    // Order MUST be: r-early (3k), r-a (4k), r-z (4k -> shortfall against 3k remaining)
    expect(res.evaluations.map((e) => [e.ruleId, e.outcome])).toEqual([
      ['r-early', 'allocated'],
      ['r-a', 'allocated'],
      ['r-z', 'skipped'],
    ]);
    expect(res.evaluations[2].skipReason).toBe('INSUFFICIENT_REMAINING_FUNDS');
    assertConservationInvariant(res);
  });

  it('rejects zero, negative, non-integer, NaN inflows and non-NGN currencies', () => {
    for (const bad of [0, -100, 12.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        calculateSalaryAllocation({
          netInflowMinor: bad,
          rules: [],
          walletsById: WALLETS,
          beneficiariesById: BENEFICIARIES,
        }),
      ).toThrow(/positive safe integer/i);
    }

    expect(() =>
      calculateSalaryAllocation({
        netInflowMinor: 100_000,
        currency: 'USD',
        rules: [],
        walletsById: WALLETS,
        beneficiariesById: BENEFICIARIES,
      }),
    ).toThrow(/Only NGN is supported/i);
  });

  it('parses Naira inputs to exact kobo via decimal-safe BigInt parsing without float drift', () => {
    expect(parseNairaToMinorSafe('19.99')).toEqual({ ok: true, minor: 1999 });
    expect(parseNairaToMinorSafe('500,000.5')).toEqual({
      ok: true,
      minor: 50_000_050,
    });
    expect(parseNairaToMinorSafe('₦1,250,000.01')).toEqual({
      ok: true,
      minor: 125_000_001,
    });
    expect(parseNairaToMinorSafe('0.01')).toEqual({ ok: true, minor: 1 });
    expect(parseNairaToMinorSafe('0')).toMatchObject({
      ok: false,
      code: 'NON_POSITIVE_AMOUNT',
    });
    expect(parseNairaToMinorSafe('-100')).toMatchObject({
      ok: false,
      code: 'NON_POSITIVE_AMOUNT',
    });
    expect(parseNairaToMinorSafe('10.123')).toMatchObject({
      ok: false,
      code: 'TOO_MANY_DECIMAL_PLACES',
    });
    expect(parseNairaToMinorSafe('1e6')).toMatchObject({
      ok: false,
      code: 'INVALID_AMOUNT_FORMAT',
    });
    expect(formatMinorToEditableNaira(50_000_050)).toBe('500000.50');
    expect(formatMinorToEditableNaira(50_000_000)).toBe('500000');
  });
});
