import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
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
import { withSystemAuthDbContext } from '../src/db/index.ts';
import {
  kycVerifications,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  userRoles,
} from '../src/db/schema.ts';
import {
  normalizeEnvValue,
  resolveAppMode,
  stripOuterQuotes,
  validateStrongHmacSecret,
} from '../src/lib/security/app-mode.ts';
import {
  ensureSystemLedgerAccount,
  postDoubleEntryJournal,
} from '../src/modules/finance/ledger.service.ts';
import {
  resetKycVerificationProvider,
  setKycVerificationProvider,
} from '../src/modules/kyc/kyc-provider.registry.ts';
import { submitNigerianIdentityVerification } from '../src/modules/kyc/kyc.service.ts';
import { BytidKycProvider } from '../src/modules/kyc/providers/bytid.provider.ts';
import { DojahKycProvider } from '../src/modules/kyc/providers/dojah.provider.ts';
import {
  resetExternalPayoutProviderForTests,
  setExternalPayoutProviderForTests,
} from '../src/modules/payouts/payout-provider.registry.ts';
import { HePaidPayoutProvider } from '../src/modules/payouts/providers/hepaid-payout.provider.ts';
import {
  computeHePaidWebhookSignature,
  HePaidSalaryCollectionProvider,
  validateHePaidSandboxBaseUrl,
} from '../src/modules/salary-accounts/providers/hepaid.provider.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

const TEST_BYTID_SANDBOX_KEY = 'uvk_test_batchA_secret_value_12345';
const TEST_BYTID_LIVE_KEY = 'uvk_live_batchA_secret_value_12345';
const TEST_HEPAID_SANDBOX_KEY = 'hp_test_batchA_sandbox_key_123456';
const TEST_HEPAID_WEBHOOK_SECRET = 'whsec_batchA_hepaid_secret_min_32_chars';
const TEST_HEPAID_SANDBOX_URL =
  'https://hepaid-be-dev-14573850302.europe-west1.run.app';
const TEST_PAYOUT_CONFIRM_SECRET =
  'payout_confirm_hmac_secret_batchA_32chars_min_001';

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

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

describe('Batch A — App Mode Resolution, Env Normalization & Sandbox-Only Guards', () => {
  const savedEnv = {
    PAYSPLIT_APP_MODE: process.env['PAYSPLIT_APP_MODE'],
    NODE_ENV: process.env['NODE_ENV'],
  };

  afterEach(() => {
    if (savedEnv.PAYSPLIT_APP_MODE === undefined) {
      delete process.env['PAYSPLIT_APP_MODE'];
    } else {
      process.env['PAYSPLIT_APP_MODE'] = savedEnv.PAYSPLIT_APP_MODE;
    }
    if (savedEnv.NODE_ENV === undefined) {
      delete process.env['NODE_ENV'];
    } else {
      process.env['NODE_ENV'] = savedEnv.NODE_ENV;
    }
  });

  it('strips balanced outer quotes and whitespace without modifying inner values', () => {
    expect(stripOuterQuotes('  "uvk_test_abc"  ')).toBe('uvk_test_abc');
    expect(stripOuterQuotes(" 'sandbox' ")).toBe('sandbox');
    expect(stripOuterQuotes('  "sandbox\'  ')).toBe('"sandbox\'');
    expect(normalizeEnvValue('  "hp_test_key" \n')).toBe('hp_test_key');
    expect(normalizeEnvValue(undefined)).toBe('');
  });

  it('requires explicit PAYSPLIT_APP_MODE=sandbox and fails closed on unset, live, production, prod, or invalid', () => {
    expect(resolveAppMode('"sandbox"')).toMatchObject({
      appMode: 'sandbox',
      ok: true,
      code: 'PAYSPLIT_SANDBOX_ACTIVE',
    });

    delete process.env['PAYSPLIT_APP_MODE'];
    for (const bad of [undefined, '', '   ']) {
      expect(resolveAppMode(bad)).toMatchObject({
        appMode: 'unconfigured',
        ok: false,
        code: 'PAYSPLIT_SANDBOX_MODE_REQUIRED',
      });
    }

    for (const live of ['production', 'LIVE', 'prod']) {
      expect(resolveAppMode(live)).toMatchObject({
        appMode: 'live',
        ok: false,
        code: 'PAYSPLIT_LIVE_MODE_FORBIDDEN',
      });
    }

    expect(resolveAppMode('staging')).toMatchObject({
      appMode: 'invalid',
      ok: false,
      code: 'PAYSPLIT_SANDBOX_MODE_REQUIRED',
    });
  });

  it('decouples NODE_ENV=production from provider sandbox activation when PAYSPLIT_APP_MODE=sandbox', async () => {
    process.env['NODE_ENV'] = 'production';
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';

    const bytidFetch = vi.fn(async () =>
      jsonResponse({
        success: true,
        data: {
          id: 'ver_netlify_parity_001',
          status: 'verified',
          field_matches: { first_name: true, last_name: true },
        },
      }),
    );

    const bytid = new BytidKycProvider({
      apiKey: ` "${TEST_BYTID_SANDBOX_KEY}" `,
      fetchImpl: bytidFetch as unknown as typeof fetch,
    });
    const bytidCfg = bytid.getConfigurationStatus();
    expect(bytidCfg.configured).toBe(true);
    expect(bytidCfg.environment).toBe('sandbox');
    expect(bytidCfg.diagnosticCode).toBe('BYTID_SANDBOX_CONFIGURED');
    expect(bytidCfg.supportsSandboxSimulation).toBe(true);

    const bvnResult = await bytid.verifyIdentity({
      profileId: 'prof_netlify_1',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
    });
    expect(bvnResult.identityStatus).toBe('APPROVED');

    const hepaidFetch = vi.fn(async () =>
      jsonResponse({
        success: true,
        data: {
          id: 'va_netlify_001',
          reference: 'paysplit-sa-netlify',
          accountNumber: '9001234567',
          accountName: 'ADA OKAFOR - PAYSPLIT',
          bankName: 'Wema Bank',
          bankCode: '035',
          mode: 'Test',
        },
      }),
    );

    const hepaid = new HePaidSalaryCollectionProvider({
      apiKey: ` "${TEST_HEPAID_SANDBOX_KEY}" `,
      baseUrl: ` "${TEST_HEPAID_SANDBOX_URL}/" `,
      environment: 'sandbox',
      appMode: '"sandbox"',
      fetchImpl: hepaidFetch as unknown as typeof fetch,
    });
    expect(hepaid.isConfigured()).toBe(true);

    const va = await hepaid.provisionCollectionAccount({
      profileId: 'prof_netlify_1',
      reference: 'paysplit-sa-netlify',
      idempotencyKey: 'idem_netlify_001',
      email: 'ada@paysplit.test',
      firstName: 'Ada',
      lastName: 'Okafor',
      phoneNumber: '+2348031234567',
      currency: 'NGN',
    });
    expect(va.providerMode).toBe('Test');

    const payoutFetch = vi.fn(async () =>
      jsonResponse({
        success: true,
        data: [{ code: '058', name: 'GTBank' }],
      }),
    );

    const payoutProvider = new HePaidPayoutProvider({
      apiKey: ` '${TEST_HEPAID_SANDBOX_KEY}' `,
      baseUrl: TEST_HEPAID_SANDBOX_URL,
      environment: 'sandbox',
      appMode: 'sandbox',
      fetchImpl: payoutFetch as unknown as typeof fetch,
    });
    expect(payoutProvider.isConfigured()).toBe(true);
    const banks = await payoutProvider.listBanks();
    expect(banks).toHaveLength(1);
    expect(banks[0]?.code).toBe('058');
  });

  it('rejects live/unset PAYSPLIT_APP_MODE across Bytid, Dojah, HePaid Collection, and HePaid Payouts before any HTTP call', async () => {
    for (const appMode of [undefined, 'production', 'live', 'prod', 'staging']) {
      if (appMode === undefined) delete process.env['PAYSPLIT_APP_MODE'];
      else process.env['PAYSPLIT_APP_MODE'] = appMode;

      const bytidFetch = vi.fn();
      const bytid = new BytidKycProvider({
        apiKey: TEST_BYTID_SANDBOX_KEY,
        fetchImpl: bytidFetch as unknown as typeof fetch,
      });
      expect(bytid.isConfigured()).toBe(false);
      expect(bytid.getConfigurationStatus().diagnosticCode).toBe(
        'PAYSPLIT_SANDBOX_MODE_REQUIRED',
      );
      await expect(
        bytid.verifyIdentity({
          profileId: 'p1',
          identityType: 'BVN',
          identityNumber: '22234567891',
          expectedFirstName: 'Ada',
          expectedLastName: 'Okafor',
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(bytidFetch).not.toHaveBeenCalled();

      const dojahFetch = vi.fn();
      const dojah = new DojahKycProvider({
        appId: 'app_test_1',
        privateKey: 'sk_test_1',
        environment: 'sandbox',
        fetchImpl: dojahFetch as unknown as typeof fetch,
      });
      expect(dojah.isConfigured()).toBe(false);
      await expect(
        dojah.verifyIdentity({
          profileId: 'p1',
          identityType: 'BVN',
          identityNumber: '22234567891',
          expectedFirstName: 'Ada',
          expectedLastName: 'Okafor',
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_ONLY_ENFORCED', statusCode: 403 });
      expect(dojahFetch).not.toHaveBeenCalled();

      const hepaidFetch = vi.fn();
      const hepaid = new HePaidSalaryCollectionProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        environment: 'sandbox',
        fetchImpl: hepaidFetch as unknown as typeof fetch,
      });
      expect(hepaid.isConfigured()).toBe(false);
      await expect(
        hepaid.provisionCollectionAccount({
          profileId: 'p1',
          reference: 'ref_1',
          idempotencyKey: 'idem_1',
          email: 'ada@test.com',
          firstName: 'Ada',
          lastName: 'Okafor',
          phoneNumber: '+2348031234567',
          currency: 'NGN',
        }),
      ).rejects.toMatchObject({
        code: 'SANDBOX_ONLY_ENFORCED',
        statusCode: 403,
      });
      expect(hepaidFetch).not.toHaveBeenCalled();

      const payoutFetch = vi.fn();
      const payout = new HePaidPayoutProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        environment: 'sandbox',
        fetchImpl: payoutFetch as unknown as typeof fetch,
      });
      expect(payout.isConfigured()).toBe(false);
      await expect(payout.listBanks()).rejects.toMatchObject({
        code: 'SANDBOX_ONLY_ENFORCED',
        statusCode: 403,
      });
      expect(payoutFetch).not.toHaveBeenCalled();
    }
  });
});

describe('Batch A — Bytid Diagnostics & Safe Status Messages (Unit)', () => {
  it('classifies all 5 Bytid diagnostic states without leaking raw BYTID_API_KEY values', () => {
    const missing = new BytidKycProvider({
      apiKey: '  ""  ',
      appMode: 'sandbox',
    }).getConfigurationStatus();
    expect(missing.configured).toBe(false);
    expect(missing.diagnosticCode).toBe('MISSING_BYTID_API_KEY');

    const badPrefix = new BytidKycProvider({
      apiKey: 'secret_wrong_prefix_123456',
      appMode: 'sandbox',
    }).getConfigurationStatus();
    expect(badPrefix.configured).toBe(false);
    expect(badPrefix.diagnosticCode).toBe('INVALID_BYTID_API_KEY_FORMAT');
    expect(JSON.stringify(badPrefix)).not.toContain('secret_wrong_prefix_123456');

    const liveKey = new BytidKycProvider({
      apiKey: TEST_BYTID_LIVE_KEY,
      appMode: 'sandbox',
    }).getConfigurationStatus();
    expect(liveKey.configured).toBe(false);
    expect(liveKey.diagnosticCode).toBe('BYTID_LIVE_KEY_FORBIDDEN');
    expect(JSON.stringify(liveKey)).not.toContain(TEST_BYTID_LIVE_KEY);

    const wrongMode = new BytidKycProvider({
      apiKey: TEST_BYTID_SANDBOX_KEY,
      appMode: 'production',
    }).getConfigurationStatus();
    expect(wrongMode.configured).toBe(false);
    expect(wrongMode.diagnosticCode).toBe('PAYSPLIT_SANDBOX_MODE_REQUIRED');
    expect(JSON.stringify(wrongMode)).not.toContain(TEST_BYTID_SANDBOX_KEY);

    const ok = new BytidKycProvider({
      apiKey: `'${TEST_BYTID_SANDBOX_KEY}'`,
      appMode: '"sandbox"',
    }).getConfigurationStatus();
    expect(ok.configured).toBe(true);
    expect(ok.diagnosticCode).toBe('BYTID_SANDBOX_CONFIGURED');
    expect(ok.appMode).toBe('sandbox');
    expect(JSON.stringify(ok)).not.toContain(TEST_BYTID_SANDBOX_KEY);
  });
});

describe('Batch A — HePaid Collection & Payout Sandbox Enforcement (Unit)', () => {
  it('validates HePaid sandbox URLs and rejects HTTP, invalid hosts, or non-sandbox endpoints', () => {
    expect(validateHePaidSandboxBaseUrl(TEST_HEPAID_SANDBOX_URL)).toMatchObject({
      valid: true,
      baseUrl: TEST_HEPAID_SANDBOX_URL,
    });
    expect(
      validateHePaidSandboxBaseUrl('https://sandbox.hepaid.example'),
    ).toMatchObject({ valid: true, baseUrl: 'https://sandbox.hepaid.example' });

    expect(
      validateHePaidSandboxBaseUrl('http://sandbox.hepaid.example'),
    ).toMatchObject({ valid: false, code: 'HEPAID_INVALID_BASE_URL' });

    expect(validateHePaidSandboxBaseUrl('not-a-url')).toMatchObject({
      valid: false,
      code: 'HEPAID_INVALID_BASE_URL',
    });

    expect(
      validateHePaidSandboxBaseUrl('https://api.hepaid.com'),
    ).toMatchObject({ valid: false, code: 'HEPAID_LIVE_URL_FORBIDDEN' });
  });

  it('fails closed on unset/production HEPAID_ENV, live keys, Live responses, and Live webhooks', async () => {
    const saved = {
      PAYSPLIT_APP_MODE: process.env['PAYSPLIT_APP_MODE'],
      HEPAID_ENV: process.env['HEPAID_ENV'],
      HEPAID_API_KEY: process.env['HEPAID_API_KEY'],
      HEPAID_BASE_URL: process.env['HEPAID_BASE_URL'],
      HEPAID_WEBHOOK_SECRET: process.env['HEPAID_WEBHOOK_SECRET'],
    };

    try {
      process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
      delete process.env['HEPAID_ENV'];
      delete process.env['HEPAID_API_KEY'];
      delete process.env['HEPAID_BASE_URL'];

      // Unset HEPAID_ENV fails closed even if apiKey + sandbox baseUrl are provided
      const unsetEnvCollection = new HePaidSalaryCollectionProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      });
      expect(unsetEnvCollection.isConfigured()).toBe(false);
      expect(unsetEnvCollection.getConfigurationStatus().diagnosticCode).toBe(
        'HEPAID_ENV_REQUIRED',
      );

      const unsetEnvPayout = new HePaidPayoutProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      });
      expect(unsetEnvPayout.isConfigured()).toBe(false);
      expect(unsetEnvPayout.getConfigurationStatus().diagnosticCode).toBe(
        'HEPAID_ENV_REQUIRED',
      );

      // HEPAID_ENV="test" (HePaid's sandbox mode label) is accepted alongside "sandbox"
      process.env['HEPAID_ENV'] = 'test';
      const testEnvCollection = new HePaidSalaryCollectionProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      });
      expect(testEnvCollection.isConfigured()).toBe(true);
      expect(testEnvCollection.getConfigurationStatus()).toMatchObject({
        configured: true,
        environment: 'sandbox',
        diagnosticCode: 'HEPAID_SANDBOX_CONFIGURED',
        missingEnvVars: [],
      });

      const testEnvPayout = new HePaidPayoutProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      });
      expect(testEnvPayout.isConfigured()).toBe(true);
      expect(testEnvPayout.getConfigurationStatus()).toMatchObject({
        configured: true,
        environment: 'sandbox',
        diagnosticCode: 'HEPAID_SANDBOX_CONFIGURED',
        missingEnvVars: [],
      });

      // Unrecognized HEPAID_ENV values still fail closed
      process.env['HEPAID_ENV'] = 'staging';
      expect(testEnvCollection.isConfigured()).toBe(false);
      expect(testEnvCollection.getConfigurationStatus().diagnosticCode).toBe(
        'HEPAID_ENV_REQUIRED',
      );
      expect(testEnvPayout.isConfigured()).toBe(false);
      expect(testEnvPayout.getConfigurationStatus().diagnosticCode).toBe(
        'HEPAID_ENV_REQUIRED',
      );
      delete process.env['HEPAID_ENV'];

      // Live API prefixes rejected before HTTP call
      for (const liveKey of [
        'hp_live_123456',
        'sk_live_123456',
        'live_123456',
      ]) {
        const fetchMock = vi.fn();
        const coll = new HePaidSalaryCollectionProvider({
          apiKey: liveKey,
          baseUrl: TEST_HEPAID_SANDBOX_URL,
          environment: 'sandbox',
          appMode: 'sandbox',
          fetchImpl: fetchMock as unknown as typeof fetch,
        });
        expect(coll.isConfigured()).toBe(false);
        expect(coll.getConfigurationStatus().diagnosticCode).toBe(
          'HEPAID_LIVE_KEY_FORBIDDEN',
        );
        await expect(coll.verifyProductAuth()).rejects.toMatchObject({
          code: 'SANDBOX_ONLY_ENFORCED',
          statusCode: 403,
        });
        expect(fetchMock).not.toHaveBeenCalled();

        const payout = new HePaidPayoutProvider({
          apiKey: liveKey,
          baseUrl: TEST_HEPAID_SANDBOX_URL,
          environment: 'sandbox',
          appMode: 'sandbox',
          fetchImpl: fetchMock as unknown as typeof fetch,
        });
        expect(payout.isConfigured()).toBe(false);
        await expect(payout.getBalances()).rejects.toMatchObject({
          code: 'SANDBOX_ONLY_ENFORCED',
          statusCode: 403,
        });
        expect(fetchMock).not.toHaveBeenCalled();
      }

      // Live mode response from provider rejected
      const liveRespCollection = new HePaidSalaryCollectionProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        environment: 'sandbox',
        appMode: 'sandbox',
        webhookSecret: TEST_HEPAID_WEBHOOK_SECRET,
        fetchImpl: (async () =>
          jsonResponse({
            success: true,
            data: {
              productId: 'prod_live',
              productName: 'PaySplit Live',
              organizationId: 'org_1',
              organizationName: 'PaySplit',
              mode: 'Live',
              keyKind: 'Secret',
            },
          })) as unknown as typeof fetch,
      });
      await expect(liveRespCollection.verifyProductAuth()).rejects.toMatchObject(
        {
          code: 'SANDBOX_ONLY_ENFORCED',
          statusCode: 403,
        },
      );

      // Live payment webhook payload rejected
      const nowSec = Math.floor(Date.now() / 1000);
      const livePayBody = Buffer.from(
        JSON.stringify({
          id: 'evt_live_pay_1',
          type: 'virtual_account.credited',
          mode: 'Live',
          createdAt: new Date(nowSec * 1000).toISOString(),
          data: {
            transaction: {
              id: 'tx_1',
              reference: 'ref_1',
              status: 'Succeeded',
              amount: 100000,
              currency: 'NGN',
            },
            virtualAccount: { reference: 'paysplit-sa-1' },
          },
        }),
        'utf8',
      );
      await expect(
        liveRespCollection.parsePaymentWebhook(
          livePayBody,
          {
            'hepaid-signature': signHePaidWebhook(
              livePayBody,
              TEST_HEPAID_WEBHOOK_SECRET,
              nowSec,
            ),
            'hepaid-event-id': 'evt_live_pay_1',
            'hepaid-event-type': 'virtual_account.credited',
          },
          nowSec * 1000,
        ),
      ).rejects.toMatchObject({
        code: 'SANDBOX_ONLY_ENFORCED',
        statusCode: 403,
      });

      // Live payout resolve & Live transfer webhook rejected
      const livePayout = new HePaidPayoutProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        environment: 'sandbox',
        appMode: 'sandbox',
        webhookSecret: TEST_HEPAID_WEBHOOK_SECRET,
        fetchImpl: (async () =>
          jsonResponse({
            success: true,
            data: {
              mode: 'Live',
              accountName: 'LIVE ACCOUNT',
              accountNumber: '0123456789',
              bankCode: '058',
            },
          })) as unknown as typeof fetch,
      });
      await expect(
        livePayout.resolveBankAccount({
          bankCode: '058',
          accountNumber: '0123456789',
        }),
      ).rejects.toMatchObject({
        code: 'SANDBOX_ONLY_ENFORCED',
        statusCode: 403,
      });

      const liveTransferBody = Buffer.from(
        JSON.stringify({
          id: 'evt_live_tr_1',
          type: 'transfer.succeeded',
          mode: 'Live',
          createdAt: new Date(nowSec * 1000).toISOString(),
          data: {
            transfer: {
              id: 'tr_1',
              reference: 'PS-TR-1',
              status: 'Succeeded',
              amount: 500000,
              currency: 'NGN',
            },
          },
        }),
        'utf8',
      );
      await expect(
        livePayout.parseTransferWebhook(
          liveTransferBody,
          {
            'hepaid-signature': signHePaidWebhook(
              liveTransferBody,
              TEST_HEPAID_WEBHOOK_SECRET,
              nowSec,
            ),
            'hepaid-event-id': 'evt_live_tr_1',
            'hepaid-event-type': 'transfer.succeeded',
          },
          nowSec * 1000,
        ),
      ).rejects.toMatchObject({
        code: 'SANDBOX_ONLY_ENFORCED',
        statusCode: 403,
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('rejects weak or missing PAYOUT_CONFIRMATION_HMAC_SECRET values', () => {
    expect(validateStrongHmacSecret(undefined, 32)).toEqual({
      valid: false,
      reason: 'missing',
    });
    expect(validateStrongHmacSecret('too_short_secret', 32)).toEqual({
      valid: false,
      reason: 'too_short',
    });
    expect(
      validateStrongHmacSecret(` "${TEST_PAYOUT_CONFIRM_SECRET}" `, 32),
    ).toEqual({
      valid: true,
      secret: TEST_PAYOUT_CONFIRM_SECRET,
    });
  });
});

describe('Batch A — Integration: KYC Diagnostics, Historical Passport Read & Payout Confirmation Secret', () => {

  const savedEnv = {
    PAYSPLIT_APP_MODE: process.env['PAYSPLIT_APP_MODE'],
    HEPAID_ENV: process.env['HEPAID_ENV'],
    BYTID_API_KEY: process.env['BYTID_API_KEY'],
    KYC_PROVIDER: process.env['KYC_PROVIDER'],
    PAYOUT_CONFIRMATION_HMAC_SECRET:
      process.env['PAYOUT_CONFIRMATION_HMAC_SECRET'],
    KYC_IDENTIFIER_HMAC_SECRET: process.env['KYC_IDENTIFIER_HMAC_SECRET'],
    ADMIN_BOOTSTRAP_SECRET: process.env['ADMIN_BOOTSTRAP_SECRET'],
    HEPAID_WEBHOOK_SECRET: process.env['HEPAID_WEBHOOK_SECRET'],
  };

  beforeAll(() => {
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
    process.env['HEPAID_ENV'] = 'sandbox';
    process.env['KYC_IDENTIFIER_HMAC_SECRET'] =
      'kyc_hmac_secret_distinct_min_32_characters_001';
    process.env['PAYOUT_CONFIRMATION_HMAC_SECRET'] = TEST_PAYOUT_CONFIRM_SECRET;
  });

  afterEach(() => {
    resetKycVerificationProvider();
    resetExternalPayoutProviderForTests();
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
    process.env['HEPAID_ENV'] = 'sandbox';
    process.env['PAYOUT_CONFIRMATION_HMAC_SECRET'] = TEST_PAYOUT_CONFIRM_SECRET;
  });

  afterAll(() => {
    resetKycVerificationProvider();
    resetExternalPayoutProviderForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function registerCustomer(opts: {
    emailPrefix: string;
    role?: 'customer' | 'admin';
  }) {
    const email = `${opts.emailPrefix}_${runSuffix}@batcha.paysplit.test`;
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        firstName: 'Adaeze',
        lastName: 'Okafor',
        email,
        password: 'StrongPassword!2026',
        confirmPassword: 'StrongPassword!2026',
      });
    expect(reg.status).toBe(201);
    const profileId = reg.body.data.profile.id as string;
    const sessionToken = reg.body.sessionToken as string;
    const token = new URL(
      reg.body.previewVerificationPath as string,
      'http://localhost:3000',
    ).searchParams.get('token')!;
    await request(app)
      .post('/api/v1/auth/verify-email')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ token })
      .expect(200);
    await request(app)
      .post('/api/v1/onboarding/profile-basics')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ countryCode: 'NG', phoneNumber: '08031234567' })
      .expect(200);

    if (opts.role === 'admin') {
      await withSystemAuthDbContext(async (tx) => {
        await tx
          .update(userRoles)
          .set({ role: 'admin' })
          .where(eq(userRoles.profileId, profileId));
      });
    }

    return { profileId, sessionToken };
  }

  it('exposes accurate KYC diagnosticCode via GET /api/v1/kyc/status, rejects PASSPORT verification, and safely reads historical PASSPORT rows', async () => {
    const { profileId, sessionToken } = await registerCustomer({
      emailPrefix: 'kyc_diag',
    });

    // 1. Missing key diagnostic (no secret leakage)
    setKycVerificationProvider(
      new BytidKycProvider({ apiKey: '', appMode: 'sandbox' }),
    );
    let statusRes = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.provider.diagnosticCode).toBe(
      'MISSING_BYTID_API_KEY',
    );
    expect(statusRes.body.data.provider.supportedIdentityTypes).toEqual([
      'BVN',
      'NIN',
    ]);

    // 2. Live key blocked diagnostic without leaking key value
    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: TEST_BYTID_LIVE_KEY,
        appMode: 'sandbox',
      }),
    );
    statusRes = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(statusRes.body.data.provider.diagnosticCode).toBe(
      'BYTID_LIVE_KEY_FORBIDDEN',
    );
    expect(JSON.stringify(statusRes.body)).not.toContain(TEST_BYTID_LIVE_KEY);

    // 3. Configured sandbox diagnostic
    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: ` "${TEST_BYTID_SANDBOX_KEY}" `,
        appMode: 'sandbox',
      }),
    );
    statusRes = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(statusRes.body.data.provider.configured).toBe(true);
    expect(statusRes.body.data.provider.diagnosticCode).toBe(
      'BYTID_SANDBOX_CONFIGURED',
    );
    expect(JSON.stringify(statusRes.body)).not.toContain(TEST_BYTID_SANDBOX_KEY);

    // 4. Active PASSPORT submission rejected cleanly at HTTP and service boundaries
    const passportRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        identityType: 'PASSPORT',
        passportMode: 'nigerian_registry',
        identityNumber: 'A12345678',
      });
    expect(passportRes.status).toBe(400);
    expect(passportRes.body.code).toBe('VALIDATION_ERROR');
    await expect(
      submitNigerianIdentityVerification(
        { profileId, role: 'customer' },
        { identityType: 'PASSPORT', identityNumber: 'A12345678' },
      ),
    ).rejects.toMatchObject({ code: 'PASSPORT_KYC_DISABLED', statusCode: 400 });

    // 5. Historical 'PASSPORT' database record remains safely readable without crashing
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(kycVerifications)
        .set({
          identityType: 'PASSPORT',
          identityStatus: 'PENDING_REVIEW',
          overallStatus: 'PENDING_REVIEW',
          status: 'in_review',
          identityMaskedValue: '*******5678',
          providerName: 'bytid',
          providerReference: 'doc:legacy_passport_001',
        })
        .where(eq(kycVerifications.profileId, profileId));
    });

    const historicalRes = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(historicalRes.status).toBe(200);
    expect(historicalRes.body.data.kyc.identityType).toBe('PASSPORT');
    expect(historicalRes.body.data.kyc.identityMaskedValue).toBe('*******5678');
    expect(historicalRes.body.data.kyc.overallStatus).toBe('PENDING_REVIEW');
  });

  it('requires dedicated PAYOUT_CONFIRMATION_HMAC_SECRET >= 32 chars and ignores fallback secrets', async () => {
    const admin = await registerCustomer({
      emailPrefix: 'payout_admin',
      role: 'admin',
    });
    const customer = await registerCustomer({
      emailPrefix: 'payout_cust',
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/banks/resolve')) {
        return jsonResponse({
          success: true,
          data: {
            mode: 'Test',
            accountName: 'ADAEZE OKAFOR',
            accountNumber: '0123456789',
            bankCode: '058',
          },
        });
      }
      if (url.includes('/v1/balances')) {
        return jsonResponse({
          success: true,
          data: [
            {
              mode: 'Test',
              currency: 'NGN',
              availableBalance: 5_000_000,
              ledgerBalance: 5_000_000,
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    setExternalPayoutProviderForTests(
      new HePaidPayoutProvider({
        apiKey: TEST_HEPAID_SANDBOX_KEY,
        baseUrl: TEST_HEPAID_SANDBOX_URL,
        environment: 'sandbox',
        appMode: 'sandbox',
        webhookSecret: TEST_HEPAID_WEBHOOK_SECRET,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    const salaryAccountId = await withSystemAuthDbContext(async (tx) => {
      const now = new Date();
      await tx
        .update(profiles)
        .set({ accountStatus: 'active', updatedAt: now })
        .where(eq(profiles.id, customer.profileId));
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
        .where(eq(kycVerifications.profileId, customer.profileId));
      await tx
        .update(onboardingProgress)
        .set({
          kycIdentityCompleted: true,
          kycLivenessCompleted: true,
          currentStep: 'completed',
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(onboardingProgress.profileId, customer.profileId));
      const [acct] = await tx
        .insert(salaryCollectionAccounts)
        .values({
          profileId: customer.profileId,
          status: 'active',
          currency: 'NGN',
          providerName: 'hepaid',
          providerReference: `paysplit-sa-${customer.profileId.slice(0, 8)}`,
          providerAccountId: `va_${customer.profileId.slice(0, 8)}`,
          providerMode: 'Test',
          accountNumber: '9001234568',
          accountName: 'ADAEZE OKAFOR - PAYSPLIT',
          bankName: 'Wema Bank',
          bankCode: '035',
          provisionedAt: now,
          lastSyncedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: salaryCollectionAccounts.profileId,
          set: {
            status: 'active',
            providerName: 'hepaid',
            providerReference: `paysplit-sa-${customer.profileId.slice(0, 8)}`,
            providerAccountId: `va_${customer.profileId.slice(0, 8)}`,
            providerMode: 'Test',
            accountNumber: '9001234568',
            accountName: 'ADAEZE OKAFOR - PAYSPLIT',
            bankName: 'Wema Bank',
            bankCode: '035',
            provisionedAt: now,
            lastSyncedAt: now,
            updatedAt: now,
          },
        })
        .returning({ id: salaryCollectionAccounts.id });
      return acct!.id;
    });

    const benRes = await request(app)
      .post('/api/v1/beneficiaries')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        bankName: 'GTBank',
        bankCode: '058',
        accountNumber: '0123456789',
        accountName: 'Adaeze Okafor',
        category: 'Rent',
        defaultNarration: 'Monthly rent',
      });
    expect(benRes.status).toBe(201);
    const beneficiaryId = benRes.body.data.id as string;

    const ruleRes = await request(app)
      .post('/api/v1/split-rules')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        name: 'Landlord Rent',
        priority: 1,
        destinationType: 'beneficiary',
        beneficiaryId,
        allocationMethod: 'fixed',
        allocationAmountOrPercent: 5000,
        status: 'active',
        confirmActivation: true,
      });
    expect(ruleRes.status).toBe(201);

    const inflowRef = `HP_SAL_BATCHA_${runSuffix}`;
    const inflowId = await withSystemAuthDbContext(async (tx) => {
      const [inflow] = await tx
        .insert(salaryInflows)
        .values({
          profileId: customer.profileId,
          salaryAccountId,
          providerName: 'hepaid',
          providerEventId: `evt_${inflowRef}`,
          providerTransactionId: `tx_${inflowRef}`,
          providerTransactionRef: inflowRef,
          providerMode: 'Test',
          grossAmountMinor: 1_000_000,
          providerFeeMinor: 0,
          netAmountMinor: 1_000_000,
          amountMinor: 1_000_000,
          currency: 'NGN',
          status: 'confirmed',
          payerName: 'Acme Test',
          confirmedAt: new Date(),
        })
        .returning({ id: salaryInflows.id });

      const clearingAccount = await ensureSystemLedgerAccount(tx, {
        accountType: 'provider_collection_clearing',
        providerName: 'hepaid',
        providerMode: 'Test',
        currency: 'NGN',
      });

      await postDoubleEntryJournal(tx, {
        journalType: 'salary_inflow',
        currency: 'NGN',
        legs: [
          {
            ownerScope: 'system',
            ledgerAccountId: clearingAccount.id,
            relatedProfileId: customer.profileId,
            reference: `CLR-${inflowRef}`,
            direction: 'debit',
            entryType: 'salary_inflow',
            category: 'Salary Inflow Clearing',
            destinationType: 'provider_collection_clearing',
            destinationId: clearingAccount.id,
            destinationLabel: clearingAccount.name,
            amountMinor: 1_000_000,
          },
          {
            ownerScope: 'customer',
            profileId: customer.profileId,
            reference: `SAL-${inflowRef}`,
            direction: 'credit',
            entryType: 'salary_inflow',
            category: 'Salary Inflow',
            destinationType: 'salary_account',
            destinationId: salaryAccountId,
            destinationLabel: 'Dedicated Salary Account',
            amountMinor: 1_000_000,
          },
        ],
      });

      return inflow!.id;
    });

    const execRes = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ inflowId });
    expect(execRes.status).toBe(201);
    const reservationId = execRes.body.data.beneficiaryReservations[0]
      .reservationId as string;

    // Other secrets present, dedicated secret missing -> must fail closed 503
    delete process.env['PAYOUT_CONFIRMATION_HMAC_SECRET'];
    process.env['ADMIN_BOOTSTRAP_SECRET'] = 'admin_boot_secret_at_least_32_chars_long';
    process.env['HEPAID_WEBHOOK_SECRET'] = TEST_HEPAID_WEBHOOK_SECRET;

    const missingSecretRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ bankCode: '058' });
    expect(missingSecretRes.status).toBe(503);
    expect(missingSecretRes.body.code).toBe(
      'PAYOUT_CONFIRMATION_SECRET_UNCONFIGURED',
    );

    // Too short dedicated secret -> must fail closed 503
    process.env['PAYOUT_CONFIRMATION_HMAC_SECRET'] = 'short_secret';
    const shortSecretRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ bankCode: '058' });
    expect(shortSecretRes.status).toBe(503);
    expect(shortSecretRes.body.code).toBe(
      'PAYOUT_CONFIRMATION_SECRET_UNCONFIGURED',
    );

    // Valid dedicated secret >= 32 chars issues token
    process.env['PAYOUT_CONFIRMATION_HMAC_SECRET'] = TEST_PAYOUT_CONFIRM_SECRET;
    const verifiedRes = await request(app)
      .post(
        `/api/v1/admin/payouts/reservations/${reservationId}/verify-beneficiary`,
      )
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ bankCode: '058' });
    expect(verifiedRes.status).toBe(200);
    const confirmationToken = verifiedRes.body.data.confirmationToken as string;
    expect(typeof confirmationToken).toBe('string');

    // Secret rotated / removed invalidates previously issued tokens and fails closed
    process.env['PAYOUT_CONFIRMATION_HMAC_SECRET'] =
      'different_payout_confirm_secret_at_least_32_chars';
    const wrongSigRes = await request(app)
      .post(`/api/v1/admin/payouts/reservations/${reservationId}/initiate`)
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        confirmationToken,
        confirmedBeneficiaryName: 'ADAEZE OKAFOR',
      });
    expect(wrongSigRes.status).toBe(403);
    expect(wrongSigRes.body.code).toBe('INVALID_CONFIRMATION_TOKEN');
  });
});
