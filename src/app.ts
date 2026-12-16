import cookieParser from 'cookie-parser';
import express, { type Express, type Request, type Response } from 'express';
import { adminAuth } from './lib/firebase-admin.ts';
import {
  extractFieldErrors,
  forgotPasswordSchema,
  loginSchema,
  profileBasicsSchema,
  profileUpdateSchema,
  registerSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  verifyEmailTokenSchema,
} from './lib/validation/auth.ts';
import {
  adminReconcileSchema,
  adminSandboxDepositSchema,
  allocationPreviewSchema,
  createBeneficiarySchema,
  createSplitRuleSchema,
  createWalletSchema,
  customerReconcileSchema,
  executeSplitSchema,
  initiateBeneficiaryPayoutSchema,
  reconcilePayoutSchema,
  salaryProfileSchema,
  updateBeneficiarySchema,
  updateSplitRuleSchema,
  updateWalletSchema,
  uuidParamSchema,
  verifyBeneficiaryPayoutSchema,
} from './lib/validation/finance.ts';
import {
  simulateLivenessSchema,
  startIdentityVerificationSchema,
  submitChallengeSchema,
  submitLivenessSchema,
  submitNigerianIdentitySchema,
} from './lib/validation/kyc.ts';
import { consumeDbRateLimit } from './lib/security/rate-limit.ts';
import { redactSensitiveText } from './lib/security/redaction.ts';
import {
  clearSessionCookie,
  requireAdmin,
  requireAuth,
  requireFinancialEligibility,
  requireResourceOwner,
  requireVerifiedEmail,
  resolveOptionalAuth,
  setSessionCookie,
  verifyMutationOrigin,
  type AuthRequest,
} from './middleware/auth.ts';
import {
  bootstrapInitialAdministrator,
  getAdminCustomerDetail,
  hasAnyAdministrator,
  isBootstrapSecretRequired,
  listCustomersForAdmin,
} from './modules/admin/admin.service.ts';
import {
  AuthServiceError,
  loginWithEmailPassword,
  registerCustomer,
  requestPasswordReset,
  resendVerificationEmail,
  resetPasswordWithToken,
  revokeSessionToken,
  syncFirebaseUserAndHydrate,
  verifyEmailWithToken,
} from './modules/auth/auth.service.ts';
import {
  createBeneficiary,
  createSplitRule,
  createWallet,
  deleteBeneficiary,
  deleteSplitRule,
  deleteWallet,
  exportTransactionsCsv,
  FinanceServiceError,
  getBeneficiaryDetail,
  getCustomerAnalytics,
  getCustomerDashboardSummary,
  getSalaryProfile,
  getTransactionById,
  getWalletDetail,
  listBeneficiaries,
  listSplitRules,
  listTransactionsPaginated,
  listWallets,
  updateBeneficiary,
  updateSplitRule,
  updateWallet,
  upsertSalaryProfile,
} from './modules/finance/finance.service.ts';
import { AllocationEngineError } from './modules/allocations/allocation-engine.ts';
import {
  AllocationExecutionError,
  executeSalaryAllocationForCustomer,
  getAllocationExecutionDetailForCustomer,
  listAllocationExecutionsOverviewForCustomer,
  previewSalaryAllocationForCustomer,
} from './modules/allocations/allocation.service.ts';
import { LedgerIntegrityError } from './modules/finance/ledger.service.ts';
import {
  completeProfileBasics,
  skipProfileBasicsForNow,
} from './modules/onboarding/onboarding.service.ts';
import {
  getKycStatusForCustomer,
  getRegisteredKycProviderByName,
  KycServiceError,
  pollBiometricLivenessSession,
  processKycProviderWebhook,
  refreshVerificationStatusForCustomer,
  simulateSandboxBiometricLiveness,
  startBiometricLiveness,
  startNigerianIdentityVerification,
  submitBiometricLiveness,
  submitNigerianIdentityVerification,
  submitVerificationChallenge,
} from './modules/kyc/kyc.service.ts';
import {
  reconcileSalaryAccountForCustomer,
  reconcileSalaryAccountsForAdmin,
} from './modules/salary-accounts/reconciliation.service.ts';
import {
  getSalaryAccountStatusForCustomer,
  processHePaidWebhook,
  provisionSalaryCollectionAccount,
  recordAdminSandboxSalaryDeposit,
  refreshSalaryCollectionAccount,
  SalaryAccountServiceError,
} from './modules/salary-accounts/salary-account.service.ts';
import {
  initiateBeneficiaryPayout,
  listAdminPayoutsOverview,
  listPayoutBanksForAdmin,
  PayoutServiceError,
  reconcileBeneficiaryPayout,
  verifyBeneficiaryForPayout,
} from './modules/payouts/payout.service.ts';
import {
  getAuthenticatedContextByProfileId,
  updateOwnProfile,
} from './modules/users/users.service.ts';
import type { CustomerDestinationType } from './shared/types/domain.ts';

function extractClientIp(req: Request): string {
  const netlifyIp = req.headers['x-nf-client-connection-ip'];
  if (typeof netlifyIp === 'string' && netlifyIp.trim()) {
    return netlifyIp.trim();
  }
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function handleRouteError(res: Response, error: unknown): void {
  if (error instanceof AuthServiceError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }
  if (error instanceof KycServiceError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
      retryable: error.retryable,
    });
    return;
  }
  if (error instanceof SalaryAccountServiceError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
      retryable: error.retryable,
    });
    return;
  }
  if (error instanceof FinanceServiceError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }
  if (error instanceof LedgerIntegrityError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }
  if (error instanceof AllocationEngineError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }
  if (error instanceof AllocationExecutionError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
      ...(error.blockers ? { blockers: error.blockers } : {}),
    });
    return;
  }
  if (error instanceof PayoutServiceError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
      ...(error.payout ? { data: error.payout } : {}),
    });
    return;
  }
  const message =
    error instanceof Error
      ? redactSensitiveText(error.message)
      : 'An unexpected error occurred. Please try again.';
  res.status(500).json({ error: message, code: 'INTERNAL_SERVER_ERROR' });
}

/**
 * Creates the modular PaySplit Express application without binding a port.
 * Shared identically by:
 * - Local / Cloud Run server (`server.ts`)
 * - Netlify Serverless Function (`netlify/functions/api.ts`)
 * - Supertest integration test suite (`tests/integration.test.ts`)
 */
export function createExpressApp(): Express {
  const app = express();
  app.set('trust proxy', 1);

  // Normalize Netlify Function prefix (`/.netlify/functions/api/...` -> `/api/...`) first
  // so route-scoped body parsers and middleware match consistently across runtimes.
  app.use((req, _res, next) => {
    if (req.url.startsWith('/.netlify/functions/api')) {
      req.url = req.url.replace(/^\/\.netlify\/functions\/api/, '/api');
    }
    next();
  });

  app.use(cookieParser());

  // Capture exact raw bytes for provider webhook HMAC-SHA256 signature verification
  app.use(
    '/api/v1/webhooks/dojah',
    express.raw({ type: '*/*', limit: '512kb' }),
  );
  app.use(
    '/api/v1/webhooks/bytid',
    express.raw({ type: '*/*', limit: '512kb' }),
  );
  app.use(
    '/api/v1/webhooks/hepaid',
    express.raw({ type: '*/*', limit: '512kb' }),
  );

  // Scoped higher payload limit exclusively for base64 liveness frame submission
  app.use('/api/v1/kyc/liveness/submit', express.json({ limit: '4mb' }));

  app.use(express.json({ limit: '100kb' }));

  // Enforce CSRF origin/header checks on state-changing API requests
  // (Exempt `/api/v1/webhooks/*` where provider HMAC signatures authenticate calls)
  app.use('/api/v1', (req: AuthRequest, res: Response, next) => {
    if (req.path.startsWith('/webhooks/')) {
      next();
      return;
    }
    verifyMutationOrigin(req, res, next);
  });

  // ==========================================================================
  // Health Check
  // ==========================================================================
  app.get('/api/v1/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'paysplit-api',
      batch: '2B',
      runtime:
        process.env['NETLIFY'] === 'true'
          ? 'netlify-functions'
          : process.env['VERCEL'] === '1'
            ? 'vercel-functions'
            : 'node-express',
    });
  });

  // ==========================================================================
  // Authentication Routes (/api/v1/auth/*)
  // ==========================================================================

  app.get(
    '/api/v1/auth/session',
    resolveOptionalAuth,
    (req: AuthRequest, res: Response) => {
      if (!req.authContext) {
        res.status(200).json({ authenticated: false, data: null });
        return;
      }
      res.status(200).json({ authenticated: true, data: req.authContext });
    },
  );

  app.post('/api/v1/auth/register', async (req: AuthRequest, res: Response) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Please review the highlighted registration fields.',
        code: 'VALIDATION_ERROR',
        fieldErrors: extractFieldErrors(parsed.error),
      });
      return;
    }

    try {
      const result = await registerCustomer({
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
        email: parsed.data.email,
        password: parsed.data.password,
        origin: req.headers.origin,
        userAgent: req.headers['user-agent'],
        clientIp: extractClientIp(req),
      });

      setSessionCookie(res, result.sessionToken);
      res.status(201).json({
        data: result.context,
        sessionToken: result.sessionToken,
        ...(result.previewVerificationPath
          ? { previewVerificationPath: result.previewVerificationPath }
          : {}),
      });
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  app.post('/api/v1/auth/login', async (req: AuthRequest, res: Response) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Enter a valid email address and password.',
        code: 'VALIDATION_ERROR',
        fieldErrors: extractFieldErrors(parsed.error),
      });
      return;
    }

    const requireAdminPortal = Boolean(req.body?.adminPortal === true);

    try {
      const result = await loginWithEmailPassword({
        email: parsed.data.email,
        password: parsed.data.password,
        requireAdminPortal,
        userAgent: req.headers['user-agent'],
        clientIp: extractClientIp(req),
      });

      setSessionCookie(res, result.sessionToken);
      res.status(200).json({
        data: result.context,
        sessionToken: result.sessionToken,
      });
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  app.post('/api/v1/auth/firebase', async (req: AuthRequest, res: Response) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'Missing authentication token.',
        code: 'MISSING_TOKEN',
      });
      return;
    }

    const idToken = authHeader.slice('Bearer '.length).trim();
    const requireAdminPortal = Boolean(req.body?.adminPortal === true);

    try {
      const decoded = await adminAuth.verifyIdToken(idToken);
      const context = await syncFirebaseUserAndHydrate(
        decoded,
        requireAdminPortal,
      );
      res.status(200).json({ data: context });
    } catch (error) {
      if (error instanceof AuthServiceError) {
        handleRouteError(res, error);
        return;
      }
      console.error('Firebase token verification error:', error);
      res.status(401).json({
        error: 'Google sign-in verification failed. Please try again.',
        code: 'INVALID_FIREBASE_TOKEN',
      });
    }
  });

  app.post(
    '/api/v1/auth/logout',
    resolveOptionalAuth,
    async (req: AuthRequest, res: Response) => {
      if (req.rawSessionToken) {
        await revokeSessionToken(req.rawSessionToken);
      }
      clearSessionCookie(res);
      res.status(200).json({ loggedOut: true });
    },
  );

  app.post(
    '/api/v1/auth/verify-email',
    async (req: AuthRequest, res: Response) => {
      const parsed = verifyEmailTokenSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'The verification link is invalid or incomplete.',
          code: 'TOKEN_INVALID',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const result = await verifyEmailWithToken(parsed.data.token);
        res.status(200).json({
          status: result.status,
          data: result.context,
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/auth/verify-email/resend',
    resolveOptionalAuth,
    async (req: AuthRequest, res: Response) => {
      const targetEmail =
        typeof req.body?.email === 'string' && req.body.email.trim().length > 0
          ? req.body.email
          : req.authContext?.profile.email;

      const parsed = resendVerificationSchema.safeParse({ email: targetEmail });
      if (!parsed.success) {
        res.status(400).json({
          error: 'Enter a valid email address.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const result = await resendVerificationEmail({
          email: parsed.data.email,
          authenticatedProfileId: req.authContext?.profile.id,
          origin: req.headers.origin,
        });
        res.status(200).json(result);
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/auth/forgot-password',
    async (req: AuthRequest, res: Response) => {
      const parsed = forgotPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Enter a valid email address.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const result = await requestPasswordReset({
          email: parsed.data.email,
          origin: req.headers.origin,
          clientIp: extractClientIp(req),
        });
        res.status(200).json({
          ...result,
          message:
            'If an account exists for that email address, a password reset link has been sent.',
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/auth/reset-password',
    async (req: AuthRequest, res: Response) => {
      const parsed = resetPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the password reset form.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const result = await resetPasswordWithToken({
          token: parsed.data.token,
          newPassword: parsed.data.password,
        });
        clearSessionCookie(res);
        res.status(200).json(result);
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // ==========================================================================
  // Protected Customer Profile & Onboarding Routes
  // ==========================================================================

  app.get(
    '/api/v1/customers/:profileId',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      const targetProfileId = String(req.params['profileId'] ?? '');
      if (!requireResourceOwner(req, res, targetProfileId, true)) {
        return;
      }

      try {
        const context = await getAuthenticatedContextByProfileId(
          targetProfileId,
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
        );
        if (!context) {
          res.status(404).json({ error: 'Customer profile not found.' });
          return;
        }
        res.status(200).json({ data: context });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.patch(
    '/api/v1/profile',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = profileUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review your profile details.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const updated = await updateOwnProfile(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/onboarding/profile-basics',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = profileBasicsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please check your country selection and phone number.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const updated = await completeProfileBasics(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/onboarding/skip-profile-basics',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const updated = await skipProfileBasicsForNow({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // ==========================================================================
  // Batch 2A: Nigerian KYC, Identity Verification & Biometric Liveness Routes
  // ==========================================================================

  app.get(
    '/api/v1/kyc/status',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await getKycStatusForCustomer({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/kyc/identity/start',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = startIdentityVerificationSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Select either BVN or NIN to start identity verification.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const updated = await startNigerianIdentityVerification(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/kyc/identity/verify',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = submitNigerianIdentitySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Provide a valid 11-digit BVN or NIN verification payload.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const updated = await submitNigerianIdentityVerification(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/kyc/challenge/verify',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = submitChallengeSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Enter a valid numeric verification code.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const updated = await submitVerificationChallenge(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/kyc/liveness/start',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const requestOrigin =
          typeof req.headers.origin === 'string' && req.headers.origin.trim()
            ? req.headers.origin.trim()
            : req.headers.host
              ? `${req.protocol}://${req.headers.host}`
              : undefined;
        const result = await startBiometricLiveness(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          undefined,
          { requestOrigin },
        );
        res.status(200).json({
          data: result.context,
          livenessSession: result.livenessSession,
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/kyc/liveness/session',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await pollBiometricLivenessSession({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({
          data: result.context,
          session: result.session,
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/kyc/liveness/simulate',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = simulateLivenessSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Provide a valid sandbox liveness outcome (passed, failed, or expired).',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const result = await simulateSandboxBiometricLiveness(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({
          data: result.context,
          session: result.session,
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/kyc/liveness/submit',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = submitLivenessSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error:
            'Provide your verified identity confirmation (BVN, NIN, Nigerian Passport, or passport document image) and biometric verification data.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const updated = await submitBiometricLiveness(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/kyc/refresh',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const updated = await refreshVerificationStatusForCustomer({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Dojah asynchronous webhook receiver (authenticated strictly via HMAC-SHA256 `x-dojah-signature`)
  app.post('/api/v1/webhooks/dojah', async (req: Request, res: Response) => {
    const rate = await consumeDbRateLimit(
      `webhook-dojah:${extractClientIp(req)}`,
      120,
      60_000,
    );
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      res.status(429).json({
        error: 'Webhook rate limit exceeded. Please retry after backoff.',
        code: 'RATE_LIMITED',
      });
      return;
    }

    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === 'string'
        ? Buffer.from(req.body, 'utf8')
        : Buffer.from('', 'utf8');

    try {
      const result = await processKycProviderWebhook(
        rawBody,
        req.headers,
        getRegisteredKycProviderByName('dojah'),
      );
      res.status(200).json(result);
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  // Optional Bytid asynchronous webhook receiver (authenticated via `Bytid-Signature: t=...,v1=...` when BYTID_WEBHOOK_SECRET is configured)
  app.post('/api/v1/webhooks/bytid', async (req: Request, res: Response) => {
    const rate = await consumeDbRateLimit(
      `webhook-bytid:${extractClientIp(req)}`,
      120,
      60_000,
    );
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      res.status(429).json({
        error: 'Webhook rate limit exceeded. Please retry after backoff.',
        code: 'RATE_LIMITED',
      });
      return;
    }

    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === 'string'
        ? Buffer.from(req.body, 'utf8')
        : Buffer.from('', 'utf8');

    try {
      const result = await processKycProviderWebhook(
        rawBody,
        req.headers,
        getRegisteredKycProviderByName('bytid'),
      );
      res.status(200).json(result);
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  // ==========================================================================
  // Batch 2B: HePaid Dedicated Salary Collection Account & Payment Webhooks
  // ==========================================================================

  app.get(
    '/api/v1/salary-account',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await getSalaryAccountStatusForCustomer({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/salary-account/provision',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const updated = await provisionSalaryCollectionAccount({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/salary-account/refresh',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const updated = await refreshSalaryCollectionAccount({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: updated });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Customer-initiated server-side polling reconciliation for their own salary collection account.
  // Strictly rejects client-supplied payment amounts/payloads and enforces DB-backed rate limits.
  app.post(
    '/api/v1/salary-account/reconcile',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = customerReconcileSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error:
            'Reconciliation requests cannot include client-supplied payment or account data.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `reconcile-customer:${actor.profileId}`,
        6,
        60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many payment reconciliation requests. Please wait a moment before checking again.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const reconciliation = await reconcileSalaryAccountForCustomer(actor);
        const salaryAccountStatus =
          await getSalaryAccountStatusForCustomer(actor);
        res.status(200).json({
          data: {
            reconciliation,
            salaryAccountStatus,
          },
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // HePaid incoming payment webhook receiver (strict raw-body HMAC-SHA256 verification)
  app.post('/api/v1/webhooks/hepaid', async (req: Request, res: Response) => {
    const rate = await consumeDbRateLimit(
      `webhook-hepaid:${extractClientIp(req)}`,
      120,
      60_000,
    );
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      res.status(429).json({
        error: 'Webhook rate limit exceeded. Please retry after backoff.',
        code: 'RATE_LIMITED',
      });
      return;
    }

    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === 'string'
        ? Buffer.from(req.body, 'utf8')
        : Buffer.from('', 'utf8');

    try {
      const result = await processHePaidWebhook(rawBody, req.headers);
      res.status(200).json(result);
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  // ==========================================================================
  // Batch 2B: Figma-Aligned Customer Financial Foundation Routes
  // ==========================================================================

  app.get(
    '/api/v1/dashboard/summary',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const summary = await getCustomerDashboardSummary({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: summary });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/analytics',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const analytics = await getCustomerAnalytics({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: analytics });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/salary-profile',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await getSalaryProfile({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.put(
    '/api/v1/salary-profile',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = salaryProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review your salary income source details.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const data = await upsertSalaryProfile(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Transactions & Statements
  app.get(
    '/api/v1/transactions',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const destRaw =
        typeof req.query['destinationType'] === 'string'
          ? req.query['destinationType']
          : undefined;
      const validDests: CustomerDestinationType[] = [
        'salary_account',
        'wallet',
        'beneficiary_reserve',
        'beneficiary',
      ];
      const destinationType = validDests.includes(
        destRaw as CustomerDestinationType,
      )
        ? (destRaw as CustomerDestinationType)
        : undefined;
      const search =
        typeof req.query['search'] === 'string' ? req.query['search'] : undefined;
      const parsedLimit =
        typeof req.query['limit'] === 'string'
          ? Number.parseInt(req.query['limit'], 10)
          : undefined;
      const parsedOffset =
        typeof req.query['offset'] === 'string'
          ? Number.parseInt(req.query['offset'], 10)
          : undefined;

      try {
        const result = await listTransactionsPaginated(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          {
            destinationType,
            search,
            limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
            offset: Number.isFinite(parsedOffset) ? parsedOffset : undefined,
          },
        );
        res.status(200).json({
          data: result.items,
          pagination: result.pagination,
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/transactions/export',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const csv = await exportTransactionsCsv({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          'attachment; filename="paysplit-statement.csv"',
        );
        res.status(200).send(csv);
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/transactions/:transactionId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await getTransactionById(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['transactionId'] ?? ''),
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Wallets
  app.get(
    '/api/v1/wallets',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await listWallets({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/wallets',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = createWalletSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please check the wallet fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const data = await createWallet(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(201).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/wallets/:walletId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await getWalletDetail(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['walletId'] ?? ''),
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.patch(
    '/api/v1/wallets/:walletId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = updateWalletSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please check the wallet update fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const data = await updateWallet(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['walletId'] ?? ''),
          parsed.data,
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.delete(
    '/api/v1/wallets/:walletId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        await deleteWallet(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['walletId'] ?? ''),
        );
        res.status(200).json({ deleted: true });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Beneficiaries
  app.get(
    '/api/v1/beneficiaries',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await listBeneficiaries({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/beneficiaries',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = createBeneficiarySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the beneficiary bank details.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const data = await createBeneficiary(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(201).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/beneficiaries/:beneficiaryId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await getBeneficiaryDetail(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['beneficiaryId'] ?? ''),
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.patch(
    '/api/v1/beneficiaries/:beneficiaryId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = updateBeneficiarySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the beneficiary update fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const data = await updateBeneficiary(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['beneficiaryId'] ?? ''),
          parsed.data,
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.delete(
    '/api/v1/beneficiaries/:beneficiaryId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        await deleteBeneficiary(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['beneficiaryId'] ?? ''),
        );
        res.status(200).json({ deleted: true });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Split Rules
  app.get(
    '/api/v1/split-rules',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await listSplitRules({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/split-rules',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = createSplitRuleSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review your split rule configuration.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const data = await createSplitRule(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(201).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.patch(
    '/api/v1/split-rules/:ruleId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = updateSplitRuleSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review your split rule changes.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const data = await updateSplitRule(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['ruleId'] ?? ''),
          parsed.data,
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.delete(
    '/api/v1/split-rules/:ruleId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        await deleteSplitRule(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['ruleId'] ?? ''),
        );
        res.status(200).json({ deleted: true });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Batch 3A: Provider-independent read-only salary allocation calculation & preview
  // Available to authenticated users prior to KYC; performs zero DB mutations or payouts.
  app.post(
    '/api/v1/allocations/preview',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      const parsed = allocationPreviewSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the salary allocation preview input.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const preview = await previewSalaryAllocationForCustomer(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: preview });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Batch 3B: Read-only allocation execution history, pending beneficiary reservations & eligible inflows
  app.get(
    '/api/v1/allocations/executions',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const overview = await listAllocationExecutionsOverviewForCustomer({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: overview });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/allocations/executions/:executionId',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const detail = await getAllocationExecutionDetailForCustomer(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['executionId'] ?? ''),
        );
        res.status(200).json({ data: detail });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Batch 3B: Manual internal salary split allocation execution & beneficiary reservation
  // Requires authenticated verified customer with approved KYC + active salary account.
  // Never accepts arbitrary frontend amounts and never initiates external bank payouts.
  app.post(
    '/api/v1/financial/execute-split',
    requireAuth,
    requireVerifiedEmail,
    requireFinancialEligibility,
    async (req: AuthRequest, res: Response) => {
      const parsed = executeSplitSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error:
            'Provide a valid confirmed salary inflow identifier (inflowId or providerTransactionRef). Arbitrary execution amounts are not accepted.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `execute-split:${actor.profileId}`,
        10,
        60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many allocation execution requests. Please wait a moment before retrying.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const result = await executeSalaryAllocationForCustomer(
          actor,
          parsed.data,
        );
        const statusCode =
          result.idempotencyStatus === 'executed' ? 201 : 200;
        res.status(statusCode).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // ==========================================================================
  // Administrator Routes (/api/v1/admin/*)
  // ==========================================================================

  app.get(
    '/api/v1/admin/bootstrap-status',
    async (_req: Request, res: Response) => {
      try {
        const hasAdmin = await hasAnyAdministrator();
        res.status(200).json({
          hasAdmin,
          requiresSecret: isBootstrapSecretRequired(),
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/admin/bootstrap',
    async (req: AuthRequest, res: Response) => {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the administrator setup fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      const bootstrapSecret =
        typeof req.body?.bootstrapSecret === 'string'
          ? req.body.bootstrapSecret
          : typeof req.headers['x-admin-bootstrap-secret'] === 'string'
            ? req.headers['x-admin-bootstrap-secret']
            : undefined;

      try {
        await bootstrapInitialAdministrator({
          firstName: parsed.data.firstName,
          lastName: parsed.data.lastName,
          email: parsed.data.email,
          password: parsed.data.password,
          bootstrapSecret,
          clientIp: extractClientIp(req),
        });

        const loginResult = await loginWithEmailPassword({
          email: parsed.data.email,
          password: parsed.data.password,
          requireAdminPortal: true,
          userAgent: req.headers['user-agent'],
          clientIp: extractClientIp(req),
        });

        setSessionCookie(res, loginResult.sessionToken);
        res.status(201).json({
          data: loginResult.context,
          sessionToken: loginResult.sessionToken,
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/admin/customers',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await listCustomersForAdmin({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/admin/customers/:profileId',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      try {
        const detail = await getAdminCustomerDetail(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          String(req.params['profileId'] ?? ''),
        );
        if (!detail) {
          res.status(404).json({ error: 'Customer profile not found.' });
          return;
        }
        res.status(200).json({ data: detail });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Protected administrative incoming payment reconciliation trigger (single profile or batch)
  app.post(
    '/api/v1/admin/salary-accounts/reconcile',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const parsed = adminReconcileSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the reconciliation request parameters.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `reconcile-admin:${actor.profileId}`,
        10,
        60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Administrative reconciliation rate limit exceeded. Please wait before retrying.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const result = await reconcileSalaryAccountsForAdmin(actor, parsed.data);
        res.status(200).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Non-production admin sandbox test salary deposit (explicitly simulated; fails closed in production)
  app.post(
    '/api/v1/admin/salary-accounts/sandbox-deposit',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const parsed = adminSandboxDepositSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the sandbox test deposit details.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `sandbox-deposit-admin:${actor.profileId}`,
        20,
        15 * 60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Sandbox deposit rate limit exceeded. Please wait before submitting another simulated pay-in.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      const amountMinor =
        parsed.data.amountMinor ??
        Math.round((parsed.data.amountNgn ?? 0) * 100);

      try {
        const result = await recordAdminSandboxSalaryDeposit(actor, {
          profileId: parsed.data.profileId,
          amountMinor,
          reference: parsed.data.reference,
          payerName: parsed.data.payerName,
          narration: parsed.data.narration,
        });
        res.status(201).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // ==========================================================================
  // Batch 3C: Protected Admin External Beneficiary Payout Routes (Sandbox)
  // ==========================================================================

  app.get(
    '/api/v1/admin/payouts',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      try {
        const overview = await listAdminPayoutsOverview({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: overview });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/admin/payouts/banks',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      try {
        const banks = await listPayoutBanksForAdmin({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: banks });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/admin/payouts/reservations/:reservationId/verify-beneficiary',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['reservationId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid beneficiary reservation UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const parsed = verifyBeneficiaryPayoutSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the beneficiary bank verification request.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `admin-payout-verify:${actor.profileId}`,
        30,
        60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many beneficiary verification requests. Please wait before retrying.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const verification = await verifyBeneficiaryForPayout(actor, {
          reservationId: idCheck.data,
          bankCode: parsed.data.bankCode,
        });
        res.status(200).json({ data: verification });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/admin/payouts/reservations/:reservationId/initiate',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['reservationId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid beneficiary reservation UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const parsed = initiateBeneficiaryPayoutSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error:
            'Explicit beneficiary verification confirmation is required before initiating an external payout. Arbitrary amounts or account overrides are not permitted.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `admin-payout-initiate:${actor.profileId}`,
        15,
        60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many payout initiation requests. Please wait before retrying.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const payout = await initiateBeneficiaryPayout(actor, {
          reservationId: idCheck.data,
          confirmationToken: parsed.data.confirmationToken,
          confirmedBeneficiaryName: parsed.data.confirmedBeneficiaryName,
          narration: parsed.data.narration,
        });
        const statusCode = payout.status === 'succeeded' ? 201 : 202;
        res.status(statusCode).json({ data: payout });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/admin/payouts/:payoutId/reconcile',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['payoutId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid payout UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const parsed = reconcilePayoutSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Reconciliation requests do not accept client-supplied fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `admin-payout-reconcile:${actor.profileId}`,
        30,
        60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many payout reconciliation requests. Please wait before retrying.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const payout = await reconcileBeneficiaryPayout(actor, idCheck.data);
        res.status(200).json({ data: payout });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({
      error: 'API endpoint not found.',
      code: 'NOT_FOUND',
    });
  });

  app.use(
    (
      err: unknown,
      _req: Request,
      res: Response,
      _next: express.NextFunction,
    ) => {
      if (
        err instanceof SyntaxError &&
        'status' in err &&
        (err as { status?: number }).status === 400
      ) {
        res.status(400).json({
          error: 'Invalid JSON request payload.',
          code: 'INVALID_JSON',
        });
        return;
      }
      handleRouteError(res, err);
    },
  );

  return app;
}
