import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const prevKycHmacSecret = process.env['KYC_IDENTIFIER_HMAC_SECRET'];
const prevNodeEnv = process.env['NODE_ENV'];
beforeAll(() => {
  process.env['KYC_IDENTIFIER_HMAC_SECRET'] =
    'test_bytid_kyc_hmac_secret_32chars_min';
});
afterAll(() => {
  if (prevKycHmacSecret === undefined) {
    delete process.env['KYC_IDENTIFIER_HMAC_SECRET'];
  } else {
    process.env['KYC_IDENTIFIER_HMAC_SECRET'] = prevKycHmacSecret;
  }
  if (prevNodeEnv === undefined) {
    delete process.env['NODE_ENV'];
  } else {
    process.env['NODE_ENV'] = prevNodeEnv;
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
} from '../src/db/schema.ts';
import {
  resetKycVerificationProvider,
  setKycVerificationProvider,
} from '../src/modules/kyc/kyc.service.ts';
import { BytidKycProvider } from '../src/modules/kyc/providers/bytid.provider.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const TEST_SANDBOX_KEY = `uvk_test_int_${runSuffix}`;
const TEST_WEBHOOK_SECRET = `whsec_bytid_int_${runSuffix}`;
const createdEmails: string[] = [];
const createdProfileIds: string[] = [];
const createdWebhookEventIds: string[] = [];

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeEmail(prefix: string): string {
  const email = `${prefix}_${runSuffix}@bytid-kyc.paysplit.test`;
  createdEmails.push(email);
  return email;
}

async function createVerifiedNigerianCustomer(prefix: string) {
  const email = makeEmail(prefix);
  const password = 'BytidPassword!2026';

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

  return { profileId, sessionToken, email };
}

afterEach(() => {
  resetKycVerificationProvider();
  process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
  if (prevNodeEnv === undefined) {
    delete process.env['NODE_ENV'];
  } else {
    process.env['NODE_ENV'] = prevNodeEnv;
  }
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
        .where(inArray(kycWebhookEvents.providerEventId, createdWebhookEventIds));
    }
    const rateKeys = createdProfileIds.flatMap((id) => [
      `kyc-identity:${id}`,
      `kyc-liveness:${id}`,
      `kyc-liveness-poll:${id}`,
      `kyc-challenge:${id}`,
    ]);
    if (rateKeys.length > 0) {
      await tx
        .delete(rateLimitBuckets)
        .where(inArray(rateLimitBuckets.bucketKey, rateKeys));
    }
  });
});

describe('Bytid Hosted Active-Liveness & Face-Match End-to-End Integration', () => {
  it('completes full BVN -> hosted active liveness -> polling -> liveness-backed face match flow and unlocks financial eligibility without storing raw PII', async () => {
    const rawBvn = '22234567891';
    const sessionId = `liv_int_${runSuffix}`;
    let livenessState: 'pending' | 'passed' = 'pending';

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/identity/bvn')) {
        const body = JSON.parse(String(init?.body));
        return jsonResponse({
          success: true,
          data: {
            id: `ver_bvn_${runSuffix}`,
            reference: body.reference,
            status: 'verified',
            id_number: '*******7891',
            field_matches: { first_name: true, last_name: true },
            face_match: null,
          },
        });
      }
      if (url.endsWith('/liveness/sessions')) {
        const body = JSON.parse(String(init?.body));
        expect(body.redirect_url).toContain('/onboarding/kyc?liveness_return=1');
        return jsonResponse({
          success: true,
          data: {
            id: sessionId,
            reference: body.reference,
            url: `https://liveness.bytid.com/session/${sessionId}`,
            status: 'pending',
            usable_for_face_match: false,
            expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
          },
        });
      }
      if (url.endsWith(`/liveness/sessions/${sessionId}`)) {
        return jsonResponse({
          success: true,
          data: {
            id: sessionId,
            reference: 'ps_live_ref',
            status: livenessState,
            usable_for_face_match: livenessState === 'passed',
            expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
          },
        });
      }
      if (url.endsWith('/identity/bvn/face-match')) {
        const body = JSON.parse(String(init?.body));
        expect(body.liveness_session_id).toBe(sessionId);
        expect(body.selfie_image).toBeUndefined();
        return jsonResponse({
          success: true,
          data: {
            id: `fm_bvn_${runSuffix}`,
            reference: body.reference,
            status: 'verified',
            field_matches: { first_name: true, last_name: true },
            face_match: { status: 'matched', score: 97.2, liveness: 'passed' },
            duplicate_check: { status: 'clear' },
          },
        });
      }
      throw new Error(`Unexpected Bytid URL: ${url}`);
    });

    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: TEST_SANDBOX_KEY,
        webhookSecret: TEST_WEBHOOK_SECRET,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    const customer = await createVerifiedNigerianCustomer('bytid_happy');

    // 1. Status reports Bytid hosted_active_liveness
    const statusRes = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.provider).toMatchObject({
      name: 'bytid',
      configured: true,
      livenessMode: 'hosted_active_liveness',
    });

    // 2. Identity verification passes -> overall still IN_PROGRESS, financial still locked
    const idRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityType: 'BVN', identityNumber: rawBvn });
    expect(idRes.status).toBe(200);
    expect(idRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(idRes.body.data.kyc.overallStatus).toBe('IN_PROGRESS');
    expect(idRes.body.data.financialEligibility.isEligible).toBe(false);

    // 3. Start hosted active liveness session
    const startLiveRes = await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(startLiveRes.status).toBe(200);
    expect(startLiveRes.body.livenessSession).toMatchObject({
      providerName: 'bytid',
      captureMode: 'hosted_redirect',
      sessionId,
      hostedUrl: `https://liveness.bytid.com/session/${sessionId}`,
    });

    // 4. Polling while pending keeps liveness IN_PROGRESS
    const pollPending = await request(app)
      .get('/api/v1/kyc/liveness/session')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(pollPending.status).toBe(200);
    expect(pollPending.body.session.sessionStatus).toBe('pending');
    expect(pollPending.body.session.usableForFaceMatch).toBe(false);

    // 5. Attempting face match before liveness passes is strictly blocked
    const earlySubmit = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityNumber: rawBvn, livenessSessionId: sessionId });
    expect(earlySubmit.status).toBe(400);
    expect(earlySubmit.body.code).toBe('LIVENESS_NOT_PASSED');

    // 6. Customer completes hosted session -> poll returns passed + usable_for_face_match=true
    livenessState = 'passed';
    const pollPassed = await request(app)
      .get('/api/v1/kyc/liveness/session')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(pollPassed.status).toBe(200);
    expect(pollPassed.body.session.sessionStatus).toBe('passed');
    expect(pollPassed.body.session.usableForFaceMatch).toBe(true);
    expect(pollPassed.body.data.kyc.livenessStatus).toBe('APPROVED');
    // Still NOT overall approved until face match completes!
    expect(pollPassed.body.data.kyc.overallStatus).toBe('IN_PROGRESS');
    expect(pollPassed.body.data.financialEligibility.isEligible).toBe(false);

    // 7. Wrong 11-digit identifier fails HMAC continuity check
    const wrongIdRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityNumber: '22234567892', livenessSessionId: sessionId });
    expect(wrongIdRes.status).toBe(400);
    expect(wrongIdRes.body.code).toBe('IDENTITY_NUMBER_MISMATCH');

    // 8. Matching 11-digit BVN + verified livenessSessionId approves face match & overall KYC
    const submitRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityNumber: rawBvn, livenessSessionId: sessionId });
    expect(submitRes.status).toBe(200);
    expect(submitRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(submitRes.body.data.kyc.livenessStatus).toBe('APPROVED');
    expect(submitRes.body.data.kyc.faceMatchStatus).toBe('APPROVED');
    expect(submitRes.body.data.kyc.overallStatus).toBe('APPROVED');
    expect(submitRes.body.data.kyc.tier).toBe('tier_1');
    expect(submitRes.body.data.onboarding.kycIdentityCompleted).toBe(true);
    expect(submitRes.body.data.onboarding.kycLivenessCompleted).toBe(true);
    // KYC blockers are completely cleared; only salary collection account provisioning remains
    expect(submitRes.body.data.financialEligibility.blockers).not.toContain(
      'kyc_not_approved',
    );
    expect(submitRes.body.data.financialEligibility.blockers).toEqual([
      'salary_account_not_provisioned',
    ]);

    // 9. Verify zero raw BVN and zero API key persisted in DB tables
    const dbCheck = await withSystemAuthDbContext(async (tx) => {
      const [kycRow] = await tx
        .select()
        .from(kycVerifications)
        .where(eq(kycVerifications.profileId, customer.profileId));
      const audits = await tx
        .select()
        .from(kycAuditEvents)
        .where(eq(kycAuditEvents.profileId, customer.profileId));
      return { kycRow, audits };
    });

    const serializedDb = JSON.stringify(dbCheck);
    expect(serializedDb).not.toContain(rawBvn);
    expect(serializedDb).not.toContain(TEST_SANDBOX_KEY);
    expect(dbCheck.kycRow?.identityMaskedValue).toBe('*******7891');
    expect(dbCheck.audits.length).toBeGreaterThanOrEqual(3);
  });

  it('blocks expired liveness sessions, cross-customer session hijacking, and production sandbox simulation', async () => {
    const rawNinA = '12345678901';
    const rawNinB = '12345678902';
    const sessA = `liv_a_${runSuffix}`;
    const sessB = `liv_b_${runSuffix}`;
    let sessCount = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/identity/nin')) {
        const body = JSON.parse(String(init?.body));
        return jsonResponse({
          success: true,
          data: {
            id: `ver_${body.reference}`,
            reference: body.reference,
            status: 'verified',
            field_matches: { first_name: true, last_name: true },
          },
        });
      }
      if (url.endsWith('/liveness/sessions')) {
        sessCount += 1;
        const id = sessCount === 1 ? sessA : sessB;
        return jsonResponse({
          success: true,
          data: {
            id,
            reference: `ref_${id}`,
            url: `https://liveness.bytid.com/session/${id}`,
            status: 'pending',
            usable_for_face_match: false,
          },
        });
      }
      if (url.endsWith(`/liveness/sessions/${sessA}/simulate`)) {
        return jsonResponse({
          success: true,
          data: {
            id: sessA,
            reference: `ref_${sessA}`,
            status: 'expired',
            usable_for_face_match: false,
          },
        });
      }
      if (url.endsWith(`/liveness/sessions/${sessA}`)) {
        return jsonResponse({
          success: true,
          data: {
            id: sessA,
            reference: `ref_${sessA}`,
            status: 'expired',
            usable_for_face_match: false,
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: TEST_SANDBOX_KEY,
        webhookSecret: TEST_WEBHOOK_SECRET,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    const customerA = await createVerifiedNigerianCustomer('bytid_cust_a');
    const customerB = await createVerifiedNigerianCustomer('bytid_cust_b');

    // Both pass identity and start their own liveness sessions
    await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .send({ identityType: 'NIN', identityNumber: rawNinA })
      .expect(200);
    await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .expect(200);

    await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customerB.sessionToken}`)
      .send({ identityType: 'NIN', identityNumber: rawNinB })
      .expect(200);
    await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${customerB.sessionToken}`)
      .expect(200);

    // Customer B cannot hijack Customer A's livenessSessionId
    const hijackRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customerB.sessionToken}`)
      .send({ identityNumber: rawNinB, livenessSessionId: sessA });
    expect(hijackRes.status).toBe(403);
    expect(hijackRes.body.code).toBe('LIVENESS_SESSION_MISMATCH');

    // RLS isolation: Customer B cannot query Customer A's KYC row
    const rlsRows = await withActorDbContext(
      { profileId: customerB.profileId, role: 'customer' },
      async (tx) =>
        tx
          .select()
          .from(kycVerifications)
          .where(eq(kycVerifications.profileId, customerA.profileId)),
    );
    expect(rlsRows).toHaveLength(0);

    // Sandbox simulation works in test/sandbox mode -> marks expired
    const simRes = await request(app)
      .post('/api/v1/kyc/liveness/simulate')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .send({ outcome: 'expired' });
    expect(simRes.status).toBe(200);
    expect(simRes.body.session.sessionStatus).toBe('expired');
    expect(simRes.body.data.kyc.livenessStatus).toBe('REVERIFICATION_REQUIRED');

    // Face match against expired session is strictly blocked
    const expiredSubmit = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .send({ identityNumber: rawNinA, livenessSessionId: sessA });
    expect(expiredSubmit.status).toBe(400);
    expect(expiredSubmit.body.code).toBe('LIVENESS_SESSION_EXPIRED');

    // NODE_ENV=production + PAYSPLIT_APP_MODE=sandbox permits sandbox simulation (Netlify compatibility)
    process.env['NODE_ENV'] = 'production';
    process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
    const netlifySim = await request(app)
      .post('/api/v1/kyc/liveness/simulate')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .send({ outcome: 'expired' });
    expect(netlifySim.status).toBe(200);

    // Non-sandbox PAYSPLIT_APP_MODE strictly blocks sandbox simulation endpoint
    process.env['PAYSPLIT_APP_MODE'] = 'production';
    const prodSim = await request(app)
      .post('/api/v1/kyc/liveness/simulate')
      .set('Authorization', `Bearer ${customerA.sessionToken}`)
      .send({ outcome: 'passed' });
    expect(prodSim.status).toBe(403);
    expect(prodSim.body.code).toBe('SANDBOX_SIMULATION_FORBIDDEN');
  });

  it('processes optional signed Bytid webhooks idempotently and rejects invalid signatures', async () => {
    const sessWh = `liv_wh_${runSuffix}`;
    const eventId = `evt_bytid_int_${runSuffix}`;
    createdWebhookEventIds.push(eventId);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/identity/bvn')) {
        const body = JSON.parse(String(init?.body));
        return jsonResponse({
          success: true,
          data: {
            id: `ver_wh_${runSuffix}`,
            reference: body.reference,
            status: 'verified',
            field_matches: { first_name: true, last_name: true },
          },
        });
      }
      if (url.endsWith('/liveness/sessions')) {
        return jsonResponse({
          success: true,
          data: {
            id: sessWh,
            reference: 'ps_wh_ref',
            url: `https://liveness.bytid.com/session/${sessWh}`,
            status: 'pending',
            usable_for_face_match: false,
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: TEST_SANDBOX_KEY,
        webhookSecret: TEST_WEBHOOK_SECRET,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    const customer = await createVerifiedNigerianCustomer('bytid_wh');
    await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityType: 'BVN', identityNumber: '22234567891' })
      .expect(200);
    await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .expect(200);

    const payload = JSON.stringify({
      event: 'liveness.completed',
      timestamp: new Date().toISOString(),
      data: {
        id: sessWh,
        reference: 'ps_wh_ref',
        status: 'passed',
        usable_for_face_match: true,
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto
      .createHmac('sha256', TEST_WEBHOOK_SECRET)
      .update(`${ts}.${payload}`, 'utf8')
      .digest('hex');

    // Invalid signature rejected
    const badSigRes = await request(app)
      .post('/api/v1/webhooks/bytid')
      .set('Content-Type', 'application/json')
      .set('Bytid-Signature', `t=${ts},v1=deadbeef`)
      .set('Bytid-Event', 'liveness.completed')
      .set('Bytid-Event-Id', eventId)
      .send(payload);
    expect(badSigRes.status).toBe(401);

    // Valid signature processed
    const okRes = await request(app)
      .post('/api/v1/webhooks/bytid')
      .set('Content-Type', 'application/json')
      .set('Bytid-Signature', `t=${ts},v1=${sig}`)
      .set('Bytid-Event', 'liveness.completed')
      .set('Bytid-Event-Id', eventId)
      .send(payload);
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({
      accepted: true,
      duplicate: false,
      processingStatus: 'processed',
    });

    // Replay is deduplicated cleanly
    const dupRes = await request(app)
      .post('/api/v1/webhooks/bytid')
      .set('Content-Type', 'application/json')
      .set('Bytid-Signature', `t=${ts},v1=${sig}`)
      .set('Bytid-Event', 'liveness.completed')
      .set('Bytid-Event-Id', eventId)
      .send(payload);
    expect(dupRes.status).toBe(200);
    expect(dupRes.body).toMatchObject({
      accepted: true,
      duplicate: true,
      processingStatus: 'duplicate',
    });
  });
});
