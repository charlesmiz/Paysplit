import { asc, eq, inArray } from 'drizzle-orm';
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

const prevKycHmacSecret = process.env['KYC_IDENTIFIER_HMAC_SECRET'];
const prevNodeEnv = process.env['NODE_ENV'];
const prevAppMode = process.env['PAYSPLIT_APP_MODE'];

beforeAll(() => {
  process.env['KYC_IDENTIFIER_HMAC_SECRET'] =
    'test_bytid_sandbox_assistant_hmac_secret_32chars';
  process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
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
  if (prevAppMode === undefined) {
    delete process.env['PAYSPLIT_APP_MODE'];
  } else {
    process.env['PAYSPLIT_APP_MODE'] = prevAppMode;
  }
});

import { createExpressApp } from '../src/app.ts';
import { withSystemAuthDbContext } from '../src/db/index.ts';
import {
  kycAuditEvents,
  kycVerifications,
  profiles,
  rateLimitBuckets,
} from '../src/db/schema.ts';
import {
  resetKycVerificationProvider,
  setKycVerificationProvider,
} from '../src/modules/kyc/kyc.service.ts';
import { BytidKycProvider } from '../src/modules/kyc/providers/bytid.provider.ts';
import {
  BYTID_SANDBOX_FIXTURES,
  buildKycSandboxGuideForCustomer,
  generateAccountSandboxIdentityNumber,
  getBytidSandboxFixtureById,
} from '../src/modules/kyc/providers/bytid-sandbox-fixtures.ts';
import { DojahKycProvider } from '../src/modules/kyc/providers/dojah.provider.ts';
import { getAuthenticatedContextByProfileId } from '../src/modules/users/users.service.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const TEST_SANDBOX_KEY = `uvk_test_assistant_${runSuffix}`;
const createdEmails: string[] = [];
const createdProfileIds: string[] = [];

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeEmail(prefix: string): string {
  const email = `${prefix}_${runSuffix}@assistant-kyc.paysplit.test`;
  createdEmails.push(email);
  return email;
}

async function createNigerianCustomer(
  prefix: string,
  firstName = 'Emmanuel',
  lastName = 'Bassey',
) {
  const email = makeEmail(prefix);
  const password = 'BytidAssistant!2026';

  const reg = await request(app)
    .post('/api/v1/auth/register')
    .set('X-Requested-With', 'PaySplitClient')
    .send({
      firstName,
      lastName,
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

  return { profileId, sessionToken, email, firstName, lastName };
}

function createBytidRuleMockFetch(options?: {
  sessionIdPrefix?: string;
  onIdentityLookup?: (url: string, body: Record<string, unknown>) => void;
  onFaceMatch?: (url: string, body: Record<string, unknown>) => void;
}) {
  let sessionState: 'pending' | 'passed' | 'failed' | 'expired' = 'pending';
  let seq = 0;
  let currentSessionId = `${options?.sessionIdPrefix ?? 'liv_assist'}_${runSuffix}_1`;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);

    if (url.endsWith('/identity/bvn') || url.endsWith('/identity/nin')) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      options?.onIdentityLookup?.(url, body);

      const idValue = String(body.id_number ?? body.bvn ?? body.nin ?? '');
      const suffix = idValue.slice(-2);

      if (suffix === '00') {
        return jsonResponse({
          success: true,
          data: {
            id: `ver_nf_${++seq}`,
            reference: body.reference,
            status: 'not_found',
            id_number: `*******${idValue.slice(-4)}`,
          },
        });
      }

      if (suffix === '99') {
        return jsonResponse({
          success: true,
          data: {
            id: `ver_fail_${++seq}`,
            reference: body.reference,
            status: 'failed',
            id_number: `*******${idValue.slice(-4)}`,
          },
        });
      }

      // Synthetic registry record determined by Bytid suffix rules
      const registryFirst = suffix === '97' ? 'tunde' : 'adaeze';
      const registryLast = suffix === '97' ? 'bello' : 'okafor';
      const submittedFirst = String(body.first_name ?? '').trim().toLowerCase();
      const submittedLast = String(body.last_name ?? '').trim().toLowerCase();

      return jsonResponse({
        success: true,
        data: {
          id: `ver_ok_${++seq}`,
          reference: body.reference,
          status: 'verified',
          id_number: `*******${idValue.slice(-4)}`,
          field_matches: {
            first_name: submittedFirst === registryFirst,
            last_name: submittedLast === registryLast,
          },
          face_match: null,
        },
      });
    }

    if (url.endsWith('/liveness/sessions')) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sessionState = 'pending';
      currentSessionId = `${options?.sessionIdPrefix ?? 'liv_assist'}_${runSuffix}_${++seq}`;
      return jsonResponse({
        success: true,
        data: {
          id: currentSessionId,
          reference: body.reference,
          url: `https://liveness.bytid.com/session/${currentSessionId}`,
          status: 'pending',
          usable_for_face_match: false,
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      });
    }

    if (url.endsWith(`/liveness/sessions/${currentSessionId}/simulate`)) {
      const body = JSON.parse(String(init?.body)) as {
        outcome: 'passed' | 'failed' | 'expired';
      };
      sessionState = body.outcome;
      return jsonResponse({
        success: true,
        data: {
          id: currentSessionId,
          reference: 'ps_sim_ref',
          status: sessionState,
          usable_for_face_match: sessionState === 'passed',
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      });
    }

    if (url.endsWith(`/liveness/sessions/${currentSessionId}`)) {
      return jsonResponse({
        success: true,
        data: {
          id: currentSessionId,
          reference: 'ps_poll_ref',
          status: sessionState,
          usable_for_face_match: sessionState === 'passed',
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      });
    }

    if (
      url.endsWith('/identity/bvn/face-match') ||
      url.endsWith('/identity/nin/face-match')
    ) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      options?.onFaceMatch?.(url, body);

      const idValue = String(body.id_number ?? body.bvn ?? body.nin ?? '');
      const suffix = idValue.slice(-2);
      const registryFirst = suffix === '97' ? 'tunde' : 'adaeze';
      const registryLast = suffix === '97' ? 'bello' : 'okafor';
      const submittedFirst = String(body.first_name ?? '').trim().toLowerCase();
      const submittedLast = String(body.last_name ?? '').trim().toLowerCase();

      return jsonResponse({
        success: true,
        data: {
          id: `fm_${++seq}`,
          reference: body.reference,
          status: 'verified',
          field_matches: {
            first_name: submittedFirst === registryFirst,
            last_name: submittedLast === registryLast,
          },
          face_match:
            suffix === '98'
              ? { status: 'not_matched', score: 21.4, liveness: 'passed' }
              : { status: 'matched', score: 96.8, liveness: 'passed' },
          duplicate_check: { status: 'clear' },
        },
      });
    }

    throw new Error(`Unexpected mocked Bytid URL: ${url}`);
  });

  return { fetchMock, getCurrentSessionId: () => currentSessionId };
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

describe('Bytid Sandbox Fixture Catalogue & Deterministic Number Generator', () => {
  it('grounds all documented Bytid last-two-digit fixtures and generates stable 11-digit account numbers', () => {
    expect(BYTID_SANDBOX_FIXTURES.map((f) => [f.id, f.suffix])).toEqual([
      ['bytid_verified_adaeze', '96'],
      ['bytid_verified_tunde', '97'],
      ['bytid_face_match_mismatch', '98'],
      ['bytid_not_found', '00'],
      ['bytid_registry_failure', '99'],
    ]);

    const adaeze = getBytidSandboxFixtureById('bytid_verified_adaeze');
    expect(adaeze).not.toBeNull();
    expect(adaeze?.expectedFirstName).toBe('Adaeze');
    expect(adaeze?.expectedLastName).toBe('Okafor');
    expect(adaeze?.expectedDisplayName).toBe('Adaeze Test Okafor');
    expect(adaeze?.dateOfBirth).toBe('1990-01-15');

    const bvnA1 = generateAccountSandboxIdentityNumber('profile_a', 'BVN', adaeze!);
    const bvnA2 = generateAccountSandboxIdentityNumber('profile_a', 'BVN', adaeze!);
    const bvnB1 = generateAccountSandboxIdentityNumber('profile_b', 'BVN', adaeze!);
    const ninA1 = generateAccountSandboxIdentityNumber('profile_a', 'NIN', adaeze!);

    expect(bvnA1).toMatch(/^222\d{6}96$/);
    expect(bvnA1).toBe(bvnA2);
    expect(bvnB1).toMatch(/^222\d{6}96$/);
    expect(bvnB1).not.toBe(bvnA1);
    expect(ninA1).toMatch(/^100\d{6}96$/);

    const guide = buildKycSandboxGuideForCustomer({
      profileId: 'profile_a',
      firstName: 'Emmanuel',
      lastName: 'Bassey',
    });
    expect(guide.accountProfileName).toBe('Emmanuel Bassey');
    expect(guide.disclaimer).toBe(
      'Sandbox identity verification tests a Bytid-provided synthetic identity. It does not verify your personal government identity.',
    );
    expect(guide.fixtures).toHaveLength(5);
  });
});

describe('KYC Sandbox Identity Assistant, Recovery & Safeguards Integration', () => {
  it('provides sandboxGuide equally to existing rejected accounts and new accounts, recovers from NAME_MISMATCH without altering profile name, and preserves audit history', async () => {
    const identityRequests: Array<Record<string, unknown>> = [];
    const faceMatchRequests: Array<Record<string, unknown>> = [];
    const { fetchMock } = createBytidRuleMockFetch({
      onIdentityLookup: (_url, body) => identityRequests.push(body),
      onFaceMatch: (_url, body) => faceMatchRequests.push(body),
    });

    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: TEST_SANDBOX_KEY,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    const existingCustomer = await createNigerianCustomer(
      'existing_mismatch',
      'Emmanuel',
      'Bassey',
    );
    const newCustomer = await createNigerianCustomer(
      'new_customer',
      'Chinedu',
      'Nwosu',
    );

    // Simulate a legacy existing account stuck on NAME_MISMATCH
    await withSystemAuthDbContext(async (tx) => {
      const now = new Date();
      const [kycRow] = await tx
        .update(kycVerifications)
        .set({
          identityType: 'BVN',
          identityStatus: 'REJECTED',
          identityMaskedValue: '*******7896',
          livenessStatus: 'NOT_STARTED',
          faceMatchStatus: 'NOT_STARTED',
          overallStatus: 'REJECTED',
          status: 'rejected',
          tier: 'tier_0',
          providerName: 'bytid',
          providerReference: `legacy_ref_${runSuffix}`,
          identityProviderReference: `legacy_ref_${runSuffix}`,
          failureCode: 'NAME_MISMATCH',
          rejectionReason:
            'The legal name on your PaySplit profile does not match the official identity record.',
          attemptCount: 1,
          submittedAt: now,
          reviewedAt: now,
          updatedAt: now,
        })
        .where(eq(kycVerifications.profileId, existingCustomer.profileId))
        .returning();

      await tx.insert(kycAuditEvents).values({
        profileId: existingCustomer.profileId,
        kycVerificationId: kycRow.id,
        eventType: 'kyc.identity_rejected',
        actorType: 'customer',
        previousOverallStatus: 'NOT_STARTED',
        nextOverallStatus: 'REJECTED',
        previousIdentityStatus: 'NOT_STARTED',
        nextIdentityStatus: 'REJECTED',
        previousLivenessStatus: 'NOT_STARTED',
        nextLivenessStatus: 'NOT_STARTED',
        previousFaceMatchStatus: 'NOT_STARTED',
        nextFaceMatchStatus: 'NOT_STARTED',
        providerName: 'bytid',
        providerReference: `legacy_ref_${runSuffix}`,
        reasonCode: 'NAME_MISMATCH',
        summary: 'Legacy mismatch before assistant enhancement.',
      });
    });

    // Both existing and new customers receive identical sandbox assistant metadata tailored to their account
    const existingStatus = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${existingCustomer.sessionToken}`);
    expect(existingStatus.status).toBe(200);
    expect(existingStatus.body.data.sandboxGuide).toBeTruthy();
    expect(existingStatus.body.data.sandboxGuide.accountProfileName).toBe(
      'Emmanuel Bassey',
    );
    expect(existingStatus.body.data.kyc.failureCode).toBe('NAME_MISMATCH');

    const newStatus = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${newCustomer.sessionToken}`);
    expect(newStatus.status).toBe(200);
    expect(newStatus.body.data.sandboxGuide).toBeTruthy();
    expect(newStatus.body.data.sandboxGuide.accountProfileName).toBe(
      'Chinedu Nwosu',
    );

    const adaezeFixture = existingStatus.body.data.sandboxGuide.fixtures.find(
      (f: { id: string }) => f.id === 'bytid_verified_adaeze',
    );
    expect(adaezeFixture.bvnTestNumber).toMatch(/^222\d{6}96$/);

    // Unsupported sandboxFixtureId must fail cleanly
    const badFixtureRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${existingCustomer.sessionToken}`)
      .send({
        identityType: 'BVN',
        identityNumber: adaezeFixture.bvnTestNumber,
        sandboxFixtureId: 'bytid_nonexistent_fixture',
      });
    expect(badFixtureRes.status).toBe(400);
    expect(badFixtureRes.body.code).toBe('INVALID_SANDBOX_FIXTURE');
    expect(identityRequests).toHaveLength(0);

    // Submit recovery using Ada Test Okafor fixture while profile remains Emmanuel Bassey
    const idVerifyRes = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${existingCustomer.sessionToken}`)
      .send({
        identityType: 'BVN',
        identityNumber: adaezeFixture.bvnTestNumber,
        sandboxFixtureId: 'bytid_verified_adaeze',
      });
    expect(idVerifyRes.status).toBe(200);
    expect(idVerifyRes.body.data.kyc.identityStatus).toBe('APPROVED');
    expect(idVerifyRes.body.data.kyc.overallStatus).toBe('IN_PROGRESS');
    expect(idVerifyRes.body.data.profile.firstName).toBe('Emmanuel');
    expect(idVerifyRes.body.data.profile.lastName).toBe('Bassey');

    // Verify Bytid received server-resolved synthetic fixture name, NOT customer profile name
    expect(identityRequests).toHaveLength(1);
    expect(identityRequests[0]).toMatchObject({
      id_number: adaezeFixture.bvnTestNumber,
      first_name: 'Adaeze',
      last_name: 'Okafor',
    });

    // Start liveness session and simulate passed via Bytid sandbox endpoint
    const startLiveRes = await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${existingCustomer.sessionToken}`);
    expect(startLiveRes.status).toBe(200);
    const liveSessionId = startLiveRes.body.livenessSession.sessionId as string;

    const simPassedRes = await request(app)
      .post('/api/v1/kyc/liveness/simulate')
      .set('Authorization', `Bearer ${existingCustomer.sessionToken}`)
      .send({ outcome: 'passed' });
    expect(simPassedRes.status).toBe(200);
    expect(simPassedRes.body.session).toMatchObject({
      sessionStatus: 'passed',
      usableForFaceMatch: true,
    });
    // Simulation alone MUST NOT approve overall KYC before Step 3 face-match
    expect(simPassedRes.body.data.kyc.livenessStatus).toBe('APPROVED');
    expect(simPassedRes.body.data.kyc.faceMatchStatus).toBe('NOT_STARTED');
    expect(simPassedRes.body.data.kyc.overallStatus).toBe('IN_PROGRESS');
    expect(simPassedRes.body.data.financialEligibility.isEligible).toBe(false);

    // Step 3 face match still uses resolved fixture Adaeze Okafor (without mutating profile)
    const faceMatchRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${existingCustomer.sessionToken}`)
      .send({
        identityNumber: adaezeFixture.bvnTestNumber,
        livenessSessionId: liveSessionId,
      });
    expect(faceMatchRes.status).toBe(200);
    expect(faceMatchRes.body.data.kyc.overallStatus).toBe('APPROVED');
    expect(faceMatchRes.body.data.kyc.tier).toBe('tier_1');
    expect(faceMatchRes.body.data.financialEligibility.blockers).not.toContain(
      'kyc_not_approved',
    );
    expect(faceMatchRes.body.data.financialEligibility.blockers).toEqual([
      'salary_account_not_provisioned',
    ]);
    expect(faceMatchRes.body.data.profile.firstName).toBe('Emmanuel');
    expect(faceMatchRes.body.data.profile.lastName).toBe('Bassey');

    expect(faceMatchRequests).toHaveLength(1);
    expect(faceMatchRequests[0]).toMatchObject({
      id_number: adaezeFixture.bvnTestNumber,
      liveness_session_id: liveSessionId,
      first_name: 'Adaeze',
      last_name: 'Okafor',
    });

    // Historical audit trail is preserved (legacy NAME_MISMATCH row + identity + liveness sim + biometric approved)
    const auditRows = await withSystemAuthDbContext(async (tx) => {
      return tx
        .select()
        .from(kycAuditEvents)
        .where(eq(kycAuditEvents.profileId, existingCustomer.profileId))
        .orderBy(asc(kycAuditEvents.createdAt));
    });
    expect(auditRows.length).toBeGreaterThanOrEqual(4);
    expect(auditRows.some((r) => r.reasonCode === 'NAME_MISMATCH')).toBe(true);
    expect(
      auditRows.some(
        (r) =>
          r.eventType === 'kyc.identity_approved' &&
          r.summary.includes('[mode:sandbox; fixture:bytid_verified_adaeze; scenario:verified_success]'),
      ),
    ).toBe(true);
    expect(
      auditRows.some(
        (r) =>
          r.eventType === 'kyc.biometric_approved' &&
          r.summary.includes('[mode:sandbox; fixture:bytid_verified_adaeze; scenario:verified_success]'),
      ),
    ).toBe(true);

    // Approved accounts CANNOT restart KYC via /identity/start
    const restartApprovedRes = await request(app)
      .post('/api/v1/kyc/identity/start')
      .set('Authorization', `Bearer ${existingCustomer.sessionToken}`)
      .send({ identityType: 'NIN' });
    expect(restartApprovedRes.status).toBe(409);
    expect(restartApprovedRes.body.code).toBe('KYC_ALREADY_APPROVED');

    // Sandbox-approved KYC cannot grant financial eligibility if environment ever flips out of sandbox
    process.env['PAYSPLIT_APP_MODE'] = 'production';
    const nonSandboxContext = await getAuthenticatedContextByProfileId(
      existingCustomer.profileId,
      { profileId: existingCustomer.profileId, role: 'customer' },
    );
    expect(nonSandboxContext?.financialEligibility.isEligible).toBe(false);
    expect(nonSandboxContext?.financialEligibility.canReceiveSalary).toBe(
      false,
    );
    expect(nonSandboxContext?.financialEligibility.blockers).toContain(
      'kyc_not_approved',
    );
  });

  it('supports simulated liveness failed/expired recovery and controlled identity/start recovery on face-match rejection or PENDING_REVIEW without wiping audit history', async () => {
    const { fetchMock } = createBytidRuleMockFetch({
      sessionIdPrefix: 'liv_recov',
    });

    setKycVerificationProvider(
      new BytidKycProvider({
        apiKey: TEST_SANDBOX_KEY,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    );

    const customer = await createNigerianCustomer('recovery_user', 'Sadiq', 'Umar');
    const statusRes = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    const faceMismatchFixture = statusRes.body.data.sandboxGuide.fixtures.find(
      (f: { id: string }) => f.id === 'bytid_face_match_mismatch',
    );
    const adaezeFixture = statusRes.body.data.sandboxGuide.fixtures.find(
      (f: { id: string }) => f.id === 'bytid_verified_adaeze',
    );
    expect(faceMismatchFixture.ninTestNumber).toMatch(/^100\d{6}98$/);

    // Step 1 with ...98 fixture passes lookup
    const step1 = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({
        identityType: 'NIN',
        identityNumber: faceMismatchFixture.ninTestNumber,
        sandboxFixtureId: 'bytid_face_match_mismatch',
      });
    expect(step1.status).toBe(200);
    expect(step1.body.data.kyc.identityStatus).toBe('APPROVED');

    // Launch liveness session #1 -> simulate failed -> then simulate expired -> verify both handled cleanly
    const liveness1 = await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(liveness1.status).toBe(200);
    const sid1 = liveness1.body.livenessSession.sessionId as string;

    const simFailed = await request(app)
      .post('/api/v1/kyc/liveness/simulate')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ outcome: 'failed' });
    expect(simFailed.status).toBe(200);
    expect(simFailed.body.session.sessionStatus).toBe('failed');
    expect(simFailed.body.data.kyc.livenessStatus).toBe('REJECTED');
    expect(simFailed.body.data.kyc.overallStatus).toBe('REJECTED');

    const simExpired = await request(app)
      .post('/api/v1/kyc/liveness/simulate')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ outcome: 'expired' });
    expect(simExpired.status).toBe(200);
    expect(simExpired.body.session.sessionStatus).toBe('expired');
    expect(simExpired.body.data.kyc.livenessStatus).toBe(
      'REVERIFICATION_REQUIRED',
    );

    // Submit face-match on failed/expired session is blocked
    const blockedFaceMatch = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({
        identityNumber: faceMismatchFixture.ninTestNumber,
        livenessSessionId: sid1,
      });
    expect(blockedFaceMatch.status).toBe(400);
    expect(blockedFaceMatch.body.code).toBe('LIVENESS_SESSION_EXPIRED');

    // Launch liveness session #2 -> simulate passed -> face match triggers ...98 mismatch
    const liveness2 = await request(app)
      .post('/api/v1/kyc/liveness/start')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    const sid2 = liveness2.body.livenessSession.sessionId as string;

    const simPass2 = await request(app)
      .post('/api/v1/kyc/liveness/simulate')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ outcome: 'passed' });
    expect(simPass2.status).toBe(200);

    const mismatchRes = await request(app)
      .post('/api/v1/kyc/liveness/submit')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({
        identityNumber: faceMismatchFixture.ninTestNumber,
        livenessSessionId: sid2,
      });
    expect(mismatchRes.status).toBe(200);
    expect(mismatchRes.body.data.kyc.faceMatchStatus).toBe('REJECTED');
    expect(mismatchRes.body.data.kyc.failureCode).toBe('FACE_MATCH_MISMATCH');
    expect(mismatchRes.body.data.kyc.overallStatus).toBe('REJECTED');

    // Controlled recovery via /api/v1/kyc/identity/start resets stale Step 1/2/3 refs and allows fresh ...96 run
    const startFresh = await request(app)
      .post('/api/v1/kyc/identity/start')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityType: 'BVN' });
    expect(startFresh.status).toBe(200);
    expect(startFresh.body.data.kyc).toMatchObject({
      identityType: 'BVN',
      identityStatus: 'IN_PROGRESS',
      livenessStatus: 'NOT_STARTED',
      faceMatchStatus: 'NOT_STARTED',
      overallStatus: 'IN_PROGRESS',
      failureCode: null,
      rejectionReason: null,
      identityMaskedValue: null,
      livenessProviderReference: null,
    });

    // Complete recovery with ...96 BVN fixture
    const step1Clean = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({
        identityType: 'BVN',
        identityNumber: adaezeFixture.bvnTestNumber,
        sandboxFixtureId: 'bytid_verified_adaeze',
      });
    expect(step1Clean.status).toBe(200);
    expect(step1Clean.body.data.kyc.identityStatus).toBe('APPROVED');

    // Also verify PENDING_REVIEW state can safely invoke /api/v1/kyc/identity/start recovery
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(kycVerifications)
        .set({
          overallStatus: 'PENDING_REVIEW',
          identityStatus: 'PENDING_REVIEW',
          status: 'in_review',
        })
        .where(eq(kycVerifications.profileId, customer.profileId));
    });

    const recoverPending = await request(app)
      .post('/api/v1/kyc/identity/start')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ identityType: 'BVN' });
    expect(recoverPending.status).toBe(200);
    expect(recoverPending.body.data.kyc.overallStatus).toBe('IN_PROGRESS');

    const auditRows = await withSystemAuthDbContext(async (tx) => {
      return tx
        .select()
        .from(kycAuditEvents)
        .where(eq(kycAuditEvents.profileId, customer.profileId));
    });
    expect(
      auditRows.some(
        (r) =>
          r.eventType === 'kyc.biometric_rejected' &&
          r.reasonCode === 'FACE_MATCH_MISMATCH',
      ),
    ).toBe(true);
    expect(
      auditRows.filter((r) => r.eventType === 'kyc.identity_started').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('hides sandboxGuide and blocks sandboxFixtureId & liveness/simulate outside configured Bytid sandbox', async () => {
    const customer = await createNigerianCustomer('non_sandbox_guard', 'Tobi', 'Ade');

    // 1. When provider is unconfigured Bytid
    setKycVerificationProvider(new BytidKycProvider({ apiKey: '' }));
    const unconfiguredStatus = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(unconfiguredStatus.status).toBe(200);
    expect(unconfiguredStatus.body.data.sandboxGuide).toBeNull();

    const unconfiguredFixtureSubmit = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({
        identityType: 'BVN',
        identityNumber: '22234567896',
        sandboxFixtureId: 'bytid_verified_adaeze',
      });
    expect(unconfiguredFixtureSubmit.status).toBe(403);
    expect(unconfiguredFixtureSubmit.body.code).toBe(
      'SANDBOX_SIMULATION_FORBIDDEN',
    );

    // 2. When provider is Dojah (non-Bytid)
    setKycVerificationProvider(
      new DojahKycProvider({
        appId: 'app_test_1',
        privateKey: 'sk_test_1',
        environment: 'sandbox',
      }),
    );
    const dojahStatus = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(dojahStatus.status).toBe(200);
    expect(dojahStatus.body.data.sandboxGuide).toBeNull();

    const dojahFixtureSubmit = await request(app)
      .post('/api/v1/kyc/identity/verify')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({
        identityType: 'BVN',
        identityNumber: '22234567896',
        sandboxFixtureId: 'bytid_verified_adaeze',
      });
    expect(dojahFixtureSubmit.status).toBe(403);
    expect(dojahFixtureSubmit.body.code).toBe('SANDBOX_SIMULATION_FORBIDDEN');

    // 3. When PAYSPLIT_APP_MODE is not sandbox even with configured Bytid
    setKycVerificationProvider(
      new BytidKycProvider({ apiKey: TEST_SANDBOX_KEY }),
    );
    process.env['PAYSPLIT_APP_MODE'] = 'production';

    const nonSandboxStatus = await request(app)
      .get('/api/v1/kyc/status')
      .set('Authorization', `Bearer ${customer.sessionToken}`);
    expect(nonSandboxStatus.status).toBe(200);
    expect(nonSandboxStatus.body.data.sandboxGuide).toBeNull();

    const nonSandboxSim = await request(app)
      .post('/api/v1/kyc/liveness/simulate')
      .set('Authorization', `Bearer ${customer.sessionToken}`)
      .send({ outcome: 'passed' });
    expect(nonSandboxSim.status).toBe(403);
    expect(nonSandboxSim.body.code).toBe('SANDBOX_SIMULATION_FORBIDDEN');
  });
});
