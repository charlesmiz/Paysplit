import { describe, expect, it } from 'vitest';
import {
  computeHePaidWebhookSignature,
  HePaidSalaryCollectionProvider,
  normalizeHePaidBaseUrl,
} from '../src/modules/salary-accounts/providers/hepaid.provider.ts';
import { SalaryProviderError } from '../src/modules/salary-accounts/salary-provider.interface.ts';

const TEST_WEBHOOK_SECRET = 'whsec_hepaid_unit_test_secret_2026';

describe('Batch 2B.1 Unit: HePaidSalaryCollectionProvider (Official OpenAPI Contract)', () => {
  it('normalizes HEPAID_BASE_URL with or without trailing /v1 so /v1/v1/... is never produced', () => {
    expect(
      normalizeHePaidBaseUrl(
        'https://hepaid-be-dev-14573850302.europe-west1.run.app/',
      ),
    ).toBe('https://hepaid-be-dev-14573850302.europe-west1.run.app');
    expect(
      normalizeHePaidBaseUrl(
        'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
      ),
    ).toBe('https://hepaid-be-dev-14573850302.europe-west1.run.app');
    expect(
      normalizeHePaidBaseUrl(
        'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/',
      ),
    ).toBe('https://hepaid-be-dev-14573850302.europe-west1.run.app');
  });

  it('fails closed with 503 PROVIDER_NOT_CONFIGURED when server env vars are missing and marks HEPAID_WEBHOOK_SECRET optional', async () => {
    const provider = new HePaidSalaryCollectionProvider({
      apiKey: '',
      baseUrl: '',
      webhookSecret: '',
    });

    expect(provider.isConfigured()).toBe(false);
    const cfg = provider.getConfigurationStatus();
    expect(cfg.configured).toBe(false);
    expect(cfg.webhookConfigured).toBe(false);
    expect(cfg.missingEnvVars).toEqual(['HEPAID_BASE_URL', 'HEPAID_API_KEY']);

    await expect(
      provider.provisionCollectionAccount({
        profileId: 'prof-123',
        reference: 'paysplit-sa-prof123',
        firstName: 'Ada',
        lastName: 'Okafor',
        email: 'ada@example.com',
        phoneNumber: '+2348031234567',
        currency: 'NGN',
        idempotencyKey: 'idem-1',
      }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_NOT_CONFIGURED',
      statusCode: 503,
    });

    const pollingOnlyProvider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_hepaid_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
      webhookSecret: '',
      environment: 'sandbox',
      appMode: 'sandbox',
    });

    expect(pollingOnlyProvider.isConfigured()).toBe(true);
    expect(pollingOnlyProvider.getConfigurationStatus()).toMatchObject({
      configured: true,
      webhookConfigured: false,
      missingEnvVars: [],
    });
    await expect(
      pollingOnlyProvider.parsePaymentWebhook(Buffer.from('{}', 'utf8'), {
        'HePaid-Signature': 't=1780000000,v1=' + 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({
      code: 'WEBHOOK_SECRET_UNCONFIGURED',
      statusCode: 503,
    });
  });

  it('verifies product auth via GET /v1/product and parses official { success, data, error } envelope', async () => {
    let capturedUrl = '';
    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_hepaid_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/',
      webhookSecret: TEST_WEBHOOK_SECRET,
      fetchImpl: async (url) => {
        capturedUrl = String(url);
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              productId: 'prod_001',
              productName: 'PaySplit Salary',
              organizationId: 'org_001',
              organizationName: 'PaySplit Technologies',
              mode: 'Test',
              keyKind: 'Secret',
            },
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const info = await provider.verifyProductAuth();
    expect(capturedUrl).toBe(
      'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/product',
    );
    expect(info).toEqual({
      productId: 'prod_001',
      productName: 'PaySplit Salary',
      organizationId: 'org_001',
      organizationName: 'PaySplit Technologies',
      mode: 'Test',
      keyKind: 'Secret',
    });
  });

  it('provisions an official HePaid VirtualAccountDto with Bearer + Idempotency-Key and preserves all partner accounts[]', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedIdem = '';
    let capturedBody: Record<string, unknown> = {};

    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_hepaid_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
      webhookSecret: TEST_WEBHOOK_SECRET,
      environment: 'sandbox',
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        capturedAuth = headers['Authorization'] ?? '';
        capturedIdem = headers['Idempotency-Key'] ?? '';
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;

        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'va_hepaid_9901',
              reference: 'paysplit-sa-prof123',
              mode: 'Test',
              status: 'Active',
              currency: 'NGN',
              accountName: 'ADA OKAFOR - PAYSPLIT',
              customer: {
                id: 'cust_hepaid_101',
                email: 'ada@example.com',
                name: 'Ada Okafor',
                externalId: 'prof-123',
              },
              accounts: [
                {
                  bankCode: '035',
                  bankName: 'Wema Bank',
                  accountNumber: '9045123456',
                  accountName: 'ADA OKAFOR - PAYSPLIT',
                },
                {
                  bankCode: '101',
                  bankName: 'Providus Bank',
                  accountNumber: '9912345678',
                  accountName: 'ADA OKAFOR - PAYSPLIT',
                },
              ],
              identityType: 'Bvn',
              gateway: 'paystack',
              productId: 'prod_001',
              organizationId: 'org_001',
            },
            error: null,
          }),
          {
            status: 201,
            headers: {
              'Content-Type': 'application/json',
              'x-request-id': 'req_9901',
            },
          },
        );
      },
    });

    const result = await provider.provisionCollectionAccount({
      profileId: 'prof-123',
      reference: 'paysplit-sa-prof123',
      firstName: 'Ada',
      lastName: 'Okafor',
      email: 'ada@example.com',
      phoneNumber: '+2348031234567',
      currency: 'NGN',
      idempotencyKey: 'paysplit_va_prof-123',
    });

    expect(capturedUrl).toBe(
      'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/virtual-accounts',
    );
    expect(capturedAuth).toBe('Bearer sk_test_hepaid_key');
    expect(capturedIdem).toBe('paysplit_va_prof-123');
    expect(capturedBody['reference']).toBe('paysplit-sa-prof123');
    expect(capturedBody['currency']).toBe('NGN');
    expect(capturedBody['customer']).toMatchObject({
      email: 'ada@example.com',
      name: 'Ada Okafor',
      externalId: 'prof-123',
    });

    expect(result).toEqual({
      providerName: 'hepaid',
      providerReference: 'paysplit-sa-prof123',
      providerCustomerId: 'cust_hepaid_101',
      providerAccountId: 'va_hepaid_9901',
      providerProductId: 'prod_001',
      providerMode: 'Test',
      providerIdentityType: 'Bvn',
      providerGateway: 'paystack',
      providerAccounts: [
        {
          bankCode: '035',
          bankName: 'Wema Bank',
          accountNumber: '9045123456',
          accountName: 'ADA OKAFOR - PAYSPLIT',
        },
        {
          bankCode: '101',
          bankName: 'Providus Bank',
          accountNumber: '9912345678',
          accountName: 'ADA OKAFOR - PAYSPLIT',
        },
      ],
      accountNumber: '9045123456',
      accountName: 'ADA OKAFOR - PAYSPLIT',
      bankName: 'Wema Bank',
      bankCode: '035',
      currency: 'NGN',
      status: 'active',
      failureReason: null,
    });
  });

  it('verifies official HePaid-Signature (t=<ts>,v1=<hex>) with full whsec_ secret and enforces 5-minute replay tolerance', () => {
    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_hepaid_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app',
      webhookSecret: TEST_WEBHOOK_SECRET,
    });

    const nowMs = 1_780_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const raw = JSON.stringify({
      id: 'evt_1',
      type: 'ping',
      mode: 'Test',
      createdAt: '2026-06-25T10:15:00.000Z',
      data: {},
    });
    const buf = Buffer.from(raw, 'utf8');
    const validHeader = computeHePaidWebhookSignature(
      buf,
      TEST_WEBHOOK_SECRET,
      nowSec,
    );

    expect(
      provider.verifyWebhookSignature(
        buf,
        { 'HePaid-Signature': validHeader },
        nowMs,
      ),
    ).toEqual({ valid: true, timestampSeconds: nowSec });

    // Missing header
    expect(provider.verifyWebhookSignature(buf, {}, nowMs)).toEqual({
      valid: false,
      reason: 'MISSING_WEBHOOK_SIGNATURE',
    });

    // Wrong secret
    const badHeader = computeHePaidWebhookSignature(
      buf,
      'whsec_wrong_secret',
      nowSec,
    );
    expect(
      provider.verifyWebhookSignature(
        buf,
        { 'HePaid-Signature': badHeader },
        nowMs,
      ),
    ).toEqual({
      valid: false,
      timestampSeconds: nowSec,
      reason: 'INVALID_WEBHOOK_SIGNATURE',
    });

    // Stale timestamp (> 300s replay attack)
    const staleSec = nowSec - 301;
    const staleHeader = computeHePaidWebhookSignature(
      buf,
      TEST_WEBHOOK_SECRET,
      staleSec,
    );
    expect(
      provider.verifyWebhookSignature(
        buf,
        { 'HePaid-Signature': staleHeader },
        nowMs,
      ),
    ).toEqual({
      valid: false,
      timestampSeconds: staleSec,
      reason: 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE',
    });

    // Unconfigured webhook secret fails closed
    const unconfigured = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_hepaid_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app',
      webhookSecret: '',
    });
    expect(
      unconfigured.verifyWebhookSignature(
        buf,
        { 'HePaid-Signature': validHeader },
        nowMs,
      ),
    ).toEqual({
      valid: false,
      reason: 'WEBHOOK_SECRET_UNCONFIGURED',
    });
  });

  it('parses official virtual_account.credited events with accurate Organization vs Customer fee-bearer math and ignores non-credit events', async () => {
    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_hepaid_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app',
      webhookSecret: TEST_WEBHOOK_SECRET,
    });

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);

    // 1. Organization bears fee: gross 45,000,000, fee 50,000 -> net 44,950,000
    const orgFeePayload = {
      id: 'evt_va_credit_org',
      type: 'virtual_account.credited',
      mode: 'Test',
      createdAt: '2026-06-25T10:15:00.000Z',
      data: {
        transaction: {
          id: 'tx_hepaid_001',
          reference: 'hp_tx_2026_001',
          mode: 'Test',
          status: 'Succeeded',
          amount: 45_000_000,
          currency: 'NGN',
          amountPaid: 45_000_000,
          fee: 50_000,
          feeBearer: 'Organization',
          productId: 'prod_001',
          organizationId: 'org_001',
          source: 'VirtualAccount',
          virtualAccountId: 'va_hepaid_9901',
          paidAt: '2026-06-25T10:15:00.000Z',
          sender: {
            accountName: 'Acme Payroll Ltd',
            accountNumber: '0123456789',
            bankCode: '058',
            sessionId: 'nip_sess_001',
          },
        },
        virtualAccount: {
          id: 'va_hepaid_9901',
          reference: 'paysplit-sa-prof123',
          mode: 'Test',
          status: 'Active',
          currency: 'NGN',
          accountName: 'ADA OKAFOR - PAYSPLIT',
          accounts: [
            {
              bankCode: '035',
              bankName: 'Wema Bank',
              accountNumber: '9045123456',
              accountName: 'ADA OKAFOR - PAYSPLIT',
            },
          ],
          productId: 'prod_001',
        },
      },
    };
    const orgRaw = Buffer.from(JSON.stringify(orgFeePayload), 'utf8');
    const orgParsed = await provider.parsePaymentWebhook(
      orgRaw,
      {
        'HePaid-Signature': computeHePaidWebhookSignature(
          orgRaw,
          TEST_WEBHOOK_SECRET,
          nowSec,
        ),
        'HePaid-Event-Id': 'evt_va_credit_org',
        'HePaid-Event-Type': 'virtual_account.credited',
      },
      nowMs,
    );

    expect(orgParsed.isCreditEvent).toBe(true);
    expect(orgParsed.grossAmountMinor).toBe(45_000_000);
    expect(orgParsed.providerFeeMinor).toBe(50_000);
    expect(orgParsed.netAmountMinor).toBe(44_950_000);
    expect(orgParsed.amountMinor).toBe(44_950_000);
    expect(orgParsed.payerAccountMasked).toBe('*******6789');
    expect(orgParsed.senderSessionId).toBe('nip_sess_001');

    // 2. Customer bears fee: amount 45,000,000, amountPaid 45,050,000, fee 50,000 -> net 45,000,000 (NO double-subtraction!)
    const custFeePayload = {
      ...orgFeePayload,
      id: 'evt_va_credit_cust',
      data: {
        ...orgFeePayload.data,
        transaction: {
          ...orgFeePayload.data.transaction,
          id: 'tx_hepaid_002',
          reference: 'hp_tx_2026_002',
          amount: 45_000_000,
          amountPaid: 45_050_000,
          fee: 50_000,
          feeBearer: 'Customer',
        },
      },
    };
    const custRaw = Buffer.from(JSON.stringify(custFeePayload), 'utf8');
    const custParsed = await provider.parsePaymentWebhook(
      custRaw,
      {
        'HePaid-Signature': computeHePaidWebhookSignature(
          custRaw,
          TEST_WEBHOOK_SECRET,
          nowSec,
        ),
        'HePaid-Event-Id': 'evt_va_credit_cust',
        'HePaid-Event-Type': 'virtual_account.credited',
      },
      nowMs,
    );

    expect(custParsed.isCreditEvent).toBe(true);
    expect(custParsed.grossAmountMinor).toBe(45_050_000);
    expect(custParsed.providerFeeMinor).toBe(50_000);
    expect(custParsed.netAmountMinor).toBe(45_000_000);
    expect(custParsed.amountMinor).toBe(45_000_000);

    // 3. Hosted checkout `payment.succeeded` MUST NOT credit virtual salary accounts
    const checkoutPayload = {
      id: 'evt_checkout_001',
      type: 'payment.succeeded',
      mode: 'Test',
      createdAt: '2026-06-25T10:15:00.000Z',
      data: { reference: 'chk_1', amount: 500_000 },
    };
    const checkoutRaw = Buffer.from(JSON.stringify(checkoutPayload), 'utf8');
    const checkoutParsed = await provider.parsePaymentWebhook(
      checkoutRaw,
      {
        'HePaid-Signature': computeHePaidWebhookSignature(
          checkoutRaw,
          TEST_WEBHOOK_SECRET,
          nowSec,
        ),
        'HePaid-Event-Id': 'evt_checkout_001',
        'HePaid-Event-Type': 'payment.succeeded',
      },
      nowMs,
    );
    expect(checkoutParsed.isCreditEvent).toBe(false);
  });

  it('rejects header/body mismatches and invalid virtual_account.credited payloads cleanly', async () => {
    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_hepaid_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app',
      webhookSecret: TEST_WEBHOOK_SECRET,
    });

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const badPayload = Buffer.from(
      JSON.stringify({
        id: 'evt_bad_amount',
        type: 'virtual_account.credited',
        mode: 'Test',
        data: {
          transaction: {
            id: 'tx_bad',
            reference: 'hp_tx_bad',
            status: 'Succeeded',
            source: 'VirtualAccount',
            amount: -500,
            currency: 'NGN',
          },
          virtualAccount: { id: 'va_1', reference: 'ref_1', accounts: [] },
        },
      }),
      'utf8',
    );

    // Header mismatch rejected
    await expect(
      provider.parsePaymentWebhook(
        badPayload,
        {
          'HePaid-Signature': computeHePaidWebhookSignature(
            badPayload,
            TEST_WEBHOOK_SECRET,
            nowSec,
          ),
          'HePaid-Event-Id': 'evt_wrong_id',
          'HePaid-Event-Type': 'virtual_account.credited',
        },
        nowMs,
      ),
    ).rejects.toMatchObject({ code: 'WEBHOOK_HEADER_MISMATCH', statusCode: 400 });

    // Negative amount rejected
    await expect(
      provider.parsePaymentWebhook(
        badPayload,
        {
          'HePaid-Signature': computeHePaidWebhookSignature(
            badPayload,
            TEST_WEBHOOK_SECRET,
            nowSec,
          ),
          'HePaid-Event-Id': 'evt_bad_amount',
          'HePaid-Event-Type': 'virtual_account.credited',
        },
        nowMs,
      ),
    ).rejects.toBeInstanceOf(SalaryProviderError);
  });
});
