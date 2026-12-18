import { z } from 'zod';

const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;
const NUBAN_REGEX = /^\d{10}$/;

export const salaryProfileSchema = z.object({
  employerName: z
    .string()
    .trim()
    .min(2, 'Employer name must be at least 2 characters.')
    .max(120, 'Employer name is too long.')
    .optional()
    .or(z.literal('')),
  expectedMonthlySalaryNgn: z
    .number()
    .finite()
    .min(0, 'Monthly salary cannot be negative.')
    .max(500_000_000, 'Monthly salary exceeds supported maximum.')
    .nullable()
    .optional(),
  paydayDayOfMonth: z
    .number()
    .int('Payday must be a whole day of the month.')
    .min(1, 'Payday must be between 1 and 31.')
    .max(31, 'Payday must be between 1 and 31.')
    .nullable()
    .optional(),
});

export const createWalletSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Wallet name must be at least 2 characters.')
    .max(80, 'Wallet name must be 80 characters or fewer.'),
  category: z
    .string()
    .trim()
    .min(2, 'Select or enter a wallet category.')
    .max(40, 'Category is too long.'),
  description: z
    .string()
    .trim()
    .max(200, 'Wallet description must be 200 characters or fewer.')
    .nullable()
    .optional(),
  targetAmountNgn: z
    .number()
    .finite()
    .positive('Target amount must be greater than zero.')
    .max(500_000_000, 'Target amount exceeds supported maximum.')
    .nullable()
    .optional(),
  accentColor: z
    .string()
    .trim()
    .regex(HEX_COLOR_REGEX, 'Accent color must be a valid hex code.')
    .default('#2563EB'),
});

export const updateWalletSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Wallet name must be at least 2 characters.')
    .max(80, 'Wallet name must be 80 characters or fewer.')
    .optional(),
  category: z
    .string()
    .trim()
    .min(2, 'Category must be at least 2 characters.')
    .max(40, 'Category is too long.')
    .optional(),
  description: z
    .string()
    .trim()
    .max(200, 'Wallet description must be 200 characters or fewer.')
    .nullable()
    .optional(),
  targetAmountNgn: z
    .number()
    .finite()
    .positive('Target amount must be greater than zero.')
    .max(500_000_000, 'Target amount exceeds supported maximum.')
    .nullable()
    .optional(),
  accentColor: z
    .string()
    .trim()
    .regex(HEX_COLOR_REGEX, 'Accent color must be a valid hex code.')
    .optional(),
  status: z.enum(['active', 'archived']).optional(),
});

export const createBeneficiarySchema = z.object({
  bankName: z
    .string()
    .trim()
    .min(2, 'Select a Nigerian bank.')
    .max(100, 'Bank name is too long.'),
  bankCode: z.string().trim().max(20).optional().or(z.literal('')),
  accountNumber: z
    .string()
    .trim()
    .regex(NUBAN_REGEX, 'Nigerian bank account number must be exactly 10 digits.'),
  accountName: z
    .string()
    .trim()
    .min(2, 'Enter the recipient account name.')
    .max(120, 'Account name is too long.'),
  category: z
    .string()
    .trim()
    .min(2, 'Select a beneficiary category.')
    .max(40, 'Category is too long.'),
  defaultNarration: z
    .string()
    .trim()
    .max(140, 'Narration must be 140 characters or fewer.')
    .optional()
    .or(z.literal('')),
});

export const updateBeneficiarySchema = z.object({
  bankName: z.string().trim().min(2).max(100).optional(),
  bankCode: z.string().trim().max(20).optional().or(z.literal('')),
  accountNumber: z
    .string()
    .trim()
    .regex(NUBAN_REGEX, 'Nigerian bank account number must be exactly 10 digits.')
    .optional(),
  accountName: z.string().trim().min(2).max(120).optional(),
  category: z.string().trim().min(2).max(40).optional(),
  defaultNarration: z.string().trim().max(140).nullable().optional(),
  status: z.enum(['active', 'paused']).optional(),
});

export const createSplitRuleSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Rule name must be at least 2 characters.')
      .max(80, 'Rule name must be 80 characters or fewer.'),
    priority: z
      .number()
      .int('Priority must be a whole number between 1 and 10.')
      .min(1, 'Priority must be between 1 and 10.')
      .max(10, 'Priority must be between 1 and 10.')
      .default(1),
    destinationType: z.enum(['wallet', 'beneficiary']),
    walletId: z.string().uuid('Select a valid wallet.').nullable().optional(),
    beneficiaryId: z
      .string()
      .uuid('Select a valid beneficiary.')
      .nullable()
      .optional(),
    allocationMethod: z.enum(['fixed', 'percentage']),
    /** Major NGN amount when fixed, or percentage 0.01..100 when percentage */
    allocationAmountOrPercent: z
      .number()
      .finite()
      .positive('Allocation value must be greater than zero.'),
    status: z.enum(['draft', 'active']).optional(),
    confirmActivation: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.destinationType === 'wallet' && !data.walletId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['walletId'],
        message: 'Select a destination wallet for this split rule.',
      });
    }
    if (data.destinationType === 'beneficiary' && !data.beneficiaryId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['beneficiaryId'],
        message: 'Select a destination beneficiary for this split rule.',
      });
    }
    if (
      data.allocationMethod === 'percentage' &&
      data.allocationAmountOrPercent > 100
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allocationAmountOrPercent'],
        message: 'Percentage allocation cannot exceed 100%.',
      });
    }
    if (
      data.allocationMethod === 'fixed' &&
      data.allocationAmountOrPercent > 500_000_000
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allocationAmountOrPercent'],
        message: 'Fixed allocation exceeds maximum supported amount.',
      });
    }
  });

export const updateSplitRuleSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    priority: z
      .number()
      .int('Priority must be a whole number between 1 and 10.')
      .min(1, 'Priority must be between 1 and 10.')
      .max(10, 'Priority must be between 1 and 10.')
      .optional(),
    destinationType: z.enum(['wallet', 'beneficiary']).optional(),
    walletId: z.string().uuid('Select a valid wallet.').nullable().optional(),
    beneficiaryId: z
      .string()
      .uuid('Select a valid beneficiary.')
      .nullable()
      .optional(),
    allocationMethod: z.enum(['fixed', 'percentage']).optional(),
    allocationAmountOrPercent: z.number().finite().positive().optional(),
    status: z.enum(['draft', 'active', 'paused']).optional(),
    confirmActivation: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.destinationType === 'wallet' && data.walletId === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['walletId'],
        message: 'Select a destination wallet for this split rule.',
      });
    }
    if (data.destinationType === 'beneficiary' && data.beneficiaryId === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['beneficiaryId'],
        message: 'Select a destination beneficiary for this split rule.',
      });
    }
    if (
      data.allocationMethod === 'percentage' &&
      data.allocationAmountOrPercent !== undefined &&
      data.allocationAmountOrPercent > 100
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allocationAmountOrPercent'],
        message: 'Percentage allocation cannot exceed 100%.',
      });
    }
    if (
      data.allocationMethod === 'fixed' &&
      data.allocationAmountOrPercent !== undefined &&
      data.allocationAmountOrPercent > 500_000_000
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allocationAmountOrPercent'],
        message: 'Fixed allocation exceeds maximum supported amount.',
      });
    }
  });

export const activateSplitRuleSchema = z
  .object({
    confirmActivation: z
      .boolean()
      .refine((v) => v === true, {
        message:
          'You must review and explicitly confirm activation before enabling this split rule.',
      }),
  })
  .strict();

export const allocationPreviewSchema = z
  .object({
    /** Canonical explicit net salary inflow in integer minor units (kobo) */
    netInflowMinor: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v > 0, {
        message: 'netInflowMinor must be a positive safe integer in kobo.',
      })
      .optional(),
    /** Optional decimal-safe Naira input string/number (converted via BigInt parser) */
    netInflowNgn: z.union([z.string(), z.number()]).optional(),
    currency: z
      .string()
      .trim()
      .min(3)
      .max(3)
      .transform((v) => v.toUpperCase())
      .default('NGN'),
  })
  .superRefine((data, ctx) => {
    if (data.netInflowMinor !== undefined && data.netInflowNgn !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['netInflowMinor'],
        message: 'Provide either netInflowMinor or netInflowNgn, not both.',
      });
    }
  });

/**
 * Customer reconciliation requests may NOT submit payment amounts, references,
 * or arbitrary provider payloads — only initiate server-side verification.
 */
export const customerReconcileSchema = z.object({}).strict();

export const adminReconcileSchema = z
  .object({
    profileId: z.string().uuid('Provide a valid customer profile UUID.').optional(),
    maxAccounts: z.number().int().min(1).max(100).optional(),
  })
  .strict();

/**
 * Batch 3B manual allocation execution input.
 * Strictly identifies an existing confirmed salary inflow by internal ID or
 * provider reference — NEVER accepts an arbitrary amount, currency, or ruleset.
 */
export const executeSplitSchema = z
  .object({
    inflowId: z.string().uuid('Provide a valid salary inflow UUID.').optional(),
    providerTransactionRef: z
      .string()
      .trim()
      .min(1, 'Provide a valid provider transaction reference.')
      .max(160, 'Provider transaction reference is too long.')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.inflowId && !data.providerTransactionRef) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['inflowId'],
        message:
          'Specify a confirmed salary inflow using either inflowId or providerTransactionRef.',
      });
    }
    if (data.inflowId && data.providerTransactionRef) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['inflowId'],
        message:
          'Provide either inflowId or providerTransactionRef, not both.',
      });
    }
  });

/**
 * Batch 3C: External beneficiary payout validation schemas.
 * Strictly forbids client-supplied payout amounts, currencies, account numbers,
 * or status overrides — all financial parameters derive from PostgreSQL records
 * and server-signed HePaid verification tokens.
 */
export const verifyBeneficiaryPayoutSchema = z
  .object({
    bankCode: z
      .string()
      .trim()
      .min(2, 'Bank code must be at least 2 characters.')
      .max(20, 'Bank code is too long.')
      .optional(),
  })
  .strict();

export const initiateBeneficiaryPayoutSchema = z
  .object({
    confirmationToken: z
      .string()
      .trim()
      .min(16, 'Beneficiary verification confirmation token is required.')
      .max(2048, 'Confirmation token is invalid.'),
    confirmedBeneficiaryName: z
      .string()
      .trim()
      .min(2, 'Confirmed beneficiary account name is required.')
      .max(160, 'Confirmed beneficiary account name is too long.'),
    narration: z
      .string()
      .trim()
      .max(100, 'Transfer narration must be 100 characters or fewer.')
      .optional(),
  })
  .strict();

export const reconcilePayoutSchema = z.object({}).strict();

export const adminSandboxDepositSchema = z
  .object({
    profileId: z.string().uuid('Select a valid customer profile UUID.'),
    amountNgn: z
      .number()
      .finite('Enter a valid positive amount in NGN.')
      .positive('Deposit amount must be greater than zero.')
      .max(500_000_000, 'Deposit amount exceeds maximum sandbox test ceiling.')
      .optional(),
    amountMinor: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v > 0, {
        message: 'amountMinor must be a positive safe integer in kobo.',
      })
      .max(50_000_000_000, 'Deposit amount exceeds maximum sandbox test ceiling.')
      .optional(),
    reference: z
      .string()
      .trim()
      .min(4, 'Idempotency reference must be at least 4 characters.')
      .max(80, 'Idempotency reference must be 80 characters or fewer.')
      .regex(
        /^[A-Za-z0-9._:-]+$/,
        'Reference may contain only letters, digits, dots, underscores, colons, and hyphens.',
      ),
    payerName: z
      .string()
      .trim()
      .min(2, 'Payer name must be at least 2 characters.')
      .max(120, 'Payer name must be 120 characters or fewer.')
      .optional(),
    narration: z
      .string()
      .trim()
      .min(2, 'Narration must be at least 2 characters.')
      .max(140, 'Narration must be 140 characters or fewer.')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.amountNgn === undefined && data.amountMinor === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amountNgn'],
        message: 'Provide a positive deposit amount in NGN or minor units.',
      });
    }
    if (data.amountNgn !== undefined && data.amountMinor !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amountMinor'],
        message: 'Provide either amountNgn or amountMinor, not both.',
      });
    }
  });

export const createSandboxFundingRequestSchema = z
  .object({
    amountNgn: z
      .number()
      .finite('Enter a valid positive amount in NGN.')
      .positive('Requested amount must be greater than zero.')
      .max(500_000_000, 'Requested amount exceeds maximum sandbox test ceiling.')
      .optional(),
    amountMinor: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v > 0, {
        message: 'amountMinor must be a positive safe integer in kobo.',
      })
      .max(50_000_000_000, 'Requested amount exceeds maximum sandbox test ceiling.')
      .optional(),
    reason: z
      .string()
      .trim()
      .min(3, 'Enter a short reason for this sandbox funding request (at least 3 characters).')
      .max(300, 'Reason must be 300 characters or fewer.'),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.amountNgn === undefined && data.amountMinor === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amountNgn'],
        message: 'Provide a positive requested amount in NGN or minor units.',
      });
    }
    if (data.amountNgn !== undefined && data.amountMinor !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amountMinor'],
        message: 'Provide either amountNgn or amountMinor, not both.',
      });
    }
  });

export const approveFundingRequestSchema = z.object({}).strict();

export const rejectFundingRequestSchema = z
  .object({
    rejectionReason: z
      .string()
      .trim()
      .max(300, 'Rejection reason must be 300 characters or fewer.')
      .optional()
      .or(z.literal('')),
  })
  .strict();

export const uuidParamSchema = z.string().uuid('Provide a valid UUID identifier.');

export const walletWithdrawSchema = z
  .object({
    amountNgn: z
      .number()
      .finite('Enter a valid withdrawal amount in NGN.')
      .positive('Withdrawal amount must be greater than zero.')
      .max(500_000_000, 'Withdrawal amount exceeds maximum supported ceiling.')
      .optional(),
    amountMinor: z
      .number()
      .refine((v) => Number.isSafeInteger(v) && v > 0, {
        message: 'amountMinor must be a positive safe integer in kobo.',
      })
      .max(50_000_000_000, 'Withdrawal amount exceeds maximum supported ceiling.')
      .optional(),
    narration: z
      .string()
      .trim()
      .max(140, 'Narration must be 140 characters or fewer.')
      .optional()
      .or(z.literal('')),
    idempotencyKey: z
      .string()
      .trim()
      .min(8, 'Idempotency key must be at least 8 characters.')
      .max(128, 'Idempotency key must be 128 characters or fewer.')
      .regex(
        /^[A-Za-z0-9._:-]+$/,
        'Idempotency key may contain only letters, digits, dots, underscores, colons, and hyphens.',
      )
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.amountNgn === undefined && data.amountMinor === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amountNgn'],
        message: 'Provide a withdrawal amount in NGN or minor units.',
      });
    }
    if (data.amountNgn !== undefined && data.amountMinor !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amountMinor'],
        message: 'Provide either amountNgn or amountMinor, not both.',
      });
    }
  });

export const verifyCustomerBankSchema = z
  .object({
    bankCode: z
      .string()
      .trim()
      .regex(/^\d{3,6}$/, 'Select a valid bank code (3 to 6 digits).'),
    accountNumber: z
      .string()
      .trim()
      .regex(NUBAN_REGEX, 'Nigerian bank account number must be exactly 10 digits.'),
    bankName: z.string().trim().max(100).optional(),
  })
  .strict();



