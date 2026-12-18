import cookieParser from 'cookie-parser';
import express, { type Express, type Request, type Response } from 'express';
import { adminAuth } from './lib/firebase-admin.ts';
import {
  adminProfileUpdateSchema,
  changePasswordSchema,
  closeCustomerAccountSchema,
  extractFieldErrors,
  forgotPasswordSchema,
  loginSchema,
  notificationPreferencesUpdateSchema,
  profileBasicsSchema,
  profileUpdateSchema,
  registerSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  verifyEmailTokenSchema,
} from './lib/validation/auth.ts';
import {
  activateSplitRuleSchema,
  adminReconcileSchema,
  adminSandboxDepositSchema,
  allocationPreviewSchema,
  approveFundingRequestSchema,
  createBeneficiarySchema,
  createSandboxFundingRequestSchema,
  createSplitRuleSchema,
  createWalletSchema,
  customerReconcileSchema,
  executeSplitSchema,
  initiateBeneficiaryPayoutSchema,
  reconcilePayoutSchema,
  rejectFundingRequestSchema,
  salaryProfileSchema,
  updateBeneficiarySchema,
  updateSplitRuleSchema,
  updateWalletSchema,
  uuidParamSchema,
  verifyBeneficiaryPayoutSchema,
  verifyCustomerBankSchema,
  walletWithdrawSchema,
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
  requireCustomer,
  requireFinancialEligibility,
  requireResourceOwner,
  requireVerifiedEmail,
  resolveOptionalAuth,
  SESSION_COOKIE_NAME,
  setSessionCookie,
  verifyMutationOrigin,
  type AuthRequest,
} from './middleware/auth.ts';
import {
  bootstrapInitialAdministrator,
  getAdminCustomerDetail,
  getAdminOverviewMetrics,
  getAdminTestRunDetail,
  getAdminTransactionDetail,
  hasAnyAdministrator,
  isBootstrapSecretRequired,
  listAdminTestRuns,
  listAdminTransactions,
  listCustomersForAdmin,
} from './modules/admin/admin.service.ts';
import {
  AuthServiceError,
  changePasswordForAuthenticatedUser,
  checkCustomerAccountClosureEligibility,
  closeCustomerAccount,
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
  activateSplitRule,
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
  getSplitRuleDetailWithHistory,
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
  withdrawFromWalletToSalaryAccount,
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
  approveSandboxFundingRequest,
  createCustomerSandboxFundingRequest,
  listAdminSandboxFundingRequests,
  listCustomerSandboxFundingRequests,
  rejectSandboxFundingRequest,
  SandboxFundingRequestError,
} from './modules/salary-accounts/sandbox-funding-request.service.ts';
import {
  initiateBeneficiaryPayout,
  listAdminPayoutsOverview,
  listBanksForCustomer,
  listPayoutBanksForAdmin,
  PayoutServiceError,
  reconcileBeneficiaryPayout,
  verifyBeneficiaryForPayout,
  verifyCustomerBeneficiaryBankAccount,
} from './modules/payouts/payout.service.ts';
import {
  getAuthenticatedContextByProfileId,
  getNotificationPreferencesForUser,
  updateAdminOwnProfile,
  updateNotificationPreferencesForUser,
  updateOwnProfile,
} from './modules/users/users.service.ts';
import {
  buildMonthlySplitSummaryForCustomer,
  NotificationServiceError,
  runMonthlySplitSummariesForAdmin,
  sendMonthlySplitSummaryForCustomer,
} from './modules/notifications/notification.service.ts';
import { SchemaMigrationRequiredError } from './db/schema-capabilities.ts';
import type {
  AdminMetricsPeriod,
  AdminTestRunKind,
  AdminTransactionSourceChannel,
  CustomerDestinationType,
  LedgerEntryStatus,
  SandboxFundingRequestStatus,
} from './shared/types/domain.ts';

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
      ...(error.details ? { details: error.details } : {}),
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
      ...(error.details ? { details: error.details } : {}),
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
  if (error instanceof SandboxFundingRequestError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }
  if (error instanceof NotificationServiceError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }
  if (error instanceof SchemaMigrationRequiredError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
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
 * - Local / Node server (`server.ts`)
 * - Vercel Serverless Function (`api/index.mjs` -> `dist-api/index.cjs`)
 * - Supertest integration test suite (`tests/*`)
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
      const priorCookieToken =
        typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
          ? req.cookies[SESSION_COOKIE_NAME]
          : undefined;
      const result = await registerCustomer({
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
        email: parsed.data.email,
        password: parsed.data.password,
        origin: req.headers.origin,
        userAgent: req.headers['user-agent'],
        clientIp: extractClientIp(req),
      });

      if (priorCookieToken && priorCookieToken !== result.sessionToken) {
        await revokeSessionToken(priorCookieToken);
      }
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
      const priorCookieToken =
        typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
          ? req.cookies[SESSION_COOKIE_NAME]
          : undefined;
      const result = await loginWithEmailPassword({
        email: parsed.data.email,
        password: parsed.data.password,
        requireAdminPortal,
        userAgent: req.headers['user-agent'],
        clientIp: extractClientIp(req),
      });

      if (priorCookieToken && priorCookieToken !== result.sessionToken) {
        await revokeSessionToken(priorCookieToken);
      }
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
        requireAdminPortal ? 'admin' : 'customer',
      );
      const priorCookieToken =
        typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
          ? req.cookies[SESSION_COOKIE_NAME]
          : undefined;
      if (priorCookieToken) {
        await revokeSessionToken(priorCookieToken);
      }
      clearSessionCookie(res);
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
      const cookieToken =
        typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
          ? req.cookies[SESSION_COOKIE_NAME]
          : undefined;
      if (req.rawSessionToken) {
        await revokeSessionToken(req.rawSessionToken);
      }
      if (cookieToken && cookieToken !== req.rawSessionToken) {
        await revokeSessionToken(cookieToken);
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
          adminPortal: Boolean(parsed.data.adminPortal),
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
    '/api/v1/admin/forgot-password',
    async (req: AuthRequest, res: Response) => {
      const parsed = forgotPasswordSchema.safeParse({
        ...(req.body ?? {}),
        adminPortal: true,
      });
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
          adminPortal: true,
          origin: req.headers.origin,
          clientIp: extractClientIp(req),
        });
        res.status(200).json({
          ...result,
          message:
            'If an administrator account exists for that email address, a password reset link has been sent.',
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

  app.get(
    '/api/v1/profile/notifications',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const prefs = await getNotificationPreferencesForUser({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: prefs });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.patch(
    '/api/v1/profile/notifications',
    requireAuth,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = notificationPreferencesUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review your notification preferences.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const prefs = await updateNotificationPreferencesForUser(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: prefs });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // FR-24: Customer Monthly Split Summary (actual executed activity only + duplicate-send prevention)
  app.get(
    '/api/v1/notifications/monthly-summary',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const month =
        typeof req.query['month'] === 'string' && req.query['month'].trim()
          ? req.query['month'].trim()
          : undefined;
      try {
        const summary = await buildMonthlySplitSummaryForCustomer(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          { month },
        );
        res.status(200).json({ data: summary });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/notifications/monthly-summary/send',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `monthly-summary-send:${actor.profileId}`,
        10,
        15 * 60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many monthly summary email requests. Please wait before trying again.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      const month =
        typeof req.body?.month === 'string' && req.body.month.trim()
          ? req.body.month.trim()
          : undefined;

      try {
        const result = await sendMonthlySplitSummaryForCustomer(actor, {
          month,
        });
        res.status(200).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // FR-26: Authenticated customer password change (strictly customer portal; separate from admin)
  app.post(
    '/api/v1/profile/change-password',
    requireAuth,
    requireCustomer,
    async (req: AuthRequest, res: Response) => {
      const parsed = changePasswordSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review your password change fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const result = await changePasswordForAuthenticatedUser({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
          currentPassword: parsed.data.currentPassword,
          newPassword: parsed.data.newPassword,
          currentSessionToken: req.rawSessionToken,
        });
        res.status(200).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // FR-26: Safe customer account closure eligibility check & execution
  app.get(
    '/api/v1/profile/closure-check',
    requireAuth,
    requireCustomer,
    async (req: AuthRequest, res: Response) => {
      try {
        const check = await checkCustomerAccountClosureEligibility({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
        });
        res.status(200).json({ data: check });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/profile/close-account',
    requireAuth,
    requireCustomer,
    async (req: AuthRequest, res: Response) => {
      const parsed = closeCustomerAccountSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review your account closure confirmation fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const result = await closeCustomerAccount(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        clearSessionCookie(res);
        res.status(200).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/onboarding/profile-basics',
    requireAuth,
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = submitLivenessSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error:
            'Provide your verified Nigerian BVN or NIN confirmation and biometric verification data.',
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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

  // Customer Sandbox Funding Requests (Simulated Pay-In request queue)
  app.get(
    '/api/v1/sandbox-funding-requests',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await listCustomerSandboxFundingRequests({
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
    '/api/v1/sandbox-funding-requests',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = createSandboxFundingRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the sandbox funding request amount and reason.',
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
        `sandbox-funding-req-cust:${actor.profileId}`,
        20,
        15 * 60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many sandbox funding requests. Please wait before submitting another request.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      const amountMinor =
        parsed.data.amountMinor ??
        Math.round((parsed.data.amountNgn ?? 0) * 100);

      try {
        const created = await createCustomerSandboxFundingRequest(actor, {
          amountMinor,
          reason: parsed.data.reason,
        });
        res.status(201).json({ data: created });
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
    requireCustomer,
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
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const periodRaw =
        typeof req.query['period'] === 'string'
          ? req.query['period'].trim().toLowerCase()
          : undefined;
      const validPeriods = ['3m', '6m', '12m', 'custom'] as const;
      const period = validPeriods.includes(
        periodRaw as (typeof validPeriods)[number],
      )
        ? (periodRaw as (typeof validPeriods)[number])
        : undefined;
      const dateFrom =
        typeof req.query['dateFrom'] === 'string' && req.query['dateFrom'].trim()
          ? req.query['dateFrom'].trim()
          : undefined;
      const dateTo =
        typeof req.query['dateTo'] === 'string' && req.query['dateTo'].trim()
          ? req.query['dateTo'].trim()
          : undefined;

      try {
        const analytics = await getCustomerAnalytics(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          { period, dateFrom, dateTo },
        );
        res.status(200).json({ data: analytics });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/salary-profile',
    requireAuth,
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
      const statusRaw =
        typeof req.query['status'] === 'string'
          ? req.query['status'].trim().toLowerCase()
          : undefined;
      const validStatuses: LedgerEntryStatus[] = [
        'confirmed',
        'pending',
        'failed',
      ];
      const status = validStatuses.includes(statusRaw as LedgerEntryStatus)
        ? (statusRaw as LedgerEntryStatus)
        : undefined;
      const dateFrom =
        typeof req.query['dateFrom'] === 'string' && req.query['dateFrom'].trim()
          ? req.query['dateFrom'].trim()
          : undefined;
      const dateTo =
        typeof req.query['dateTo'] === 'string' && req.query['dateTo'].trim()
          ? req.query['dateTo'].trim()
          : undefined;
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
            status,
            dateFrom,
            dateTo,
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
    requireCustomer,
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
      const statusRaw =
        typeof req.query['status'] === 'string'
          ? req.query['status'].trim().toLowerCase()
          : undefined;
      const validStatuses: LedgerEntryStatus[] = [
        'confirmed',
        'pending',
        'failed',
      ];
      const status = validStatuses.includes(statusRaw as LedgerEntryStatus)
        ? (statusRaw as LedgerEntryStatus)
        : undefined;
      const dateFrom =
        typeof req.query['dateFrom'] === 'string' && req.query['dateFrom'].trim()
          ? req.query['dateFrom'].trim()
          : undefined;
      const dateTo =
        typeof req.query['dateTo'] === 'string' && req.query['dateTo'].trim()
          ? req.query['dateTo'].trim()
          : undefined;

      try {
        const csv = await exportTransactionsCsv(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          {
            destinationType,
            status,
            dateFrom,
            dateTo,
            search,
          },
        );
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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

  app.post(
    '/api/v1/wallets/:walletId/withdraw',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['walletId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid wallet UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const headerIdempotencyKey =
        typeof req.headers['idempotency-key'] === 'string' &&
        req.headers['idempotency-key'].trim().length > 0
          ? req.headers['idempotency-key'].trim()
          : undefined;
      const bodyWithKey =
        req.body && typeof req.body === 'object'
          ? {
              ...(req.body as Record<string, unknown>),
              ...((req.body as Record<string, unknown>)['idempotencyKey'] ===
                undefined && headerIdempotencyKey
                ? { idempotencyKey: headerIdempotencyKey }
                : {}),
            }
          : headerIdempotencyKey
            ? { idempotencyKey: headerIdempotencyKey }
            : {};

      const parsed = walletWithdrawSchema.safeParse(bodyWithKey);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the wallet withdrawal amount and narration.',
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
        `wallet-withdraw:${actor.profileId}`,
        20,
        60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error: 'Too many wallet withdrawal requests. Please wait a moment.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const result = await withdrawFromWalletToSalaryAccount(
          actor,
          idCheck.data,
          {
            amountNgn: parsed.data.amountNgn,
            amountMinor: parsed.data.amountMinor,
            narration: parsed.data.narration || undefined,
            idempotencyKey: parsed.data.idempotencyKey,
          },
        );
        res
          .status(result.idempotencyStatus === 'already_executed' ? 200 : 201)
          .json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.delete(
    '/api/v1/wallets/:walletId',
    requireAuth,
    requireCustomer,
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

  // Customer Bank Directory & Account Lookup (PRD v1.2 FR-12)
  app.get(
    '/api/v1/banks',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const result = await listBanksForCustomer({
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
    '/api/v1/beneficiaries/verify-bank',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const parsed = verifyCustomerBankSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Provide a valid Nigerian bank code and 10-digit account number.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const verification = await verifyCustomerBeneficiaryBankAccount(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          parsed.data,
        );
        res.status(200).json({ data: verification });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // Beneficiaries
  app.get(
    '/api/v1/beneficiaries',
    requireAuth,
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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

  // Split Rules (FR-06, FR-14, FR-15, FR-16, FR-17)
  app.get(
    '/api/v1/split-rules',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const statusRaw =
        typeof req.query['status'] === 'string'
          ? req.query['status'].trim().toLowerCase()
          : undefined;
      const status =
        statusRaw === 'draft' || statusRaw === 'active' || statusRaw === 'paused'
          ? statusRaw
          : undefined;
      const destRaw =
        typeof req.query['destinationType'] === 'string'
          ? req.query['destinationType'].trim().toLowerCase()
          : undefined;
      const destinationType =
        destRaw === 'wallet' || destRaw === 'beneficiary' ? destRaw : undefined;
      const methodRaw =
        typeof req.query['allocationMethod'] === 'string'
          ? req.query['allocationMethod'].trim().toLowerCase()
          : undefined;
      const allocationMethod =
        methodRaw === 'fixed' || methodRaw === 'percentage'
          ? methodRaw
          : undefined;
      const search =
        typeof req.query['search'] === 'string' ? req.query['search'] : undefined;

      try {
        const data = await listSplitRules(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          { status, destinationType, allocationMethod, search },
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/split-rules/:ruleId',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['ruleId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid split rule UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const parsedLimit =
        typeof req.query['limit'] === 'string'
          ? Number.parseInt(req.query['limit'], 10)
          : undefined;
      const parsedOffset =
        typeof req.query['offset'] === 'string'
          ? Number.parseInt(req.query['offset'], 10)
          : undefined;

      try {
        const data = await getSplitRuleDetailWithHistory(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          idCheck.data,
          {
            limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
            offset: Number.isFinite(parsedOffset) ? parsedOffset : undefined,
          },
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/split-rules/:ruleId/history',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['ruleId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid split rule UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const parsedLimit =
        typeof req.query['limit'] === 'string'
          ? Number.parseInt(req.query['limit'], 10)
          : undefined;
      const parsedOffset =
        typeof req.query['offset'] === 'string'
          ? Number.parseInt(req.query['offset'], 10)
          : undefined;

      try {
        const data = await getSplitRuleDetailWithHistory(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          idCheck.data,
          {
            limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
            offset: Number.isFinite(parsedOffset) ? parsedOffset : undefined,
          },
        );
        res.status(200).json({
          data: data.history,
          pagination: data.pagination,
          rule: data.rule,
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/split-rules',
    requireAuth,
    requireCustomer,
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

  app.post(
    '/api/v1/split-rules/:ruleId/activate',
    requireAuth,
    requireCustomer,
    requireVerifiedEmail,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['ruleId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid split rule UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const parsed = activateSplitRuleSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error:
            'Please review your split rule and explicitly confirm activation.',
          code: 'ACTIVATION_CONFIRMATION_REQUIRED',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const data = await activateSplitRule(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          idCheck.data,
          parsed.data,
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.patch(
    '/api/v1/split-rules/:ruleId',
    requireAuth,
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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
    requireCustomer,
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

        const priorCookieToken =
          typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
            ? req.cookies[SESSION_COOKIE_NAME]
            : undefined;
        const loginResult = await loginWithEmailPassword({
          email: parsed.data.email,
          password: parsed.data.password,
          requireAdminPortal: true,
          userAgent: req.headers['user-agent'],
          clientIp: extractClientIp(req),
        });

        if (priorCookieToken && priorCookieToken !== loginResult.sessionToken) {
          await revokeSessionToken(priorCookieToken);
        }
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

  app.patch(
    '/api/v1/admin/profile',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const parsed = adminProfileUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the administrator profile fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const updated = await updateAdminOwnProfile(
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
    '/api/v1/admin/change-password',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const parsed = changePasswordSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review your password change fields.',
          code: 'VALIDATION_ERROR',
          fieldErrors: extractFieldErrors(parsed.error),
        });
        return;
      }

      try {
        const result = await changePasswordForAuthenticatedUser({
          profileId: req.authContext!.profile.id,
          role: req.authContext!.role,
          currentPassword: parsed.data.currentPassword,
          newPassword: parsed.data.newPassword,
          currentSessionToken: req.rawSessionToken,
        });
        res.status(200).json({ data: result });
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

  // FR-29: Period-bounded database-backed Admin Overview metrics
  app.get(
    '/api/v1/admin/overview-metrics',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const periodRaw =
        typeof req.query['period'] === 'string'
          ? req.query['period'].trim().toLowerCase()
          : '30d';
      const validPeriods: AdminMetricsPeriod[] = ['7d', '30d', '90d', 'all'];
      if (!validPeriods.includes(periodRaw as AdminMetricsPeriod)) {
        res.status(400).json({
          error: 'Invalid period filter. Expected 7d, 30d, 90d, or all.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      try {
        const data = await getAdminOverviewMetrics(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          { period: periodRaw as AdminMetricsPeriod },
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // FR-31: Platform-wide read-only Admin Transactions explorer & audit detail
  app.get(
    '/api/v1/admin/transactions',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const search =
        typeof req.query['search'] === 'string' ? req.query['search'] : undefined;
      const profileIdRaw =
        typeof req.query['profileId'] === 'string' && req.query['profileId'].trim()
          ? req.query['profileId'].trim()
          : undefined;
      if (profileIdRaw && !uuidParamSchema.safeParse(profileIdRaw).success) {
        res.status(400).json({
          error: 'Provide a valid customer profile UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const category =
        typeof req.query['category'] === 'string' && req.query['category'].trim()
          ? req.query['category'].trim()
          : undefined;

      const statusRaw =
        typeof req.query['status'] === 'string' && req.query['status'].trim()
          ? req.query['status'].trim().toLowerCase()
          : undefined;
      const validStatuses: LedgerEntryStatus[] = ['confirmed', 'pending', 'failed'];
      if (statusRaw && !validStatuses.includes(statusRaw as LedgerEntryStatus)) {
        res.status(400).json({
          error: 'Invalid status filter. Expected confirmed, pending, or failed.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const sourceRaw =
        typeof req.query['sourceChannel'] === 'string' &&
        req.query['sourceChannel'].trim()
          ? req.query['sourceChannel'].trim().toLowerCase()
          : undefined;
      const validSources: AdminTransactionSourceChannel[] = [
        'provider',
        'sandbox_simulated',
        'internal',
      ];
      if (
        sourceRaw &&
        !validSources.includes(sourceRaw as AdminTransactionSourceChannel)
      ) {
        res.status(400).json({
          error:
            'Invalid sourceChannel filter. Expected provider, sandbox_simulated, or internal.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const dateFrom =
        typeof req.query['dateFrom'] === 'string' && req.query['dateFrom'].trim()
          ? req.query['dateFrom'].trim()
          : undefined;
      const dateTo =
        typeof req.query['dateTo'] === 'string' && req.query['dateTo'].trim()
          ? req.query['dateTo'].trim()
          : undefined;

      const pageRaw = Number(req.query['page'] ?? 1);
      const pageSizeRaw = Number(req.query['pageSize'] ?? 20);
      const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : 1;
      const pageSize =
        Number.isFinite(pageSizeRaw) && pageSizeRaw >= 1
          ? Math.min(100, Math.floor(pageSizeRaw))
          : 20;

      try {
        const data = await listAdminTransactions(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          {
            search,
            profileId: profileIdRaw,
            category,
            status: statusRaw as LedgerEntryStatus | undefined,
            sourceChannel: sourceRaw as AdminTransactionSourceChannel | undefined,
            dateFrom,
            dateTo,
            page,
            pageSize,
          },
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/admin/transactions/:transactionId',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['transactionId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid transaction UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      try {
        const detail = await getAdminTransactionDetail(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          idCheck.data,
        );
        if (!detail) {
          res.status(404).json({ error: 'Transaction record not found.' });
          return;
        }
        res.status(200).json({ data: detail });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // FR-32: Sandbox Test Runs & Activity History + eligible-customer simulator context
  app.get(
    '/api/v1/admin/test-runs',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const kindRaw =
        typeof req.query['kind'] === 'string' && req.query['kind'].trim()
          ? req.query['kind'].trim().toLowerCase()
          : undefined;
      const validKinds: AdminTestRunKind[] = [
        'simulated_pay_in',
        'funding_request',
        'sandbox_payout',
      ];
      if (kindRaw && !validKinds.includes(kindRaw as AdminTestRunKind)) {
        res.status(400).json({
          error:
            'Invalid kind filter. Expected simulated_pay_in, funding_request, or sandbox_payout.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const profileIdRaw =
        typeof req.query['profileId'] === 'string' && req.query['profileId'].trim()
          ? req.query['profileId'].trim()
          : undefined;
      if (profileIdRaw && !uuidParamSchema.safeParse(profileIdRaw).success) {
        res.status(400).json({
          error: 'Provide a valid customer profile UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const search =
        typeof req.query['search'] === 'string' && req.query['search'].trim()
          ? req.query['search'].trim()
          : undefined;

      try {
        const data = await listAdminTestRuns(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          {
            kind: kindRaw as AdminTestRunKind | undefined,
            profileId: profileIdRaw,
            search,
          },
        );
        res.status(200).json({ data });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.get(
    '/api/v1/admin/test-runs/:runId',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const runId = String(req.params['runId'] ?? '').trim();
      if (!runId) {
        res.status(400).json({
          error: 'Provide a valid test run identifier.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      try {
        const detail = await getAdminTestRunDetail(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          runId,
        );
        if (!detail) {
          res.status(404).json({ error: 'Sandbox test run not found.' });
          return;
        }
        res.status(200).json({ data: detail });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  // FR-24: Admin trigger for Monthly Split Summary batch/single delivery (respects preferences & deduplication)
  app.post(
    '/api/v1/admin/notifications/monthly-summary/run',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const actor = {
        profileId: req.authContext!.profile.id,
        role: req.authContext!.role,
      };
      const rate = await consumeDbRateLimit(
        `admin-monthly-summary-run:${actor.profileId}`,
        10,
        15 * 60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many monthly summary batch requests. Please wait before running again.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      const month =
        typeof req.body?.month === 'string' && req.body.month.trim()
          ? req.body.month.trim()
          : undefined;
      const profileId =
        typeof req.body?.profileId === 'string' && req.body.profileId.trim()
          ? req.body.profileId.trim()
          : undefined;
      if (profileId && !uuidParamSchema.safeParse(profileId).success) {
        res.status(400).json({
          error: 'Provide a valid customer profile UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      try {
        const data = await runMonthlySplitSummariesForAdmin(actor, {
          month,
          profileId,
        });
        res.status(200).json({ data });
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

  // Admin Sandbox Funding Requests Review Queue
  app.get(
    '/api/v1/admin/funding-requests',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const statusRaw =
        typeof req.query['status'] === 'string'
          ? req.query['status'].trim().toLowerCase()
          : undefined;
      const validStatuses: SandboxFundingRequestStatus[] = [
        'pending',
        'approved',
        'rejected',
        'credited',
      ];
      if (
        statusRaw &&
        !validStatuses.includes(statusRaw as SandboxFundingRequestStatus)
      ) {
        res.status(400).json({
          error:
            'Invalid status filter. Expected pending, approved, rejected, or credited.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      try {
        const overview = await listAdminSandboxFundingRequests(
          {
            profileId: req.authContext!.profile.id,
            role: req.authContext!.role,
          },
          statusRaw
            ? { status: statusRaw as SandboxFundingRequestStatus }
            : undefined,
        );
        res.status(200).json({ data: overview });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/admin/funding-requests/:requestId/approve',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['requestId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid funding request UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const parsed = approveFundingRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error:
            'Approval requests do not accept client-supplied amount or account overrides.',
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
        `admin-funding-approve:${actor.profileId}`,
        30,
        15 * 60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many approval requests. Please wait before reviewing another funding request.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const result = await approveSandboxFundingRequest(actor, idCheck.data);
        res.status(200).json({ data: result });
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  app.post(
    '/api/v1/admin/funding-requests/:requestId/reject',
    requireAuth,
    requireAdmin,
    async (req: AuthRequest, res: Response) => {
      const idCheck = uuidParamSchema.safeParse(
        String(req.params['requestId'] ?? ''),
      );
      if (!idCheck.success) {
        res.status(400).json({
          error: 'Provide a valid funding request UUID.',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const parsed = rejectFundingRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Please review the optional rejection reason.',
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
        `admin-funding-reject:${actor.profileId}`,
        30,
        15 * 60_000,
      );
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
          error:
            'Too many rejection requests. Please wait before reviewing another funding request.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      try {
        const updated = await rejectSandboxFundingRequest(actor, idCheck.data, {
          rejectionReason: parsed.data.rejectionReason || undefined,
        });
        res.status(200).json({ data: updated });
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
