import crypto from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withSystemAuthDbContext } from '../src/db/index.ts';
import {
  allocationExecutions,
  authCredentials,
  authSessions,
  beneficiaryPayouts,
  beneficiaryReservations,
  kycVerifications,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  rateLimitBuckets,
  salaryCollectionAccounts,
  salaryInflows,
  splitRules,
  userRoles,
} from '../src/db/schema.ts';
import { hashPassword } from '../src/lib/security/crypto.ts';
import {
  ensureSystemLedgerAccount,
  postDoubleEntryJournal,
} from '../src/modules/finance/ledger.service.ts';
import {
  buildTransactionReceiptPdfBytes,
  buildTransactionReceiptRows,
  buildTransactionStatementPdfBytes,
  computeStatementTotals,
} from '../src/shared/utilities/pdf-export.ts';
import type { LedgerTransactionDTO } from '../src/shared/types/domain.ts';

const app = createExpressApp();
const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

const LOOPBACK_RATE_KEYS = [
  'register-ip:127.0.0.1',
  'register-ip:::1',
  'register-ip:::ffff:127.0.0.1',
  'login-ip:127.0.0.1',
  'login-ip:::1',
  'login-ip:::ffff:127.0.0.1',
  'pwreset-ip:127.0.0.1',
  'pwreset-ip:::1',
  'pwreset-ip:::ffff:127.0.0.1',
];

async function clearRateLimits(): Promise<void> {
  await withSystemAuthDbContext(async (tx) => {
    await tx
      .delete(rateLimitBuckets)
      .where(inArray(rateLimitBuckets.bucketKey, LOOPBACK_RATE_KEYS));
  });
}

async function registerVerifiedCustomer(
  prefix: string,
  opts: { password?: string; email?: string } = {},
) {
  const email = opts.email ?? `${prefix}_${runId}@batch2.paysplit.test`;
  const password = opts.password ?? 'Batch2Pass!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'Adaeze',
      lastName: 'Nwachukwu',
      email,
      password,
      confirmPassword: password,
    });
  expect(reg.status).toBe(201);

  const profileId = reg.body.data.profile.id as string;
  const sessionToken = reg.body.sessionToken as string;
  const verifyToken = new URL(
    reg.body.previewVerificationPath,
    'http://localhost:3000',
  ).searchParams.get('token')!;

  const vRes = await request(app)
    .post('/api/v1/auth/verify-email')
    .set('X-Requested-With', 'PaySplitClient')
    .send({ token: verifyToken });
  expect(vRes.status).toBe(200);

  return { profileId, sessionToken, email, password };
}

async function makeCustomerFinanciallyEligible(
  profileId: string,
  opts: {
    providerName?: 'hepaid' | 'sandbox_internal';
    accountSuffix?: string;
  } = {},
) {
  const suffix =
    opts.accountSuffix ?? Math.floor(10000000 + Math.random() * 89999999).toString();
  const providerName = opts.providerName ?? 'hepaid';

  return withSystemAuthDbContext(async (tx) => {
    await tx
      .insert(kycVerifications)
      .values({
        profileId,
        status: 'approved',
        overallStatus: 'APPROVED',
        identityType: 'BVN',
        identityStatus: 'APPROVED',
        livenessStatus: 'APPROVED',
        faceMatchStatus: 'APPROVED',
        reviewedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: kycVerifications.profileId,
        set: {
          status: 'approved',
          overallStatus: 'APPROVED',
          identityStatus: 'APPROVED',
          livenessStatus: 'APPROVED',
          faceMatchStatus: 'APPROVED',
          reviewedAt: new Date(),
          updatedAt: new Date(),
        },
      });

    await tx
      .update(onboardingProgress)
      .set({
        emailVerified: true,
        profileBasicsCompleted: true,
        kycIdentityCompleted: true,
        kycLivenessCompleted: true,
        currentStep: 'completed',
        updatedAt: new Date(),
      })
      .where(eq(onboardingProgress.profileId, profileId));

    const [acct] = await tx
      .insert(salaryCollectionAccounts)
      .values({
        profileId,
        providerName,
        providerMode: 'Test',
        providerCustomerId: `b2_cust_${suffix}`,
        providerAccountId: `b2_acct_${suffix}`,
        providerProductId: 'b2_prod',
        accountNumber: `90${suffix}`.slice(0, 10),
        accountName: 'PaySplit - Adaeze Nwachukwu',
        bankName:
          providerName === 'sandbox_internal'
            ? 'PaySplit Sandbox Bank'
            : 'Wema Bank',
        bankCode: '035',
        currency: 'NGN',
        status: 'active',
        provisionedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: salaryCollectionAccounts.profileId,
        set: {
          providerName,
          providerMode: 'Test',
          providerCustomerId: `b2_cust_${suffix}`,
          providerAccountId: `b2_acct_${suffix}`,
          providerProductId: 'b2_prod',
          accountNumber: `90${suffix}`.slice(0, 10),
          accountName: 'PaySplit - Adaeze Nwachukwu',
          bankName:
            providerName === 'sandbox_internal'
              ? 'PaySplit Sandbox Bank'
              : 'Wema Bank',
          bankCode: '035',
          currency: 'NGN',
          status: 'active',
          provisionedAt: new Date(),
          updatedAt: new Date(),
        },
      })
      .returning();

    return { salaryAccountId: acct.id };
  });
}

async function seedConfirmedSalaryInflow(params: {
  profileId: string;
  salaryAccountId: string;
  amountMinor: number;
  providerFeeMinor?: number;
  ref: string;
  occurredAt?: Date;
  payerName?: string;
}) {
  const occurredAt = params.occurredAt ?? new Date();
  const providerFeeMinor = params.providerFeeMinor ?? 0;
  const grossAmountMinor = params.amountMinor + providerFeeMinor;

  return withSystemAuthDbContext(async (tx) => {
    const clearing = await ensureSystemLedgerAccount(tx, {
      accountType: 'provider_collection_clearing',
      providerName: 'hepaid',
      providerProductId: null,
      providerMode: 'Test',
      currency: 'NGN',
    });

    const [inflow] = await tx
      .insert(salaryInflows)
      .values({
        profileId: params.profileId,
        salaryAccountId: params.salaryAccountId,
        providerName: 'hepaid',
        providerMode: 'Test',
        providerEventId: `evt_${params.ref}`,
        providerTransactionId: `tx_${params.ref}`,
        providerTransactionRef: params.ref,
        grossAmountMinor,
        providerFeeMinor,
        feeBearer: 'customer',
        amountMinor: params.amountMinor,
        currency: 'NGN',
        status: 'confirmed',
        payerName: params.payerName ?? 'TechCorp Payroll Ltd',
        payerBankName: 'GTBank',
        narration: `Salary credit ${params.ref}`,
        confirmedAt: occurredAt,
        createdAt: occurredAt,
      })
      .returning();

    const journal = await postDoubleEntryJournal(tx, {
      profileId: params.profileId,
      journalType: 'salary_inflow',
      currency: 'NGN',
      status: 'confirmed',
      inflowId: inflow.id,
      occurredAt,
      description: `Confirmed salary inflow ${params.ref}`,
      legs: [
        {
          ownerScope: 'system',
          profileId: null,
          ledgerAccountId: clearing.id,
          relatedProfileId: params.profileId,
          reference: `${params.ref}-CLR`,
          direction: 'debit',
          entryType: 'salary_inflow',
          category: 'Provider Collection Clearing',
          destinationType: 'provider_collection_clearing',
          destinationId: clearing.id,
          destinationLabel: clearing.name,
          amountMinor: params.amountMinor,
          inflowId: inflow.id,
          providerReference: params.ref,
        },
        {
          ownerScope: 'customer',
          profileId: params.profileId,
          reference: params.ref,
          direction: 'credit',
          entryType: 'salary_inflow',
          category: 'Salary Inflow',
          destinationType: 'salary_account',
          destinationId: params.salaryAccountId,
          destinationLabel: 'Salary Account',
          amountMinor: params.amountMinor,
          inflowId: inflow.id,
          providerReference: params.ref,
          narration: `Salary credit ${params.ref}`,
        },
      ],
    });

    const customerLeg = journal.entries.find((e) => e.ownerScope === 'customer')!;
    return { inflowId: inflow.id, customerLedgerTxId: customerLeg.id };
  });
}

async function seedAdminAccountWithEmail(email: string, password: string) {
  const passwordHash = await hashPassword(password);
  return withSystemAuthDbContext(async (tx) => {
    const [adminProfile] = await tx
      .insert(profiles)
      .values({
        authUserId: crypto.randomUUID(),
        email: email.toLowerCase(),
        portalScope: 'admin',
        firstName: 'Ops',
        lastName: 'Admin',
        emailVerifiedAt: new Date(),
        accountStatus: 'active',
      })
      .returning();

    await tx.insert(userRoles).values({
      profileId: adminProfile.id,
      role: 'admin',
    });

    await tx.insert(authCredentials).values({
      profileId: adminProfile.id,
      passwordHash,
    });

    return { adminProfileId: adminProfile.id };
  });
}

beforeAll(async () => {
  await clearRateLimits();
});

afterAll(async () => {
  await clearRateLimits();
});

describe(
  'Batch 2 — Complete Customer Workflows, Split Rules, Wallets, Exports, Analytics & Account Controls',
  { timeout: 60_000 },
  () => {
    it('Phase 1 (FR-06, FR-14, FR-15, FR-16, FR-17): enforces draft workspace, pre-KYC activation block, explicit confirmation, priority 1-10, multi-axis filters, and paginated rule history', async () => {
      const cust = await registerVerifiedCustomer('phase1_rules');
      const otherCust = await registerVerifiedCustomer('phase1_other');

      const w1Res = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Rent Vault', category: 'Rent & Housing', accentColor: '#2563EB' });
      const w2Res = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Big Dream Goal', category: 'Savings', accentColor: '#0D9488' });
      const benRes = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          bankName: 'GTBank',
          bankCode: '058',
          accountNumber: '0123456789',
          accountName: 'Mama Ada',
          category: 'Family',
        });
      expect(w1Res.status).toBe(201);
      expect(w2Res.status).toBe(201);
      expect(benRes.status).toBe(201);

      const wallet1Id = w1Res.body.data.id as string;
      const wallet2Id = w2Res.body.data.id as string;
      const benId = benRes.body.data.id as string;

      // 1. Pre-KYC customer omits status -> saved as draft
      const draftRes = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Rent Draft Rule',
          priority: 1,
          destinationType: 'wallet',
          walletId: wallet1Id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 40_000,
        });
      expect(draftRes.status).toBe(201);
      expect(draftRes.body.data.status).toBe('draft');
      const rule1Id = draftRes.body.data.id as string;

      // Pre-KYC customer can preview their draft rule
      const previewRes = await request(app)
        .post('/api/v1/allocations/preview')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ netInflowMinor: 10_000_000 });
      expect(previewRes.status).toBe(200);
      expect(previewRes.body.data.summary.totalAllocatedToWalletsMinor).toBe(
        4_000_000,
      );

      // 2. Pre-KYC activation attempts MUST fail with 403 FINANCIAL_ELIGIBILITY_REQUIRED
      const preKycDirectCreate = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Blocked Direct Active',
          priority: 2,
          destinationType: 'wallet',
          walletId: wallet2Id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 10_000,
          status: 'active',
          confirmActivation: true,
        });
      expect(preKycDirectCreate.status).toBe(403);
      expect(preKycDirectCreate.body.code).toBe('FINANCIAL_ELIGIBILITY_REQUIRED');

      const preKycPatch = await request(app)
        .patch(`/api/v1/split-rules/${rule1Id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ status: 'active', confirmActivation: true });
      expect(preKycPatch.status).toBe(403);
      expect(preKycPatch.body.code).toBe('FINANCIAL_ELIGIBILITY_REQUIRED');

      const preKycActivate = await request(app)
        .post(`/api/v1/split-rules/${rule1Id}/activate`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ confirmActivation: true });
      expect(preKycActivate.status).toBe(403);
      expect(preKycActivate.body.code).toBe('FINANCIAL_ELIGIBILITY_REQUIRED');

      // 3. Priority validation: 0, -1, 11, 1.5 rejected; 1..10 accepted
      for (const badPriority of [0, -1, 11, 1.5]) {
        const badRes = await request(app)
          .post('/api/v1/split-rules')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({
            name: `Bad Prio ${badPriority}`,
            priority: badPriority,
            destinationType: 'wallet',
            walletId: wallet2Id,
            allocationMethod: 'fixed',
            allocationAmountOrPercent: 5_000,
          });
        expect(badRes.status).toBe(400);
      }

      // Upgrade customer to financially eligible (KYC approved + active salary account)
      const { salaryAccountId } = await makeCustomerFinanciallyEligible(
        cust.profileId,
      );

      // 4. Eligible customer trying to create active rule WITHOUT confirmActivation: true -> 400
      const unconfirmedCreate = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Unconfirmed Active',
          priority: 2,
          destinationType: 'wallet',
          walletId: wallet2Id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 90_000,
          status: 'active',
        });
      expect(unconfirmedCreate.status).toBe(400);
      expect(unconfirmedCreate.body.code).toBe('ACTIVATION_CONFIRMATION_REQUIRED');

      // PATCH draft -> active without confirmActivation: true -> 400
      const unconfirmedPatch = await request(app)
        .patch(`/api/v1/split-rules/${rule1Id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ status: 'active' });
      expect(unconfirmedPatch.status).toBe(400);
      expect(unconfirmedPatch.body.code).toBe('ACTIVATION_CONFIRMATION_REQUIRED');

      // 5. Draft rule MUST NOT execute on confirmed salary inflow!
      const inflowWhileDraft = await seedConfirmedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId,
        amountMinor: 10_000_000, // ₦100,000
        ref: `B2-DRAFT-SKIP-${runId}`,
      });
      const execDraft = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ inflowId: inflowWhileDraft.inflowId });
      expect(execDraft.status).toBe(201);
      expect(execDraft.body.data.summary.totalAllocatedToWalletsMinor).toBe(0);
      expect(execDraft.body.data.evaluations[0].skipReason).toBe('RULE_DRAFT');

      // 6. Activate draft rule via explicit review confirmation endpoint
      const activated = await request(app)
        .post(`/api/v1/split-rules/${rule1Id}/activate`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ confirmActivation: true });
      expect(activated.status).toBe(200);
      expect(activated.body.data.status).toBe('active');

      // Add Priority 10 fixed wallet rule (too large for ₦100k after ₦40k -> will be skipped!) and Priority 5 beneficiary percentage rule
      const rule2Res = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Big Goal Priority 10',
          priority: 10,
          destinationType: 'wallet',
          walletId: wallet2Id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 95_000,
          status: 'active',
          confirmActivation: true,
        });
      expect(rule2Res.status).toBe(201);
      const rule2Id = rule2Res.body.data.id as string;

      const rule3Res = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Family 20 Percent',
          priority: 5,
          destinationType: 'beneficiary',
          beneficiaryId: benId,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 20,
          status: 'active',
          confirmActivation: true,
        });
      expect(rule3Res.status).toBe(201);
      const rule3Id = rule3Res.body.data.id as string;

      // 7. Multi-axis filters on GET /api/v1/split-rules
      const filterBenPct = await request(app)
        .get('/api/v1/split-rules?status=active&destinationType=beneficiary&allocationMethod=percentage&search=mama')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(filterBenPct.status).toBe(200);
      expect(filterBenPct.body.data.map((r: { id: string }) => r.id)).toEqual([
        rule3Id,
      ]);

      const filterDraft = await request(app)
        .get('/api/v1/split-rules?status=draft')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(filterDraft.status).toBe(200);
      expect(filterDraft.body.data).toHaveLength(0);

      // 8. Execute two inflows:
      //    - Inflow A (₦100,000): Rule1 (₦40k) allocated, Rule3 (20% = ₦20k) allocated, Rule2 (₦95k > ₦40k remaining) skipped!
      //    - Inflow B (₦200,000): ALL 3 allocated (₦40k + ₦40k + ₦95k = ₦175k)
      const inflowA = await seedConfirmedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId,
        amountMinor: 10_000_000,
        ref: `B2-ACT-A-${runId}`,
      });
      const execA = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ inflowId: inflowA.inflowId });
      expect(execA.status).toBe(201);
      expect(execA.body.data.status).toBe('partially_completed');

      const inflowB = await seedConfirmedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId,
        amountMinor: 20_000_000,
        ref: `B2-ACT-B-${runId}`,
      });
      const execB = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ inflowId: inflowB.inflowId });
      expect(execB.status).toBe(201);
      expect(execB.body.data.status).toBe('completed');

      // Seed a failed beneficiary payout record for Inflow A to verify `failed` outcome in rule3 history
      await withSystemAuthDbContext(async (tx) => {
        const [resRow] = await tx
          .select()
          .from(beneficiaryReservations)
          .where(eq(beneficiaryReservations.allocationExecutionId, execA.body.data.executionId))
          .limit(1);
        expect(resRow).toBeTruthy();

        await tx.insert(beneficiaryPayouts).values({
          profileId: cust.profileId,
          allocationExecutionId: execA.body.data.executionId,
          inflowId: inflowA.inflowId,
          reservationId: resRow.id,
          beneficiaryId: benId,
          providerName: 'hepaid',
          providerMode: 'Test',
          operationReference: `b2-op-fail-${runId}`,
          idempotencyKey: `b2-fail-payout-${runId}`,
          verifiedBankCode: '058',
          verifiedBankName: 'GTBank',
          verifiedAccountNumberMasked: '******6789',
          verifiedAccountName: 'Mama Ada',
          accountVerifiedAt: new Date(),
          amountMinor: Number(resRow.amountMinor),
          currency: 'NGN',
          narration: 'Monthly family support',
          status: 'failed',
          initiatedByProfileId: cust.profileId,
          failureReason: 'Destination bank timeout',
        });
      });

      // 9. Inspect rule detail & paginated execution history
      // Rule 1 has 3 history items: InflowB (allocated), InflowA (allocated), InflowDraft (skipped/RULE_DRAFT)
      const r1Page1 = await request(app)
        .get(`/api/v1/split-rules/${rule1Id}?limit=2&offset=0`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(r1Page1.status).toBe(200);
      expect(r1Page1.body.data.pagination.total).toBe(3);
      expect(r1Page1.body.data.pagination.hasMore).toBe(true);
      expect(r1Page1.body.data.history).toHaveLength(2);

      const r1Page2 = await request(app)
        .get(`/api/v1/split-rules/${rule1Id}?limit=2&offset=2`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(r1Page2.status).toBe(200);
      expect(r1Page2.body.data.history).toHaveLength(1);
      expect(r1Page2.body.data.history[0].outcome).toBe('skipped');
      expect(r1Page2.body.data.history[0].skipReason).toBe('RULE_DRAFT');

      // Rule 2 has 2 items: InflowB (allocated), InflowA (skipped / INSUFFICIENT_REMAINING_FUNDS)
      const r2Detail = await request(app)
        .get(`/api/v1/split-rules/${rule2Id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(r2Detail.status).toBe(200);
      const r2Outcomes = r2Detail.body.data.history.map(
        (h: { outcome: string; skipReason: string | null }) => ({
          outcome: h.outcome,
          skipReason: h.skipReason,
        }),
      );
      expect(r2Outcomes).toContainEqual({ outcome: 'allocated', skipReason: null });
      expect(r2Outcomes).toContainEqual({
        outcome: 'skipped',
        skipReason: 'INSUFFICIENT_REMAINING_FUNDS',
      });

      // Rule 3 has 1 allocated + 1 failed (from failed payout)
      const r3Detail = await request(app)
        .get(`/api/v1/split-rules/${rule3Id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(r3Detail.status).toBe(200);
      const r3Outcomes = r3Detail.body.data.history.map(
        (h: { outcome: string; failureReason: string | null }) => ({
          outcome: h.outcome,
          failureReason: h.failureReason,
        }),
      );
      expect(r3Outcomes).toContainEqual({ outcome: 'allocated', failureReason: null });
      expect(r3Outcomes).toContainEqual({
        outcome: 'failed',
        failureReason: 'Destination bank timeout',
      });

      // Cross-customer isolation on rule detail -> 404
      const crossRule = await request(app)
        .get(`/api/v1/split-rules/${rule1Id}`)
        .set('Authorization', `Bearer ${otherCust.sessionToken}`);
      expect(crossRule.status).toBe(404);
    });

    it('Phase 2 (FR-09): persists optional wallet description on create/update, rejects >200 chars, and preserves existing wallets without description', async () => {
      const cust = await registerVerifiedCustomer('phase2_wallets');

      // Create wallet WITHOUT description
      const wNoDesc = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Legacy Style Vault',
          category: 'Savings',
          accentColor: '#2563EB',
        });
      expect(wNoDesc.status).toBe(201);
      expect(wNoDesc.body.data.description).toBeNull();

      // Create wallet WITH description
      const wWithDesc = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'School Fees Reserve',
          category: 'Education',
          description: 'Quarterly tuition and books reserve for September term',
          accentColor: '#7C3AED',
        });
      expect(wWithDesc.status).toBe(201);
      expect(wWithDesc.body.data.description).toBe(
        'Quarterly tuition and books reserve for September term',
      );
      const walletId = wWithDesc.body.data.id as string;

      // Reject > 200 characters
      const tooLong = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Too Long Desc',
          category: 'Other',
          description: 'A'.repeat(201),
          accentColor: '#2563EB',
        });
      expect(tooLong.status).toBe(400);

      // Verify persisted in GET /api/v1/wallets and GET /api/v1/wallets/:id
      const listRes = await request(app)
        .get('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(listRes.status).toBe(200);
      const found = listRes.body.data.find(
        (w: { id: string }) => w.id === walletId,
      );
      expect(found.description).toBe(
        'Quarterly tuition and books reserve for September term',
      );

      // Update description
      const updRes = await request(app)
        .patch(`/api/v1/wallets/${walletId}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ description: 'Updated tuition reserve note' });
      expect(updRes.status).toBe(200);
      expect(updRes.body.data.description).toBe('Updated tuition reserve note');

      const detailRes = await request(app)
        .get(`/api/v1/wallets/${walletId}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data.wallet.description).toBe(
        'Updated tuition reserve note',
      );

      // Clear description back to null
      const cleared = await request(app)
        .patch(`/api/v1/wallets/${walletId}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ description: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.description).toBeNull();
    });

    it('Phase 3 (FR-22 & FR-23): exports filtered CSV matching transaction list, enriches transaction details with real metadata, and reconciles PDF statement credits/debits/net movement', async () => {
      const cust = await registerVerifiedCustomer('phase3_tx_export');
      const otherCust = await registerVerifiedCustomer('phase3_other');
      const { salaryAccountId } = await makeCustomerFinanciallyEligible(
        cust.profileId,
      );

      // Wallet with formula-injection-like name to test CSV escaping
      const wRes = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: '=SUM(1,2) Rent Vault',
          category: 'Rent & Housing',
          accentColor: '#2563EB',
        });
      expect(wRes.status).toBe(201);
      const walletId = wRes.body.data.id as string;

      const ruleRes = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Rent Auto 50k',
          priority: 1,
          destinationType: 'wallet',
          walletId,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 50_000,
          status: 'active',
          confirmActivation: true,
        });
      expect(ruleRes.status).toBe(201);

      const oldDate = new Date('2025-02-15T10:00:00.000Z');
      const recentDate = new Date('2026-04-10T12:00:00.000Z');

      const oldInflow = await seedConfirmedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId,
        amountMinor: 10_000_000,
        providerFeeMinor: 5_000, // ₦50 fee on gross ₦100,050
        ref: `B2-OLD-${runId}`,
        occurredAt: oldDate,
      });

      const recentInflow = await seedConfirmedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId,
        amountMinor: 15_000_000,
        providerFeeMinor: 0,
        ref: `B2-RECENT-${runId}`,
        occurredAt: recentDate,
      });

      const execRecent = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ inflowId: recentInflow.inflowId });
      expect(execRecent.status).toBe(201);

      // 1. Filtered list vs filtered CSV export MUST return the exact same matching rows
      const filterQuery = `destinationType=wallet&status=confirmed&search=Rent`;
      const [listFiltered, csvFiltered] = await Promise.all([
        request(app)
          .get(`/api/v1/transactions?${filterQuery}`)
          .set('Authorization', `Bearer ${cust.sessionToken}`),
        request(app)
          .get(`/api/v1/transactions/export?${filterQuery}`)
          .set('Authorization', `Bearer ${cust.sessionToken}`),
      ]);
      expect(listFiltered.status).toBe(200);
      expect(csvFiltered.status).toBe(200);
      expect(csvFiltered.headers['content-type']).toContain('text/csv');

      const matchingItems = listFiltered.body.data as Array<{
        id: string;
        reference: string;
      }>;
      const matchingRefs = matchingItems.map((t) => t.reference);
      expect(matchingRefs.length).toBeGreaterThanOrEqual(1);
      for (const ref of matchingRefs) {
        expect(csvFiltered.text).toContain(ref);
      }
      // Old salary inflow MUST NOT appear in wallet-filtered CSV
      expect(csvFiltered.text).not.toContain(`B2-OLD-${runId}`);
      // Formula-injection prefix (`=SUM(...)`) MUST be neutralized with leading single quote
      expect(csvFiltered.text).toContain("'=SUM(1,2) Rent Vault");

      // Date range filter on CSV export
      const csvDateRange = await request(app)
        .get('/api/v1/transactions/export?dateFrom=2025-01-01&dateTo=2025-03-31')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(csvDateRange.status).toBe(200);
      expect(csvDateRange.text).toContain(`B2-OLD-${runId}`);
      expect(csvDateRange.text).not.toContain(`B2-RECENT-${runId}`);

      // Cross-customer isolation on CSV export
      const otherCsv = await request(app)
        .get('/api/v1/transactions/export')
        .set('Authorization', `Bearer ${otherCust.sessionToken}`);
      expect(otherCsv.status).toBe(200);
      expect(otherCsv.text).not.toContain(`B2-OLD-${runId}`);
      expect(otherCsv.text).not.toContain(`B2-RECENT-${runId}`);

      // 2. Enriched transaction detail for salary inflow (with real provider fee & gross amount)
      const inflowDetail = await request(app)
        .get(`/api/v1/transactions/${oldInflow.customerLedgerTxId}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(inflowDetail.status).toBe(200);
      const inflowTx = inflowDetail.body.data as LedgerTransactionDTO;
      expect(inflowTx.feeMinor).toBe(5_000);
      expect(inflowTx.grossAmountMinor).toBe(10_005_000);
      expect(inflowTx.inflowReference).toBe(`B2-OLD-${runId}`);
      expect(inflowTx.sourceAccountLabel).toContain('TechCorp Payroll Ltd');
      // No split rule applies to a raw salary inflow -> must be null (never fabricated)
      expect(inflowTx.splitRuleName).toBeNull();
      expect(inflowTx.allocationExecutionRef).toBeNull();

      // Enriched transaction detail for wallet allocation leg
      const walletCreditId = matchingItems[0].id;
      const allocDetail = await request(app)
        .get(`/api/v1/transactions/${walletCreditId}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(allocDetail.status).toBe(200);
      const allocTx = allocDetail.body.data as LedgerTransactionDTO;
      expect(allocTx.splitRuleName).toBe('Rent Auto 50k');
      expect(allocTx.allocationExecutionRef).toBeTruthy();
      expect(allocTx.inflowReference).toBe(`B2-RECENT-${runId}`);
      expect(allocTx.sourceAccountLabel).toBeTruthy();
      expect(allocTx.feeMinor).toBe(0);

      // Cross-customer detail -> 404
      const crossDetail = await request(app)
        .get(`/api/v1/transactions/${walletCreditId}`)
        .set('Authorization', `Bearer ${otherCust.sessionToken}`);
      expect(crossDetail.status).toBe(404);

      // 3. Receipt rows & PDF bytes reflect real metadata and "Not applicable" where null
      const inflowReceiptRows = buildTransactionReceiptRows(
        inflowTx,
        'Adaeze Nwachukwu',
      );
      const inflowMap = new Map(inflowReceiptRows);
      expect(inflowMap.get('Associated Split Rule')).toBe('Not applicable');
      expect(inflowMap.get('Fee Breakdown')).toContain('50.00');
      expect(inflowMap.get('Salary Inflow Ref')).toBe(`B2-OLD-${runId}`);

      const allocReceiptRows = buildTransactionReceiptRows(
        allocTx,
        'Adaeze Nwachukwu',
      );
      const allocMap = new Map(allocReceiptRows);
      expect(allocMap.get('Associated Split Rule')).toBe('Rent Auto 50k');
      expect(allocMap.get('Allocation Execution Ref')).toBe(
        allocTx.allocationExecutionRef,
      );
      const receiptBytes = buildTransactionReceiptPdfBytes(
        allocTx,
        'Adaeze Nwachukwu',
      );
      const receiptText = Buffer.from(receiptBytes).toString('latin1');
      expect(receiptText).toContain('%PDF-1.4');
      expect(receiptText).toContain('Rent Auto 50k');

      // 4. PDF Statement totals reconcile Total Credits, Total Debits, Net Movement (NO unsigned Gross Volume)
      const statementSamples: LedgerTransactionDTO[] = [
        { ...inflowTx, direction: 'credit', amountMinor: 10_000_000, status: 'confirmed' },
        { ...allocTx, direction: 'debit', amountMinor: 3_500_000, status: 'confirmed' },
        { ...allocTx, direction: 'debit', amountMinor: 1_500_000, status: 'confirmed' },
      ];
      const totals = computeStatementTotals(statementSamples);
      expect(totals.recordCount).toBe(3);
      expect(totals.creditCount).toBe(1);
      expect(totals.debitCount).toBe(2);
      expect(totals.totalCreditsMinor).toBe(10_000_000);
      expect(totals.totalDebitsMinor).toBe(5_000_000);
      expect(totals.netMovementMinor).toBe(5_000_000);
      expect(totals.netMovementMinor).toBe(
        totals.totalCreditsMinor - totals.totalDebitsMinor,
      );

      const statementPdfBytes = buildTransactionStatementPdfBytes(
        statementSamples,
        { ownerName: 'Adaeze Nwachukwu', status: 'confirmed' },
      );
      const statementText = Buffer.from(statementPdfBytes).toString('latin1');
      expect(statementText).toContain('%PDF-1.4');
      expect(statementText).toContain('Total Credits');
      expect(statementText).toContain('Total Debits');
      expect(statementText).toContain('Net Movement');
      expect(statementText).not.toContain('Gross Volume');
    });

    it('Phase 4 (FR-25): filters analytics KPIs, cash flow series, and actual historical disbursement breakdowns by period (3M/6M/12M/Custom) separately from estimated future split plan', async () => {
      const cust = await registerVerifiedCustomer('phase4_analytics');
      const { salaryAccountId } = await makeCustomerFinanciallyEligible(
        cust.profileId,
      );

      // Configure expected monthly salary so partitionSlices (estimated future plan) is populated
      await request(app)
        .put('/api/v1/salary-profile')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          employerName: 'Analytics Corp',
          expectedMonthlySalaryNgn: 500_000,
          paydayDayOfMonth: 25,
        });

      const wRes = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Housing Vault',
          category: 'Rent & Housing',
          accentColor: '#2563EB',
        });
      const benRes = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          bankName: 'Access Bank',
          bankCode: '044',
          accountNumber: '0098765432',
          accountName: 'Chidi Landlord',
          category: 'Landlord / Rent',
        });
      const walletId = wRes.body.data.id as string;
      const benId = benRes.body.data.id as string;

      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Housing 20%',
          priority: 1,
          destinationType: 'wallet',
          walletId,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 20,
          status: 'active',
          confirmActivation: true,
        });
      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Landlord 10%',
          priority: 2,
          destinationType: 'beneficiary',
          beneficiaryId: benId,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 10,
          status: 'active',
          confirmActivation: true,
        });

      const now = new Date();
      // 1 month ago (inside 3M, 6M, 12M)
      const oneMonthAgo = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15, 10, 0, 0),
      );
      // 8 months ago (outside 3M & 6M, inside 12M)
      const eightMonthsAgo = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 8, 15, 10, 0, 0),
      );

      // Seed inflows AND append-only historical allocation journals at both exact dates
      const recentInf = await seedConfirmedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId,
        amountMinor: 20_000_000, // ₦200k -> ₦40k wallet + ₦20k ben
        ref: `B2-ANA-REC-${runId}`,
        occurredAt: oneMonthAgo,
      });
      const oldInf = await seedConfirmedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId,
        amountMinor: 30_000_000, // ₦300k -> ₦60k wallet + ₦30k ben
        ref: `B2-ANA-OLD-${runId}`,
        occurredAt: eightMonthsAgo,
      });

      await withSystemAuthDbContext(async (tx) => {
        for (const item of [
          {
            inflowId: recentInf.inflowId,
            tag: 'REC',
            occurredAt: oneMonthAgo,
            walletAmt: 4_000_000,
            benAmt: 2_000_000,
          },
          {
            inflowId: oldInf.inflowId,
            tag: 'OLD',
            occurredAt: eightMonthsAgo,
            walletAmt: 6_000_000,
            benAmt: 3_000_000,
          },
        ]) {
          await postDoubleEntryJournal(tx, {
            profileId: cust.profileId,
            journalType: 'wallet_allocation',
            currency: 'NGN',
            status: 'confirmed',
            inflowId: item.inflowId,
            occurredAt: item.occurredAt,
            description: `Historical wallet split ${item.tag}`,
            legs: [
              {
                ownerScope: 'customer',
                profileId: cust.profileId,
                reference: `B2-ANA-WDEB-${item.tag}-${runId}`,
                direction: 'debit',
                entryType: 'wallet_allocation',
                category: 'Rent & Housing',
                destinationType: 'salary_account',
                destinationId: salaryAccountId,
                destinationLabel: 'Salary Account',
                amountMinor: item.walletAmt,
                inflowId: item.inflowId,
              },
              {
                ownerScope: 'customer',
                profileId: cust.profileId,
                reference: `B2-ANA-WCRD-${item.tag}-${runId}`,
                direction: 'credit',
                entryType: 'wallet_allocation',
                category: 'Rent & Housing',
                destinationType: 'wallet',
                destinationId: walletId,
                destinationLabel: 'Housing Vault',
                amountMinor: item.walletAmt,
                inflowId: item.inflowId,
              },
            ],
          });

          await postDoubleEntryJournal(tx, {
            profileId: cust.profileId,
            journalType: 'beneficiary_reservation',
            currency: 'NGN',
            status: 'confirmed',
            inflowId: item.inflowId,
            occurredAt: item.occurredAt,
            description: `Historical beneficiary split ${item.tag}`,
            legs: [
              {
                ownerScope: 'customer',
                profileId: cust.profileId,
                reference: `B2-ANA-BDEB-${item.tag}-${runId}`,
                direction: 'debit',
                entryType: 'beneficiary_reservation',
                category: 'Landlord / Rent',
                destinationType: 'salary_account',
                destinationId: salaryAccountId,
                destinationLabel: 'Salary Account',
                amountMinor: item.benAmt,
                inflowId: item.inflowId,
              },
              {
                ownerScope: 'customer',
                profileId: cust.profileId,
                reference: `B2-ANA-BCRD-${item.tag}-${runId}`,
                direction: 'credit',
                entryType: 'beneficiary_reservation',
                category: 'Landlord / Rent',
                destinationType: 'beneficiary_reserve',
                destinationId: benId,
                destinationLabel: 'Chidi Landlord',
                amountMinor: item.benAmt,
                inflowId: item.inflowId,
              },
            ],
          });
        }
      });

      // 3M analytics includes ONLY 1-month-ago inflow (₦200k inflow, ₦40k wallet, ₦20k beneficiary)
      const res3m = await request(app)
        .get('/api/v1/analytics?period=3m')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(res3m.status).toBe(200);
      expect(res3m.body.data.period).toBe('3m');
      expect(res3m.body.data.cashFlowSeries).toHaveLength(3);
      expect(res3m.body.data.totalConfirmedInflowMinor).toBe(20_000_000);
      expect(res3m.body.data.historicalDisbursements.totalMinor).toBe(6_000_000);
      expect(res3m.body.data.historicalDisbursements.byWallet[0].label).toBe(
        'Housing Vault',
      );
      expect(
        res3m.body.data.historicalDisbursements.byWallet[0].amountMinor,
      ).toBe(4_000_000);
      expect(
        res3m.body.data.historicalDisbursements.byBeneficiary[0].label,
      ).toBe('Chidi Landlord');
      expect(
        res3m.body.data.historicalDisbursements.byBeneficiary[0].amountMinor,
      ).toBe(2_000_000);
      // Estimated future plan (based on ₦500k expected salary) stays separate from actual ₦200k history!
      expect(res3m.body.data.plannedAllocationIsEstimate).toBe(true);
      expect(
        res3m.body.data.partitionSlices.find(
          (s: { category: string }) => s.category === 'wallets',
        ).amountMinor,
      ).toBe(10_000_000); // 20% of ₦500k = ₦100k (distinct from actual ₦40k!)

      // 12M analytics includes BOTH inflows (₦500k inflow, ₦100k wallet, ₦50k beneficiary)
      const res12m = await request(app)
        .get('/api/v1/analytics?period=12m')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(res12m.status).toBe(200);
      expect(res12m.body.data.cashFlowSeries).toHaveLength(12);
      expect(res12m.body.data.totalConfirmedInflowMinor).toBe(50_000_000);
      expect(res12m.body.data.historicalDisbursements.totalMinor).toBe(15_000_000);
      expect(
        res12m.body.data.historicalDisbursements.byWallet[0].amountMinor,
      ).toBe(10_000_000);
      expect(
        res12m.body.data.historicalDisbursements.byBeneficiary[0].amountMinor,
      ).toBe(5_000_000);

      // Custom period isolating ONLY the 8-months-ago month
      const y = eightMonthsAgo.getUTCFullYear();
      const m = String(eightMonthsAgo.getUTCMonth() + 1).padStart(2, '0');
      const resCustom = await request(app)
        .get(`/api/v1/analytics?period=custom&dateFrom=${y}-${m}-01&dateTo=${y}-${m}-28`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(resCustom.status).toBe(200);
      expect(resCustom.body.data.period).toBe('custom');
      expect(resCustom.body.data.totalConfirmedInflowMinor).toBe(30_000_000);
      expect(
        resCustom.body.data.historicalDisbursements.byWallet[0].amountMinor,
      ).toBe(6_000_000);

      // Invalid custom range (dateFrom > dateTo) -> 400
      const badCustom = await request(app)
        .get('/api/v1/analytics?period=custom&dateFrom=2026-06-01&dateTo=2026-01-01')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(badCustom.status).toBe(400);
    });

    it('Phase 5A (FR-26): allows authenticated customer password change, revokes other customer sessions only, and isolates same-email admin account', async () => {
      const sharedEmail = `shared_pw_${runId}@batch2.paysplit.test`;
      const initialCustPassword = 'CustOldPass!2026';
      const newCustPassword = 'CustNewPass!2027';
      const adminPassword = 'AdminSecret!2026';

      const cust = await registerVerifiedCustomer('shared_pw', {
        email: sharedEmail,
        password: initialCustPassword,
      });
      await seedAdminAccountWithEmail(sharedEmail, adminPassword);

      // Create a second customer session AND an independent admin session
      const custLogin2 = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: sharedEmail, password: initialCustPassword });
      expect(custLogin2.status).toBe(200);
      const secondCustToken = custLogin2.body.sessionToken as string;

      const adminLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: sharedEmail, password: adminPassword, adminPortal: true });
      expect(adminLogin.status).toBe(200);
      const adminToken = adminLogin.body.sessionToken as string;

      // Wrong current password -> 401
      const wrongPw = await request(app)
        .post('/api/v1/profile/change-password')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          currentPassword: 'WrongPassword!1',
          newPassword: newCustPassword,
          confirmPassword: newCustPassword,
        });
      expect(wrongPw.status).toBe(401);

      // Weak new password -> 400
      const weakPw = await request(app)
        .post('/api/v1/profile/change-password')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          currentPassword: initialCustPassword,
          newPassword: 'short',
          confirmPassword: 'short',
        });
      expect(weakPw.status).toBe(400);

      // Valid password change succeeds
      const okChange = await request(app)
        .post('/api/v1/profile/change-password')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          currentPassword: initialCustPassword,
          newPassword: newCustPassword,
          confirmPassword: newCustPassword,
        });
      expect(okChange.status).toBe(200);
      expect(okChange.body.data.changed).toBe(true);
      expect(okChange.body.data.revokedOtherSessions).toBe(true);

      // Current session remains valid; second customer session is revoked!
      const currentMe = await request(app)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(currentMe.status).toBe(200);
      expect(currentMe.body.authenticated).toBe(true);

      const secondMe = await request(app)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${secondCustToken}`);
      expect(secondMe.status).toBe(200);
      expect(secondMe.body.authenticated).toBe(false);

      const secondProtected = await request(app)
        .get('/api/v1/wallets')
        .set('Authorization', `Bearer ${secondCustToken}`);
      expect(secondProtected.status).toBe(401);

      // Old password rejected, new password works for customer login
      const oldLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: sharedEmail, password: initialCustPassword });
      expect(oldLogin.status).toBe(401);

      const newLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: sharedEmail, password: newCustPassword });
      expect(newLogin.status).toBe(200);

      // Same-email admin session AND admin password remain 100% unaffected!
      const adminMe = await request(app)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminMe.status).toBe(200);
      expect(adminMe.body.data.role).toBe('admin');

      const adminLoginAfter = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: sharedEmail, password: adminPassword, adminPortal: true });
      expect(adminLoginAfter.status).toBe(200);
    });

    it('Phase 5B (FR-26): blocks account closure when balances/reservations exist, safely closes when clear, preserves ledger history, blocks future logins/resets, and leaves same-email admin unaffected', async () => {
      const sharedEmail = `shared_close_${runId}@batch2.paysplit.test`;
      const custPassword = 'CloseCust!2026';
      const adminPassword = 'CloseAdmin!2026';

      const cust = await registerVerifiedCustomer('shared_close', {
        email: sharedEmail,
        password: custPassword,
      });
      await seedAdminAccountWithEmail(sharedEmail, adminPassword);
      const { salaryAccountId } = await makeCustomerFinanciallyEligible(
        cust.profileId,
      );

      const wRes = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Savings Vault', category: 'Savings', accentColor: '#2563EB' });
      const walletId = wRes.body.data.id as string;

      const ruleRes = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Auto Save 50k',
          priority: 1,
          destinationType: 'wallet',
          walletId,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 50_000,
          status: 'active',
          confirmActivation: true,
        });
      expect(ruleRes.status).toBe(201);
      const ruleId = ruleRes.body.data.id as string;

      // Fund salary account ₦100k and split ₦50k to wallet -> BOTH salary (₦50k) and wallet (₦50k) non-zero!
      const inflow = await seedConfirmedSalaryInflow({
        profileId: cust.profileId,
        salaryAccountId,
        amountMinor: 10_000_000,
        ref: `B2-CLOSE-${runId}`,
      });
      const execRes = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ inflowId: inflow.inflowId });
      expect(execRes.status).toBe(201);

      // 1. Closure check MUST report blockers
      const checkBlocked = await request(app)
        .get('/api/v1/profile/closure-check')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(checkBlocked.status).toBe(200);
      expect(checkBlocked.body.data.canClose).toBe(false);
      const blockerCodes = checkBlocked.body.data.blockers.map(
        (b: { code: string }) => b.code,
      );
      expect(blockerCodes).toContain('NON_ZERO_SALARY_BALANCE');
      expect(blockerCodes).toContain('NON_ZERO_WALLET_BALANCE');

      // 2. Attempting to close while funded -> 409 ACCOUNT_CLOSURE_BLOCKED
      const blockedAttempt = await request(app)
        .post('/api/v1/profile/close-account')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          confirmClosure: true,
          confirmationText: 'CLOSE ACCOUNT',
          currentPassword: custPassword,
        });
      expect(blockedAttempt.status).toBe(409);
      expect(blockedAttempt.body.code).toBe('ACCOUNT_CLOSURE_BLOCKED');

      // 3. Move ₦50k from wallet back to salary account, then disburse full ₦100k out via balanced ledger settlement
      const withdrawRes = await request(app)
        .post(`/api/v1/wallets/${walletId}/withdraw`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          amountNgn: 50_000,
          idempotencyKey: `b2-close-wdr-${runId}`,
        });
      expect(withdrawRes.status).toBe(201);

      await withSystemAuthDbContext(async (tx) => {
        const payoutClearing = await ensureSystemLedgerAccount(tx, {
          accountType: 'provider_collection_clearing',
          providerName: 'hepaid',
          providerProductId: null,
          providerMode: 'Test',
          currency: 'NGN',
        });

        await postDoubleEntryJournal(tx, {
          profileId: cust.profileId,
          journalType: 'beneficiary_payout',
          currency: 'NGN',
          status: 'confirmed',
          description: 'Final balance sweep before closure',
          legs: [
            {
              ownerScope: 'customer',
              profileId: cust.profileId,
              reference: `B2-SWEEP-DEB-${runId}`,
              direction: 'debit',
              entryType: 'beneficiary_payout',
              category: 'Final Payout',
              destinationType: 'salary_account',
              destinationId: salaryAccountId,
              destinationLabel: 'Salary Account',
              amountMinor: 10_000_000,
            },
            {
              ownerScope: 'system',
              profileId: null,
              ledgerAccountId: payoutClearing.id,
              relatedProfileId: cust.profileId,
              reference: `B2-SWEEP-CRD-${runId}`,
              direction: 'credit',
              entryType: 'beneficiary_payout',
              category: 'Provider Collection Clearing',
              destinationType: 'provider_collection_clearing',
              destinationId: payoutClearing.id,
              destinationLabel: payoutClearing.name,
              amountMinor: 10_000_000,
            },
          ],
        });
      });

      // Closure check now reports canClose = true
      const checkClear = await request(app)
        .get('/api/v1/profile/closure-check')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(checkClear.status).toBe(200);
      expect(checkClear.body.data.canClose).toBe(true);
      expect(checkClear.body.data.blockers).toHaveLength(0);

      // Count historical ledger & execution records before closure
      const beforeCounts = await withSystemAuthDbContext(async (tx) => {
        const [ledgers, execs] = await Promise.all([
          tx
            .select()
            .from(ledgerTransactions)
            .where(eq(ledgerTransactions.profileId, cust.profileId)),
          tx
            .select()
            .from(allocationExecutions)
            .where(eq(allocationExecutions.profileId, cust.profileId)),
        ]);
        return { ledgers: ledgers.length, execs: execs.length };
      });
      expect(beforeCounts.ledgers).toBeGreaterThan(0);
      expect(beforeCounts.execs).toBe(1);

      // 4. Close customer account
      const closeRes = await request(app)
        .post('/api/v1/profile/close-account')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          confirmClosure: true,
          confirmationText: 'CLOSE ACCOUNT',
          currentPassword: custPassword,
          reason: 'Assessment verification test',
        });
      expect(closeRes.status).toBe(200);
      expect(closeRes.body.data.closed).toBe(true);
      expect(closeRes.body.data.pausedRulesCount).toBe(1);
      expect(closeRes.body.data.revokedSessionsCount).toBeGreaterThanOrEqual(1);
      expect(closeRes.body.data.ledgerPreserved).toBe(true);

      // 5. Verify DB state: account_status='closed', closed_at set, split rule paused, ledger & executions preserved
      const afterDb = await withSystemAuthDbContext(async (tx) => {
        const [prof] = await tx
          .select()
          .from(profiles)
          .where(eq(profiles.id, cust.profileId))
          .limit(1);
        const [rule] = await tx
          .select()
          .from(splitRules)
          .where(eq(splitRules.id, ruleId))
          .limit(1);
        const ledgers = await tx
          .select()
          .from(ledgerTransactions)
          .where(eq(ledgerTransactions.profileId, cust.profileId));
        const execs = await tx
          .select()
          .from(allocationExecutions)
          .where(eq(allocationExecutions.profileId, cust.profileId));
        const sessions = await tx
          .select()
          .from(authSessions)
          .where(eq(authSessions.profileId, cust.profileId));
        return { prof, rule, ledgers, execs, sessions };
      });
      expect(afterDb.prof.accountStatus).toBe('closed');
      expect(afterDb.prof.closedAt).toBeTruthy();
      expect(afterDb.rule.status).toBe('paused');
      expect(afterDb.ledgers).toHaveLength(beforeCounts.ledgers);
      expect(afterDb.execs).toHaveLength(beforeCounts.execs);
      expect(afterDb.sessions.every((s) => s.revokedAt !== null)).toBe(true);

      // 6. Existing session rejected, future customer login blocked (403 ACCOUNT_CLOSED), password reset produces no token
      const protectedAfterClose = await request(app)
        .get('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect([401, 403]).toContain(protectedAfterClose.status);

      const loginAfterClose = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: sharedEmail, password: custPassword });
      expect(loginAfterClose.status).toBe(403);
      expect(loginAfterClose.body.code).toBe('ACCOUNT_CLOSED');

      const resetAfterClose = await request(app)
        .post('/api/v1/auth/forgot-password')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: sharedEmail });
      expect(resetAfterClose.status).toBe(200);
      expect(resetAfterClose.body.previewResetPath).toBeUndefined();

      // 7. Same-email administrator account remains 100% active & able to authenticate!
      const adminLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: sharedEmail, password: adminPassword, adminPortal: true });
      expect(adminLogin.status).toBe(200);
      expect(adminLogin.body.data.role).toBe('admin');
    });

    it('Phase 6: rejects POST /api/v1/salary-account/refresh for sandbox_internal accounts with 400 and ZERO outbound provider HTTP calls', async () => {
      const cust = await registerVerifiedCustomer('phase6_sandbox_refresh');
      await makeCustomerFinanciallyEligible(cust.profileId, {
        providerName: 'sandbox_internal',
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      try {
        const res = await request(app)
          .post('/api/v1/salary-account/refresh')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .set('X-Requested-With', 'PaySplitClient')
          .send({});

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('SANDBOX_INTERNAL_ACCOUNT_NO_REFRESH');
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });
  },
);
