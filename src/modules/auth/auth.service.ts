import crypto from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { withSystemAuthDbContext, type PaySplitDbTx } from '../../db/index.ts';
import {
  authCredentials,
  authSessions,
  authTokens,
  kycVerifications,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  userRoles,
} from '../../db/schema.ts';
import {
  generateSecureToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../../lib/security/crypto.ts';
import { isAdminRole } from '../../lib/security/access-control.ts';
import { consumeDbRateLimit } from '../../lib/security/rate-limit.ts';
import type { AuthenticatedContextDTO } from '../../shared/types/domain.ts';
import { getAuthenticatedContextByProfileId } from '../users/users.service.ts';
import { emailAdapter } from './email.adapter.ts';

const SESSION_DURATION_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const EMAIL_VERIFY_TOKEN_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours
const PASSWORD_RESET_TOKEN_TTL_MS = 1000 * 60 * 60; // 1 hour
const RESEND_WINDOW_MS = 1000 * 60 * 15; // 15 minutes
const RESEND_MAX_ATTEMPTS = 3;
const LOGIN_IP_WINDOW_MS = 1000 * 60 * 15;
const LOGIN_IP_MAX_ATTEMPTS = 25;
const LOGIN_EMAIL_MAX_ATTEMPTS = 10;

export class AuthServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'AuthServiceError';
  }
}

function getAppBaseUrl(fallbackOrigin?: string): string {
  const configured = process.env['APP_URL'];
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  if (fallbackOrigin && /^https?:\/\//i.test(fallbackOrigin)) {
    return fallbackOrigin.replace(/\/+$/, '');
  }
  return 'http://localhost:3000';
}

async function createSessionInTx(
  tx: PaySplitDbTx,
  profileId: string,
  userAgent?: string,
): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = generateSecureToken(32);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);

  await tx.insert(authSessions).values({
    profileId,
    tokenHash,
    expiresAt,
    userAgent: userAgent ? userAgent.slice(0, 255) : null,
  });

  return { rawToken, expiresAt };
}

async function issueAuthTokenInTx(
  tx: PaySplitDbTx,
  profileId: string,
  type: 'email_verification' | 'password_reset',
  ttlMs: number,
): Promise<string> {
  const rawToken = generateSecureToken(32);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMs);

  // Invalidate previous unconsumed tokens of the same type for this profile
  await tx
    .update(authTokens)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(authTokens.profileId, profileId),
        eq(authTokens.type, type),
        isNull(authTokens.consumedAt),
      ),
    );

  await tx.insert(authTokens).values({
    profileId,
    type,
    tokenHash,
    expiresAt,
  });

  return rawToken;
}

export async function registerCustomer(input: {
  firstName: string;
  lastName: string;
  email: string;
  password: string;
  origin?: string;
  userAgent?: string;
  clientIp?: string;
}): Promise<{
  context: AuthenticatedContextDTO;
  sessionToken: string;
  previewVerificationPath?: string;
}> {
  const normalizedEmail = input.email.trim().toLowerCase();

  if (input.clientIp) {
    const ipLimit = await consumeDbRateLimit(
      `register-ip:${input.clientIp}`,
      15,
      1000 * 60 * 15,
    );
    if (!ipLimit.allowed) {
      throw new AuthServiceError(
        `Too many registration attempts. Please try again in ${Math.ceil(ipLimit.retryAfterSeconds / 60)} minute(s).`,
        429,
        'RATE_LIMITED',
      );
    }
  }

  try {
    const passwordHash = await hashPassword(input.password);
    const authUserId = `local_${crypto.randomUUID()}`;

    const { createdProfileId, verificationToken, sessionToken } =
      await withSystemAuthDbContext(async (tx) => {
        const existing = await tx
          .select({ id: profiles.id })
          .from(profiles)
          .where(eq(profiles.email, normalizedEmail))
          .limit(1);

        if (existing.length > 0) {
          throw new AuthServiceError(
            'An account with this email address already exists. Sign in or reset your password instead.',
            409,
            'EMAIL_ALREADY_REGISTERED',
          );
        }

        const [createdProfile] = await tx
          .insert(profiles)
          .values({
            authUserId,
            email: normalizedEmail,
            firstName: input.firstName.trim(),
            lastName: input.lastName.trim(),
            accountStatus: 'pending_verification',
          })
          .returning({ id: profiles.id });

        await tx.insert(authCredentials).values({
          profileId: createdProfile.id,
          passwordHash,
        });

        // Ordinary registration ALWAYS assigns customer role — never writable from client
        await tx.insert(userRoles).values({
          profileId: createdProfile.id,
          role: 'customer',
        });

        await tx.insert(onboardingProgress).values({
          profileId: createdProfile.id,
          currentStep: 'email_verification',
          emailVerified: false,
          profileBasicsCompleted: false,
          profileBasicsSkipped: false,
          kycIdentityCompleted: false,
          kycLivenessCompleted: false,
        });

        await tx.insert(kycVerifications).values({
          profileId: createdProfile.id,
          status: 'not_started',
          tier: 'tier_0',
        });

        await tx.insert(salaryCollectionAccounts).values({
          profileId: createdProfile.id,
          status: 'not_provisioned',
          currency: 'NGN',
        });

        const token = await issueAuthTokenInTx(
          tx,
          createdProfile.id,
          'email_verification',
          EMAIL_VERIFY_TOKEN_TTL_MS,
        );
        const session = await createSessionInTx(
          tx,
          createdProfile.id,
          input.userAgent,
        );

        return {
          createdProfileId: createdProfile.id,
          verificationToken: token,
          sessionToken: session.rawToken,
        };
      });

    const verifyPath = `/verify-email?token=${encodeURIComponent(verificationToken)}`;
    const verifyUrl = `${getAppBaseUrl(input.origin)}${verifyPath}`;

    const delivery = await emailAdapter.send({
      to: normalizedEmail,
      subject: 'Verify your PaySplit email address',
      text: `Welcome to PaySplit. Verify your email to continue onboarding: ${verifyUrl}`,
      actionUrl: verifyUrl,
      kind: 'email_verification',
    });

    const context = await getAuthenticatedContextByProfileId(createdProfileId);
    if (!context) {
      throw new Error('Failed to load newly created account.');
    }

    return {
      context,
      sessionToken,
      ...(delivery.mode === 'preview' && process.env['NODE_ENV'] !== 'production'
        ? { previewVerificationPath: verifyPath }
        : {}),
    };
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error('Customer registration failed:', error);
    throw new Error('Registration could not be completed. Please try again.', {
      cause: error,
    });
  }
}

export async function loginWithEmailPassword(input: {
  email: string;
  password: string;
  requireAdminPortal?: boolean;
  userAgent?: string;
  clientIp?: string;
}): Promise<{
  context: AuthenticatedContextDTO;
  sessionToken: string;
}> {
  const normalizedEmail = input.email.trim().toLowerCase();

  // Distributed PostgreSQL-backed rate limiting (survives serverless scaling)
  if (input.clientIp) {
    const ipLimit = await consumeDbRateLimit(
      `login-ip:${input.clientIp}`,
      LOGIN_IP_MAX_ATTEMPTS,
      LOGIN_IP_WINDOW_MS,
    );
    if (!ipLimit.allowed) {
      throw new AuthServiceError(
        `Too many sign-in attempts from this network. Please wait ${Math.ceil(ipLimit.retryAfterSeconds / 60)} minute(s).`,
        429,
        'RATE_LIMITED',
      );
    }
  }

  const emailLimit = await consumeDbRateLimit(
    `login-email:${normalizedEmail}`,
    LOGIN_EMAIL_MAX_ATTEMPTS,
    LOGIN_IP_WINDOW_MS,
  );
  if (!emailLimit.allowed) {
    throw new AuthServiceError(
      `Too many sign-in attempts for this account. Please try again in ${Math.ceil(emailLimit.retryAfterSeconds / 60)} minute(s).`,
      429,
      'RATE_LIMITED',
    );
  }

  try {
    const { profileId, sessionToken } = await withSystemAuthDbContext(
      async (tx) => {
        const [profile] = await tx
          .select()
          .from(profiles)
          .where(eq(profiles.email, normalizedEmail))
          .limit(1);

        if (!profile) {
          throw new AuthServiceError(
            'Invalid email or password.',
            401,
            'INVALID_CREDENTIALS',
          );
        }

        const [credential] = await tx
          .select()
          .from(authCredentials)
          .where(eq(authCredentials.profileId, profile.id))
          .limit(1);

        if (!credential) {
          throw new AuthServiceError(
            'Invalid email or password.',
            401,
            'INVALID_CREDENTIALS',
          );
        }

        if (credential.lockedUntil && credential.lockedUntil > new Date()) {
          throw new AuthServiceError(
            'Too many failed sign-in attempts. Please wait a few minutes or reset your password.',
            429,
            'ACCOUNT_TEMPORARILY_LOCKED',
          );
        }

        const valid = await verifyPassword(
          input.password,
          credential.passwordHash,
        );
        if (!valid) {
          const nextAttempts = credential.failedAttempts + 1;
          const shouldLock = nextAttempts >= 5;
          await tx
            .update(authCredentials)
            .set({
              failedAttempts: nextAttempts,
              lockedUntil: shouldLock
                ? new Date(Date.now() + 1000 * 60 * 10)
                : null,
            })
            .where(eq(authCredentials.id, credential.id));

          throw new AuthServiceError(
            'Invalid email or password.',
            401,
            'INVALID_CREDENTIALS',
          );
        }

        if (profile.accountStatus === 'suspended') {
          throw new AuthServiceError(
            'This account is suspended. Contact PaySplit support for assistance.',
            403,
            'ACCOUNT_SUSPENDED',
          );
        }

        await tx
          .update(authCredentials)
          .set({ failedAttempts: 0, lockedUntil: null })
          .where(eq(authCredentials.id, credential.id));

        const [roleRow] = await tx
          .select({ role: userRoles.role })
          .from(userRoles)
          .where(eq(userRoles.profileId, profile.id))
          .limit(1);

        const role = roleRow?.role ?? 'customer';
        if (input.requireAdminPortal && !isAdminRole(role)) {
          throw new AuthServiceError(
            'Administrator privileges are required to access this console.',
            403,
            'ADMIN_ACCESS_REQUIRED',
          );
        }

        const session = await createSessionInTx(
          tx,
          profile.id,
          input.userAgent,
        );
        return { profileId: profile.id, sessionToken: session.rawToken };
      },
    );

    const context = await getAuthenticatedContextByProfileId(profileId);
    if (!context) {
      throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
    }

    return { context, sessionToken };
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error('Login failed:', error);
    throw new Error('Unable to sign in right now. Please try again.', {
      cause: error,
    });
  }
}

/**
 * Pure policy check for safe Firebase Google identity linking.
 * Prevents an unverified external identity or a mismatched Firebase UID from
 * silently taking over an existing PaySplit profile.
 */
export function evaluateGoogleAccountLinking(params: {
  existingAuthUserId: string | null;
  incomingFirebaseUid: string;
  incomingEmailVerified: boolean;
  existingEmailVerified: boolean;
}): { allowed: true } | { allowed: false; code: string; reason: string } {
  if (!params.existingAuthUserId) {
    return { allowed: true };
  }

  // Exact match: returning Google user
  if (params.existingAuthUserId === params.incomingFirebaseUid) {
    return { allowed: true };
  }

  // Never allow an unverified Google token to link onto any existing PaySplit account
  if (!params.incomingEmailVerified) {
    return {
      allowed: false,
      code: 'UNVERIFIED_EXTERNAL_IDENTITY',
      reason:
        'Google account email must be verified before linking to an existing PaySplit account.',
    };
  }

  // Block overwriting a profile that is already bound to a DIFFERENT Firebase UID
  const isLocalCreated =
    params.existingAuthUserId.startsWith('local_') ||
    params.existingAuthUserId.startsWith('admin_');

  if (!isLocalCreated) {
    return {
      allowed: false,
      code: 'ACCOUNT_IDENTITY_CONFLICT',
      reason:
        'This email is already linked to a different federated sign-in identity.',
    };
  }

  // Block pre-hijacking an unverified local email/password registration via external OAuth
  if (!params.existingEmailVerified) {
    return {
      allowed: false,
      code: 'LOCAL_ACCOUNT_UNVERIFIED',
      reason:
        'Verify your existing email/password registration first before linking Google Sign-In.',
    };
  }

  return { allowed: true };
}

/**
 * Atomic upsert & session hydration for Firebase Auth (Google Sign-In) users.
 * Enforces verified-email linking safeguards and prevents identity hijacking.
 *
 * Security invariant:
 * - Google/Firebase authentication NEVER grants `admin` or `super_admin` privileges.
 * - `ADMIN_EMAIL` is never used here as an independent privilege-granting mechanism.
 * - When `requireAdminPortal` is true, only an existing profile that already holds an
 *   authorized administrator role (`admin` or `super_admin`) may authenticate; no new
 *   profile is created or linked for unauthorized callers.
 */
export async function syncFirebaseUserAndHydrate(
  decodedToken: DecodedIdToken,
  requireAdminPortal = false,
): Promise<AuthenticatedContextDTO> {
  const uid = decodedToken.uid;
  const email = (decodedToken.email ?? '').trim().toLowerCase();
  if (!email) {
    throw new AuthServiceError(
      'Your Google account did not provide an email address.',
      400,
      'MISSING_EMAIL',
    );
  }

  const displayName = (decodedToken.name ?? '').trim();
  const [rawFirst, ...rest] = displayName.split(/\s+/).filter(Boolean);
  const firstName = rawFirst || email.split('@')[0] || 'PaySplit';
  const lastName = rest.join(' ') || 'User';
  const emailVerified = Boolean(decodedToken.email_verified);
  const now = new Date();

  try {
    const profileId = await withSystemAuthDbContext(async (tx) => {
      const [existingByEmail] = await tx
        .select()
        .from(profiles)
        .where(eq(profiles.email, email))
        .limit(1);

      // Admin portal Google sign-in requires an already-bootstrapped administrator account
      // before any profile creation, linking, or mutation can occur.
      if (requireAdminPortal) {
        if (!existingByEmail) {
          throw new AuthServiceError(
            'Administrator privileges are required to access this console.',
            403,
            'ADMIN_ACCESS_REQUIRED',
          );
        }

        const [existingAdminRole] = await tx
          .select()
          .from(userRoles)
          .where(eq(userRoles.profileId, existingByEmail.id))
          .limit(1);

        if (!existingAdminRole || !isAdminRole(existingAdminRole.role)) {
          throw new AuthServiceError(
            'Administrator privileges are required to access this console.',
            403,
            'ADMIN_ACCESS_REQUIRED',
          );
        }
      }

      let resolvedProfileId: string;

      if (existingByEmail) {
        const linkCheck = evaluateGoogleAccountLinking({
          existingAuthUserId: existingByEmail.authUserId,
          incomingFirebaseUid: uid,
          incomingEmailVerified: emailVerified,
          existingEmailVerified: Boolean(existingByEmail.emailVerifiedAt),
        });

        if (!linkCheck.allowed) {
          throw new AuthServiceError(linkCheck.reason, 409, linkCheck.code);
        }

        resolvedProfileId = existingByEmail.id;
        await tx
          .update(profiles)
          .set({
            authUserId: uid,
            emailVerifiedAt:
              existingByEmail.emailVerifiedAt ?? (emailVerified ? now : null),
            accountStatus:
              existingByEmail.accountStatus === 'pending_verification' &&
              emailVerified
                ? 'active'
                : existingByEmail.accountStatus,
            updatedAt: now,
          })
          .where(eq(profiles.id, existingByEmail.id));
      } else {
        const [upserted] = await tx
          .insert(profiles)
          .values({
            authUserId: uid,
            email,
            firstName,
            lastName,
            emailVerifiedAt: emailVerified ? now : null,
            accountStatus: emailVerified ? 'active' : 'pending_verification',
          })
          .onConflictDoUpdate({
            target: profiles.authUserId,
            set: {
              email,
              updatedAt: now,
            },
          })
          .returning({ id: profiles.id });

        resolvedProfileId = upserted.id;
      }

      const [existingRole] = await tx
        .select()
        .from(userRoles)
        .where(eq(userRoles.profileId, resolvedProfileId))
        .limit(1);

      // New profiles created via Google/Firebase sign-in are ALWAYS assigned the 'customer' role.
      // Existing authorized administrator roles are preserved untouched.
      if (!existingRole) {
        await tx
          .insert(userRoles)
          .values({
            profileId: resolvedProfileId,
            role: 'customer',
          })
          .onConflictDoNothing();
      }

      await tx
        .insert(onboardingProgress)
        .values({
          profileId: resolvedProfileId,
          currentStep: emailVerified ? 'profile_basics' : 'email_verification',
          emailVerified,
        })
        .onConflictDoNothing();

      if (emailVerified) {
        await tx
          .update(onboardingProgress)
          .set({
            emailVerified: true,
            currentStep: sql`CASE WHEN ${onboardingProgress.currentStep} = 'email_verification' THEN 'profile_basics'::onboarding_step ELSE ${onboardingProgress.currentStep} END`,
            updatedAt: now,
          })
          .where(eq(onboardingProgress.profileId, resolvedProfileId));
      }

      await tx
        .insert(kycVerifications)
        .values({
          profileId: resolvedProfileId,
          status: 'not_started',
          tier: 'tier_0',
        })
        .onConflictDoNothing();

      await tx
        .insert(salaryCollectionAccounts)
        .values({
          profileId: resolvedProfileId,
          status: 'not_provisioned',
          currency: 'NGN',
        })
        .onConflictDoNothing();

      return resolvedProfileId;
    });

    const context = await getAuthenticatedContextByProfileId(profileId);
    if (!context) {
      throw new Error('Failed to hydrate user account.');
    }

    if (requireAdminPortal && !isAdminRole(context.role)) {
      throw new AuthServiceError(
        'Administrator privileges are required to access this console.',
        403,
        'ADMIN_ACCESS_REQUIRED',
      );
    }

    return context;
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error(
      'Firebase user sync failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );
    throw new Error('Unable to complete sign-in. Please try again.', {
      cause: error,
    });
  }
}

export async function verifyEmailWithToken(rawToken: string): Promise<{
  status: 'verified' | 'already_verified';
  context: AuthenticatedContextDTO;
}> {
  const tokenHash = hashToken(rawToken.trim());
  const now = new Date();

  try {
    const result = await withSystemAuthDbContext(async (tx) => {
      const [tokenRow] = await tx
        .select()
        .from(authTokens)
        .where(
          and(
            eq(authTokens.tokenHash, tokenHash),
            eq(authTokens.type, 'email_verification'),
          ),
        )
        .limit(1);

      if (!tokenRow) {
        throw new AuthServiceError(
          'This verification link is invalid. Please request a new verification email.',
          400,
          'TOKEN_INVALID',
        );
      }

      if (tokenRow.consumedAt) {
        const [profile] = await tx
          .select({ emailVerifiedAt: profiles.emailVerifiedAt })
          .from(profiles)
          .where(eq(profiles.id, tokenRow.profileId))
          .limit(1);

        if (profile?.emailVerifiedAt) {
          return {
            status: 'already_verified' as const,
            profileId: tokenRow.profileId,
          };
        }
        throw new AuthServiceError(
          'This verification link has already been used. Please request a new verification email.',
          400,
          'TOKEN_USED',
        );
      }

      if (tokenRow.expiresAt <= now) {
        throw new AuthServiceError(
          'This verification link has expired. Request a fresh verification link below.',
          410,
          'TOKEN_EXPIRED',
        );
      }

      await tx
        .update(authTokens)
        .set({ consumedAt: now })
        .where(eq(authTokens.id, tokenRow.id));

      await tx
        .update(profiles)
        .set({
          emailVerifiedAt: now,
          accountStatus: 'active',
          updatedAt: now,
        })
        .where(eq(profiles.id, tokenRow.profileId));

      await tx
        .update(onboardingProgress)
        .set({
          emailVerified: true,
          currentStep: sql`CASE WHEN ${onboardingProgress.currentStep} = 'email_verification' THEN 'profile_basics'::onboarding_step ELSE ${onboardingProgress.currentStep} END`,
          updatedAt: now,
        })
        .where(eq(onboardingProgress.profileId, tokenRow.profileId));

      return { status: 'verified' as const, profileId: tokenRow.profileId };
    });

    const context = await getAuthenticatedContextByProfileId(result.profileId);
    if (!context) {
      throw new Error('Verified account could not be loaded.');
    }

    return { status: result.status, context };
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error('Email verification failed:', error);
    throw new Error('Could not verify your email right now. Please try again.', {
      cause: error,
    });
  }
}

export async function resendVerificationEmail(input: {
  email: string;
  authenticatedProfileId?: string;
  origin?: string;
}): Promise<{
  sent: boolean;
  previewVerificationPath?: string;
}> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const limitResult = await consumeDbRateLimit(
    `resend-verification:${normalizedEmail}`,
    RESEND_MAX_ATTEMPTS,
    RESEND_WINDOW_MS,
  );

  if (!limitResult.allowed) {
    throw new AuthServiceError(
      `Too many verification requests. Please try again in ${Math.ceil(limitResult.retryAfterSeconds / 60)} minute(s).`,
      429,
      'RATE_LIMITED',
    );
  }

  try {
    const issued = await withSystemAuthDbContext(async (tx) => {
      const [profile] = await tx
        .select()
        .from(profiles)
        .where(eq(profiles.email, normalizedEmail))
        .limit(1);

      if (!profile || profile.emailVerifiedAt) {
        return null;
      }

      const token = await issueAuthTokenInTx(
        tx,
        profile.id,
        'email_verification',
        EMAIL_VERIFY_TOKEN_TTL_MS,
      );

      return { profileId: profile.id, token };
    });

    if (!issued) {
      return { sent: true };
    }

    const verifyPath = `/verify-email?token=${encodeURIComponent(issued.token)}`;
    const verifyUrl = `${getAppBaseUrl(input.origin)}${verifyPath}`;

    const delivery = await emailAdapter.send({
      to: normalizedEmail,
      subject: 'Verify your PaySplit email address',
      text: `Verify your PaySplit account email using this link: ${verifyUrl}`,
      actionUrl: verifyUrl,
      kind: 'email_verification',
    });

    const isOwner = input.authenticatedProfileId === issued.profileId;
    return {
      sent: true,
      ...(isOwner &&
      delivery.mode === 'preview' &&
      process.env['NODE_ENV'] !== 'production'
        ? { previewVerificationPath: verifyPath }
        : {}),
    };
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error('Resend verification failed:', error);
    throw new Error('Could not resend verification email. Please try again.', {
      cause: error,
    });
  }
}

export async function requestPasswordReset(input: {
  email: string;
  origin?: string;
  clientIp?: string;
}): Promise<{ sent: true }> {
  const normalizedEmail = input.email.trim().toLowerCase();

  if (input.clientIp) {
    const ipLimit = await consumeDbRateLimit(
      `forgot-password-ip:${input.clientIp}`,
      10,
      1000 * 60 * 15,
    );
    if (!ipLimit.allowed) {
      throw new AuthServiceError(
        `Too many password reset requests. Please try again in ${Math.ceil(ipLimit.retryAfterSeconds / 60)} minute(s).`,
        429,
        'RATE_LIMITED',
      );
    }
  }

  const limitResult = await consumeDbRateLimit(
    `forgot-password:${normalizedEmail}`,
    3,
    1000 * 60 * 15,
  );

  if (!limitResult.allowed) {
    throw new AuthServiceError(
      `Too many password reset requests. Please try again in ${Math.ceil(limitResult.retryAfterSeconds / 60)} minute(s).`,
      429,
      'RATE_LIMITED',
    );
  }

  try {
    const token = await withSystemAuthDbContext(async (tx) => {
      const [profile] = await tx
        .select({ id: profiles.id })
        .from(profiles)
        .where(eq(profiles.email, normalizedEmail))
        .limit(1);

      if (!profile) {
        return null;
      }

      return issueAuthTokenInTx(
        tx,
        profile.id,
        'password_reset',
        PASSWORD_RESET_TOKEN_TTL_MS,
      );
    });

    if (token) {
      const resetPath = `/reset-password?token=${encodeURIComponent(token)}`;
      const resetUrl = `${getAppBaseUrl(input.origin)}${resetPath}`;

      await emailAdapter.send({
        to: normalizedEmail,
        subject: 'Reset your PaySplit password',
        text: `Reset your PaySplit password using this one-time link (expires in 1 hour): ${resetUrl}`,
        actionUrl: resetUrl,
        kind: 'password_reset',
      });
    }

    return { sent: true };
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error('Password reset request failed:', error);
    throw new Error(
      'Unable to process password reset request right now. Please try again.',
      { cause: error },
    );
  }
}

export async function resetPasswordWithToken(input: {
  token: string;
  newPassword: string;
}): Promise<{ reset: true }> {
  const tokenHash = hashToken(input.token.trim());
  const now = new Date();

  try {
    const newHash = await hashPassword(input.newPassword);

    await withSystemAuthDbContext(async (tx) => {
      const [tokenRow] = await tx
        .select()
        .from(authTokens)
        .where(
          and(
            eq(authTokens.tokenHash, tokenHash),
            eq(authTokens.type, 'password_reset'),
          ),
        )
        .limit(1);

      if (!tokenRow || tokenRow.consumedAt) {
        throw new AuthServiceError(
          'This password reset link is invalid or has already been used.',
          400,
          'RESET_TOKEN_INVALID',
        );
      }

      if (tokenRow.expiresAt <= now) {
        throw new AuthServiceError(
          'This password reset link has expired. Please request a new one.',
          410,
          'RESET_TOKEN_EXPIRED',
        );
      }

      await tx
        .update(authTokens)
        .set({ consumedAt: now })
        .where(eq(authTokens.id, tokenRow.id));

      await tx
        .insert(authCredentials)
        .values({
          profileId: tokenRow.profileId,
          passwordHash: newHash,
          failedAttempts: 0,
          lockedUntil: null,
          passwordUpdatedAt: now,
        })
        .onConflictDoUpdate({
          target: authCredentials.profileId,
          set: {
            passwordHash: newHash,
            failedAttempts: 0,
            lockedUntil: null,
            passwordUpdatedAt: now,
          },
        });

      // Revoke ALL active sessions for this profile after password reset
      await tx
        .update(authSessions)
        .set({ revokedAt: now })
        .where(
          and(
            eq(authSessions.profileId, tokenRow.profileId),
            isNull(authSessions.revokedAt),
          ),
        );
    });

    return { reset: true };
  } catch (error) {
    if (error instanceof AuthServiceError) {
      throw error;
    }
    console.error('Password reset failed:', error);
    throw new Error('Unable to reset password right now. Please try again.', {
      cause: error,
    });
  }
}

export async function resolveProfileIdFromSessionToken(
  rawSessionToken: string,
): Promise<string | null> {
  try {
    const tokenHash = hashToken(rawSessionToken);
    const now = new Date();

    return await withSystemAuthDbContext(async (tx) => {
      const [session] = await tx
        .select({
          profileId: authSessions.profileId,
        })
        .from(authSessions)
        .where(
          and(
            eq(authSessions.tokenHash, tokenHash),
            isNull(authSessions.revokedAt),
            gt(authSessions.expiresAt, now),
          ),
        )
        .limit(1);

      return session?.profileId ?? null;
    });
  } catch (error) {
    console.error('Session lookup failed:', error);
    return null;
  }
}

export async function revokeSessionToken(rawSessionToken: string): Promise<void> {
  try {
    const tokenHash = hashToken(rawSessionToken);
    await withSystemAuthDbContext(async (tx) => {
      await tx
        .update(authSessions)
        .set({ revokedAt: new Date() })
        .where(eq(authSessions.tokenHash, tokenHash));
    });
  } catch (error) {
    console.error('Session revocation failed:', error);
  }
}
