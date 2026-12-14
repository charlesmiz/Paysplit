import { beforeEach, describe, expect, it } from 'vitest';
import {
  generateSecureToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../src/lib/security/crypto.ts';
import {
  checkRateLimit,
  resetRateLimitStore,
} from '../src/lib/security/rate-limit.ts';

describe('Password Hashing & Verification Token Security', () => {
  it('hashes passwords with unique salts and verifies accurately', async () => {
    const hashA = await hashPassword('PaySplit#Secure2026');
    const hashB = await hashPassword('PaySplit#Secure2026');

    expect(hashA).not.toBe(hashB);
    expect(await verifyPassword('PaySplit#Secure2026', hashA)).toBe(true);
    expect(await verifyPassword('WrongPassword#2026', hashA)).toBe(false);
    expect(await verifyPassword('PaySplit#Secure2026', 'invalid-format')).toBe(
      false,
    );
  });

  it('produces non-plaintext deterministic SHA-256 digests for callback tokens', () => {
    const raw = generateSecureToken(32);
    const digest1 = hashToken(raw);
    const digest2 = hashToken(raw);

    expect(digest1).toBe(digest2);
    expect(digest1).not.toBe(raw);
    expect(digest1).toHaveLength(64);
  });
});

describe('Resend Verification Rate Limiting', () => {
  beforeEach(() => {
    resetRateLimitStore();
  });

  it('allows up to 3 attempts within the window and blocks the 4th', () => {
    const t0 = 1_700_000_000_000;
    const key = 'resend-verification:customer@example.com';

    expect(checkRateLimit(key, 3, 60_000, t0).allowed).toBe(true);
    expect(checkRateLimit(key, 3, 60_000, t0 + 1_000).allowed).toBe(true);
    expect(checkRateLimit(key, 3, 60_000, t0 + 2_000).allowed).toBe(true);

    const blocked = checkRateLimit(key, 3, 60_000, t0 + 3_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // After window elapses, requests are allowed again
    expect(checkRateLimit(key, 3, 60_000, t0 + 61_000).allowed).toBe(true);
  });
});
