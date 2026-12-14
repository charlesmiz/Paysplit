import { z } from 'zod';
import {
  getCountryByCode,
  normalizeAndValidatePhone,
} from '../../shared/constants/countries.ts';

export const passwordPolicySchema = z
  .string()
  .min(10, 'Password must be at least 10 characters long.')
  .max(128, 'Password must be 128 characters or fewer.')
  .regex(/[A-Z]/, 'Password must include at least one uppercase letter.')
  .regex(/[a-z]/, 'Password must include at least one lowercase letter.')
  .regex(/[0-9]/, 'Password must include at least one number.')
  .regex(
    /[^A-Za-z0-9]/,
    'Password must include at least one special character (e.g., !@#$%).',
  );

export const emailSchema = z
  .string()
  .trim()
  .min(1, 'Email address is required.')
  .email('Enter a valid email address.')
  .max(254, 'Email address is too long.')
  .transform((value) => value.toLowerCase());

export const nameSchema = z
  .string()
  .trim()
  .min(2, 'Must be at least 2 characters.')
  .max(60, 'Must be 60 characters or fewer.')
  .regex(
    /^[A-Za-z][A-Za-z\s'-]*$/,
    'Use letters, spaces, hyphens, or apostrophes only.',
  );

export const registerSchema = z
  .object({
    firstName: nameSchema,
    lastName: nameSchema,
    email: emailSchema,
    password: passwordPolicySchema,
    confirmPassword: z.string().min(1, 'Please confirm your password.'),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required.').max(128),
});

export const forgotPasswordSchema = z.object({
  email: emailSchema,
});

export const resetPasswordSchema = z
  .object({
    token: z.string().trim().min(16, 'Reset link is invalid or incomplete.'),
    password: passwordPolicySchema,
    confirmPassword: z.string().min(1, 'Please confirm your new password.'),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

export const verifyEmailTokenSchema = z.object({
  token: z
    .string()
    .trim()
    .min(16, 'Verification link is invalid or incomplete.'),
});

export const resendVerificationSchema = z.object({
  email: emailSchema,
});

export const profileBasicsSchema = z
  .object({
    countryCode: z
      .string()
      .trim()
      .toUpperCase()
      .refine((code) => Boolean(getCountryByCode(code)), {
        message: 'Please select a supported country.',
      }),
    phoneNumber: z.string().trim().min(5, 'Phone number is required.').max(24),
  })
  .superRefine((data, ctx) => {
    const result = normalizeAndValidatePhone(data.countryCode, data.phoneNumber);
    if (!result.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['phoneNumber'],
        message: result.error,
      });
    }
  });

export const profileUpdateSchema = z
  .object({
    firstName: nameSchema,
    lastName: nameSchema,
    countryCode: z
      .string()
      .trim()
      .toUpperCase()
      .refine((code) => Boolean(getCountryByCode(code)), {
        message: 'Please select a supported country.',
      })
      .optional(),
    phoneNumber: z.string().trim().max(24).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.phoneNumber && data.phoneNumber.length > 0) {
      if (!data.countryCode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['countryCode'],
          message: 'Select a country for your phone number.',
        });
        return;
      }
      const result = normalizeAndValidatePhone(data.countryCode, data.phoneNumber);
      if (!result.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['phoneNumber'],
          message: result.error,
        });
      }
    }
  });

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type ProfileBasicsInput = z.infer<typeof profileBasicsSchema>;
export type ProfileUpdateInput = z.infer<typeof profileUpdateSchema>;

export function extractFieldErrors(
  error: z.ZodError,
): Record<string, string[]> {
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.join('.') || '_form';
    if (!fieldErrors[key]) {
      fieldErrors[key] = [];
    }
    fieldErrors[key].push(issue.message);
  }
  return fieldErrors;
}
