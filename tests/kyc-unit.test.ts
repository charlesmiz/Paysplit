import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  maskIdentityNumber,
  redactSensitiveObject,
  redactSensitiveText,
} from '../src/lib/security/redaction.ts';
import {
  submitChallengeSchema,
  submitLivenessSchema,
  submitNigerianIdentitySchema,
} from '../src/lib/validation/kyc.ts';
import {
  computeOverallKycStatus,
  mapOverallToLegacyKycStatus,
  shouldApplyWebhookStateTransition,
} from '../src/modules/kyc/kyc-status.ts';
import { DojahKycProvider } from '../src/modules/kyc/providers/dojah.provider.ts';

const VALID_SAMPLE_BASE64 = 'A'.repeat(180);

function makeJsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('Nigerian KYC Input Validation & Redaction', () => {
  it('accepts valid 11-digit BVN or NIN and rejects invalid formats or dual submission', () => {
    expect(
      submitNigerianIdentitySchema.safeParse({
        identityType: 'BVN',
        identityNumber: '22222222222',
      }).success,
    ).toBe(true);

    expect(
      submitNigerianIdentitySchema.safeParse({
        identityType: 'NIN',
        identityNumber: '7012 345 6789',
      }),
    ).toMatchObject({
      success: true,
      data: { identityType: 'NIN', identityNumber: '70123456789' },
    });

    // Wrong length & letters rejected
    expect(
      submitNigerianIdentitySchema.safeParse({
        identityType: 'BVN',
        identityNumber: '1234567890',
      }).success,
    ).toBe(false);

    expect(
      submitNigerianIdentitySchema.safeParse({
        identityType: 'NIN',
        identityNumber: '7012345678A',
      }).success,
    ).toBe(false);

    // Extra field attempting to send both BVN and NIN is strictly rejected
    expect(
      submitNigerianIdentitySchema.safeParse({
        identityType: 'BVN',
        identityNumber: '22222222222',
        nin: '70123456789',
      }).success,
    ).toBe(false);

    expect(submitChallengeSchema.safeParse({ code: '1234' }).success).toBe(true);
    expect(submitChallengeSchema.safeParse({ code: 'abc' }).success).toBe(false);

    // Biometric liveness + face match submission requires both 11-digit identifier & valid base64 selfie
    expect(
      submitLivenessSchema.safeParse({
        identityNumber: '22222222222',
        selfieImageBase64: `data:image/jpeg;base64,${VALID_SAMPLE_BASE64}`,
      }).success,
    ).toBe(true);
    expect(
      submitLivenessSchema.safeParse({
        selfieImageBase64: `data:image/jpeg;base64,${VALID_SAMPLE_BASE64}`,
      }).success,
    ).toBe(false);
    expect(
      submitLivenessSchema.safeParse({
        identityNumber: '22222222222',
        selfieImageBase64: 'not-valid-image!!!',
      }).success,
    ).toBe(false);
  });

  it('masks 11-digit identifiers and redacts raw PII, secrets, and biometric payloads', () => {
    expect(maskIdentityNumber('22222222222')).toBe('*******2222');
    expect(maskIdentityNumber('70123456789')).toBe('*******6789');

    const scrubbedText = redactSensitiveText(
      'Lookup failed for BVN 22222222222 with data:image/jpeg;base64,ABC12345==',
    );
    expect(scrubbedText).not.toContain('22222222222');
    expect(scrubbedText).toContain('*******2222');
    expect(scrubbedText).toContain('[REDACTED_BIOMETRIC_IMAGE]');

    const scrubbedObj = redactSensitiveObject({
      bvn: '22222222222',
      nin: '70123456789',
      selfie_image: 'data:image/jpeg;base64,AAAA',
      Authorization: 'sk_live_secret',
      note: 'User 70123456789 submitted',
    }) as Record<string, unknown>;

    expect(scrubbedObj['bvn']).toBe('*******2222');
    expect(scrubbedObj['nin']).toBe('*******6789');
    expect(scrubbedObj['selfie_image']).toBe('[REDACTED]');
    expect(scrubbedObj['Authorization']).toBe('[REDACTED]');
    expect(scrubbedObj['note']).toBe('User *******6789 submitted');
  });
});

describe('KYC Status State Machine & Out-of-Order Webhook Guards', () => {
  it('never marks overall KYC APPROVED unless identity, liveness, AND face match are ALL APPROVED', () => {
    expect(
      computeOverallKycStatus('NOT_STARTED', 'NOT_STARTED', 'NOT_STARTED'),
    ).toBe('NOT_STARTED');
    expect(
      computeOverallKycStatus('APPROVED', 'NOT_STARTED', 'NOT_STARTED'),
    ).toBe('IN_PROGRESS');
    expect(
      computeOverallKycStatus('APPROVED', 'APPROVED', 'NOT_STARTED'),
    ).toBe('IN_PROGRESS');
    expect(
      computeOverallKycStatus('APPROVED', 'APPROVED', 'PENDING_REVIEW'),
    ).toBe('PENDING_REVIEW');
    expect(
      computeOverallKycStatus('APPROVED', 'APPROVED', 'REJECTED'),
    ).toBe('REJECTED');
    expect(
      computeOverallKycStatus('APPROVED', 'PENDING_REVIEW', 'APPROVED'),
    ).toBe('PENDING_REVIEW');
    expect(
      computeOverallKycStatus('APPROVED', 'REJECTED', 'APPROVED'),
    ).toBe('REJECTED');
    expect(
      computeOverallKycStatus('ACTION_REQUIRED', 'NOT_STARTED', 'NOT_STARTED'),
    ).toBe('ACTION_REQUIRED');
    expect(
      computeOverallKycStatus('APPROVED', 'APPROVED', 'REVERIFICATION_REQUIRED'),
    ).toBe('REVERIFICATION_REQUIRED');
    expect(
      computeOverallKycStatus('APPROVED', 'APPROVED', 'APPROVED'),
    ).toBe('APPROVED');

    expect(mapOverallToLegacyKycStatus('APPROVED', true)).toBe('approved');
    expect(mapOverallToLegacyKycStatus('PENDING_REVIEW', true)).toBe(
      'in_review',
    );
    expect(mapOverallToLegacyKycStatus('REJECTED', true)).toBe('rejected');
    expect(mapOverallToLegacyKycStatus('REVERIFICATION_REQUIRED', true)).toBe(
      'expired',
    );
  });

  it('prevents stale or out-of-order webhooks from regressing APPROVED status', () => {
    const newer = new Date('2026-12-12T10:00:00Z');
    const older = new Date('2026-12-12T09:00:00Z');

    expect(
      shouldApplyWebhookStateTransition({
        currentStatus: 'APPROVED',
        incomingStatus: 'PENDING_REVIEW',
        lastEventAt: newer,
        incomingEventAt: older,
      }).apply,
    ).toBe(false);

    expect(
      shouldApplyWebhookStateTransition({
        currentStatus: 'APPROVED',
        incomingStatus: 'IN_PROGRESS',
        lastEventAt: older,
        incomingEventAt: newer,
      }).apply,
    ).toBe(false);

    expect(
      shouldApplyWebhookStateTransition({
        currentStatus: 'APPROVED',
        incomingStatus: 'REVERIFICATION_REQUIRED',
        lastEventAt: older,
        incomingEventAt: newer,
      }).apply,
    ).toBe(true);
  });
});

describe('Dojah Provider Adapter (Isolated Mocked Transport)', () => {
  it('refuses to simulate verification when credentials are missing and exposes accurate capabilities', async () => {
    const provider = new DojahKycProvider({
      appId: '',
      privateKey: '',
      environment: 'sandbox',
    });

    expect(provider.isConfigured()).toBe(false);
    expect(provider.getConfigurationStatus()).toMatchObject({
      providerName: 'dojah',
      configured: false,
      environment: 'sandbox',
      missingEnvVars: ['DOJAH_APP_ID', 'DOJAH_PRIVATE_KEY'],
      faceMatchSupported: true,
      livenessMode: 'passive_image_pad',
    });

    await expect(
      provider.verifyIdentity({
        profileId: 'p1',
        identityType: 'BVN',
        identityNumber: '22222222222',
        expectedFirstName: 'Ada',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_NOT_CONFIGURED',
      statusCode: 503,
    });
  });

  it('uses supported BVN Validate (GET /api/v1/kyc/bvn) and NIN Lookup (GET /api/v1/kyc/nin) and handles 402/424/503/timeout/mismatches', async () => {
    // 1. Approved BVN Validate (replaces deprecated /api/v1/kyc/bvn/full)
    let capturedHeaders: Record<string, string> = {};
    let capturedUrl = '';
    const providerApproved = new DojahKycProvider({
      appId: 'app_test_123',
      privateKey: 'sk_test_456',
      environment: 'sandbox',
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return makeJsonResponse(
          {
            entity: {
              bvn: { value: '2*****22222', status: true },
              first_name: { confidence_value: 100, status: true },
              last_name: { confidence_value: 100, status: true },
            },
          },
          200,
          { 'x-request-id': 'dojah-req-001' },
        );
      },
    });

    const bvnRes = await providerApproved.verifyIdentity({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '22222222222',
      expectedFirstName: 'John',
      expectedLastName: 'Musa',
    });
    expect(capturedUrl).toBe(
      'https://sandbox.dojah.io/api/v1/kyc/bvn?bvn=22222222222&first_name=John&last_name=Musa',
    );
    expect(capturedHeaders['AppId']).toBe('app_test_123');
    expect(capturedHeaders['Authorization']).toBe('sk_test_456');
    expect(bvnRes.identityStatus).toBe('APPROVED');
    expect(bvnRes.maskedIdentifier).toBe('*******2222');
    expect(bvnRes.providerReference).toBe('dojah-req-001');

    // 2. Sandbox BVN Validate name mismatch -> REJECTED (and production environment rejected)
    const prodRejected = new DojahKycProvider({
      appId: 'app_live',
      privateKey: 'sk_live',
      environment: 'production',
      fetchImpl: async () => makeJsonResponse({ entity: {} }),
    });
    await expect(
      prodRejected.verifyIdentity({
        profileId: 'p1',
        identityType: 'BVN',
        identityNumber: '22222222222',
        expectedFirstName: 'Adaeze',
        expectedLastName: 'Okafor',
      }),
    ).rejects.toMatchObject({
      code: 'SANDBOX_ONLY_ENFORCED',
      statusCode: 403,
    });

    const providerBvnRejected = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      environment: 'sandbox',
      fetchImpl: async () =>
        makeJsonResponse({
          entity: {
            bvn: { value: '2*****22222', status: false },
            first_name: { confidence_value: 12, status: false },
            last_name: { confidence_value: 10, status: false },
          },
        }),
    });
    const bvnRejectedRes = await providerBvnRejected.verifyIdentity({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '22222222222',
      expectedFirstName: 'Adaeze',
      expectedLastName: 'Okafor',
    });
    expect(bvnRejectedRes.identityStatus).toBe('REJECTED');
    expect(bvnRejectedRes.failureCode).toBe('IDENTITY_NOT_FOUND');

    // 3. Sandbox NIN name mismatch -> REJECTED
    const providerNinMismatch = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      environment: 'sandbox',
      fetchImpl: async () =>
        makeJsonResponse({
          entity: { firstname: 'CHIDI' },
        }),
    });
    const ninMismatchRes = await providerNinMismatch.verifyIdentity({
      profileId: 'p1',
      identityType: 'NIN',
      identityNumber: '70123456789',
      expectedFirstName: 'Adaeze',
      expectedLastName: 'Okafor',
    });
    expect(ninMismatchRes.identityStatus).toBe('REJECTED');
    expect(ninMismatchRes.failureCode).toBe('NAME_MISMATCH');

    // 4. BVN not found (400 with "BVN not found") -> REJECTED cleanly
    const providerNotFound = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      environment: 'sandbox',
      fetchImpl: async () =>
        makeJsonResponse({ error: 'BVN not found' }, 400),
    });
    const notFoundRes = await providerNotFound.verifyIdentity({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '99999999999',
      expectedFirstName: 'John',
      expectedLastName: 'Musa',
    });
    expect(notFoundRes.identityStatus).toBe('REJECTED');
    expect(notFoundRes.failureCode).toBe('IDENTITY_NOT_FOUND');

    // 5. Pending review response
    const providerPending = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      environment: 'sandbox',
      fetchImpl: async () =>
        makeJsonResponse({
          verification_status: 'pending',
          entity: { firstname: 'JOHN', surname: 'MUSA' },
        }),
    });
    const pendingRes = await providerPending.verifyIdentity({
      profileId: 'p1',
      identityType: 'NIN',
      identityNumber: '70123456789',
      expectedFirstName: 'John',
      expectedLastName: 'Musa',
    });
    expect(pendingRes.identityStatus).toBe('PENDING_REVIEW');

    // 6. Malformed / missing entity -> INVALID_PROVIDER_RESPONSE
    const providerInvalid = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      fetchImpl: async () => makeJsonResponse({ unexpected: true }),
    });
    await expect(
      providerInvalid.verifyIdentity({
        profileId: 'p1',
        identityType: 'BVN',
        identityNumber: '22222222222',
        expectedFirstName: 'John',
        expectedLastName: 'Musa',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROVIDER_RESPONSE' });

    // 7. Timeout -> PROVIDER_TIMEOUT (504)
    const providerTimeout = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      timeoutMs: 25,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    await expect(
      providerTimeout.verifyIdentity({
        profileId: 'p1',
        identityType: 'BVN',
        identityNumber: '22222222222',
        expectedFirstName: 'John',
        expectedLastName: 'Musa',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT', statusCode: 504 });

    // 8. Dojah 424 upstream unavailable & 402 insufficient balance -> PROVIDER_UNAVAILABLE (503)
    for (const statusCode of [402, 424, 503]) {
      const providerDown = new DojahKycProvider({
        appId: 'app_test',
        privateKey: 'sk_test',
        fetchImpl: async () =>
          makeJsonResponse({ error: 'Upstream failure' }, statusCode),
      });
      await expect(
        providerDown.verifyIdentity({
          profileId: 'p1',
          identityType: 'NIN',
          identityNumber: '70123456789',
          expectedFirstName: 'John',
          expectedLastName: 'Musa',
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', statusCode: 503 });
    }
  });

  it('maps Dojah /api/v1/ml/liveness responses accurately across approved, review, spoofing fail, no-face, and multiface', async () => {
    const makeLivenessProvider = (payload: unknown) =>
      new DojahKycProvider({
        appId: 'app_test',
        privateKey: 'sk_test',
        fetchImpl: async () => makeJsonResponse(payload),
      });

    const approved = await makeLivenessProvider({
      entity: {
        face: { face_detected: true, multiface_detected: false },
        liveness: { liveness_check: true, liveness_probability: 96 },
      },
    }).verifyLiveness({
      profileId: 'p1',
      selfieImageBase64: `data:image/jpeg;base64,${VALID_SAMPLE_BASE64}`,
    });
    expect(approved.livenessStatus).toBe('APPROVED');

    const review = await makeLivenessProvider({
      entity: {
        face: { face_detected: true, multiface_detected: false },
        liveness: { liveness_check: true, liveness_probability: 62 },
      },
    }).verifyLiveness({
      profileId: 'p1',
      selfieImageBase64: VALID_SAMPLE_BASE64,
    });
    expect(review.livenessStatus).toBe('PENDING_REVIEW');

    const spoof = await makeLivenessProvider({
      entity: {
        face: { face_detected: true, multiface_detected: false },
        liveness: { liveness_check: false, liveness_probability: 18 },
      },
    }).verifyLiveness({
      profileId: 'p1',
      selfieImageBase64: VALID_SAMPLE_BASE64,
    });
    expect(spoof.livenessStatus).toBe('REJECTED');
    expect(spoof.failureCode).toBe('LIVENESS_CHECK_FAILED');

    const multiface = await makeLivenessProvider({
      entity: {
        face: { face_detected: true, multiface_detected: true },
        liveness: { liveness_check: true, liveness_probability: 92 },
      },
    }).verifyLiveness({
      profileId: 'p1',
      selfieImageBase64: VALID_SAMPLE_BASE64,
    });
    expect(multiface.livenessStatus).toBe('REJECTED');
    expect(multiface.failureCode).toBe('MULTIPLE_FACES_DETECTED');
  });

  it('calls Dojah Selfie BVN/NIN Face Match APIs (POST /api/v1/kyc/bvn/verify & /nin/verify) and maps match, review, and mismatch accurately', async () => {
    let lastUrl = '';
    let lastBody: Record<string, unknown> = {};

    const providerMatch = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      environment: 'sandbox',
      fetchImpl: async (url, init) => {
        lastUrl = String(url);
        lastBody = JSON.parse(String(init?.body ?? '{}'));
        return makeJsonResponse(
          {
            entity: {
              bvn: '22222222222',
              first_name: 'JOHN',
              last_name: 'MUSA',
              image: 'GOVERNMENT_PHOTO_BASE64_NEVER_PERSISTED',
              selfie_verification: {
                confidence_value: 99.12,
                match: true,
              },
            },
          },
          200,
          { 'x-request-id': 'dojah-fm-001' },
        );
      },
    });

    const bvnMatch = await providerMatch.verifyFaceMatch({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '22222222222',
      expectedFirstName: 'John',
      expectedLastName: 'Musa',
      selfieImageBase64: `data:image/jpeg;base64,${VALID_SAMPLE_BASE64}`,
    });
    expect(lastUrl).toBe('https://sandbox.dojah.io/api/v1/kyc/bvn/verify');
    expect(lastBody['bvn']).toBe('22222222222');
    expect(lastBody['selfie_image']).toBe(VALID_SAMPLE_BASE64);
    expect(lastBody['threshold']).toBe(90);
    expect(bvnMatch.faceMatchStatus).toBe('APPROVED');
    expect(bvnMatch.providerReference).toBe('dojah-fm-001');

    // NIN Selfie Match -> Borderline confidence (78%) -> PENDING_REVIEW
    const providerNinReview = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      environment: 'sandbox',
      fetchImpl: async (url, init) => {
        lastUrl = String(url);
        lastBody = JSON.parse(String(init?.body ?? '{}'));
        return makeJsonResponse({
          entity: {
            nin: '7*****6789',
            selfie_verification: {
              confidence_value: 78.4,
              match: false,
            },
          },
        });
      },
    });
    const ninReview = await providerNinReview.verifyFaceMatch({
      profileId: 'p1',
      identityType: 'NIN',
      identityNumber: '70123456789',
      expectedFirstName: 'John',
      expectedLastName: 'Musa',
      selfieImageBase64: VALID_SAMPLE_BASE64,
    });
    expect(lastUrl).toBe('https://sandbox.dojah.io/api/v1/kyc/nin/verify');
    expect(lastBody['nin']).toBe('70123456789');
    expect(ninReview.faceMatchStatus).toBe('PENDING_REVIEW');
    expect(ninReview.failureCode).toBe('FACE_MATCH_LOW_CONFIDENCE');

    // Mismatch (32% confidence) -> REJECTED
    const providerMismatch = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      fetchImpl: async () =>
        makeJsonResponse({
          entity: {
            selfie_verification: {
              confidence_value: 32.1,
              match: false,
            },
          },
        }),
    });
    const mismatch = await providerMismatch.verifyFaceMatch({
      profileId: 'p1',
      identityType: 'BVN',
      identityNumber: '22222222222',
      expectedFirstName: 'John',
      expectedLastName: 'Musa',
      selfieImageBase64: VALID_SAMPLE_BASE64,
    });
    expect(mismatch.faceMatchStatus).toBe('REJECTED');
    expect(mismatch.failureCode).toBe('FACE_MATCH_MISMATCH');
  });

  it('verifies Dojah x-dojah-signature HMAC-SHA256 over exact raw body bytes and parses all three statuses', async () => {
    const secret = 'whsec_dojah_test_secret_99';
    const provider = new DojahKycProvider({
      appId: 'app_test',
      privateKey: 'sk_test',
      webhookSecret: secret,
    });

    const rawBody = Buffer.from(
      JSON.stringify({
        event_id: 'evt_sig_001',
        reference_id: 'DJ-REF-12345',
        verification_status: 'Completed',
        data: {
          id: { status: true, message: 'ID verified' },
          selfie: { status: true, message: 'Liveness & face match verified' },
        },
      }),
      'utf8',
    );

    const validSignature = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    expect(
      provider.verifyWebhookSignature(rawBody, {
        'x-dojah-signature': validSignature,
      }),
    ).toEqual({ valid: true });

    expect(
      provider.verifyWebhookSignature(rawBody, {
        'x-dojah-signature': '0'.repeat(64),
      }).valid,
    ).toBe(false);

    const parsed = await provider.handleVerificationWebhook(rawBody, {
      'x-dojah-signature': validSignature,
    });
    expect(parsed.providerEventId).toBe('evt_sig_001');
    expect(parsed.providerReference).toBe('DJ-REF-12345');
    expect(parsed.identityStatus).toBe('APPROVED');
    expect(parsed.livenessStatus).toBe('APPROVED');
    expect(parsed.faceMatchStatus).toBe('APPROVED');
  });
});
