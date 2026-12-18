import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withSystemAuthDbContext } from '../src/db/index.ts';
import {
  allocationExecutions,
  beneficiaryReservations,
  kycVerifications,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  rateLimitBuckets,
  salaryCollectionAccounts,
  salaryInflows,
  wallets,
} from '../src/db/schema.ts';
import { executeSalaryAllocationForCustomer } from '../src/modules/allocations/allocation.service.ts';
import {
  ensureSystemLedgerAccount,
  postDoubleEntryJournal,
} from '../src/modules/finance/ledger.service.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const createdEmails: string[] = [];

const LOOPBACK_RATE_KEYS = [
  'register-ip:127.0.0.1',
  'register-ip:::1',
  'register-ip:::ffff:127.0.0.1',
];

function makeEmail(prefix: string): string {
  const email = `${prefix}_${runSuffix}@batch3b.paysplit.test`;
  createdEmails.push(email);
  return email;
}

async function registerCustomer(
  prefix: string,
  opts: { verifyEmail?: boolean; makeFinanciallyEligible?: boolean } = {},
) {
  const email = makeEmail(prefix);
  const password = 'Batch3BPassword!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'Adaeze',
      lastName: 'Okonkwo',
      email,
      password,
      confirmPassword: password,
    });
  expect(reg.status).toBe(201);

  const profileId = reg.body.data.profile.id as string;
  const sessionToken = reg.body.sessionToken as string;

  if (opts.verifyEmail !== false) {
    const verifyToken = new URL(
      reg.body.previewVerificationPath,
      'http://localhost:3000',
    ).searchParams.get('token')!;
    const vRes = await request(app)
      .post('/api/v1/auth/verify-email')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ token: verifyToken });
    expect(vRes.status).toBe(200);
  }

  let salaryAccountId: string | null = null;

  if (opts.makeFinanciallyEligible) {
    salaryAccountId = await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(profiles)
        .set({
          countryCode: '+234',
          phoneNumber: '8012345678',
          accountStatus: 'active',
        })
        .where(eq(profiles.id, profileId));

      await tx
        .update(onboardingProgress)
        .set({
          profileBasicsCompleted: true,
          currentStep: 'completed',
          completedAt: new Date(),
        })
        .where(eq(onboardingProgress.profileId, profileId));

      await tx
        .insert(kycVerifications)
        .values({
          profileId,
          status: 'approved',
          overallStatus: 'APPROVED',
          identityType: 'BVN',
          identityStatus: 'APPROVED',
          identityMaskedValue: '*******1234',
          livenessStatus: 'APPROVED',
          faceMatchStatus: 'APPROVED',
          identityVerifiedAt: new Date(),
          livenessVerifiedAt: new Date(),
          faceMatchVerifiedAt: new Date(),
          reviewedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: kycVerifications.profileId,
          set: {
            status: 'approved',
            overallStatus: 'APPROVED',
            identityType: 'BVN',
            identityStatus: 'APPROVED',
            identityMaskedValue: '*******1234',
            livenessStatus: 'APPROVED',
            faceMatchStatus: 'APPROVED',
            identityVerifiedAt: new Date(),
            livenessVerifiedAt: new Date(),
            faceMatchVerifiedAt: new Date(),
            reviewedAt: new Date(),
          },
        });

      const [acct] = await tx
        .insert(salaryCollectionAccounts)
        .values({
          profileId,
          providerName: 'hepaid',
          providerAccountId: `hp_acct_${prefix}_${runSuffix}`,
          providerCustomerId: `hp_cust_${prefix}_${runSuffix}`,
          bankName: 'Wema Bank',
          bankCode: '035',
          accountNumber: `90${Math.floor(10000000 + Math.random() * 89999999)}`,
          accountName: 'Adaeze Okonkwo',
          currency: 'NGN',
          status: 'active',
          provisionedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: salaryCollectionAccounts.profileId,
          set: {
            status: 'active',
            bankName: 'Wema Bank',
            accountName: 'Adaeze Okonkwo',
            provisionedAt: new Date(),
          },
        })
        .returning({ id: salaryCollectionAccounts.id });

      return acct.id;
    });
  }

  return { profileId, sessionToken, email, salaryAccountId };
}

/**
 * Seeds a salary_inflows row (and matching confirmed salary_account ledger credit when status === 'confirmed')
 * directly in PostgreSQL without calling any external HePaid/Dojah HTTP API.
 */
async function seedSalaryInflow(params: {
  profileId: string;
  salaryAccountId: string;
  netAmountMinor: number;
  status: 'confirmed' | 'pending' | 'reversed' | 'failed';
  providerRef: string;
  senderName?: string;
}) {
  return withSystemAuthDbContext(async (tx) => {
    const [inflow] = await tx
      .insert(salaryInflows)
      .values({
        profileId: params.profileId,
        salaryAccountId: params.salaryAccountId,
        providerName: 'hepaid',
        providerTransactionRef: params.providerRef,
        providerEventId: `evt_${params.providerRef}`,
        grossAmountMinor: params.netAmountMinor,
        providerFeeMinor: 0,
        netAmountMinor: params.netAmountMinor,
        amountMinor: params.netAmountMinor,
        currency: 'NGN',
        payerName: params.senderName ?? 'Acme Payroll Ltd',
        narration: 'Monthly Salary Credit',
        status: params.status,
        confirmedAt: params.status === 'confirmed' ? new Date() : null,
      })
      .returning();

    if (params.status === 'confirmed') {
      const clearingAccount = await ensureSystemLedgerAccount(tx, {
        accountType: 'provider_collection_clearing',
        providerName: 'hepaid',
        providerProductId: null,
        providerMode: 'Test',
        currency: 'NGN',
      });

      await postDoubleEntryJournal(tx, {
        profileId: params.profileId,
        journalType: 'salary_inflow',
        currency: 'NGN',
        status: 'confirmed',
        inflowId: inflow.id,
        providerReference: params.providerRef,
        description: `Confirmed salary inflow ${params.providerRef}`,
        legs: [
          {
            ownerScope: 'system',
            profileId: null,
            ledgerAccountId: clearingAccount.id,
            relatedProfileId: params.profileId,
            reference: `SAL-CLR-${params.providerRef}`,
            direction: 'debit',
            entryType: 'salary_inflow',
            category: 'Provider Collection Clearing',
            destinationType: 'provider_collection_clearing',
            destinationId: clearingAccount.id,
            destinationLabel: clearingAccount.name,
            amountMinor: params.netAmountMinor,
            inflowId: inflow.id,
            providerReference: params.providerRef,
            status: 'confirmed',
            narration: 'Provider collection clearing debit',
          },
          {
            ownerScope: 'customer',
            profileId: params.profileId,
            reference: `SAL-IN-${params.providerRef}`,
            direction: 'credit',
            entryType: 'salary_inflow',
            category: 'Salary Inflow',
            destinationType: 'salary_account',
            destinationId: params.salaryAccountId,
            destinationLabel: 'Dedicated Salary Account',
            amountMinor: params.netAmountMinor,
            inflowId: inflow.id,
            providerReference: params.providerRef,
            status: 'confirmed',
            narration: 'Confirmed salary deposit',
          },
        ],
      });
    }

    return inflow;
  });
}

async function assertDoubleEntryLedgerBalancedForProfile(profileId: string) {
  const customerRows = await withSystemAuthDbContext((tx) =>
    tx
      .select({ journalGroupId: ledgerTransactions.journalGroupId })
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.profileId, profileId)),
  );

  const journalIds = Array.from(
    new Set(customerRows.map((r) => r.journalGroupId)),
  );
  if (journalIds.length === 0) return;

  const allJournalRows = await withSystemAuthDbContext((tx) =>
    tx
      .select()
      .from(ledgerTransactions)
      .where(inArray(ledgerTransactions.journalGroupId, journalIds)),
  );

  const byGroup = new Map<
    string,
    { legCount: number; debits: number; credits: number; entryTypes: Set<string> }
  >();
  for (const r of allJournalRows) {
    const g = byGroup.get(r.journalGroupId) ?? {
      legCount: 0,
      debits: 0,
      credits: 0,
      entryTypes: new Set<string>(),
    };
    g.legCount += 1;
    if (r.direction === 'debit') g.debits += Number(r.amountMinor);
    else g.credits += Number(r.amountMinor);
    g.entryTypes.add(r.entryType);
    byGroup.set(r.journalGroupId, g);
  }

  expect(byGroup.size).toBe(journalIds.length);
  for (const [, group] of byGroup.entries()) {
    // ZERO exemptions: EVERY journal group (including salary_inflow, wallet_allocation,
    // and beneficiary_reservation) MUST have >= 2 legs and exact SUM(debits) === SUM(credits).
    expect(group.legCount).toBeGreaterThanOrEqual(2);
    expect(group.debits).toBeGreaterThan(0);
    expect(group.debits).toBe(group.credits);
  }
}

beforeAll(async () => {
  await withSystemAuthDbContext(async (tx) => {
    await tx
      .delete(rateLimitBuckets)
      .where(inArray(rateLimitBuckets.bucketKey, LOOPBACK_RATE_KEYS));
  });
});

afterAll(async () => {
  await withSystemAuthDbContext(async (tx) => {
    await tx
      .delete(rateLimitBuckets)
      .where(inArray(rateLimitBuckets.bucketKey, LOOPBACK_RATE_KEYS));
  });
});

describe(
  'Batch 3B Live PostgreSQL & API Integration — Internal Financial Allocation Execution, Beneficiary Reservations, Ledger Integrity & Concurrency',
  { timeout: 45_000 },
  () => {
    it('executes single & multiple internal wallet allocations, mixed wallet + beneficiary reservations, preserves spendable remainder & conservation, and blocks spending reserved beneficiary funds', async () => {
      const cust = await registerCustomer('mixed_exec', {
        makeFinanciallyEligible: true,
      });

      // Create 2 active wallets + 1 archived wallet + 1 active beneficiary + 1 paused beneficiary
      const wRent = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Rent Vault', category: 'Rent & Housing', accentColor: '#2563EB' });
      const wEmergency = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Emergency Fund', category: 'Savings', accentColor: '#0D9488' });
      const wArchived = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Old Vault', category: 'Other', accentColor: '#64748B' });
      await request(app)
        .patch(`/api/v1/wallets/${wArchived.body.data.id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ status: 'archived' });

      const benActive = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          bankName: 'GTBank',
          bankCode: '058',
          accountNumber: '0123456789',
          accountName: 'Chinedu Okonkwo',
          category: 'Family',
        });
      const benPaused = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          bankName: 'Access Bank',
          bankCode: '044',
          accountNumber: '0987654321',
          accountName: 'Paused Landlord',
          category: 'Rent',
        });
      await request(app)
        .patch(`/api/v1/beneficiaries/${benPaused.body.data.id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ status: 'paused' });

      // Configure mixed fixed + percentage rules with archived wallet & paused beneficiary
      // Confirmed inflow will be ₦1,000,000 (100,000,000 kobo):
      // P1: Archived wallet ₦500,000 -> SKIPPED (WALLET_ARCHIVED)
      // P2: Paused beneficiary ₦300,000 -> SKIPPED (BENEFICIARY_PAUSED)
      // P3: Rent Vault 25% -> ₦250,000 (25,000,000 kobo)
      // P4: Emergency Fund fixed ₦150,000 (15,000,000 kobo)
      // P5: Chinedu Okonkwo (Beneficiary) 20% -> ₦200,000 (20,000,000 kobo) RESERVED pending payout
      // Spendable remainder -> ₦400,000 (40,000,000 kobo)
      for (const rule of [
        {
          name: 'Archived Wallet Rule',
          priority: 1,
          destinationType: 'wallet',
          walletId: wArchived.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 500_000,
        },
        {
          name: 'Paused Beneficiary Rule',
          priority: 2,
          destinationType: 'beneficiary',
          beneficiaryId: benPaused.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 300_000,
        },
        {
          name: 'Rent 25%',
          priority: 3,
          destinationType: 'wallet',
          walletId: wRent.body.data.id,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 25,
        },
        {
          name: 'Emergency Fixed',
          priority: 4,
          destinationType: 'wallet',
          walletId: wEmergency.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 150_000,
        },
        {
          name: 'Family 20%',
          priority: 5,
          destinationType: 'beneficiary',
          beneficiaryId: benActive.body.data.id,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 20,
        },
      ]) {
        const r = await request(app)
          .post('/api/v1/split-rules')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({ ...rule, status: 'active', confirmActivation: true });
        expect(r.status).toBe(201);
      }

      // Seed genuinely confirmed inflow of ₦1,000,000
      const inflow = await seedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId: cust.salaryAccountId!,
        netAmountMinor: 100_000_000,
        status: 'confirmed',
        providerRef: `HP-MIXED-${runSuffix}`,
      });

      // Execute split via API (using inflowId — never arbitrary amount)
      const execRes = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ inflowId: inflow.id });

      expect(execRes.status).toBe(201);
      const data = execRes.body.data;
      expect(data.status).toBe('partially_completed');
      expect(data.idempotencyStatus).toBe('executed');
      expect(data.accountingSummary.externalBeneficiaryPayoutsInitiated).toBe(
        false,
      );
      expect(data.inflowNetAmountMinor).toBe(100_000_000);
      expect(data.summary.totalAllocatedToWalletsMinor).toBe(40_000_000);
      expect(data.summary.totalReservedForBeneficiariesMinor).toBe(20_000_000);
      expect(data.summary.totalAllocatedMinor).toBe(60_000_000);
      expect(data.spendableRemainderMinor).toBe(40_000_000);

      // Conservation of money check
      expect(
        data.summary.totalAllocatedToWalletsMinor +
          data.summary.totalReservedForBeneficiariesMinor +
          data.spendableRemainderMinor,
      ).toBe(data.inflowNetAmountMinor);

      // Wallet allocations posted
      expect(data.walletAllocationsCompleted).toHaveLength(2);
      expect(data.walletAllocationsCompleted[0].amountMinor).toBe(25_000_000);
      expect(data.walletAllocationsCompleted[1].amountMinor).toBe(15_000_000);

      // Beneficiary reservation created in reserved_pending_payout state (NEVER marked paid)
      expect(data.beneficiaryReservations).toHaveLength(1);
      expect(data.beneficiaryReservations[0].status).toBe(
        'reserved_pending_payout',
      );
      expect(data.beneficiaryReservations[0].amountMinor).toBe(20_000_000);
      expect(data.beneficiaryReservations[0].externalPayoutInitiated).toBe(
        false,
      );

      // Archived wallet & paused beneficiary skipped cleanly without consuming funds
      const skipReasons = data.skippedRules.map(
        (s: { skipReason: string }) => s.skipReason,
      );
      expect(skipReasons).toEqual(['WALLET_ARCHIVED', 'BENEFICIARY_PAUSED']);

      // Accounting summary reconciles 100%
      expect(data.accountingSummary).toMatchObject({
        balanced: true,
        totalConfirmedFundsMinor: 100_000_000,
        internalWalletSavingsMinor: 40_000_000,
        reservedBeneficiaryCommitmentsMinor: 20_000_000,
        settledBeneficiaryPayoutsMinor: 0,
        spendableBalanceMinor: 40_000_000,
        externalBeneficiaryPayoutsInitiated: false,
      });

      // Verify balanced double-entry journals & wallet DB rows synchronized
      await assertDoubleEntryLedgerBalancedForProfile(cust.profileId);

      const walletRows = await withSystemAuthDbContext((tx) =>
        tx
          .select()
          .from(wallets)
          .where(eq(wallets.profileId, cust.profileId)),
      );
      const rentRow = walletRows.find((w) => w.id === wRent.body.data.id)!;
      const emergencyRow = walletRows.find(
        (w) => w.id === wEmergency.body.data.id,
      )!;
      const archivedRow = walletRows.find(
        (w) => w.id === wArchived.body.data.id,
      )!;
      expect(Number(rentRow.balanceMinor)).toBe(25_000_000);
      expect(Number(emergencyRow.balanceMinor)).toBe(15_000_000);
      expect(Number(archivedRow.balanceMinor)).toBe(0);

      // Verify dashboard & executions overview reconcile identically
      const [dashRes, overviewRes] = await Promise.all([
        request(app)
          .get('/api/v1/dashboard/summary')
          .set('Authorization', `Bearer ${cust.sessionToken}`),
        request(app)
          .get('/api/v1/allocations/executions')
          .set('Authorization', `Bearer ${cust.sessionToken}`),
      ]);
      expect(dashRes.status).toBe(200);
      expect(dashRes.body.data.spendableBalanceMinor).toBe(40_000_000);
      expect(dashRes.body.data.totalInWalletsMinor).toBe(40_000_000);
      expect(dashRes.body.data.reservedBeneficiaryBalanceMinor).toBe(20_000_000);
      expect(dashRes.body.data.totalCustomerFundsMinor).toBe(100_000_000);
      expect(dashRes.body.data.pendingBeneficiaryReservations).toHaveLength(1);
      expect(overviewRes.status).toBe(200);
      expect(overviewRes.body.data.executions).toHaveLength(1);
      expect(overviewRes.body.data.balances.spendableBalanceMinor).toBe(
        40_000_000,
      );

      // EXPLICIT TEST: Reserved beneficiary funds CANNOT be spent or withdrawn as available balance!
      // Spendable balance is ₦400,000 (40,000,000 kobo); total holdings are ₦1,000,000 (incl. ₦200,000 reserved).
      // Attempting to debit ₦450,000 (45,000,000 kobo) from salary_account MUST fail with INSUFFICIENT_SPENDABLE_BALANCE!
      await expect(
        withSystemAuthDbContext((tx) =>
          postDoubleEntryJournal(tx, {
            profileId: cust.profileId,
            journalType: 'wallet_allocation',
            legs: [
              {
                reference: `OVERDRAFT-DR-${runSuffix}`,
                direction: 'debit',
                entryType: 'wallet_allocation',
                category: 'Test Overdraft',
                destinationType: 'salary_account',
                destinationId: cust.salaryAccountId,
                destinationLabel: 'Salary Account',
                amountMinor: 45_000_000,
              },
              {
                reference: `OVERDRAFT-CR-${runSuffix}`,
                direction: 'credit',
                entryType: 'wallet_allocation',
                category: 'Test Overdraft',
                destinationType: 'wallet',
                destinationId: wRent.body.data.id,
                destinationLabel: 'Rent Vault',
                amountMinor: 45_000_000,
              },
            ],
          }),
        ),
      ).rejects.toMatchObject({
        code: 'INSUFFICIENT_SPENDABLE_BALANCE',
        statusCode: 409,
      });

      // Beneficiary with active pending reservation CANNOT be deleted
      const delBen = await request(app)
        .delete(`/api/v1/beneficiaries/${benActive.body.data.id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(delBen.status).toBe(409);
      expect(delBen.body.code).toBe('BENEFICIARY_HAS_RESERVED_FUNDS');

      // IMMUTABLE SNAPSHOT TEST: Editing and deleting split rules after execution MUST NOT rewrite historical snapshot
      const listRulesBefore = await request(app)
        .get('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      for (const r of listRulesBefore.body.data as { id: string }[]) {
        await request(app)
          .delete(`/api/v1/split-rules/${r.id}`)
          .set('Authorization', `Bearer ${cust.sessionToken}`);
      }

      const detailAfterRuleDelete = await request(app)
        .get(`/api/v1/allocations/executions/${data.executionId}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(detailAfterRuleDelete.status).toBe(200);
      expect(detailAfterRuleDelete.body.data.walletAllocationsCompleted).toEqual(
        data.walletAllocationsCompleted,
      );
      expect(detailAfterRuleDelete.body.data.beneficiaryReservations).toEqual(
        data.beneficiaryReservations,
      );
      expect(detailAfterRuleDelete.body.data.evaluations).toEqual(
        data.evaluations,
      );
    });

    it('enforces FR-19 skip_and_continue: skips unfundable rules without partial fulfillment and funds lower-priority rules that fit', async () => {
      const cust = await registerCustomer('shortfall_exec', {
        makeFinanciallyEligible: true,
      });

      const w1 = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Priority 1 Vault', category: 'Rent', accentColor: '#2563EB' });
      const w2 = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Priority 2 Vault', category: 'Savings', accentColor: '#0D9488' });
      const w3 = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Priority 3 Small', category: 'Other', accentColor: '#F59E0B' });

      // Inflow = ₦100,000
      // P1: ₦60,000 -> allocated (remaining ₦40,000)
      // P2: ₦50,000 -> INSUFFICIENT_REMAINING_FUNDS (shortfall ₦10,000, skipped without partial fulfillment)
      // P3: ₦10,000 -> allocated under FR-19 skip_and_continue (remaining ₦30,000)
      for (const rule of [
        {
          name: 'P1 Fixed 60k',
          priority: 1,
          destinationType: 'wallet',
          walletId: w1.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 60_000,
        },
        {
          name: 'P2 Fixed 50k',
          priority: 2,
          destinationType: 'wallet',
          walletId: w2.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 50_000,
        },
        {
          name: 'P3 Fixed 10k',
          priority: 3,
          destinationType: 'wallet',
          walletId: w3.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 10_000,
        },
      ]) {
        await request(app)
          .post('/api/v1/split-rules')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({ ...rule, status: 'active', confirmActivation: true });
      }

      const inflow = await seedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId: cust.salaryAccountId!,
        netAmountMinor: 10_000_000,
        status: 'confirmed',
        providerRef: `HP-SHORT-${runSuffix}`,
      });

      // Execute by providerTransactionRef
      const res = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ providerTransactionRef: inflow.providerTransactionRef });

      expect(res.status).toBe(201);
      const d = res.body.data;
      expect(d.status).toBe('partially_completed');
      expect(d.summary.shortfallTriggered).toBe(true);
      expect(d.summary.totalAllocatedToWalletsMinor).toBe(7_000_000); // ₦60k + ₦10k
      expect(d.spendableRemainderMinor).toBe(3_000_000); // ₦30k
      expect(d.walletAllocationsCompleted).toHaveLength(2);
      expect(d.walletAllocationsCompleted.map((w: { walletId: string }) => w.walletId)).toEqual([
        w1.body.data.id,
        w3.body.data.id,
      ]);

      const skipped = d.skippedRules as Array<{
        ruleName: string;
        skipReason: string;
        shortfallMinor: number;
      }>;
      expect(skipped).toHaveLength(1);
      expect(skipped[0].ruleName).toBe('P2 Fixed 50k');
      expect(skipped[0].skipReason).toBe('INSUFFICIENT_REMAINING_FUNDS');
      expect(skipped[0].shortfallMinor).toBe(1_000_000);

      // Verify P2 wallet stayed at 0 and P3 wallet received ₦10,000
      const w2Db = await withSystemAuthDbContext((tx) =>
        tx.select().from(wallets).where(eq(wallets.id, w2.body.data.id)),
      );
      expect(Number(w2Db[0].balanceMinor)).toBe(0);

      const w3Db = await withSystemAuthDbContext((tx) =>
        tx.select().from(wallets).where(eq(wallets.id, w3.body.data.id)),
      );
      expect(Number(w3Db[0].balanceMinor)).toBe(1_000_000);
      await assertDoubleEntryLedgerBalancedForProfile(cust.profileId);
    });

    it('rejects unverified/un-KYC users, arbitrary amounts, pending inflows, reversed inflows, and cross-customer access', async () => {
      const unverified = await registerCustomer('unverified_block', {
        verifyEmail: false,
      });
      const unKyc = await registerCustomer('unkyc_block', {
        verifyEmail: true,
        makeFinanciallyEligible: false,
      });
      const custA = await registerCustomer('owner_a', {
        makeFinanciallyEligible: true,
      });
      const custB = await registerCustomer('owner_b', {
        makeFinanciallyEligible: true,
      });

      // 1. Unverified email rejected with 403
      const rUnverified = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${unverified.sessionToken}`)
        .send({ providerTransactionRef: 'ANY-REF' });
      expect(rUnverified.status).toBe(403);

      // 2. Verified email but un-KYC customer rejected with 403 FINANCIAL_ELIGIBILITY_REQUIRED
      const rUnKyc = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${unKyc.sessionToken}`)
        .send({ providerTransactionRef: 'ANY-REF' });
      expect(rUnKyc.status).toBe(403);
      expect(rUnKyc.body.code).toBe('FINANCIAL_ELIGIBILITY_REQUIRED');

      // 3. Eligible customer sending arbitrary amount rejected with 400 VALIDATION_ERROR
      const rArbitrary = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ netInflowMinor: 99_999_999 });
      expect(rArbitrary.status).toBe(400);
      expect(rArbitrary.body.code).toBe('VALIDATION_ERROR');

      // 4. Pending inflow rejected with 409 INFLOW_NOT_CONFIRMED
      const pendingInflow = await seedSalaryInflow({
        profileId: custA.profileId,
        salaryAccountId: custA.salaryAccountId!,
        netAmountMinor: 20_000_000,
        status: 'pending',
        providerRef: `HP-PEND-${runSuffix}`,
      });
      const rPending = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ inflowId: pendingInflow.id });
      expect(rPending.status).toBe(409);
      expect(rPending.body.code).toBe('INFLOW_NOT_CONFIRMED');

      // 5. Reversed inflow rejected with 409 INFLOW_REVERSED
      const reversedInflow = await seedSalaryInflow({
        profileId: custA.profileId,
        salaryAccountId: custA.salaryAccountId!,
        netAmountMinor: 20_000_000,
        status: 'reversed',
        providerRef: `HP-REV-${runSuffix}`,
      });
      const rReversed = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ inflowId: reversedInflow.id });
      expect(rReversed.status).toBe(409);
      expect(rReversed.body.code).toBe('INFLOW_REVERSED');

      // 6. Customer ownership isolation: Customer B CANNOT execute or inspect Customer A's confirmed inflow!
      const confirmedA = await seedSalaryInflow({
        profileId: custA.profileId,
        salaryAccountId: custA.salaryAccountId!,
        netAmountMinor: 30_000_000,
        status: 'confirmed',
        providerRef: `HP-OWNA-${runSuffix}`,
      });

      const rCrossExecById = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custB.sessionToken}`)
        .send({ inflowId: confirmedA.id });
      expect(rCrossExecById.status).toBe(404);
      expect(rCrossExecById.body.code).toBe('INFLOW_NOT_FOUND');

      const rCrossExecByRef = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custB.sessionToken}`)
        .send({ providerTransactionRef: confirmedA.providerTransactionRef });
      expect(rCrossExecByRef.status).toBe(404);

      // Customer A executes cleanly, then Customer B tries to read Customer A's execution detail -> 404
      const execA = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ inflowId: confirmedA.id });
      expect(execA.status).toBe(201);

      const rCrossRead = await request(app)
        .get(`/api/v1/allocations/executions/${execA.body.data.executionId}`)
        .set('Authorization', `Bearer ${custB.sessionToken}`);
      expect(rCrossRead.status).toBe(404);

      const overviewB = await request(app)
        .get('/api/v1/allocations/executions')
        .set('Authorization', `Bearer ${custB.sessionToken}`);
      expect(overviewB.status).toBe(200);
      expect(overviewB.body.data.executions).toHaveLength(0);
      expect(overviewB.body.data.inflows).toHaveLength(0);
    });

    it('guarantees strict idempotency on duplicate and concurrent requests without double-crediting wallets or reservations', async () => {
      const cust = await registerCustomer('idemp_conc', {
        makeFinanciallyEligible: true,
      });

      const w = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Idempotent Vault', category: 'Savings', accentColor: '#2563EB' });
      const b = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          bankName: 'Zenith Bank',
          accountNumber: '2012345678',
          accountName: 'Bola Ade',
          category: 'Family',
        });

      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Vault 40%',
          priority: 1,
          destinationType: 'wallet',
          walletId: w.body.data.id,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 40,
          status: 'active',
          confirmActivation: true,
        });
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Family 10%',
          priority: 2,
          destinationType: 'beneficiary',
          beneficiaryId: b.body.data.id,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 10,
          status: 'active',
          confirmActivation: true,
        });

      const inflow = await seedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId: cust.salaryAccountId!,
        netAmountMinor: 50_000_000,
        status: 'confirmed',
        providerRef: `HP-CONC-${runSuffix}`,
      });

      // Fire 4 concurrent execution requests simultaneously!
      const concurrentResponses = await Promise.all([
        request(app)
          .post('/api/v1/financial/execute-split')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({ inflowId: inflow.id }),
        request(app)
          .post('/api/v1/financial/execute-split')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({ inflowId: inflow.id }),
        request(app)
          .post('/api/v1/financial/execute-split')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({ inflowId: inflow.id }),
        request(app)
          .post('/api/v1/financial/execute-split')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({ inflowId: inflow.id }),
      ]);

      // All 4 succeed (1 returns 201 'executed', 3 return 200 'already_executed')
      const statuses = concurrentResponses.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 200, 201]);

      const executionIds = new Set(
        concurrentResponses.map((r) => r.body.data.executionId as string),
      );
      expect(executionIds.size).toBe(1);

      // Sequential duplicate call ALSO returns 200 already_executed
      const dupRes = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ inflowId: inflow.id });
      expect(dupRes.status).toBe(200);
      expect(dupRes.body.data.idempotencyStatus).toBe('already_executed');
      expect(dupRes.body.data.executionId).toBe(
        concurrentResponses[0].body.data.executionId,
      );

      // Verify DB has EXACTLY 1 execution, 1 beneficiary_reservation, exact wallet balance ₦200,000 (20,000,000 kobo)
      const [execRows, resRows, walletRows, ledgerRows] =
        await withSystemAuthDbContext(async (tx) => [
          await tx
            .select()
            .from(allocationExecutions)
            .where(eq(allocationExecutions.profileId, cust.profileId)),
          await tx
            .select()
            .from(beneficiaryReservations)
            .where(eq(beneficiaryReservations.profileId, cust.profileId)),
          await tx
            .select()
            .from(wallets)
            .where(eq(wallets.id, w.body.data.id)),
          await tx
            .select()
            .from(ledgerTransactions)
            .where(eq(ledgerTransactions.profileId, cust.profileId)),
        ]);

      expect(execRows).toHaveLength(1);
      expect(resRows).toHaveLength(1);
      expect(Number(resRows[0].amountMinor)).toBe(5_000_000);
      expect(Number(walletRows[0].balanceMinor)).toBe(20_000_000);
      // 1 inflow credit + 2 legs for wallet + 2 legs for beneficiary reserve = 5 rows total
      expect(ledgerRows).toHaveLength(5);
      await assertDoubleEntryLedgerBalancedForProfile(cust.profileId);
    });

    it('rolls back atomically after a simulated mid-transaction database failure leaving zero partial credits, and succeeds cleanly on retry', async () => {
      const cust = await registerCustomer('rollback_exec', {
        makeFinanciallyEligible: true,
      });

      const w = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Atomic Vault', category: 'Savings', accentColor: '#2563EB' });
      const b = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          bankName: 'First Bank',
          accountNumber: '3012345678',
          accountName: 'Atomic Recipient',
          category: 'Family',
        });

      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Atomic Wallet 50%',
          priority: 1,
          destinationType: 'wallet',
          walletId: w.body.data.id,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 50,
          status: 'active',
          confirmActivation: true,
        });
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Atomic Ben 25%',
          priority: 2,
          destinationType: 'beneficiary',
          beneficiaryId: b.body.data.id,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 25,
          status: 'active',
          confirmActivation: true,
        });

      const inflow = await seedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId: cust.salaryAccountId!,
        netAmountMinor: 40_000_000,
        status: 'confirmed',
        providerRef: `HP-ROLLBACK-${runSuffix}`,
      });

      // Simulate a failure AFTER double-entry journals, wallet updates, reservations, and execution completion inside tx
      await expect(
        executeSalaryAllocationForCustomer(
          { profileId: cust.profileId, role: 'customer' },
          { inflowId: inflow.id },
          {
            _onBeforeCommitForTest: async () => {
              throw new Error('SIMULATED_MID_TX_DB_CRASH');
            },
          },
        ),
      ).rejects.toThrow('SIMULATED_MID_TX_DB_CRASH');

      // Verify FULL atomic rollback: 0 executions, 0 reservations, wallet balance === 0, only the 1 original inflow ledger row exists
      const [execAfterFail, resAfterFail, walletAfterFail, ledgerAfterFail] =
        await withSystemAuthDbContext(async (tx) => [
          await tx
            .select()
            .from(allocationExecutions)
            .where(eq(allocationExecutions.profileId, cust.profileId)),
          await tx
            .select()
            .from(beneficiaryReservations)
            .where(eq(beneficiaryReservations.profileId, cust.profileId)),
          await tx
            .select()
            .from(wallets)
            .where(eq(wallets.id, w.body.data.id)),
          await tx
            .select()
            .from(ledgerTransactions)
            .where(eq(ledgerTransactions.profileId, cust.profileId)),
        ]);

      expect(execAfterFail).toHaveLength(0);
      expect(resAfterFail).toHaveLength(0);
      expect(Number(walletAfterFail[0].balanceMinor)).toBe(0);
      expect(ledgerAfterFail).toHaveLength(1); // Only original confirmed inflow credit

      // Retry after transient failure MUST succeed cleanly!
      const retryRes = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ inflowId: inflow.id });
      expect(retryRes.status).toBe(201);
      expect(retryRes.body.data.summary.totalAllocatedToWalletsMinor).toBe(
        20_000_000,
      );
      expect(retryRes.body.data.summary.totalReservedForBeneficiariesMinor).toBe(
        10_000_000,
      );
      expect(retryRes.body.data.spendableRemainderMinor).toBe(10_000_000);

      const walletAfterRetry = await withSystemAuthDbContext((tx) =>
        tx.select().from(wallets).where(eq(wallets.id, w.body.data.id)),
      );
      expect(Number(walletAfterRetry[0].balanceMinor)).toBe(20_000_000);
      await assertDoubleEntryLedgerBalancedForProfile(cust.profileId);
    });
  },
);
