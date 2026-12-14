import 'dotenv/config';
import { eq, inArray, like } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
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
} from '../src/db/schema.ts';
import {
  computeHePaidWebhookSignature,
  HePaidSalaryCollectionProvider,
} from '../src/modules/salary-accounts/providers/hepaid.provider.ts';
import {
  reconcileAllActiveSalaryAccountsForScheduler,
  reconcileSalaryAccountForCustomer,
} from '../src/modules/salary-accounts/reconciliation.service.ts';
import {
  resetSalaryCollectionProvider,
  setSalaryCollectionProvider,
} from '../src/modules/salary-accounts/salary-provider.registry.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const TEST_WEBHOOK_SECRET = 'whsec_hepaid_reconcile_integration_secret';
const TEST_PRODUCT_ID = 'prod_reconcile_test_001';

const createdProfileIds: string[] = [];
const createdWebhookEventIds: string[] = [];

async function registerVerifiedCustomerWithActiveAccount(
  label: string,
  accountOverride?: {
    reference?: string;
    providerAccountId?: string;
    accountNumber?: string;
    currency?: string;
  },
) {
  const email = `${label}_${runSuffix}@reconcile.paysplit.test`;
  const password = 'ValidPassword!99';

  const regRes = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'Chidi',
      lastName: 'Eze',
      email,
      password,
      confirmPassword: password,
    });
  expect(regRes.status).toBe(201);
  const profileId = regRes.body.data.profile.id as string;
  const sessionToken = regRes.body.sessionToken as string;
  createdProfileIds.push(profileId);

  const previewPath = regRes.body.previewVerificationPath as string;
  const token = new URL(`http://localhost${previewPath}`).searchParams.get(
    'token',
  )!;
  const verifyRes = await request(app)
    .post('/api/v1/auth/verify-email')
    .set('X-Requested-With', 'PaySplitClient')
    .send({ token });
  expect(verifyRes.status).toBe(200);

  const providerReference =
    accountOverride?.reference ?? `paysplit-sa-${label}-${runSuffix}`;
  const providerAccountId =
    accountOverride?.providerAccountId ?? `va_${label}_${runSuffix}`;
  const accountNumber =
    accountOverride?.accountNumber ??
    `9${String(Math.floor(100_000_000 + Math.random() * 899_999_999))}`;
  const currency = accountOverride?.currency ?? 'NGN';

  await withSystemAuthDbContext(async (tx) => {
    const now = new Date();
    await tx
      .update(profiles)
      .set({
        countryCode: 'NG',
        phoneNumber: '+2348031234567',
        accountStatus: 'active',
        updatedAt: now,
      })
      .where(eq(profiles.id, profileId));

    await tx
      .update(kycVerifications)
      .set({
        status: 'approved',
        overallStatus: 'APPROVED',
        identityStatus: 'APPROVED',
        livenessStatus: 'APPROVED',
        faceMatchStatus: 'APPROVED',
        tier: 'tier_1',
        updatedAt: now,
      })
      .where(eq(kycVerifications.profileId, profileId));

    await tx
      .insert(salaryCollectionAccounts)
      .values({
        profileId,
        accountPurpose: 'salary_collection',
        status: 'active',
        currency,
        providerName: 'hepaid',
        providerReference,
        providerAccountId,
        providerProductId: TEST_PRODUCT_ID,
        providerMode: 'Test',
        accountNumber,
        accountName: 'CHIDI EZE - PAYSPLIT',
        bankName: 'Wema Bank',
        bankCode: '035',
        providerAccountsJson: [
          {
            bankCode: '035',
            bankName: 'Wema Bank',
            accountNumber,
            accountName: 'CHIDI EZE - PAYSPLIT',
          },
        ],
        provisionedAt: now,
        lastSyncedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: salaryCollectionAccounts.profileId,
        set: {
          status: 'active',
          currency,
          providerName: 'hepaid',
          providerReference,
          providerAccountId,
          providerProductId: TEST_PRODUCT_ID,
          providerMode: 'Test',
          accountNumber,
          accountName: 'CHIDI EZE - PAYSPLIT',
          bankName: 'Wema Bank',
          bankCode: '035',
          provisionedAt: now,
          lastSyncedAt: now,
          updatedAt: now,
        },
      });
  });

  return {
    profileId,
    sessionToken,
    email,
    providerReference,
    providerAccountId,
    accountNumber,
  };
}

function makeProductResponse() {
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        productId: TEST_PRODUCT_ID,
        productName: 'PaySplit Salary Test',
        organizationId: 'org_test_01',
        organizationName: 'PaySplit',
        mode: 'Test',
        keyKind: 'Secret',
      },
      error: null,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function signWebhook(payload: Record<string, unknown>, secret = TEST_WEBHOOK_SECRET) {
  const raw = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const sig = computeHePaidWebhookSignature(Buffer.from(raw, 'utf8'), secret, ts);
  return {
    raw,
    headers: {
      'HePaid-Signature': sig,
      'HePaid-Event-Id': String(payload['id']),
      'HePaid-Event-Type': String(payload['type']),
    },
  };
}

afterEach(() => {
  resetSalaryCollectionProvider();
});

afterAll(async () => {
  resetSalaryCollectionProvider();
  await withSystemAuthDbContext(async (tx) => {
    if (createdProfileIds.length > 0) {
      await tx
        .delete(paymentWebhookEvents)
        .where(inArray(paymentWebhookEvents.profileId, createdProfileIds));
    }
    if (createdWebhookEventIds.length > 0) {
      await tx
        .delete(paymentWebhookEvents)
        .where(
          inArray(paymentWebhookEvents.providerEventId, createdWebhookEventIds),
        );
    }
    await tx
      .delete(rateLimitBuckets)
      .where(like(rateLimitBuckets.bucketKey, 'reconcile-%'));
    await tx
      .delete(rateLimitBuckets)
      .where(like(rateLimitBuckets.bucketKey, 'recon-lock:%'));
  });
});

describe('HePaid Polling Reconciliation PostgreSQL Integration (Mocked HePaid HTTP — Separated from Live Sandbox)', () => {
  it('reconciles multi-page incoming credits without HEPAID_WEBHOOK_SECRET, skips pending/failed items, deduplicates repeated polls, and converges with signed webhooks', async () => {
    const cust = await registerVerifiedCustomerWithActiveAccount('poll_multi');

    const txRefPage1 = `hp_poll_p1_${runSuffix}`;
    const txRefPage2 = `hp_poll_p2_${runSuffix}`;
    const txRefWebhookFirst = `hp_wh_first_${runSuffix}`;
    const pageCalls: number[] = [];

    // Configure provider WITHOUT HEPAID_WEBHOOK_SECRET for polling phase
    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'sk_test_reconcile_only',
        baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
        webhookSecret: '',
        environment: 'sandbox',
        maxRetries: 1,
        retryDelayMs: 5,
        fetchImpl: async (url) => {
          const urlStr = String(url);
          if (urlStr.endsWith('/v1/product')) {
            return makeProductResponse();
          }

          const parsed = new URL(urlStr);
          const page = Number(parsed.searchParams.get('page') ?? '1');
          pageCalls.push(page);

          if (page === 1) {
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  items: [
                    // Valid Succeeded VirtualAccount credit (Organization feeBearer: 20,000,000 - 20,000 = 19,980,000)
                    {
                      id: `tx_id_p1_${runSuffix}`,
                      reference: txRefPage1,
                      status: 'Succeeded',
                      source: 'VirtualAccount',
                      mode: 'Test',
                      productId: TEST_PRODUCT_ID,
                      virtualAccountId: cust.providerAccountId,
                      virtualAccountReference: cust.providerReference,
                      amount: 20_000_000,
                      amountPaid: 20_000_000,
                      fee: 20_000,
                      feeBearer: 'Organization',
                      currency: 'NGN',
                      paidAt: '2026-07-01T08:00:00.000Z',
                      sender: {
                        accountName: 'Acme Payroll Ltd',
                        accountNumber: '0123456789',
                        bankCode: '058',
                        sessionId: 'sess_p1',
                      },
                    },
                    // Pending transaction MUST NOT be credited
                    {
                      id: `tx_id_pend_${runSuffix}`,
                      reference: `hp_pend_${runSuffix}`,
                      status: 'Pending',
                      source: 'VirtualAccount',
                      mode: 'Test',
                      productId: TEST_PRODUCT_ID,
                      virtualAccountId: cust.providerAccountId,
                      virtualAccountReference: cust.providerReference,
                      amount: 99_000_000,
                      fee: 0,
                      feeBearer: 'Organization',
                      currency: 'NGN',
                    },
                  ],
                  page: 1,
                  pageSize: 2,
                  totalCount: 4,
                  totalPages: 2,
                  hasNextPage: true,
                },
                error: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }

          return new Response(
            JSON.stringify({
              success: true,
              data: {
                items: [
                  // Valid Succeeded VirtualAccount credit (Customer feeBearer: amount 15,000,000, paid 15,015,000, fee 15,000 -> net 15,000,000)
                  {
                    id: `tx_id_p2_${runSuffix}`,
                    reference: txRefPage2,
                    status: 'Succeeded',
                    source: 'VirtualAccount',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    virtualAccountId: cust.providerAccountId,
                    virtualAccountReference: cust.providerReference,
                    amount: 15_000_000,
                    amountPaid: 15_015_000,
                    fee: 15_000,
                    feeBearer: 'Customer',
                    currency: 'NGN',
                    paidAt: '2026-07-02T08:00:00.000Z',
                  },
                  // Failed transaction MUST NOT be credited
                  {
                    id: `tx_id_fail_${runSuffix}`,
                    reference: `hp_fail_${runSuffix}`,
                    status: 'Failed',
                    source: 'VirtualAccount',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    virtualAccountId: cust.providerAccountId,
                    virtualAccountReference: cust.providerReference,
                    amount: 5_000_000,
                    fee: 0,
                    feeBearer: 'Organization',
                    currency: 'NGN',
                  },
                ],
                page: 2,
                pageSize: 2,
                totalCount: 4,
                totalPages: 2,
                hasNextPage: false,
              },
              error: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      }),
    );

    // 1. Webhook MUST fail closed when HEPAID_WEBHOOK_SECRET is unset
    const unconfiguredWh = signWebhook({
      id: `evt_unconf_${runSuffix}`,
      type: 'virtual_account.credited',
      mode: 'Test',
      data: {},
    });
    const whUnconfRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set(unconfiguredWh.headers)
      .send(unconfiguredWh.raw);
    expect(whUnconfRes.status).toBe(503);
    expect(whUnconfRes.body.code).toBe('WEBHOOK_SECRET_UNCONFIGURED');

    // 2. Customer refresh reconciliation succeeds across both pages without HEPAID_WEBHOOK_SECRET
    const firstPoll = await request(app)
      .post('/api/v1/salary-account/reconcile')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});

    expect(firstPoll.status).toBe(200);
    expect(pageCalls).toEqual([1, 2]);
    expect(firstPoll.body.data.reconciliation).toMatchObject({
      status: 'completed',
      pagesFetched: 2,
      transactionsScanned: 4,
      newlyCreditedCount: 2,
      newlyCreditedNetMinor: 34_980_000, // 19,980,000 + 15,000,000
      alreadyRecordedCount: 0,
      pendingSkippedCount: 1,
      nonCreditIgnoredCount: 1,
      anomalyCount: 0,
    });
    expect(firstPoll.body.data.salaryAccountStatus.confirmedBalanceMinor).toBe(
      34_980_000,
    );

    // 3. Duplicate polling run records ZERO additional inflows or ledger credits
    const secondPoll = await request(app)
      .post('/api/v1/salary-account/reconcile')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});

    expect(secondPoll.status).toBe(200);
    expect(secondPoll.body.data.reconciliation).toMatchObject({
      newlyCreditedCount: 0,
      newlyCreditedNetMinor: 0,
      alreadyRecordedCount: 2,
      pendingSkippedCount: 1,
      nonCreditIgnoredCount: 1,
    });
    expect(secondPoll.body.data.salaryAccountStatus.confirmedBalanceMinor).toBe(
      34_980_000,
    );

    // 4. Now configure signed webhook secret & verify polling + webhook convergence in BOTH directions
    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'sk_test_reconcile_only',
        baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
        webhookSecret: TEST_WEBHOOK_SECRET,
        environment: 'sandbox',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/v1/product')) {
            return makeProductResponse();
          }
          // Polling now ALSO returns txRefWebhookFirst
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                items: [
                  {
                    id: `tx_id_wh_first_${runSuffix}`,
                    reference: txRefWebhookFirst,
                    status: 'Succeeded',
                    source: 'VirtualAccount',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    virtualAccountId: cust.providerAccountId,
                    virtualAccountReference: cust.providerReference,
                    amount: 10_000_000,
                    amountPaid: 10_000_000,
                    fee: 0,
                    feeBearer: 'Organization',
                    currency: 'NGN',
                    paidAt: '2026-07-03T08:00:00.000Z',
                  },
                ],
                page: 1,
                pageSize: 50,
                totalCount: 1,
                totalPages: 1,
                hasNextPage: false,
              },
              error: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      }),
    );

    // 4a. Signed webhook arrives for txRefPage1 (ALREADY recorded via polling) -> duplicate, zero double credit!
    const whDupEventId = `evt_dup_after_poll_${runSuffix}`;
    createdWebhookEventIds.push(whDupEventId);
    const whDupSigned = signWebhook({
      id: whDupEventId,
      type: 'virtual_account.credited',
      mode: 'Test',
      createdAt: new Date().toISOString(),
      data: {
        transaction: {
          id: `tx_id_p1_${runSuffix}`,
          reference: txRefPage1,
          status: 'Succeeded',
          source: 'VirtualAccount',
          mode: 'Test',
          productId: TEST_PRODUCT_ID,
          virtualAccountId: cust.providerAccountId,
          amount: 20_000_000,
          amountPaid: 20_000_000,
          fee: 20_000,
          feeBearer: 'Organization',
          currency: 'NGN',
        },
        virtualAccount: {
          id: cust.providerAccountId,
          reference: cust.providerReference,
          currency: 'NGN',
          accounts: [
            {
              bankCode: '035',
              bankName: 'Wema Bank',
              accountNumber: cust.accountNumber,
              accountName: 'CHIDI EZE - PAYSPLIT',
            },
          ],
          productId: TEST_PRODUCT_ID,
        },
      },
    });
    const whDupRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set(whDupSigned.headers)
      .send(whDupSigned.raw);
    expect(whDupRes.status).toBe(200);
    expect(whDupRes.body.duplicate).toBe(true);

    // 4b. Signed webhook arrives FIRST for txRefWebhookFirst (+10,000,000), THEN polling sees it -> recorded ONCE!
    const whFirstEventId = `evt_wh_first_${runSuffix}`;
    createdWebhookEventIds.push(whFirstEventId);
    const whFirstSigned = signWebhook({
      id: whFirstEventId,
      type: 'virtual_account.credited',
      mode: 'Test',
      createdAt: new Date().toISOString(),
      data: {
        transaction: {
          id: `tx_id_wh_first_${runSuffix}`,
          reference: txRefWebhookFirst,
          status: 'Succeeded',
          source: 'VirtualAccount',
          mode: 'Test',
          productId: TEST_PRODUCT_ID,
          virtualAccountId: cust.providerAccountId,
          amount: 10_000_000,
          amountPaid: 10_000_000,
          fee: 0,
          feeBearer: 'Organization',
          currency: 'NGN',
        },
        virtualAccount: {
          id: cust.providerAccountId,
          reference: cust.providerReference,
          currency: 'NGN',
          accounts: [
            {
              bankCode: '035',
              bankName: 'Wema Bank',
              accountNumber: cust.accountNumber,
              accountName: 'CHIDI EZE - PAYSPLIT',
            },
          ],
          productId: TEST_PRODUCT_ID,
        },
      },
    });
    const whFirstRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set(whFirstSigned.headers)
      .send(whFirstSigned.raw);
    expect(whFirstRes.status).toBe(200);
    expect(whFirstRes.body.duplicate).toBe(false);

    const pollAfterWh = await request(app)
      .post('/api/v1/salary-account/reconcile')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(pollAfterWh.status).toBe(200);
    expect(pollAfterWh.body.data.reconciliation).toMatchObject({
      newlyCreditedCount: 0,
      alreadyRecordedCount: 1,
    });

    // Verify exact DB row counts: strictly 3 inflows and 3 ledger credits totaling 44,980,000
    const dbCheck = await withSystemAuthDbContext(async (tx) => {
      const inflows = await tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, cust.profileId));
      const ledger = await tx
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.profileId, cust.profileId));
      return { inflows, ledger };
    });
    expect(dbCheck.inflows).toHaveLength(3);
    expect(dbCheck.ledger).toHaveLength(3);
    const totalCredited = dbCheck.ledger.reduce(
      (sum, row) => sum + Number(row.amountMinor),
      0,
    );
    expect(totalCredited).toBe(44_980_000);
  });

  it('surfaces anomalies without crediting for wrong currency, wrong virtual-account reference, invalid fee/amount, and non-VirtualAccount source', async () => {
    const cust = await registerVerifiedCustomerWithActiveAccount('poll_anom');

    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'sk_test_anom_key',
        baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
        environment: 'sandbox',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/v1/product')) {
            return makeProductResponse();
          }
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                items: [
                  // 1. Wrong currency (USD vs NGN)
                  {
                    id: `tx_usd_${runSuffix}`,
                    reference: `ref_usd_${runSuffix}`,
                    status: 'Succeeded',
                    source: 'VirtualAccount',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    virtualAccountId: cust.providerAccountId,
                    virtualAccountReference: cust.providerReference,
                    amount: 10_000_000,
                    fee: 0,
                    feeBearer: 'Organization',
                    currency: 'USD',
                  },
                  // 2. Wrong virtual-account reference
                  {
                    id: `tx_wrong_va_${runSuffix}`,
                    reference: `ref_wrong_va_${runSuffix}`,
                    status: 'Succeeded',
                    source: 'VirtualAccount',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    virtualAccountId: 'va_other_customer_999',
                    virtualAccountReference: 'paysplit-sa-someone-else',
                    amount: 10_000_000,
                    fee: 0,
                    feeBearer: 'Organization',
                    currency: 'NGN',
                  },
                  // 3. Invalid amount/fee calculation (Customer feeBearer amountPaid mismatch)
                  {
                    id: `tx_bad_fee_${runSuffix}`,
                    reference: `ref_bad_fee_${runSuffix}`,
                    status: 'Succeeded',
                    source: 'VirtualAccount',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    virtualAccountId: cust.providerAccountId,
                    virtualAccountReference: cust.providerReference,
                    amount: 10_000_000,
                    amountPaid: 10_000_000, // inconsistent when Customer bears 50,000 fee
                    fee: 50_000,
                    feeBearer: 'Customer',
                    currency: 'NGN',
                  },
                  // 4. Non-VirtualAccount source (hosted checkout)
                  {
                    id: `tx_checkout_${runSuffix}`,
                    reference: `ref_checkout_${runSuffix}`,
                    status: 'Succeeded',
                    source: 'Checkout',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    amount: 10_000_000,
                    fee: 0,
                    feeBearer: 'Organization',
                    currency: 'NGN',
                  },
                  // 5. Unknown status
                  {
                    id: `tx_mystery_${runSuffix}`,
                    reference: `ref_mystery_${runSuffix}`,
                    status: 'SettledMaybe',
                    source: 'VirtualAccount',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    amount: 10_000_000,
                    fee: 0,
                    feeBearer: 'Organization',
                    currency: 'NGN',
                  },
                ],
                page: 1,
                pageSize: 50,
                totalCount: 5,
                totalPages: 1,
                hasNextPage: false,
              },
              error: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      }),
    );

    const res = await request(app)
      .post('/api/v1/salary-account/reconcile')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data.reconciliation).toMatchObject({
      status: 'completed_with_anomalies',
      transactionsScanned: 5,
      newlyCreditedCount: 0,
      newlyCreditedNetMinor: 0,
      anomalyCount: 5,
    });
    expect(
      res.body.data.reconciliation.anomalies.map(
        (a: { code: string }) => a.code,
      ),
    ).toEqual([
      'CURRENCY_MISMATCH',
      'VIRTUAL_ACCOUNT_MISMATCH',
      'INVALID_AMOUNT_OR_FEE',
      'NON_VIRTUAL_ACCOUNT_SOURCE',
      'UNKNOWN_TRANSACTION_STATUS',
    ]);
    expect(res.body.data.salaryAccountStatus.confirmedBalanceMinor).toBe(0);

    // Verify anomalies were persisted as sanitized reconciliation_exception audit rows
    const persistedExceptions = await withSystemAuthDbContext((tx) =>
      tx
        .select()
        .from(paymentWebhookEvents)
        .where(eq(paymentWebhookEvents.profileId, cust.profileId)),
    );
    expect(persistedExceptions.length).toBe(5);
    expect(
      persistedExceptions.every(
        (row) =>
          row.eventType === 'polling.reconciliation_exception' &&
          row.processingStatus === 'reconciliation_exception' &&
          row.signatureVerified === false,
      ),
    ).toBe(true);
  });

  it('prevents concurrent overlapping reconciliation runs via distributed PostgreSQL lease lock and recovers cleanly after timeout/retry', async () => {
    const cust = await registerVerifiedCustomerWithActiveAccount('poll_conc');

    let releaseFirstFetch!: () => void;
    const firstFetchEntered = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });
    let allowFirstFetchToFinish!: () => void;
    const waitToFinish = new Promise<void>((resolve) => {
      allowFirstFetchToFinish = resolve;
    });

    let txFetchCalls = 0;

    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'sk_test_conc_key',
        baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
        environment: 'sandbox',
        timeoutMs: 1000,
        maxRetries: 1,
        retryDelayMs: 5,
        fetchImpl: async (url) => {
          if (String(url).endsWith('/v1/product')) {
            return makeProductResponse();
          }
          txFetchCalls += 1;
          if (txFetchCalls === 1) {
            releaseFirstFetch();
            await waitToFinish;
            // First attempt times out via AbortError -> triggers retry #2
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          }
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                items: [
                  {
                    id: `tx_conc_${runSuffix}`,
                    reference: `ref_conc_${runSuffix}`,
                    status: 'Succeeded',
                    source: 'VirtualAccount',
                    mode: 'Test',
                    productId: TEST_PRODUCT_ID,
                    virtualAccountId: cust.providerAccountId,
                    virtualAccountReference: cust.providerReference,
                    amount: 12_500_000,
                    amountPaid: 12_500_000,
                    fee: 0,
                    feeBearer: 'Organization',
                    currency: 'NGN',
                  },
                ],
                page: 1,
                pageSize: 50,
                totalCount: 1,
                totalPages: 1,
                hasNextPage: false,
              },
              error: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      }),
    );

    const run1Promise = reconcileSalaryAccountForCustomer({
      profileId: cust.profileId,
      role: 'customer',
    });

    await firstFetchEntered;

    // Concurrent second attempt MUST be blocked with 409 RECONCILIATION_IN_PROGRESS without hitting HePaid
    const concurrentRes = await request(app)
      .post('/api/v1/salary-account/reconcile')
      .set('Authorization', `Bearer ${cust.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(concurrentRes.status).toBe(409);
    expect(concurrentRes.body.code).toBe('RECONCILIATION_IN_PROGRESS');

    allowFirstFetchToFinish();
    const run1 = await run1Promise;
    expect(run1.newlyCreditedCount).toBe(1);
    expect(run1.newlyCreditedNetMinor).toBe(12_500_000);
    // Attempt 1 timed out + Attempt 2 retry succeeded = exactly 2 transaction fetch calls (0 from blocked runner!)
    expect(txFetchCalls).toBe(2);
  });

  it('enforces RLS, customer ownership, rejection of client-supplied payment payloads, and admin-only batch reconciliation', async () => {
    const custA = await registerVerifiedCustomerWithActiveAccount('poll_rls_a');
    const custB = await registerVerifiedCustomerWithActiveAccount('poll_rls_b');
    const adminUser = await registerVerifiedCustomerWithActiveAccount('poll_adm');

    // Promote adminUser to admin role via system_auth
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(userRoles)
        .set({ role: 'admin', updatedAt: new Date() })
        .where(eq(userRoles.profileId, adminUser.profileId));
    });

    // 1. Customer CANNOT submit arbitrary payment amounts/references in reconcile body
    const forgedPayloadRes = await request(app)
      .post('/api/v1/salary-account/reconcile')
      .set('Authorization', `Bearer ${custA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        amountMinor: 999_000_000,
        providerTransactionRef: 'fake_client_tx',
        profileId: custB.profileId,
      });
    expect(forgedPayloadRes.status).toBe(400);
    expect(forgedPayloadRes.body.code).toBe('VALIDATION_ERROR');

    // 2. Ordinary customer CANNOT invoke admin reconciliation route
    const nonAdminRes = await request(app)
      .post('/api/v1/admin/salary-accounts/reconcile')
      .set('Authorization', `Bearer ${custA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ profileId: custB.profileId });
    expect(nonAdminRes.status).toBe(403);

    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'sk_test_rls_key',
        baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
        environment: 'sandbox',
        fetchImpl: async (url) => {
          const urlStr = String(url);
          if (urlStr.endsWith('/v1/product')) {
            return makeProductResponse();
          }
          if (urlStr.includes(encodeURIComponent(custA.providerReference))) {
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  items: [
                    {
                      id: `tx_rls_a_${runSuffix}`,
                      reference: `ref_rls_a_${runSuffix}`,
                      status: 'Succeeded',
                      source: 'VirtualAccount',
                      mode: 'Test',
                      productId: TEST_PRODUCT_ID,
                      virtualAccountId: custA.providerAccountId,
                      virtualAccountReference: custA.providerReference,
                      amount: 8_000_000,
                      amountPaid: 8_000_000,
                      fee: 0,
                      feeBearer: 'Organization',
                      currency: 'NGN',
                    },
                  ],
                  page: 1,
                  pageSize: 50,
                  totalCount: 1,
                  totalPages: 1,
                  hasNextPage: false,
                },
                error: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (urlStr.includes(encodeURIComponent(custB.providerReference))) {
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  items: [
                    {
                      id: `tx_rls_b_${runSuffix}`,
                      reference: `ref_rls_b_${runSuffix}`,
                      status: 'Succeeded',
                      source: 'VirtualAccount',
                      mode: 'Test',
                      productId: TEST_PRODUCT_ID,
                      virtualAccountId: custB.providerAccountId,
                      virtualAccountReference: custB.providerReference,
                      amount: 14_000_000,
                      amountPaid: 14_000_000,
                      fee: 0,
                      feeBearer: 'Organization',
                      currency: 'NGN',
                    },
                  ],
                  page: 1,
                  pageSize: 50,
                  totalCount: 1,
                  totalPages: 1,
                  hasNextPage: false,
                },
                error: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              success: true,
              data: { items: [], page: 1, pageSize: 50, totalCount: 0, totalPages: 1 },
              error: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      }),
    );

    // 3. Customer A reconciles strictly their own account
    const custARes = await request(app)
      .post('/api/v1/salary-account/reconcile')
      .set('Authorization', `Bearer ${custA.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(custARes.status).toBe(200);
    expect(custARes.body.data.reconciliation.profileId).toBe(custA.profileId);
    expect(custARes.body.data.reconciliation.newlyCreditedNetMinor).toBe(8_000_000);

    // 4. Admin triggers targeted reconciliation for Customer B via protected admin route
    const adminRes = await request(app)
      .post('/api/v1/admin/salary-accounts/reconcile')
      .set('Authorization', `Bearer ${adminUser.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ profileId: custB.profileId });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data).toMatchObject({
      trigger: 'admin',
      accountsProcessed: 1,
      totalNewlyCreditedCount: 1,
      totalNewlyCreditedNetMinor: 14_000_000,
    });

    // 5. Scheduled service entry point runs safely and sees zero duplicate credits
    const schedRes = await reconcileAllActiveSalaryAccountsForScheduler({
      maxAccounts: 50,
    });
    expect(schedRes.trigger).toBe('scheduled');
    expect(schedRes.totalNewlyCreditedCount).toBe(0);

    // 6. Verify strict PostgreSQL RLS isolation: Customer A cannot read Customer B's inflows or ledger rows
    const rlsCheck = await withActorDbContext(
      { profileId: custA.profileId, role: 'customer' },
      async (tx) => {
        const bInflows = await tx
          .select()
          .from(salaryInflows)
          .where(eq(salaryInflows.profileId, custB.profileId));
        const bLedger = await tx
          .select()
          .from(ledgerTransactions)
          .where(eq(ledgerTransactions.profileId, custB.profileId));
        const ownInflows = await tx
          .select()
          .from(salaryInflows)
          .where(eq(salaryInflows.profileId, custA.profileId));
        return { bInflows, bLedger, ownInflows };
      },
    );
    expect(rlsCheck.bInflows).toHaveLength(0);
    expect(rlsCheck.bLedger).toHaveLength(0);
    expect(rlsCheck.ownInflows).toHaveLength(1);
    expect(Number(rlsCheck.ownInflows[0].amountMinor)).toBe(8_000_000);
  });
});
