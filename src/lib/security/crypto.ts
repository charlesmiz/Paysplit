import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_KEY_LENGTH = 64;

/**
 * Hashes a user password with a unique 16-byte cryptographic salt using scrypt.
 * Server-only: never import this file in browser bundles.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = (await scryptAsync(
    password,
    salt,
    SCRYPT_KEY_LENGTH,
  )) as Buffer;
  return `scrypt:${salt}:${derivedKey.toString('hex')}`;
}

/**
 * Verifies a plaintext password against a stored scrypt hash in constant time.
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, keyHex] = parts;
  const expectedKey = Buffer.from(keyHex, 'hex');
  const derivedKey = (await scryptAsync(
    password,
    salt,
    expectedKey.length,
  )) as Buffer;

  if (expectedKey.length !== derivedKey.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedKey, derivedKey);
}

/**
 * Generates a high-entropy opaque token (for sessions, email verification, or password reset).
 */
export function generateSecureToken(byteLength = 32): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

/**
 * Hashes an opaque token using SHA-256 so raw tokens are never stored in PostgreSQL.
 */
export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export const KYC_HMAC_SECRET_MIN_LENGTH = 16;

/**
 * Resolves the dedicated server-side HMAC secret for KYC identifier continuity.
 * Returns null if missing or too short so callers can fail closed (never fall back to last-4).
 */
export function getKycIdentifierHmacSecret(): string | null {
  const secret = process.env['KYC_IDENTIFIER_HMAC_SECRET']?.trim() ?? '';
  if (secret.length < KYC_HMAC_SECRET_MIN_LENGTH) {
    return null;
  }
  return secret;
}

/**
 * Computes a domain-separated keyed HMAC-SHA256 digest of a verified KYC identifier
 * (11-digit BVN/NIN or normalized uppercase alphanumeric passport number/document token).
 * Never persists or logs raw PII; enables constant-time Step 1 -> Step 2 verification.
 */
export function computeKycIdentifierHmac(
  identityType: 'BVN' | 'NIN' | 'PASSPORT',
  identityNumber: string,
): string | null {
  const secret = getKycIdentifierHmacSecret();
  if (!secret) {
    return null;
  }
  const normalizedValue =
    identityType === 'PASSPORT'
      ? identityNumber.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
      : identityNumber.replace(/\D/g, '');
  return crypto
    .createHmac('sha256', secret)
    .update(`paysplit:kyc:v1:${identityType}:${normalizedValue}`)
    .digest('hex');
}

/**
 * Constant-time comparison of a submitted KYC identifier against a persisted HMAC digest.
 */
export function verifyKycIdentifierHmac(
  identityType: 'BVN' | 'NIN' | 'PASSPORT',
  identityNumber: string,
  storedHexDigest: string,
): boolean | null {
  const computed = computeKycIdentifierHmac(identityType, identityNumber);
  if (!computed) {
    return null;
  }
  if (!/^[a-f0-9]{64}$/i.test(storedHexDigest)) {
    return false;
  }
  const expectedBuf = Buffer.from(storedHexDigest.toLowerCase(), 'hex');
  const computedBuf = Buffer.from(computed.toLowerCase(), 'hex');
  if (expectedBuf.length !== computedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, computedBuf);
}

