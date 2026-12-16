import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HePaidPayoutProvider } from '../src/modules/payouts/providers/hepaid-payout.provider.ts';
import { PayoutProviderError } from '../src/modules/payouts/payout-provider.interface.ts';

function signHePaidWebhook(
  rawBody: Buffer,
  secret: string,
  timestampSec: number,
): string {
  const signedPayload = `${timestampSec}.${rawBody.toString('utf8')}`;
  const digest = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

function createSandboxProvider(
  fetchImpl: typeof fetch,
  overrides: {
    baseUrl?: string;
    apiKey?: string;
    webhookSecret?: string;
    environment?: 'sandbox' | 'production';
  } = {},
) {
  return new HePaidPayoutProvider({
    baseUrl:
      overrides.baseUrl ??
      'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1',
    apiKey: overrides.apiKey ?? 'hp_test_sk_unit_synthetic_key_123456',
    webhookSecret:
      overrides.webhookSecret ?? 'whsec_test_unit_secret_9876543210',
    environment: overrides.environment ?? 'sandbox',
    timeoutMs: 5000,
    maxGetRetries: 0,
    retryDelayMs: 0,
    fetchImpl,
  });
}

describe('Batch 3C — HePaidPayoutProvider Unit Tests (Sandbox Guard, API Contract, Webhooks)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enforces sandbox-only mode: rejects production env and live API keys before any HTTP call', async () => {
    const fetchMock = vi.fn();

    const prodEnvProvider = createSandboxProvider(
      fetchMock as unknown as typeof fetch,
      { environment: 'production' },
    );
    expect(prodEnvProvider.isConfigured()).toBe(false);
    await expect(prodEnvProvider.listBanks('NGN')).rejects.toMatchObject({
      code: 'SANDBOX_ONLY_ENFORCED',
      statusCode: 403,
    });

    const liveKeyProvider = createSandboxProvider(
      fetchMock as unknown as typeof fetch,
      { apiKey: 'hp_live_sk_should_never_execute' },
    );
    expect(liveKeyProvider.isConfigured()).toBe(false);
    await expect(liveKeyProvider.getBalances()).rejects.toMatchObject({
      code: 'SANDBOX_ONLY_ENFORCED',
      statusCode: 403,
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists Nigerian banks and resolves a beneficiary account via HePaid official endpoints', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              { code: '058', name: 'GTBank', logoUrl: null },
              { code: '044', name: 'Access Bank', logoUrl: null },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              accountNumber: '0123456789',
              accountName: 'ADAEZE TEST OKAFOR',
              bankCode: '058',
              bankName: 'GTBank',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const provider = createSandboxProvider(
      fetchMock as unknown as typeof fetch,
    );

    const banks = await provider.listBanks('NGN');
    expect(banks).toHaveLength(2);
    expect(banks[0]).toEqual({ code: '058', name: 'GTBank', logoUrl: null });

    const resolved = await provider.resolveBankAccount({
      currency: 'NGN',
      bankCode: '058',
      accountNumber: '0123456789',
    });
    expect(resolved).toEqual({
      bankCode: '058',
      bankName: 'GTBank',
      accountNumberMasked: '*******6789',
      accountName: 'ADAEZE TEST OKAFOR',
      providerMode: 'Test',
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/banks?currency=NGN',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/banks/resolve?currency=NGN&bankCode=058&accountNumber=0123456789',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('sends Idempotency-Key on POST /v1/transfers, maps Test mode transfer, and rejects Live mode responses', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              id: 'tr_sandbox_001',
              reference: 'ps_po_abc123',
              mode: 'Test',
              status: 'Succeeded',
              amount: 50000,
              currency: 'NGN',
              fee: 0,
              recipient: {
                bankCode: '058',
                bankName: 'GTBank',
                accountNumber: '0123456789',
                accountName: 'ADAEZE TEST OKAFOR',
              },
              narration: 'Rent payout',
              gateway: 'monnify',
              failureReason: null,
              createdAt: '2026-12-14T10:00:00Z',
              completedAt: '2026-12-14T10:00:02Z',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              id: 'tr_live_danger',
              reference: 'ps_po_live_reject',
              mode: 'Live',
              status: 'Succeeded',
              amount: 50000,
              currency: 'NGN',
              fee: 0,
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const provider = createSandboxProvider(
      fetchMock as unknown as typeof fetch,
    );

    const res = await provider.initiateTransfer({
      reference: 'ps_po_abc123',
      idempotencyKey: 'idem_ps_po_abc123',
      amountMinor: 50000,
      currency: 'NGN',
      recipient: {
        bankCode: '058',
        bankName: 'GTBank',
        accountNumber: '0123456789',
        accountName: 'ADAEZE TEST OKAFOR',
      },
      narration: 'Rent payout',
      metadata: { reservationId: 'res-1' },
    });

    expect(res.providerTransferId).toBe('tr_sandbox_001');
    expect(res.status).toBe('Succeeded');
    expect(res.mode).toBe('Test');
    expect(res.recipientAccountNumberMasked).toBe('*******6789');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://hepaid-be-dev-14573850302.europe-west1.run.app/v1/transfers',
    );
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe(
      'idem_ps_po_abc123',
    );
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer hp_test_sk_unit_synthetic_key_123456',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      reference: 'ps_po_abc123',
      amount: 50000,
      currency: 'NGN',
      recipient: {
        bankCode: '058',
        bankName: 'GTBank',
        accountNumber: '0123456789',
        accountName: 'ADAEZE TEST OKAFOR',
      },
      narration: 'Rent payout',
      metadata: { reservationId: 'res-1' },
    });

    // Live-mode response MUST be rejected
    await expect(
      provider.initiateTransfer({
        reference: 'ps_po_live_reject',
        idempotencyKey: 'idem_live_reject',
        amountMinor: 50000,
        currency: 'NGN',
        recipient: {
          bankCode: '058',
          bankName: 'GTBank',
          accountNumber: '0123456789',
          accountName: 'ADAEZE TEST OKAFOR',
        },
        narration: 'Should fail',
      }),
    ).rejects.toMatchObject({ code: 'SANDBOX_ONLY_ENFORCED', statusCode: 403 });
  });

  it('flags timeouts and 5xx errors as ambiguousTransport=true (never auto-retries) and 422 rejections as ambiguousTransport=false', async () => {
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';

    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(abortErr)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 'insufficient_balance',
              message: 'Insufficient sandbox payout balance',
            },
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const provider = createSandboxProvider(
      fetchMock as unknown as typeof fetch,
    );

    const payload = {
      reference: 'ps_po_timeout_1',
      idempotencyKey: 'idem_timeout_1',
      amountMinor: 25000,
      currency: 'NGN',
      recipient: {
        bankCode: '058',
        bankName: 'GTBank',
        accountNumber: '0123456789',
        accountName: 'ADAEZE TEST OKAFOR',
      },
      narration: 'Timeout test',
    };

    try {
      await provider.initiateTransfer(payload);
      expect.unreachable('Expected timeout error');
    } catch (err) {
      expect(err).toBeInstanceOf(PayoutProviderError);
      const pe = err as PayoutProviderError;
      expect(pe.code).toBe('PROVIDER_TIMEOUT');
      expect(pe.ambiguousTransport).toBe(true);
    }

    // Must have been called ONLY ONCE for the timeout (zero automatic retry)
    expect(fetchMock).toHaveBeenCalledTimes(1);

    try {
      await provider.initiateTransfer({
        ...payload,
        reference: 'ps_po_reject_422',
        idempotencyKey: 'idem_reject_422',
      });
      expect.unreachable('Expected 422 rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(PayoutProviderError);
      const pe = err as PayoutProviderError;
      expect(pe.code).toBe('INSUFFICIENT_PROVIDER_BALANCE');
      expect(pe.statusCode).toBe(422);
      expect(pe.ambiguousTransport).toBe(false);
    }
  });

  it('verifies HePaid transfer webhooks: accepts valid signatures, rejects invalid signatures, replays >300s, and Live mode events', async () => {
    const secret = 'whsec_test_unit_secret_9876543210';
    const provider = createSandboxProvider(
      vi.fn() as unknown as typeof fetch,
      { webhookSecret: secret },
    );

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const body = JSON.stringify({
      id: 'evt_tr_unit_1',
      type: 'transfer.succeeded',
      mode: 'Test',
      createdAt: new Date(nowMs).toISOString(),
      data: {
        id: 'tr_001',
        reference: 'ps_po_unit_1',
        status: 'Succeeded',
        amount: 50000,
        currency: 'NGN',
        fee: 0,
        gateway: 'monnify',
        completedAt: new Date(nowMs).toISOString(),
      },
    });
    const rawBody = Buffer.from(body, 'utf8');
    const validSig = signHePaidWebhook(rawBody, secret, nowSec);

    const parsed = await provider.parseTransferWebhook(
      rawBody,
      {
        'hepaid-signature': validSig,
        'hepaid-event-id': 'evt_tr_unit_1',
        'hepaid-event-type': 'transfer.succeeded',
      },
      nowMs,
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.providerEventId).toBe('evt_tr_unit_1');
    expect(parsed!.eventType).toBe('transfer.succeeded');
    expect(parsed!.transfer.status).toBe('Succeeded');
    expect(parsed!.transfer.reference).toBe('ps_po_unit_1');
    expect(parsed!.transfer.amountMinor).toBe(50000);

    // Invalid signature -> 401
    const badSig = `t=${nowSec},v1=${crypto.randomBytes(32).toString('hex')}`;
    await expect(
      provider.parseTransferWebhook(
        rawBody,
        {
          'hepaid-signature': badSig,
          'hepaid-event-id': 'evt_tr_unit_1',
          'hepaid-event-type': 'transfer.succeeded',
        },
        nowMs,
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_WEBHOOK_SIGNATURE',
      statusCode: 401,
    });

    // Replay > 300 seconds old -> 401 WEBHOOK_TIMESTAMP_OUT_OF_RANGE
    const oldTs = nowSec - 400;
    const oldSig = signHePaidWebhook(rawBody, secret, oldTs);
    await expect(
      provider.parseTransferWebhook(
        rawBody,
        {
          'hepaid-signature': oldSig,
          'hepaid-event-id': 'evt_tr_unit_1',
          'hepaid-event-type': 'transfer.succeeded',
        },
        nowMs,
      ),
    ).rejects.toMatchObject({
      code: 'WEBHOOK_TIMESTAMP_OUT_OF_RANGE',
      statusCode: 401,
    });

    // Live mode webhook event rejected under sandbox-only mode
    const liveBody = Buffer.from(
      JSON.stringify({
        id: 'evt_tr_live_1',
        type: 'transfer.succeeded',
        mode: 'Live',
        data: { id: 'tr_live', reference: 'ps_po_live', amount: 50000 },
      }),
      'utf8',
    );
    const liveSig = signHePaidWebhook(liveBody, secret, nowSec);
    await expect(
      provider.parseTransferWebhook(
        liveBody,
        {
          'hepaid-signature': liveSig,
          'hepaid-event-id': 'evt_tr_live_1',
          'hepaid-event-type': 'transfer.succeeded',
        },
        nowMs,
      ),
    ).rejects.toMatchObject({
      code: 'SANDBOX_ONLY_ENFORCED',
      statusCode: 403,
    });
  });

  it('reports configured=true, webhookConfigured=false, missingEnvVars=[] without HEPAID_WEBHOOK_SECRET while allowing payout polling and blocking webhooks', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: [{ code: '058', name: 'GTBank', logoUrl: null }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'tr_poll_01',
              reference: 'ps-pay-poll-01',
              status: 'Succeeded',
              amount: 120_000,
              currency: 'NGN',
              fee: 0,
              gateway: 'monnify',
              mode: 'Test',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const provider = createSandboxProvider(
      fetchMock as unknown as typeof fetch,
      { webhookSecret: '' },
    );

    expect(provider.isConfigured()).toBe(true);
    expect(provider.getConfigurationStatus()).toMatchObject({
      configured: true,
      webhookConfigured: false,
      missingEnvVars: [],
    });

    const banks = await provider.listBanks('NGN');
    expect(banks).toHaveLength(1);

    const status = await provider.getTransferByReference('ps-pay-poll-01');
    expect(status.status).toBe('Succeeded');

    await expect(
      provider.parseTransferWebhook(Buffer.from('{}', 'utf8'), {
        'hepaid-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'a'.repeat(64)}`,
        'hepaid-event-id': 'evt_tr_missing_secret',
        'hepaid-event-type': 'transfer.succeeded',
      }),
    ).rejects.toMatchObject({
      code: 'WEBHOOK_SECRET_UNCONFIGURED',
      statusCode: 503,
    });
  });
});
