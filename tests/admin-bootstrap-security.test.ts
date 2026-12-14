import fs from 'node:fs';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createExpressApp } from '../src/app.ts';
import { withActorDbContext, withSystemAuthDbContext } from '../src/db/index.ts';
import { profiles, rateLimitBuckets, userRoles } from '../src/db/schema.ts';
import {
  isBootstrapSecretRequired,
  MIN_ADMIN_BOOTSTRAP_SECRET_LENGTH,
  verifyAdminBootstrapAuthorization,
} from '../src/modules/admin/admin.service.ts';
import { syncFirebaseUserAndHydrate } from '../src/modules/auth/auth.service.ts';

const app = createExpressApp();
const runSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const VALID_BOOTSTRAP_SECRET = `ps_boot_${runSuffix}_${'S'.repeat(32)}`;
const ADMIN_PASSWORD = 'AdminBootstrap!2026#Safe';
const CUSTOMER_PASSWORD = 'CustomerPass!2026#Safe';

const createdEmails: string[] = [];
const createdRateKeys: string[] = [];

const prevAdminEmail = process.env['ADMIN_EMAIL'];
const prevBootstrapSecret = process.env['ADMIN_BOOTSTRAP_SECRET'];
const prevNodeEnv = process.env['NODE_ENV'];

function restoreEnv() {
  if (prevAdminEmail === undefined) delete process.env['ADMIN_EMAIL'];
  else process.env['ADMIN_EMAIL'] = prevAdminEmail;

  if (prevBootstrapSecret === undefined) {
    delete process.env['ADMIN_BOOTSTRAP_SECRET'];
  } else {
    process.env['ADMIN_BOOTSTRAP_SECRET'] = prevBootstrapSecret;
  }

  if (prevNodeEnv === undefined) delete process.env['NODE_ENV'];
  else process.env['NODE_ENV'] = prevNodeEnv;
}

function makeEmail(prefix: string): string {
  const email = `${prefix}_${runSuffix}@admin-sec.paysplit.test`;
  createdEmails.push(email);
  return email;
}

async function clearAdminRolesForTestIsolation() {
  await withSystemAuthDbContext(async (tx) => {
    await tx
      .delete(userRoles)
      .where(inArray(userRoles.role, ['admin', 'super_admin']));
    if (createdEmails.length > 0) {
      await tx.delete(profiles).where(inArray(profiles.email, createdEmails));
    }
    if (createdRateKeys.length > 0) {
      await tx
        .delete(rateLimitBuckets)
        .where(inArray(rateLimitBuckets.bucketKey, createdRateKeys));
    }
  });
}

afterEach(() => {
  restoreEnv();
});

afterAll(async () => {
  restoreEnv();
  await clearAdminRolesForTestIsolation();
});

describe('Pre-Batch 3C: Administrator Bootstrap Security Hardening & Privilege Escalation Defenses', () => {
  it('enforces mandatory ADMIN_EMAIL and 32+ char ADMIN_BOOTSTRAP_SECRET in every environment (dev & prod)', async () => {
    expect(MIN_ADMIN_BOOTSTRAP_SECRET_LENGTH).toBe(32);

    for (const envName of ['development', 'test', 'production']) {
      process.env['NODE_ENV'] = envName;
      expect(isBootstrapSecretRequired()).toBe(true);

      // 1. Missing ADMIN_EMAIL
      delete process.env['ADMIN_EMAIL'];
      process.env['ADMIN_BOOTSTRAP_SECRET'] = VALID_BOOTSTRAP_SECRET;
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: VALID_BOOTSTRAP_SECRET,
        }),
      ).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: 'ADMIN_BOOTSTRAP_DISABLED',
      });

      // 2. Malformed ADMIN_EMAIL fails closed
      process.env['ADMIN_EMAIL'] = 'not-an-email';
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'not-an-email',
          bootstrapSecret: VALID_BOOTSTRAP_SECRET,
        }),
      ).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: 'ADMIN_BOOTSTRAP_DISABLED',
      });

      // 3. Missing ADMIN_BOOTSTRAP_SECRET (even in development!)
      process.env['ADMIN_EMAIL'] = 'ops@paysplit.app';
      delete process.env['ADMIN_BOOTSTRAP_SECRET'];
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: '',
        }),
      ).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: 'ADMIN_BOOTSTRAP_SECRET_UNCONFIGURED',
      });

      // 4. Secret shorter than 32 characters (exact boundary: 31 chars rejected)
      const short31 = 'a'.repeat(31);
      process.env['ADMIN_BOOTSTRAP_SECRET'] = short31;
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: short31,
        }),
      ).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: 'ADMIN_BOOTSTRAP_SECRET_TOO_SHORT',
      });

      // 5. Exact 32-character secret accepted when email and secret match
      const exact32 = 'b'.repeat(32);
      process.env['ADMIN_BOOTSTRAP_SECRET'] = exact32;
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: exact32,
        }),
      ).toEqual({ allowed: true });

      // 6. Non-allowlisted email rejected
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'intruder@paysplit.app',
          bootstrapSecret: exact32,
        }),
      ).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: 'ADMIN_EMAIL_NOT_ALLOWLISTED',
      });

      // 7. Incorrect bootstrap secret rejected
      expect(
        verifyAdminBootstrapAuthorization({
          email: 'ops@paysplit.app',
          bootstrapSecret: 'c'.repeat(32),
        }),
      ).toMatchObject({
        allowed: false,
        statusCode: 403,
        code: 'INVALID_BOOTSTRAP_SECRET',
      });
    }
  });

  it('rejects misconfigured or unauthorized HTTP bootstrap attempts and enforces IP rate limiting without leaking secrets', async () => {
    const adminEmail = makeEmail('http_guard_admin');
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    createdRateKeys.push(`admin-bootstrap-ip:${ip}`);

    // bootstrap-status always reports requiresSecret: true and never leaks ADMIN_EMAIL or ADMIN_BOOTSTRAP_SECRET
    process.env['NODE_ENV'] = 'development';
    process.env['ADMIN_EMAIL'] = adminEmail;
    process.env['ADMIN_BOOTSTRAP_SECRET'] = VALID_BOOTSTRAP_SECRET;

    const statusRes = await request(app).get('/api/v1/admin/bootstrap-status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toEqual({ hasAdmin: false, requiresSecret: true });
    const statusText = JSON.stringify(statusRes.body);
    expect(statusText).not.toContain(adminEmail);
    expect(statusText).not.toContain(VALID_BOOTSTRAP_SECRET);

    // 1. Missing secret -> 403 ADMIN_BOOTSTRAP_SECRET_UNCONFIGURED
    delete process.env['ADMIN_BOOTSTRAP_SECRET'];
    const r1 = await request(app)
      .post('/api/v1/admin/bootstrap')
      .set('X-Requested-With', 'PaySplitClient')
      .set('X-Forwarded-For', ip)
      .send({
        firstName: 'First',
        lastName: 'Admin',
        email: adminEmail,
        password: ADMIN_PASSWORD,
        confirmPassword: ADMIN_PASSWORD,
      });
    expect(r1.status).toBe(403);
    expect(r1.body.code).toBe('ADMIN_BOOTSTRAP_SECRET_UNCONFIGURED');

    // 2. Short secret (<32 chars) -> 403 ADMIN_BOOTSTRAP_SECRET_TOO_SHORT
    const shortSecret = 'short_secret_value_only_29chr';
    process.env['ADMIN_BOOTSTRAP_SECRET'] = shortSecret;
    const r2 = await request(app)
      .post('/api/v1/admin/bootstrap')
      .set('X-Requested-With', 'PaySplitClient')
      .set('X-Forwarded-For', ip)
      .send({
        firstName: 'First',
        lastName: 'Admin',
        email: adminEmail,
        password: ADMIN_PASSWORD,
        confirmPassword: ADMIN_PASSWORD,
        bootstrapSecret: shortSecret,
      });
    expect(r2.status).toBe(403);
    expect(r2.body.code).toBe('ADMIN_BOOTSTRAP_SECRET_TOO_SHORT');
    expect(JSON.stringify(r2.body)).not.toContain(shortSecret);

    // 3. Non-allowlisted email -> 403 ADMIN_EMAIL_NOT_ALLOWLISTED
    process.env['ADMIN_BOOTSTRAP_SECRET'] = VALID_BOOTSTRAP_SECRET;
    const r3 = await request(app)
      .post('/api/v1/admin/bootstrap')
      .set('X-Requested-With', 'PaySplitClient')
      .set('X-Forwarded-For', ip)
      .send({
        firstName: 'Other',
        lastName: 'User',
        email: makeEmail('non_allowlisted'),
        password: ADMIN_PASSWORD,
        confirmPassword: ADMIN_PASSWORD,
        bootstrapSecret: VALID_BOOTSTRAP_SECRET,
      });
    expect(r3.status).toBe(403);
    expect(r3.body.code).toBe('ADMIN_EMAIL_NOT_ALLOWLISTED');
    expect(JSON.stringify(r3.body)).not.toContain(adminEmail);
    expect(JSON.stringify(r3.body)).not.toContain(VALID_BOOTSTRAP_SECRET);

    // 4 & 5. Incorrect bootstrap secret -> 403 INVALID_BOOTSTRAP_SECRET
    for (let i = 0; i < 2; i++) {
      const bad = await request(app)
        .post('/api/v1/admin/bootstrap')
        .set('X-Requested-With', 'PaySplitClient')
        .set('X-Forwarded-For', ip)
        .send({
          firstName: 'First',
          lastName: 'Admin',
          email: adminEmail,
          password: ADMIN_PASSWORD,
          confirmPassword: ADMIN_PASSWORD,
          bootstrapSecret: 'wrong_secret_12345678901234567890123456',
        });
      expect(bad.status).toBe(403);
      expect(bad.body.code).toBe('INVALID_BOOTSTRAP_SECRET');
      expect(JSON.stringify(bad.body)).not.toContain(VALID_BOOTSTRAP_SECRET);
    }

    // 6th attempt from the same IP hits the 5-attempt / 15-minute DB rate limit
    const rateLimited = await request(app)
      .post('/api/v1/admin/bootstrap')
      .set('X-Requested-With', 'PaySplitClient')
      .set('X-Forwarded-For', ip)
      .send({
        firstName: 'First',
        lastName: 'Admin',
        email: adminEmail,
        password: ADMIN_PASSWORD,
        confirmPassword: ADMIN_PASSWORD,
        bootstrapSecret: VALID_BOOTSTRAP_SECRET,
      });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body.code).toBe('RATE_LIMITED');
  });

  it('prevents Google/Firebase sign-in from granting super_admin privileges before bootstrap, even when email matches ADMIN_EMAIL', async () => {
    const adminEmail = makeEmail('firebase_no_escalate');
    const customerGoogleEmail = makeEmail('firebase_cust_match_admin');
    process.env['ADMIN_EMAIL'] = adminEmail;
    process.env['ADMIN_BOOTSTRAP_SECRET'] = VALID_BOOTSTRAP_SECRET;

    // 1. Admin portal Google sign-in BEFORE bootstrap is strictly rejected (403)
    //    AND must NOT create a customer profile that would squat on ADMIN_EMAIL!
    await expect(
      syncFirebaseUserAndHydrate(
        {
          uid: `fb_admin_attempt_${runSuffix}`,
          email: adminEmail,
          email_verified: true,
          name: 'Unbootstrapped Admin',
        } as never,
        true,
      ),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'ADMIN_ACCESS_REQUIRED',
    });

    const squattedRows = await withSystemAuthDbContext((tx) =>
      tx
        .select({ id: profiles.id })
        .from(profiles)
        .where(eq(profiles.email, adminEmail)),
    );
    expect(squattedRows).toHaveLength(0);

    // 2. Customer portal Google sign-in with an email matching ADMIN_EMAIL
    //    MUST NOT grant super_admin or admin — it receives only the customer role.
    process.env['ADMIN_EMAIL'] = customerGoogleEmail;
    const customerCtx = await syncFirebaseUserAndHydrate(
      {
        uid: `fb_cust_match_${runSuffix}`,
        email: customerGoogleEmail,
        email_verified: true,
        name: 'Regular Google User',
      } as never,
      false,
    );
    expect(customerCtx.role).toBe('customer');

    // That Google user still cannot access the admin portal even with ADMIN_EMAIL matching
    await expect(
      syncFirebaseUserAndHydrate(
        {
          uid: `fb_cust_match_${runSuffix}`,
          email: customerGoogleEmail,
          email_verified: true,
          name: 'Regular Google User',
        } as never,
        true,
      ),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'ADMIN_ACCESS_REQUIRED',
    });
  });

  it('allows exactly one super_admin under concurrent bootstrap attempts, blocks replay, authenticates the bootstrapped admin (email + Google), and blocks ordinary customers', async () => {
    await clearAdminRolesForTestIsolation();

    const adminEmail = makeEmail('primary_super_admin');
    const customerEmail = makeEmail('ordinary_customer');
    createdRateKeys.push(
      `login-email:${adminEmail}`,
      `login-email:${customerEmail}`,
    );

    process.env['NODE_ENV'] = 'development';
    process.env['ADMIN_EMAIL'] = adminEmail;
    process.env['ADMIN_BOOTSTRAP_SECRET'] = VALID_BOOTSTRAP_SECRET;

    const consoleErrorSpy = vi.spyOn(console, 'error');
    const consoleLogSpy = vi.spyOn(console, 'log');

    try {
      // 1. Fire 4 concurrent bootstrap requests from distinct IPs so rate-limiting does not mask concurrency locking
      const concurrentResponses = await Promise.all(
        [1, 2, 3, 4].map((idx) => {
          const reqIp = `203.0.113.${idx + 20}`;
          createdRateKeys.push(`admin-bootstrap-ip:${reqIp}`);
          return request(app)
            .post('/api/v1/admin/bootstrap')
            .set('X-Requested-With', 'PaySplitClient')
            .set('X-Forwarded-For', reqIp)
            .send({
              firstName: 'Ada',
              lastName: 'SuperAdmin',
              email: adminEmail,
              password: ADMIN_PASSWORD,
              confirmPassword: ADMIN_PASSWORD,
              bootstrapSecret: VALID_BOOTSTRAP_SECRET,
            });
        }),
      );

      const successes = concurrentResponses.filter((r) => r.status === 201);
      const conflicts = concurrentResponses.filter((r) => r.status === 409);

      expect(successes).toHaveLength(1);
      expect(conflicts).toHaveLength(3);
      for (const conflict of conflicts) {
        expect(conflict.body.code).toBe('ADMIN_ALREADY_INITIALIZED');
      }

      const bootstrapRes = successes[0]!;
      expect(bootstrapRes.body.data.role).toBe('super_admin');
      expect(bootstrapRes.body.data.profile.email).toBe(adminEmail);
      expect(JSON.stringify(bootstrapRes.body)).not.toContain(
        VALID_BOOTSTRAP_SECRET,
      );
      expect(JSON.stringify(bootstrapRes.body)).not.toContain(ADMIN_PASSWORD);

      const adminToken = bootstrapRes.body.sessionToken as string;
      const adminProfileId = bootstrapRes.body.data.profile.id as string;

      // Verify strictly ONE super_admin row exists in PostgreSQL
      const persistedAdmins = await withSystemAuthDbContext((tx) =>
        tx
          .select({ profileId: userRoles.profileId, role: userRoles.role })
          .from(userRoles)
          .where(inArray(userRoles.role, ['admin', 'super_admin'])),
      );
      expect(persistedAdmins).toHaveLength(1);
      expect(persistedAdmins[0]).toEqual({
        profileId: adminProfileId,
        role: 'super_admin',
      });

      // 2. bootstrap-status now reports hasAdmin: true
      const postStatus = await request(app).get('/api/v1/admin/bootstrap-status');
      expect(postStatus.status).toBe(200);
      expect(postStatus.body).toEqual({ hasAdmin: true, requiresSecret: true });

      // 3. Subsequent replay attempt is permanently rejected with 409 ADMIN_ALREADY_INITIALIZED
      const replayIp = '203.0.113.99';
      createdRateKeys.push(`admin-bootstrap-ip:${replayIp}`);
      const replayRes = await request(app)
        .post('/api/v1/admin/bootstrap')
        .set('X-Requested-With', 'PaySplitClient')
        .set('X-Forwarded-For', replayIp)
        .send({
          firstName: 'Replay',
          lastName: 'Admin',
          email: adminEmail,
          password: ADMIN_PASSWORD,
          confirmPassword: ADMIN_PASSWORD,
          bootstrapSecret: VALID_BOOTSTRAP_SECRET,
        });
      expect(replayRes.status).toBe(409);
      expect(replayRes.body.code).toBe('ADMIN_ALREADY_INITIALIZED');

      // 4. Existing bootstrapped admin can authenticate via email/password and access admin routes
      const loginRes = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          email: adminEmail,
          password: ADMIN_PASSWORD,
          adminPortal: true,
        });
      expect(loginRes.status).toBe(200);
      expect(loginRes.body.data.role).toBe('super_admin');

      const adminCustomersRes = await request(app)
        .get('/api/v1/admin/customers')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminCustomersRes.status).toBe(200);

      // 5. Existing bootstrapped admin can authenticate via Google/Firebase sign-in
      //    EVEN AFTER ADMIN_EMAIL and ADMIN_BOOTSTRAP_SECRET are removed from server env!
      delete process.env['ADMIN_EMAIL'];
      delete process.env['ADMIN_BOOTSTRAP_SECRET'];

      const adminGoogleUid = `fb_legit_admin_${runSuffix}`;
      const googleAdminCtx = await syncFirebaseUserAndHydrate(
        {
          uid: adminGoogleUid,
          email: adminEmail,
          email_verified: true,
          name: 'Ada SuperAdmin',
        } as never,
        true,
      );
      expect(googleAdminCtx.profile.id).toBe(adminProfileId);
      expect(googleAdminCtx.role).toBe('super_admin');

      // A DIFFERENT Firebase UID cannot hijack that linked admin account
      await expect(
        syncFirebaseUserAndHydrate(
          {
            uid: `fb_hijack_admin_${runSuffix}`,
            email: adminEmail,
            email_verified: true,
            name: 'Attacker',
          } as never,
          true,
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'ACCOUNT_IDENTITY_CONFLICT',
      });

      // 6. Ordinary customer cannot access admin endpoints or escalate role via RLS
      const regCust = await request(app)
        .post('/api/v1/auth/register')
        .set('X-Requested-With', 'PaySplitClient')
        .send({
          firstName: 'Regular',
          lastName: 'Customer',
          email: customerEmail,
          password: CUSTOMER_PASSWORD,
          confirmPassword: CUSTOMER_PASSWORD,
        });
      expect(regCust.status).toBe(201);
      const customerToken = regCust.body.sessionToken as string;
      const customerId = regCust.body.data.profile.id as string;

      const custAdminList = await request(app)
        .get('/api/v1/admin/customers')
        .set('Authorization', `Bearer ${customerToken}`);
      expect(custAdminList.status).toBe(403);
      expect(custAdminList.body.code).toBe('FORBIDDEN_ADMIN_ONLY');

      const custAdminDetail = await request(app)
        .get(`/api/v1/admin/customers/${adminProfileId}`)
        .set('Authorization', `Bearer ${customerToken}`);
      expect(custAdminDetail.status).toBe(403);
      expect(custAdminDetail.body.code).toBe('FORBIDDEN_ADMIN_ONLY');

      const custAdminReconcile = await request(app)
        .post('/api/v1/admin/salary-accounts/reconcile')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({});
      expect(custAdminReconcile.status).toBe(403);
      expect(custAdminReconcile.body.code).toBe('FORBIDDEN_ADMIN_ONLY');

      // Customer cannot escalate own role at the PostgreSQL RLS layer
      const rlsEscalate = await withActorDbContext(
        { profileId: customerId, role: 'customer' },
        (tx) =>
          tx
            .update(userRoles)
            .set({ role: 'super_admin' })
            .where(eq(userRoles.profileId, customerId))
            .returning({ id: userRoles.id }),
      );
      expect(rlsEscalate).toHaveLength(0);

      // 7. No secrets leaked into logs
      const allLogs = [
        ...consoleErrorSpy.mock.calls.flat(),
        ...consoleLogSpy.mock.calls.flat(),
      ]
        .map((v) => String(v))
        .join('\n');
      expect(allLogs).not.toContain(VALID_BOOTSTRAP_SECRET);
      expect(allLogs).not.toContain(ADMIN_PASSWORD);
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  it('ensures frontend source code never references ADMIN_EMAIL, ADMIN_BOOTSTRAP_SECRET, or VITE_ADMIN_* secrets', () => {
    const clientDirs = [
      path.resolve(process.cwd(), 'src/components'),
      path.resolve(process.cwd(), 'src/context'),
      path.resolve(process.cwd(), 'src/lib/api-client.ts'),
    ];

    const filesToScan: string[] = [];
    const walk = (target: string) => {
      const stat = fs.statSync(target);
      if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(target)) {
          walk(path.join(target, entry));
        }
      } else if (target.endsWith('.ts') || target.endsWith('.tsx')) {
        filesToScan.push(target);
      }
    };
    for (const dir of clientDirs) {
      walk(dir);
    }

    for (const file of filesToScan) {
      const contents = fs.readFileSync(file, 'utf8');
      expect(contents).not.toContain('VITE_ADMIN_');
      expect(contents).not.toContain('ADMIN_BOOTSTRAP_SECRET');
      expect(contents).not.toContain('process.env.ADMIN_EMAIL');
      expect(contents).not.toContain("process.env['ADMIN_EMAIL']");
    }
  });
});
