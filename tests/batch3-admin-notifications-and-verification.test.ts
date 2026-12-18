import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withSystemAuthDbContext } from '../src/db/index.ts';
import {
  authCredentials,
  kycVerifications,
  ledgerTransactions,
  notificationDeliveries,
  onboardingProgress,
  profiles,
  rateLimitBuckets,
  salaryCollectionAccounts,
  salaryInflows,
  userRoles,
} from '../src/db/schema.ts';
import { hashPassword } from '../src/lib/security/crypto.ts';
import {
  resetEmailAdapterForTest,
  setEmailAdapterForTest,
  type TransactionalEmailPayload,
} from '../src/modules/auth/email.adapter.ts';
import {
  ensureSystemLedgerAccount,
  postDoubleEntryJournal,
} from '../src/modules/finance/ledger.service.ts';

const app = createExpressApp();
const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const sentEmails: TransactionalEmailPayload[] = [];
let failNextEmail = false;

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
  opts: {
    firstName?: string;
    lastName?: string;
    email?: string;
    password?: string;
  } = {},
) {
  const email = opts.email ?? `${prefix}_${runId}@batch3.paysplit.test`;
  const password = opts.password ?? 'Batch3Cust!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: opts.firstName ?? 'Chinedu',
      lastName: opts.lastName ?? 'Okafor',
      email,
      password,
      confirmPassword: password,
    });
  expect(reg.status).toBe(201);

  const profileId = reg.body.data.profile.id as string;
  const sessionToken = reg.body.sessionToken as string;
  const verifyUrl =
    (reg.body.previewVerificationPath as string | undefined) ??
    [...sentEmails]
      .reverse()
      .find(
        (m) => m.kind === 'email_verification' && m.to.toLowerCase() === email.toLowerCase(),
      )?.actionUrl;
  expect(verifyUrl).toBeTruthy();
  const verifyToken = new URL(verifyUrl!, 'http://localhost:3000').searchParams.get(
    'token',
  )!;

  const vRes = await request(app)
    .post('/api/v1/auth/verify-email')
    .set('X-Requested-With', 'PaySplitClient')
    .send({ token: verifyToken });
  expect(vRes.status).toBe(200);

  return { profileId, sessionToken, email, password };
}

async function seedAdminAccount(email: string, password: string) {
  const passwordHash = await hashPassword(password);
  const profileId = await withSystemAuthDbContext(async (tx) => {
    const [profile] = await tx
      .insert(profiles)
      .values({
        authUserId: `b3_admin_${crypto.randomBytes(6).toString('hex')}`,
        email: email.toLowerCase(),
        portalScope: 'admin',
        firstName: 'Batch3',
        lastName: 'Admin',
        emailVerifiedAt: new Date(),
        accountStatus: 'active',
      })
      .returning();

    await tx.insert(userRoles).values({
      profileId: profile.id,
      role: 'super_admin',
    });

    await tx.insert(authCredentials).values({
      profileId: profile.id,
      passwordHash,
      passwordUpdatedAt: new Date(),
    });

    return profile.id;
  });

  const loginRes = await request(app)
    .post('/api/v1/auth/login')
    .set('X-Requested-With', 'PaySplitClient')
    .send({ email, password, adminPortal: true });
  expect(loginRes.status).toBe(200);

  return {
    profileId,
    sessionToken: loginRes.body.sessionToken as string,
    email,
    password,
  };
}

async function makeCustomerFinanciallyEligible(
  profileId: string,
  opts: { providerName?: 'hepaid' | 'sandbox_internal' } = {},
) {
  const suffix = Math.floor(10000000 + Math.random() * 89999999).toString();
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
        providerCustomerId: `b3_cust_${suffix}`,
        providerAccountId: `b3_acct_${suffix}`,
        providerReference: `paysplit-b3-${suffix}`,
        accountNumber: `90${suffix}`,
        accountName: 'PAYSPLIT / CHINEDU OKAFOR',
        bankName: 'Wema Bank',
        bankCode: '035',
        currency: 'NGN',
        status: 'active',
        provisionedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: salaryCollectionAccounts.profileId,
        set: {
          providerName,
          status: 'active',
          accountNumber: `90${suffix}`,
          bankName: 'Wema Bank',
          updatedAt: new Date(),
        },
      })
      .returning();

    return acct;
  });
}

async function seedConfirmedProviderInflow(input: {
  profileId: string;
  salaryAccountId: string;
  amountMinor: number;
  occurredAt: Date;
  reference: string;
}) {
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
        profileId: input.profileId,
        salaryAccountId: input.salaryAccountId,
        providerName: 'hepaid',
        providerTransactionRef: input.reference,
        providerEventId: `evt_${input.reference}`,
        providerMode: 'Test',
        amountMinor: input.amountMinor,
        grossAmountMinor: input.amountMinor,
        providerFeeMinor: 0,
        netAmountMinor: input.amountMinor,
        currency: 'NGN',
        status: 'confirmed',
        payerName: 'Employer Payroll Ltd',
        payerBankName: 'GTBank',
        narration: 'Monthly Payroll Credit',
        confirmedAt: input.occurredAt,
        createdAt: input.occurredAt,
      })
      .returning();

    const journal = await postDoubleEntryJournal(tx, {
      journalType: 'salary_inflow',
      currency: 'NGN',
      status: 'confirmed',
      inflowId: inflow.id,
      occurredAt: input.occurredAt,
      legs: [
        {
          ownerScope: 'system',
          ledgerAccountId: clearing.id,
          relatedProfileId: input.profileId,
          reference: `CLR-${input.reference}`,
          direction: 'debit',
          entryType: 'salary_inflow',
          category: 'Provider Collection Clearing',
          destinationType: 'provider_collection_clearing',
          destinationId: clearing.id,
          destinationLabel: 'HePaid Clearing',
          amountMinor: input.amountMinor,
          inflowId: inflow.id,
          providerReference: input.reference,
          narration: 'Monthly Payroll Credit',
        },
        {
          ownerScope: 'customer',
          profileId: input.profileId,
          reference: `SAL-${input.reference}`,
          direction: 'credit',
          entryType: 'salary_inflow',
          category: 'Salary Inflow',
          destinationType: 'salary_account',
          destinationId: input.salaryAccountId,
          destinationLabel: 'Salary Account',
          amountMinor: input.amountMinor,
          inflowId: inflow.id,
          providerReference: input.reference,
          narration: 'Monthly Payroll Credit',
        },
      ],
    });

    return { inflow, journal };
  });
}

describe('Batch 3 — Admin Operations, Notifications, Monthly Split Summary & Verification', () => {
  const prevEnv = {
    PAYSPLIT_APP_MODE: process.env['PAYSPLIT_APP_MODE'],
    HEPAID_ENV: process.env['HEPAID_ENV'],
    ENABLE_SANDBOX_ADMIN_DEPOSIT: process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'],
  };

  let admin: Awaited<ReturnType<typeof seedAdminAccount>>;
  let customerA: Awaited<ReturnType<typeof registerVerifiedCustomer>>;
  let customerB: Awaited<ReturnType<typeof registerVerifiedCustomer>>;
  let sharedEmailCustomer: Awaited<ReturnType<typeof registerVerifiedCustomer>>;
  let sharedEmailAdmin: Awaited<ReturnType<typeof seedAdminAccount>>;
  let accountA: Awaited<ReturnType<typeof makeCustomerFinanciallyEligible>>;

  beforeAll(async () => {
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
    process.env['HEPAID_ENV'] = 'sandbox';
    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] = 'true';

    setEmailAdapterForTest({
      isSmtpConfigured: () => true,
      async send(payload) {
        if (failNextEmail) {
          failNextEmail = false;
          throw new Error('Simulated SMTP gateway timeout');
        }
        sentEmails.push(payload);
        return {
          delivered: true,
          mode: 'smtp',
          messageId: `msg_${sentEmails.length}`,
        };
      },
    });

    await clearRateLimits();

    admin = await seedAdminAccount(
      `ops_admin_${runId}@batch3.paysplit.test`,
      'AdminBatch3!2026',
    );
    customerA = await registerVerifiedCustomer('cust_a', {
      firstName: 'Adaobi',
      lastName: 'Eze',
    });
    customerB = await registerVerifiedCustomer('cust_b', {
      firstName: 'Tunde',
      lastName: 'Balogun',
    });

    // Same email shared across customer and admin portals with independent passwords
    const sharedEmail = `dual_portal_${runId}@batch3.paysplit.test`;
    sharedEmailCustomer = await registerVerifiedCustomer('dual_cust', {
      firstName: 'Dual',
      lastName: 'Customer',
      email: sharedEmail,
      password: 'DualCustPassword!1',
    });
    sharedEmailAdmin = await seedAdminAccount(sharedEmail, 'DualAdminPassword!2');

    accountA = await makeCustomerFinanciallyEligible(customerA.profileId);

    // Create a wallet + beneficiary + active split rules for Customer A
    const wRes = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        name: 'Emergency Reserve',
        category: 'Emergency',
        description: 'Rainy day savings buffer',
        accentColor: '#10B981',
      });
    expect(wRes.status).toBe(201);
    const walletId = wRes.body.data.id as string;

    const bRes = await request(app)
      .post('/api/v1/beneficiaries')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        accountName: 'Ngozi Eze',
        bankName: 'GTBank',
        bankCode: '058',
        accountNumber: '0123456789',
        category: 'Family',
      });
    expect(bRes.status).toBe(201);
    const beneficiaryId = bRes.body.data.id as string;

    const r1 = await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        name: 'Emergency Fixed',
        priority: 1,
        destinationType: 'wallet',
        walletId,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 1000, // NGN 1,000.00 = 100,000 kobo
        status: 'active',
        confirmActivation: true,
      });
    expect(r1.status).toBe(201);

    const r2 = await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        name: 'Family Support',
        priority: 2,
        destinationType: 'beneficiary',
        beneficiaryId,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 500, // NGN 500.00 = 50,000 kobo
        status: 'active',
        confirmActivation: true,
      });
    expect(r2.status).toBe(201);

    // Seed an older confirmed provider inflow (45 days ago) to verify period filtering
    const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    await seedConfirmedProviderInflow({
      profileId: customerA.profileId,
      salaryAccountId: accountA.id,
      amountMinor: 250_000,
      occurredAt: fortyFiveDaysAgo,
      reference: `PROV-OLD-${runId}`,
    });

    // Execute a simulated sandbox pay-in today (triggers automatic split: 100k wallet + 50k beneficiary reserve + 50k remainder)
    const simRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: customerA.profileId,
        amountMinor: 200_000, // NGN 2,000.00
        reference: `SIM-B3-${runId}`,
        payerName: 'Sandbox Payroll Runner',
        narration: 'Batch 3 simulated salary pay-in',
      });
    expect(simRes.status).toBe(201);

    // Withdraw 25,000 minor (NGN 250.00) from wallet back to salary account
    const wdRes = await request(app)
      .post(`/api/v1/wallets/${walletId}/withdraw`)
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .set('Idempotency-Key', `wd-b3-${runId}`)
      .send({
        amountMinor: 25_000,
        narration: 'Move part of reserve back',
      });
    expect(wdRes.status).toBe(201);

    // Customer A submits a sandbox funding request (persisted sandbox activity)
    const frRes = await request(app)
      .post('/api/v1/sandbox-funding-requests')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        amountMinor: 150_000,
        reason: 'Batch 3 funding queue verification',
      });
    expect(frRes.status).toBe(201);
  });

  afterEach(() => {
    failNextEmail = false;
  });

  afterAll(() => {
    resetEmailAdapterForTest();
    process.env['PAYSPLIT_APP_MODE'] = prevEnv.PAYSPLIT_APP_MODE;
    process.env['HEPAID_ENV'] = prevEnv.HEPAID_ENV;
    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] =
      prevEnv.ENABLE_SANDBOX_ADMIN_DEPOSIT;
  });

  it('FR-29 & RBAC: serves period-bounded database-backed Admin Overview metrics and blocks customers/unauthenticated callers', async () => {
    const unauth = await request(app).get('/api/v1/admin/overview-metrics');
    expect(unauth.status).toBe(401);

    const custForbidden = await request(app)
      .get('/api/v1/admin/overview-metrics')
      .set('Authorization', `Bearer ${sharedEmailCustomer.sessionToken}`);
    expect(custForbidden.status).toBe(403);

    const invalidPeriod = await request(app)
      .get('/api/v1/admin/overview-metrics?period=1y')
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(invalidPeriod.status).toBe(400);

    const m7d = await request(app)
      .get('/api/v1/admin/overview-metrics?period=7d')
      .set('Authorization', `Bearer ${sharedEmailAdmin.sessionToken}`);
    expect(m7d.status).toBe(200);
    expect(m7d.body.data.period).toBe('7d');
    expect(m7d.body.data.inflows.simulatedSandboxCount).toBeGreaterThanOrEqual(1);
    expect(m7d.body.data.inflows.simulatedSandboxMinor).toBeGreaterThanOrEqual(200_000);
    expect(m7d.body.data.walletWithdrawals.count).toBeGreaterThanOrEqual(1);
    expect(m7d.body.data.walletWithdrawals.totalMinor).toBeGreaterThanOrEqual(25_000);
    expect(m7d.body.data.fundingRequests.pendingCount).toBeGreaterThanOrEqual(1);

    const mAll = await request(app)
      .get('/api/v1/admin/overview-metrics?period=all')
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(mAll.status).toBe(200);
    // 45-day-old provider inflow is included in `all` (and greater than `7d` provider inflows)
    expect(mAll.body.data.inflows.confirmedProviderMinor).toBeGreaterThanOrEqual(
      m7d.body.data.inflows.confirmedProviderMinor + 250_000,
    );
    expect(mAll.body.data.users.totalCustomers).toBeGreaterThanOrEqual(3);
    expect(mAll.body.data.users.kycApproved).toBeGreaterThanOrEqual(1);
    expect(mAll.body.data.destinationsAndRules.activeSplitRules).toBeGreaterThanOrEqual(2);
  });

  it('FR-31: exposes read-only platform-wide Admin Transactions with filters, pagination, and balanced journal audit detail', async () => {
    const custForbidden = await request(app)
      .get('/api/v1/admin/transactions')
      .set('Authorization', `Bearer ${customerA.sessionToken}`);
    expect(custForbidden.status).toBe(403);

    // Filter by customer + sourceChannel=sandbox_simulated
    const simList = await request(app)
      .get(
        `/api/v1/admin/transactions?profileId=${customerA.profileId}&sourceChannel=sandbox_simulated&page=1&pageSize=10`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(simList.status).toBe(200);
    expect(simList.body.data.items.length).toBeGreaterThanOrEqual(1);
    expect(
      simList.body.data.items.every(
        (i: { sourceChannel: string; profileId: string }) =>
          i.sourceChannel === 'sandbox_simulated' &&
          i.profileId === customerA.profileId,
      ),
    ).toBe(true);

    // Filter by sourceChannel=provider catches our seeded provider inflow
    const provList = await request(app)
      .get(
        `/api/v1/admin/transactions?profileId=${customerA.profileId}&sourceChannel=provider&search=PROV-OLD-${runId}`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(provList.status).toBe(200);
    expect(provList.body.data.items).toHaveLength(1);

    // Inspect read-only transaction detail
    const txId = simList.body.data.items[0].id as string;
    const detail = await request(app)
      .get(`/api/v1/admin/transactions/${txId}`)
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.readOnly).toBe(true);
    expect(detail.body.data.customer.id).toBe(customerA.profileId);
    expect(detail.body.data.journal).not.toBeNull();
    expect(detail.body.data.journal.balanced).toBe(true);
    expect(detail.body.data.journal.totalDebitsMinor).toBe(
      detail.body.data.journal.totalCreditsMinor,
    );
    expect(detail.body.data.inflow?.isSimulated).toBe(true);
    expect(detail.body.data.allocationExecution).not.toBeNull();
  });

  it('FR-32: exposes Admin Sandbox Test Runs with eligible-user filtering, ineligibility breakdown, and inspectable split run detail', async () => {
    const custForbidden = await request(app)
      .get('/api/v1/admin/test-runs')
      .set('Authorization', `Bearer ${customerA.sessionToken}`);
    expect(custForbidden.status).toBe(403);

    const runsRes = await request(app)
      .get('/api/v1/admin/test-runs')
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(runsRes.status).toBe(200);

    const eligibleIds = runsRes.body.data.eligibleCustomers.map(
      (c: { profileId: string }) => c.profileId,
    );
    // Customer A (KYC approved + active salary account) IS eligible; Customer B (no KYC) is NOT
    expect(eligibleIds).toContain(customerA.profileId);
    expect(eligibleIds).not.toContain(customerB.profileId);
    expect(
      runsRes.body.data.ineligibleSummary.totalIneligibleCustomers,
    ).toBeGreaterThanOrEqual(2);

    const eligibleA = runsRes.body.data.eligibleCustomers.find(
      (c: { profileId: string }) => c.profileId === customerA.profileId,
    );
    expect(eligibleA.activeRulesCount).toBe(2);
    expect(eligibleA.activeRulesPreview).toHaveLength(2);

    // Persisted simulated pay-in and funding request both appear
    const simRun = runsRes.body.data.runs.find(
      (r: { kind: string; profileId: string }) =>
        r.kind === 'simulated_pay_in' && r.profileId === customerA.profileId,
    );
    expect(simRun).toBeDefined();
    expect(simRun.isSandboxActivity).toBe(true);
    expect(simRun.allocatedRulesCount).toBe(2);

    const fundingRun = runsRes.body.data.runs.find(
      (r: { kind: string; profileId: string }) =>
        r.kind === 'funding_request' && r.profileId === customerA.profileId,
    );
    expect(fundingRun).toBeDefined();

    // Inspect rule-by-rule breakdown of the simulated pay-in test run
    const detailRes = await request(app)
      .get(`/api/v1/admin/test-runs/${encodeURIComponent(simRun.id)}`)
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.simulatedLabel).toMatch(/Simulated/i);
    expect(detailRes.body.data.execution).not.toBeNull();
    expect(detailRes.body.data.execution.totalWalletAllocatedMinor).toBe(100_000);
    expect(detailRes.body.data.execution.totalBeneficiaryReservedMinor).toBe(50_000);
    expect(detailRes.body.data.execution.spendableRemainderMinor).toBe(50_000);
    expect(detailRes.body.data.execution.evaluations).toHaveLength(2);
  });

  it('FR-24 Monthly Split Summary: accurately summarizes executed activity, prevents duplicates, handles empty months, respects disabled toggle, and safely retries after SMTP failure without ledger corruption', async () => {
    const now = new Date();
    const currentMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

    // Admin cannot call customer monthly summary endpoint
    const adminBlocked = await request(app)
      .get(`/api/v1/notifications/monthly-summary?month=${currentMonth}`)
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(adminBlocked.status).toBe(403);

    // Invalid month format rejected
    const badMonth = await request(app)
      .get('/api/v1/notifications/monthly-summary?month=2026-13')
      .set('Authorization', `Bearer ${customerA.sessionToken}`);
    expect(badMonth.status).toBe(400);

    // 1. Executed activity totals for current UTC month (zero double-counting!)
    const summaryRes = await request(app)
      .get(`/api/v1/notifications/monthly-summary?month=${currentMonth}`)
      .set('Authorization', `Bearer ${customerA.sessionToken}`);
    expect(summaryRes.status).toBe(200);
    const s = summaryRes.body.data;
    expect(s.isActualExecutedActivity).toBe(true);
    expect(s.hasActivity).toBe(true);
    expect(s.inflows.sandboxSimulatedCount).toBe(1);
    expect(s.inflows.sandboxSimulatedMinor).toBe(200_000);
    expect(s.allocations.executionsCount).toBe(1);
    expect(s.allocations.totalWalletAllocatedMinor).toBe(100_000);
    expect(s.allocations.totalBeneficiaryReservedMinor).toBe(50_000);
    expect(s.allocations.unallocatedRemainderMinor).toBe(50_000);
    expect(s.allocations.byWallet).toHaveLength(1);
    expect(s.allocations.byWallet[0].amountMinor).toBe(100_000);
    expect(s.walletWithdrawals.count).toBe(1);
    expect(s.walletWithdrawals.totalMinor).toBe(25_000);
    expect(s.beneficiaryPayouts.reservedCount).toBe(1);
    expect(s.beneficiaryPayouts.reservedMinor).toBe(50_000);

    // 2. Simulate transient email provider failure -> records failed delivery, leaves ledger untouched, allows safe retry
    const ledgerCountBefore = await withSystemAuthDbContext(async (tx) => {
      const rows = await tx
        .select({ id: ledgerTransactions.id })
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.profileId, customerA.profileId));
      return rows.length;
    });

    const emailsBeforeFailure = sentEmails.length;
    failNextEmail = true;
    const failedSend = await request(app)
      .post('/api/v1/notifications/monthly-summary/send')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ month: currentMonth });
    expect(failedSend.status).toBe(200);
    expect(failedSend.body.data.outcome).toBe('failed');
    expect(failedSend.body.data.delivery.status).toBe('failed');
    expect(failedSend.body.data.delivery.attemptCount).toBe(1);
    expect(sentEmails.length).toBe(emailsBeforeFailure);

    const ledgerCountAfterFailure = await withSystemAuthDbContext(async (tx) => {
      const rows = await tx
        .select({ id: ledgerTransactions.id })
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.profileId, customerA.profileId));
      return rows.length;
    });
    expect(ledgerCountAfterFailure).toBe(ledgerCountBefore);

    // 3. Retry succeeds -> transitions to 'sent', attemptCount === 2, email dispatched once
    const retrySend = await request(app)
      .post('/api/v1/notifications/monthly-summary/send')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ month: currentMonth });
    expect(retrySend.status).toBe(200);
    expect(retrySend.body.data.outcome).toBe('sent');
    expect(retrySend.body.data.delivery.status).toBe('sent');
    expect(retrySend.body.data.delivery.attemptCount).toBe(2);
    expect(sentEmails.length).toBe(emailsBeforeFailure + 1);
    expect(sentEmails[sentEmails.length - 1]!.kind).toBe('monthly_split_summary');
    expect(sentEmails[sentEmails.length - 1]!.to).toBe(customerA.email);

    // 4. Duplicate-send prevention -> same (profile, month) returns already_sent without sending another email
    const dupSend = await request(app)
      .post('/api/v1/notifications/monthly-summary/send')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ month: currentMonth });
    expect(dupSend.status).toBe(200);
    expect(dupSend.body.data.outcome).toBe('already_sent');
    expect(sentEmails.length).toBe(emailsBeforeFailure + 1);

    // 5. Empty-activity month handled cleanly
    const emptySummary = await request(app)
      .get('/api/v1/notifications/monthly-summary?month=2025-01')
      .set('Authorization', `Bearer ${customerA.sessionToken}`);
    expect(emptySummary.status).toBe(200);
    expect(emptySummary.body.data.hasActivity).toBe(false);
    expect(emptySummary.body.data.inflows.completedTotalMinor).toBe(0);

    // 6. Disabled preference skips sending cleanly (Customer B disables monthlySplitSummary)
    const disableRes = await request(app)
      .patch('/api/v1/profile/notifications')
      .set('Authorization', `Bearer ${customerB.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ monthlySplitSummary: false });
    expect(disableRes.status).toBe(200);

    const emailsBeforeSkip = sentEmails.length;
    const skippedSend = await request(app)
      .post('/api/v1/notifications/monthly-summary/send')
      .set('Authorization', `Bearer ${customerB.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ month: currentMonth });
    expect(skippedSend.status).toBe(200);
    expect(skippedSend.body.data.outcome).toBe('skipped_disabled');
    expect(sentEmails.length).toBe(emailsBeforeSkip);

    // 7. Admin batch run deduplicates Customer A (already_sent) and respects Customer B (skipped_disabled)
    const batchRes = await request(app)
      .post('/api/v1/admin/notifications/monthly-summary/run')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ month: currentMonth });
    expect(batchRes.status).toBe(200);
    const resA = batchRes.body.data.results.find(
      (r: { profileId: string }) => r.profileId === customerA.profileId,
    );
    const resB = batchRes.body.data.results.find(
      (r: { profileId: string }) => r.profileId === customerB.profileId,
    );
    expect(resA.outcome).toBe('already_sent');
    expect(resB.outcome).toBe('skipped_disabled');

    // Verify persisted notification_deliveries records exist in PostgreSQL
    const persistedDeliveries = await withSystemAuthDbContext(async (tx) =>
      tx
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.profileId, customerA.profileId)),
    );
    expect(persistedDeliveries.some((d) => d.status === 'sent')).toBe(true);
  });

  it('FR-24 Mandatory Security Notices: password change, password reset, and account closure emails are ALWAYS sent even when all optional notification preferences are disabled', async () => {
    const secCustomer = await registerVerifiedCustomer('sec_notice', {
      firstName: 'Kemi',
      lastName: 'Adebayo',
    });

    // Turn OFF all 5 optional notification toggles
    const offRes = await request(app)
      .patch('/api/v1/profile/notifications')
      .set('Authorization', `Bearer ${secCustomer.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        salaryArrivalAlerts: false,
        disbursementReceipts: false,
        failedTransferAlerts: false,
        kycStatusUpdates: false,
        monthlySplitSummary: false,
      });
    expect(offRes.status).toBe(200);

    // 1. Password change MUST send mandatory security notice
    const countBeforePw = sentEmails.length;
    const pwRes = await request(app)
      .post('/api/v1/profile/change-password')
      .set('Authorization', `Bearer ${secCustomer.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        currentPassword: secCustomer.password,
        newPassword: 'NewMandatoryPass!2026',
        confirmPassword: 'NewMandatoryPass!2026',
      });
    expect(pwRes.status).toBe(200);
    const pwEmails = sentEmails
      .slice(countBeforePw)
      .filter((e) => e.to === secCustomer.email && e.kind === 'security_notice');
    expect(pwEmails).toHaveLength(1);
    expect(pwEmails[0]!.subject).toMatch(/password was changed/i);

    // 2. Forgot password MUST send mandatory password reset email
    const countBeforeReset = sentEmails.length;
    const resetRes = await request(app)
      .post('/api/v1/auth/forgot-password')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ email: secCustomer.email });
    expect(resetRes.status).toBe(200);
    const resetEmails = sentEmails
      .slice(countBeforeReset)
      .filter((e) => e.to === secCustomer.email && e.kind === 'password_reset');
    expect(resetEmails).toHaveLength(1);

    // 3. Account closure MUST send mandatory security notice
    const countBeforeClose = sentEmails.length;
    const closeRes = await request(app)
      .post('/api/v1/profile/close-account')
      .set('Authorization', `Bearer ${secCustomer.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmClosure: true,
        confirmationText: 'CLOSE ACCOUNT',
        currentPassword: 'NewMandatoryPass!2026',
        reason: 'Testing mandatory security notice on closure',
      });
    expect(closeRes.status).toBe(200);
    const closeEmails = sentEmails
      .slice(countBeforeClose)
      .filter((e) => e.to === secCustomer.email && e.kind === 'security_notice');
    expect(closeEmails).toHaveLength(1);
    expect(closeEmails[0]!.subject).toMatch(/closed/i);
  });
});
