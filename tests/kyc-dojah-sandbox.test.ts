import { describe, expect, it } from 'vitest';
import { DojahKycProvider } from '../src/modules/kyc/providers/dojah.provider.ts';

/**
 * Live Dojah Sandbox Validation Suite.
 *
 * Uses ONLY documented Dojah sandbox test values (never real personal data):
 * - BVN: 22222222222
 * - NIN: 70123456789
 * - Expected Sandbox Name: John Musa
 *
 * When DOJAH_APP_ID and DOJAH_PRIVATE_KEY are NOT set in server environment variables,
 * live outbound calls are explicitly skipped (never fabricated) and fail-closed
 * PROVIDER_NOT_CONFIGURED behavior is asserted instead.
 */

const DOJAH_APP_ID = (process.env['DOJAH_APP_ID'] ?? '').trim();
const DOJAH_PRIVATE_KEY = (process.env['DOJAH_PRIVATE_KEY'] ?? '').trim();
const DOJAH_ENV =
  (process.env['DOJAH_ENV'] ?? 'sandbox').trim().toLowerCase() === 'production'
    ? 'production'
    : 'sandbox';
const HAS_LIVE_SANDBOX_CREDS =
  Boolean(DOJAH_APP_ID && DOJAH_PRIVATE_KEY) && DOJAH_ENV === 'sandbox';

// Minimal valid 1x1 JPEG bytes for live sandbox endpoint reachability validation (never real biometric data)
const SYNTHETIC_SANDBOX_TEST_IMAGE_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

describe('Dojah Live Sandbox Readiness & Outbound Validation', () => {
  it('enforces fail-closed behavior whenever server credentials are absent', async () => {
    const provider = new DojahKycProvider();
    const status = provider.getConfigurationStatus();

    if (!HAS_LIVE_SANDBOX_CREDS) {
      expect(status.configured).toBe(false);
      await expect(
        provider.verifyIdentity({
          profileId: 'sandbox-probe',
          identityType: 'BVN',
          identityNumber: '22222222222',
          expectedFirstName: 'John',
          expectedLastName: 'Musa',
        }),
      ).rejects.toMatchObject({
        code: 'PROVIDER_NOT_CONFIGURED',
        statusCode: 503,
      });
    } else {
      expect(status.configured).toBe(true);
      expect(status.environment).toBe('sandbox');
    }
  });

  describe.skipIf(!HAS_LIVE_SANDBOX_CREDS)(
    'Actual Outbound Dojah Sandbox API Calls (https://sandbox.dojah.io)',
    () => {
      const provider = new DojahKycProvider({
        appId: DOJAH_APP_ID,
        privateKey: DOJAH_PRIVATE_KEY,
        environment: 'sandbox',
      });

      it('validates documented sandbox BVN 22222222222 via GET /api/v1/kyc/bvn', async () => {
        const result = await provider.verifyIdentity({
          profileId: 'sandbox-bvn-test',
          identityType: 'BVN',
          identityNumber: '22222222222',
          expectedFirstName: 'John',
          expectedLastName: 'Musa',
        });
        expect(result.identityStatus).toBe('APPROVED');
        expect(result.maskedIdentifier).toBe('*******2222');
      });

      it('verifies documented sandbox NIN 70123456789 via GET /api/v1/kyc/nin', async () => {
        const result = await provider.verifyIdentity({
          profileId: 'sandbox-nin-test',
          identityType: 'NIN',
          identityNumber: '70123456789',
          expectedFirstName: 'John',
          expectedLastName: 'Musa',
        });
        expect(result.identityStatus).toBe('APPROVED');
        expect(result.maskedIdentifier).toBe('*******6789');
      });

      it('evaluates documented sandbox BVN Selfie Face Match via POST /api/v1/kyc/bvn/verify', async () => {
        const result = await provider.verifyFaceMatch({
          profileId: 'sandbox-bvn-fm-test',
          identityType: 'BVN',
          identityNumber: '22222222222',
          expectedFirstName: 'John',
          expectedLastName: 'Musa',
          selfieImageBase64: SYNTHETIC_SANDBOX_TEST_IMAGE_BASE64,
        });
        expect(['APPROVED', 'PENDING_REVIEW', 'REJECTED']).toContain(
          result.faceMatchStatus,
        );
      });

      it('evaluates documented sandbox NIN Selfie Face Match via POST /api/v1/kyc/nin/verify', async () => {
        const result = await provider.verifyFaceMatch({
          profileId: 'sandbox-nin-fm-test',
          identityType: 'NIN',
          identityNumber: '70123456789',
          expectedFirstName: 'John',
          expectedLastName: 'Musa',
          selfieImageBase64: SYNTHETIC_SANDBOX_TEST_IMAGE_BASE64,
        });
        expect(['APPROVED', 'PENDING_REVIEW', 'REJECTED']).toContain(
          result.faceMatchStatus,
        );
      });

      it('evaluates documented sandbox Passive Liveness via POST /api/v1/ml/liveness', async () => {
        const result = await provider.verifyLiveness({
          profileId: 'sandbox-liveness-test',
          selfieImageBase64: SYNTHETIC_SANDBOX_TEST_IMAGE_BASE64,
        });
        expect(['APPROVED', 'PENDING_REVIEW', 'REJECTED']).toContain(
          result.livenessStatus,
        );
      });
    },
  );
});
