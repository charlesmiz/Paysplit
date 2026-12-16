import { describe, expect, it } from 'vitest';
import { HePaidSalaryCollectionProvider } from '../src/modules/salary-accounts/providers/hepaid.provider.ts';
import { validateProviderFeeBreakdown } from '../src/modules/salary-accounts/payment-recording.service.ts';

describe('HePaid Polling Unit Tests (Mocked HTTP — Separated from Live Sandbox)', () => {
  it('allows API authentication and virtual-account transaction polling without HEPAID_WEBHOOK_SECRET while keeping webhook verification fail-closed', async () => {
    const requestedUrls: string[] = [];
    const authHeaders: string[] = [];

    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_polling_only_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
      webhookSecret: '', // Explicitly unset — no fake secret
      environment: 'sandbox',
      maxRetries: 1,
      retryDelayMs: 5,
      fetchImpl: async (url, init) => {
        requestedUrls.push(String(url));
        const headers = (init?.headers ?? {}) as Record<string, string>;
        authHeaders.push(headers['Authorization'] ?? '');

        if (String(url).endsWith('/v1/product')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                productId: 'prod_test_01',
                productName: 'PaySplit Test',
                organizationId: 'org_test_01',
                organizationName: 'PaySplit Org',
                mode: 'Test',
                keyKind: 'Secret',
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
                {
                  id: 'tx_001',
                  reference: 'hp_ref_001',
                  status: 'Succeeded',
                  source: 'VirtualAccount',
                  mode: 'Test',
                  productId: 'prod_test_01',
                  virtualAccountId: 'va_001',
                  virtualAccountReference: 'paysplit-sa-test01',
                  amount: 25_000_000,
                  amountPaid: 25_000_000,
                  fee: 25_000,
                  feeBearer: 'Organization',
                  currency: 'NGN',
                  paidAt: '2026-07-01T09:00:00.000Z',
                  sender: {
                    accountName: 'Acme Payroll',
                    accountNumber: '0123456789',
                    bankCode: '058',
                    sessionId: 'sess_001',
                  },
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
    });

    expect(provider.isConfigured()).toBe(true);
    expect(provider.getConfigurationStatus()).toMatchObject({
      configured: true,
      webhookConfigured: false,
      missingEnvVars: [],
    });

    const product = await provider.verifyProductAuth();
    expect(product.mode).toBe('Test');
    expect(product.keyKind).toBe('Secret');

    const page = await provider.listVirtualAccountTransactionsPage(
      'paysplit-sa-test01',
      { page: 1, pageSize: 50 },
    );
    expect(requestedUrls).toEqual([
      'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/product',
      'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/virtual-accounts/paysplit-sa-test01/transactions?page=1&pageSize=50',
    ]);
    expect(authHeaders).toEqual([
      'Bearer sk_test_polling_only_key',
      'Bearer sk_test_polling_only_key',
    ]);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: 'tx_001',
      reference: 'hp_ref_001',
      status: 'Succeeded',
      source: 'VirtualAccount',
      mode: 'Test',
      productId: 'prod_test_01',
      virtualAccountId: 'va_001',
      virtualAccountReference: 'paysplit-sa-test01',
      amountMinor: 25_000_000,
      amountPaidMinor: 25_000_000,
      feeMinor: 25_000,
      feeBearer: 'Organization',
      currency: 'NGN',
      payerAccountMasked: '*******6789',
      malformedReason: null,
    });
    expect(page.hasNextPage).toBe(false);

    // Webhook verification MUST still fail closed when HEPAID_WEBHOOK_SECRET is unset
    const sigCheck = provider.verifyWebhookSignature(
      Buffer.from('{}', 'utf8'),
      { 'HePaid-Signature': 't=1780000000,v1=' + 'a'.repeat(64) },
    );
    expect(sigCheck).toEqual({
      valid: false,
      reason: 'WEBHOOK_SECRET_UNCONFIGURED',
    });

    await expect(
      provider.parsePaymentWebhook(Buffer.from('{}', 'utf8'), {
        'HePaid-Signature': 't=1780000000,v1=' + 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({
      code: 'WEBHOOK_SECRET_UNCONFIGURED',
      statusCode: 503,
    });
  });

  it('retries transient provider timeouts and 503 responses on read-only GETs and fails fast on 401 auth errors', async () => {
    let attempts = 0;
    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_retry_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
      timeoutMs: 25,
      maxRetries: 2,
      retryDelayMs: 5,
      fetchImpl: async (_url, init) => {
        attempts += 1;
        if (attempts === 1) {
          // Simulate provider timeout via AbortSignal
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const abortErr = new Error('The operation was aborted.');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });
          });
        }
        if (attempts === 2) {
          return new Response(
            JSON.stringify({ success: false, error: { message: 'Temporary outage' } }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: { items: [], page: 1, pageSize: 20, totalCount: 0, totalPages: 1 },
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const page = await provider.listVirtualAccountTransactionsPage(
      'paysplit-sa-retry',
      { page: 1, pageSize: 20 },
    );
    expect(attempts).toBe(3);
    expect(page.items).toEqual([]);

    // Non-retryable 401 MUST NOT retry
    let authAttempts = 0;
    const authFailProvider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_bad_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
      maxRetries: 2,
      retryDelayMs: 5,
      fetchImpl: async () => {
        authAttempts += 1;
        return new Response(
          JSON.stringify({ success: false, error: { message: 'Unauthorized' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    await expect(authFailProvider.verifyProductAuth()).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_ERROR',
      statusCode: 503,
    });
    expect(authAttempts).toBe(1);
  });

  it('preserves malformed transaction entries instead of silently dropping them so reconciliation surfaces anomalies', async () => {
    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'sk_test_malformed_key',
      baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'tx_float_fee',
                  reference: 'ref_float_fee',
                  status: 'Succeeded',
                  source: 'VirtualAccount',
                  amount: 100_000,
                  fee: 12.5,
                  feeBearer: 'Organization',
                  currency: 'NGN',
                },
                {
                  status: 'Succeeded',
                  source: 'VirtualAccount',
                  amount: 'not-a-number',
                  currency: 'NGN',
                },
              ],
              page: 1,
              pageSize: 50,
              totalCount: 2,
            },
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    const page = await provider.listVirtualAccountTransactionsPage('ref-1');
    expect(page.items).toHaveLength(2);
    expect(page.items[0].malformedReason).toContain('Non-integer fee value');
    expect(page.items[1].malformedReason).toContain(
      'Missing provider transaction id and reference',
    );
    expect(page.items[1].malformedReason).toContain(
      'Missing or non-integer transaction amount',
    );
  });

  it('enforces documented Organization vs Customer fee-bearer math and rejects inconsistent amounts or fees', () => {
    // Organization bears fee: gross = amount, net = amount - fee
    expect(
      validateProviderFeeBreakdown({
        amountMinor: 50_000_000,
        amountPaidMinor: 50_000_000,
        feeMinor: 50_000,
        feeBearer: 'Organization',
      }),
    ).toEqual({
      ok: true,
      value: {
        grossAmountMinor: 50_000_000,
        providerFeeMinor: 50_000,
        netAmountMinor: 49_950_000,
        feeBearer: 'Organization',
      },
    });

    // Customer bears fee: gross = amount + fee = amountPaid, net = amount (no double subtraction)
    expect(
      validateProviderFeeBreakdown({
        amountMinor: 50_000_000,
        amountPaidMinor: 50_050_000,
        feeMinor: 50_000,
        feeBearer: 'Customer',
      }),
    ).toEqual({
      ok: true,
      value: {
        grossAmountMinor: 50_050_000,
        providerFeeMinor: 50_000,
        netAmountMinor: 50_000_000,
        feeBearer: 'Customer',
      },
    });

    // Rejects fee >= amount when Organization bears fee
    expect(
      validateProviderFeeBreakdown({
        amountMinor: 50_000,
        amountPaidMinor: 50_000,
        feeMinor: 50_000,
        feeBearer: 'Organization',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_AMOUNT_OR_FEE' });

    // Rejects negative fee
    expect(
      validateProviderFeeBreakdown({
        amountMinor: 500_000,
        amountPaidMinor: 500_000,
        feeMinor: -100,
        feeBearer: 'Organization',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_AMOUNT_OR_FEE' });

    // Rejects Customer feeBearer with inconsistent amountPaid
    expect(
      validateProviderFeeBreakdown({
        amountMinor: 50_000_000,
        amountPaidMinor: 50_000_000, // should be 50,050,000
        feeMinor: 50_000,
        feeBearer: 'Customer',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_AMOUNT_OR_FEE' });

    // Rejects Organization feeBearer with inconsistent amountPaid
    expect(
      validateProviderFeeBreakdown({
        amountMinor: 50_000_000,
        amountPaidMinor: 50_050_000, // should be 50,000,000
        feeMinor: 50_000,
        feeBearer: 'Organization',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_AMOUNT_OR_FEE' });

    // Rejects non-zero fee without explicit feeBearer
    expect(
      validateProviderFeeBreakdown({
        amountMinor: 50_000_000,
        amountPaidMinor: null,
        feeMinor: 50_000,
        feeBearer: null,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_AMOUNT_OR_FEE' });
  });
});
