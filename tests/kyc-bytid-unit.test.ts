import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  redactSensitiveObject,
  redactSensitiveText,
} from '../src/lib/security/redaction.ts';
import { KycProviderError } from '../src/modules/kyc/kyc-provider.interface.ts';
import {
  getKycVerificationProvider,
  resetKycVerificationProvider,
  resolveConfiguredKycProviderName,
} from '../src/modules/kyc/kyc-provider.registry.ts';
import { BytidKycProvider } from '../src/modules/kyc/providers/bytid.provider.ts';

const TEST_SANDBOX_KEY = 'uvk_test_paysplit_mock_sandbox_key_12345';
const TEST_LIVE_KEY = 'uvk_live_paysplit_mock_live_key_12345';
const TEST_WEBHOOK_SECRET = 'whsec_bytid_unit_test_secret_12345';

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function signBytidWebhook(
  rawBody: string,
  secret: string,
  timestampSeconds: number,
): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${sig}`;
}

const originalEnv = {
  KYC_PROVIDER: process.env['KYC_PROVIDER'],
  BYTID_API_KEY: process.env['BYTID_API_KEY'],
  DOJAH_APP_ID: process.env['DOJAH_APP_ID'],
  DOJAH_PRIVATE_KEY: process.env['DOJAH_PRIVATE_KEY'],
  NODE_ENV: process.env['NODE_ENV'],
};

afterEach(() => {
  resetKycVerificationProvider();
  for (const [key, val] of Object.entries(originalEnv)) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
});

describe('BytidKycProvider — Configuration & Provider Selector', () => {
  it('defaults KYC_PROVIDER to bytid and never falls back to Dojah when BYTID_API_KEY is missing', async () => {
    delete process.env['KYC_PROVIDER'];
    delete process.env['BYTID_API_KEY'];
    process.env['DOJAH_APP_ID'] = 'dojah_app_123';
    process.env['DOJAH_PRIVATE_KEY'] = 'dojah_priv_123';

    expect(resolveConfiguredKycProviderName()).toBe('bytid');
    const provider = getKycVerificationProvider();
    expect(provider.providerName).toBe('bytid');
    expect(provider.isConfigured()).toBe(false);
    expect(provider.getConfigurationStatus()).toMatchObject({
      providerName: 'bytid',
      configured: false,
      missingEnvVars: ['BYTID_API_KEY'],
      livenessMode: 'hosted_active_liveness',
    });

    await expect(
      provider.verifyIdentity({
        profileId: 'prof_1',
        identityType: 'BVN',
        identityNumber: '22234567891',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_NOT_CONFIGURED',
      statusCode: 503,
    });
  });

  it('selects Dojah only when KYC_PROVIDER=dojah and fails closed on unknown KYC_PROVIDER', async () => {
    process.env['KYC_PROVIDER'] = 'dojah';
    expect(getKycVerificationProvider().providerName).toBe('dojah');

    process.env['KYC_PROVIDER'] = 'unknown_provider';
    const unsupported = getKycVerificationProvider();
    expect(unsupported.isConfigured()).toBe(false);
    await expect(
      unsupported.startIdentityVerification({
        profileId: 'prof_1',
        identityType: 'BVN',
        countryCode: 'NG',
      }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_NOT_CONFIGURED',
      statusCode: 503,
    });
  });

  it('rejects malformed BYTID_API_KEY lacking uvk_test_ or uvk_live_ prefix', async () => {
    const provider = new BytidKycProvider({
      apiKey: 'invalid_key_format_abc',
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    expect(provider.isConfigured()).toBe(false);
    await expect(
      provider.verifyIdentity({
        profileId: 'prof_1',
        identityType: 'NIN',
        identityNumber: '12345678901',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_ERROR',
      statusCode: 503,
    });
  });
});

describe('BytidKycProvider — BVN & NIN Verification and Field Matches', () => {
  it('verifies BVN via POST /identity/bvn with Bearer auth and approves when success=true, status=verified, and field_matches pass', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.bytid.com/v1/identity/bvn');
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>)['Authorization']).toBe(
        `Bearer ${TEST_SANDBOX_KEY}`,
      );
      const parsedBody = JSON.parse(String(init?.body));
      expect(parsedBody).toMatchObject({
        id_number: '22234567891',
        first_name: 'Ada',
        last_name: 'Okafor',
        dob: '1994-05-12',
      });
      expect(typeof parsedBody.reference).toBe('string');
      expect(parsedBody.reference.length).toBeGreaterThan(8);

      return jsonResponse({
        success: true,
        data: {
          id: 'ver_bvn_001',
          reference: parsedBody.reference,
          type: 'identity',
          service: 'bvn',
          status: 'verified',
          id_number: '*******7891',
          field_matches: {
            first_name: true,
            last_name: true,
            date_of_birth: true,
          },
          face_match: null,
        },
      });
    });

    const provider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const result = await provider.verifyIdentity({
      profileId: 'prof_abc12345',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
      dateOfBirth: '1994-05-12',
    });

    expect(result.providerName).toBe('bytid');
    expect(result.providerReference).toBe('ver_bvn_001');
    expect(result.identityStatus).toBe('APPROVED');
    expect(result.maskedIdentifier).toBe('*******7891');
    expect(result.summary).not.toContain('22234567891');
  });

  it('handles NIN not_found (ending 00) and failed (ending 99) statuses as REJECTED', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'ver_nin_00',
            reference: 'ref_00',
            status: 'not_found',
            field_matches: null,
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'ver_nin_99',
            reference: 'ref_99',
            status: 'failed',
            field_matches: null,
          },
        }),
      );

    const provider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const notFoundRes = await provider.verifyIdentity({
      profileId: 'prof_1',
      identityType: 'NIN',
      identityNumber: '12345678900',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
    });
    expect(notFoundRes.identityStatus).toBe('REJECTED');
    expect(notFoundRes.failureCode).toBe('IDENTITY_NOT_FOUND');

    const failedRes = await provider.verifyIdentity({
      profileId: 'prof_1',
      identityType: 'NIN',
      identityNumber: '12345678999',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
    });
    expect(failedRes.identityStatus).toBe('REJECTED');
    expect(failedRes.failureCode).toBe('IDENTITY_VERIFICATION_FAILED');
  });

  it('enforces field_matches (name mismatch -> REJECTED, partial -> PENDING_REVIEW, DOB mismatch -> REJECTED) and never approves HTTP 200 with success=false', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'ver_mismatch',
            status: 'verified',
            field_matches: { first_name: false, last_name: false },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'ver_partial',
            status: 'verified',
            field_matches: { first_name: true, last_name: false },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'ver_dob_bad',
            status: 'verified',
            field_matches: {
              first_name: true,
              last_name: true,
              date_of_birth: false,
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            success: false,
            error: {
              code: 'upstream_failure',
              message: 'NIBSS verification unreachable',
            },
          },
          200,
        ),
      );

    const provider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      maxRetries: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const mismatch = await provider.verifyIdentity({
      profileId: 'prof_1',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Wrong',
      expectedLastName: 'Person',
    });
    expect(mismatch.identityStatus).toBe('REJECTED');
    expect(mismatch.failureCode).toBe('NAME_MISMATCH');

    const partial = await provider.verifyIdentity({
      profileId: 'prof_1',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Ada',
      expectedLastName: 'Different',
    });
    expect(partial.identityStatus).toBe('PENDING_REVIEW');
    expect(partial.failureCode).toBe('NAME_PARTIAL_MISMATCH');

    const badDob = await provider.verifyIdentity({
      profileId: 'prof_1',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
      dateOfBirth: '1980-01-01',
    });
    expect(badDob.identityStatus).toBe('REJECTED');
    expect(badDob.failureCode).toBe('DOB_MISMATCH');

    await expect(
      provider.verifyIdentity({
        profileId: 'prof_1',
        identityType: 'BVN',
        identityNumber: '22234567891',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });

  it('reuses the exact idempotency reference on uncertain 5xx retry and maps 409/429/401/503 cleanly', async () => {
    const seenRefs: string[] = [];
    const retryFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body));
      seenRefs.push(parsed.reference);
      if (seenRefs.length === 1) {
        return jsonResponse({ success: false, error: { message: 'Temporary error' } }, 503);
      }
      return jsonResponse({
        success: true,
        data: {
          id: 'ver_retry_ok',
          reference: parsed.reference,
          status: 'verified',
          field_matches: { first_name: true, last_name: true },
        },
      });
    });

    const provider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      maxRetries: 1,
      fetchImpl: retryFetch as unknown as typeof fetch,
    });

    const retried = await provider.verifyIdentity({
      profileId: 'prof_retry',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
    });
    expect(retried.identityStatus).toBe('APPROVED');
    expect(seenRefs).toHaveLength(2);
    expect(seenRefs[0]).toBe(seenRefs[1]);

    // Map 409, 429, 401, 503
    const errFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ success: false, error: { code: 'duplicate_reference' } }, 409),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: false, error: { code: 'rate_limit_exceeded' } }, 429),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: false, error: { code: 'unauthorized' } }, 401),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: false, error: { message: 'Service down' } }, 503),
      );

    const errProvider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      maxRetries: 0,
      fetchImpl: errFetch as unknown as typeof fetch,
    });

    await expect(
      errProvider.verifyIdentity({
        profileId: 'p',
        identityType: 'BVN',
        identityNumber: '22234567891',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_REFERENCE', statusCode: 409 });

    await expect(
      errProvider.verifyIdentity({
        profileId: 'p',
        identityType: 'BVN',
        identityNumber: '22234567891',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED', statusCode: 429 });

    await expect(
      errProvider.verifyIdentity({
        profileId: 'p',
        identityType: 'BVN',
        identityNumber: '22234567891',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_AUTH_ERROR', statusCode: 502 });

    await expect(
      errProvider.verifyIdentity({
        profileId: 'p',
        identityType: 'BVN',
        identityNumber: '22234567891',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', statusCode: 502 });
  });
});

describe('BytidKycProvider — Hosted Active Liveness, Polling, Simulation Guard & Face Match', () => {
  it('creates a hosted active liveness session and polls pending, passed+usable, passed+not-usable, failed, and expired states', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'liv_sess_001',
            reference: 'ps_live_001',
            url: 'https://liveness.bytid.com/session/liv_sess_001',
            status: 'pending',
            usable_for_face_match: false,
            expires_at: '2026-12-14T12:00:00.000Z',
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'liv_sess_001',
            reference: 'ps_live_001',
            status: 'pending',
            usable_for_face_match: false,
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'liv_sess_001',
            reference: 'ps_live_001',
            status: 'passed',
            usable_for_face_match: true,
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'liv_sess_002',
            reference: 'ps_live_002',
            status: 'passed',
            usable_for_face_match: false,
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'liv_sess_003',
            reference: 'ps_live_003',
            status: 'failed',
            usable_for_face_match: false,
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'liv_sess_004',
            reference: 'ps_live_004',
            status: 'expired',
            usable_for_face_match: false,
          },
        }),
      );

    const provider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      maxRetries: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const started = await provider.startLivenessVerification({
      profileId: 'prof_1',
      identityProviderReference: 'ver_bvn_001',
      redirectUrl: 'https://paysplit.app/onboarding/kyc?liveness_return=1',
    });
    expect(started.captureMode).toBe('hosted_redirect');
    expect(started.sessionId).toBe('liv_sess_001');
    expect(started.hostedUrl).toBe('https://liveness.bytid.com/session/liv_sess_001');

    const pending = await provider.getLivenessSessionStatus('liv_sess_001');
    expect(pending.sessionStatus).toBe('pending');
    expect(pending.livenessStatus).toBe('IN_PROGRESS');
    expect(pending.usableForFaceMatch).toBe(false);

    const passedUsable = await provider.getLivenessSessionStatus('liv_sess_001');
    expect(passedUsable.sessionStatus).toBe('passed');
    expect(passedUsable.livenessStatus).toBe('APPROVED');
    expect(passedUsable.usableForFaceMatch).toBe(true);

    const passedNotUsable = await provider.getLivenessSessionStatus('liv_sess_002');
    expect(passedNotUsable.livenessStatus).toBe('REJECTED');
    expect(passedNotUsable.usableForFaceMatch).toBe(false);
    expect(passedNotUsable.failureCode).toBe('LIVENESS_NOT_USABLE_FOR_FACE_MATCH');

    const failed = await provider.getLivenessSessionStatus('liv_sess_003');
    expect(failed.livenessStatus).toBe('REJECTED');
    expect(failed.failureCode).toBe('LIVENESS_CHECK_FAILED');

    const expired = await provider.getLivenessSessionStatus('liv_sess_004');
    expect(expired.livenessStatus).toBe('REVERIFICATION_REQUIRED');
    expect(expired.failureCode).toBe('LIVENESS_SESSION_EXPIRED');
  });

  it('enforces liveness_session_id on face match, rejects raw selfie / liveness=not_checked, and handles matched, not_matched, unavailable, and duplicate_check', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'fm_001',
            status: 'verified',
            field_matches: { first_name: true, last_name: true },
            face_match: { status: 'matched', score: 96.4, liveness: 'passed' },
            duplicate_check: { status: 'clear' },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'fm_002',
            status: 'verified',
            field_matches: { first_name: true, last_name: true },
            face_match: { status: 'not_matched', score: 21.3, liveness: 'passed' },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'fm_003',
            status: 'verified',
            field_matches: { first_name: true, last_name: true },
            face_match: { status: 'unavailable', score: null, liveness: 'passed' },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'fm_004',
            status: 'verified',
            field_matches: { first_name: true, last_name: true },
            face_match: { status: 'matched', score: 94.0, liveness: 'not_checked' },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            id: 'fm_005',
            status: 'verified',
            field_matches: { first_name: true, last_name: true },
            face_match: { status: 'matched', score: 95.0, liveness: 'passed' },
            duplicate_check: { status: 'other_id' },
          },
        }),
      );

    const provider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      maxRetries: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Rejects direct passive verifyLiveness call
    await expect(
      provider.verifyLiveness({
        profileId: 'p1',
        selfieImageBase64: 'A'.repeat(200),
      }),
    ).rejects.toMatchObject({ code: 'LIVENESS_NOT_PASSED', statusCode: 400 });

    // Rejects verifyFaceMatch without livenessSessionId
    await expect(
      provider.verifyFaceMatch({
        profileId: 'p1',
        identityType: 'BVN',
        identityNumber: '22234567891',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
        selfieImageBase64: 'A'.repeat(200),
      }),
    ).rejects.toMatchObject({ code: 'LIVENESS_NOT_PASSED', statusCode: 400 });

    // 1. Matched
    const matched = await provider.verifyFaceMatch({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
      livenessSessionId: 'liv_sess_001',
    });
    expect(matched.faceMatchStatus).toBe('APPROVED');
    // Confirm payload sent liveness_session_id and never selfie_image
    const sentPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(sentPayload.liveness_session_id).toBe('liv_sess_001');
    expect(sentPayload.selfie_image).toBeUndefined();

    // 2. Not matched (e.g. ending 98)
    const notMatched = await provider.verifyFaceMatch({
      profileId: 'p1',
      identityType: 'NIN',
      identityNumber: '12345678998',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
      livenessSessionId: 'liv_sess_001',
    });
    expect(notMatched.faceMatchStatus).toBe('REJECTED');
    expect(notMatched.failureCode).toBe('FACE_MATCH_MISMATCH');

    // 3. Unavailable
    const unavailable = await provider.verifyFaceMatch({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
      livenessSessionId: 'liv_sess_001',
    });
    expect(unavailable.faceMatchStatus).toBe('PENDING_REVIEW');
    expect(unavailable.failureCode).toBe('FACE_MATCH_UNAVAILABLE');

    // 4. Rejects liveness=not_checked even if face_match.status=matched
    const notChecked = await provider.verifyFaceMatch({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '22234567891',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
      livenessSessionId: 'liv_sess_001',
    });
    expect(notChecked.faceMatchStatus).toBe('REJECTED');
    expect(notChecked.failureCode).toBe('LIVENESS_NOT_VERIFIED_ON_FACE_MATCH');

    // 5. Duplicate check other_id routes to review
    const dupFlag = await provider.verifyFaceMatch({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '22234567897',
      expectedFirstName: 'Ada',
      expectedLastName: 'Okafor',
      livenessSessionId: 'liv_sess_001',
    });
    expect(dupFlag.faceMatchStatus).toBe('PENDING_REVIEW');
    expect(dupFlag.failureCode).toBe('DUPLICATE_BIOMETRIC_FLAGGED');
  });

  it('restricts sandbox simulation to uvk_test_ keys under PAYSPLIT_APP_MODE=sandbox even when NODE_ENV=production', async () => {
    const prevNodeEnv = process.env['NODE_ENV'];
    const prevAppMode = process.env['PAYSPLIT_APP_MODE'];
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        success: true,
        data: {
          id: 'liv_sim_1',
          reference: 'ps_live_sim',
          status: 'passed',
          usable_for_face_match: true,
        },
      }),
    );

    try {
      // Sandbox key + NODE_ENV=production + PAYSPLIT_APP_MODE=sandbox -> allowed (Netlify parity)
      process.env['NODE_ENV'] = 'production';
      process.env['PAYSPLIT_APP_MODE'] = 'sandbox';
      const sandboxProvider = new BytidKycProvider({
        apiKey: TEST_SANDBOX_KEY,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(sandboxProvider.getConfigurationStatus().supportsSandboxSimulation).toBe(
        true,
      );
      const simResult = await sandboxProvider.simulateSandboxLivenessSession({
        sessionId: 'liv_sim_1',
        outcome: 'passed',
      });
      expect(simResult.livenessStatus).toBe('APPROVED');
      expect(simResult.usableForFaceMatch).toBe(true);

      // Live key -> strictly forbidden
      const liveProvider = new BytidKycProvider({
        apiKey: TEST_LIVE_KEY,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      await expect(
        liveProvider.simulateSandboxLivenessSession({
          sessionId: 'liv_sim_1',
          outcome: 'passed',
        }),
      ).rejects.toMatchObject({
        code: 'SANDBOX_SIMULATION_FORBIDDEN',
        statusCode: 403,
      });

      // Sandbox key + PAYSPLIT_APP_MODE=production -> strictly forbidden (fail closed)
      process.env['PAYSPLIT_APP_MODE'] = 'production';
      expect(sandboxProvider.getConfigurationStatus().supportsSandboxSimulation).toBe(
        false,
      );
      await expect(
        sandboxProvider.simulateSandboxLivenessSession({
          sessionId: 'liv_sim_1',
          outcome: 'passed',
        }),
      ).rejects.toMatchObject({
        code: 'SANDBOX_SIMULATION_FORBIDDEN',
        statusCode: 403,
      });
    } finally {
      if (prevNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = prevNodeEnv;
      if (prevAppMode === undefined) delete process.env['PAYSPLIT_APP_MODE'];
      else process.env['PAYSPLIT_APP_MODE'] = prevAppMode;
    }
  });
});

describe('BytidKycProvider — Optional Webhooks & Sensitive Data Redaction', () => {
  it('verifies Bytid-Signature (t=...,v1=...) within 5-minute tolerance and rejects expired or tampered signatures', async () => {
    const fixedNow = new Date('2026-12-14T10:00:00.000Z');
    const nowSec = Math.floor(fixedNow.getTime() / 1000);
    const provider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowImpl: () => fixedNow,
    });

    const rawBody = JSON.stringify({
      event: 'liveness.completed',
      timestamp: fixedNow.toISOString(),
      data: {
        id: 'liv_wh_1',
        reference: 'ps_live_wh_1',
        status: 'passed',
        usable_for_face_match: true,
      },
    });

    const validHeader = signBytidWebhook(rawBody, TEST_WEBHOOK_SECRET, nowSec - 30);
    const parsed = await provider.handleVerificationWebhook(Buffer.from(rawBody, 'utf8'), {
      'bytid-signature': validHeader,
      'bytid-event': 'liveness.completed',
      'bytid-event-id': 'evt_bytid_1',
    });
    expect(parsed.providerName).toBe('bytid');
    expect(parsed.providerReference).toBe('liv_wh_1');
    expect(parsed.livenessStatus).toBe('APPROVED');

    // Expired timestamp (> 5 minutes)
    const staleHeader = signBytidWebhook(rawBody, TEST_WEBHOOK_SECRET, nowSec - 600);
    expect(
      provider.verifyWebhookSignature(Buffer.from(rawBody, 'utf8'), {
        'bytid-signature': staleHeader,
      }),
    ).toEqual({ valid: false, reason: 'WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE' });

    // Tampered body
    expect(
      provider.verifyWebhookSignature(Buffer.from(`${rawBody} `, 'utf8'), {
        'bytid-signature': validHeader,
      }),
    ).toEqual({ valid: false, reason: 'INVALID_WEBHOOK_SIGNATURE' });

    // Unconfigured webhook secret fails closed cleanly without crashing
    const noSecretProvider = new BytidKycProvider({
      apiKey: TEST_SANDBOX_KEY,
      webhookSecret: '',
    });
    await expect(
      noSecretProvider.handleVerificationWebhook(Buffer.from(rawBody, 'utf8'), {
        'bytid-signature': validHeader,
      }),
    ).rejects.toBeInstanceOf(KycProviderError);
  });

  it('redacts Bytid API keys, bearer tokens, and raw BVN/NIN values in logs and diagnostic objects', () => {
    const rawMsg = `Authorization: Bearer ${TEST_SANDBOX_KEY} failed for BVN 22234567891 and key ${TEST_LIVE_KEY}`;
    const redacted = redactSensitiveText(rawMsg);
    expect(redacted).not.toContain(TEST_SANDBOX_KEY);
    expect(redacted).not.toContain(TEST_LIVE_KEY);
    expect(redacted).not.toContain('22234567891');
    expect(redacted).toContain('*******7891');

    const obj = redactSensitiveObject({
      api_key: TEST_SANDBOX_KEY,
      id_number: '22234567891',
      nested: { authorization: `Bearer ${TEST_SANDBOX_KEY}` },
    }) as Record<string, unknown>;
    expect(obj['api_key']).toBe('[REDACTED]');
    expect(obj['id_number']).toBe('[REDACTED]');
    expect((obj['nested'] as Record<string, unknown>)['authorization']).toBe(
      '[REDACTED]',
    );
  });
});
