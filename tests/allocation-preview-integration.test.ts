import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withSystemAuthDbContext } from '../src/db/index.ts';
import {
  ledgerTransactions,
  profiles,
  rateLimitBuckets,
  wallets,
} from '../src/db/schema.ts';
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
  const email = `${prefix}_${runSuffix}@batch3a.paysplit.test`;
  createdEmails.push(email);
  return email;
}

async function registerCustomer(
  prefix: string,
  opts: { verifyEmail?: boolean } = {},
) {
  const email = makeEmail(prefix);
  const password = 'Batch3APassword!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'Tunde',
      lastName: 'Adeyemi',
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

  return { profileId, sessionToken, email };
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
  'Batch 3A Live PostgreSQL Integration — Allocation Preview API, RLS Isolation, Dashboard Consistency & Zero Side Effects',
  { timeout: 30_000 },
  () => {
    it('allows unverified/un-KYC authenticated users to preview allocations while keeping execution blocked and exposing eligibility blockers', async () => {
      const unverified = await registerCustomer('unverified_preview', {
        verifyEmail: false,
      });

      // Unauthenticated preview is rejected
      const unauth = await request(app)
        .post('/api/v1/allocations/preview')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ netInflowMinor: 50_000_000 });
      expect(unauth.status).toBe(401);

      // Unverified authenticated customer CAN preview!
      const preview = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${unverified.sessionToken}`)
        .send({ netInflowMinor: 50_000_000 });

      expect(preview.status).toBe(200);
      expect(preview.body.data.mode).toBe('preview_only');
      expect(preview.body.data.executed).toBe(false);
      expect(preview.body.data.sideEffectsPerformed).toBe(false);
      expect(preview.body.data.inputSource).toBe('explicit_net_inflow');
      expect(preview.body.data.isEstimate).toBe(false);
      expect(preview.body.data.summary.unallocatedRemainderMinor).toBe(
        50_000_000,
      );
      expect(preview.body.data.financialEligibility.canExecuteSplits).toBe(
        false,
      );
      expect(preview.body.data.financialEligibility.blockers).toContain(
        'email_not_verified',
      );
      expect(preview.body.data.financialEligibility.blockers).toContain(
        'kyc_not_approved',
      );

      // Actual execution route remains strictly blocked for unverified user
      const execAttempt = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${unverified.sessionToken}`)
        .send({});
      expect(execAttempt.status).toBe(403);
    });

    it('never falls back to confirmed salary_account balance, performs zero DB mutations, and matches dashboard/analytics identically', async () => {
      const cust = await registerCustomer('preview_consistency');

      // Seed a confirmed salary_account balance (₦900,000) WITHOUT setting expectedMonthlySalaryMinor
      await withSystemAuthDbContext(async (tx) => {
        const clearing = await ensureSystemLedgerAccount(tx, {
          accountType: 'provider_collection_clearing',
          providerName: 'hepaid',
          providerProductId: null,
          providerMode: 'Test',
          currency: 'NGN',
        });

        await postDoubleEntryJournal(tx, {
          profileId: cust.profileId,
          journalType: 'salary_inflow',
          currency: 'NGN',
          status: 'confirmed',
          legs: [
            {
              ownerScope: 'system',
              profileId: null,
              ledgerAccountId: clearing.id,
              relatedProfileId: cust.profileId,
              reference: `B3A-INF-CLR-${runSuffix}`,
              direction: 'debit',
              entryType: 'salary_inflow',
              category: 'Provider Collection Clearing',
              destinationType: 'provider_collection_clearing',
              destinationId: clearing.id,
              destinationLabel: clearing.name,
              amountMinor: 90_000_000,
            },
            {
              ownerScope: 'customer',
              profileId: cust.profileId,
              reference: `B3A-INF-${runSuffix}`,
              direction: 'credit',
              entryType: 'salary_inflow',
              category: 'Salary Inflow',
              destinationType: 'salary_account',
              destinationLabel: 'Salary Account',
              amountMinor: 90_000_000,
            },
          ],
        });
      });

      // Preview with NO netInflowMinor and NO expectedMonthlySalaryMinor MUST return 400 (NOT use ₦900k confirmed balance!)
      const noBaselinePreview = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({});
      expect(noBaselinePreview.status).toBe(400);
      expect(noBaselinePreview.body.code).toBe('INFLOW_AMOUNT_REQUIRED');

      // Dashboard also must NOT fabricate planned allocations from confirmed balance when expected salary is unset
      const dashBefore = await request(app)
        .get('/api/v1/dashboard/summary')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(dashBefore.status).toBe(200);
      expect(dashBefore.body.data.confirmedBalanceMinor).toBe(90_000_000);
      expect(dashBefore.body.data.plannedAllocationIsEstimate).toBe(false);
      expect(dashBefore.body.data.plannedAllocationBasis).toBe('not_configured');
      expect(dashBefore.body.data.plannedMonthlyAllocationMinor).toBe(0);
      expect(dashBefore.body.data.partitionSlices).toEqual([]);

      // Configure expected monthly salary (₦500,000), wallets (1 active, 1 archived), beneficiary, and mixed priority rules
      const spRes = await request(app)
        .put('/api/v1/salary-profile')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          employerName: 'PaySplit Labs',
          expectedMonthlySalaryNgn: 500_000,
          paydayDayOfMonth: 25,
        });
      expect(spRes.status).toBe(200);

      const wActive = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Rent Vault', category: 'Rent & Housing', accentColor: '#2563EB' });
      const wArchived = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Old Vacation', category: 'Travel', accentColor: '#0D9488' });
      await request(app)
        .patch(`/api/v1/wallets/${wArchived.body.data.id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ status: 'archived' });

      const bActive = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          bankName: 'GTBank',
          accountNumber: '0123456789',
          accountName: 'Ngozi Okafor',
          category: 'Family',
        });

      // Rule 1 (Priority 1): Archived wallet (skipped without consuming funds)
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Archived Rule',
          priority: 1,
          destinationType: 'wallet',
          walletId: wArchived.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 400_000,
        });

      // Rule 2 (Priority 2): 30% to active wallet (₦150,000)
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Rent 30%',
          priority: 2,
          destinationType: 'wallet',
          walletId: wActive.body.data.id,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 30,
        });

      // Rule 3 (Priority 3): Fixed ₦200,000 to beneficiary (planned external, NOT initiated)
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Family Fixed',
          priority: 3,
          destinationType: 'beneficiary',
          beneficiaryId: bActive.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 200_000,
        });

      const wOvercommit = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Big Goal', category: 'Savings', accentColor: '#7C3AED' });
      const wLowPrio = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Side Reserve', category: 'Other', accentColor: '#F59E0B' });

      // Rule 4 (Priority 4): Fixed ₦200,000 to Big Goal -> shortfall against remaining ₦150,000 (skipped without partial fulfillment)!
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Overcommit Fixed',
          priority: 4,
          destinationType: 'wallet',
          walletId: wOvercommit.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 200_000,
        });

      // Rule 5 (Priority 5): Small fixed ₦10,000 -> funded under FR-19 skip_and_continue (fits in remaining ₦150,000)!
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Lower Priority Rule',
          priority: 5,
          destinationType: 'wallet',
          walletId: wLowPrio.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 10_000,
        });

      // Snapshot DB ledger & wallet balance BEFORE preview
      const [beforeLedger, beforeWallet] = await withSystemAuthDbContext(
        async (tx) => [
          await tx
            .select()
            .from(ledgerTransactions)
            .where(eq(ledgerTransactions.profileId, cust.profileId)),
          await tx
            .select()
            .from(wallets)
            .where(eq(wallets.id, wActive.body.data.id)),
        ],
      );

      // Run estimate fallback preview (no explicit amount -> uses expectedMonthlySalaryMinor = 50,000,000)
      const previewRes = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({});
      expect(previewRes.status).toBe(200);

      const p = previewRes.body.data;
      expect(p.inputSource).toBe('expected_monthly_salary_estimate');
      expect(p.isEstimate).toBe(true);
      expect(p.netInflowMinor).toBe(50_000_000);
      expect(p.summary.totalAllocatedToWalletsMinor).toBe(16_000_000); // 150k + 10k
      expect(p.summary.totalPlannedForBeneficiariesMinor).toBe(20_000_000);
      expect(p.summary.totalAllocatedMinor).toBe(36_000_000);
      expect(p.summary.unallocatedRemainderMinor).toBe(14_000_000);
      expect(
        p.summary.totalAllocatedToWalletsMinor +
          p.summary.totalPlannedForBeneficiariesMinor +
          p.summary.unallocatedRemainderMinor,
      ).toBe(p.netInflowMinor);
      expect(p.summary.isOvercommitted).toBe(true);
      expect(p.summary.overcommitmentMinor).toBe(6_000_000); // 150k + 200k + 200k + 10k = 560k vs 500k
      expect(p.summary.shortfallTriggered).toBe(true);
      expect(p.plannedBeneficiaryPayouts).toHaveLength(1);
      expect(p.plannedBeneficiaryPayouts[0].status).toBe(
        'planned_external_not_initiated',
      );
      expect(p.walletAllocations[0].status).toBe('planned_internal_not_executed');

      // Verify Dashboard and Analytics return IDENTICAL figures to Preview!
      const [dashRes, analyticsRes] = await Promise.all([
        request(app)
          .get('/api/v1/dashboard/summary')
          .set('Authorization', `Bearer ${cust.sessionToken}`),
        request(app)
          .get('/api/v1/analytics')
          .set('Authorization', `Bearer ${cust.sessionToken}`),
      ]);
      expect(dashRes.status).toBe(200);
      expect(analyticsRes.status).toBe(200);
      expect(dashRes.body.data.plannedAllocationIsEstimate).toBe(true);
      expect(dashRes.body.data.plannedMonthlyAllocationMinor).toBe(
        p.summary.totalAllocatedMinor,
      );
      expect(dashRes.body.data.plannedWalletAllocationMinor).toBe(
        p.summary.totalAllocatedToWalletsMinor,
      );
      expect(dashRes.body.data.plannedBeneficiaryPayoutMinor).toBe(
        p.summary.totalPlannedForBeneficiariesMinor,
      );
      expect(dashRes.body.data.plannedSpendRemainderMinor).toBe(
        p.summary.unallocatedRemainderMinor,
      );
      expect(dashRes.body.data.plannedAllocationOvercommitted).toBe(true);
      expect(dashRes.body.data.plannedAllocationOvercommitmentMinor).toBe(
        6_000_000,
      );
      expect(dashRes.body.data.partitionSlices).toEqual(p.partitionSlices);
      expect(analyticsRes.body.data.partitionSlices).toEqual(p.partitionSlices);

      // Verify ZERO database side effects occurred during preview/dashboard calls!
      const [afterLedger, afterWallet] = await withSystemAuthDbContext(
        async (tx) => [
          await tx
            .select()
            .from(ledgerTransactions)
            .where(eq(ledgerTransactions.profileId, cust.profileId)),
          await tx
            .select()
            .from(wallets)
            .where(eq(wallets.id, wActive.body.data.id)),
        ],
      );
      expect(afterLedger).toHaveLength(beforeLedger.length);
      expect(Number(afterWallet[0].balanceMinor)).toBe(
        Number(beforeWallet[0].balanceMinor),
      );
      expect(Number(afterWallet[0].balanceMinor)).toBe(0);
    });

    it('enforces customer-scoped RLS isolation on preview and rejects invalid/ambiguous inputs cleanly', async () => {
      const custA = await registerCustomer('rls_cust_a');
      const custB = await registerCustomer('rls_cust_b');

      // Create wallet & rule exclusively for Customer A
      const wA = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ name: 'Secret A Vault', category: 'Savings', accentColor: '#2563EB' });
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({
          name: 'Secret A Rule',
          priority: 1,
          destinationType: 'wallet',
          walletId: wA.body.data.id,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 50,
        });

      // Customer B previewing ₦100,000 MUST see ZERO of Customer A's rules or wallets!
      const previewB = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${custB.sessionToken}`)
        .send({ netInflowMinor: 10_000_000 });
      expect(previewB.status).toBe(200);
      expect(previewB.body.data.evaluations).toHaveLength(0);
      expect(previewB.body.data.walletAllocations).toHaveLength(0);
      expect(previewB.body.data.summary.totalAllocatedMinor).toBe(0);
      expect(previewB.body.data.summary.unallocatedRemainderMinor).toBe(
        10_000_000,
      );

      // Invalid zero, float, ambiguous, and USD inputs rejected with 400
      const zeroRes = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ netInflowMinor: 0 });
      expect(zeroRes.status).toBe(400);

      const floatRes = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ netInflowMinor: 1000.5 });
      expect(floatRes.status).toBe(400);

      const ambigRes = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ netInflowMinor: 100_000, netInflowNgn: '1000' });
      expect(ambigRes.status).toBe(400);

      const usdRes = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${custA.sessionToken}`)
        .send({ netInflowMinor: 100_000, currency: 'USD' });
      expect(usdRes.status).toBe(400);
      expect(usdRes.body.code).toBe('UNSUPPORTED_CURRENCY');
    });
  },
);
