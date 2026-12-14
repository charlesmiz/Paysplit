import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { handler } from '../netlify/functions/api.ts';

describe('Netlify Production API Deployment Architecture', () => {
  it('configures netlify.toml to route /api/* to Netlify Functions before the SPA fallback', () => {
    const toml = fs.readFileSync(
      path.resolve(process.cwd(), 'netlify.toml'),
      'utf8',
    );
    const apiRedirectIndex = toml.indexOf('from = "/api/*"');
    const spaRedirectIndex = toml.indexOf('from = "/*"');

    expect(toml).toContain('directory = "netlify/functions"');
    expect(toml).toContain('to = "/.netlify/functions/api/:splat"');
    expect(apiRedirectIndex).toBeGreaterThan(-1);
    expect(spaRedirectIndex).toBeGreaterThan(apiRedirectIndex);
  });

  it('serves /api/v1/health through the Netlify serverless handler', async () => {
    const event = {
      httpMethod: 'GET',
      path: '/.netlify/functions/api/v1/health',
      headers: { host: 'paysplit.netlify.app' },
      queryStringParameters: {},
      body: null,
      isBase64Encoded: false,
    };

    const result = (await handler(event as never, {} as never)) as {
      statusCode: number;
      body: string;
    };

    expect(result.statusCode).toBe(200);
    const parsed = JSON.parse(result.body);
    expect(parsed.status).toBe('ok');
    expect(parsed.service).toBe('paysplit-api');
  });

  it('enforces 401 on protected admin API via the Netlify serverless handler', async () => {
    const event = {
      httpMethod: 'GET',
      path: '/api/v1/admin/customers',
      headers: { host: 'paysplit.netlify.app' },
      queryStringParameters: {},
      body: null,
      isBase64Encoded: false,
    };

    const result = (await handler(event as never, {} as never)) as {
      statusCode: number;
      body: string;
    };

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body).code).toBe('UNAUTHENTICATED');
  });

  it('allows same-origin camera capture in netlify.toml Permissions-Policy while keeping microphone and geolocation disabled', () => {
    const toml = fs.readFileSync(
      path.resolve(process.cwd(), 'netlify.toml'),
      'utf8',
    );
    expect(toml).toContain(
      'Permissions-Policy = "camera=(self), microphone=(), geolocation=()"',
    );
  });

  it('preserves raw request body bytes for HePaid webhook HMAC verification through the Netlify handler', async () => {
    const {
      computeHePaidWebhookSignature,
      HePaidSalaryCollectionProvider,
    } = await import('../src/modules/salary-accounts/providers/hepaid.provider.ts');
    const {
      resetSalaryCollectionProvider,
      setSalaryCollectionProvider,
    } = await import('../src/modules/salary-accounts/salary-provider.registry.ts');

    const secret = 'whsec_netlify_raw_body_test_2026';
    setSalaryCollectionProvider(
      new HePaidSalaryCollectionProvider({
        apiKey: 'sk_test_netlify',
        baseUrl: 'https://hepaid-be-dev-14573850302.europe-west1.run.app',
        webhookSecret: secret,
      }),
    );

    try {
      const eventId = `evt_netlify_ping_${Date.now()}`;
      // Deliberate non-canonical JSON spacing to prove raw bytes (not re-serialized JSON) are signed & verified
      const rawBody = `{\n  "id": "${eventId}",\n  "type": "ping",\n  "mode": "Test",\n  "data": { "ok": true }\n}`;
      const nowSec = Math.floor(Date.now() / 1000);
      const signature = computeHePaidWebhookSignature(
        rawBody,
        secret,
        nowSec,
      );

      const event = {
        httpMethod: 'POST',
        path: '/.netlify/functions/api/v1/webhooks/hepaid',
        headers: {
          host: 'paysplit.netlify.app',
          'content-type': 'application/json',
          'hepaid-signature': signature,
          'hepaid-event-id': eventId,
          'hepaid-event-type': 'ping',
        },
        queryStringParameters: {},
        body: rawBody,
        isBase64Encoded: false,
      };

      const result = (await handler(event as never, {} as never)) as {
        statusCode: number;
        body: string;
      };

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.received).toBe(true);
      expect(parsed.ignored).toBe(true);
      expect(parsed.eventId).toBe(eventId);
    } finally {
      resetSalaryCollectionProvider();
    }
  });
});

