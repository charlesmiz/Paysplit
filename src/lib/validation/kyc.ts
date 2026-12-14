import { z } from 'zod';

export const nigerianIdentityTypeSchema = z.enum(['BVN', 'NIN']);

/**
 * Validates Nigerian BVN or NIN submission.
 * Strictly allows a single identifier (11 numeric digits) and rejects extraneous fields
 * so a caller can never be asked for or submit both BVN and NIN together.
 */
export const submitNigerianIdentitySchema = z
  .object({
    identityType: nigerianIdentityTypeSchema,
    identityNumber: z
      .string()
      .trim()
      .transform((value) => value.replace(/[\s-]+/g, ''))
      .refine((value) => /^\d{11}$/.test(value), {
        message: 'Enter a valid 11-digit numeric identifier.',
      }),
    dateOfBirth: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter date of birth in YYYY-MM-DD format.')
      .optional(),
  })
  .strict();

export const startIdentityVerificationSchema = z
  .object({
    identityType: nigerianIdentityTypeSchema,
  })
  .strict();

export const submitChallengeSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^\d{4,8}$/, 'Enter a valid numeric verification code (4 to 8 digits).'),
  })
  .strict();

const MAX_SELFIE_BASE64_LENGTH = 3_600_000; // ~2.6MB decoded ceiling
const MIN_SELFIE_BASE64_LENGTH = 100;

export function stripImageDataUriPrefix(input: string): string {
  const trimmed = input.trim();
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i.exec(trimmed);
  return match ? match[2].trim() : trimmed;
}

export function isValidBase64ImagePayload(input: string): boolean {
  const raw = stripImageDataUriPrefix(input);
  if (
    raw.length < MIN_SELFIE_BASE64_LENGTH ||
    raw.length > MAX_SELFIE_BASE64_LENGTH
  ) {
    return false;
  }
  return /^[A-Za-z0-9+/]+={0,2}$/.test(raw);
}

export const submitLivenessSchema = z
  .object({
    identityNumber: z
      .string()
      .trim()
      .transform((value) => value.replace(/[\s-]+/g, ''))
      .refine((value) => /^\d{11}$/.test(value), {
        message: 'Confirm your 11-digit BVN or NIN to perform biometric face matching.',
      }),
    selfieImageBase64: z
      .string()
      .trim()
      .min(MIN_SELFIE_BASE64_LENGTH, 'A captured selfie image is required for liveness verification.')
      .max(MAX_SELFIE_BASE64_LENGTH, 'Captured selfie image exceeds the maximum supported size (2.5 MB).')
      .refine(isValidBase64ImagePayload, {
        message: 'Selfie image must be a valid base64-encoded JPEG, PNG, or WebP capture.',
      })
      .optional(),
    livenessSessionId: z
      .string()
      .trim()
      .min(4, 'Invalid liveness session identifier.')
      .max(128, 'Invalid liveness session identifier.')
      .optional(),
  })
  .strict();

export const simulateLivenessSchema = z
  .object({
    outcome: z.enum(['passed', 'failed', 'expired']),
    face: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export type StartIdentityVerificationInput = z.infer<
  typeof startIdentityVerificationSchema
>;
export type SubmitNigerianIdentityInput = z.infer<
  typeof submitNigerianIdentitySchema
>;
export type SubmitChallengeInput = z.infer<typeof submitChallengeSchema>;
export type SubmitLivenessInput = z.infer<typeof submitLivenessSchema>;
export type SimulateLivenessSchemaInput = z.infer<typeof simulateLivenessSchema>;
