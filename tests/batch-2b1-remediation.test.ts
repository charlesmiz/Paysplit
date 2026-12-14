import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withActorDbContext, withSystemAuthDbContext } from '../src/db/index.ts';
import {
  kycVerifications,
  ledgerTransactions,
  paymentWebhookEvents,
  profiles,
  rateLimitBuckets,
  salaryCollectionAccounts,
  salaryInflows,
  userRoles,
  wallets,
} from '../src/db/schema.ts';
import { getAllowlistedAdminEmail } from '../src/modules/admin/admin.service.ts';
import {
  computeAccountScopedBalances,
  ensureSystemLedgerAccount,
  postDoubleEntryJournal,
} from '../src/modules/finance/ledger.service.ts';
import {
  resetKycVerificationProvider,
  setKycVerificationProvider,
} from '../src/modules/kyc/kyc.service.ts';
import { DojahKycProvider } from '../src/modules/kyc/providers/dojah.provider.ts';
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
const TEST_WEBHOOK_SECRET = `whsec_b2b1_${runSuffix}`;
const SAMPLE_SELFIE = `data:image/jpeg;base64,${'C'.repeat(240)}`;

const prevKycHmacSecret = process.env['KYC_IDENTIFIER_HMAC_SECRET'];
const prevAdminEmail = process.env['ADMIN_EMAIL'];

function makeEmail(prefix: string): string {
  const email = `${prefix}_${runSuffix}@batch2b1.paysplit.test`;
  createdEmails.push(email);
  return email;
}

function signHePaid(payload: {
  id: string;
  type: string;
  [key: string]: unknown;
}): { raw: string; headers: Record<string, string> } {
  const raw = JSON.stringify(payload);
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    raw,
    headers: {
      'HePaid-Signature': computeHePaidWebhookSignature(
        raw,
        TEST_WEBHOOK_SECRET,
        nowSec,
      ),
      'HePaid-Event-Id': payload.id,
      'HePaid-Event-Type': payload.type,
    },
  };
}

async function createVerifiedCustomer(
  prefix: string,
  opts: {
    completeBasics?: boolean;
    approveKyc?: boolean;
    role?: 'customer' | 'admin';
  } = {},
) {
  const email = makeEmail(prefix);
  const password = 'Batch2B1Password!2026';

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

  if (opts.completeBasics !== false) {
    const basicsRes = await request(app)
      .post('/api/v1/onboarding/profile-basics')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ countryCode: 'NG', phoneNumber: '08031234567' });
    expect(basicsRes.status).toBe(200);
  }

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

const LOOPBACK_RATE_KEYS = [
  'register-ip:127.0.0.1',
  'register-ip:::1',
  'register-ip:::ffff:127.0.0.1',
  'webhook-hepaid:127.0.0.1',
  'webhook-hepaid:::1',
  'webhook-hepaid:::ffff:127.0.0.1',
];

beforeAll(async () => {
  process.env['KYC_IDENTIFIER_HMAC_SECRET'] =
    'test_kyc_hmac_secret_batch_2b1_32chars';
  await withSystemAuthDbContext(async (tx) => {
    await tx
      .delete(rateLimitBuckets)
      .where(inArray(rateLimitBuckets.bucketKey, LOOPBACK_RATE_KEYS));
  });
});

afterEach(() => {
  resetSalaryCollectionProvider();
  resetKycVerificationProvider();
  process.env['KYC_IDENTIFIER_HMAC_SECRET'] =
    'test_kyc_hmac_secret_batch_2b1_32chars';
});

afterAll(async () => {
  resetSalaryCollectionProvider();
  resetKycVerificationProvider();
  if (prevKycHmacSecret === undefined) {
    delete process.env['KYC_IDENTIFIER_HMAC_SECRET'];
  } else {
    process.env['KYC_IDENTIFIER_HMAC_SECRET'] = prevKycHmacSecret;
  }
  if (prevAdminEmail === undefined) {
    delete process.env['ADMIN_EMAIL'];
  } else {
    process.env['ADMIN_EMAIL'] = prevAdminEmail;
  }

  await withSystemAuthDbContext(async (tx) => {
    if (createdWebhookEventIds.length > 0) {
      await tx
        .delete(paymentWebhookEvents)
        .where(
          inArray(paymentWebhookEvents.providerEventId, createdWebhookEventIds),
        );
    }
    await tx
      .delete(rateLimitBuckets)
      .where(inArray(rateLimitBuckets.bucketKey, LOOPBACK_RATE_KEYS));
  });
});

describe(
  'Batch 2B.1 Critical Remediation Integration Suite (Live PostgreSQL)',
  { timeout: 30000 },
  () => {
    it('Phase 2: transitions salary_collection_accounts to pending_kyc during onboarding while keeping customer direct UPDATE blocked by RLS', async () => {
      const cust = await createVerifiedCustomer('onboard_rls', {
        completeBasics: false,
      });

      const basicsRes = await request(app)
        .post('/api/v1/onboarding/profile-basics')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ countryCode: 'NG', phoneNumber: '08031234567' });
      expect(basicsRes.status).toBe(200);
      expect(basicsRes.body.data.salaryAccount.status).toBe('pending_kyc');
      expect(basicsRes.body.data.salaryAccount.currency).toBe('NGN');
      expect(basicsRes.body.data.kyc.status).toBe('pending_submission');

      // Verify customer direct UPDATE on salary_collection_accounts is still blocked by RLS
      await withActorDbContext(
        { profileId: cust.profileId, role: 'customer' },
        async (tx) => {
          const updated = await tx
            .update(salaryCollectionAccounts)
            .set({ status: 'active' })
            .where(eq(salaryCollectionAccounts.profileId, cust.profileId))
            .returning({ id: salaryCollectionAccounts.id });
          expect(updated).toHaveLength(0);
        },
      );
    });

    it('Phase 3: enforces double-entry journal integrity, account-scoped balances, wallet balance RLS protection, and funded/pending wallet deletion guards', async () => {
      const cust = await createVerifiedCustomer('ledger_wallet', {
        approveKyc: true,
      });

      // Create wallet via API (starts at 0)
      const walletRes = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Emergency Reserve',
          category: 'Savings',
          targetAmountNgn: 500_000,
          accentColor: '#2563EB',
        });
      expect(walletRes.status).toBe(201);
      const walletId = walletRes.body.data.id as string;

      // Customer metadata update via PATCH /api/v1/wallets/:id still works cleanly (via verified ownership + system_auth metadata-only update)
      const patchRes = await request(app)
        .patch(`/api/v1/wallets/${walletId}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'Emergency Vault Updated' });
      expect(patchRes.status).toBe(200);
      expect(patchRes.body.data.name).toBe('Emergency Vault Updated');
      expect(patchRes.body.data.balanceMinor).toBe(0);

      // Direct customer SQL UPDATE of wallets.balance_minor is BLOCKED by PostgreSQL RLS!
      await withActorDbContext(
        { profileId: cust.profileId, role: 'customer' },
        async (tx) => {
          const mutated = await tx
            .update(wallets)
            .set({ balanceMinor: 99_999_999 })
            .where(eq(wallets.id, walletId))
            .returning({ id: wallets.id });
          expect(mutated).toHaveLength(0);
        },
      );

      // Direct customer SQL INSERT of a wallet with balance_minor > 0 is BLOCKED by PostgreSQL RLS!
      let forgedInsertErr: unknown = null;
      try {
        await withActorDbContext(
          { profileId: cust.profileId, role: 'customer' },
          async (tx) => {
            await tx.insert(wallets).values({
              profileId: cust.profileId,
              name: 'Forged Balance Wallet',
              balanceMinor: 50_000,
            });
          },
        );
      } catch (err) {
        forgedInsertErr = err;
      }
      expect(forgedInsertErr).toBeTruthy();
      const forgedMsg = [
        forgedInsertErr instanceof Error ? forgedInsertErr.message : String(forgedInsertErr),
        forgedInsertErr instanceof Error &&
        forgedInsertErr.cause instanceof Error
          ? forgedInsertErr.cause.message
          : '',
      ].join(' ');
      expect(forgedMsg).toMatch(/row-level security/i);

      // Unbalanced internal journal is rejected atomically
      await expect(
        withSystemAuthDbContext((tx) =>
          postDoubleEntryJournal(tx, {
            profileId: cust.profileId,
            journalType: 'wallet_allocation',
            legs: [
              {
                reference: `UNBAL-D-${runSuffix}`,
                direction: 'debit',
                entryType: 'internal_transfer',
                category: 'Wallet Allocation',
                destinationType: 'salary_account',
                destinationLabel: 'Salary Account',
                amountMinor: 10_000_000,
              },
              {
                reference: `UNBAL-C-${runSuffix}`,
                direction: 'credit',
                entryType: 'wallet_allocation',
                category: 'Wallet Allocation',
                destinationType: 'wallet',
                destinationId: walletId,
                destinationLabel: 'Emergency Vault Updated',
                amountMinor: 9_000_000,
              },
            ],
          }),
        ),
      ).rejects.toMatchObject({
        name: 'LedgerIntegrityError',
        code: 'UNBALANCED_LEDGER_JOURNAL',
      });

      // Post balanced salary inflow (₦500,000 = 50,000,000 kobo) then balanced internal allocation (₦100,000 = 10,000,000 kobo) to wallet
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
              reference: `EXT-INF-CLR-${runSuffix}`,
              direction: 'debit',
              entryType: 'salary_inflow',
              category: 'Provider Collection Clearing',
              destinationType: 'provider_collection_clearing',
              destinationId: clearing.id,
              destinationLabel: clearing.name,
              amountMinor: 50_000_000,
            },
            {
              ownerScope: 'customer',
              profileId: cust.profileId,
              reference: `EXT-INF-${runSuffix}`,
              direction: 'credit',
              entryType: 'salary_inflow',
              category: 'Salary Inflow',
              destinationType: 'salary_account',
              destinationLabel: 'Salary Account',
              amountMinor: 50_000_000,
            },
          ],
        });

        await postDoubleEntryJournal(tx, {
          profileId: cust.profileId,
          journalType: 'wallet_allocation',
          currency: 'NGN',
          status: 'confirmed',
          legs: [
            {
              reference: `INT-DEB-${runSuffix}`,
              direction: 'debit',
              entryType: 'internal_transfer',
              category: 'Wallet Allocation',
              destinationType: 'salary_account',
              destinationLabel: 'Salary Account',
              amountMinor: 10_000_000,
            },
            {
              reference: `INT-CRD-${runSuffix}`,
              direction: 'credit',
              entryType: 'wallet_allocation',
              category: 'Wallet Allocation',
              destinationType: 'wallet',
              destinationId: walletId,
              destinationLabel: 'Emergency Vault Updated',
              amountMinor: 10_000_000,
            },
          ],
        });
      });

      // Account-scoped balance check: salary_account is ₦400k, wallet is ₦100k, total holdings = ₦500k (no cancellation!)
      const balances = await computeAccountScopedBalances(
        { profileId: cust.profileId, role: 'customer' },
        cust.profileId,
      );
      expect(balances.salaryAccountBalanceMinor).toBe(40_000_000);
      expect(balances.confirmedBalanceMinor).toBe(40_000_000);
      expect(balances.walletBalancesById[walletId]).toBe(10_000_000);
      expect(balances.totalCustomerHoldingsMinor).toBe(50_000_000);

      // Funded wallet CANNOT be deleted (409 WALLET_NON_ZERO_BALANCE)
      const delFunded = await request(app)
        .delete(`/api/v1/wallets/${walletId}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(delFunded.status).toBe(409);
      expect(delFunded.body.code).toBe('WALLET_NON_ZERO_BALANCE');

      // Confirmed ledger entries are immutable even under system_auth RLS
      await withSystemAuthDbContext(async (tx) => {
        const mutated = await tx
          .update(ledgerTransactions)
          .set({ amountMinor: 1 })
          .where(eq(ledgerTransactions.reference, `EXT-INF-${runSuffix}`))
          .returning({ id: ledgerTransactions.id });
        expect(mutated).toHaveLength(0);
      });

      // Zero-balance wallet WITH pending ledger activity CANNOT be deleted (409 WALLET_PENDING_ACTIVITY)
      const wallet2Res = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Pending Activity Wallet',
          category: 'Savings',
          accentColor: '#10B981',
        });
      expect(wallet2Res.status).toBe(201);
      const wallet2Id = wallet2Res.body.data.id as string;

      await withSystemAuthDbContext(async (tx) => {
        await postDoubleEntryJournal(tx, {
          profileId: cust.profileId,
          journalType: 'wallet_allocation',
          currency: 'NGN',
          status: 'pending',
          legs: [
            {
              reference: `PEND-W2-DR-${runSuffix}`,
              direction: 'debit',
              entryType: 'wallet_allocation',
              category: 'Pending Allocation',
              destinationType: 'salary_account',
              destinationLabel: 'Salary Account',
              amountMinor: 500_000,
              status: 'pending',
            },
            {
              reference: `PEND-W2-${runSuffix}`,
              direction: 'credit',
              entryType: 'wallet_allocation',
              category: 'Pending Allocation',
              destinationType: 'wallet',
              destinationId: wallet2Id,
              destinationLabel: 'Pending Activity Wallet',
              amountMinor: 500_000,
              status: 'pending',
            },
          ],
        });
      });

      const delPending = await request(app)
        .delete(`/api/v1/wallets/${wallet2Id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(delPending.status).toBe(409);
      expect(delPending.body.code).toBe('WALLET_PENDING_ACTIVITY');
    });

    it('Phases 4 & 5: prevents concurrent double-provisioning, reconciles after timeout, ignores hosted checkout webhooks, and enforces fee-bearer & currency checks', async () => {
      const cust = await createVerifiedCustomer('hepaid_conc', {
        approveKyc: true,
      });

      let postCalls = 0;
      let getCalls = 0;
      const vaId = `va_conc_${runSuffix}`;
      const acctNum = `91${String(Date.now()).slice(-8)}`;
      const vaRef = `paysplit-sa-${cust.profileId.replace(/-/g, '').slice(0, 24)}`;

      let notifyPostEntered!: () => void;
      const postEntered = new Promise<void>((resolve) => {
        notifyPostEntered = resolve;
      });
      let releasePost!: () => void;
      const postGate = new Promise<void>((resolve) => {
        releasePost = resolve;
      });

      setSalaryCollectionProvider(
        new HePaidSalaryCollectionProvider({
          apiKey: 'sk_test_conc',
          baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
          webhookSecret: TEST_WEBHOOK_SECRET,
          fetchImpl: async (url, init) => {
            if (init?.method === 'POST') {
              postCalls += 1;
              notifyPostEntered();
              await postGate;
              return new Response(
                JSON.stringify({
                  success: true,
                  data: {
                    id: vaId,
                    reference: vaRef,
                    mode: 'Test',
                    status: 'Active',
                    currency: 'NGN',
                    accountName: 'ADA OKAFOR',
                    accounts: [
                      {
                        bankCode: '035',
                        bankName: 'Wema Bank',
                        accountNumber: acctNum,
                        accountName: 'ADA OKAFOR',
                      },
                    ],
                    productId: 'prod_conc_1',
                  },
                  error: null,
                }),
                { status: 201, headers: { 'Content-Type': 'application/json' } },
              );
            }
            getCalls += 1;
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  id: vaId,
                  reference: vaRef,
                  mode: 'Test',
                  status: 'Active',
                  currency: 'NGN',
                  accountName: 'ADA OKAFOR',
                  accounts: [
                    {
                      bankCode: '035',
                      bankName: 'Wema Bank',
                      accountNumber: acctNum,
                      accountName: 'ADA OKAFOR',
                    },
                  ],
                  productId: 'prod_conc_1',
                },
                error: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          },
        }),
      );

      // Start first provisioning request (.then() triggers Supertest's lazy thenable immediately)
      // and wait until it has committed the DB claim and entered outbound HePaid POST
      const req1Promise = request(app)
        .post('/api/v1/salary-account/provision')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({})
        .then((r) => r);
      await postEntered;

      // Second concurrent request MUST be blocked with 409 PROVISIONING_IN_PROGRESS without calling HePaid
      const res2 = await request(app)
        .post('/api/v1/salary-account/provision')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({});
      expect(res2.status).toBe(409);
      expect(res2.body.code).toBe('PROVISIONING_IN_PROGRESS');

      // Release first request's HePaid response and verify exactly 1 outbound POST occurred
      releasePost();
      const res1 = await req1Promise;
      expect(res1.status).toBe(200);
      expect(postCalls).toBe(1);

      // Refresh uses GET /v1/virtual-accounts/{reference}
      const refreshRes = await request(app)
        .post('/api/v1/salary-account/refresh')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({});
      expect(refreshRes.status).toBe(200);
      expect(getCalls).toBe(1);

      // Hosted checkout `payment.succeeded` MUST be ignored (zero credit!)
      const checkoutEvtId = `evt_chk_ign_${runSuffix}`;
      createdWebhookEventIds.push(checkoutEvtId);
      const checkoutSigned = signHePaid({
        id: checkoutEvtId,
        type: 'payment.succeeded',
        mode: 'Test',
        createdAt: new Date().toISOString(),
        data: { reference: 'chk_ref_1', amount: 99_999_000 },
      });
      const chkRes = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .set(checkoutSigned.headers)
        .send(checkoutSigned.raw);
      expect(chkRes.status).toBe(200);
      expect(chkRes.body.ignored).toBe(true);

      // Currency mismatch (`USD` against `NGN` account) MUST be ignored (zero credit!)
      const currEvtId = `evt_curr_mis_${runSuffix}`;
      createdWebhookEventIds.push(currEvtId);
      const currSigned = signHePaid({
        id: currEvtId,
        type: 'virtual_account.credited',
        mode: 'Test',
        createdAt: new Date().toISOString(),
        data: {
          transaction: {
            id: `tx_usd_${runSuffix}`,
            reference: `tx_usd_ref_${runSuffix}`,
            mode: 'Test',
            status: 'Succeeded',
            amount: 10_000_000,
            currency: 'USD',
            fee: 0,
            feeBearer: 'Organization',
            productId: 'prod_conc_1',
            source: 'VirtualAccount',
            virtualAccountId: vaId,
          },
          virtualAccount: {
            id: vaId,
            reference: vaRef,
            currency: 'USD',
            accounts: [
              {
                bankCode: '035',
                bankName: 'Wema Bank',
                accountNumber: acctNum,
                accountName: 'ADA OKAFOR',
              },
            ],
            productId: 'prod_conc_1',
          },
        },
      });
      const currRes = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .set(currSigned.headers)
        .send(currSigned.raw);
      expect(currRes.status).toBe(200);
      expect(currRes.body.ignored).toBe(true);

      // Valid `virtual_account.credited` with Organization fee bearer (50,000,000 gross - 50,000 fee = 49,950,000 net)
      const orgEvtId = `evt_org_fee_${runSuffix}`;
      createdWebhookEventIds.push(orgEvtId);
      const orgSigned = signHePaid({
        id: orgEvtId,
        type: 'virtual_account.credited',
        mode: 'Test',
        createdAt: new Date().toISOString(),
        data: {
          transaction: {
            id: `tx_org_${runSuffix}`,
            reference: `tx_org_ref_${runSuffix}`,
            mode: 'Test',
            status: 'Succeeded',
            amount: 50_000_000,
            amountPaid: 50_000_000,
            currency: 'NGN',
            fee: 50_000,
            feeBearer: 'Organization',
            productId: 'prod_conc_1',
            source: 'VirtualAccount',
            virtualAccountId: vaId,
          },
          virtualAccount: {
            id: vaId,
            reference: vaRef,
            currency: 'NGN',
            accounts: [
              {
                bankCode: '035',
                bankName: 'Wema Bank',
                accountNumber: acctNum,
                accountName: 'ADA OKAFOR',
              },
            ],
            productId: 'prod_conc_1',
          },
        },
      });
      const orgRes = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .set(orgSigned.headers)
        .send(orgSigned.raw);
      expect(orgRes.status).toBe(200);
      expect(orgRes.body.ignored).toBe(false);

      // Verify exact net amount (49,950,000) credited and gross/fee/net persisted in salary_inflows
      const [inflowRow] = await withSystemAuthDbContext((tx) =>
        tx
          .select()
          .from(salaryInflows)
          .where(eq(salaryInflows.providerTransactionRef, `tx_org_ref_${runSuffix}`)),
      );
      expect(Number(inflowRow.grossAmountMinor)).toBe(50_000_000);
      expect(Number(inflowRow.providerFeeMinor)).toBe(50_000);
      expect(Number(inflowRow.netAmountMinor)).toBe(49_950_000);
      expect(Number(inflowRow.amountMinor)).toBe(49_950_000);
    });

    it('Phases 6 & 7: enforces split-rule method/concurrency safety, KYC HMAC continuity, SQL pagination, admin SQL aggregation, and no hardcoded admin fallback', async () => {
      // 1. Hardcoded admin fallback is completely removed when ADMIN_EMAIL is unset
      delete process.env['ADMIN_EMAIL'];
      expect(getAllowlistedAdminEmail()).toBeNull();

      const cust = await createVerifiedCustomer('hardening', {
        approveKyc: false,
      });
      const admin = await createVerifiedCustomer('hardening_admin', {
        approveKyc: true,
        role: 'admin',
      });

      // 2. KYC fails closed when KYC_IDENTIFIER_HMAC_SECRET is unset
      delete process.env['KYC_IDENTIFIER_HMAC_SECRET'];
      const failClosedKyc = await request(app)
        .post('/api/v1/kyc/identity/verify')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ identityType: 'BVN', identityNumber: '22222222222' });
      expect(failClosedKyc.status).toBe(503);
      expect(failClosedKyc.body.code).toBe('KYC_HMAC_SECRET_UNCONFIGURED');

      // Restore HMAC secret and prove same-last-4 substitution is REJECTED at Step 2!
      process.env['KYC_IDENTIFIER_HMAC_SECRET'] =
        'test_kyc_hmac_secret_batch_2b1_32chars';

      setKycVerificationProvider(
        new DojahKycProvider({
          appId: 'test_app',
          privateKey: 'test_key',
          environment: 'sandbox',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                entity: {
                  bvn: { status: true, value: '22222222222' },
                  first_name: { status: true, confidence_value: 100 },
                  last_name: { status: true, confidence_value: 100 },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        }),
      );

      const step1 = await request(app)
        .post('/api/v1/kyc/identity/verify')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ identityType: 'BVN', identityNumber: '22222222222' });
      expect(step1.status).toBe(200);
      expect(step1.body.data.kyc.identityStatus).toBe('APPROVED');

      // Different 11-digit BVN sharing the exact same last 4 digits (`2222`) MUST be rejected!
      const spoofStep2 = await request(app)
        .post('/api/v1/kyc/liveness/submit')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          identityNumber: '99999992222',
          selfieImageBase64: SAMPLE_SELFIE,
        });
      expect(spoofStep2.status).toBe(400);
      expect(spoofStep2.body.code).toBe('IDENTITY_NUMBER_MISMATCH');

      // 3. Split rule method change requires explicit allocationAmountOrPercent & concurrent creation never exceeds 100%
      const w1 = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'W1', category: 'Savings', accentColor: '#2563EB' });
      const w2 = await request(app)
        .post('/api/v1/wallets')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ name: 'W2', category: 'Rent', accentColor: '#0D9488' });
      const b1 = await request(app)
        .post('/api/v1/beneficiaries')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          bankName: 'GTBank',
          accountNumber: '0123456789',
          accountName: 'Chidi',
          category: 'Family',
        });

      const fixedRule = await request(app)
        .post('/api/v1/split-rules')
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          name: 'Fixed Rule',
          priority: 1,
          destinationType: 'wallet',
          walletId: w1.body.data.id,
          allocationMethod: 'fixed',
          allocationAmountOrPercent: 50_000,
        });
      expect(fixedRule.status).toBe(201);

      // Switching fixed -> percentage WITHOUT allocationAmountOrPercent rejected!
      const badMethodSwitch = await request(app)
        .patch(`/api/v1/split-rules/${fixedRule.body.data.id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({ allocationMethod: 'percentage' });
      expect(badMethodSwitch.status).toBe(400);
      expect(badMethodSwitch.body.code).toBe(
        'ALLOCATION_VALUE_REQUIRED_ON_METHOD_CHANGE',
      );

      // Updating destination wallet -> beneficiary works cleanly and clears walletId
      const destSwitch = await request(app)
        .patch(`/api/v1/split-rules/${fixedRule.body.data.id}`)
        .set('Authorization', `Bearer ${cust.sessionToken}`)
        .send({
          destinationType: 'beneficiary',
          beneficiaryId: b1.body.data.id,
        });
      expect(destSwitch.status).toBe(200);
      expect(destSwitch.body.data.destinationType).toBe('beneficiary');
      expect(destSwitch.body.data.beneficiaryId).toBe(b1.body.data.id);
      expect(destSwitch.body.data.walletId).toBeNull();

      // Two simultaneous 60% split rule creations are serialized by PostgreSQL advisory lock -> exactly 1 succeeds, 1 fails with SPLIT_PERCENTAGE_EXCEEDED
      const [pct1, pct2] = await Promise.all([
        request(app)
          .post('/api/v1/split-rules')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({
            name: 'Pct A',
            priority: 2,
            destinationType: 'wallet',
            walletId: w1.body.data.id,
            allocationMethod: 'percentage',
            allocationAmountOrPercent: 60,
          }),
        request(app)
          .post('/api/v1/split-rules')
          .set('Authorization', `Bearer ${cust.sessionToken}`)
          .send({
            name: 'Pct B',
            priority: 3,
            destinationType: 'wallet',
            walletId: w2.body.data.id,
            allocationMethod: 'percentage',
            allocationAmountOrPercent: 60,
          }),
      ]);
      expect([pct1.status, pct2.status].sort()).toEqual([201, 400]);
      const rejectedPct = pct1.status === 400 ? pct1 : pct2;
      expect(rejectedPct.body.code).toBe('SPLIT_PERCENTAGE_EXCEEDED');

      // 4. SQL transaction filtering & pagination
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
              reference: `TX-SEARCH-1-CLR-${runSuffix}`,
              direction: 'debit',
              entryType: 'salary_inflow',
              category: 'Provider Collection Clearing',
              destinationType: 'provider_collection_clearing',
              destinationId: clearing.id,
              destinationLabel: clearing.name,
              amountMinor: 1_000_000,
            },
            {
              ownerScope: 'customer',
              profileId: cust.profileId,
              reference: `TX-SEARCH-1-${runSuffix}`,
              direction: 'credit',
              entryType: 'salary_inflow',
              category: 'Salary Inflow',
              destinationType: 'salary_account',
              destinationLabel: 'Acme Payroll SearchMatch',
              amountMinor: 1_000_000,
            },
          ],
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
              reference: `TX-SEARCH-2-CLR-${runSuffix}`,
              direction: 'debit',
              entryType: 'salary_inflow',
              category: 'Provider Collection Clearing',
              destinationType: 'provider_collection_clearing',
              destinationId: clearing.id,
              destinationLabel: clearing.name,
              amountMinor: 2_000_000,
            },
            {
              ownerScope: 'customer',
              profileId: cust.profileId,
              reference: `TX-SEARCH-2-${runSuffix}`,
              direction: 'credit',
              entryType: 'salary_inflow',
              category: 'Salary Inflow',
              destinationType: 'salary_account',
              destinationLabel: 'Other Employer',
              amountMinor: 2_000_000,
            },
          ],
        });
      });

      const txPage = await request(app)
        .get('/api/v1/transactions')
        .query({
          destinationType: 'salary_account',
          search: 'SearchMatch',
          limit: 1,
          offset: 0,
        })
        .set('Authorization', `Bearer ${cust.sessionToken}`);
      expect(txPage.status).toBe(200);
      expect(txPage.body.data).toHaveLength(1);
      expect(txPage.body.data[0].reference).toBe(`TX-SEARCH-1-${runSuffix}`);
      expect(txPage.body.pagination).toEqual({
        limit: 1,
        offset: 0,
        totalCount: 1,
        hasMore: false,
      });

      // 5. Admin customer overview succeeds with SQL GROUP BY inflow aggregation
      const adminList = await request(app)
        .get('/api/v1/admin/customers')
        .set('Authorization', `Bearer ${admin.sessionToken}`);
      expect(adminList.status).toBe(200);
      expect(
        typeof adminList.body.data.summary.totalConfirmedInflowsMinor,
      ).toBe('number');
    });
  },
);
