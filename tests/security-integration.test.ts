import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withActorDbContext, withSystemAuthDbContext } from '../src/db/index.ts';
import {
  authCredentials,
  authSessions,
  authTokens,
  profiles,
  rateLimitBuckets,
  userRoles,
} from '../src/db/schema.ts';
import { hashToken } from '../src/lib/security/crypto.ts';
import {
  evaluateGoogleAccountLinking,
  syncFirebaseUserAndHydrate,
} from '../src/modules/auth/auth.service.ts';
import { verifyAdminBootstrapAuthorization } from '../src/modules/admin/admin.service.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const createdEmails: string[] = [];
const createdRateKeys: string[] = [];

function makeEmail(prefix: string) {
  const email = `${prefix}_${runSuffix}@audit.paysplit.test`;
  createdEmails.push(email);
  return email;
}

afterAll(async () => {
  await withSystemAuthDbContext(async (tx) => {
    if (createdEmails.length > 0) {
      await tx.delete(profiles).where(inArray(profiles.email, createdEmails));
    }
    for (const email of createdEmails) {
      createdRateKeys.push(
        `login-email:${email}`,
        `resend-verification:${email}`,
        `forgot-password:${email}`,
      );
    }
    if (createdRateKeys.length > 0) {
      await tx
        .delete(rateLimitBuckets)
        .where(inArray(rateLimitBuckets.bucketKey, createdRateKeys));
    }
  });
});

describe('Live Integration: Registration, Verification, Login, Cookies & Session Revocation', () => {
  const emailA = makeEmail('cust_a');
  const emailB = makeEmail('cust_b');
  const initialPassword = 'AuditPassword!2026';
  const resetPassword = 'NewAuditPassword#2026';

  let customerAId = '';
  let customerBId = '';
  let tokenA = '';
  let cookieA = '';

  it('registers Customer A, sets hardened HttpOnly/Secure/SameSite=None/Partitioned cookie, and blocks unverified profile setup', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        firstName: 'Ada',
        lastName: 'Customer',
        email: emailA,
        password: initialPassword,
        confirmPassword: initialPassword,
      });

    expect(res.status).toBe(201);
    expect(res.body.data.role).toBe('customer');
    expect(res.body.data.onboarding.emailVerified).toBe(false);
    expect(res.body.previewVerificationPath).toContain('/verify-email?token=');

    customerAId = res.body.data.profile.id;
    tokenA = res.body.sessionToken;

    const rawSetCookie = res.headers['set-cookie'] as
      | string
      | string[]
      | undefined;
    const setCookieHeader = Array.isArray(rawSetCookie)
      ? rawSetCookie
      : rawSetCookie
        ? [rawSetCookie]
        : undefined;
    expect(setCookieHeader).toBeDefined();
    const sessionCookie = setCookieHeader![0];
    expect(sessionCookie).toContain('paysplit_session=');
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('Secure');
    expect(sessionCookie).toContain('SameSite=None');
    expect(sessionCookie).toContain('Partitioned');
    cookieA = sessionCookie.split(';')[0];

    // Unverified user must be blocked from Profile Basics
    const blockedOnboarding = await request(app)
      .post('/api/v1/onboarding/profile-basics')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Cookie', cookieA)
      .send({ countryCode: 'NG', phoneNumber: '08031234567' });

    expect(blockedOnboarding.status).toBe(403);
    expect(blockedOnboarding.body.code).toBe('EMAIL_NOT_VERIFIED');

    // Verify session token is stored ONLY as SHA-256 hash in PostgreSQL
    await withSystemAuthDbContext(async (tx) => {
      const [sessionRow] = await tx
        .select()
        .from(authSessions)
        .where(eq(authSessions.profileId, customerAId))
        .limit(1);
      expect(sessionRow).toBeDefined();
      expect(sessionRow.tokenHash).toBe(hashToken(tokenA));
      expect(sessionRow.tokenHash).not.toBe(tokenA);
    });

    // Verify email via single-use callback token
    const verifyToken = new URL(
      res.body.previewVerificationPath,
      'http://localhost:3000',
    ).searchParams.get('token')!;

    const verifyRes = await request(app)
      .post('/api/v1/auth/verify-email')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ token: verifyToken });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.status).toBe('verified');
    expect(verifyRes.body.data.onboarding.emailVerified).toBe(true);
    expect(verifyRes.body.data.kyc.status).toBe('not_started');
    expect(verifyRes.body.data.financialEligibility.isEligible).toBe(false);

    // Reusing the same verification token returns already_verified (token is consumed)
    const reuseVerifyRes = await request(app)
      .post('/api/v1/auth/verify-email')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ token: verifyToken });
    expect(reuseVerifyRes.status).toBe(200);
    expect(reuseVerifyRes.body.status).toBe('already_verified');
  });

  it('allows verified Customer A to complete Nigerian Profile Basics while keeping financial execution locked', async () => {
    const onboardingRes = await request(app)
      .post('/api/v1/onboarding/profile-basics')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Cookie', cookieA)
      .send({ countryCode: 'NG', phoneNumber: '0803 123 4567' });

    expect(onboardingRes.status).toBe(200);
    expect(onboardingRes.body.data.profile.phoneNumber).toBe('+2348031234567');
    expect(onboardingRes.body.data.onboarding.profileBasicsCompleted).toBe(true);
    expect(onboardingRes.body.data.onboarding.currentStep).toBe('kyc_identity');
    expect(onboardingRes.body.data.financialEligibility.isEligible).toBe(false);

    const splitBlocked = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Cookie', cookieA)
      .send({});
    expect(splitBlocked.status).toBe(403);
    expect(splitBlocked.body.code).toBe('FINANCIAL_ELIGIBILITY_REQUIRED');
  });

  it('enforces customer-to-customer API isolation AND live PostgreSQL Row Level Security', async () => {
    const regB = await request(app)
      .post('/api/v1/auth/register')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        firstName: 'Bola',
        lastName: 'Other',
        email: emailB,
        password: initialPassword,
        confirmPassword: initialPassword,
      });
    expect(regB.status).toBe(201);
    customerBId = regB.body.data.profile.id;

    // 1. API-level resource ownership check: Customer A cannot read Customer B
    const crossRead = await request(app)
      .get(`/api/v1/customers/${customerBId}`)
      .set('Cookie', cookieA);
    expect(crossRead.status).toBe(403);
    expect(crossRead.body.code).toBe('RESOURCE_OWNERSHIP_DENIED');

    // 2. API-level RBAC check: Customer A cannot access Admin directory
    const adminRead = await request(app)
      .get('/api/v1/admin/customers')
      .set('Cookie', cookieA);
    expect(adminRead.status).toBe(403);
    expect(adminRead.body.code).toBe('FORBIDDEN_ADMIN_ONLY');

    // 3. LIVE POSTGRESQL RLS ENFORCEMENT TEST (executing as non-owner ai_studio_app_user)
    await withActorDbContext(
      { profileId: customerAId, role: 'customer' },
      async (tx) => {
        // Customer A CAN read own profile
        const ownRows = await tx
          .select({ id: profiles.id })
          .from(profiles)
          .where(eq(profiles.id, customerAId));
        expect(ownRows).toHaveLength(1);

        // Customer A CANNOT read Customer B even without an application WHERE guard
        const allVisibleProfiles = await tx
          .select({ id: profiles.id })
          .from(profiles);
        expect(allVisibleProfiles.map((r) => r.id)).toEqual([customerAId]);

        // Customer A CANNOT read Customer B directly by ID
        const stolenRow = await tx
          .select({ id: profiles.id })
          .from(profiles)
          .where(eq(profiles.id, customerBId));
        expect(stolenRow).toHaveLength(0);

        // Customer A CANNOT update Customer B's profile at the DB layer
        const updatedOther = await tx
          .update(profiles)
          .set({ firstName: 'Tampered' })
          .where(eq(profiles.id, customerBId))
          .returning({ id: profiles.id });
        expect(updatedOther).toHaveLength(0);

        // Customer A CANNOT read auth_credentials password hashes at the DB layer
        const creds = await tx.select().from(authCredentials);
        expect(creds).toHaveLength(0);

        // Customer A CANNOT escalate own role in user_roles at the DB layer
        const roleEscalation = await tx
          .update(userRoles)
          .set({ role: 'super_admin' })
          .where(eq(userRoles.profileId, customerAId))
          .returning({ id: userRoles.id });
        expect(roleEscalation).toHaveLength(0);
      },
    );
  });

  it('revokes all other active sessions on password reset and enforces single-use reset tokens', async () => {
    // Establish a second active session for Customer A
    const login2 = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ email: emailA, password: initialPassword });
    expect(login2.status).toBe(200);
    const secondSessionToken = login2.body.sessionToken as string;

    // Issue a real password reset token directly in auth_tokens for test verification
    const rawResetToken = `reset_${runSuffix}_${'x'.repeat(24)}`;
    await withSystemAuthDbContext(async (tx) => {
      await tx.insert(authTokens).values({
        profileId: customerAId,
        type: 'password_reset',
        tokenHash: hashToken(rawResetToken),
        expiresAt: new Date(Date.now() + 3600_000),
      });
    });

    // Execute password reset
    const resetRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        token: rawResetToken,
        password: resetPassword,
        confirmPassword: resetPassword,
      });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.reset).toBe(true);

    // Both session 1 (cookieA) and session 2 (secondSessionToken) must now be revoked!
    const sess1Check = await request(app)
      .get('/api/v1/auth/session')
      .set('Cookie', cookieA);
    expect(sess1Check.body.authenticated).toBe(false);

    const sess2Check = await request(app)
      .get('/api/v1/auth/session')
      .set('Authorization', `Bearer ${secondSessionToken}`);
    expect(sess2Check.body.authenticated).toBe(false);

    // Reusing the password reset token must fail (single-use)
    const replayReset = await request(app)
      .post('/api/v1/auth/reset-password')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        token: rawResetToken,
        password: 'AnotherPassword!2026',
        confirmPassword: 'AnotherPassword!2026',
      });
    expect(replayReset.status).toBe(400);
    expect(replayReset.body.code).toBe('RESET_TOKEN_INVALID');

    // New password logs in cleanly, then logout revokes session
    const loginNew = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ email: emailA, password: resetPassword });
    expect(loginNew.status).toBe(200);
    const freshToken = loginNew.body.sessionToken as string;

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${freshToken}`);
    expect(logoutRes.status).toBe(200);

    const postLogout = await request(app)
      .get('/api/v1/auth/session')
      .set('Authorization', `Bearer ${freshToken}`);
    expect(postLogout.body.authenticated).toBe(false);
  });

  it('blocks unsafe Google account linking and prevents hijacking existing profiles', async () => {
    // 1. Unverified Google identity cannot link to existing account
    expect(
      evaluateGoogleAccountLinking({
        existingAuthUserId: 'local_123',
        incomingFirebaseUid: 'google_uid_attacker',
        incomingEmailVerified: false,
        existingEmailVerified: true,
      }),
    ).toMatchObject({ allowed: false, code: 'UNVERIFIED_EXTERNAL_IDENTITY' });

    // 2. Different Firebase UID cannot overwrite an already-linked Firebase profile
    expect(
      evaluateGoogleAccountLinking({
        existingAuthUserId: 'firebase_uid_owner',
        incomingFirebaseUid: 'firebase_uid_other',
        incomingEmailVerified: true,
        existingEmailVerified: true,
      }),
    ).toMatchObject({ allowed: false, code: 'ACCOUNT_IDENTITY_CONFLICT' });

    // 3. External Google login cannot pre-hijack an UNVERIFIED local registration (Customer B)
    await expect(
      syncFirebaseUserAndHydrate({
        uid: `google_uid_${runSuffix}`,
        email: emailB,
        email_verified: true,
        name: 'Hijack Attempt',
      } as never),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'LOCAL_ACCOUNT_UNVERIFIED',
    });

    // 4. Verified Google login CAN link to Customer A (who verified their local email)
    const linked = await syncFirebaseUserAndHydrate({
      uid: `google_uid_owner_${runSuffix}`,
      email: emailA,
      email_verified: true,
      name: 'Ada Customer',
    } as never);
    expect(linked.profile.id).toBe(customerAId);

    // 5. A DIFFERENT Firebase UID attempting to claim Customer A's email is now blocked (409)
    await expect(
      syncFirebaseUserAndHydrate({
        uid: `google_uid_intruder_${runSuffix}`,
        email: emailA,
        email_verified: true,
        name: 'Intruder',
      } as never),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'ACCOUNT_IDENTITY_CONFLICT',
    });
  });

  it('blocks arbitrary internet visitors from claiming initial admin bootstrap and fails closed when ADMIN_EMAIL or 32+ char ADMIN_BOOTSTRAP_SECRET is missing', async () => {
    const prevSecret = process.env['ADMIN_BOOTSTRAP_SECRET'];
    const prevAdminEmail = process.env['ADMIN_EMAIL'];
    try {
      // 1. Fail closed when ADMIN_EMAIL is unset (no hardcoded personal email fallback!)
      delete process.env['ADMIN_EMAIL'];
      delete process.env['ADMIN_BOOTSTRAP_SECRET'];

      const unauthorizedEmail = makeEmail('random_attacker');
      const disabledRes = await request(app)
        .post('/api/v1/admin/bootstrap')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          firstName: 'Random',
          lastName: 'Visitor',
          email: unauthorizedEmail,
          password: initialPassword,
          confirmPassword: initialPassword,
        });

      expect(disabledRes.status).toBe(403);
      expect(disabledRes.body.code).toBe('ADMIN_BOOTSTRAP_DISABLED');

      // 2. Fail closed when ADMIN_BOOTSTRAP_SECRET is missing or shorter than 32 chars
      process.env['ADMIN_EMAIL'] = 'ops@paysplit.app';
      delete process.env['ADMIN_BOOTSTRAP_SECRET'];
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: '',
        }),
      ).toMatchObject({
        allowed: false,
        code: 'ADMIN_BOOTSTRAP_SECRET_UNCONFIGURED',
      });

      process.env['ADMIN_BOOTSTRAP_SECRET'] = 'too-short-bootstrap-secret-31ch';
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: 'too-short-bootstrap-secret-31ch',
        }),
      ).toMatchObject({
        allowed: false,
        code: 'ADMIN_BOOTSTRAP_SECRET_TOO_SHORT',
      });

      // 3. When both ADMIN_EMAIL and 32+ char ADMIN_BOOTSTRAP_SECRET are configured
      const validSecret = 'super-secret-bootstrap-token-99-strong-32plus';
      process.env['ADMIN_BOOTSTRAP_SECRET'] = validSecret;

      expect(
        verifyAdminBootstrapAuthorization({
          email: unauthorizedEmail,
          bootstrapSecret: validSecret,
        }),
      ).toMatchObject({ allowed: false, code: 'ADMIN_EMAIL_NOT_ALLOWLISTED' });

      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: 'wrong-secret-with-more-than-32-characters-000',
        }),
      ).toMatchObject({ allowed: false, code: 'INVALID_BOOTSTRAP_SECRET' });

      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: validSecret,
        }),
      ).toEqual({ allowed: true });
    } finally {
      if (prevSecret === undefined) delete process.env['ADMIN_BOOTSTRAP_SECRET'];
      else process.env['ADMIN_BOOTSTRAP_SECRET'] = prevSecret;
      if (prevAdminEmail === undefined) delete process.env['ADMIN_EMAIL'];
      else process.env['ADMIN_EMAIL'] = prevAdminEmail;
    }
  });
});
