import { eq } from 'drizzle-orm';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { adminAuth } from '../src/lib/firebase-admin.ts';
import { getCustomerSandboxFundingVisibility } from '../src/components/dashboard/CustomerDashboardView.tsx';
import { SandboxFundingRequestModal } from '../src/components/finance/SandboxFundingRequestModal.tsx';
import {
  setTestDbOverrideForVitest,
  withSystemAuthDbContext,
} from '../src/db/index.ts';
import {
  allocationExecutions,
  kycVerifications,
  ledgerAccounts,
  ledgerTransactions,
  onboardingProgress,
  paymentWebhookEvents,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  sandboxFundingRequests,
  userRoles,
} from '../src/db/schema.ts';
import {
  createIsolatedMigratedPgliteDb,
  type IsolatedMigratedTestDb,
} from './helpers/pglite-test-db.ts';

describe('Customer Sandbox Funding Request -> Admin Approval Workflow', () => {
  let testDb: IsolatedMigratedTestDb;
  const app = createExpressApp();

  const savedEnv = {
    PAYSPLIT_APP_MODE: process.env['PAYSPLIT_APP_MODE'],
    HEPAID_ENV: process.env['HEPAID_ENV'],
    ENABLE_SANDBOX_ADMIN_DEPOSIT: process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'],
  };

  function restoreSandboxEnv() {
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
    process.env['HEPAID_ENV'] = 'sandbox';
    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] = 'true';
  }

  function apiPost(url: string, bearer?: string) {
    const req = request(app)
      .post(url)
      .set('X-Requested-With', 'PaySplitClient');
    return bearer ? req.set('Authorization', `Bearer ${bearer}`) : req;
  }

  async function registerAndVerifyUser(params: {
    firstName: string;
    lastName: string;
    email: string;
    password?: string;
    role?: 'customer' | 'admin' | 'super_admin';
    profileBasicsCompleted?: boolean;
    approveKyc?: boolean;
    provisionActiveSalaryAccount?: boolean;
    deleteSalaryAccountRow?: boolean;
    providerMode?: 'Test' | 'Live';
  }): Promise<{
    profileId: string;
    sessionToken: string;
    salaryAccountId: string | null;
  }> {
    const password = params.password ?? 'StrongPass!234';
    const regRes = await apiPost('/api/v1/auth/register')
      .send({
        firstName: params.firstName,
        lastName: params.lastName,
        email: params.email,
        password,
        confirmPassword: password,
      })
      .expect(201);

    const profileId = regRes.body.data.profile.id as string;
    const sessionToken = regRes.body.sessionToken as string;

    let salaryAccountId: string | null = null;

    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(profiles)
        .set({
          emailVerifiedAt: new Date(),
          accountStatus: 'active',
        })
        .where(eq(profiles.id, profileId));

      await tx
        .update(onboardingProgress)
        .set({
          emailVerified: true,
          profileBasicsCompleted: params.profileBasicsCompleted ?? true,
          kycIdentityCompleted: Boolean(params.approveKyc),
          kycLivenessCompleted: Boolean(params.approveKyc),
          currentStep: params.approveKyc ? 'completed' : 'kyc_identity',
          completedAt: params.approveKyc ? new Date() : null,
        })
        .where(eq(onboardingProgress.profileId, profileId));

      if (params.role && params.role !== 'customer') {
        await tx
          .update(userRoles)
          .set({ role: params.role })
          .where(eq(userRoles.profileId, profileId));
      }

      if (params.approveKyc) {
        const now = new Date();
        await tx
          .update(kycVerifications)
          .set({
            status: 'approved',
            overallStatus: 'APPROVED',
            identityType: 'BVN',
            identityStatus: 'APPROVED',
            identityVerifiedAt: now,
            livenessStatus: 'APPROVED',
            livenessVerifiedAt: now,
            faceMatchStatus: 'APPROVED',
            faceMatchVerifiedAt: now,
          })
          .where(eq(kycVerifications.profileId, profileId));
      }

      if (params.deleteSalaryAccountRow) {
        await tx
          .delete(salaryCollectionAccounts)
          .where(eq(salaryCollectionAccounts.profileId, profileId));
      } else if (params.provisionActiveSalaryAccount) {
        const now = new Date();
        const acctNum = `${Math.floor(1_000_000_000 + Math.random() * 8_999_999_999)}`;
        const [updatedAcct] = await tx
          .update(salaryCollectionAccounts)
          .set({
            status: 'active',
            providerName: 'hepaid',
            providerReference: `paysplit-sa-${profileId.slice(0, 12)}`,
            providerAccountId: `va_${profileId.slice(0, 12)}`,
            providerMode: params.providerMode ?? 'Test',
            accountNumber: acctNum,
            accountName: `${params.firstName} ${params.lastName}`,
            bankName: 'Wema Bank',
            bankCode: '035',
            currency: 'NGN',
            provisionedAt: now,
          })
          .where(eq(salaryCollectionAccounts.profileId, profileId))
          .returning({ id: salaryCollectionAccounts.id });
        salaryAccountId = updatedAcct?.id ?? null;
      }
    });

    return { profileId, sessionToken, salaryAccountId };
  }

  beforeAll(async () => {
    testDb = await createIsolatedMigratedPgliteDb();
    setTestDbOverrideForVitest(testDb.db);
    restoreSandboxEnv();
  });

  afterEach(() => {
    restoreSandboxEnv();
  });

  afterAll(async () => {
    setTestDbOverrideForVitest(null);
    await testDb.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('allows active verified customers without KYC, profile basics, or a salary account to see and submit pending requests while preserving live financial-execution blockers', async () => {
    const noAccountCustomer = await registerAndVerifyUser({
      firstName: 'Ngozi',
      lastName: 'PreProvision',
      email: 'noacct-visible@paysplit.test',
      profileBasicsCompleted: false,
      approveKyc: false,
      provisionActiveSalaryAccount: false,
      deleteSalaryAccountRow: true,
    });

    // 1. GET returns structured eligibility: eligibleToRequest=true, canReceiveSimulatedCredit=false
    const listRes = await request(app)
      .get('/api/v1/sandbox-funding-requests')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', `Bearer ${noAccountCustomer.sessionToken}`)
      .expect(200);

    const payload = listRes.body.data;
    expect(payload.sandboxFundingEnabled).toBe(true);
    expect(payload.eligibleToRequest).toBe(true);
    expect(payload.ineligibilityReason).toBeNull();
    expect(payload.canReceiveSimulatedCredit).toBe(false);
    expect(payload.creditBlockers).toContain('kyc_not_approved');
    expect(payload.creditBlockers).not.toContain('salary_account_not_provisioned');
    expect(payload.creditIneligibilityReason).toBeTruthy();

    // Frontend CustomerDashboardView visibility helper shows Request Sandbox Funding + prerequisite notice
    const visibility = getCustomerSandboxFundingVisibility({
      loading: false,
      sandboxFunding: payload,
      sandboxFundingError: null,
    });
    expect(visibility.showHeroButton).toBe(true);
    expect(visibility.showSection).toBe(true);
    expect(visibility.showRequestAction).toBe(true);
    expect(visibility.showCreditPrerequisiteNotice).toBe(true);
    expect(visibility.showRequestIneligibility).toBe(false);

    // Modal renders safely without a salary account and explains prerequisites clearly
    const modalHtml = renderToStaticMarkup(
      React.createElement(SandboxFundingRequestModal, {
        open: true,
        salaryAccountLabel: null,
        canReceiveSimulatedCredit: payload.canReceiveSimulatedCredit,
        creditIneligibilityReason: payload.creditIneligibilityReason,
        onClose: () => {},
        onSubmitted: () => {},
      }),
    );
    expect(modalHtml).toContain('Request Sandbox Funding');
    expect(modalHtml).toContain('Simulated Pay-In — Not an actual HePaid payment');
    expect(modalHtml).toContain('Credit Prerequisites Pending');

    // 2. Customer without a salary account can submit a pending request (consistent with GET)
    const createRes = await request(app)
      .post('/api/v1/sandbox-funding-requests')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', `Bearer ${noAccountCustomer.sessionToken}`)
      .send({
        amountNgn: 150_000,
        reason: 'Early sandbox funding request before account provisioning',
      })
      .expect(201);

    const createdReq = createRes.body.data;
    expect(createdReq.status).toBe('pending');
    expect(createdReq.salaryAccountId).toBeNull();
    expect(createdReq.amountMinor).toBe(15_000_000);
    expect(createdReq.currency).toBe('NGN');
    expect(createdReq.inflowId).toBeNull();

    // 12. Existing live financial-execution protections remain strictly enforced (403 FINANCIAL_ELIGIBILITY_REQUIRED)
    const liveExecRes = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', `Bearer ${noAccountCustomer.sessionToken}`)
      .send({ inflowId: '00000000-0000-4000-8000-000000000001' })
      .expect(403);
    expect(liveExecRes.body.code).toBe('FINANCIAL_ELIGIBILITY_REQUIRED');
    expect(liveExecRes.body.blockers).toContain('kyc_not_approved');
    expect(liveExecRes.body.blockers).toContain('salary_account_not_provisioned');
  });

  it('shows requests without salary accounts in admin queue, keeps KYC strictly required, auto-provisions an internal Sandbox Test Salary Account on approval for KYC-approved customers, and keeps frozen accounts blocked', async () => {
    const admin = await registerAndVerifyUser({
      firstName: 'Ops',
      lastName: 'Gatekeeper',
      email: 'admin-prereq@paysplit.test',
      role: 'admin',
      approveKyc: true,
      provisionActiveSalaryAccount: false,
    });

    // Customer A: no KYC, no active salary account
    const customerNoKyc = await registerAndVerifyUser({
      firstName: 'Tunde',
      lastName: 'NoKyc',
      email: 'tunde-nokyc@paysplit.test',
      approveKyc: false,
      provisionActiveSalaryAccount: false,
    });

    // Customer B: approved KYC, NO active salary account (deleted row to test full insert path)
    const customerNoAccount = await registerAndVerifyUser({
      firstName: 'Zainab',
      lastName: 'NoAccount',
      email: 'zainab-noacct@paysplit.test',
      approveKyc: true,
      provisionActiveSalaryAccount: false,
      deleteSalaryAccountRow: true,
    });

    // Customer C: unapproved KYC, active salary account (defensive edge case)
    const customerUnapprovedKycActiveAcct = await registerAndVerifyUser({
      firstName: 'Bola',
      lastName: 'UnapprovedKyc',
      email: 'bola-nokyc-active@paysplit.test',
      approveKyc: false,
      provisionActiveSalaryAccount: true,
    });

    // Customer D: approved KYC, FROZEN salary account (must remain strictly blocked)
    const customerFrozenAcct = await registerAndVerifyUser({
      firstName: 'Sadiq',
      lastName: 'FrozenAcct',
      email: 'sadiq-frozen@paysplit.test',
      approveKyc: true,
      provisionActiveSalaryAccount: true,
    });
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(salaryCollectionAccounts)
        .set({ status: 'frozen' })
        .where(eq(salaryCollectionAccounts.profileId, customerFrozenAcct.profileId));
    });

    const reqNoKycRes = await apiPost(
      '/api/v1/sandbox-funding-requests',
      customerNoKyc.sessionToken,
    )
      .send({ amountNgn: 80_000, reason: 'Request before KYC and account' })
      .expect(201);
    const reqNoKycId = reqNoKycRes.body.data.id as string;

    const reqNoAcctRes = await apiPost(
      '/api/v1/sandbox-funding-requests',
      customerNoAccount.sessionToken,
    )
      .send({ amountNgn: 120_000, reason: 'Request after KYC before account' })
      .expect(201);
    const reqNoAcctId = reqNoAcctRes.body.data.id as string;

    const reqUnapprovedKycRes = await apiPost(
      '/api/v1/sandbox-funding-requests',
      customerUnapprovedKycActiveAcct.sessionToken,
    )
      .send({ amountNgn: 90_000, reason: 'Request with active acct but unapproved KYC' })
      .expect(201);
    const reqUnapprovedKycId = reqUnapprovedKycRes.body.data.id as string;

    const reqFrozenRes = await apiPost(
      '/api/v1/sandbox-funding-requests',
      customerFrozenAcct.sessionToken,
    )
      .send({ amountNgn: 60_000, reason: 'Request on frozen salary account' })
      .expect(201);
    const reqFrozenId = reqFrozenRes.body.data.id as string;

    // Admin queue displays pending requests with accurate KYC / frozen blockers and auto-provision readiness
    const queueRes = await request(app)
      .get('/api/v1/admin/funding-requests?status=pending')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .expect(200);

    const byId = new Map<string, Record<string, unknown>>(
      queueRes.body.data.requests.map((r: Record<string, unknown>) => [
        String(r['id']),
        r,
      ]),
    );

    // KYC-approved customer without a provisioned HePaid salary account is eligible for approval (auto-provisions Sandbox Test Account)
    const adminViewNoAcct = byId.get(reqNoAcctId);
    expect(adminViewNoAcct).toBeDefined();
    expect(adminViewNoAcct?.['salaryAccountId']).toBeNull();
    expect(adminViewNoAcct?.['salaryAccountStatus']).toBe('not_provisioned');
    expect(adminViewNoAcct?.['salaryAccountNumberMasked']).toBeNull();
    expect(adminViewNoAcct?.['canApproveCredit']).toBe(true);
    expect(adminViewNoAcct?.['creditBlockers']).toEqual([]);

    // Unapproved KYC remains strictly blocked
    const adminViewNoKyc = byId.get(reqNoKycId);
    expect(adminViewNoKyc?.['canApproveCredit']).toBe(false);
    expect(adminViewNoKyc?.['creditBlockers']).toEqual(['kyc_not_approved']);

    // Frozen salary account remains strictly blocked
    const adminViewFrozen = byId.get(reqFrozenId);
    expect(adminViewFrozen?.['canApproveCredit']).toBe(false);
    expect(adminViewFrozen?.['creditBlockers']).toContain(
      'salary_account_not_provisioned',
    );

    // Approval attempt for unapproved KYC fails safely and leaves request pending (never auto-provisions)
    const failKycActive = await apiPost(
      `/api/v1/admin/funding-requests/${reqUnapprovedKycId}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(403);
    expect(failKycActive.body.code).toBe('KYC_APPROVAL_REQUIRED');

    const failKycNoAcct = await apiPost(
      `/api/v1/admin/funding-requests/${reqNoKycId}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(403);
    expect(failKycNoAcct.body.code).toBe('KYC_APPROVAL_REQUIRED');

    // Approval attempt for frozen salary account fails safely and leaves request pending
    const failFrozen = await apiPost(
      `/api/v1/admin/funding-requests/${reqFrozenId}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(409);
    expect(failFrozen.body.code).toBe('SALARY_ACCOUNT_NOT_ACTIVE');

    // Verify blocked approvals created zero inflows, zero ledger rows, and did NOT activate accounts
    await withSystemAuthDbContext(async (tx) => {
      const [dbNoKyc] = await tx
        .select()
        .from(sandboxFundingRequests)
        .where(eq(sandboxFundingRequests.id, reqUnapprovedKycId));
      expect(dbNoKyc?.status).toBe('pending');
      expect(dbNoKyc?.inflowId).toBeNull();

      const [dbNoKycAcct] = await tx
        .select()
        .from(salaryCollectionAccounts)
        .where(eq(salaryCollectionAccounts.profileId, customerNoKyc.profileId));
      expect(dbNoKycAcct?.status).not.toBe('active');

      const [dbFrozenReq] = await tx
        .select()
        .from(sandboxFundingRequests)
        .where(eq(sandboxFundingRequests.id, reqFrozenId));
      expect(dbFrozenReq?.status).toBe('pending');
      expect(dbFrozenReq?.inflowId).toBeNull();

      const noKycInflows = await tx
        .select()
        .from(salaryInflows)
        .where(
          eq(salaryInflows.profileId, customerUnapprovedKycActiveAcct.profileId),
        );
      expect(noKycInflows).toHaveLength(0);

      const frozenInflows = await tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, customerFrozenAcct.profileId));
      expect(frozenInflows).toHaveLength(0);
    });

    // Admin CAN reject a pending request that has no salary account — never creates credits
    const rejNoKyc = await apiPost(
      `/api/v1/admin/funding-requests/${reqNoKycId}/reject`,
      admin.sessionToken,
    )
      .send({ rejectionReason: 'Please complete KYC first' })
      .expect(200);
    expect(rejNoKyc.body.data.status).toBe('rejected');
    expect(rejNoKyc.body.data.salaryAccountId).toBeNull();
    expect(rejNoKyc.body.data.inflowId).toBeNull();

    // Admin approves KYC-approved customerNoAccount WITHOUT an existing HePaid account:
    // atomically auto-provisions an internal Sandbox Test Salary Account and posts the simulated credit.
    const approveNow = await apiPost(
      `/api/v1/admin/funding-requests/${reqNoAcctId}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(200);

    expect(approveNow.body.data.request.status).toBe('credited');
    expect(approveNow.body.data.request.salaryAccountId).toBeTruthy();
    expect(approveNow.body.data.request.inflowId).toBeTruthy();
    expect(approveNow.body.data.deposit.splitAutoExecuted).toBe(false);
    expect(approveNow.body.data.deposit.narration).toContain(
      'Simulated Pay-In — Not an actual HePaid payment',
    );

    // Verify auto-provisioned internal Sandbox Test Salary Account properties and ledger credit
    await withSystemAuthDbContext(async (tx) => {
      const [provisionedAcct] = await tx
        .select()
        .from(salaryCollectionAccounts)
        .where(eq(salaryCollectionAccounts.profileId, customerNoAccount.profileId));

      expect(provisionedAcct).toBeDefined();
      expect(provisionedAcct?.id).toBe(approveNow.body.data.request.salaryAccountId);
      expect(provisionedAcct?.status).toBe('active');
      expect(provisionedAcct?.providerName).toBe('sandbox_internal');
      expect(provisionedAcct?.providerMode).toBe('Test');
      expect(provisionedAcct?.bankName).toBe(
        'PaySplit Sandbox Test Bank (Simulated)',
      );
      expect(provisionedAcct?.bankCode).toBe('999');
      expect(provisionedAcct?.accountNumber).toMatch(/^99\d{8}$/);

      const inflows = await tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, customerNoAccount.profileId));
      expect(inflows).toHaveLength(1);
      expect(Number(inflows[0]!.amountMinor)).toBe(12_000_000);

      const txs = await tx
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.profileId, customerNoAccount.profileId));
      expect(txs).toHaveLength(1); // customer credit leg (debit leg belongs to clearing account)
      expect(txs[0]!.direction).toBe('credit');
      expect(Number(txs[0]!.amountMinor)).toBe(12_000_000);
    });

    // Customer dashboard summary immediately reflects the auto-provisioned account & credited balance
    const dashRes = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${customerNoAccount.sessionToken}`)
      .expect(200);
    expect(dashRes.body.data.confirmedBalanceMinor).toBe(12_000_000);
    expect(dashRes.body.data.spendableBalanceMinor).toBe(12_000_000);

    // Internal Sandbox Test Salary Accounts are cleanly excluded from HePaid deposit polling
    const reconcileRes = await apiPost(
      '/api/v1/salary-account/reconcile',
      customerNoAccount.sessionToken,
    )
      .send({})
      .expect(400);
    expect(reconcileRes.body.code).toBe('SANDBOX_INTERNAL_ACCOUNT_NO_POLLING');
  });

  it('enforces Live-account exclusion, sandbox environment gates, and preserves existing customer history when disabled or errored', async () => {
    // Live-mode salary account MUST be rejected on both GET/POST and never receive simulated credits
    const liveAccountUser = await registerAndVerifyUser({
      firstName: 'LiveAcct',
      lastName: 'Customer',
      email: 'liveacct-funding@paysplit.test',
      approveKyc: true,
      provisionActiveSalaryAccount: true,
      providerMode: 'Live',
    });

    const liveList = await request(app)
      .get('/api/v1/sandbox-funding-requests')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', `Bearer ${liveAccountUser.sessionToken}`)
      .expect(200);
    expect(liveList.body.data.eligibleToRequest).toBe(false);
    expect(liveList.body.data.canReceiveSimulatedCredit).toBe(false);
    expect(liveList.body.data.creditBlockers).toContain('live_account_excluded');
    expect(liveList.body.data.ineligibilityReason).toContain('Live-mode');

    // UI shows the backend ineligibility reason instead of silently hiding it
    const liveVisibility = getCustomerSandboxFundingVisibility({
      loading: false,
      sandboxFunding: liveList.body.data,
      sandboxFundingError: null,
    });
    expect(liveVisibility.showSection).toBe(true);
    expect(liveVisibility.showRequestAction).toBe(false);
    expect(liveVisibility.showRequestIneligibility).toBe(true);

    const liveCreate = await apiPost(
      '/api/v1/sandbox-funding-requests',
      liveAccountUser.sessionToken,
    )
      .send({ amountNgn: 100000, reason: 'Should block live account' })
      .expect(403);
    expect(liveCreate.body.code).toBe('LIVE_ACCOUNT_SIMULATION_FORBIDDEN');

    // Eligible customer creates a request, then sandbox env flags are toggled off
    const eligible = await registerAndVerifyUser({
      firstName: 'Eligible',
      lastName: 'FlagCheck',
      email: 'flagcheck-funding@paysplit.test',
      approveKyc: true,
      provisionActiveSalaryAccount: true,
    });
    const admin = await registerAndVerifyUser({
      firstName: 'Ops',
      lastName: 'FlagAdmin',
      email: 'flagcheck-admin@paysplit.test',
      role: 'admin',
      approveKyc: true,
      provisionActiveSalaryAccount: false,
    });

    // HEPAID_ENV=test alias is permitted alongside sandbox
    process.env['HEPAID_ENV'] = 'test';
    const createdUnderTest = await apiPost(
      '/api/v1/sandbox-funding-requests',
      eligible.sessionToken,
    )
      .send({ amountNgn: 50000, reason: 'Created under HEPAID_ENV=test' })
      .expect(201);
    const pendingId = createdUnderTest.body.data.id as string;

    // 11. Sandbox environment gates cannot be bypassed on customer POST or admin approval
    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] = 'false';
    await apiPost('/api/v1/sandbox-funding-requests', eligible.sessionToken)
      .send({ amountNgn: 50000, reason: 'Blocked when opt-in false' })
      .expect(403);
    await apiPost(
      `/api/v1/admin/funding-requests/${pendingId}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(403);

    // 10. Existing customer request history remains accessible even when currently ineligible/disabled
    const disabledList = await request(app)
      .get('/api/v1/sandbox-funding-requests')
      .set('Authorization', `Bearer ${eligible.sessionToken}`)
      .expect(200);
    expect(disabledList.body.data.sandboxFundingEnabled).toBe(false);
    expect(disabledList.body.data.eligibleToRequest).toBe(false);
    expect(disabledList.body.data.ineligibilityReason).toBeTruthy();
    expect(disabledList.body.data.requests).toHaveLength(1);
    expect(disabledList.body.data.requests[0].id).toBe(pendingId);

    const historyWhileDisabledVisibility = getCustomerSandboxFundingVisibility({
      loading: false,
      sandboxFunding: disabledList.body.data,
      sandboxFundingError: null,
    });
    expect(historyWhileDisabledVisibility.showSection).toBe(true);
    expect(historyWhileDisabledVisibility.hasHistory).toBe(true);
    expect(historyWhileDisabledVisibility.showRequestAction).toBe(false);
    expect(historyWhileDisabledVisibility.showRequestIneligibility).toBe(true);

    // Error feedback visibility (never silently hidden when fetch fails)
    const errorVisibility = getCustomerSandboxFundingVisibility({
      loading: false,
      sandboxFunding: null,
      sandboxFundingError: 'Network error loading sandbox funding status.',
    });
    expect(errorVisibility.showSection).toBe(true);

    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] = 'true';
    process.env['HEPAID_ENV'] = 'live';
    await apiPost('/api/v1/sandbox-funding-requests', eligible.sessionToken)
      .send({ amountNgn: 50000, reason: 'Blocked when HEPAID_ENV=live' })
      .expect(403);
    await apiPost(
      `/api/v1/admin/funding-requests/${pendingId}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(403);

    process.env['HEPAID_ENV'] = 'sandbox';
    process.env['PAYSPLIT_APP_MODE'] = 'live';
    await apiPost('/api/v1/sandbox-funding-requests', eligible.sessionToken)
      .send({ amountNgn: 50000, reason: 'Blocked when PAYSPLIT_APP_MODE=live' })
      .expect(403);
    await apiPost(
      `/api/v1/admin/funding-requests/${pendingId}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(403);
  });

  it('validates positive amount bounds, reason requirements, and rejects client override fields', async () => {
    const customer = await registerAndVerifyUser({
      firstName: 'Valid',
      lastName: 'Checks',
      email: 'validation-funding@paysplit.test',
      approveKyc: true,
      provisionActiveSalaryAccount: true,
    });

    await apiPost('/api/v1/sandbox-funding-requests', customer.sessionToken)
      .send({ amountNgn: 0, reason: 'Zero amount' })
      .expect(400);

    await apiPost('/api/v1/sandbox-funding-requests', customer.sessionToken)
      .send({ amountNgn: -5000, reason: 'Negative amount' })
      .expect(400);

    await apiPost('/api/v1/sandbox-funding-requests', customer.sessionToken)
      .send({ amountNgn: 900_000_000, reason: 'Above ceiling' })
      .expect(400);

    await apiPost('/api/v1/sandbox-funding-requests', customer.sessionToken)
      .send({ amountNgn: 50_000, reason: 'No' })
      .expect(400);

    // Extra forbidden fields like status or profileId rejected by .strict()
    await apiPost('/api/v1/sandbox-funding-requests', customer.sessionToken)
      .send({
        amountNgn: 50_000,
        reason: 'Attempted status injection',
        status: 'credited',
      })
      .expect(400);
  });

  it('enforces customer/admin isolation, approves exactly once with double-entry ledger integrity, blocks duplicate/concurrent approvals, and handles rejections cleanly', async () => {
    const customerA = await registerAndVerifyUser({
      firstName: 'Amaka',
      lastName: 'Okafor',
      email: 'amaka-funding@paysplit.test',
      approveKyc: true,
      provisionActiveSalaryAccount: true,
    });
    const customerB = await registerAndVerifyUser({
      firstName: 'Chidi',
      lastName: 'Eze',
      email: 'chidi-funding@paysplit.test',
      approveKyc: true,
      provisionActiveSalaryAccount: true,
    });
    const admin = await registerAndVerifyUser({
      firstName: 'Ops',
      lastName: 'Reviewer',
      email: 'admin-funding@paysplit.test',
      role: 'admin',
      approveKyc: true,
      provisionActiveSalaryAccount: false,
    });

    // 1. Customer A submits two funding requests
    const req1Res = await apiPost(
      '/api/v1/sandbox-funding-requests',
      customerA.sessionToken,
    )
      .send({
        amountNgn: 250_000,
        reason: 'Monthly payroll simulation for split testing',
      })
      .expect(201);

    const req1 = req1Res.body.data;
    expect(req1.status).toBe('pending');
    expect(req1.amountMinor).toBe(25_000_000);
    expect(req1.currency).toBe('NGN');
    expect(req1.inflowId).toBeNull();
    expect(req1.idempotencyReference).toMatch(/^REQ-/);

    const req2Res = await apiPost(
      '/api/v1/sandbox-funding-requests',
      customerA.sessionToken,
    )
      .send({
        amountNgn: 75_000,
        reason: 'Bonus simulation to be rejected',
      })
      .expect(201);
    const req2 = req2Res.body.data;

    // 2. Customer/Admin isolation checks
    const customerBList = await request(app)
      .get('/api/v1/sandbox-funding-requests')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', `Bearer ${customerB.sessionToken}`)
      .expect(200);
    expect(customerBList.body.data.requests).toHaveLength(0);

    // Customers MUST NOT access admin endpoints
    await request(app)
      .get('/api/v1/admin/funding-requests')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .expect(403);
    await apiPost(
      `/api/v1/admin/funding-requests/${req1.id}/approve`,
      customerA.sessionToken,
    )
      .send({})
      .expect(403);
    await apiPost(
      `/api/v1/admin/funding-requests/${req2.id}/reject`,
      customerB.sessionToken,
    )
      .send({ rejectionReason: 'Unauthorized attempt' })
      .expect(403);

    // 3. Admin views pending queue with customer details
    const adminQueue = await request(app)
      .get('/api/v1/admin/funding-requests?status=pending')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .expect(200);
    expect(adminQueue.body.data.sandboxDepositEnabled).toBe(true);
    const amakaReqs = adminQueue.body.data.requests.filter(
      (r: Record<string, unknown>) =>
        r['customerEmail'] === 'amaka-funding@paysplit.test',
    );
    expect(amakaReqs).toHaveLength(2);
    expect(amakaReqs[0].canApproveCredit).toBe(true);

    // Admin approve rejects client-supplied amount overrides
    await apiPost(
      `/api/v1/admin/funding-requests/${req1.id}/approve`,
      admin.sessionToken,
    )
      .send({ amountMinor: 999_999_999 })
      .expect(400);

    // 4. Concurrent double-approval race: exactly ONE succeeds (200), second fails (409)
    const [rA, rB] = await Promise.all([
      apiPost(
        `/api/v1/admin/funding-requests/${req1.id}/approve`,
        admin.sessionToken,
      ).send({}),
      apiPost(
        `/api/v1/admin/funding-requests/${req1.id}/approve`,
        admin.sessionToken,
      ).send({}),
    ]);

    const statuses = [rA.status, rB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winner = rA.status === 200 ? rA : rB;
    const loser = rA.status === 409 ? rA : rB;
    expect(loser.body.code).toBe('DUPLICATE_APPROVAL');

    expect(winner.body.data.request.status).toBe('credited');
    expect(winner.body.data.request.inflowId).toBeTruthy();
    expect(winner.body.data.request.providerTransactionRef).toBe(
      `SBOX-ADM-${req1.idempotencyReference}`,
    );
    expect(winner.body.data.deposit.providerName).toBe('sandbox_admin_deposit');
    expect(winner.body.data.deposit.providerMode).toBe('Test');
    expect(winner.body.data.deposit.splitAutoExecuted).toBe(false);
    expect(winner.body.data.deposit.simulatedLabel).toContain(
      'Simulated Pay-In — Not an actual HePaid payment',
    );
    expect(winner.body.data.deposit.narration).toContain(
      'Simulated Pay-In — Not an actual HePaid payment',
    );

    // Sequential duplicate approval & post-credit rejection both fail with 409
    await apiPost(
      `/api/v1/admin/funding-requests/${req1.id}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(409);

    await apiPost(
      `/api/v1/admin/funding-requests/${req1.id}/reject`,
      admin.sessionToken,
    )
      .send({ rejectionReason: 'Too late' })
      .expect(409);

    // 5. Reject second request with optional reason — must NEVER create credits
    const rejectRes = await apiPost(
      `/api/v1/admin/funding-requests/${req2.id}/reject`,
      admin.sessionToken,
    )
      .send({ rejectionReason: 'Duplicate payroll test window' })
      .expect(200);
    expect(rejectRes.body.data.status).toBe('rejected');
    expect(rejectRes.body.data.rejectionReason).toBe(
      'Duplicate payroll test window',
    );
    expect(rejectRes.body.data.inflowId).toBeNull();

    // Approving a rejected request fails with 409
    const approveRejected = await apiPost(
      `/api/v1/admin/funding-requests/${req2.id}/approve`,
      admin.sessionToken,
    )
      .send({})
      .expect(409);
    expect(approveRejected.body.code).toBe('INVALID_STATUS_TRANSITION');

    // 6. Verify ledger integrity, exact single credit, audit log, and zero auto-splits
    await withSystemAuthDbContext(async (tx) => {
      const inflows = await tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, customerA.profileId));
      expect(inflows).toHaveLength(1);
      expect(Number(inflows[0]!.amountMinor)).toBe(25_000_000);
      expect(inflows[0]!.providerName).toBe('sandbox_admin_deposit');
      expect(inflows[0]!.narration).toContain(
        'Simulated Pay-In — Not an actual HePaid payment',
      );

      const txs = await tx
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.inflowId, inflows[0]!.id));
      expect(txs).toHaveLength(2);

      const debitLeg = txs.find((t) => t.direction === 'debit');
      const creditLeg = txs.find((t) => t.direction === 'credit');
      expect(debitLeg).toBeDefined();
      expect(creditLeg).toBeDefined();
      expect(Number(debitLeg!.amountMinor)).toBe(25_000_000);
      expect(Number(creditLeg!.amountMinor)).toBe(25_000_000);
      expect(debitLeg!.destinationType).toBe('provider_collection_clearing');
      expect(creditLeg!.destinationType).toBe('salary_account');
      expect(creditLeg!.profileId).toBe(customerA.profileId);

      // Verify Test-mode sandbox clearing account isolation
      const [clearing] = await tx
        .select()
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.id, debitLeg!.ledgerAccountId!));
      expect(clearing?.providerName).toBe('sandbox_admin_deposit');
      expect(clearing?.providerMode).toBe('Test');

      // Audit event persisted in payment_webhook_events
      const audits = await tx
        .select()
        .from(paymentWebhookEvents)
        .where(eq(paymentWebhookEvents.profileId, customerA.profileId));
      expect(audits).toHaveLength(1);
      expect(audits[0]!.processingStatus).toBe('processed');
      expect(audits[0]!.sanitizedSummary).toContain(admin.profileId);

      // Zero auto-executed split allocations
      const execs = await tx
        .select()
        .from(allocationExecutions)
        .where(eq(allocationExecutions.profileId, customerA.profileId));
      expect(execs).toHaveLength(0);

      // Database request rows are consistent
      const dbReqs = await tx
        .select()
        .from(sandboxFundingRequests)
        .where(eq(sandboxFundingRequests.profileId, customerA.profileId));
      expect(dbReqs).toHaveLength(2);
    });

    // 7. Customer A sees full history (1 credited + 1 rejected) and updated dashboard balance
    const customerAList = await request(app)
      .get('/api/v1/sandbox-funding-requests')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .expect(200);
    expect(customerAList.body.data.requests).toHaveLength(2);
    const byId = new Map<string, Record<string, unknown>>(
      customerAList.body.data.requests.map((r: Record<string, unknown>) => [
        String(r['id']),
        r,
      ]),
    );
    expect(byId.get(req1.id)?.['status']).toBe('credited');
    expect(byId.get(req2.id)?.['status']).toBe('rejected');
    expect(byId.get(req2.id)?.['rejectionReason']).toBe(
      'Duplicate payroll test window',
    );

    const dashRes = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .expect(200);
    expect(dashRes.body.data.confirmedBalanceMinor).toBe(25_000_000);
    expect(dashRes.body.data.spendableBalanceMinor).toBe(25_000_000);
  });

  it('resolves customer role consistently across session and sandbox endpoints, prevents stale Firebase admin tokens from hijacking customer cookie sessions, and retains admin/super_admin restrictions', async () => {
    const customer = await registerAndVerifyUser({
      firstName: 'Kemi',
      lastName: 'Customer',
      email: 'kemi-role-check@paysplit.test',
      approveKyc: false,
      provisionActiveSalaryAccount: false,
      deleteSalaryAccountRow: true,
    });
    const superAdmin = await registerAndVerifyUser({
      firstName: 'Chief',
      lastName: 'Admin',
      email: 'chief-superadmin@paysplit.test',
      role: 'super_admin',
      approveKyc: true,
      provisionActiveSalaryAccount: false,
    });

    // Establish a real cookie session for the customer via /api/v1/auth/login
    const custLogin = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: 'kemi-role-check@paysplit.test',
        password: 'StrongPass!234',
      })
      .expect(200);
    expect(custLogin.body.data.role).toBe('customer');
    const rawCookieHeader = custLogin.headers['set-cookie'];
    const custCookie = (
      Array.isArray(rawCookieHeader) ? rawCookieHeader[0] : rawCookieHeader
    )!.split(';')[0]!;

    // Simulate a stale browser-persisted Firebase ID token belonging to the super_admin
    // being attached alongside the customer's valid paysplit_session cookie (e.g. after reload).
    const verifySpy = vi.spyOn(adminAuth, 'verifyIdToken').mockResolvedValue({
      uid: `fb_${superAdmin.profileId}`,
      email: 'chief-superadmin@paysplit.test',
      email_verified: true,
      name: 'Chief Admin',
    } as never);

    try {
      // 1. /api/v1/auth/session resolves the customer's cookie session, NOT the stale Firebase admin JWT
      const sessionRes = await request(app)
        .get('/api/v1/auth/session')
        .set('Cookie', custCookie)
        .set('Authorization', 'Bearer stale.admin.firebase_jwt')
        .expect(200);
      expect(sessionRes.body.authenticated).toBe(true);
      expect(sessionRes.body.data.profile.id).toBe(customer.profileId);
      expect(sessionRes.body.data.role).toBe('customer');

      // 2. GET /api/v1/sandbox-funding-requests recognizes the customer role and enables requests
      const listRes = await request(app)
        .get('/api/v1/sandbox-funding-requests')
        .set('Cookie', custCookie)
        .set('Authorization', 'Bearer stale.admin.firebase_jwt')
        .expect(200);
      expect(listRes.body.data.actorRole).toBe('customer');
      expect(listRes.body.data.eligibleToRequest).toBe(true);
      expect(listRes.body.data.ineligibilityReason).toBeNull();

      // 3. Customer can submit a pending request without KYC or an active salary account
      const submitRes = await request(app)
        .post('/api/v1/sandbox-funding-requests')
        .set('X-Requested-With', 'PaySplitClient')
        .set('Cookie', custCookie)
        .set('Authorization', 'Bearer stale.admin.firebase_jwt')
        .send({
          amountNgn: 110_000,
          reason: 'Customer session remains isolated from stale admin token',
        })
        .expect(201);
      expect(submitRes.body.data.profileId).toBe(customer.profileId);
      expect(submitRes.body.data.status).toBe('pending');
      expect(submitRes.body.data.salaryAccountId).toBeNull();
      const pendingRequestId = submitRes.body.data.id as string;

      // 4. Switching to Google Admin via /api/v1/auth/firebase revokes & clears the customer cookie
      const firebaseSwitchRes = await request(app)
        .post('/api/v1/auth/firebase')
        .set('X-Requested-With', 'PaySplitClient')
        .set('Cookie', custCookie)
        .set('Authorization', 'Bearer fresh.admin.firebase_jwt')
        .send({ adminPortal: true })
        .expect(200);
      expect(firebaseSwitchRes.body.data.role).toBe('super_admin');
      const clearedCookie = firebaseSwitchRes.headers['set-cookie'];
      const clearedStr = Array.isArray(clearedCookie)
        ? clearedCookie.join('; ')
        : String(clearedCookie ?? '');
      expect(clearedStr).toContain('paysplit_session=;');

      // The previously valid customer cookie is now revoked server-side, so Firebase admin token takes over cleanly
      const adminSessionRes = await request(app)
        .get('/api/v1/auth/session')
        .set('Cookie', custCookie)
        .set('Authorization', 'Bearer fresh.admin.firebase_jwt')
        .expect(200);
      expect(adminSessionRes.body.data.role).toBe('super_admin');

      // 5. Super Admin session is strictly blocked from customer-only sandbox funding endpoints
      //    (403 FORBIDDEN_CUSTOMER_ONLY) while retaining full admin RBAC on /api/v1/admin/*
      const adminGetFunding = await request(app)
        .get('/api/v1/sandbox-funding-requests')
        .set('Authorization', 'Bearer fresh.admin.firebase_jwt')
        .expect(403);
      expect(adminGetFunding.body.code).toBe('FORBIDDEN_CUSTOMER_ONLY');

      const adminPostFunding = await request(app)
        .post('/api/v1/sandbox-funding-requests')
        .set('X-Requested-With', 'PaySplitClient')
        .set('Authorization', 'Bearer fresh.admin.firebase_jwt')
        .send({
          amountNgn: 50_000,
          reason: 'Admin session must not submit customer funding requests',
        })
        .expect(403);
      expect(adminPostFunding.body.code).toBe('FORBIDDEN_CUSTOMER_ONLY');

      // 6. Super Admin CAN still access the Funding Requests queue and reject the pending request
      const adminQueueRes = await request(app)
        .get('/api/v1/admin/funding-requests?status=pending')
        .set('Authorization', 'Bearer fresh.admin.firebase_jwt')
        .expect(200);
      expect(
        adminQueueRes.body.data.requests.some(
          (r: Record<string, unknown>) => r['id'] === pendingRequestId,
        ),
      ).toBe(true);

      const adminRejectRes = await request(app)
        .post(`/api/v1/admin/funding-requests/${pendingRequestId}/reject`)
        .set('X-Requested-With', 'PaySplitClient')
        .set('Authorization', 'Bearer fresh.admin.firebase_jwt')
        .send({ rejectionReason: 'Verified super admin review access' })
        .expect(200);
      expect(adminRejectRes.body.data.status).toBe('rejected');
    } finally {
      verifySpy.mockRestore();
    }
  });
});
