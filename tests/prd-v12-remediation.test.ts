import { eq, inArray, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withSystemAuthDbContext } from '../src/db/index.ts';
import { resetSchemaCapabilitiesCacheForTest } from '../src/db/schema-capabilities.ts';
import {
  kycVerifications,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  rateLimitBuckets,
  salaryCollectionAccounts,
  userRoles,
  wallets,
} from '../src/db/schema.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const createdEmails: string[] = [];

const LOOPBACK_RATE_KEYS = [
  'register-ip:127.0.0.1',
  'register-ip:::1',
  'register-ip:::ffff:127.0.0.1',
  'login-ip:127.0.0.1',
  'login-ip:::1',
  'login-ip:::ffff:127.0.0.1',
];

function makeEmail(prefix: string): string {
  const email = `${prefix}_${runSuffix}@prdv12.paysplit.test`;
  createdEmails.push(email);
  return email;
}

async function registerCustomer(
  prefix: string,
  opts: { makeFinanciallyEligible?: boolean } = {},
) {
  const email = makeEmail(prefix);
  const password = 'PrdV12Password!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'Chidi',
      lastName: 'Eze',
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
          identityMaskedValue: '*******4321',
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
            livenessStatus: 'APPROVED',
            faceMatchStatus: 'APPROVED',
            reviewedAt: new Date(),
          },
        });

      const [acct] = await tx
        .update(salaryCollectionAccounts)
        .set({
          providerName: 'hepaid',
          providerAccountId: `va_prdv12_${prefix}_${runSuffix}`,
          providerReference: `paysplit-prdv12-${prefix}-${runSuffix}`,
          providerCustomerId: `cust_prdv12_${prefix}`,
          providerMode: 'Test',
          accountName: 'Chidi Eze',
          accountNumber: `99${Math.floor(10000000 + Math.random() * 89999999)}`,
          bankName: 'Wema Bank',
          bankCode: '035',
          currency: 'NGN',
          status: 'active',
          provisionedAt: new Date(),
        })
        .where(eq(salaryCollectionAccounts.profileId, profileId))
        .returning({ id: salaryCollectionAccounts.id });
      return acct.id;
    });
  }

  return { email, password, profileId, sessionToken, salaryAccountId };
}

async function createAdminUser(prefix: string) {
  const email = makeEmail(prefix);
  const password = 'AdminPrdV12!Password2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'Ada',
      lastName: 'Okafor',
      email,
      password,
      confirmPassword: password,
    });
  expect(reg.status).toBe(201);
  const profileId = reg.body.data.profile.id as string;

  await withSystemAuthDbContext(async (tx) => {
    await tx
      .update(profiles)
      .set({
        emailVerifiedAt: new Date(),
        accountStatus: 'active',
      })
      .where(eq(profiles.id, profileId));

    await tx
      .update(userRoles)
      .set({ role: 'super_admin' })
      .where(eq(userRoles.profileId, profileId));
  });

  const loginRes = await request(app)
    .post('/api/v1/auth/login')
    .set('X-Requested-With', 'PaySplitClient')
    .send({ email, password, adminPortal: true });
  expect(loginRes.status).toBe(200);

  return {
    email,
    password,
    profileId,
    sessionToken: loginRes.body.sessionToken as string,
  };
}

async function assertLedgerBalanced(profileId: string) {
  const customerRows = await withSystemAuthDbContext((tx) =>
    tx
      .select({ journalGroupId: ledgerTransactions.journalGroupId })
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.profileId, profileId)),
  );
  const journalIds = Array.from(
    new Set(
      customerRows
        .map((r) => r.journalGroupId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  expect(journalIds.length).toBeGreaterThan(0);

  const allLegs = await withSystemAuthDbContext((tx) =>
    tx
      .select()
      .from(ledgerTransactions)
      .where(inArray(ledgerTransactions.journalGroupId, journalIds)),
  );
  const byJournal = new Map<string, { debit: bigint; credit: bigint }>();
  for (const r of allLegs) {
    if (!r.journalGroupId) continue;
    const entry = byJournal.get(r.journalGroupId) ?? { debit: 0n, credit: 0n };
    if (r.direction === 'debit') entry.debit += BigInt(r.amountMinor);
    else entry.credit += BigInt(r.amountMinor);
    byJournal.set(r.journalGroupId, entry);
  }
  expect(byJournal.size).toBe(journalIds.length);
  for (const [, totals] of byJournal) {
    expect(totals.debit).toBe(totals.credit);
  }
}

describe('PRD v1.2 Compliance & Remediation Suite (Batches 1 & 2)', () => {
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    process.env.PAYSPLIT_APP_MODE = 'sandbox';
    process.env.HEPAID_ENV = 'sandbox';
    process.env.ENABLE_SANDBOX_ADMIN_DEPOSIT = 'true';
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .delete(rateLimitBuckets)
        .where(inArray(rateLimitBuckets.bucketKey, LOOPBACK_RATE_KEYS));
    });
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
  });

  it('enforces one split rule per wallet and per beneficiary (409 DESTINATION_ALREADY_HAS_RULE with existingRuleId)', async () => {
    const cust = await registerCustomer('one_rule_dest');

    const walletRes = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({ name: 'Rent Vault', category: 'Rent', accentColor: '#2563EB' });
    expect(walletRes.status).toBe(201);
    const walletId = walletRes.body.data.id as string;

    const benRes = await request(app)
      .post('/api/v1/beneficiaries')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        bankName: 'GTBank',
        bankCode: '058',
        accountNumber: '0123456789',
        accountName: 'Ngozi Eze',
        category: 'Family',
      });
    expect(benRes.status).toBe(201);
    const beneficiaryId = benRes.body.data.id as string;

    const rule1 = await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        name: 'Primary Rent Rule',
        priority: 1,
        destinationType: 'wallet',
        walletId,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 50_000,
      });
    expect(rule1.status).toBe(201);

    const dupWalletRule = await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        name: 'Duplicate Rent Rule',
        priority: 2,
        destinationType: 'wallet',
        walletId,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 25_000,
      });
    expect(dupWalletRule.status).toBe(409);
    expect(dupWalletRule.body.code).toBe('DESTINATION_ALREADY_HAS_RULE');
    expect(dupWalletRule.body.details?.existingRuleId).toBe(rule1.body.data.id);

    const benRule1 = await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        name: 'Family Allowance',
        priority: 2,
        destinationType: 'beneficiary',
        beneficiaryId,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 30_000,
      });
    expect(benRule1.status).toBe(201);

    const dupBenRule = await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        name: 'Duplicate Family Rule',
        priority: 3,
        destinationType: 'beneficiary',
        beneficiaryId,
        allocationMethod: 'percentage',
        allocationAmountOrPercent: 10,
      });
    expect(dupBenRule.status).toBe(409);
    expect(dupBenRule.body.code).toBe('DESTINATION_ALREADY_HAS_RULE');
    expect(dupBenRule.body.details?.existingRuleId).toBe(benRule1.body.data.id);
  });

  it('auto-executes active split rules on confirmed salary arrival (FR-18/FR-19), updates monthly allocation totals, shows beneficiary reserves, and supports wallet withdrawals (FR-11) & transaction filters (FR-22)', async () => {
    const admin = await createAdminUser('admin_auto');
    const cust = await registerCustomer('auto_split', {
      makeFinanciallyEligible: true,
    });

    // Create 2 wallets and 1 beneficiary
    const wRent = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({ name: 'Rent Goal', category: 'Rent', accentColor: '#2563EB' });
    const wSkip = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({ name: 'Car Goal', category: 'Savings', accentColor: '#0D9488' });
    const ben = await request(app)
      .post('/api/v1/beneficiaries')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        bankName: 'Access Bank',
        bankCode: '044',
        accountNumber: '0987654321',
        accountName: 'Amaka Eze',
        category: 'Family',
      });

    // Inflow will be ₦100,000:
    // P1: Rent Goal ₦60,000 -> allocated (rem ₦40,000)
    // P2: Car Goal ₦50,000 -> skipped INSUFFICIENT_REMAINING_FUNDS (rem ₦40,000)
    // P3: Amaka Eze ₦25,000 -> reserved under FR-19 skip_and_continue (rem ₦15,000)
    const rulesToCreate = [
      {
        name: 'Rent Priority 1',
        priority: 1,
        destinationType: 'wallet',
        walletId: wRent.body.data.id,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 60_000,
      },
      {
        name: 'Car Priority 2 (Will Skip)',
        priority: 2,
        destinationType: 'wallet',
        walletId: wSkip.body.data.id,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 50_000,
      },
      {
        name: 'Family Support Priority 3',
        priority: 3,
        destinationType: 'beneficiary',
        beneficiaryId: ben.body.data.id,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 25_000,
      },
    ];
    for (const rule of rulesToCreate) {
      const r = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ ...rule, status: 'active', confirmActivation: true });
      expect(r.status).toBe(201);
    }

    // Admin posts simulated salary credit -> MUST auto-execute active rules!
    const depositRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: cust.profileId,
        amountNgn: 100_000,
        reference: `AUTO-SPLIT-${runSuffix}`,
        payerName: 'Acme Nigeria Payroll',
        narration: 'Monthly salary credit',
      });

    expect(depositRes.status).toBe(201);
    expect(depositRes.body.data.splitAutoExecuted).toBe(true);
    expect(depositRes.body.data.autoExecution).toBeTruthy();
    expect(depositRes.body.data.autoExecution.triggerType).toBe('automatic');
    expect(
      depositRes.body.data.autoExecution.summary.totalAllocatedToWalletsMinor,
    ).toBe(6_000_000);
    expect(
      depositRes.body.data.autoExecution.summary.totalReservedForBeneficiariesMinor,
    ).toBe(2_500_000);
    expect(
      depositRes.body.data.autoExecution.spendableRemainderMinor,
    ).toBe(1_500_000);
    expect(depositRes.body.data.autoExecution.skippedRules).toHaveLength(1);
    expect(depositRes.body.data.autoExecution.skippedRules[0].skipReason).toBe(
      'INSUFFICIENT_REMAINING_FUNDS',
    );

    // Verify real allocatedThisMonthMinor aggregation per split rule (₦60k Rent, ₦0 Car skipped, ₦25k Family)
    const rulesRes = await request(app)
      .get('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(rulesRes.status).toBe(200);
    const rulesByName = new Map(
      (
        rulesRes.body.data as Array<{
          name: string;
          allocatedThisMonthMinor: number;
        }>
      ).map((r) => [r.name, r.allocatedThisMonthMinor]),
    );
    expect(rulesByName.get('Rent Priority 1')).toBe(6_000_000);
    expect(rulesByName.get('Car Priority 2 (Will Skip)')).toBe(0);
    expect(rulesByName.get('Family Support Priority 3')).toBe(2_500_000);

    // Verify beneficiary detail & transactions filter include beneficiary_reserve entry
    const benDetailRes = await request(app)
      .get(`/api/v1/beneficiaries/${ben.body.data.id}`)
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(benDetailRes.status).toBe(200);
    expect(benDetailRes.body.data.transactions.length).toBeGreaterThanOrEqual(1);
    expect(
      benDetailRes.body.data.transactions.some(
        (t: { entryType: string; amountMinor: number }) =>
          t.entryType === 'beneficiary_reservation' &&
          t.amountMinor === 2_500_000,
      ),
    ).toBe(true);

    const benTxRes = await request(app)
      .get('/api/v1/transactions?destinationType=beneficiary')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(benTxRes.status).toBe(200);
    expect(
      (benTxRes.body.data as Array<{ entryType: string }>).some(
        (t) => t.entryType === 'beneficiary_reservation',
      ),
    ).toBe(true);

    // FR-11: Move ₦20,000 from Rent Goal Wallet back to Salary Account
    const withdrawRes = await request(app)
      .post(`/api/v1/wallets/${wRent.body.data.id}/withdraw`)
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        amountNgn: 20_000,
        narration: 'Move back to spendable salary',
      });
    expect(withdrawRes.status).toBe(201);
    expect(withdrawRes.body.data.wallet.balanceMinor).toBe(4_000_000);
    expect(withdrawRes.body.data.newSpendableBalanceMinor).toBe(3_500_000);

    // Overdraft attempt must fail with 409 INSUFFICIENT_WALLET_BALANCE
    const overdraftRes = await request(app)
      .post(`/api/v1/wallets/${wRent.body.data.id}/withdraw`)
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ amountNgn: 99_000 });
    expect(overdraftRes.status).toBe(409);
    expect(overdraftRes.body.code).toBe('INSUFFICIENT_WALLET_BALANCE');

    // Verify wallet balance persisted accurately
    const [rentWalletRow] = await withSystemAuthDbContext((tx) =>
      tx.select().from(wallets).where(eq(wallets.id, wRent.body.data.id)),
    );
    expect(Number(rentWalletRow.balanceMinor)).toBe(4_000_000);

    // FR-22: Transaction status & date range filters
    const todayIso = new Date().toISOString().slice(0, 10);
    const confirmedTxRes = await request(app)
      .get(
        `/api/v1/transactions?status=confirmed&dateFrom=${todayIso}&dateTo=${todayIso}`,
      )
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(confirmedTxRes.status).toBe(200);
    expect(confirmedTxRes.body.data.length).toBeGreaterThan(0);
    expect(
      (confirmedTxRes.body.data as Array<{ status: string }>).every(
        (t) => t.status === 'confirmed',
      ),
    ).toBe(true);

    const failedTxRes = await request(app)
      .get('/api/v1/transactions?status=failed')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(failedTxRes.status).toBe(200);
    expect(failedTxRes.body.data).toHaveLength(0);

    // Verify strict double-entry conservation across salary credit + auto-split + withdrawal
    await assertLedgerBalanced(cust.profileId);
  });

  it('persists customer notification preferences via GET and PATCH /api/v1/profile/notifications (FR-24)', async () => {
    const cust = await registerCustomer('notif_prefs');

    const getRes = await request(app)
      .get('/api/v1/profile/notifications')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data).toMatchObject({
      salaryArrivalAlerts: true,
      disbursementReceipts: true,
      failedTransferAlerts: true,
      kycStatusUpdates: true,
      monthlySplitSummary: true,
    });

    const patchRes = await request(app)
      .patch('/api/v1/profile/notifications')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        monthlySplitSummary: false,
        disbursementReceipts: false,
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data).toMatchObject({
      salaryArrivalAlerts: true,
      disbursementReceipts: false,
      failedTransferAlerts: true,
      kycStatusUpdates: true,
      monthlySplitSummary: false,
    });

    const getAgain = await request(app)
      .get('/api/v1/profile/notifications')
      .set('Authorization', `Bearer ${cust.sessionToken}`);
    expect(getAgain.status).toBe(200);
    expect(getAgain.body.data.monthlySplitSummary).toBe(false);
    expect(getAgain.body.data.disbursementReceipts).toBe(false);
  });

  it('allows administrators to update their profile and change their password while rejecting wrong passwords and revoking other admin sessions (FR-33)', async () => {
    const admin = await createAdminUser('admin_settings');

    // Open a second admin session to verify it is revoked upon password change
    const secondLogin = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ email: admin.email, password: admin.password, adminPortal: true });
    expect(secondLogin.status).toBe(200);
    const secondSessionToken = secondLogin.body.sessionToken as string;

    // Update admin profile details
    const profilePatch = await request(app)
      .patch('/api/v1/admin/profile')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        firstName: 'Adaeze',
        lastName: 'Nwachukwu',
        phoneNumber: '+2348099988776',
      });
    expect(profilePatch.status).toBe(200);
    expect(profilePatch.body.data.profile.firstName).toBe('Adaeze');
    expect(profilePatch.body.data.profile.lastName).toBe('Nwachukwu');

    // Reject wrong current password
    const badChange = await request(app)
      .post('/api/v1/admin/change-password')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        currentPassword: 'WrongPassword!2026',
        newPassword: 'UpdatedAdmin!Password2026',
        confirmPassword: 'UpdatedAdmin!Password2026',
      });
    expect(badChange.status).toBe(401);

    // Valid password change succeeds, keeps current session active, and revokes other session
    const goodChange = await request(app)
      .post('/api/v1/admin/change-password')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        currentPassword: admin.password,
        newPassword: 'UpdatedAdmin!Password2026',
        confirmPassword: 'UpdatedAdmin!Password2026',
      });
    expect(goodChange.status).toBe(200);

    // Current session still works
    const meCurrent = await request(app)
      .get('/api/v1/admin/customers')
      .set('Authorization', `Bearer ${admin.sessionToken}`);
    expect(meCurrent.status).toBe(200);

    // Second session was revoked
    const meRevoked = await request(app)
      .get('/api/v1/admin/customers')
      .set('Authorization', `Bearer ${secondSessionToken}`);
    expect(meRevoked.status).toBe(401);

    // New password logs into admin portal cleanly
    const relogin = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: admin.email,
        password: 'UpdatedAdmin!Password2026',
        adminPortal: true,
      });
    expect(relogin.status).toBe(200);
  });

  it('operates cleanly against a pre-0008 database missing notification_preferences and trigger_type columns', async () => {
    const admin = await createAdminUser('admin_pre0008');
    const cust = await registerCustomer('cust_pre0008', {
      makeFinanciallyEligible: true,
    });

    const wRes = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({ name: 'Pre0008 Savings', category: 'Savings', targetAmountNgn: 50_000 });
    expect(wRes.status).toBe(201);

    const rRes = await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .send({
        name: 'Pre0008 Rule',
        priority: 1,
        destinationType: 'wallet',
        walletId: wRes.body.data.id,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 25_000,
        status: 'active',
        confirmActivation: true,
      });
    expect(rRes.status).toBe(201);

    // Simulate a live database with migrations 0000-0007 applied (before 0008)
    await withSystemAuthDbContext(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE postgres`);
      await tx.execute(
        sql`ALTER TABLE public.profiles DROP COLUMN IF EXISTS notification_preferences`,
      );
      await tx.execute(
        sql`ALTER TABLE public.allocation_executions DROP COLUMN IF EXISTS trigger_type`,
      );
    });
    resetSchemaCapabilitiesCacheForTest();

    try {
      // Authenticated context (/api/v1/auth/session) must load cleanly with default preferences
      const meRes = await request(app)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.data.profile.notificationPreferences).toMatchObject({
        salaryArrivalAlerts: true,
        disbursementReceipts: true,
        failedTransferAlerts: true,
        kycStatusUpdates: true,
        monthlySplitSummary: true,
      });

      // Reading notification preferences returns defaults
      const getNotif = await request(app)
        .get('/api/v1/profile/notifications')
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(getNotif.status).toBe(200);
      expect(getNotif.body.data.salaryArrivalAlerts).toBe(true);

      // Saving custom notification preferences returns a clean 503 actionable error
      const patchNotif = await request(app)
        .patch('/api/v1/profile/notifications')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({ monthlySplitSummary: false });
      expect(patchNotif.status).toBe(503);
      expect(patchNotif.body.code).toBe('MIGRATION_0008_REQUIRED');

      // Salary deposit + automatic split execution still succeeds without trigger_type column
      const depositRes = await request(app)
        .post('/api/v1/admin/salary-accounts/sandbox-deposit')
        .set('Authorization', `Bearer ${admin.sessionToken}`)
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          profileId: cust.profileId,
          amountNgn: 50_000,
          reference: `PRE0008-DEP-${runSuffix}`,
          payerName: 'Pre0008 Payroll',
          narration: 'Salary credit on pre-0008 DB',
        });
      expect(depositRes.status).toBe(201);
      expect(depositRes.body.data.splitAutoExecuted).toBe(true);
      expect(depositRes.body.data.autoExecution.triggerType).toBe('automatic');
    } finally {
      // Restore 0008 columns cleanly
      await withSystemAuthDbContext(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE postgres`);
        await tx.execute(sql`
          ALTER TABLE public.profiles
            ADD COLUMN IF NOT EXISTS notification_preferences jsonb
            NOT NULL
            DEFAULT '{"salaryArrivalAlerts":true,"disbursementReceipts":true,"failedTransferAlerts":true,"kycStatusUpdates":true,"monthlySplitSummary":true}'::jsonb
        `);
        await tx.execute(sql`
          ALTER TABLE public.allocation_executions
            ADD COLUMN IF NOT EXISTS trigger_type text NOT NULL DEFAULT 'manual'
        `);
      });
      resetSchemaCapabilitiesCacheForTest();
    }
  });
});
