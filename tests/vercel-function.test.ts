import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadFirebaseProjectConfig } from '../src/lib/firebase-admin.ts';
import vercelApp, { app, handler } from '../src/vercel/app.ts';

describe('Vercel Production Hosting & Module Loading Architecture', () => {
  it('configures vercel.json to build dist + dist-api, bundle firebase-applet-config.json, and route /api/* before SPA fallback', () => {
    const raw = fs.readFileSync(
      path.resolve(process.cwd(), 'vercel.json'),
      'utf8',
    );
    const config = JSON.parse(raw) as {
      buildCommand: string;
      outputDirectory: string;
      functions: Record<string, { includeFiles?: string }>;
      headers: Array<{
        source: string;
        headers: Array<{ key: string; value: string }>;
      }>;
      rewrites: Array<{ source: string; destination: string }>;
    };

    expect(config.buildCommand).toBe('npm run build:vercel');
    expect(config.outputDirectory).toBe('dist');
    expect(config.functions['api/index.mjs']?.includeFiles).toContain(
      'dist-api/**',
    );
    expect(config.functions['api/index.mjs']?.includeFiles).toContain(
      'firebase-applet-config.json',
    );
    expect(config.functions['api/index.cjs']).toBeUndefined();

    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts['vercel-build']).toContain('--format=cjs');
    expect(pkg.scripts['vercel-build']).toContain('--outfile=dist-api/index.cjs');

    const apiExactIndex = config.rewrites.findIndex(
      (r) => r.source === '/api' && r.destination === '/api/index',
    );
    const apiWildcardIndex = config.rewrites.findIndex(
      (r) => r.source === '/api/(.*)' && r.destination === '/api/index',
    );
    const spaFallbackIndex = config.rewrites.findIndex(
      (r) =>
        r.source === '/((?!api(?:/|$)).*)' && r.destination === '/index.html',
    );

    expect(apiExactIndex).toBeGreaterThan(-1);
    expect(apiWildcardIndex).toBeGreaterThan(-1);
    expect(spaFallbackIndex).toBeGreaterThan(apiExactIndex);
    expect(spaFallbackIndex).toBeGreaterThan(apiWildcardIndex);

    const globalHeaders = config.headers.find((h) => h.source === '/(.*)');
    expect(globalHeaders?.headers).toContainEqual({
      key: 'Permissions-Policy',
      value: 'camera=(self), microphone=(), geolocation=()',
    });
  });

  it('loads firebase-applet-config.json via runtime filesystem read instead of bare ESM JSON import', () => {
    const rawJson = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), 'firebase-applet-config.json'),
        'utf8',
      ),
    ) as { projectId: string };

    const loaded = loadFirebaseProjectConfig();
    expect(loaded.projectId).toBe(rawJson.projectId);
    expect(loaded.projectId.length).toBeGreaterThan(0);
  });

  it('exports the Express app cleanly without calling listen and serves /api/v1/health', async () => {
    expect(vercelApp).toBe(app);
    expect(typeof handler).toBe('function');

    const prevVercel = process.env['VERCEL'];
    process.env['VERCEL'] = '1';
    try {
      const response = await request(app).get('/api/v1/health');
      expect(response.status).toBe(200);
      expect(response.body.status).toBe('ok');
      expect(response.body.service).toBe('paysplit-api');
      expect(response.body.runtime).toBe('vercel-functions');
    } finally {
      if (prevVercel === undefined) {
        delete process.env['VERCEL'];
      } else {
        process.env['VERCEL'] = prevVercel;
      }
    }
  });

  it('returns JSON 404 for unknown /api/* routes instead of falling back to HTML', async () => {
    const response = await request(app).get('/api/v1/does-not-exist');
    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body.code).toBe('NOT_FOUND');
  });

  it('enforces authentication and CSRF protection identically through the Vercel adapter', async () => {
    const unauthSession = await request(app).get('/api/v1/auth/session');
    expect(unauthSession.status).toBe(200);
    expect(unauthSession.body).toEqual({ authenticated: false, data: null });

    const adminRes = await request(app).get('/api/v1/admin/customers');
    expect(adminRes.status).toBe(401);
    expect(adminRes.body.code).toBe('UNAUTHENTICATED');

    const csrfBlocked = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'test@example.com', password: 'password123' });
    expect(csrfBlocked.status).toBe(403);
    expect(csrfBlocked.body.code).toBe('CSRF_VALIDATION_FAILED');

    const validationRes = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'PaySplitClient')
      .send({});
    expect(validationRes.status).toBe(400);
    expect(validationRes.body.code).toBe('VALIDATION_ERROR');
  });

  it('preserves raw request body bytes for HePaid webhook HMAC verification through the Vercel adapter', async () => {
    const {
      computeHePaidWebhookSignature,
      HePaidSalaryCollectionProvider,
    } = await import(
      '../src/modules/salary-accounts/providers/hepaid.provider.ts'
    );
    const {
      resetSalaryCollectionProvider,
      setSalaryCollectionProvider,
    } = await import(
      '../src/modules/salary-accounts/salary-provider.registry.ts'
    );

    const secret = 'whsec_vercel_raw_body_test_2026';
    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'sk_test_vercel',
        baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app',
        webhookSecret: secret,
      }),
    );

    try {
      const eventId = `evt_vercel_ping_${Date.now()}`;
      const rawBody = `{\n  "id": "${eventId}",\n  "type": "ping",\n  "mode": "Test",\n  "data": { "ok": true }\n}`;
      const nowSec = Math.floor(Date.now() / 1000);
      const signature = computeHePaidWebhookSignature(
        rawBody,
        secret,
        nowSec,
      );

      const response = await request(app)
        .post('/api/v1/webhooks/hepaid')
        .set('Content-Type', 'application/json')
        .set('hepaid-signature', signature)
        .set('hepaid-event-id', eventId)
        .set('hepaid-event-type', 'ping')
        .send(rawBody);

      expect(response.status).toBe(200);
      expect(response.body.received).toBe(true);
      expect(response.body.ignored).toBe(true);
      expect(response.body.eventId).toBe(eventId);
    } finally {
      resetSalaryCollectionProvider();
    }
  });

  it('loads the ESM Vercel entrypoint api/index.mjs delegating to dist-api/index.cjs when built', async () => {
    const bundlePath = path.resolve(process.cwd(), 'dist-api/index.cjs');
    if (!fs.existsSync(bundlePath)) {
      return;
    }

    const entryUrl = pathToFileURL(
      path.resolve(process.cwd(), 'api/index.mjs'),
    ).href;
    const loadedModule = (await import(entryUrl)) as {
      default?: ((req: unknown, res: unknown) => void) & { listen?: unknown };
    };
    const loadedApp = loadedModule.default;
    expect(typeof loadedApp).toBe('function');
    expect(typeof loadedApp?.listen).toBe('function');

    const healthRes = await request(loadedApp as never).get(
      '/api/v1/health?probe=1&source=vercel',
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');

    const missingRes = await request(loadedApp as never).get(
      '/api/v1/not-found-route?x=1',
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers['content-type']).toContain('application/json');
    expect(missingRes.body.code).toBe('NOT_FOUND');
  });
});
