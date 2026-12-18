import { eq } from 'drizzle-orm';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createExpressApp } from '../src/app.ts';
import {
  setTestDbOverrideForVitest,
  withSystemAuthDbContext,
} from '../src/db/index.ts';
import {
  authSessions,
  onboardingProgress,
  profiles,
} from '../src/db/schema.ts';
import { adminAuth } from '../src/lib/firebase-admin.ts';
import {
  evaluateAdminRouteAccess,
  evaluateCustomerRouteAccess,
} from '../src/lib/security/access-control.ts';
import { createIsolatedMigratedPgliteDb } from './helpers/pglite-test-db.ts';

const ADMIN_BOOTSTRAP_SECRET =
  'TestBootstrapSecret_AuthSeparation_2026_Min32Chars!';
const ADMIN_EMAIL = 'ops-admin-sep@paysplit.test';
const ADMIN_PASSWORD = 'AdminPortal!Pass2026#A';
const CUSTOMER_EMAIL = 'ada-customer-sep@paysplit.test';
const CUSTOMER_PASSWORD = 'CustomerPortal!Pass2026#C';
const WRONG_PASSWORD = 'WrongPassword!9999#X';

function extractSessionCookie(
  setCookieHeader: string | string[] | undefined,
): string | null {
  if (!setCookieHeader) return null;
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : [setCookieHeader];
  const sessionEntry = list.find((entry) =>
    entry.startsWith('paysplit_session='),
  );
  if (!sessionEntry) return null;
  return sessionEntry.split(';')[0] ?? null;
}

describe('Admin / Customer Authentication & Session Separation', () => {
  const app = createExpressApp();
  let testDb: Awaited<ReturnType<typeof createIsolatedMigratedPgliteDb>>;
  let adminProfileId = '';
  let customerProfileId = '';
  let savedAdminEmail: string | undefined;
  let savedBootstrapSecret: string | undefined;

  beforeAll(async () => {
    savedAdminEmail = process.env['ADMIN_EMAIL'];
    savedBootstrapSecret = process.env['ADMIN_BOOTSTRAP_SECRET'];
    process.env['ADMIN_EMAIL'] = ADMIN_EMAIL;
    process.env['ADMIN_BOOTSTRAP_SECRET'] = ADMIN_BOOTSTRAP_SECRET;

    testDb = await createIsolatedMigratedPgliteDb();
    setTestDbOverrideForVitest(testDb.db);

    // 1. Bootstrap a dedicated super_admin account
    const bootRes = await request(app)
      .post('/api/v1/admin/bootstrap')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        firstName: 'Ops',
        lastName: 'Administrator',
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        confirmPassword: ADMIN_PASSWORD,
        bootstrapSecret: ADMIN_BOOTSTRAP_SECRET,
      })
      .expect(201);
    adminProfileId = bootRes.body.data.profile.id as string;

    // 2. Register and verify a dedicated customer account
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        firstName: 'Ada',
        lastName: 'Customer',
        email: CUSTOMER_EMAIL,
        password: CUSTOMER_PASSWORD,
        confirmPassword: CUSTOMER_PASSWORD,
      })
      .expect(201);
    customerProfileId = regRes.body.data.profile.id as string;

    await withSystemAuthDbContext(async (tx) => {
      const now = new Date();
      await tx
        .update(profiles)
        .set({ emailVerifiedAt: now, accountStatus: 'active', updatedAt: now })
        .where(eq(profiles.id, customerProfileId));
      await tx
        .update(onboardingProgress)
        .set({
          emailVerified: true,
          profileBasicsCompleted: true,
          updatedAt: now,
        })
        .where(eq(onboardingProgress.profileId, customerProfileId));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    setTestDbOverrideForVitest(null);
    await testDb.close();
    if (savedAdminEmail === undefined) delete process.env['ADMIN_EMAIL'];
    else process.env['ADMIN_EMAIL'] = savedAdminEmail;
    if (savedBootstrapSecret === undefined) {
      delete process.env['ADMIN_BOOTSTRAP_SECRET'];
    } else {
      process.env['ADMIN_BOOTSTRAP_SECRET'] = savedBootstrapSecret;
    }
  });

  it('enforces portal-specific login boundaries for email/password authentication and rejects invalid passwords on both portals', async () => {
    // 1. Admin login with valid admin password succeeds
    const adminOk = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        adminPortal: true,
      })
      .expect(200);
    expect(adminOk.body.data.role).toBe('super_admin');
    expect(adminOk.body.data.profile.id).toBe(adminProfileId);
    expect(extractSessionCookie(adminOk.headers['set-cookie'])).toBeTruthy();

    // 2. Admin login with customer credentials is rejected (403) with no session cookie
    const custOnAdmin = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: CUSTOMER_EMAIL,
        password: CUSTOMER_PASSWORD,
        adminPortal: true,
      })
      .expect(403);
    expect(custOnAdmin.body.code).toBe('ADMIN_ACCESS_REQUIRED');
    expect(custOnAdmin.body.sessionToken).toBeUndefined();
    expect(extractSessionCookie(custOnAdmin.headers['set-cookie'])).toBeNull();

    // 3. Customer login with valid customer password succeeds
    const custOk = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: CUSTOMER_EMAIL,
        password: CUSTOMER_PASSWORD,
      })
      .expect(200);
    expect(custOk.body.data.role).toBe('customer');
    expect(custOk.body.data.profile.id).toBe(customerProfileId);
    expect(extractSessionCookie(custOk.headers['set-cookie'])).toBeTruthy();

    // 4. Customer login with admin email + admin password is rejected (403) with no session cookie
    const adminOnCust = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
      })
      .expect(403);
    expect(adminOnCust.body.code).toBe('CUSTOMER_PORTAL_ADMIN_FORBIDDEN');
    expect(adminOnCust.body.sessionToken).toBeUndefined();
    expect(extractSessionCookie(adminOnCust.headers['set-cookie'])).toBeNull();

    // 5. Incorrect password is rejected on both portals (401)
    const wrongAdminPass = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: ADMIN_EMAIL,
        password: WRONG_PASSWORD,
        adminPortal: true,
      })
      .expect(401);
    expect(wrongAdminPass.body.code).toBe('INVALID_CREDENTIALS');
    expect(extractSessionCookie(wrongAdminPass.headers['set-cookie'])).toBeNull();

    const wrongCustPass = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: CUSTOMER_EMAIL,
        password: WRONG_PASSWORD,
      })
      .expect(401);
    expect(wrongCustPass.body.code).toBe('INVALID_CREDENTIALS');
    expect(extractSessionCookie(wrongCustPass.headers['set-cookie'])).toBeNull();
  });

  it('enforces portal-specific boundaries on Google/Firebase sign-in (/api/v1/auth/firebase)', async () => {
    // Admin Google account rejected on customer portal sign-in
    vi.spyOn(adminAuth, 'verifyIdToken').mockResolvedValueOnce({
      uid: 'fb_admin_sep_uid',
      email: ADMIN_EMAIL,
      email_verified: true,
      name: 'Ops Administrator',
    } as never);

    const adminGoogleOnCustomer = await request(app)
      .post('/api/v1/auth/firebase')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', 'Bearer mock.admin.firebase_jwt')
      .send({ adminPortal: false })
      .expect(403);
    expect(adminGoogleOnCustomer.body.code).toBe(
      'CUSTOMER_PORTAL_ADMIN_FORBIDDEN',
    );

    // Customer Google account rejected on admin portal sign-in
    vi.spyOn(adminAuth, 'verifyIdToken').mockResolvedValueOnce({
      uid: 'fb_customer_sep_uid',
      email: CUSTOMER_EMAIL,
      email_verified: true,
      name: 'Ada Customer',
    } as never);

    const customerGoogleOnAdmin = await request(app)
      .post('/api/v1/auth/firebase')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', 'Bearer mock.customer.firebase_jwt')
      .send({ adminPortal: true })
      .expect(403);
    expect(customerGoogleOnAdmin.body.code).toBe('ADMIN_ACCESS_REQUIRED');

    // Admin Google account accepted on admin portal sign-in
    vi.spyOn(adminAuth, 'verifyIdToken').mockResolvedValueOnce({
      uid: 'fb_admin_sep_uid',
      email: ADMIN_EMAIL,
      email_verified: true,
      name: 'Ops Administrator',
    } as never);

    const adminGoogleOnAdmin = await request(app)
      .post('/api/v1/auth/firebase')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Authorization', 'Bearer mock.admin.firebase_jwt')
      .send({ adminPortal: true })
      .expect(200);
    expect(adminGoogleOnAdmin.body.data.role).toBe('super_admin');
    expect(adminGoogleOnAdmin.body.data.profile.id).toBe(adminProfileId);
  });

  it('blocks unauthenticated callers, blocks customer sessions from admin routes, and blocks admin sessions from customer-only routes', async () => {
    // Unauthenticated blocked from both portals
    await request(app).get('/api/v1/admin/customers').expect(401);
    await request(app).get('/api/v1/admin/funding-requests').expect(401);
    await request(app).get('/api/v1/dashboard/summary').expect(401);
    await request(app).get('/api/v1/sandbox-funding-requests').expect(401);
    await request(app).get('/api/v1/wallets').expect(401);

    // Authenticate customer
    const custLogin = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ email: CUSTOMER_EMAIL, password: CUSTOMER_PASSWORD })
      .expect(200);
    const custCookie = extractSessionCookie(custLogin.headers['set-cookie'])!;

    // Customer blocked from admin endpoints
    const custAdmin1 = await request(app)
      .get('/api/v1/admin/customers')
      .set('Cookie', custCookie)
      .expect(403);
    expect(custAdmin1.body.code).toBe('FORBIDDEN_ADMIN_ONLY');

    const custAdmin2 = await request(app)
      .get('/api/v1/admin/funding-requests')
      .set('Cookie', custCookie)
      .expect(403);
    expect(custAdmin2.body.code).toBe('FORBIDDEN_ADMIN_ONLY');

    // Customer allowed on customer endpoints
    await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Cookie', custCookie)
      .expect(200);
    await request(app)
      .get('/api/v1/wallets')
      .set('Cookie', custCookie)
      .expect(200);

    // Authenticate admin
    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        adminPortal: true,
      })
      .expect(200);
    const adminCookie = extractSessionCookie(adminLogin.headers['set-cookie'])!;

    // Admin allowed on admin endpoints
    await request(app)
      .get('/api/v1/admin/customers')
      .set('Cookie', adminCookie)
      .expect(200);
    await request(app)
      .get('/api/v1/admin/funding-requests')
      .set('Cookie', adminCookie)
      .expect(200);

    // Admin blocked from customer-only workspace & financial endpoints
    for (const path of [
      '/api/v1/dashboard/summary',
      '/api/v1/sandbox-funding-requests',
      '/api/v1/wallets',
      '/api/v1/split-rules',
      '/api/v1/salary-account',
      '/api/v1/transactions',
    ]) {
      const res = await request(app)
        .get(path)
        .set('Cookie', adminCookie)
        .expect(403);
      expect(res.body.code).toBe('FORBIDDEN_CUSTOMER_ONLY');
    }

    const adminExecSplit = await request(app)
      .post('/api/v1/financial/execute-split')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Cookie', adminCookie)
      .send({ inflowId: '00000000-0000-0000-0000-000000000000' })
      .expect(403);
    expect(adminExecSplit.body.code).toBe('FORBIDDEN_CUSTOMER_ONLY');

    // Route-level guard consistency
    expect(
      evaluateAdminRouteAccess({
        isAuthenticated: true,
        role: 'customer',
        requestedPath: '/admin/dashboard',
      }),
    ).toEqual({
      allowed: false,
      action: 'forbidden',
      reason: 'forbidden_customer',
    });
    expect(
      evaluateCustomerRouteAccess({
        isAuthenticated: true,
        emailVerified: true,
        role: 'super_admin',
        requestedPath: '/dashboard',
      }),
    ).toEqual({
      allowed: false,
      redirectTo: '/admin/dashboard',
      reason: 'admin_not_allowed_in_customer_portal',
    });
  });

  it('clears and revokes session state cleanly on logout and when switching between customer and admin login', async () => {
    // 1. Login as customer
    const custLogin = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({ email: CUSTOMER_EMAIL, password: CUSTOMER_PASSWORD })
      .expect(200);
    const custCookie = extractSessionCookie(custLogin.headers['set-cookie'])!;

    // 2. Switch directly to admin login carrying the prior customer cookie
    const adminSwitch = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Cookie', custCookie)
      .send({
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        adminPortal: true,
      })
      .expect(200);
    const adminCookie = extractSessionCookie(adminSwitch.headers['set-cookie'])!;
    expect(adminCookie).not.toBe(custCookie);

    // Prior customer cookie MUST now be revoked server-side
    const staleCustomerCheck = await request(app)
      .get('/api/v1/auth/session')
      .set('Cookie', custCookie)
      .expect(200);
    expect(staleCustomerCheck.body.authenticated).toBe(false);

    // New admin cookie resolves exclusively to super_admin
    const activeAdminCheck = await request(app)
      .get('/api/v1/auth/session')
      .set('Cookie', adminCookie)
      .expect(200);
    expect(activeAdminCheck.body.authenticated).toBe(true);
    expect(activeAdminCheck.body.data.role).toBe('super_admin');

    // 3. Logout revokes admin session in PostgreSQL and clears cookie
    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('X-Requested-With', 'PaySplitClient')
      .set('Cookie', adminCookie)
      .expect(200);
    expect(logoutRes.body.loggedOut).toBe(true);
    const clearedHeader = Array.isArray(logoutRes.headers['set-cookie'])
      ? logoutRes.headers['set-cookie'].join('; ')
      : String(logoutRes.headers['set-cookie'] ?? '');
    expect(clearedHeader).toContain('paysplit_session=;');

    // Replaying the revoked admin cookie returns unauthenticated & 401 on protected admin APIs
    const afterLogoutSession = await request(app)
      .get('/api/v1/auth/session')
      .set('Cookie', adminCookie)
      .expect(200);
    expect(afterLogoutSession.body.authenticated).toBe(false);

    await request(app)
      .get('/api/v1/admin/customers')
      .set('Cookie', adminCookie)
      .expect(401);

    // Verify revokedAt timestamp was persisted for that admin session
    const activeAdminSessions = await withSystemAuthDbContext((tx) =>
      tx
        .select({ revokedAt: authSessions.revokedAt })
        .from(authSessions)
        .where(eq(authSessions.profileId, adminProfileId)),
    );
    expect(activeAdminSessions.some((row) => row.revokedAt !== null)).toBe(true);
  });
});
