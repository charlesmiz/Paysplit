import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withActorDbContext, withSystemAuthDbContext } from '../src/db/index.ts';
import {
  beneficiaries,
  kycVerifications,
  ledgerTransactions,
  paymentWebhookEvents,
  profiles,
  rateLimitBuckets,
  salaryCollectionAccounts,
  salaryInflows,
  splitRules,
  userRoles,
  wallets,
} from '../src/db/schema.ts';
import {
  computeHePaidWebhookSignature,
  HePaidSalaryCollectionProvider,
} from '../src/modules/salary-accounts/providers/hepaid.provider.ts';
import {
  resetSalaryCollectionProvider,
  setSalaryCollectionProvider,
} from '../src/modules/salary-accounts/salary-provider.registry.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const createdEmails: string[] = [];
const createdProfileIds: string[] = [];
const createdWebhookEventIds: string[] = [];
const TEST_WEBHOOK_SECRET = `whsec_hp_int_${runSuffix}`;

function makeEmail(prefix: string): string {
  const email = `${prefix}_${runSuffix}@batch2b.paysplit.test`;
  createdEmails.push(email);
  return email;
}

function signHePaidWebhook(payload: {
  id: string;
  type: string;
  [key: string]: unknown;
}): {
  raw: string;
  headers: Record<string, string>;
} {
  const raw = JSON.stringify(payload);
  const nowSec = Math.floor(Date.now() / 1000);
  const signature = computeHePaidWebhookSignature(
    Buffer.from(raw, 'utf8'),
    TEST_WEBHOOK_SECRET,
    nowSec,
  );
  return {
    raw,
    headers: {
      'HePaid-Signature': signature,
      'HePaid-Event-Id': payload.id,
      'HePaid-Event-Type': payload.type,
    },
  };
}

async function createVerifiedCustomer(
  prefix: string,
  opts: { approveKyc?: boolean; role?: 'customer' | 'admin' } = {},
) {
  const email = makeEmail(prefix);
  const password = 'Batch2BPassword!2026';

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
  const sessionToken = reg.body.sessionToken as string;
  createdProfileIds.push(profileId);

  const verifyToken = new URL(
    reg.body.previewVerificationPath,
    'http://localhost:3000',
  ).searchParams.get('token')!;
  const verifyRes = await request(app)
    .post('/api/v1/auth/verify-email')
    .set('X-Requested-With', 'PaySplitClient')
    .send({ token: verifyToken });
  expect(verifyRes.status).toBe(200);

  const basicsRes = await request(app)
    .post('/api/v1/onboarding/profile-basics')
    .set('Authorization', `Bearer ${sessionToken}`)
    .send({ countryCode: 'NG', phoneNumber: '08031234567' });
  expect(basicsRes.status).toBe(200);

  if (opts.approveKyc || opts.role === 'admin') {
    await withSystemAuthDbContext(async (tx) => {
      if (opts.approveKyc) {
        const now = new Date();
        await tx
          .update(kycVerifications)
          .set({
            identityType: 'BVN',
            identityStatus: 'APPROVED',
            identityMaskedValue: '*******2222',
            livenessStatus: 'APPROVED',
            faceMatchStatus: 'APPROVED',
            overallStatus: 'APPROVED',
            status: 'approved',
            tier: 'tier_2',
            reviewedAt: now,
            identityVerifiedAt: now,
            livenessVerifiedAt: now,
            faceMatchVerifiedAt: now,
            updatedAt: now,
          })
          .where(eq(kycVerifications.profileId, profileId));
      }
      if (opts.role === 'admin') {
        await tx
          .update(userRoles)
          .set({ role: 'admin' })
          .where(eq(userRoles.profileId, profileId));
      }
    });
  }

  return { profileId, sessionToken, email };
}

const LOOPBACK_REGISTER_KEYS = [
  'register-ip:127.0.0.1',
  'register-ip:::1',
  'register-ip:::ffff:127.0.0.1',
];

beforeAll(async () => {
  await withSystemAuthDbContext(async (tx) => {
    await tx
      .delete(rateLimitBuckets)
      .where(inArray(rateLimitBuckets.bucketKey, LOOPBACK_REGISTER_KEYS));
  });
});

afterEach(() => {
  resetSalaryCollectionProvider();
});

afterAll(async () => {
  resetSalaryCollectionProvider();
  await withSystemAuthDbContext(async (tx) => {
    if (createdWebhookEventIds.length > 0) {
      await tx
        .delete(paymentWebhookEvents)
        .where(
          inArray(paymentWebhookEvents.providerEventId, createdWebhookEventIds),
        );
    }
    const rateKeys = [
      ...LOOPBACK_REGISTER_KEYS,
      ...createdProfileIds.map((id) => `salary-account-provision:${id}`),
    ];
    if (rateKeys.length > 0) {
      await tx
        .delete(rateLimitBuckets)
        .where(inArray(rateLimitBuckets.bucketKey, rateKeys));
    }
  });
});

describe(
  'Batch 2B Live Integration: HePaid Provisioning, Webhooks, Idempotency, Finance CRUD & PostgreSQL RLS',
  { timeout: 25000 },
  () => {
    it('blocks salary account provisioning until KYC is APPROVED and fails closed when HePaid env vars are absent', async () => {
      // Unapproved KYC customer -> 403 KYC_APPROVAL_REQUIRED
      const unapproved = await createVerifiedCustomer('no_kyc', {
        approveKyc: false,
      });

      const blockedRes = await request(app)
        .post('/api/v1/salary-account/provision')
        .set('Authorization', `Bearer ${unapproved.sessionToken}`)
        .send({});
      expect(blockedRes.status).toBe(403);
      expect(blockedRes.body.code).toBe('KYC_APPROVAL_REQUIRED');

      // Approved KYC customer with unconfigured HePaid provider -> 503 PROVIDER_NOT_CONFIGURED
      const approved = await createVerifiedCustomer('kyc_unconfigured', {
        approveKyc: true,
      });
      setSalaryCollectionProvider(
        new HePaidSalaryCollectionProvider({
          apiKey: '',
          baseUrl: '',
          webhookSecret: '',
        }),
      );

      const unconfigRes = await request(app)
        .post('/api/v1/salary-account/provision')
        .set('Authorization', `Bearer ${approved.sessionToken}`)
        .send({});
      expect(unconfigRes.status).toBe(503);
      expect(unconfigRes.body.code).toBe('PROVIDER_NOT_CONFIGURED');
    });

    it('provisions an idempotent HePaid salary account, verifies signed credit webhooks without double-crediting, and enforces RLS', async () => {
      const customerA = await createVerifiedCustomer('cust_a', {
        approveKyc: true,
      });
      const customerB = await createVerifiedCustomer('cust_b', {
        approveKyc: true,
      });
      const adminUser = await createVerifiedCustomer('admin_u', {
        approveKyc: true,
        role: 'admin',
      });

      let provisionCalls = 0;
      const virtualAccountId = `va_int_${runSuffix}`;
      const accountNumber = `90${String(Date.now()).slice(-8)}`;
      const vaReference = `paysplit-sa-${customerA.profileId.replace(/-/g, '').slice(0, 24)}`;

      setSalaryCollectionProvider(
        new HePaidSalaryCollectionProvider({
          apiKey: 'sk_test_hepaid_int_key',
          baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app',
          webhookSecret: TEST_WEBHOOK_SECRET,
          environment: 'sandbox',
          fetchImpl: async () => {
            provisionCalls += 1;
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  id: virtualAccountId,
                  reference: vaReference,
                  mode: 'Test',
                  status: 'Active',
                  currency: 'NGN',
                  accountName: 'ADA OKAFOR - PAYSPLIT',
                  customer: {
                    id: `cust_${runSuffix}`,
                    email: customerA.email,
                    name: 'Ada Okafor',
                    externalId: customerA.profileId,
                  },
                  accounts: [
                    {
                      bankCode: '101',
                      bankName: 'Providus Bank',
                      accountNumber,
                      accountName: 'ADA OKAFOR - PAYSPLIT',
                    },
                  ],
                  identityType: 'Bvn',
                  gateway: 'paystack',
                  productId: 'prod_int_001',
                  organizationId: 'org_int_001',
                },
                error: null,
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } },
            );
          },
        }),
      );

      // 1. First provisioning call succeeds
      const prov1 = await request(app)
        .post('/api/v1/salary-account/provision')
        .set('Authorization', `Bearer ${customerA.sessionToken}`)
        .send({});
      expect(prov1.status).toBe(200);
      expect(prov1.body.data.salaryAccount.status).toBe('active');
      expect(prov1.body.data.salaryAccount.accountNumber).toBe(accountNumber);
      expect(prov1.body.data.salaryAccount.bankName).toBe('Providus Bank');
      expect(prov1.body.data.financialEligibility.canReceiveSalary).toBe(true);
      expect(provisionCalls).toBe(1);

      // 2. Second provisioning call is idempotent (no second provider request)
      const prov2 = await request(app)
        .post('/api/v1/salary-account/provision')
        .set('Authorization', `Bearer ${customerA.sessionToken}`)
        .send({});
      expect(prov2.status).toBe(200);
      expect(prov2.body.data.salaryAccount.accountNumber).toBe(accountNumber);
      expect(provisionCalls).toBe(1);

      // 3. Reject unsigned / wrongly signed webhook -> 401
      const eventId1 = `evt_sal_1_${runSuffix}`;
      const txRef1 = `hp_tx_1_${runSuffix}`;
      createdWebhookEventIds.push(eventId1);

      const creditPayload = {
        id: eventId1,
        type: 'virtual_account.credited',
        mode: 'Test',
        createdAt: new Date().toISOString(),
        data: {
          transaction: {
            id: `tx_hp_${runSuffix}`,
            reference: txRef1,
            mode: 'Test',
            status: 'Succeeded',
            amount: 50_000_000, // ₦500,000.00
            currency: 'NGN',
            amountPaid: 50_000_000,
            fee: 0,
            feeBearer: 'Organization',
            productId: 'prod_int_001',
            organizationId: 'org_int_001',
            source: 'VirtualAccount',
            virtualAccountId,
            paidAt: new Date().toISOString(),
            sender: {
              accountName: 'Acme Payroll Nigeria',
              accountNumber: '0123456789',
              bankCode: '058',
              sessionId: `nip_${runSuffix}`,
            },
          },
          virtualAccount: {
            id: virtualAccountId,
            reference: vaReference,
            mode: 'Test',
            status: 'Active',
            currency: 'NGN',
            accountName: 'ADA OKAFOR - PAYSPLIT',
            accounts: [
              {
                bankCode: '101',
                bankName: 'Providus Bank',
                accountNumber,
                accountName: 'ADA OKAFOR - PAYSPLIT',
              },
            ],
            productId: 'prod_int_001',
          },
        },
      };
      const { raw, headers: signedHeaders } = signHePaidWebhook(creditPayload);

      const unsignedRes = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .send(raw);
      expect(unsignedRes.status).toBe(401);

      const badSigRes = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .set('HePaid-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`)
        .set('HePaid-Event-Id', eventId1)
        .set('HePaid-Event-Type', 'virtual_account.credited')
        .send(raw);
      expect(badSigRes.status).toBe(401);

      // 4. Valid signed webhook credits confirmed balance & creates inflow + ledger transaction
      const wh1 = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .set(signedHeaders)
        .send(raw);
      expect(wh1.status).toBe(200);
      expect(wh1.body.received).toBe(true);
      expect(wh1.body.duplicate).toBe(false);
      expect(wh1.body.ignored).toBe(false);
      expect(typeof wh1.body.inflowId).toBe('string');

      // 5. Replaying the exact same webhook event -> duplicate: true, zero double-credit
      const whReplay = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .set(signedHeaders)
        .send(raw);
      expect(whReplay.status).toBe(200);
      expect(whReplay.body.duplicate).toBe(true);
      expect(whReplay.body.inflowId).toBeUndefined();

      // 6. Different event id but same transaction reference -> duplicate: true, zero double-credit
      const eventId2 = `evt_sal_dup_tx_${runSuffix}`;
      createdWebhookEventIds.push(eventId2);
      const dupTxSigned = signHePaidWebhook({
        ...creditPayload,
        id: eventId2,
      });
      const whDupTx = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .set(dupTxSigned.headers)
        .send(dupTxSigned.raw);
      expect(whDupTx.status).toBe(200);
      expect(whDupTx.body.duplicate).toBe(true);
      expect(whDupTx.body.inflowId).toBeUndefined();

      // 7. Dashboard summary reflects exact ₦500,000.00 (50,000,000 kobo) confirmed balance — no double credit
      const dashRes = await request(app)
        .get('/api/v1/dashboard/summary')
        .set('Authorization', `Bearer ${customerA.sessionToken}`);
      expect(dashRes.status).toBe(200);
      expect(dashRes.body.data.confirmedBalanceMinor).toBe(50_000_000);
      expect(dashRes.body.data.totalConfirmedInflowsMinor).toBe(50_000_000);
      expect(dashRes.body.data.fundStatus).toBe('available');
      expect(dashRes.body.data.recentTransactions).toHaveLength(1);
      expect(dashRes.body.data.recentTransactions[0].reference).toBe(
        `INF-${txRef1}`,
      );

      // 8. Finance CRUD: Salary Profile, Wallets, Beneficiaries, Split Rules (>100% rejected), CSV export
      const salProfRes = await request(app)
        .put('/api/v1/salary-profile')
        .set('Authorization', `Bearer ${customerA.sessionToken}`)
        .send({
          employerName: 'Acme Nigeria',
          expectedMonthlySalaryNgn: 500000,
          paydayDayOfMonth: 25,
        });
      expect(salProfRes.status).toBe(200);
      expect(salProfRes.body.data.expectedMonthlySalaryMinor).toBe(50_000_000);

      const walletRes = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${customerA.sessionToken}`)
        .send({
          name: 'Rent Vault',
          category: 'Rent & Housing',
          targetAmountNgn: 1200000,
          accentColor: '#2563EB',
        });
      expect(walletRes.status).toBe(201);
      const walletId = walletRes.body.data.id as string;

      const beneRes = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${customerA.sessionToken}`)
        .send({
          bankName: 'GTBank',
          bankCode: '058',
          accountNumber: '0123456789',
          accountName: 'Chidi Landlord',
          category: 'Landlord / Rent',
        });
      expect(beneRes.status).toBe(201);
      const beneficiaryId = beneRes.body.data.id as string;

      const rule1 = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${customerA.sessionToken}`)
        .send({
          name: 'Rent Auto Save',
          priority: 1,
          destinationType: 'wallet',
          walletId,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 60,
        });
      expect(rule1.status).toBe(201);

      // Exceeding 100% total active percentage is rejected with 422
      const ruleOver = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${customerA.sessionToken}`)
        .send({
          name: 'Landlord Transfer',
          priority: 2,
          destinationType: 'beneficiary',
          beneficiaryId,
          allocationMethod: 'percentage',
          allocationAmountOrPercent: 50,
        });
      expect(ruleOver.status).toBe(400);
      expect(ruleOver.body.code).toBe('SPLIT_PERCENTAGE_EXCEEDED');

      // CSV export succeeds
      const csvRes = await request(app)
        .get('/api/v1/transactions/export')
        .set('Authorization', `Bearer ${customerA.sessionToken}`);
      expect(csvRes.status).toBe(200);
      expect(csvRes.text).toContain(txRef1);

      // 9. Admin Customer Detail endpoint returns full 5-tab dataset for Customer A
      const adminDetail = await request(app)
        .get(`/api/v1/admin/customers/${customerA.profileId}`)
        .set('Authorization', `Bearer ${adminUser.sessionToken}`);
      expect(adminDetail.status).toBe(200);
      expect(adminDetail.body.data.confirmedBalanceMinor).toBe(50_000_000);
      expect(adminDetail.body.data.wallets).toHaveLength(1);
      expect(adminDetail.body.data.beneficiaries).toHaveLength(1);
      expect(adminDetail.body.data.splitRules).toHaveLength(1);

      // 10. Cross-user API isolation: Customer B cannot see Customer A's wallet, balance, or inflows
      const custBWallet = await request(app)
        .get(`/api/v1/wallets/${walletId}`)
        .set('Authorization', `Bearer ${customerB.sessionToken}`);
      expect(custBWallet.status).toBe(404);

      const custBDash = await request(app)
        .get('/api/v1/dashboard/summary')
        .set('Authorization', `Bearer ${customerB.sessionToken}`);
      expect(custBDash.status).toBe(200);
      expect(custBDash.body.data.confirmedBalanceMinor).toBe(0);
      expect(custBDash.body.data.recentTransactions).toHaveLength(0);

      // 11. Database-level PostgreSQL RLS isolation + locked salary_collection_accounts update
      await withActorDbContext(
        { profileId: customerB.profileId, role: 'customer' },
        async (tx) => {
          const stolenAccounts = await tx
            .select()
            .from(salaryCollectionAccounts)
            .where(eq(salaryCollectionAccounts.profileId, customerA.profileId));
          expect(stolenAccounts).toHaveLength(0);

          const stolenInflows = await tx
            .select()
            .from(salaryInflows)
            .where(eq(salaryInflows.profileId, customerA.profileId));
          expect(stolenInflows).toHaveLength(0);

          const stolenTx = await tx
            .select()
            .from(ledgerTransactions)
            .where(eq(ledgerTransactions.profileId, customerA.profileId));
          expect(stolenTx).toHaveLength(0);

          const stolenWallets = await tx
            .select()
            .from(wallets)
            .where(eq(wallets.profileId, customerA.profileId));
          expect(stolenWallets).toHaveLength(0);

          const stolenBenes = await tx
            .select()
            .from(beneficiaries)
            .where(eq(beneficiaries.profileId, customerA.profileId));
          expect(stolenBenes).toHaveLength(0);

          const stolenRules = await tx
            .select()
            .from(splitRules)
            .where(eq(splitRules.profileId, customerA.profileId));
          expect(stolenRules).toHaveLength(0);

          const stolenWebhooks = await tx
            .select()
            .from(paymentWebhookEvents)
            .where(eq(paymentWebhookEvents.providerEventId, eventId1));
          expect(stolenWebhooks).toHaveLength(0);
        },
      );

      // Customer A cannot directly UPDATE their own salary_collection_accounts row (locked to system_auth)
      await withActorDbContext(
        { profileId: customerA.profileId, role: 'customer' },
        async (tx) => {
          const updated = await tx
            .update(salaryCollectionAccounts)
            .set({ accountNumber: '0000000000' })
            .where(eq(salaryCollectionAccounts.profileId, customerA.profileId))
            .returning({ id: salaryCollectionAccounts.id });
          expect(updated).toHaveLength(0);
        },
      );
    });
  },
);
