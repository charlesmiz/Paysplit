import { z } from 'zod';

export const nigerianIdentityTypeSchema = z.enum(['BVN', 'NIN', 'PASSPORT']);
export const kycPassportModeSchema = z.enum([
  'nigerian_registry',
  'document_inspection',
]);
export const bytidDocumentSandboxOutcomeSchema = z.enum([
  'verified',
  'unreadable',
  'expired',
  'tampered',
  'not_in_registry',
  'other_person',
  'face_mismatch',
]);

const MAX_SELFIE_BASE64_LENGTH = 3_600_000; // ~2.6MB decoded ceiling
const MIN_SELFIE_BASE64_LENGTH = 100;
const MAX_DOCUMENT_BASE64_LENGTH = 11_000_000; // ~8MB decoded ceiling per Bytid /documents/verify docs

export function stripImageDataUriPrefix(input: string): string {
  const trimmed = input.trim();
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i.exec(trimmed);
  return match ? match[2].trim() : trimmed;
}

export function isValidBase64ImagePayload(
  input: string,
  maxLength = MAX_SELFIE_BASE64_LENGTH,
): boolean {
  const raw = stripImageDataUriPrefix(input);
  if (raw.length < MIN_SELFIE_BASE64_LENGTH || raw.length > maxLength) {
    return false;
  }
  return /^[A-Za-z0-9+/]+={0,2}$/.test(raw);
}

/**
 * Validates identity submission for a single method at a time:
 * - BVN / NIN: 11 numeric digits (never both together).
 * - PASSPORT (nigerian_registry): 1 uppercase letter + 8 digits (e.g. A12345678).
 * - PASSPORT (document_inspection): base64 biodata page image + optional sandboxOutcome.
 */
export const submitNigerianIdentitySchema = z
  .object({
    identityType: nigerianIdentityTypeSchema,
    identityNumber: z
      .string()
      .trim()
      .transform((value) => value.replace(/[\s-]+/g, '').toUpperCase())
      .optional(),
    passportMode: kycPassportModeSchema.optional(),
    documentImageBase64: z
      .string()
      .trim()
      .min(
        MIN_SELFIE_BASE64_LENGTH,
        'Upload a clear JPEG, PNG, or WebP photo of your passport biodata page.',
      )
      .max(
        MAX_DOCUMENT_BASE64_LENGTH,
        'Passport image exceeds the maximum supported size (8 MB).',
      )
      .refine(
        (value) =>
          isValidBase64ImagePayload(value, MAX_DOCUMENT_BASE64_LENGTH),
        {
          message:
            'Passport image must be a valid base64-encoded JPEG, PNG, or WebP photo.',
        },
      )
      .optional(),
    sandboxOutcome: bytidDocumentSandboxOutcomeSchema.optional(),
    dateOfBirth: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter date of birth in YYYY-MM-DD format.')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.identityType === 'BVN' || data.identityType === 'NIN') {
      if (!data.identityNumber || !/^\d{11}$/.test(data.identityNumber)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['identityNumber'],
          message: 'Enter a valid 11-digit numeric identifier.',
        });
      }
      if (data.passportMode || data.documentImageBase64 || data.sandboxOutcome) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['identityType'],
          message:
            'Passport document fields cannot be combined with a BVN or NIN submission.',
        });
      }
      return;
    }

    // PASSPORT flow
    const mode =
      data.passportMode ??
      (data.documentImageBase64 ? 'document_inspection' : 'nigerian_registry');

    if (mode === 'nigerian_registry') {
      if (!data.identityNumber || !/^[A-Z]\d{8}$/.test(data.identityNumber)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['identityNumber'],
          message:
            'Enter a valid Nigerian passport number (1 letter followed by 8 digits, e.g. A12345678).',
        });
      }
      if (data.sandboxOutcome) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['sandboxOutcome'],
          message:
            'sandboxOutcome is only supported for passport document inspection.',
        });
      }
      return;
    }

    // document_inspection mode
    if (!data.documentImageBase64) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['documentImageBase64'],
        message:
          'Upload a clear photo of your international passport biodata page for document inspection.',
      });
    }
    if (
      data.identityNumber &&
      !/^[A-Z0-9]{5,20}$/.test(data.identityNumber)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['identityNumber'],
        message:
          'Passport number must be 5 to 20 letters and digits when provided.',
      });
    }
  });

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
      .regex(
        /^\d{4,8}$/,
        'Enter a valid numeric verification code (4 to 8 digits).',
      ),
  })
  .strict();

export const submitLivenessSchema = z
  .object({
    identityNumber: z
      .string()
      .trim()
      .transform((value) => value.replace(/[\s-]+/g, '').toUpperCase())
      .refine(
        (value) => /^\d{11}$/.test(value) || /^[A-Z]\d{8}$/.test(value),
        {
          message:
            'Confirm your 11-digit BVN/NIN or Nigerian passport number (e.g. A12345678).',
        },
      )
      .optional(),
    selfieImageBase64: z
      .string()
      .trim()
      .min(
        MIN_SELFIE_BASE64_LENGTH,
        'A captured selfie image is required for liveness verification.',
      )
      .max(
        MAX_SELFIE_BASE64_LENGTH,
        'Captured selfie image exceeds the maximum supported size (2.5 MB).',
      )
      .refine((value) => isValidBase64ImagePayload(value), {
        message:
          'Selfie image must be a valid base64-encoded JPEG, PNG, or WebP capture.',
      })
      .optional(),
    documentImageBase64: z
      .string()
      .trim()
      .min(
        MIN_SELFIE_BASE64_LENGTH,
        'Upload your passport biodata page image to match against your liveness session.',
      )
      .max(
        MAX_DOCUMENT_BASE64_LENGTH,
        'Passport image exceeds the maximum supported size (8 MB).',
      )
      .refine(
        (value) =>
          isValidBase64ImagePayload(value, MAX_DOCUMENT_BASE64_LENGTH),
        {
          message:
            'Passport image must be a valid base64-encoded JPEG, PNG, or WebP photo.',
        },
      )
      .optional(),
    sandboxOutcome: bytidDocumentSandboxOutcomeSchema.optional(),
    livenessSessionId: z
      .string()
      .trim()
      .min(4, 'Invalid liveness session identifier.')
      .max(128, 'Invalid liveness session identifier.')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.identityNumber && !data.documentImageBase64) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['identityNumber'],
        message:
          'Provide your verified identity number or passport biodata page image for face matching.',
      });
    }
  });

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
