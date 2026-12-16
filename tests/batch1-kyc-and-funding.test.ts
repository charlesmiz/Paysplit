import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { isSafeInternalRedirect } from '../src/components/auth/LoginView.tsx';
import {
  setTestDbOverrideForVitest,
  withSystemAuthDbContext,
} from '../src/db/index.ts';
import {
  allocationExecutions,
  kycVerifications,
  ledgerAccounts,
  ledgerTransactions,
  paymentWebhookEvents,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  userRoles,
} from '../src/db/schema.ts';
import {
  resetKycVerificationProvider,
  setKycVerificationProvider,
} from '../src/modules/kyc/kyc-provider.registry.ts';
import { BytidKycProvider } from '../src/modules/kyc/providers/bytid.provider.ts';
import {
  computeHePaidWebhookSignature,
  HePaidSalaryCollectionProvider,
} from '../src/modules/salary-accounts/providers/hepaid.provider.ts';
import {
  resetSalaryCollectionProvider,
  setSalaryCollectionProvider,
} from '../src/modules/salary-accounts/salary-provider.registry.ts';
import {
  isNigeriaCountryCode,
  normalizeCountryCode,
} from '../src/shared/constants/countries.ts';
import {
  createIsolatedMigratedPgliteDb,
  type IsolatedMigratedTestDb,
} from './helpers/pglite-test-db.ts';

const TEST_BYTID_SANDBOX_KEY = 'uvk_test_batch1_sandbox_key_123456';
const TEST_BYTID_LIVE_KEY = 'uvk_live_batch1_live_key_123456';
const TEST_HEPAID_WEBHOOK_SECRET = 'whsec_batch1_hepaid_test_secret_12345';
const TEST_HEPAID_PRODUCT_ID = 'prod_batch1_test_001';
const TEST_HEPAID_BASE_URL = 'https://sandbox.hepaid.test';
// Valid base64 PNG data URI exceeding MIN_SELFIE_BASE64_LENGTH (100 chars)
const SAMPLE_PASSPORT_DATA_URI = `data:image/png;base64,${Buffer.from(
  'PAYSPLIT_SANDBOX_PASSPORT_BIODATA_SAMPLE_IMAGE_BYTES_FOR_UNIT_AND_INTEGRATION_TESTS_0123456789ABCDEF',
  'utf8',
).toString('base64')}`;

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Batch 1 — Country Normalization & Safe Redirect Utilities', () => {
  it('normalizes Nigeria aliases to canonical NG without ever inferring from phone numbers', () => {
    expect(normalizeCountryCode('NG')).toBe('NG');
    expect(normalizeCountryCode('ng')).toBe('NG');
    expect(normalizeCountryCode('  Nigeria  ')).toBe('NG');
    expect(normalizeCountryCode('NGA')).toBe('NG');
    expect(isNigeriaCountryCode('Nigeria')).toBe(true);
    expect(isNigeriaCountryCode('nga')).toBe(true);

    expect(normalizeCountryCode('GB')).toBe('GB');
    expect(normalizeCountryCode('United Kingdom')).toBe('GB');
    expect(isNigeriaCountryCode('GB')).toBe(false);
    expect(normalizeCountryCode(null)).toBeNull();
    expect(normalizeCountryCode('')).toBeNull();
    expect(normalizeCountryCode('+2348031234567')).toBeNull();
  });

  it('validates safe internal redirect targets for hosted liveness return', () => {
    expect(isSafeInternalRedirect('/onboarding/kyc?liveness_return=1')).toBe(
      true,
    );
    expect(isSafeInternalRedirect('/dashboard')).toBe(true);
    expect(isSafeInternalRedirect(null)).toBe(false);
    expect(isSafeInternalRedirect('https://evil.example.com/onboarding/kyc')).toBe(
      false,
    );
    expect(isSafeInternalRedirect('//evil.example.com/onboarding/kyc')).toBe(
      false,
    );
    expect(isSafeInternalRedirect('/admin/dashboard')).toBe(false);
    expect(isSafeInternalRedirect('javascript:alert(1)')).toBe(false);
  });
});

describe('Batch 1 — HePaid Webhook Fee-Bearer Calculation Fix (Unit)', () => {
  it('computes gross = amount + fee when feeBearer is Customer and amountPaid is omitted or null', async () => {
    const provider = new HePaidSalaryCollectionProvider({
      apiKey: 'hepaid_test_key',
      webhookSecret: TEST_HEPAID_WEBHOOK_SECRET,
      environment: 'sandbox',
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });

    const nowSec = Math.floor(Date.now() / 1000);

    for (const amountPaidValue of [undefined, null] as const) {
      const eventId = `evt_fee_bearer_${amountPaidValue === null ? 'null' : 'omitted'}`;
      const txPayload: Record<string, unknown> = {
        id: 'tx_fee_bearer_001',
        reference: 'HEPAID-FEE-BEARER-001',
        status: 'Succeeded',
        source: 'VirtualAccount',
        amount: 25_000_000, // NGN 250,000 net credit
        fee: 100_000, // NGN 1,000 customer-borne fee
        feeBearer: 'Customer',
        currency: 'NGN',
        senderName: 'Acme Payroll Ltd',
      };
      if (amountPaidValue === null) {
        txPayload['amountPaid'] = null;
      }

      const payload = {
        id: eventId,
        type: 'virtual_account.credited',
        mode: 'Test',
        createdAt: new Date(nowSec * 1000).toISOString(),
        data: {
          productId: TEST_HEPAID_PRODUCT_ID,
          transaction: txPayload,
          virtualAccount: {
            id: 'va_fee_001',
            reference: 'paysplit-sa-fee-001',
            accountNumber: '9001234567',
          },
        },
      };

      const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
      const signature = computeHePaidWebhookSignature(
        rawBody,
        TEST_HEPAID_WEBHOOK_SECRET,
        nowSec,
      );

      const parsed = await provider.parsePaymentWebhook(
        rawBody,
        {
          'hepaid-signature': signature,
          'hepaid-event-id': eventId,
          'hepaid-event-type': 'virtual_account.credited',
        },
        nowSec * 1000,
      );

      expect(parsed.isCreditEvent).toBe(true);
      expect(parsed.grossAmountMinor).toBe(25_100_000);
      expect(parsed.providerFeeMinor).toBe(100_000);
      expect(parsed.netAmountMinor).toBe(25_000_000);
      expect(parsed.feeBearer).toBe('Customer');
    }
  });
});

describe('Batch 1 — Bytid International Passport Document Inspection Sandbox (Unit)', () => {
  const originalNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env['NODE_ENV'];
    } else {
      process.env['NODE_ENV'] = originalNodeEnv;
    }
  });

  const outcomeExpectations: Array<{
    outcome:
      | 'verified'
      | 'unreadable'
      | 'expired'
      | 'tampered'
      | 'not_in_registry'
      | 'other_person'
      | 'face_mismatch';
    expectedStatus: 'APPROVED' | 'REJECTED';
  }> = [
    { outcome: 'verified', expectedStatus: 'APPROVED' },
    { outcome: 'unreadable', expectedStatus: 'REJECTED' },
    { outcome: 'expired', expectedStatus: 'REJECTED' },
    { outcome: 'tampered', expectedStatus: 'REJECTED' },
    { outcome: 'not_in_registry', expectedStatus: 'REJECTED' },
    { outcome: 'other_person', expectedStatus: 'REJECTED' },
    { outcome: 'face_mismatch', expectedStatus: 'REJECTED' },
  ];

  it.each(outcomeExpectations)(
    'maps Bytid /v1/documents/verify sandbox_outcome=$outcome cleanly with verify_with_registry=false',
    async ({ outcome, expectedStatus }) => {
      process.env['NODE_ENV'] = 'test';
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe('https://api.bytid.com/v1/documents/verify');
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body['document_type']).toBe('passport');
        expect(body['verify_with_registry']).toBe(false);
        expect(body['sandbox_outcome']).toBe(outcome);
        expect(typeof body['front_image']).toBe('string');

        const isVerified = outcome === 'verified';
        return jsonResponse({
          success: true,
          data: {
            id: `doc_ver_${outcome}`,
            status: isVerified ? 'verified' : outcome,
            outcome,
            reason: isVerified ? undefined : `Simulated outcome: ${outcome}`,
            extracted_data: {
              document_number: 'P98765432',
              first_name: 'Ada',
              last_name: 'Okafor',
            },
          },
        });
      });

      const provider = new BytidKycProvider({
        apiKey: TEST_BYTID_SANDBOX_KEY,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const result = await provider.verifyIdentity({
        profileId: 'prof_doc_unit_1',
        identityType: 'PASSPORT',
        passportMode: 'document_inspection',
        documentImageBase64: SAMPLE_PASSPORT_DATA_URI,
        sandboxOutcome: outcome,
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      });

      expect(result.identityStatus).toBe(expectedStatus);
      expect(result.providerReference.startsWith('doc:')).toBe(true);
      expect(result.registryVerified).toBe(false);
      expect(result.verificationMethod).toBe('document_inspection');
      if (expectedStatus === 'APPROVED') {
        expect(result.maskedIdentifier).toBe('*******5432');
      }
    },
  );

  it('blocks sandbox_outcome with 403 SANDBOX_SIMULATION_FORBIDDEN outside PAYSPLIT_APP_MODE=sandbox or with live Bytid keys', async () => {
    const prevAppMode = process.env['PAYSPLIT_APP_MODE'];
    try {
      const liveProvider = new BytidKycProvider({
        apiKey: TEST_BYTID_LIVE_KEY,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      });

      await expect(
        liveProvider.verifyIdentity({
          profileId: 'prof_live_1',
          identityType: 'PASSPORT',
          passportMode: 'document_inspection',
          documentImageBase64: SAMPLE_PASSPORT_DATA_URI,
          sandboxOutcome: 'verified',
          expectedFirstName: 'Ada',
          expectedLastName: 'Okafor',
        }),
      ).rejects.toMatchObject({
        code: 'SANDBOX_ONLY_ENFORCED',
        statusCode: 403,
      });

      process.env['NODE_ENV'] = 'production';
      process.env['PAYSPLIT_APP_MODE'] = 'production';
      const sandboxKeyInLiveAppMode = new BytidKycProvider({
        apiKey: TEST_BYTID_SANDBOX_KEY,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      });

      await expect(
        sandboxKeyInLiveAppMode.verifyIdentity({
          profileId: 'prof_prod_1',
          identityType: 'PASSPORT',
          passportMode: 'document_inspection',
          documentImageBase64: SAMPLE_PASSPORT_DATA_URI,
          sandboxOutcome: 'verified',
          expectedFirstName: 'Ada',
          expectedLastName: 'Okafor',
        }),
      ).rejects.toMatchObject({
        code: 'SANDBOX_ONLY_ENFORCED',
        statusCode: 403,
      });
    } finally {
      if (prevAppMode === undefined) delete process.env['PAYSPLIT_APP_MODE'];
      else process.env['PAYSPLIT_APP_MODE'] = prevAppMode;
    }
  });
});

describe('Batch 1 — Full End-to-End Integration (Isolated PGlite + RLS)', () => {
  let isolatedDb: IsolatedMigratedTestDb;
  const app = createExpressApp();
  const savedEnv = {
    NODE_ENV: process.env['NODE_ENV'],
    PAYSPLIT_APP_MODE: process.env['PAYSPLIT_APP_MODE'],
    HEPAID_ENV: process.env['HEPAID_ENV'],
    ENABLE_SANDBOX_ADMIN_DEPOSIT: process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'],
    APP_URL: process.env['APP_URL'],
    KYC_IDENTIFIER_HMAC_SECRET: process.env['KYC_IDENTIFIER_HMAC_SECRET'],
  };

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
    process.env['HEPAID_ENV'] = 'sandbox';
    delete process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'];
    process.env['APP_URL'] = 'http://localhost:3000';
    process.env['KYC_IDENTIFIER_HMAC_SECRET'] =
      'batch1_test_hmac_secret_min_32_characters_long_001';
    isolatedDb = await createIsolatedMigratedPgliteDb();
    setTestDbOverrideForVitest(isolatedDb.db);
  });

  afterEach(() => {
    resetKycVerificationProvider();
    resetSalaryCollectionProvider();
    process.env['NODE_ENV'] = 'test';
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
    process.env['HEPAID_ENV'] = 'sandbox';
    delete process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'];
  });

  afterAll(async () => {
    setTestDbOverrideForVitest(null);
    await isolatedDb.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function registerAndVerifyUser(opts: {
    firstName: string;
    lastName: string;
    email: string;
    role?: 'customer' | 'admin' | 'super_admin';
  }) {
    const password = 'ValidPassword!99';
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        firstName: opts.firstName,
        lastName: opts.lastName,
        email: opts.email,
        password,
        confirmPassword: password,
      });
    expect(regRes.status).toBe(201);
    const profileId = regRes.body.data.profile.id as string;
    const sessionToken = regRes.body.sessionToken as string;

    const previewPath = regRes.body.previewVerificationPath as string;
    const token = new URL(`http://localhost${previewPath}`).searchParams.get(
      'token',
    )!;
    const verifyRes = await request(app)
      .post('/api/v1/auth/verify-email')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ token });
    expect(verifyRes.status).toBe(200);

    if (opts.role && opts.role !== 'customer') {
      await withSystemAuthDbContext(async (tx) => {
        await tx
          .update(userRoles)
          .set({ role: opts.role! })
          .where(eq(userRoles.profileId, profileId));
      });
    }

    return { profileId, sessionToken };
  }

  async function promoteCustomerToActiveSalaryAccount(opts: {
    profileId: string;
    providerMode?: 'Test' | 'Live';
    providerReference?: string;
    accountNumber?: string;
    kycApproved?: boolean;
  }) {
    const now = new Date();
    const providerReference =
      opts.providerReference ?? `paysplit-sa-${opts.profileId.slice(0, 8)}`;
    const accountNumber =
      opts.accountNumber ??
      `9${String(Math.floor(100_000_000 + Math.random() * 899_999_999))}`;

    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(profiles)
        .set({
          countryCode: 'NG',
          phoneNumber: '+2348031234567',
          accountStatus: 'active',
          updatedAt: now,
        })
        .where(eq(profiles.id, opts.profileId));

      if (opts.kycApproved !== false) {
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
          .where(eq(kycVerifications.profileId, opts.profileId));
      }

      await tx
        .insert(salaryCollectionAccounts)
        .values({
          profileId: opts.profileId,
          accountPurpose: 'salary_collection',
          status: 'active',
          currency: 'NGN',
          providerName: 'hepaid',
          providerReference,
          providerAccountId: `va_${opts.profileId.slice(0, 8)}`,
          providerProductId: TEST_HEPAID_PRODUCT_ID,
          providerMode: opts.providerMode ?? 'Test',
          accountNumber,
          accountName: 'BATCH ONE CUSTOMER - PAYSPLIT',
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
            providerMode: opts.providerMode ?? 'Test',
            providerReference,
            accountNumber,
            updatedAt: now,
          },
        });
    });

    return { providerReference, accountNumber };
  }

  it('recovers non-NG country via PATCH /api/v1/profile ("Nigeria" -> "NG") and completes BVN KYC while rejecting PASSPORT', async () => {
    const { profileId, sessionToken } = await registerAndVerifyUser({
      firstName: 'Ada',
      lastName: 'Okafor',
      email: 'ada.bvn.recovery@batch1.paysplit.test',
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url === 'https://api.bytid.com/v1/identity/bvn' ||
        url === 'https://api.bytid.com/v1/identity/bvn/face-match'
      ) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body['bvn'] ?? body['id_number']).toBe('22234567891');
        const hasLiveness =
          url.endsWith('/face-match') ||
          typeof body['liveness_session_id'] === 'string';
        return jsonResponse({
          success: true,
          data: {
            id: hasLiveness
              ? 'ver_ng_bvn_face_01'
              : 'ver_ng_bvn_id_01',
            status: 'verified',
            field_matches: {
              first_name: true,
              last_name: true,
            },
            ...(hasLiveness
              ? {
                  face_match: {
                    status: 'matched',
                    score: 97.4,
                    liveness: 'passed',
                  },
                }
              : {}),
          },
        });
      }
      if (url === 'https://api.bytid.com/v1/liveness/sessions') {
        return jsonResponse({
          success: true,
          data: {
            id: 'live_sess_bvn_001',
            session_id: 'live_sess_bvn_001',
            url: 'https://liveness.bytid.com/s/live_sess_bvn_001',
            status: 'pending',
            usable_for_face_match: false,
          },
        });
      }
      if (url === 'https://api.bytid.com/v1/liveness/sessions/live_sess_bvn_001') {
        return jsonResponse({
          success: true,
          data: {
            id: 'live_sess_bvn_001',
            session_id: 'live_sess_bvn_001',
            status: 'passed',
            usable_for_face_match: true,
            score: 98.5,
          },
        });
      }
      throw new Error(`Unexpected Bytid URL: ${url}`);
    });

    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: TEST_BYTID_SANDBOX_KEY,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    // Initially profile basics not saved -> BVN blocked with PROFILE_BASICS_REQUIRED
    const blockedUnsetRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        identityType: 'BVN',
        identityNumber: '22234567891',
      });
    expect(blockedUnsetRes.status).toBe(400);
    expect(blockedUnsetRes.body.code).toBe('PROFILE_BASICS_REQUIRED');

    // Save non-Nigerian country first -> Nigerian BVN blocked with UNSUPPORTED_KYC_REGION
    await request(app)
      .post('/api/v1/onboarding/profile-basics')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        countryCode: 'GB',
        phoneNumber: '+447700900111',
      });

    const blockedGbRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        identityType: 'BVN',
        identityNumber: '22234567891',
      });
    expect(blockedGbRes.status).toBe(400);
    expect(blockedGbRes.body.code).toBe('UNSUPPORTED_KYC_REGION');

    // Recover by updating country via PATCH /api/v1/profile with alias "Nigeria"
    const patchRes = await request(app)
      .patch('/api/v1/profile')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        firstName: 'Ada',
        lastName: 'Okafor',
        countryCode: 'Nigeria',
        phoneNumber: '+2348031234567',
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.profile.countryCode).toBe('NG');
    expect(patchRes.body.data.onboarding.profileBasicsCompleted).toBe(true);

    // Passport KYC disabled in Nigerian BVN/NIN sandbox build
    const passportDisabledRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        identityType: 'PASSPORT',
        passportMode: 'nigerian_registry',
        identityNumber: 'A00000001',
      });
    expect(passportDisabledRes.status).toBe(400);
    expect(passportDisabledRes.body.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(passportDisabledRes.body)).toContain(
      'Passport verification is disabled',
    );

    // Step 1: Verify Nigerian BVN
    const idRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        identityType: 'BVN',
        identityNumber: '22234567891',
      });
    expect(idRes.status).toBe(200);
    expect(idRes.body.data.kyc.identityType).toBe('BVN');
    expect(idRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(idRes.body.data.kyc.identityMaskedValue).toBe('*******7891');

    // Step 2: Start hosted liveness
    const startLiveRes = await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(startLiveRes.status).toBe(200);
    expect(startLiveRes.body.livenessSession.sessionId).toBe(
      'live_sess_bvn_001',
    );

    // Poll liveness session (simulating return to /onboarding/kyc?liveness_return=1)
    const pollRes = await request(app)
      .get('/api/v1/kyc/liveness/session')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(pollRes.status).toBe(200);
    expect(pollRes.body.session.sessionStatus).toBe('passed');
    expect(pollRes.body.session.usableForFaceMatch).toBe(true);

    // Step 3: Submit face match with BVN number continuity
    const submitRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        identityNumber: '22234567891',
        livenessSessionId: 'live_sess_bvn_001',
      });
    expect(submitRes.status).toBe(200);
    expect(submitRes.body.data.kyc.overallStatus).toBe('APPROVED');
    expect(submitRes.body.data.kyc.tier).toBe('tier_1');
    expect(submitRes.body.data.financialEligibility.blockers).not.toContain(
      'kyc_not_approved',
    );
    expect(submitRes.body.data.financialEligibility.blockers).toEqual([
      'salary_account_not_provisioned',
    ]);

    // Verify raw BVN is NOT persisted in kyc_verifications
    await withSystemAuthDbContext(async (tx) => {
      const [row] = await tx
        .select()
        .from(kycVerifications)
        .where(eq(kycVerifications.profileId, profileId));
      expect(row?.identityMaskedValue).toBe('*******7891');
      expect(JSON.stringify(row)).not.toContain('22234567891');
    });
  });

  it('rejects PASSPORT document inspection and blocks non-NG profiles from unlocking NGN salary account', async () => {
    const { sessionToken } = await registerAndVerifyUser({
      firstName: 'Claire',
      lastName: 'Bennett',
      email: 'claire.intl@batch1.paysplit.test',
    });

    // Save non-Nigerian country (GB)
    const basicsRes = await request(app)
      .post('/api/v1/onboarding/profile-basics')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        countryCode: 'United Kingdom',
        phoneNumber: '+447700900123',
      });
    expect(basicsRes.status).toBe(200);
    expect(basicsRes.body.data.profile.countryCode).toBe('GB');

    const fetchMock = vi.fn();
    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: TEST_BYTID_SANDBOX_KEY,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    const step1 = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        identityType: 'PASSPORT',
        passportMode: 'document_inspection',
        documentImageBase64: SAMPLE_PASSPORT_DATA_URI,
        sandboxOutcome: 'verified',
      });
    expect(step1.status).toBe(400);
    expect(step1.body.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(step1.body)).toContain(
      'Passport verification is disabled',
    );
    expect(fetchMock).not.toHaveBeenCalled();

    // Non-NG profile also cannot provision NGN salary account
    const provRes = await request(app)
      .post('/api/v1/salary-account/provision')
      .set('Authorization', `Bearer ${sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(provRes.status).toBe(403);
  });

  it('records balanced double-entry ledger on signed HePaid webhook with Customer feeBearer and omitted amountPaid', async () => {
    const { profileId } = await registerAndVerifyUser({
      firstName: 'Tunde',
      lastName: 'Balogun',
      email: 'tunde.webhook@batch1.paysplit.test',
    });

    const { providerReference, accountNumber } =
      await promoteCustomerToActiveSalaryAccount({
        profileId,
        providerMode: 'Test',
        providerReference: 'paysplit-sa-tunde-fee-001',
      });

    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'hepaid_test_key',
        webhookSecret: TEST_HEPAID_WEBHOOK_SECRET,
        environment: 'sandbox',
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const eventId = 'evt_tunde_feebearer_int_001';
    const payload = {
      id: eventId,
      type: 'virtual_account.credited',
      mode: 'Test',
      createdAt: new Date(nowSec * 1000).toISOString(),
      data: {
        productId: TEST_HEPAID_PRODUCT_ID,
        transaction: {
          id: 'hepaid_tx_feebearer_int_001',
          reference: 'HEPAID-INT-FEE-001',
          status: 'Succeeded',
          source: 'VirtualAccount',
          amount: 30_000_000, // NGN 300,000 net credit
          fee: 150_000, // NGN 1,500 customer-borne fee
          feeBearer: 'Customer',
          currency: 'NGN',
          senderName: 'Lagos Tech Payroll',
        },
        virtualAccount: {
          id: `va_${profileId.slice(0, 8)}`,
          reference: providerReference,
          accountNumber,
        },
      },
    };
    const rawBody = JSON.stringify(payload);
    const sig = computeHePaidWebhookSignature(
      rawBody,
      TEST_HEPAID_WEBHOOK_SECRET,
      nowSec,
    );

    const webhookRes = await request(app)
      .post('/api/v1/webhooks/hepaid')
      .set('Content-Type', 'application/json')
      .set('HePaid-Signature', sig)
      .set('HePaid-Event-Id', eventId)
      .set('HePaid-Event-Type', 'virtual_account.credited')
      .send(rawBody);
    expect(webhookRes.status).toBe(200);
    expect(webhookRes.body.received).toBe(true);

    await withSystemAuthDbContext(async (tx) => {
      const inflows = await tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, profileId));
      expect(inflows).toHaveLength(1);
      expect(inflows[0]?.grossAmountMinor).toBe(30_150_000);
      expect(inflows[0]?.providerFeeMinor).toBe(150_000);
      expect(inflows[0]?.amountMinor).toBe(30_000_000);

      const legs = await tx
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.inflowId, inflows[0]!.id));
      const totalDebits = legs
        .filter((e) => e.direction === 'debit')
        .reduce((acc, e) => acc + e.amountMinor, 0);
      const totalCredits = legs
        .filter((e) => e.direction === 'credit')
        .reduce((acc, e) => acc + e.amountMinor, 0);
      expect(legs).toHaveLength(2);
      expect(totalDebits).toBe(totalCredits);
      expect(totalDebits).toBe(30_000_000);
    });
  });

  it('enforces all guardrails on POST /api/v1/admin/salary-accounts/sandbox-deposit and never auto-triggers splits', async () => {
    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] = 'true';

    const admin = await registerAndVerifyUser({
      firstName: 'Platform',
      lastName: 'Admin',
      email: 'admin.sandbox@batch1.paysplit.test',
      role: 'super_admin',
    });

    const eligibleCustomer = await registerAndVerifyUser({
      firstName: 'Kemi',
      lastName: 'Adeyemi',
      email: 'kemi.sandbox@batch1.paysplit.test',
    });
    await promoteCustomerToActiveSalaryAccount({
      profileId: eligibleCustomer.profileId,
      providerMode: 'Test',
    });

    const unverifiedCustomer = await registerAndVerifyUser({
      firstName: 'Pending',
      lastName: 'User',
      email: 'pending.sandbox@batch1.paysplit.test',
    });

    const liveModeCustomer = await registerAndVerifyUser({
      firstName: 'Live',
      lastName: 'AccountUser',
      email: 'live.sandbox@batch1.paysplit.test',
    });
    await promoteCustomerToActiveSalaryAccount({
      profileId: liveModeCustomer.profileId,
      providerMode: 'Live',
    });

    // 1. Non-admin customer forbidden (403)
    const nonAdminRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${eligibleCustomer.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 100000,
        reference: 'SIM-NONADMIN-001',
      });
    expect(nonAdminRes.status).toBe(403);

    // 2. Unverified customer blocked (403 KYC_APPROVAL_REQUIRED)
    const unverifiedRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: unverifiedCustomer.profileId,
        amountNgn: 100000,
        reference: 'SIM-UNVERIFIED-001',
      });
    expect(unverifiedRes.status).toBe(403);
    expect(unverifiedRes.body.code).toBe('KYC_APPROVAL_REQUIRED');

    // 3. Live-mode salary account blocked (403 LIVE_ACCOUNT_SIMULATION_FORBIDDEN)
    const liveAcctRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: liveModeCustomer.profileId,
        amountNgn: 100000,
        reference: 'SIM-LIVE-ACCT-001',
      });
    expect(liveAcctRes.status).toBe(403);
    expect(liveAcctRes.body.code).toBe('LIVE_ACCOUNT_SIMULATION_FORBIDDEN');

    // 4. Happy path: admin records simulated pay-in of NGN 250,000
    const okRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 250000,
        reference: 'SIM-BATCH1-HAPPY-001',
        payerName: 'Sandbox Employer Ltd',
        narration: 'March Sandbox Salary',
      });
    expect(okRes.status).toBe(201);
    expect(okRes.body.data).toMatchObject({
      providerName: 'sandbox_admin_deposit',
      providerMode: 'Test',
      amountMinor: 25_000_000,
      currency: 'NGN',
      splitAutoExecuted: false,
    });
    expect(okRes.body.data.simulatedLabel).toContain(
      'Not an actual HePaid payment',
    );

    // Verify balanced ledger, Test clearing isolation, audit record, and zero auto-splits
    await withSystemAuthDbContext(async (tx) => {
      const inflows = await tx
        .select()
        .from(salaryInflows)
        .where(eq(salaryInflows.profileId, eligibleCustomer.profileId));
      expect(inflows).toHaveLength(1);
      expect(inflows[0]?.providerName).toBe('sandbox_admin_deposit');
      expect(inflows[0]?.providerMode).toBe('Test');

      const legs = await tx
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.inflowId, inflows[0]!.id));
      expect(legs).toHaveLength(2);
      const debits = legs
        .filter((e) => e.direction === 'debit')
        .reduce((s, e) => s + e.amountMinor, 0);
      const credits = legs
        .filter((e) => e.direction === 'credit')
        .reduce((s, e) => s + e.amountMinor, 0);
      expect(debits).toBe(25_000_000);
      expect(credits).toBe(25_000_000);

      const clearingAccounts = await tx
        .select()
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.providerName, 'sandbox_admin_deposit'));
      expect(clearingAccounts).toHaveLength(1);
      expect(clearingAccounts[0]?.providerMode).toBe('Test');

      const audits = await tx
        .select()
        .from(paymentWebhookEvents)
        .where(eq(paymentWebhookEvents.providerName, 'sandbox_admin_deposit'));
      expect(audits).toHaveLength(1);
      expect(audits[0]?.processingStatus).toBe('processed');

      const splits = await tx
        .select()
        .from(allocationExecutions)
        .where(eq(allocationExecutions.profileId, eligibleCustomer.profileId));
      expect(splits).toHaveLength(0);
    });

    // 5. Duplicate reference rejected with 409 DUPLICATE_DEPOSIT_REFERENCE
    const dupRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 250000,
        reference: 'SIM-BATCH1-HAPPY-001',
      });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.code).toBe('DUPLICATE_DEPOSIT_REFERENCE');

    // 6. Allowed when NODE_ENV=production alongside PAYSPLIT_APP_MODE=sandbox, HEPAID_ENV=sandbox, and ENABLE_SANDBOX_ADMIN_DEPOSIT=true
    process.env['NODE_ENV'] = 'production';
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
    process.env['HEPAID_ENV'] = 'sandbox';
    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] = 'true';
    const prodNodeSandboxRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 50000,
        reference: 'SIM-PROD-NODE-SANDBOX-1',
      });
    expect(prodNodeSandboxRes.status).toBe(201);
    expect(prodNodeSandboxRes.body.data).toMatchObject({
      providerName: 'sandbox_admin_deposit',
      providerMode: 'Test',
      amountMinor: 5_000_000,
      splitAutoExecuted: false,
    });

    // Live-mode account remains strictly blocked even under NODE_ENV=production + explicit opt-in
    const prodNodeLiveAcctRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: liveModeCustomer.profileId,
        amountNgn: 50000,
        reference: 'SIM-PROD-NODE-LIVE-ACCT-1',
      });
    expect(prodNodeLiveAcctRes.status).toBe(403);
    expect(prodNodeLiveAcctRes.body.code).toBe('LIVE_ACCOUNT_SIMULATION_FORBIDDEN');

    // 7. Fail-closed when ENABLE_SANDBOX_ADMIN_DEPOSIT is missing or false
    delete process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'];
    const missingOptInRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 50000,
        reference: 'SIM-NO-OPTIN-1',
      });
    expect(missingOptInRes.status).toBe(403);
    expect(missingOptInRes.body.code).toBe('SANDBOX_DEPOSIT_FORBIDDEN');

    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] = 'false';
    const falseOptInRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 50000,
        reference: 'SIM-FALSE-OPTIN-1',
      });
    expect(falseOptInRes.status).toBe(403);
    expect(falseOptInRes.body.code).toBe('SANDBOX_DEPOSIT_FORBIDDEN');

    // 8. Fail-closed when HEPAID_ENV=production (even with ENABLE_SANDBOX_ADMIN_DEPOSIT=true)
    process.env['ENABLE_SANDBOX_ADMIN_DEPOSIT'] = 'true';
    process.env['HEPAID_ENV'] = 'production';
    const prodHePaidRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 50000,
        reference: 'SIM-PROD-BLOCKED-2',
      });
    expect(prodHePaidRes.status).toBe(403);
    expect(prodHePaidRes.body.code).toBe('SANDBOX_DEPOSIT_FORBIDDEN');

    // 9. Fail-closed when PAYSPLIT_APP_MODE is unset or live/production
    process.env['HEPAID_ENV'] = 'sandbox';
    delete process.env['PAYSPLIT_APP_MODE'];
    const unsetAppModeRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 50000,
        reference: 'SIM-UNSET-MODE-1',
      });
    expect(unsetAppModeRes.status).toBe(403);
    expect(unsetAppModeRes.body.code).toBe('SANDBOX_DEPOSIT_FORBIDDEN');

    process.env['PAYSPLIT_APP_MODE'] = 'production';
    const liveAppModeRes = await request(app)
      .post('/api/v1/admin/salary-accounts/sandbox-deposit')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        profileId: eligibleCustomer.profileId,
        amountNgn: 50000,
        reference: 'SIM-LIVE-MODE-1',
      });
    expect(liveAppModeRes.status).toBe(403);
    expect(liveAppModeRes.body.code).toBe('SANDBOX_DEPOSIT_FORBIDDEN');
  });

  it('reconciles confirmed deposits via customer and admin endpoints with idempotent second pass', async () => {
    const admin = await registerAndVerifyUser({
      firstName: 'Ops',
      lastName: 'Admin',
      email: 'ops.reconcile@batch1.paysplit.test',
      role: 'admin',
    });

    const customer = await registerAndVerifyUser({
      firstName: 'Emeka',
      lastName: 'Nwosu',
      email: 'emeka.reconcile@batch1.paysplit.test',
    });
    const { providerReference } = await promoteCustomerToActiveSalaryAccount({
      profileId: customer.profileId,
      providerMode: 'Test',
      providerReference: 'paysplit-sa-emeka-rec-001',
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/product')) {
        return jsonResponse({
          success: true,
          message: 'Product retrieved',
          data: {
            productId: TEST_HEPAID_PRODUCT_ID,
            productName: 'PaySplit Sandbox',
            mode: 'Test',
            keyKind: 'Secret',
            organizationId: 'org_batch1_test',
            organizationName: 'PaySplit Test Org',
          },
        });
      }
      if (url.includes('/transactions')) {
        return jsonResponse({
          status: true,
          message: 'Transactions retrieved',
          data: {
            items: [
              {
                id: 'hepaid_rec_tx_001',
                reference: 'HEPAID-REC-001',
                status: 'Succeeded',
                source: 'VirtualAccount',
                mode: 'Test',
                productId: TEST_HEPAID_PRODUCT_ID,
                amount: 18_000_000,
                fee: 0,
                feeBearer: 'Organization',
                currency: 'NGN',
                virtualAccountId: `va_${customer.profileId.slice(0, 8)}`,
                virtualAccountReference: providerReference,
                senderName: 'Emeka Employer',
                paidAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
              },
            ],
            page: 1,
            pageSize: 50,
            total: 1,
            totalPages: 1,
          },
        });
      }
      throw new Error(`Unexpected HePaid URL: ${url}`);
    });

    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'hepaid_test_key',
        baseUrl: TEST_HEPAID_BASE_URL,
        webhookSecret: TEST_HEPAID_WEBHOOK_SECRET,
        environment: 'sandbox',
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    // First call via customer "Check for Deposits" credits NGN 180,000
    const custRec1 = await request(app)
      .post('/api/v1/salary-account/reconcile')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(custRec1.status).toBe(200);
    expect(custRec1.body.data.reconciliation.newlyCreditedCount).toBe(1);
    expect(custRec1.body.data.reconciliation.newlyCreditedNetMinor).toBe(
      18_000_000,
    );

    // Second call via admin "Reconcile Deposits" finds 0 new deposits (already recorded)
    const adminRec2 = await request(app)
      .post('/api/v1/admin/salary-accounts/reconcile')
      .set('Authorization', `Bearer ${admin.sessionToken}`)
      .set('X-Requested-With', 'PaySplitClient')
      .send({ profileId: customer.profileId });
    expect(adminRec2.status).toBe(200);
    expect(adminRec2.body.data.totalNewlyCreditedCount).toBe(0);
    expect(adminRec2.body.data.totalAlreadyRecordedCount).toBe(1);
  });
});
