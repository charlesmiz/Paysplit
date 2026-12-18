import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createExpressApp } from '../src/app.ts';
import {
  setTestDbOverrideForVitest,
  withSystemAuthDbContext,
} from '../src/db/index.ts';
import {
  allocationExecutions,
  authTokens,
  kycVerifications,
  ledgerJournals,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  wallets,
  walletWithdrawals,
} from '../src/db/schema.ts';
import { resetSchemaCapabilitiesCacheForTest } from '../src/db/schema-capabilities.ts';
import { adminAuth } from '../src/lib/firebase-admin.ts';
import {
  NodemailerEmailAdapter,
  type TransactionalEmailPayload,
} from '../src/modules/auth/email.adapter.ts';
import {
  ensureSystemLedgerAccount,
  postDoubleEntryJournal,
} from '../src/modules/finance/ledger.service.ts';
import { getSalaryCollectionProvider } from '../src/modules/salary-accounts/salary-provider.registry.ts';
import {
  createIsolatedMigratedPgliteDb,
  type IsolatedMigratedTestDb,
} from './helpers/pglite-test-db.ts';

describe('PaySplit Batch 1 — Auth Separation, Split Statuses, Wallet Idempotency & Sandbox Guard', () => {
  let testDb: IsolatedMigratedTestDb;
  const app = createExpressApp();

  const runId = crypto.randomBytes(4).toString('hex');
  const SHARED_EMAIL = `dual.owner.${runId}@paysplit.test`;
  const ADMIN_PASS = 'AdminSecret#2026!';
  const CUSTOMER_PASS = 'CustomerPass#2026!';
  const BOOTSTRAP_SECRET = 'batch1-test-bootstrap-secret-at-least-32-chars!!';

  const sentEmails: Array<{ to: string; subject: string; actionUrl?: string }> =
    [];
  let mailSpy: ReturnType<typeof vi.spyOn>;

  let savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    savedEnv = {
      PAYSPLIT_APP_MODE: process.env.PAYSPLIT_APP_MODE,
      HEPAID_ENV: process.env.HEPAID_ENV,
      HEPAID_API_BASE_URL: process.env.HEPAID_API_BASE_URL,
      HEPAID_PUBLIC_KEY: process.env.HEPAID_PUBLIC_KEY,
      HEPAID_SECRET_KEY: process.env.HEPAID_SECRET_KEY,
      HEPAID_PRODUCT_ID: process.env.HEPAID_PRODUCT_ID,
      ADMIN_BOOTSTRAP_SECRET: process.env.ADMIN_BOOTSTRAP_SECRET,
      ADMIN_EMAIL: process.env.ADMIN_EMAIL,
      ADMIN_BOOTSTRAP_ALLOWED_EMAILS:
        process.env.ADMIN_BOOTSTRAP_ALLOWED_EMAILS,
    };

    process.env.PAYSPLIT_APP_MODE = 'sandbox';
    process.env.HEPAID_ENV = 'sandbox';
    process.env.HEPAID_API_BASE_URL = 'https://sandbox.hepaid.io';
    process.env.HEPAID_PUBLIC_KEY = 'pk_test_batch1_key';
    process.env.HEPAID_SECRET_KEY = 'sk_test_batch1_secret';
    process.env.HEPAID_PRODUCT_ID = 'prod_batch1_test';
    process.env.ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;
    process.env.ADMIN_EMAIL = SHARED_EMAIL;
    process.env.ADMIN_BOOTSTRAP_ALLOWED_EMAILS = `${SHARED_EMAIL},reverse.owner.${runId}@paysplit.test`;

    resetSchemaCapabilitiesCacheForTest();
    testDb = await createIsolatedMigratedPgliteDb();
    setTestDbOverrideForVitest(testDb.db);

    mailSpy = vi
      .spyOn(NodemailerEmailAdapter.prototype, 'send')
      .mockImplementation(async (payload: TransactionalEmailPayload) => {
        sentEmails.push({
          to: payload.to,
          subject: payload.subject,
          actionUrl: payload.actionUrl,
        });
        return { delivered: true, mode: 'preview' };
      });
  });

  afterAll(async () => {
    mailSpy?.mockRestore();
    setTestDbOverrideForVitest(null);
    resetSchemaCapabilitiesCacheForTest();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await testDb.close();
  });

  async function makeCustomerFinanciallyEligible(
    profileId: string,
    providerName: 'hepaid' | 'sandbox_internal' = 'hepaid',
  ): Promise<{ salaryAccountId: string }> {
    const now = new Date();
    const acctNum = `9${Math.floor(100000000 + Math.random() * 899999999)}`;
    const ref =
      providerName === 'sandbox_internal'
        ? `SBX-VA-${crypto.randomBytes(4).toString('hex').toUpperCase()}`
        : `HP-VA-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    return withSystemAuthDbContext(async (tx) => {
      await tx
        .update(profiles)
        .set({
          emailVerifiedAt: now,
          accountStatus: 'active',
          countryCode: 'NG',
          phoneNumber: '+2348012345678',
          updatedAt: now,
        })
        .where(eq(profiles.id, profileId));

      await tx
        .update(onboardingProgress)
        .set({
          currentStep: 'completed',
          emailVerified: true,
          profileBasicsCompleted: true,
          kycIdentityCompleted: true,
          kycLivenessCompleted: true,
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(onboardingProgress.profileId, profileId));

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
          reviewedAt: now,
          updatedAt: now,
        })
        .where(eq(kycVerifications.profileId, profileId));

      const [existing] = await tx
        .select({ id: salaryCollectionAccounts.id })
        .from(salaryCollectionAccounts)
        .where(eq(salaryCollectionAccounts.profileId, profileId))
        .limit(1);

      if (existing) {
        await tx
          .update(salaryCollectionAccounts)
          .set({
            status: 'active',
            providerName,
            providerMode: 'Test',
            providerProductId: 'prod_batch1_test',
            providerReference: ref,
            providerAccountId: ref,
            accountNumber: acctNum,
            accountName: 'PaySplit Test Customer',
            bankName:
              providerName === 'sandbox_internal'
                ? 'PaySplit Sandbox Test Bank'
                : 'HePaid Test Bank',
            bankCode: '999',
            provisionedAt: now,
            updatedAt: now,
          })
          .where(eq(salaryCollectionAccounts.id, existing.id));
        return { salaryAccountId: existing.id };
      }

      const [inserted] = await tx
        .insert(salaryCollectionAccounts)
        .values({
          profileId,
          status: 'active',
          currency: 'NGN',
          providerName,
          providerMode: 'Test',
          providerProductId: 'prod_batch1_test',
          providerReference: ref,
          providerAccountId: ref,
          accountNumber: acctNum,
          accountName: 'PaySplit Test Customer',
          bankName:
            providerName === 'sandbox_internal'
              ? 'PaySplit Sandbox Test Bank'
              : 'HePaid Test Bank',
          bankCode: '999',
          provisionedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: salaryCollectionAccounts.id });
      return { salaryAccountId: inserted.id };
    });
  }

  async function seedConfirmedSalaryInflow(params: {
    profileId: string;
    salaryAccountId: string;
    amountMinor: number;
    ref: string;
  }): Promise<string> {
    const now = new Date();
    return withSystemAuthDbContext(async (tx) => {
      const [inflow] = await tx
        .insert(salaryInflows)
        .values({
          profileId: params.profileId,
          salaryAccountId: params.salaryAccountId,
          providerName: 'hepaid',
          providerTransactionRef: params.ref,
          providerEventId: `evt_${params.ref}`,
          grossAmountMinor: params.amountMinor,
          providerFeeMinor: 0,
          netAmountMinor: params.amountMinor,
          amountMinor: params.amountMinor,
          currency: 'NGN',
          status: 'confirmed',
          payerName: 'Acme Nigeria Payroll',
          narration: 'Monthly salary credit',
          confirmedAt: now,
          createdAt: now,
        })
        .returning({ id: salaryInflows.id });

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
        providerReference: params.ref,
        description: `Confirmed salary inflow ${params.ref}`,
        occurredAt: now,
        legs: [
          {
            ownerScope: 'system',
            profileId: null,
            ledgerAccountId: clearingAccount.id,
            relatedProfileId: params.profileId,
            reference: `${params.ref}-SYS-DR`,
            direction: 'debit',
            entryType: 'salary_inflow',
            category: 'Provider Collection Clearing',
            destinationType: 'provider_collection_clearing',
            destinationId: clearingAccount.id,
            destinationLabel: clearingAccount.name,
            amountMinor: params.amountMinor,
            status: 'confirmed',
            inflowId: inflow.id,
            providerReference: params.ref,
          },
          {
            ownerScope: 'customer',
            reference: `${params.ref}-CUS-CR`,
            direction: 'credit',
            entryType: 'salary_inflow',
            category: 'Salary Inflow',
            destinationType: 'salary_account',
            destinationId: params.salaryAccountId,
            destinationLabel: 'Salary Account',
            amountMinor: params.amountMinor,
            status: 'confirmed',
            inflowId: inflow.id,
            providerReference: params.ref,
          },
        ],
      });

      return inflow.id;
    });
  }

  // ==========================================================================
  // A. Same-Email Admin & Customer Authentication Separation
  // ==========================================================================

  describe('A. Same-email admin and customer authentication with independent passwords', () => {
    let adminProfileId = '';
    let customerProfileId = '';

    it('allows registering a customer account with the same email as an existing super_admin without overwriting admin records', async () => {
      // 1. Bootstrap Super Admin with SHARED_EMAIL + ADMIN_PASS
      const bootRes = await request(app)
        .post('/api/v1/admin/bootstrap')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          firstName: 'Ada',
          lastName: 'Admin',
          email: SHARED_EMAIL,
          password: ADMIN_PASS,
          confirmPassword: ADMIN_PASS,
          bootstrapSecret: BOOTSTRAP_SECRET,
        });

      expect(bootRes.status).toBe(201);
      expect(bootRes.body.data.role).toBe('super_admin');
      adminProfileId = bootRes.body.data.profile.id;

      // 2. Register Customer with SAME email + independent CUSTOMER_PASS
      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          firstName: 'Ada',
          lastName: 'Customer',
          email: SHARED_EMAIL,
          password: CUSTOMER_PASS,
          confirmPassword: CUSTOMER_PASS,
        });

      expect(regRes.status).toBe(201);
      expect(regRes.body.data.role).toBe('customer');
      customerProfileId = regRes.body.data.profile.id;
      expect(customerProfileId).not.toBe(adminProfileId);

      // 3. Duplicate customer registration with SAME email MUST still be rejected
      const dupCustRes = await request(app)
        .post('/api/v1/auth/register')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          firstName: 'Duplicate',
          lastName: 'Customer',
          email: SHARED_EMAIL,
          password: 'AnotherPass#2026!',
          confirmPassword: 'AnotherPass#2026!',
        });
      expect(dupCustRes.status).toBe(409);
      expect(dupCustRes.body.code).toBe('EMAIL_ALREADY_REGISTERED');
    });

    it('enforces the exact 4-way login matrix and portal authorization boundaries for the shared email', async () => {
      // 1. Customer login + customer password -> SUCCEEDS (customer)
      const custOk = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: CUSTOMER_PASS,
          adminPortal: false,
        });
      expect(custOk.status).toBe(200);
      expect(custOk.body.data.role).toBe('customer');
      expect(custOk.body.data.profile.id).toBe(customerProfileId);
      const custToken = custOk.body.sessionToken as string;

      // 2. Admin login + admin password -> SUCCEEDS (super_admin)
      const adminOk = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: ADMIN_PASS,
          adminPortal: true,
        });
      expect(adminOk.status).toBe(200);
      expect(adminOk.body.data.role).toBe('super_admin');
      expect(adminOk.body.data.profile.id).toBe(adminProfileId);
      const adminToken = adminOk.body.sessionToken as string;

      // 3. Customer login + admin password -> REJECTED (401)
      const custWithAdminPass = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: ADMIN_PASS,
          adminPortal: false,
        });
      expect(custWithAdminPass.status).toBe(401);
      expect(custWithAdminPass.body.code).toBe('INVALID_CREDENTIALS');

      // 4. Admin login + customer password -> REJECTED (401)
      const adminWithCustPass = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: CUSTOMER_PASS,
          adminPortal: true,
        });
      expect(adminWithCustPass.status).toBe(401);
      expect(adminWithCustPass.body.code).toBe('INVALID_CREDENTIALS');

      // 5. Incorrect password on either portal -> REJECTED (401)
      const custWrong = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: 'TotallyWrong#999!',
          adminPortal: false,
        });
      expect(custWrong.status).toBe(401);

      const adminWrong = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: 'TotallyWrong#999!',
          adminPortal: true,
        });
      expect(adminWrong.status).toBe(401);

      // 6. Strict cross-portal endpoint & session isolation
      const custHitsAdmin = await request(app)
        .get('/api/v1/admin/customers')
        .set('Authorization', `Bearer ${custToken}`);
      expect(custHitsAdmin.status).toBe(403);

      const adminHitsCustomer = await request(app)
        .get('/api/v1/wallets')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminHitsCustomer.status).toBe(403);

      // 7. Logging out customer session does NOT revoke admin session
      const custLogout = await request(app)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${custToken}`);
      expect(custLogout.status).toBe(200);

      const custAfterLogout = await request(app)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${custToken}`);
      expect(custAfterLogout.body.authenticated).toBe(false);

      const adminStillValid = await request(app)
        .get('/api/v1/admin/customers')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminStillValid.status).toBe(200);
    });

    it('keeps Google Sign-In on the customer portal strictly scoped to the customer profile without elevating to admin', async () => {
      // Mark the customer profile email verified so safe federated identity linking is permitted
      await withSystemAuthDbContext(async (tx) => {
        await tx
          .update(profiles)
          .set({ emailVerifiedAt: new Date(), accountStatus: 'active' })
          .where(eq(profiles.id, customerProfileId));
      });

      const verifySpy = vi
        .spyOn(adminAuth, 'verifyIdToken')
        .mockResolvedValue({
          uid: `google-uid-shared-${runId}`,
          email: SHARED_EMAIL,
          email_verified: true,
          name: 'Ada Owner',
          firebase: { sign_in_provider: 'google.com', identities: {} },
        } as unknown as Awaited<ReturnType<typeof adminAuth.verifyIdToken>>);

      try {
        const fbCust = await request(app)
          .post('/api/v1/auth/firebase')
          .set('Authorization', 'Bearer mock.google.jwt')
          .send({ adminPortal: false });
        expect(fbCust.status).toBe(200);
        expect(fbCust.body.data.role).toBe('customer');
        expect(fbCust.body.data.profile.id).toBe(customerProfileId);

        // Using that Google JWT on an admin endpoint MUST NOT grant admin access
        const fbHitsAdmin = await request(app)
          .get('/api/v1/admin/customers')
          .set('Authorization', 'Bearer mock.google.jwt');
        expect(fbHitsAdmin.status).toBe(403);
      } finally {
        verifySpy.mockRestore();
      }
    });

    it('isolates password resets completely so resetting customer password never affects admin password or session (and vice versa)', async () => {
      // Establish active sessions on BOTH portals
      const custLogin1 = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: CUSTOMER_PASS,
          adminPortal: false,
        });
      const adminLogin1 = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: ADMIN_PASS,
          adminPortal: true,
        });
      const custSession1 = custLogin1.body.sessionToken as string;
      const adminSession1 = adminLogin1.body.sessionToken as string;

      // 1. Reset CUSTOMER password only
      sentEmails.length = 0;
      const forgotCust = await request(app)
        .post('/api/v1/auth/forgot-password')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: SHARED_EMAIL, adminPortal: false });
      expect(forgotCust.status).toBe(200);

      const custEmailUrl = sentEmails.find(
        (m) => m.to === SHARED_EMAIL && m.actionUrl?.includes('/reset-password'),
      )?.actionUrl;
      expect(custEmailUrl).toBeTruthy();
      expect(custEmailUrl).not.toContain('portal=admin');
      const custResetToken = new URL(custEmailUrl!).searchParams.get('token')!;

      const newCustomerPass = 'CustomerRotated#2026!';
      const resetCustRes = await request(app)
        .post('/api/v1/auth/reset-password')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          token: custResetToken,
          password: newCustomerPass,
          confirmPassword: newCustomerPass,
        });
      expect(resetCustRes.status).toBe(200);
      expect(resetCustRes.body.portalScope).toBe('customer');

      // Old customer session revoked; new customer password succeeds
      const custOldSessCheck = await request(app)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${custSession1}`);
      expect(custOldSessCheck.body.authenticated).toBe(false);

      const custNewLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: newCustomerPass,
          adminPortal: false,
        });
      expect(custNewLogin.status).toBe(200);
      const custSession2 = custNewLogin.body.sessionToken as string;

      // Admin session AND original admin password MUST STILL BE 100% VALID!
      const adminSessStillAlive = await request(app)
        .get('/api/v1/admin/customers')
        .set('Authorization', `Bearer ${adminSession1}`);
      expect(adminSessStillAlive.status).toBe(200);

      const adminOrigLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: ADMIN_PASS,
          adminPortal: true,
        });
      expect(adminOrigLogin.status).toBe(200);

      // 2. Reset ADMIN password only via /api/v1/admin/forgot-password
      sentEmails.length = 0;
      const forgotAdmin = await request(app)
        .post('/api/v1/admin/forgot-password')
        .set('X-Requested-With', 'PaySplitClient')
        .send({ email: SHARED_EMAIL });
      expect(forgotAdmin.status).toBe(200);

      const adminEmailUrl = sentEmails.find(
        (m) => m.to === SHARED_EMAIL && m.actionUrl?.includes('portal=admin'),
      )?.actionUrl;
      expect(adminEmailUrl).toBeTruthy();
      const adminResetToken = new URL(adminEmailUrl!).searchParams.get('token')!;

      const newAdminPass = 'AdminRotated#2026!';
      const resetAdminRes = await request(app)
        .post('/api/v1/auth/reset-password')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          token: adminResetToken,
          password: newAdminPass,
          confirmPassword: newAdminPass,
        });
      expect(resetAdminRes.status).toBe(200);
      expect(resetAdminRes.body.portalScope).toBe('admin');

      // Old admin session revoked; new admin password works; customer session & password STILL intact!
      const adminOldSessCheck = await request(app)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${adminSession1}`);
      expect(adminOldSessCheck.body.authenticated).toBe(false);

      const adminNewLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: newAdminPass,
          adminPortal: true,
        });
      expect(adminNewLogin.status).toBe(200);

      const custStillAlive = await request(app)
        .get('/api/v1/auth/session')
        .set('Authorization', `Bearer ${custSession2}`);
      expect(custStillAlive.body.authenticated).toBe(true);
      expect(custStillAlive.body.data.role).toBe('customer');

      // Confirm auth_tokens recorded distinct portal_scope values
      const tokenRows = await withSystemAuthDbContext((tx) =>
        tx.select().from(authTokens),
      );
      expect(tokenRows.some((t) => t.portalScope === 'admin')).toBe(true);
      expect(tokenRows.some((t) => t.portalScope === 'customer')).toBe(true);
    });

    it('supports bootstrapping an admin with the same email as an already-registered customer while preserving existing customer data', async () => {
      const reverseDb = await createIsolatedMigratedPgliteDb();
      const reverseEmail = `reverse.owner.${runId}@paysplit.test`;
      process.env.ADMIN_EMAIL = reverseEmail;
      setTestDbOverrideForVitest(reverseDb.db);

      try {
        // 1. Customer registers FIRST
        const reg = await request(app)
          .post('/api/v1/auth/register')
          .set('X-Requested-With', 'PaySplitClient')
          .send({
            firstName: 'Chidi',
            lastName: 'Customer',
            email: reverseEmail,
            password: CUSTOMER_PASS,
            confirmPassword: CUSTOMER_PASS,
          });
        expect(reg.status).toBe(201);
        const custProfileId = reg.body.data.profile.id as string;
        const custToken = reg.body.sessionToken as string;
        await makeCustomerFinanciallyEligible(custProfileId, 'hepaid');

        const wRes = await request(app)
          .post('/api/v1/wallets')
          .set('Authorization', `Bearer ${custToken}`)
          .send({
            name: 'Preserved Wallet',
            category: 'Savings',
            accentColor: '#2563EB',
          });
        expect(wRes.status).toBe(201);

        // 2. Super admin bootstraps SECOND with SAME email + independent password
        const boot = await request(app)
          .post('/api/v1/admin/bootstrap')
          .set('X-Requested-With', 'PaySplitClient')
          .send({
            firstName: 'Chidi',
            lastName: 'Admin',
            email: reverseEmail,
            password: ADMIN_PASS,
            confirmPassword: ADMIN_PASS,
            bootstrapSecret: BOOTSTRAP_SECRET,
          });
        expect(boot.status).toBe(201);
        expect(boot.body.data.role).toBe('super_admin');
        expect(boot.body.data.profile.id).not.toBe(custProfileId);

        // 3. Existing customer account & wallet remain 100% preserved
        const custRelogin = await request(app)
          .post('/api/v1/auth/login')
          .set('X-Requested-With', 'PaySplitClient')
          .send({
            email: reverseEmail,
            password: CUSTOMER_PASS,
            adminPortal: false,
          });
        expect(custRelogin.status).toBe(200);
        expect(custRelogin.body.data.role).toBe('customer');

        const walletsAfter = await request(app)
          .get('/api/v1/wallets')
          .set('Authorization', `Bearer ${custRelogin.body.sessionToken}`);
        expect(walletsAfter.status).toBe(200);
        expect(walletsAfter.body.data).toHaveLength(1);
        expect(walletsAfter.body.data[0].name).toBe('Preserved Wallet');
      } finally {
        process.env.ADMIN_EMAIL = SHARED_EMAIL;
        setTestDbOverrideForVitest(testDb.db);
        await reverseDb.close();
      }
    });
  });

  // ==========================================================================
  // B. Split Execution Statuses: completed, partially_completed, failed (FR-19)
  // ==========================================================================

  describe('B. Split execution completed, partially_completed, and failed statuses', () => {
    it('marks completed when all active rules succeed, partially_completed when some succeed & some skip (keeping reservations payout-eligible), and failed when 0 active rules succeed', async () => {
      const custEmail = `split.status.${runId}@paysplit.test`;
      const reg = await request(app)
        .post('/api/v1/auth/register')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          firstName: 'Tunde',
          lastName: 'Split',
          email: custEmail,
          password: 'SplitPassword#2026!',
          confirmPassword: 'SplitPassword#2026!',
        });
      expect(reg.status).toBe(201);
      const custProfileId = reg.body.data.profile.id as string;
      const custToken = reg.body.sessionToken as string;
      const { salaryAccountId } = await makeCustomerFinanciallyEligible(
        custProfileId,
        'hepaid',
      );

      // Login as super_admin (with rotated password from Section A)
      const adminLogin = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: SHARED_EMAIL,
          password: 'AdminRotated#2026!',
          adminPortal: true,
        });
      expect(adminLogin.status).toBe(200);
      const adminToken = adminLogin.body.sessionToken as string;

      // Create 2 wallets and 1 beneficiary
      const w1 = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${custToken}`)
        .send({ name: 'Rent Vault', category: 'Rent', accentColor: '#2563EB' });
      const w2 = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${custToken}`)
        .send({ name: 'Car Fund', category: 'Savings', accentColor: '#0D9488' });
      const ben = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          bankName: 'GTBank',
          bankCode: '058',
          accountNumber: '0123456789',
          accountName: 'Mama Tunde',
          category: 'Family',
        });
      expect(w1.status).toBe(201);
      expect(w2.status).toBe(201);
      expect(ben.status).toBe(201);

      // Rule 1: ₦60,000 fixed to Rent Vault
      // Rule 2: ₦80,000 fixed to Car Fund
      // Rule 3: ₦20,000 fixed to Mama Tunde (Beneficiary)
      const r1 = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          name: 'Rent 60k',
          priority: 1,
          destinationType: 'wallet',
          walletId: w1.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 60_000,
          status: 'active',
          confirmActivation: true,
        });
      const r2 = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          name: 'Car 80k',
          priority: 2,
          destinationType: 'wallet',
          walletId: w2.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 80_000,
          status: 'active',
          confirmActivation: true,
        });
      const r3 = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          name: 'Family 20k',
          priority: 3,
          destinationType: 'beneficiary',
          beneficiaryId: ben.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 20_000,
          status: 'active',
          confirmActivation: true,
        });
      expect(r1.status).toBe(201);
      expect(r2.status).toBe(201);
      expect(r3.status).toBe(201);

      // Case 1: Inflow ₦200,000 -> ALL 3 active rules succeed -> `completed`
      const inflowFull = await seedConfirmedSalaryInflow({
        profileId: custProfileId,
        salaryAccountId,
        amountMinor: 20_000_000,
        ref: `HP-FULL-${runId}`,
      });
      const execFull = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custToken}`)
        .send({ inflowId: inflowFull });
      expect(execFull.status).toBe(201);
      expect(execFull.body.data.status).toBe('completed');
      expect(execFull.body.data.summary.allocatedRulesCount).toBe(3);
      expect(execFull.body.data.summary.skippedRulesCount).toBe(0);

      // Case 2: Inflow ₦100,000 -> Rule 1 (60k) succeeds, Rule 2 (80k) skipped (INSUFFICIENT_REMAINING_FUNDS),
      // Rule 3 (20k beneficiary) succeeds -> `partially_completed`!
      const inflowPartial = await seedConfirmedSalaryInflow({
        profileId: custProfileId,
        salaryAccountId,
        amountMinor: 10_000_000,
        ref: `HP-PARTIAL-${runId}`,
      });
      const execPartial = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custToken}`)
        .send({ inflowId: inflowPartial });
      expect(execPartial.status).toBe(201);
      expect(execPartial.body.data.status).toBe('partially_completed');
      expect(execPartial.body.data.summary.allocatedRulesCount).toBe(2);
      expect(execPartial.body.data.skippedRules).toHaveLength(1);
      expect(execPartial.body.data.skippedRules[0].skipReason).toBe(
        'INSUFFICIENT_REMAINING_FUNDS',
      );
      expect(execPartial.body.data.beneficiaryReservations).toHaveLength(1);
      const partialResId =
        execPartial.body.data.beneficiaryReservations[0].reservationId;

      // Replay of `partially_completed` execution MUST be idempotent (`200`, `already_executed`)
      const execPartialReplay = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custToken}`)
        .send({ inflowId: inflowPartial });
      expect(execPartialReplay.status).toBe(200);
      expect(execPartialReplay.body.data.idempotencyStatus).toBe(
        'already_executed',
      );
      expect(execPartialReplay.body.data.status).toBe('partially_completed');

      // Beneficiary reservation from `partially_completed` execution MUST remain eligible for admin payout!
      const payoutsOverview = await request(app)
        .get('/api/v1/admin/payouts')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(payoutsOverview.status).toBe(200);
      const matchingRes = (
        payoutsOverview.body.data.reservations as Array<{
          reservationId: string;
          allocationExecutionStatus: string;
          eligibleForPayout: boolean;
        }>
      ).find((r) => r.reservationId === partialResId);
      expect(matchingRes).toBeDefined();
      expect(matchingRes!.allocationExecutionStatus).toBe('partially_completed');
      expect(matchingRes!.eligibleForPayout).toBe(true);

      // Case 3: Inflow ₦10,000 -> ALL 3 active rules (60k, 80k, 20k) exceed inflow -> 0 allocated -> `failed`!
      const inflowZero = await seedConfirmedSalaryInflow({
        profileId: custProfileId,
        salaryAccountId,
        amountMinor: 1_000_000,
        ref: `HP-ZERO-${runId}`,
      });
      const execFailed = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custToken}`)
        .send({ inflowId: inflowZero });
      expect(execFailed.status).toBe(201);
      expect(execFailed.body.data.status).toBe('failed');
      expect(execFailed.body.data.summary.allocatedRulesCount).toBe(0);
      expect(execFailed.body.data.summary.totalAllocatedMinor).toBe(0);

      // Verify DB persisted the exact statuses
      const execRows = await withSystemAuthDbContext((tx) =>
        tx
          .select({ status: allocationExecutions.status })
          .from(allocationExecutions)
          .where(eq(allocationExecutions.profileId, custProfileId)),
      );
      const statuses = execRows.map((r) => r.status).sort();
      expect(statuses).toEqual([
        'completed',
        'failed',
        'partially_completed',
      ]);
    });
  });

  // ==========================================================================
  // C. Idempotent & Pending-Protected Wallet-to-Salary-Account Movement (FR-11)
  // ==========================================================================

  describe('C. Wallet-to-salary-account idempotency, conflict rejection, concurrency & pending-tx protection', () => {
    it('enforces persistent idempotency, 409 conflict on payload change, safe concurrency, and blocks withdrawals while pending wallet transactions exist', async () => {
      const custEmail = `wallet.idem.${runId}@paysplit.test`;
      const reg = await request(app)
        .post('/api/v1/auth/register')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          firstName: 'Kemi',
          lastName: 'Vault',
          email: custEmail,
          password: 'VaultPassword#2026!',
          confirmPassword: 'VaultPassword#2026!',
        });
      const custProfileId = reg.body.data.profile.id as string;
      const custToken = reg.body.sessionToken as string;
      const { salaryAccountId } = await makeCustomerFinanciallyEligible(
        custProfileId,
        'hepaid',
      );

      // Create wallet & fund it via split execution with ₦100,000
      const wRes = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          name: 'Emergency Vault',
          category: 'Savings',
          accentColor: '#2563EB',
        });
      const walletId = wRes.body.data.id as string;

      await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          name: 'Emergency 100k',
          priority: 1,
          destinationType: 'wallet',
          walletId,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 100_000,
          status: 'active',
          confirmActivation: true,
        });

      const inflowId = await seedConfirmedSalaryInflow({
        profileId: custProfileId,
        salaryAccountId,
        amountMinor: 15_000_000, // ₦150,000
        ref: `HP-WDR-${runId}`,
      });
      const splitRes = await request(app)
        .post('/api/v1/financial/execute-split')
        .set('Authorization', `Bearer ${custToken}`)
        .send({ inflowId });
      expect(splitRes.status).toBe(201);

      // 1. First withdrawal with caller-supplied idempotencyKey -> 201 executed
      const idemKey1 = `wdr-key-first-${runId}`;
      const wdr1 = await request(app)
        .post(`/api/v1/wallets/${walletId}/withdraw`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          amountNgn: 25_000,
          narration: 'Move back to salary balance',
          idempotencyKey: idemKey1,
        });
      expect(wdr1.status).toBe(201);
      expect(wdr1.body.data.idempotencyStatus).toBe('executed');
      expect(wdr1.body.data.feeMinor).toBe(0);
      expect(wdr1.body.data.newWalletBalanceMinor).toBe(7_500_000); // ₦75,000 left

      // 2. Exact replay with SAME idempotencyKey + SAME payload -> 200 already_executed, ZERO extra debits
      const wdrReplay = await request(app)
        .post(`/api/v1/wallets/${walletId}/withdraw`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          amountNgn: 25_000,
          narration: 'Move back to salary balance',
          idempotencyKey: idemKey1,
        });
      expect(wdrReplay.status).toBe(200);
      expect(wdrReplay.body.data.idempotencyStatus).toBe('already_executed');
      expect(wdrReplay.body.data.reference).toBe(wdr1.body.data.reference);
      expect(wdrReplay.body.data.journalGroupId).toBe(
        wdr1.body.data.journalGroupId,
      );

      // Verify wallet balance was NOT double-debited
      const [walletAfterReplay] = await withSystemAuthDbContext((tx) =>
        tx.select().from(wallets).where(eq(wallets.id, walletId)),
      );
      expect(Number(walletAfterReplay.balanceMinor)).toBe(7_500_000);

      // 3. Reusing SAME idempotencyKey with DIFFERENT payload -> 409 IDEMPOTENCY_KEY_CONFLICT
      const wdrConflict = await request(app)
        .post(`/api/v1/wallets/${walletId}/withdraw`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          amountNgn: 30_000, // changed amount!
          narration: 'Move back to salary balance',
          idempotencyKey: idemKey1,
        });
      expect(wdrConflict.status).toBe(409);
      expect(wdrConflict.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // 4. Concurrent requests with SAME new idempotencyKey -> debits ONCE
      const idemKeyConcurrent = `wdr-key-conc-${runId}`;
      const [c1, c2] = await Promise.all([
        request(app)
          .post(`/api/v1/wallets/${walletId}/withdraw`)
          .set('Authorization', `Bearer ${custToken}`)
          .send({
            amountNgn: 15_000,
            narration: 'Concurrent test',
            idempotencyKey: idemKeyConcurrent,
          }),
        request(app)
          .post(`/api/v1/wallets/${walletId}/withdraw`)
          .set('Authorization', `Bearer ${custToken}`)
          .send({
            amountNgn: 15_000,
            narration: 'Concurrent test',
            idempotencyKey: idemKeyConcurrent,
          }),
      ]);
      const statuses = [c1.status, c2.status].sort();
      expect(statuses).toEqual([200, 201]);
      expect(c1.body.data.reference).toBe(c2.body.data.reference);

      const [walletAfterConc] = await withSystemAuthDbContext((tx) =>
        tx.select().from(wallets).where(eq(wallets.id, walletId)),
      );
      expect(Number(walletAfterConc.balanceMinor)).toBe(6_000_000); // ₦60,000 left (debited ONCE)

      // Confirm exactly 2 withdrawal records exist in wallet_withdrawals
      const wdrRows = await withSystemAuthDbContext((tx) =>
        tx
          .select()
          .from(walletWithdrawals)
          .where(eq(walletWithdrawals.profileId, custProfileId)),
      );
      expect(wdrRows).toHaveLength(2);

      // 5. Pending transaction protection: insert a balanced pending wallet ledger journal -> withdrawal MUST be blocked (409)
      await withSystemAuthDbContext(async (tx) => {
        const pendingJournalId = crypto.randomUUID();
        await tx.insert(ledgerJournals).values({
          id: pendingJournalId,
          journalType: 'internal_transfer',
          currency: 'NGN',
          status: 'pending',
          description: 'Pending settlement hold',
        });
        await tx.insert(ledgerTransactions).values([
          {
            profileId: custProfileId,
            journalGroupId: pendingJournalId,
            reference: `PEND-WALLET-DR-${runId}`,
            entryType: 'internal_transfer',
            direction: 'debit',
            category: 'Pending Settlement',
            ownerScope: 'customer',
            destinationType: 'salary_account',
            destinationId: salaryAccountId,
            destinationLabel: 'Salary Account',
            amountMinor: 500_000,
            currency: 'NGN',
            status: 'pending',
            narration: 'Pending settlement hold (debit)',
          },
          {
            profileId: custProfileId,
            journalGroupId: pendingJournalId,
            reference: `PEND-WALLET-CR-${runId}`,
            entryType: 'internal_transfer',
            direction: 'credit',
            category: 'Pending Settlement',
            ownerScope: 'customer',
            destinationType: 'wallet',
            destinationId: walletId,
            destinationLabel: 'Emergency Vault',
            amountMinor: 500_000,
            currency: 'NGN',
            status: 'pending',
            narration: 'Pending settlement hold (credit)',
          },
        ]);
      });

      const wdrBlocked = await request(app)
        .post(`/api/v1/wallets/${walletId}/withdraw`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          amountNgn: 10_000,
          idempotencyKey: `wdr-key-pend-${runId}`,
        });
      expect(wdrBlocked.status).toBe(409);
      expect(wdrBlocked.body.code).toBe('WALLET_HAS_PENDING_TRANSACTIONS');

      // Wallet balance unchanged after blocked attempt
      const [walletAfterPendingBlock] = await withSystemAuthDbContext((tx) =>
        tx.select().from(wallets).where(eq(wallets.id, walletId)),
      );
      expect(Number(walletAfterPendingBlock.balanceMinor)).toBe(6_000_000);
    });
  });

  // ==========================================================================
  // D. Backend `sandbox_internal` Salary-Account Refresh Guard
  // ==========================================================================

  describe('D. sandbox_internal salary-account refresh guard', () => {
    it('rejects POST /api/v1/salary-account/refresh for sandbox_internal accounts without ever calling HePaid getCollectionAccount', async () => {
      const custEmail = `sandbox.guard.${runId}@paysplit.test`;
      const reg = await request(app)
        .post('/api/v1/auth/register')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          firstName: 'Sola',
          lastName: 'Sandbox',
          email: custEmail,
          password: 'SandboxPass#2026!',
          confirmPassword: 'SandboxPass#2026!',
        });
      expect(reg.status).toBe(201);
      const custProfileId = reg.body.data.profile.id as string;
      const custToken = reg.body.sessionToken as string;

      await makeCustomerFinanciallyEligible(custProfileId, 'sandbox_internal');

      const provider = getSalaryCollectionProvider();
      const getCollectionAccountSpy = vi.spyOn(
        provider,
        'getCollectionAccount',
      );

      try {
        const refreshRes = await request(app)
          .post('/api/v1/salary-account/refresh')
          .set('Authorization', `Bearer ${custToken}`);

        expect(refreshRes.status).toBe(400);
        expect(refreshRes.body.code).toBe('SANDBOX_INTERNAL_ACCOUNT_NO_REFRESH');
        expect(getCollectionAccountSpy).not.toHaveBeenCalled();
      } finally {
        getCollectionAccountSpy.mockRestore();
      }
    });
  });
});
