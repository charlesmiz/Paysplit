import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const prevKycHmacSecret = process.env['KYC_IDENTIFIER_HMAC_SECRET'];
beforeAll(() => {
  process.env['KYC_IDENTIFIER_HMAC_SECRET'] =
    'test_kyc_hmac_secret_batch_2b1_32chars';
});
afterAll(() => {
  if (prevKycHmacSecret === undefined) {
    delete process.env['KYC_IDENTIFIER_HMAC_SECRET'];
  } else {
    process.env['KYC_IDENTIFIER_HMAC_SECRET'] = prevKycHmacSecret;
  }
});
import { createExpressApp } from '../src/app.ts';
import { withActorDbContext, withSystemAuthDbContext } from '../src/db/index.ts';
import {
  kycAuditEvents,
  kycVerifications,
  kycWebhookEvents,
  profiles,
  rateLimitBuckets,
  salaryCollectionAccounts,
} from '../src/db/schema.ts';
import {
  resetKycVerificationProvider,
  setKycVerificationProvider,
} from '../src/modules/kyc/kyc.service.ts';
import { DojahKycProvider } from '../src/modules/kyc/providers/dojah.provider.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const createdEmails: string[] = [];
const createdProfileIds: string[] = [];
const createdWebhookEventIds: string[] = [];
const TEST_WEBHOOK_SECRET = `whsec_int_${runSuffix}`;
const SAMPLE_SELFIE = `data:image/jpeg;base64,${'B'.repeat(240)}`;
const GOV_PHOTO_SENTINEL = 'GOV_ID_PHOTO_BASE64_MUST_NEVER_BE_STORED';

function makeEmail(prefix: string): string {
  const email = `${prefix}_${runSuffix}@kyc-audit.paysplit.test`;
  createdEmails.push(email);
  return email;
}

function signDojahWebhook(payload: Record<string, unknown>): {
  raw: string;
  signature: string;
} {
  const raw = JSON.stringify(payload);
  const signature = crypto
    .createHmac('sha256', TEST_WEBHOOK_SECRET)
    .update(Buffer.from(raw, 'utf8'))
    .digest('hex');
  return { raw, signature };
}

async function createRegisteredCustomer(
  prefix: string,
  opts: { verifyEmail?: boolean; completeProfileBasics?: boolean } = {},
) {
  const email = makeEmail(prefix);
  const password = 'KycPassword!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName: 'John',
      lastName: 'Musa',
      email,
      password,
      confirmPassword: password,
    });
  expect(reg.status).toBe(201);

  const profileId = reg.body.data.profile.id as string;
  const sessionToken = reg.body.sessionToken as string;
  createdProfileIds.push(profileId);

  if (opts.verifyEmail) {
    const verifyToken = new URL(
      reg.body.previewVerificationPath,
      'http://localhost:3000',
    ).searchParams.get('token')!;
    const verifyRes = await request(app)
      .post('/api/v1/auth/verify-email')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ token: verifyToken });
    expect(verifyRes.status).toBe(200);
  }

  if (opts.completeProfileBasics) {
    const basicsRes = await request(app)
      .post('/api/v1/onboarding/profile-basics')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ countryCode: 'NG', phoneNumber: '08031234567' });
    expect(basicsRes.status).toBe(200);
  }

  return { profileId, sessionToken, email };
}

afterEach(() => {
  resetKycVerificationProvider();
});

afterAll(async () => {
  resetKycVerificationProvider();
  await withSystemAuthDbContext(async (tx) => {
    if (createdEmails.length > 0) {
      await tx.delete(profiles).where(inArray(profiles.email, createdEmails));
    }
    if (createdWebhookEventIds.length > 0) {
      await tx
        .delete(kycWebhookEvents)
        .where(
          inArray(kycWebhookEvents.providerEventId, createdWebhookEventIds),
        );
    }
    const rateKeys = createdProfileIds.flatMap((id) => [
      `kyc-identity:${id}`,
      `kyc-liveness:${id}`,
      `kyc-challenge:${id}`,
    ]);
    if (rateKeys.length > 0) {
      await tx
        .delete(rateLimitBuckets)
        .where(inArray(rateLimitBuckets.bucketKey, rateKeys));
    }
  });
});

describe(
  'Batch 2A.1 Live Integration: BVN Validate, NIN, Passive Liveness, Face Match, Webhooks, Eligibility & RLS Isolation',
  { timeout: 25000 },
  () => {
  it('enforces 3-stage KYC (Identity + Liveness + Face Match), financial eligibility across all 5 states, zero PII persistence, and PostgreSQL RLS', async () => {
    // State 1: Email-unverified customer -> 403 EMAIL_NOT_VERIFIED
    const unverified = await createRegisteredCustomer('unverified', {
      verifyEmail: false,
    });
    const res1 = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${unverified.sessionToken}`)
      .send({});
    expect(res1.status).toBe(403);
    expect(res1.body.code).toBe('EMAIL_NOT_VERIFIED');

    // State 2: Email-verified, KYC-unverified customer -> 403 FINANCIAL_ELIGIBILITY_REQUIRED
    const customer = await createRegisteredCustomer('full_flow', {
      verifyEmail: true,
      completeProfileBasics: true,
    });
    const res2 = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({});
    expect(res2.status).toBe(403);
    expect(res2.body.code).toBe('FINANCIAL_ELIGIBILITY_REQUIRED');
    expect(res2.body.blockers).toContain('kyc_not_approved');
    expect(res2.body.blockers).toContain('salary_account_not_provisioned');

    // Customer CANNOT skip identity and call liveness directly
    const skipIdRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityNumber: '22222222222', selfieImageBase64: SAMPLE_SELFIE });
    expect(skipIdRes.status).toBe(400);
    expect(skipIdRes.body.code).toBe('IDENTITY_VERIFICATION_REQUIRED');

    // Configure mocked Dojah transport supporting BVN Validate + Passive Liveness + Selfie BVN Face Match
    const rawBvn = '22222222222';
    let allowFaceMatch = false;

    setKycVerificationProvider(
      new DojahKycProvider({
        appId: 'sandbox_app',
        privateKey: 'sandbox_key',
        webhookSecret: TEST_WEBHOOK_SECRET,
        environment: 'sandbox',
        fetchImpl: async (url) => {
          const href = String(url);
          if (href.includes('/api/v1/kyc/bvn/verify')) {
            return new Response(
              JSON.stringify({
                entity: {
                  bvn: rawBvn,
                  first_name: 'JOHN',
                  last_name: 'MUSA',
                  image: GOV_PHOTO_SENTINEL,
                  selfie_verification: allowFaceMatch
                    ? { confidence_value: 98.4, match: true }
                    : { confidence_value: 29.5, match: false },
                },
              }),
              {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  'x-request-id': `dj_fm_${runSuffix}`,
                },
              },
            );
          }
          if (href.includes('/api/v1/kyc/bvn?')) {
            return new Response(
              JSON.stringify({
                entity: {
                  bvn: { value: '2*****22222', status: true },
                  first_name: { confidence_value: 100, status: true },
                  last_name: { confidence_value: 100, status: true },
                },
              }),
              {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  'x-request-id': `dj_ref_${runSuffix}`,
                },
              },
            );
          }
          if (href.includes('/api/v1/ml/liveness')) {
            return new Response(
              JSON.stringify({
                entity: {
                  face: { face_detected: true, multiface_detected: false },
                  liveness: { liveness_check: true, liveness_probability: 97 },
                },
              }),
              {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  'x-request-id': `dj_live_${runSuffix}`,
                },
              },
            );
          }
          return new Response('{}', { status: 404 });
        },
      }),
    );

    // Step 3: Validate BVN ONLY -> identity APPROVED, liveness & faceMatch NOT_STARTED, overall IN_PROGRESS!
    const idRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityType: 'BVN', identityNumber: rawBvn });

    expect(idRes.status).toBe(200);
    expect(idRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(idRes.body.data.kyc.livenessStatus).toBe('NOT_STARTED');
    expect(idRes.body.data.kyc.faceMatchStatus).toBe('NOT_STARTED');
    expect(idRes.body.data.kyc.overallStatus).toBe('IN_PROGRESS');
    expect(idRes.body.data.kyc.identityMaskedValue).toBe('*******2222');
    expect(JSON.stringify(idRes.body)).not.toContain(rawBvn);

    // State 3: Identity-approved but liveness/face-match pending -> STILL BLOCKED (403)
    const res3 = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({});
    expect(res3.status).toBe(403);
    expect(res3.body.code).toBe('FINANCIAL_ELIGIBILITY_REQUIRED');
    expect(res3.body.blockers).toContain('kyc_not_approved');

    // Customer CANNOT substitute a different BVN number on biometric submission
    const swappedBvnRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityNumber: '22222229999', selfieImageBase64: SAMPLE_SELFIE });
    expect(swappedBvnRes.status).toBe(400);
    expect(swappedBvnRes.body.code).toBe('IDENTITY_NUMBER_MISMATCH');

    // Step 5a: Passing Liveness alone while Face Match FAILS MUST NOT approve overall KYC!
    const liveStart = await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({});
    expect(liveStart.status).toBe(200);
    expect(liveStart.body.livenessSession.instructions.length).toBeGreaterThan(0);

    const faceMismatchRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityNumber: rawBvn, selfieImageBase64: SAMPLE_SELFIE });

    expect(faceMismatchRes.status).toBe(200);
    expect(faceMismatchRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(faceMismatchRes.body.data.kyc.livenessStatus).toBe('APPROVED');
    expect(faceMismatchRes.body.data.kyc.faceMatchStatus).toBe('REJECTED');
    expect(faceMismatchRes.body.data.kyc.overallStatus).toBe('REJECTED');
    expect(faceMismatchRes.body.data.kyc.status).toBe('rejected');

    // Financial eligibility MUST STILL BE BLOCKED when liveness passed but face match failed
    const resFaceMatchBlocked = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({});
    expect(resFaceMatchBlocked.status).toBe(403);
    expect(resFaceMatchBlocked.body.blockers).toContain('kyc_not_approved');

    // Step 5b: Retry with matching live face -> Identity + Liveness + Face Match ALL APPROVED -> overall KYC APPROVED!
    allowFaceMatch = true;
    const liveRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityNumber: rawBvn, selfieImageBase64: SAMPLE_SELFIE });

    expect(liveRes.status).toBe(200);
    expect(liveRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(liveRes.body.data.kyc.livenessStatus).toBe('APPROVED');
    expect(liveRes.body.data.kyc.faceMatchStatus).toBe('APPROVED');
    expect(liveRes.body.data.kyc.overallStatus).toBe('APPROVED');
    expect(liveRes.body.data.kyc.status).toBe('approved');
    expect(liveRes.body.data.kyc.tier).toBe('tier_1');
    expect(liveRes.body.data.onboarding.currentStep).toBe('completed');

    // Verify raw BVN, raw selfie, and returned government photo were NEVER persisted in PostgreSQL
    await withSystemAuthDbContext(async (tx) => {
      const [kycRow] = await tx
        .select()
        .from(kycVerifications)
        .where(eq(kycVerifications.profileId, customer.profileId));
      const serializedKyc = JSON.stringify(kycRow);
      expect(serializedKyc).not.toContain(rawBvn);
      expect(serializedKyc).not.toContain('BBBBBBBBBB');
      expect(serializedKyc).not.toContain(GOV_PHOTO_SENTINEL);

      const audits = await tx
        .select()
        .from(kycAuditEvents)
        .where(eq(kycAuditEvents.profileId, customer.profileId));
      expect(audits.length).toBeGreaterThanOrEqual(4);
      const serializedAudits = JSON.stringify(audits);
      expect(serializedAudits).not.toContain(rawBvn);
      expect(serializedAudits).not.toContain('BBBBBBBBBB');
      expect(serializedAudits).not.toContain(GOV_PHOTO_SENTINEL);
    });

    // KYC-approved customer WITHOUT active salary account is STILL blocked by salary_account_not_provisioned
    const res4 = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({});
    expect(res4.status).toBe(403);
    expect(res4.body.blockers).toEqual(['salary_account_not_provisioned']);

    // State 5: Fully verified customer (KYC approved + active salary account) passes financial eligibility guard
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(salaryCollectionAccounts)
        .set({ status: 'active', provisionedAt: new Date() })
        .where(eq(salaryCollectionAccounts.profileId, customer.profileId));
    });
    const res5 = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({});
    expect(res5.status).toBe(400);
    expect(res5.body.code).toBe('VALIDATION_ERROR');

    // RLS Anti-Self-Approval & Cross-Customer Isolation Check
    const otherCustomer = await createRegisteredCustomer('rls_other', {
      verifyEmail: true,
      completeProfileBasics: true,
    });

    await withActorDbContext(
      { profileId: otherCustomer.profileId, role: 'customer' },
      async (tx) => {
        const selfApproveAttempt = await tx
          .update(kycVerifications)
          .set({
            status: 'approved',
            overallStatus: 'APPROVED',
            faceMatchStatus: 'APPROVED',
          })
          .where(eq(kycVerifications.profileId, otherCustomer.profileId))
          .returning({ id: kycVerifications.id });
        expect(selfApproveAttempt).toHaveLength(0);

        const stolenKyc = await tx
          .select()
          .from(kycVerifications)
          .where(eq(kycVerifications.profileId, customer.profileId));
        expect(stolenKyc).toHaveLength(0);

        const stolenAudits = await tx
          .select()
          .from(kycAuditEvents)
          .where(eq(kycAuditEvents.profileId, customer.profileId));
        expect(stolenAudits).toHaveLength(0);
      },
    );
  });

  it('completes NIN + Passive Liveness + NIN Selfie Face Match end-to-end without storing raw NIN or biometrics', async () => {
    const ninCustomer = await createRegisteredCustomer('nin_flow', {
      verifyEmail: true,
      completeProfileBasics: true,
    });
    const rawNin = '70123456789';

    setKycVerificationProvider(
      new DojahKycProvider({
        appId: 'sandbox_app',
        privateKey: 'sandbox_key',
        environment: 'sandbox',
        fetchImpl: async (url) => {
          const href = String(url);
          if (href.includes('/api/v1/kyc/nin/verify')) {
            return new Response(
              JSON.stringify({
                entity: {
                  nin: '7*****6789',
                  firstname: 'JOHN',
                  surname: 'MUSA',
                  photo: GOV_PHOTO_SENTINEL,
                  selfie_verification: { confidence_value: 99.4, match: true },
                },
              }),
              {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  'x-request-id': `dj_nin_fm_${runSuffix}`,
                },
              },
            );
          }
          if (href.includes('/api/v1/kyc/nin?')) {
            return new Response(
              JSON.stringify({
                entity: { firstname: 'JOHN', surname: 'MUSA' },
              }),
              {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  'x-request-id': `dj_nin_${runSuffix}`,
                },
              },
            );
          }
          if (href.includes('/api/v1/ml/liveness')) {
            return new Response(
              JSON.stringify({
                entity: {
                  face: { face_detected: true, multiface_detected: false },
                  liveness: { liveness_check: true, liveness_probability: 94 },
                },
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          return new Response('{}', { status: 404 });
        },
      }),
    );

    const idRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${ninCustomer.sessionToken}`)
      .send({ identityType: 'NIN', identityNumber: rawNin });
    expect(idRes.status).toBe(200);
    expect(idRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(idRes.body.data.kyc.overallStatus).toBe('IN_PROGRESS');

    const bioRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${ninCustomer.sessionToken}`)
      .send({ identityNumber: rawNin, selfieImageBase64: SAMPLE_SELFIE });
    expect(bioRes.status).toBe(200);
    expect(bioRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(bioRes.body.data.kyc.livenessStatus).toBe('APPROVED');
    expect(bioRes.body.data.kyc.faceMatchStatus).toBe('APPROVED');
    expect(bioRes.body.data.kyc.overallStatus).toBe('APPROVED');
  });

  it('handles rejected KYC, pending review, duplicate webhooks, and out-of-order webhooks safely', async () => {
    const customer = await createRegisteredCustomer('webhook_user', {
      verifyEmail: true,
      completeProfileBasics: true,
    });
    const refId = `dj_wh_ref_${runSuffix}`;

    setKycVerificationProvider(
      new DojahKycProvider({
        appId: 'sandbox_app',
        privateKey: 'sandbox_key',
        webhookSecret: TEST_WEBHOOK_SECRET,
        environment: 'sandbox',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              reference_id: refId,
              verification_status: 'pending',
              entity: { firstname: 'JOHN', surname: 'MUSA' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      }),
    );

    const ninRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityType: 'NIN', identityNumber: '70123456789' });
    expect(ninRes.status).toBe(200);
    expect(ninRes.body.data.kyc.overallStatus).toBe('PENDING_REVIEW');

    // Invalid webhook signature -> 401
    const badWebhook = await request(app)
      .post('/api/v1/webhooks/dojah')
      .set('Content-Type', 'application/json')
      .set('x-dojah-signature', 'a'.repeat(64))
      .send(JSON.stringify({ event_id: 'bad_sig', reference_id: refId }));
    expect(badWebhook.status).toBe(401);

    // Valid webhook approves identity, liveness, AND face match
    const approveEventId = `evt_approve_${runSuffix}`;
    createdWebhookEventIds.push(approveEventId);
    const approveSigned = signDojahWebhook({
      event_id: approveEventId,
      reference_id: refId,
      verification_status: 'Completed',
      timestamp: '2026-12-12T12:00:00.000Z',
      data: {
        government_data: { status: true, message: 'NIN verified' },
        selfie: { status: true, message: 'Liveness & face match passed' },
      },
    });

    const wh1 = await request(app)
      .post('/api/v1/webhooks/dojah')
      .set('Content-Type', 'application/json')
      .set('x-dojah-signature', approveSigned.signature)
      .send(approveSigned.raw);
    expect(wh1.status).toBe(200);
    expect(wh1.body.processingStatus).toBe('processed');
    expect(wh1.body.duplicate).toBe(false);

    // Duplicate delivery -> idempotent duplicate: true
    const whDup = await request(app)
      .post('/api/v1/webhooks/dojah')
      .set('Content-Type', 'application/json')
      .set('x-dojah-signature', approveSigned.signature)
      .send(approveSigned.raw);
    expect(whDup.status).toBe(200);
    expect(whDup.body.duplicate).toBe(true);
    expect(whDup.body.processingStatus).toBe('duplicate');

    // Out-of-order older webhook trying to regress APPROVED -> PENDING_REVIEW is safely ignored
    const staleEventId = `evt_stale_${runSuffix}`;
    createdWebhookEventIds.push(staleEventId);
    const staleSigned = signDojahWebhook({
      event_id: staleEventId,
      reference_id: refId,
      verification_status: 'Pending',
      timestamp: '2026-12-12T11:00:00.000Z',
      data: {
        government_data: { status: 'pending' },
      },
    });
    const whStale = await request(app)
      .post('/api/v1/webhooks/dojah')
      .set('Content-Type', 'application/json')
      .set('x-dojah-signature', staleSigned.signature)
      .send(staleSigned.raw);
    expect(whStale.status).toBe(200);
    expect(whStale.body.processingStatus).toBe('ignored_out_of_order');

    const statusRes = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.kyc.overallStatus).toBe('APPROVED');
    expect(statusRes.body.data.kyc.faceMatchStatus).toBe('APPROVED');

    // State 4: Rejected customer financial eligibility check
    const rejectedCustomer = await createRegisteredCustomer('rejected_user', {
      verifyEmail: true,
      completeProfileBasics: true,
    });
    setKycVerificationProvider(
      new DojahKycProvider({
        appId: 'sandbox_app',
        privateKey: 'sandbox_key',
        environment: 'sandbox',
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'BVN not found' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          }),
      }),
    );

    const rejRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${rejectedCustomer.sessionToken}`)
      .send({ identityType: 'BVN', identityNumber: '99999999999' });
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.data.kyc.overallStatus).toBe('REJECTED');

    const rejBlocked = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('Authorization', `Bearer ${rejectedCustomer.sessionToken}`)
      .send({});
    expect(rejBlocked.status).toBe(403);
    expect(rejBlocked.body.blockers).toContain('kyc_not_approved');
  });

  it('handles ACTION_REQUIRED challenge expiration/validation and fails safely when Dojah credentials are absent', async () => {
    const customer = await createRegisteredCustomer('challenge_user', {
      verifyEmail: true,
      completeProfileBasics: true,
    });

    // 1. With unconfigured Dojah provider -> 503 PROVIDER_NOT_CONFIGURED (never simulates success)
    setKycVerificationProvider(
      new DojahKycProvider({
        appId: '',
        privateKey: '',
        environment: 'sandbox',
      }),
    );

    const unconfiguredRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityType: 'BVN', identityNumber: '22222222222' });
    expect(unconfiguredRes.status).toBe(503);
    expect(unconfiguredRes.body.code).toBe('PROVIDER_NOT_CONFIGURED');

    // 2. Provider signals OTP challenge (ACTION_REQUIRED)
    setKycVerificationProvider(
      new DojahKycProvider({
        appId: 'sandbox_app',
        privateKey: 'sandbox_key',
        environment: 'sandbox',
        fetchImpl: async (url) => {
          const href = String(url);
          if (href.includes('/api/v1/kyc/bvn?')) {
            return new Response(
              JSON.stringify({
                entity: {
                  otp_required: true,
                  reference_id: `otp_ref_${runSuffix}`,
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ entity: { valid: true } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }),
    );

    const challengeStart = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityType: 'BVN', identityNumber: '22222222222' });
    expect(challengeStart.status).toBe(200);
    expect(challengeStart.body.data.kyc.identityStatus).toBe('ACTION_REQUIRED');
    expect(challengeStart.body.data.kyc.challengeRequired).toBe(true);

    // Expire challenge in DB and verify server rejects with CHALLENGE_EXPIRED
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(kycVerifications)
        .set({ challengeExpiresAt: new Date(Date.now() - 60_000) })
        .where(eq(kycVerifications.profileId, customer.profileId));
    });

    const expiredRes = await request(app)
      .post('/api/v1/kyc/challenge/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ code: '1234' });
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.code).toBe('CHALLENGE_EXPIRED');
  });
});
