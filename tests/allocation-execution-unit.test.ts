import { describe, expect, it } from 'vitest';
import { executeSplitSchema } from '../src/lib/validation/finance.ts';
import { computeBalancesFromRows } from '../src/modules/finance/ledger.service.ts';

describe('Batch 3B Unit — Execution Request Schema & Account-Scoped Ledger Accounting', () => {
  describe('executeSplitSchema strict input contract', () => {
    it('accepts a valid inflowId UUID or providerTransactionRef', () => {
      const byId = executeSplitSchema.safeParse({
        inflowId: '11111111-1111-4111-8111-111111111111',
      });
      expect(byId.success).toBe(true);

      const byRef = executeSplitSchema.safeParse({
        providerTransactionRef: 'HP-TXN-2026-001',
      });
      expect(byRef.success).toBe(true);
    });

    it('rejects empty bodies, ambiguous dual identifiers, and arbitrary client-supplied amounts', () => {
      expect(executeSplitSchema.safeParse({}).success).toBe(false);

      expect(
        executeSplitSchema.safeParse({
          inflowId: '11111111-1111-4111-8111-111111111111',
          providerTransactionRef: 'HP-TXN-2026-001',
        }).success,
      ).toBe(false);

      // Strict schema MUST reject arbitrary salary amount or balance overrides from client
      expect(
        executeSplitSchema.safeParse({
          inflowId: '11111111-1111-4111-8111-111111111111',
          netInflowMinor: 99_999_999,
        }).success,
      ).toBe(false);

      expect(
        executeSplitSchema.safeParse({
          providerTransactionRef: 'HP-TXN-2026-001',
          amountMinor: 50_000_000,
        }).success,
      ).toBe(false);
    });
  });

  describe('computeBalancesFromRows spendable vs wallet vs beneficiary_reserve separation', () => {
    it('strictly separates spendable balance, internal wallet savings, reserved beneficiary commitments, and settled payouts', () => {
      const balances = computeBalancesFromRows(
        [
          // Confirmed salary inflow of ₦500,000 (50,000,000 kobo)
          {
            direction: 'credit',
            destinationType: 'salary_account',
            destinationId: null,
            amountMinor: 50_000_000,
            status: 'confirmed',
          },
          // Internal wallet allocation: DR salary_account ₦150,000 / CR wallet-1 ₦150,000
          {
            direction: 'debit',
            destinationType: 'salary_account',
            destinationId: null,
            amountMinor: 15_000_000,
            status: 'confirmed',
          },
          {
            direction: 'credit',
            destinationType: 'wallet',
            destinationId: 'wallet-1',
            amountMinor: 15_000_000,
            status: 'confirmed',
          },
          // Beneficiary reservation: DR salary_account ₦100,000 / CR beneficiary_reserve ben-1 ₦100,000
          {
            direction: 'debit',
            destinationType: 'salary_account',
            destinationId: null,
            amountMinor: 10_000_000,
            status: 'confirmed',
          },
          {
            direction: 'credit',
            destinationType: 'beneficiary_reserve',
            destinationId: 'ben-1',
            amountMinor: 10_000_000,
            status: 'confirmed',
          },
          // Pending and failed rows MUST NOT affect confirmed balances
          {
            direction: 'credit',
            destinationType: 'salary_account',
            destinationId: null,
            amountMinor: 99_000_000,
            status: 'pending',
          },
          {
            direction: 'credit',
            destinationType: 'wallet',
            destinationId: 'wallet-1',
            amountMinor: 5_000_000,
            status: 'failed',
          },
        ],
        [
          { amountMinor: 50_000_000, status: 'confirmed' },
          { amountMinor: 99_000_000, status: 'pending' },
        ],
      );

      expect(balances.spendableBalanceMinor).toBe(25_000_000);
      expect(balances.salaryAccountBalanceMinor).toBe(25_000_000);
      expect(balances.totalWalletLedgerBalanceMinor).toBe(15_000_000);
      expect(balances.walletBalancesById['wallet-1']).toBe(15_000_000);
      expect(balances.reservedBeneficiaryBalanceMinor).toBe(10_000_000);
      expect(balances.reservedBeneficiaryBalancesById['ben-1']).toBe(
        10_000_000,
      );
      // Settled external beneficiary payout remains strictly zero in Batch 3B
      expect(balances.beneficiaryPayoutLedgerMinor).toBe(0);
      // Total customer holdings inside PaySplit = spendable + wallets + reserved = ₦500,000
      expect(balances.totalCustomerHoldingsMinor).toBe(50_000_000);
      expect(
        balances.spendableBalanceMinor +
          balances.totalWalletLedgerBalanceMinor +
          balances.reservedBeneficiaryBalanceMinor +
          balances.beneficiaryPayoutLedgerMinor,
      ).toBe(50_000_000);
    });
  });
});
