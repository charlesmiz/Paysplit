import crypto from 'node:crypto';
import { and, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { withSystemAuthDbContext, type PaySplitDbTx } from '../../db/index.ts';
import {
  authCredentials,
  authSessions,
  authTokens,
  beneficiaryReservations,
  kycVerifications,
  ledgerTransactions,
  onboardingProgress,
  profiles,
  salaryCollectionAccounts,
  salaryInflows,
  sandboxFundingRequests,
  splitRules,
  userRoles,
  wallets,
  type PortalScope,
} from '../../db/schema.ts';
import {
  hasProfileClosedAtColumn,
  hasProfilePortalScopeColumn,
  PROFILE_CORE_COLUMNS,
  SchemaMigrationRequiredError,
} from '../../db/schema-capabilities.ts';
import {
  generateSecureToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../../lib/security/crypto.ts';
import { isAdminRole } from '../../lib/security/access-control.ts';
import { consumeDbRateLimit } from '../../lib/security/rate-limit.ts';
import type {
  AccountClosureBlockerDTO,
  AccountClosureCheckDTO,
  AccountClosureResultDTO,
  AuthenticatedContextDTO,
  UserRole,
} from '../../shared/types/domain.ts';
import { computeAccountScopedBalancesInTx } from '../finance/ledger.service.ts';
import { getAuthenticatedContextByProfileId } from '../users/users.service.ts';
import {
  emailAdapter,
  sendMandatorySecurityNotificationSafe,
} from './email.adapter.ts';

const SESSION_DURATION_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const EMAIL_VERIFY_TOKEN_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours
const PASSWORD_RESET_TOKEN_TTL_MS = 1000 * 60 * 60; // 1 hour
const RESEND_WINDOW_MS = 1000 * 60 * 15; // 15 minutes
const RESEND_MAX_ATTEMPTS = 3;
const LOGIN_IP_WINDOW_MS = 1000 * 60 * 15;
const LOGIN_IP_MAX_ATTEMPTS = 25;
const LOGIN_EMAIL_MAX_ATTEMPTS = 10;

const ADMIN_FIREBASE_UID_PREFIX = 'admin_fb:';

export class AuthServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly details?: Record<string, unknown>,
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

type ProfileWithRoleRow = Pick<
  typeof profiles.$inferSelect,
  keyof typeof PROFILE_CORE_COLUMNS
> & {
  portalScope: PortalScope;
  role: UserRole;
};

/**
 * Loads all profile rows (at most 1 customer + 1 admin) associated with a normalized email,
 * joined with their server-controlled RBAC role. Works cleanly on both post-0009 and pre-0009 DBs.
 */
async function findProfilesWithRolesByEmailInTx(
  tx: PaySplitDbTx,
  normalizedEmail: string,
): Promise<ProfileWithRoleRow[]> {
  const supportsPortalScope = await hasProfilePortalScopeColumn(tx);
  const rows = supportsPortalScope
    ? await tx
        .select({
          ...PROFILE_CORE_COLUMNS,
          portalScope: profiles.portalScope,
          role: userRoles.role,
        })
        .from(profiles)
        .leftJoin(userRoles, eq(userRoles.profileId, profiles.id))
        .where(eq(profiles.email, normalizedEmail))
    : (
        await tx
          .select({
            ...PROFILE_CORE_COLUMNS,
            role: userRoles.role,
          })
          .from(profiles)
          .leftJoin(userRoles, eq(userRoles.profileId, profiles.id))
          .where(eq(profiles.email, normalizedEmail))
      ).map((r) => ({
        ...r,
        portalScope: (r.role && isAdminRole(r.role)
          ? 'admin'
          : 'customer') as PortalScope,
      }));

  return rows.map((r) => {
    const resolvedRole: UserRole = r.role ?? 'customer';
    return {
      ...r,
      role: resolvedRole,
      portalScope:
        r.portalScope === 'admin' || isAdminRole(resolvedRole)
          ? 'admin'
          : 'customer',
    };
  });
}

function selectProfileForPortal(
  candidates: ProfileWithRoleRow[],
  targetPortal: PortalScope,
): ProfileWithRoleRow | undefined {
  if (targetPortal === 'admin') {
    return (
      candidates.find((c) => isAdminRole(c.role) && c.portalScope === 'admin') ??
      candidates.find((c) => isAdminRole(c.role))
    );
  }
  return (
    candidates.find(
      (c) => !isAdminRole(c.role) && c.portalScope === 'customer',
    ) ?? candidates.find((c) => !isAdminRole(c.role))
  );
}

async function createSessionInTx(
  tx: PaySplitDbTx,
  profileId: string,
  portalScope: PortalScope,
  userAgent?: string,
): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = generateSecureToken(32);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);
  const supportsPortalScope = await hasProfilePortalScopeColumn(tx);

  if (supportsPortalScope) {
    await tx.insert(authSessions).values({
      profileId,
      portalScope,
      tokenHash,
      expiresAt,
      userAgent: userAgent ? userAgent.slice(0, 255) : null,
    });
  } else {
    await tx.execute(sql`
      INSERT INTO public.auth_sessions (profile_id, token_hash, expires_at, user_agent)
      VALUES (${profileId}::uuid, ${tokenHash}, ${expiresAt}, ${userAgent ? userAgent.slice(0, 255) : null})
    `);
  }

  return { rawToken, expiresAt };
}

async function issueAuthTokenInTx(
  tx: PaySplitDbTx,
  profileId: string,
  type: 'email_verification' | 'password_reset',
  ttlMs: number,
  portalScope: PortalScope,
): Promise<string> {
  const rawToken = generateSecureToken(32);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMs);
  const supportsPortalScope = await hasProfilePortalScopeColumn(tx);

  // Invalidate previous unconsumed tokens of the same type for THIS specific profile only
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

  if (supportsPortalScope) {
    await tx.insert(authTokens).values({
      profileId,
      portalScope,
      type,
      tokenHash,
      expiresAt,
    });
  } else {
    await tx.execute(sql`
      INSERT INTO public.auth_tokens (profile_id, type, token_hash, expires_at)
      VALUES (${profileId}::uuid, ${type}::auth_token_type, ${tokenHash}, ${expiresAt})
    `);
  }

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
        const supportsPortalScope = await hasProfilePortalScopeColumn(tx);
        const existingProfiles = await findProfilesWithRolesByEmailInTx(
          tx,
          normalizedEmail,
        );

        const existingCustomer = selectProfileForPortal(
          existingProfiles,
          'customer',
        );

        if (existingCustomer) {
          throw new AuthServiceError(
            'A customer account with this email address already exists. Sign in or reset your customer password instead.',
            409,
            'EMAIL_ALREADY_REGISTERED',
          );
        }

        // If an admin account already uses this email, Migration 0009 is required to create
        // an independent customer profile sharing the same email address.
        if (existingProfiles.length > 0 && !supportsPortalScope) {
          throw new SchemaMigrationRequiredError(
            'Database migration 0009_batch1_auth_and_financial_integrity.sql must be applied before creating a customer account that shares an email with an administrator account.',
            'MIGRATION_0009_REQUIRED',
            503,
          );
        }

        let createdProfileIdInner: string;
        if (supportsPortalScope) {
          const [createdProfile] = await tx
            .insert(profiles)
            .values({
              authUserId,
              email: normalizedEmail,
              portalScope: 'customer',
              firstName: input.firstName.trim(),
              lastName: input.lastName.trim(),
              accountStatus: 'pending_verification',
            })
            .returning({ id: profiles.id });
          createdProfileIdInner = createdProfile.id;
        } else {
          const inserted = await tx.execute(sql`
            INSERT INTO public.profiles (auth_user_id, email, first_name, last_name, account_status)
            VALUES (${authUserId}, ${normalizedEmail}, ${input.firstName.trim()}, ${input.lastName.trim()}, 'pending_verification'::account_status)
            RETURNING id
          `);
          createdProfileIdInner = (
            inserted.rows[0] as { id: string }
          ).id;
        }

        await tx.insert(authCredentials).values({
          profileId: createdProfileIdInner,
          passwordHash,
        });

        // Ordinary registration ALWAYS assigns customer role — never writable from client
        await tx.insert(userRoles).values({
          profileId: createdProfileIdInner,
          role: 'customer',
        });

        await tx.insert(onboardingProgress).values({
          profileId: createdProfileIdInner,
          currentStep: 'email_verification',
          emailVerified: false,
          profileBasicsCompleted: false,
          profileBasicsSkipped: false,
          kycIdentityCompleted: false,
          kycLivenessCompleted: false,
        });

        await tx.insert(kycVerifications).values({
          profileId: createdProfileIdInner,
          status: 'not_started',
          tier: 'tier_0',
        });

        await tx.insert(salaryCollectionAccounts).values({
          profileId: createdProfileIdInner,
          status: 'not_provisioned',
          currency: 'NGN',
        });

        const token = await issueAuthTokenInTx(
          tx,
          createdProfileIdInner,
          'email_verification',
          EMAIL_VERIFY_TOKEN_TTL_MS,
          'customer',
        );
        const session = await createSessionInTx(
          tx,
          createdProfileIdInner,
          'customer',
          input.userAgent,
        );

        return {
          createdProfileId: createdProfileIdInner,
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
    if (
      error instanceof AuthServiceError ||
      error instanceof SchemaMigrationRequiredError
    ) {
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
  const targetPortal: PortalScope = input.requireAdminPortal
    ? 'admin'
    : 'customer';

  // Distributed PostgreSQL-backed rate limiting (scoped per portal so failed logins
  // on one portal never lock out or interfere with the other portal)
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
    `login-email:${targetPortal}:${normalizedEmail}`,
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
        const candidates = await findProfilesWithRolesByEmailInTx(
          tx,
          normalizedEmail,
        );

        const targetProfile = selectProfileForPortal(candidates, targetPortal);

        if (!targetProfile) {
          // If an account exists ONLY in the opposite portal, reject with portal-specific error
          // after rejecting credentials cleanly (no session or cookie is ever issued).
          if (candidates.length > 0) {
            if (targetPortal === 'admin') {
              throw new AuthServiceError(
                'Administrator privileges are required to access this console.',
                403,
                'ADMIN_ACCESS_REQUIRED',
              );
            }
            throw new AuthServiceError(
              'No customer account exists for this email yet. Register a separate customer account or sign in at /admin/login for administrator access.',
              403,
              'CUSTOMER_PORTAL_ADMIN_FORBIDDEN',
            );
          }

          throw new AuthServiceError(
            'Invalid email or password.',
            401,
            'INVALID_CREDENTIALS',
          );
        }

        const [credential] = await tx
          .select()
          .from(authCredentials)
          .where(eq(authCredentials.profileId, targetProfile.id))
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

        if (targetProfile.accountStatus === 'suspended') {
          throw new AuthServiceError(
            'This account is suspended. Contact PaySplit support for assistance.',
            403,
            'ACCOUNT_SUSPENDED',
          );
        }

        if (targetProfile.accountStatus === 'closed') {
          throw new AuthServiceError(
            'This account has been closed and can no longer be accessed.',
            403,
            'ACCOUNT_CLOSED',
          );
        }

        await tx
          .update(authCredentials)
          .set({ failedAttempts: 0, lockedUntil: null })
          .where(eq(authCredentials.id, credential.id));

        // Double-check role boundary inside transaction before issuing portal-scoped session
        if (targetPortal === 'admin' && !isAdminRole(targetProfile.role)) {
          throw new AuthServiceError(
            'Administrator privileges are required to access this console.',
            403,
            'ADMIN_ACCESS_REQUIRED',
          );
        }
        if (targetPortal === 'customer' && isAdminRole(targetProfile.role)) {
          throw new AuthServiceError(
            'Administrator accounts cannot sign in through the customer portal. Use /admin/login for administrator access.',
            403,
            'CUSTOMER_PORTAL_ADMIN_FORBIDDEN',
          );
        }

        const session = await createSessionInTx(
          tx,
          targetProfile.id,
          targetPortal,
          input.userAgent,
        );
        return { profileId: targetProfile.id, sessionToken: session.rawToken };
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

  // Exact match: returning Google user (customer or portal-prefixed admin)
  if (
    params.existingAuthUserId === params.incomingFirebaseUid ||
    params.existingAuthUserId ===
      `${ADMIN_FIREBASE_UID_PREFIX}${params.incomingFirebaseUid}`
  ) {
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
  // Note: `admin_fb:` is an already-linked federated identity, NOT a local unlinked profile.
  const isLocalCreated =
    params.existingAuthUserId.startsWith('local_') ||
    (params.existingAuthUserId.startsWith('admin_') &&
      !params.existingAuthUserId.startsWith(ADMIN_FIREBASE_UID_PREFIX));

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
 * Enforces verified-email linking safeguards and strict portal separation.
 *
 * Security invariants:
 * - Google/Firebase authentication NEVER grants `admin` or `super_admin` privileges.
 * - Customer portal Google sign-in NEVER touches or elevates an admin profile that shares the same email.
 * - Admin profiles link Firebase UIDs under the `admin_fb:` namespace so they never collide with
 *   a same-email customer profile's Firebase UID.
 */
export type AuthPortalScope = 'customer' | 'admin' | 'any';

export async function syncFirebaseUserAndHydrate(
  decodedToken: DecodedIdToken,
  portalOrRequireAdmin: boolean | AuthPortalScope = 'any',
): Promise<AuthenticatedContextDTO> {
  const portalScope: AuthPortalScope =
    portalOrRequireAdmin === true
      ? 'admin'
      : portalOrRequireAdmin === false
        ? 'customer'
        : portalOrRequireAdmin;

  const uid = decodedToken.uid;
  const adminScopedUid = `${ADMIN_FIREBASE_UID_PREFIX}${uid}`;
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
      const supportsPortalScope = await hasProfilePortalScopeColumn(tx);
      const emailCandidates = await findProfilesWithRolesByEmailInTx(tx, email);

      // Direct UID lookup for returning federated users
      const uidRows = await tx
        .select({
          ...PROFILE_CORE_COLUMNS,
          role: userRoles.role,
        })
        .from(profiles)
        .leftJoin(userRoles, eq(userRoles.profileId, profiles.id))
        .where(
          or(
            eq(profiles.authUserId, uid),
            eq(profiles.authUserId, adminScopedUid),
          ),
        );

      const uidCandidates: ProfileWithRoleRow[] = uidRows.map((r) => {
        const resolvedRole: UserRole = r.role ?? 'customer';
        return {
          ...r,
          role: resolvedRole,
          portalScope: isAdminRole(resolvedRole) ? 'admin' : 'customer',
        };
      });

      let targetExisting: ProfileWithRoleRow | undefined;
      let targetAuthUserIdToStore = uid;

      if (portalScope === 'admin') {
        targetExisting =
          selectProfileForPortal(emailCandidates, 'admin') ??
          selectProfileForPortal(uidCandidates, 'admin');
        targetAuthUserIdToStore = adminScopedUid;

        if (!targetExisting || !isAdminRole(targetExisting.role)) {
          throw new AuthServiceError(
            'Administrator privileges are required to access this console.',
            403,
            'ADMIN_ACCESS_REQUIRED',
          );
        }
      } else if (portalScope === 'customer') {
        targetExisting =
          selectProfileForPortal(emailCandidates, 'customer') ??
          selectProfileForPortal(uidCandidates, 'customer');
        targetAuthUserIdToStore = uid;

        // If NO customer profile exists for this email yet, and an admin account uses this email,
        // reject cleanly rather than mixing or mutating the admin profile.
        if (!targetExisting && emailCandidates.some((c) => isAdminRole(c.role))) {
          throw new AuthServiceError(
            'No customer account exists for this email yet. Register a separate customer account or sign in at /admin/login for administrator access.',
            403,
            'CUSTOMER_PORTAL_ADMIN_FORBIDDEN',
          );
        }
      } else {
        // 'any' (raw Firebase Bearer JWT fallback in middleware):
        // Prefer customer UID match first so a customer Google session can NEVER escalate to admin
        // when both customer and admin accounts share the same email.
        const customerByUid = uidCandidates.find(
          (c) => !isAdminRole(c.role) && c.authUserId === uid,
        );
        const adminByScopedUid = uidCandidates.find(
          (c) =>
            isAdminRole(c.role) &&
            (c.authUserId === adminScopedUid || c.authUserId === uid),
        );
        const customerByEmail = selectProfileForPortal(
          emailCandidates,
          'customer',
        );
        const adminByEmail = selectProfileForPortal(emailCandidates, 'admin');

        targetExisting =
          customerByUid ?? adminByScopedUid ?? customerByEmail ?? adminByEmail;
        if (targetExisting && isAdminRole(targetExisting.role)) {
          targetAuthUserIdToStore = adminScopedUid;
        }
      }

      let resolvedProfileId: string;

      if (targetExisting) {
        if (targetExisting.accountStatus === 'closed') {
          throw new AuthServiceError(
            'This account has been closed and can no longer be accessed.',
            403,
            'ACCOUNT_CLOSED',
          );
        }

        const linkCheck = evaluateGoogleAccountLinking({
          existingAuthUserId: targetExisting.authUserId,
          incomingFirebaseUid: uid,
          incomingEmailVerified: emailVerified,
          existingEmailVerified: Boolean(targetExisting.emailVerifiedAt),
        });

        if (!linkCheck.allowed) {
          throw new AuthServiceError(linkCheck.reason, 409, linkCheck.code);
        }

        resolvedProfileId = targetExisting.id;
        await tx
          .update(profiles)
          .set({
            authUserId: targetAuthUserIdToStore,
            emailVerifiedAt:
              targetExisting.emailVerifiedAt ?? (emailVerified ? now : null),
            accountStatus:
              targetExisting.accountStatus === 'pending_verification' &&
              emailVerified
                ? 'active'
                : targetExisting.accountStatus,
            updatedAt: now,
          })
          .where(eq(profiles.id, targetExisting.id));
      } else {
        if (supportsPortalScope) {
          const [upserted] = await tx
            .insert(profiles)
            .values({
              authUserId: uid,
              email,
              portalScope: 'customer',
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
        } else {
          const inserted = await tx.execute(sql`
            INSERT INTO public.profiles (auth_user_id, email, first_name, last_name, email_verified_at, account_status)
            VALUES (${uid}, ${email}, ${firstName}, ${lastName}, ${emailVerified ? now : null}, ${(emailVerified ? 'active' : 'pending_verification')}::account_status)
            ON CONFLICT (auth_user_id) DO UPDATE SET email = EXCLUDED.email, updated_at = now()
            RETURNING id
          `);
          resolvedProfileId = (inserted.rows[0] as { id: string }).id;
        }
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

    if (portalScope === 'admin' && !isAdminRole(context.role)) {
      throw new AuthServiceError(
        'Administrator privileges are required to access this console.',
        403,
        'ADMIN_ACCESS_REQUIRED',
      );
    }

    if (portalScope === 'customer' && isAdminRole(context.role)) {
      throw new AuthServiceError(
        'Administrator accounts cannot sign in through the customer portal. Use /admin/login for administrator access.',
        403,
        'CUSTOMER_PORTAL_ADMIN_FORBIDDEN',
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
        .select({
          id: authTokens.id,
          profileId: authTokens.profileId,
          expiresAt: authTokens.expiresAt,
          consumedAt: authTokens.consumedAt,
        })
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
      const candidates = await findProfilesWithRolesByEmailInTx(
        tx,
        normalizedEmail,
      );
      const profile = selectProfileForPortal(candidates, 'customer');

      if (!profile || profile.emailVerifiedAt) {
        return null;
      }

      const token = await issueAuthTokenInTx(
        tx,
        profile.id,
        'email_verification',
        EMAIL_VERIFY_TOKEN_TTL_MS,
        'customer',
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

/**
 * Portal-scoped password reset request.
 * Customer reset targets ONLY the customer profile for `email`;
 * Administrator reset (`adminPortal: true`) targets ONLY the admin profile for `email`.
 * Resetting one account NEVER affects the other account's password or sessions.
 */
export async function requestPasswordReset(input: {
  email: string;
  adminPortal?: boolean;
  origin?: string;
  clientIp?: string;
}): Promise<{ sent: true }> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const targetPortal: PortalScope = input.adminPortal ? 'admin' : 'customer';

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
    `forgot-password:${targetPortal}:${normalizedEmail}`,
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
      const candidates = await findProfilesWithRolesByEmailInTx(
        tx,
        normalizedEmail,
      );
      const profile = selectProfileForPortal(candidates, targetPortal);

      if (!profile || profile.accountStatus === 'closed') {
        return null;
      }

      return issueAuthTokenInTx(
        tx,
        profile.id,
        'password_reset',
        PASSWORD_RESET_TOKEN_TTL_MS,
        targetPortal,
      );
    });

    if (token) {
      const resetPath =
        targetPortal === 'admin'
          ? `/reset-password?token=${encodeURIComponent(token)}&portal=admin`
          : `/reset-password?token=${encodeURIComponent(token)}`;
      const resetUrl = `${getAppBaseUrl(input.origin)}${resetPath}`;

      await emailAdapter.send({
        to: normalizedEmail,
        subject:
          targetPortal === 'admin'
            ? 'Reset your PaySplit Administrator password'
            : 'Reset your PaySplit password',
        text:
          targetPortal === 'admin'
            ? `Reset your PaySplit Administrator account password using this one-time link (expires in 1 hour): ${resetUrl}`
            : `Reset your PaySplit customer password using this one-time link (expires in 1 hour): ${resetUrl}`,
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
}): Promise<{ reset: true; portalScope: PortalScope }> {
  const tokenHash = hashToken(input.token.trim());
  const now = new Date();

  try {
    const newHash = await hashPassword(input.newPassword);

    const portalScope = await withSystemAuthDbContext(async (tx) => {
      const [tokenRow] = await tx
        .select({
          id: authTokens.id,
          profileId: authTokens.profileId,
          expiresAt: authTokens.expiresAt,
          consumedAt: authTokens.consumedAt,
        })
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

      const [targetProfile] = await tx
        .select({ accountStatus: profiles.accountStatus })
        .from(profiles)
        .where(eq(profiles.id, tokenRow.profileId))
        .limit(1);

      if (targetProfile?.accountStatus === 'closed') {
        throw new AuthServiceError(
          'This PaySplit account has been closed and cannot reset its password.',
          403,
          'ACCOUNT_CLOSED',
        );
      }

      const [roleRow] = await tx
        .select({ role: userRoles.role })
        .from(userRoles)
        .where(eq(userRoles.profileId, tokenRow.profileId))
        .limit(1);

      const resolvedScope: PortalScope =
        roleRow && isAdminRole(roleRow.role) ? 'admin' : 'customer';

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

      // Revoke ALL active sessions for THIS profile ONLY (never touches opposite portal profile)
      await tx
        .update(authSessions)
        .set({ revokedAt: now })
        .where(
          and(
            eq(authSessions.profileId, tokenRow.profileId),
            isNull(authSessions.revokedAt),
          ),
        );

      return resolvedScope;
    });

    return { reset: true, portalScope };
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

export async function resolveSessionFromToken(
  rawSessionToken: string,
): Promise<{ profileId: string; portalScope: PortalScope } | null> {
  try {
    const tokenHash = hashToken(rawSessionToken);
    const now = new Date();

    return await withSystemAuthDbContext(async (tx) => {
      const supportsPortalScope = await hasProfilePortalScopeColumn(tx);
      if (supportsPortalScope) {
        const [session] = await tx
          .select({
            profileId: authSessions.profileId,
            portalScope: authSessions.portalScope,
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

        if (!session) return null;
        return {
          profileId: session.profileId,
          portalScope: session.portalScope === 'admin' ? 'admin' : 'customer',
        };
      }

      const [session] = await tx
        .select({
          profileId: authSessions.profileId,
          role: userRoles.role,
        })
        .from(authSessions)
        .leftJoin(userRoles, eq(userRoles.profileId, authSessions.profileId))
        .where(
          and(
            eq(authSessions.tokenHash, tokenHash),
            isNull(authSessions.revokedAt),
            gt(authSessions.expiresAt, now),
          ),
        )
        .limit(1);

      if (!session) return null;
      return {
        profileId: session.profileId,
        portalScope:
          session.role && isAdminRole(session.role) ? 'admin' : 'customer',
      };
    });
  } catch (error) {
    console.error('Session lookup failed:', error);
    return null;
  }
}

export async function resolveProfileIdFromSessionToken(
  rawSessionToken: string,
): Promise<string | null> {
  const resolved = await resolveSessionFromToken(rawSessionToken);
  return resolved?.profileId ?? null;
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

export async function changePasswordForAuthenticatedUser(input: {
  profileId: string;
  role: string;
  currentPassword: string;
  newPassword: string;
  currentSessionToken?: string;
}): Promise<{ changed: true; revokedOtherSessions: boolean }> {
  const rate = await consumeDbRateLimit(
    `change-password:${input.profileId}`,
    10,
    1000 * 60 * 15,
  );
  if (!rate.allowed) {
    throw new AuthServiceError(
      `Too many password change attempts. Please wait ${Math.ceil(rate.retryAfterSeconds / 60)} minute(s).`,
      429,
      'RATE_LIMITED',
    );
  }

  if (input.currentPassword === input.newPassword) {
    throw new AuthServiceError(
      'New password must be different from your current password.',
      400,
      'PASSWORD_UNCHANGED',
    );
  }

  const now = new Date();
  const newHash = await hashPassword(input.newPassword);
  const currentTokenHash = input.currentSessionToken
    ? hashToken(input.currentSessionToken)
    : null;

  const profileSummary = await withSystemAuthDbContext(async (tx) => {
    const [credential] = await tx
      .select()
      .from(authCredentials)
      .where(eq(authCredentials.profileId, input.profileId))
      .limit(1);

    if (!credential) {
      throw new AuthServiceError(
        'Password login is not enabled for this account. Use password reset to set a password.',
        400,
        'PASSWORD_CREDENTIAL_MISSING',
      );
    }

    const matchesCurrent = await verifyPassword(
      input.currentPassword,
      credential.passwordHash,
    );
    if (!matchesCurrent) {
      throw new AuthServiceError(
        'Current password is incorrect.',
        401,
        'INVALID_CURRENT_PASSWORD',
      );
    }

    const [profileRow] = await tx
      .select({ email: profiles.email, firstName: profiles.firstName })
      .from(profiles)
      .where(eq(profiles.id, input.profileId))
      .limit(1);

    await tx
      .update(authCredentials)
      .set({
        passwordHash: newHash,
        failedAttempts: 0,
        lockedUntil: null,
        passwordUpdatedAt: now,
      })
      .where(eq(authCredentials.id, credential.id));

    // Revoke all other active sessions for THIS profile ONLY while keeping current session alive
    const revokeConditions = [
      eq(authSessions.profileId, input.profileId),
      isNull(authSessions.revokedAt),
    ];
    if (currentTokenHash) {
      revokeConditions.push(ne(authSessions.tokenHash, currentTokenHash));
    }

    await tx
      .update(authSessions)
      .set({ revokedAt: now })
      .where(and(...revokeConditions));

    return profileRow ?? null;
  });

  console.info('[PaySplit Audit] Account password changed', {
    profileId: input.profileId,
    role: input.role,
    changedAt: now.toISOString(),
  });

  if (profileSummary?.email) {
    const portalLabel = isAdminRole(input.role as UserRole)
      ? 'PaySplit Administrator Portal'
      : 'PaySplit Customer Account';
    await sendMandatorySecurityNotificationSafe({
      to: profileSummary.email,
      firstName: profileSummary.firstName,
      subject: `Your ${portalLabel} password was changed`,
      headline: `The password for your ${portalLabel} was updated on ${now.toUTCString()}.`,
      bodyLines: [
        'All other active sessions for this portal account have been signed out automatically.',
        'If you did not make this change, reset your password immediately.',
      ],
    });
  }

  return { changed: true, revokedOtherSessions: true };
}

async function evaluateCustomerClosureEligibilityInTx(
  tx: PaySplitDbTx,
  profileId: string,
): Promise<AccountClosureCheckDTO> {
  const [
    balances,
    walletRows,
    activeReservations,
    pendingTxCountRow,
    pendingInflowCountRow,
    activeFundingReqCountRow,
  ] = await Promise.all([
    computeAccountScopedBalancesInTx(tx, profileId),
    tx
      .select({
        id: wallets.id,
        name: wallets.name,
        balanceMinor: wallets.balanceMinor,
      })
      .from(wallets)
      .where(eq(wallets.profileId, profileId)),
    tx
      .select({
        id: beneficiaryReservations.id,
        amountMinor: beneficiaryReservations.amountMinor,
      })
      .from(beneficiaryReservations)
      .where(
        and(
          eq(beneficiaryReservations.profileId, profileId),
          inArray(beneficiaryReservations.status, [
            'reserved_pending_payout',
            'payout_initiated',
          ]),
        ),
      ),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(ledgerTransactions)
      .where(
        and(
          eq(ledgerTransactions.profileId, profileId),
          eq(ledgerTransactions.ownerScope, 'customer'),
          eq(ledgerTransactions.status, 'pending'),
        ),
      )
      .then((r) => r[0]),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(salaryInflows)
      .where(
        and(
          eq(salaryInflows.profileId, profileId),
          eq(salaryInflows.status, 'pending'),
        ),
      )
      .then((r) => r[0]),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(sandboxFundingRequests)
      .where(
        and(
          eq(sandboxFundingRequests.profileId, profileId),
          inArray(sandboxFundingRequests.status, ['pending', 'approved']),
        ),
      )
      .then((r) => r[0])
      .catch(() => ({ count: 0 })),
  ]);

  const spendableBalanceMinor = Math.max(0, balances.spendableBalanceMinor);
  const totalWalletBalanceMinor = Math.max(
    balances.totalWalletLedgerBalanceMinor,
    walletRows.reduce((sum, w) => sum + Math.max(0, Number(w.balanceMinor)), 0),
  );
  const reservedBeneficiaryBalanceMinor = Math.max(
    balances.reservedBeneficiaryBalanceMinor,
    activeReservations.reduce(
      (sum, r) => sum + Math.max(0, Number(r.amountMinor)),
      0,
    ),
  );
  const pendingTransactionsCount = Number(pendingTxCountRow?.count ?? 0);
  const pendingInflowsCount = Number(pendingInflowCountRow?.count ?? 0);
  const activeFundingRequestsCount = Number(activeFundingReqCountRow?.count ?? 0);

  const blockers: AccountClosureBlockerDTO[] = [];

  if (spendableBalanceMinor > 0) {
    blockers.push({
      code: 'NON_ZERO_SALARY_BALANCE',
      message: `Your spendable salary account still holds ₦${(spendableBalanceMinor / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Clear or disburse remaining funds before closing your account.`,
      amountMinor: spendableBalanceMinor,
    });
  }

  if (totalWalletBalanceMinor > 0) {
    const fundedWalletsCount = walletRows.filter(
      (w) => Number(w.balanceMinor) > 0,
    ).length;
    blockers.push({
      code: 'NON_ZERO_WALLET_BALANCE',
      message: `${fundedWalletsCount || 1} internal wallet(s) still hold ₦${(totalWalletBalanceMinor / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Move wallet funds out before closing your account.`,
      amountMinor: totalWalletBalanceMinor,
      count: fundedWalletsCount || 1,
    });
  }

  if (activeReservations.length > 0 || reservedBeneficiaryBalanceMinor > 0) {
    blockers.push({
      code: 'ACTIVE_BENEFICIARY_RESERVATIONS',
      message: `You have ${activeReservations.length || 1} active or pending beneficiary reservation(s) totalling ₦${(reservedBeneficiaryBalanceMinor / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Wait for settlement or release before closing your account.`,
      amountMinor: reservedBeneficiaryBalanceMinor,
      count: activeReservations.length || 1,
    });
  }

  if (pendingTransactionsCount > 0) {
    blockers.push({
      code: 'PENDING_TRANSACTIONS',
      message: `You have ${pendingTransactionsCount} pending transaction(s) that must settle before account closure.`,
      count: pendingTransactionsCount,
    });
  }

  if (pendingInflowsCount > 0) {
    blockers.push({
      code: 'PENDING_INFLOWS',
      message: `You have ${pendingInflowsCount} pending salary inflow(s) in flight.`,
      count: pendingInflowsCount,
    });
  }

  if (activeFundingRequestsCount > 0) {
    blockers.push({
      code: 'PENDING_FUNDING_REQUESTS',
      message: `You have ${activeFundingRequestsCount} open funding request(s) awaiting completion.`,
      count: activeFundingRequestsCount,
    });
  }

  return {
    canClose: blockers.length === 0,
    blockers,
    summary: {
      spendableBalanceMinor,
      totalWalletBalanceMinor,
      reservedBeneficiaryBalanceMinor,
      pendingTransactionsCount,
      pendingInflowsCount,
      activeFundingRequestsCount,
    },
  };
}

export async function checkCustomerAccountClosureEligibility(actor: {
  profileId: string;
  role: UserRole;
}): Promise<AccountClosureCheckDTO> {
  if (isAdminRole(actor.role)) {
    throw new AuthServiceError(
      'Administrator accounts cannot be closed from the customer settings flow.',
      403,
      'FORBIDDEN_CUSTOMER_ONLY',
    );
  }

  return withSystemAuthDbContext(async (tx) =>
    evaluateCustomerClosureEligibilityInTx(tx, actor.profileId),
  );
}

/**
 * Safely closes/deactivates a customer account (PRD v1.2 FR-26).
 *
 * Financial safety guarantees:
 * - Acquires row-level `FOR UPDATE` locks on salary account & wallets before checking balances.
 * - Blocks closure (`409 ACCOUNT_CLOSURE_BLOCKED`) whenever non-zero balances, active beneficiary
 *   reservations, pending transactions, pending inflows, or open funding requests exist.
 * - Preserves ALL ledger entries, journals, inflows, allocation executions, and audit trails intact.
 * - Pauses active split rules, revokes all active customer sessions, and marks `account_status = 'closed'`.
 * - Never affects an independent administrator account that may share the same email address.
 */
export async function closeCustomerAccount(
  actor: { profileId: string; role: UserRole },
  input: {
    confirmClosure: boolean;
    confirmationText: string;
    currentPassword?: string;
    reason?: string;
  },
): Promise<AccountClosureResultDTO> {
  if (isAdminRole(actor.role)) {
    throw new AuthServiceError(
      'Administrator accounts cannot be closed from the customer settings flow.',
      403,
      'FORBIDDEN_CUSTOMER_ONLY',
    );
  }

  if (!input.confirmClosure || input.confirmationText.trim() !== 'CLOSE ACCOUNT') {
    throw new AuthServiceError(
      'Explicit closure confirmation ("CLOSE ACCOUNT") is required.',
      400,
      'CLOSURE_CONFIRMATION_REQUIRED',
    );
  }

  const now = new Date();

  const result = await withSystemAuthDbContext(async (tx) => {
    const [profileRow] = await tx
      .select(PROFILE_CORE_COLUMNS)
      .from(profiles)
      .where(eq(profiles.id, actor.profileId))
      .limit(1);

    if (!profileRow) {
      throw new AuthServiceError('Account not found.', 404, 'ACCOUNT_NOT_FOUND');
    }

    if (profileRow.accountStatus === 'closed') {
      throw new AuthServiceError(
        'This account is already closed.',
        409,
        'ACCOUNT_ALREADY_CLOSED',
      );
    }

    // If the customer has a password credential, verify currentPassword before closing
    const [credential] = await tx
      .select()
      .from(authCredentials)
      .where(eq(authCredentials.profileId, actor.profileId))
      .limit(1);

    if (credential) {
      if (!input.currentPassword) {
        throw new AuthServiceError(
          'Enter your current password to confirm account closure.',
          400,
          'CURRENT_PASSWORD_REQUIRED',
        );
      }
      const validPassword = await verifyPassword(
        input.currentPassword,
        credential.passwordHash,
      );
      if (!validPassword) {
        throw new AuthServiceError(
          'Current password is incorrect.',
          401,
          'INVALID_CURRENT_PASSWORD',
        );
      }
    }

    // Acquire deterministic FOR UPDATE row locks before final balance/pending checks
    await tx.execute(sql`
      SELECT id FROM public.salary_collection_accounts
      WHERE profile_id = ${actor.profileId}::uuid
      FOR UPDATE
    `);
    await tx.execute(sql`
      SELECT id FROM public.wallets
      WHERE profile_id = ${actor.profileId}::uuid
      ORDER BY id
      FOR UPDATE
    `);

    const check = await evaluateCustomerClosureEligibilityInTx(
      tx,
      actor.profileId,
    );
    if (!check.canClose) {
      throw new AuthServiceError(
        `Account cannot be closed yet: ${check.blockers.map((b) => b.message).join(' ')}`,
        409,
        'ACCOUNT_CLOSURE_BLOCKED',
        { blockers: check.blockers, summary: check.summary },
      );
    }

    // Pause all active split rules (never delete historical financial records)
    const pausedRules = await tx
      .update(splitRules)
      .set({ status: 'paused', updatedAt: now })
      .where(
        and(
          eq(splitRules.profileId, actor.profileId),
          eq(splitRules.status, 'active'),
        ),
      )
      .returning({ id: splitRules.id });

    // Mark profile closed (preserving all financial & audit records intact)
    const supportsClosedAt = await hasProfileClosedAtColumn(tx);
    await tx
      .update(profiles)
      .set({
        accountStatus: 'closed',
        ...(supportsClosedAt ? { closedAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(profiles.id, actor.profileId));

    // Revoke ALL active sessions for THIS customer profile ONLY
    const revokedSessions = await tx
      .update(authSessions)
      .set({ revokedAt: now })
      .where(
        and(
          eq(authSessions.profileId, actor.profileId),
          isNull(authSessions.revokedAt),
        ),
      )
      .returning({ id: authSessions.id });

    return {
      result: {
        closed: true as const,
        closedAt: now.toISOString(),
        pausedRulesCount: pausedRules.length,
        revokedSessionsCount: revokedSessions.length,
        ledgerPreserved: true as const,
      },
      recipientEmail: profileRow.email,
      recipientFirstName: profileRow.firstName,
    };
  });

  console.info('[PaySplit Audit] Customer account closed', {
    profileId: actor.profileId,
    closedAt: result.result.closedAt,
    pausedRulesCount: result.result.pausedRulesCount,
    revokedSessionsCount: result.result.revokedSessionsCount,
  });

  await sendMandatorySecurityNotificationSafe({
    to: result.recipientEmail,
    firstName: result.recipientFirstName,
    subject: 'Your PaySplit customer account has been closed',
    headline: `Your PaySplit customer account was closed on ${now.toUTCString()}.`,
    bodyLines: [
      `Paused active split rules: ${result.result.pausedRulesCount}`,
      `Revoked active sessions: ${result.result.revokedSessionsCount}`,
      'All historical ledger entries and audit records have been preserved intact for compliance.',
    ],
  });

  return result.result;
}
