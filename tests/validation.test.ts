import { describe, expect, it } from 'vitest';
import {
  passwordPolicySchema,
  profileBasicsSchema,
  registerSchema,
  resetPasswordSchema,
  verifyEmailTokenSchema,
} from '../src/lib/validation/auth.ts';
import { normalizeAndValidatePhone } from '../src/shared/constants/countries.ts';

describe('Registration & Password Validation', () => {
  it('accepts a valid customer registration payload and normalizes email', () => {
    const result = registerSchema.safeParse({
      firstName: 'Adaeze',
      lastName: 'Nwosu',
      email: '  Adaeze.Nwosu@Example.com  ',
      password: 'StrongPassword!9',
      confirmPassword: 'StrongPassword!9',
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.email).toBe('adaeze.nwosu@example.com');
    }
  });

  it('rejects registration when passwords do not match', () => {
    const result = registerSchema.safeParse({
      firstName: 'Adaeze',
      lastName: 'Nwosu',
      email: 'adaeze@example.com',
      password: 'StrongPassword!9',
      confirmPassword: 'DifferentPassword!9',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('confirmPassword');
    }
  });

  it('enforces strong password requirements', () => {
    expect(passwordPolicySchema.safeParse('short!1A').success).toBe(false);
    expect(passwordPolicySchema.safeParse('alllowercase1!').success).toBe(false);
    expect(passwordPolicySchema.safeParse('ALLUPPERCASE1!').success).toBe(false);
    expect(passwordPolicySchema.safeParse('NoNumbersHere!').success).toBe(false);
    expect(passwordPolicySchema.safeParse('NoSpecialChar12').success).toBe(false);
    expect(passwordPolicySchema.safeParse('ValidPaySplit#2026').success).toBe(true);
  });

  it('validates email verification and reset password callback payloads', () => {
    expect(verifyEmailTokenSchema.safeParse({ token: 'short' }).success).toBe(false);
    expect(
      verifyEmailTokenSchema.safeParse({ token: 'a'.repeat(32) }).success,
    ).toBe(true);

    const resetResult = resetPasswordSchema.safeParse({
      token: 'b'.repeat(32),
      password: 'NewSecurePassword@2026',
      confirmPassword: 'NewSecurePassword@2026',
    });
    expect(resetResult.success).toBe(true);
  });
});

describe('Country-Specific Phone Validation (Nigeria Primary Flow)', () => {
  it('validates and normalizes Nigerian mobile numbers to E.164', () => {
    const localWithZero = normalizeAndValidatePhone('NG', '0803 123 4567');
    expect(localWithZero).toEqual({ valid: true, e164: '+2348031234567' });

    const localWithoutZero = normalizeAndValidatePhone('NG', '814-555-7890');
    expect(localWithoutZero).toEqual({ valid: true, e164: '+2348145557890' });

    const withDialCode = normalizeAndValidatePhone('NG', '+2349012345678');
    expect(withDialCode).toEqual({ valid: true, e164: '+2349012345678' });
  });

  it('rejects invalid Nigerian prefixes or wrong digit counts', () => {
    expect(normalizeAndValidatePhone('NG', '05012345678').valid).toBe(false);
    expect(normalizeAndValidatePhone('NG', '0803123').valid).toBe(false);
  });

  it('validates profileBasicsSchema for supported countries', () => {
    expect(
      profileBasicsSchema.safeParse({
        countryCode: 'NG',
        phoneNumber: '08091234567',
      }).success,
    ).toBe(true);

    expect(
      profileBasicsSchema.safeParse({
        countryCode: 'GB',
        phoneNumber: '07700 900123',
      }).success,
    ).toBe(true);

    expect(
      profileBasicsSchema.safeParse({
        countryCode: 'XX',
        phoneNumber: '08091234567',
      }).success,
    ).toBe(false);
  });
});
