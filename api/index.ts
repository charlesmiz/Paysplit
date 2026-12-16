import type { IncomingMessage, ServerResponse } from 'node:http';

const appPromise = import('../src/app.ts').then((m) => m.createExpressApp());

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const app = await appPromise;
    return app(req as never, res as never);
  } catch (err) {
    const e = err as Error & { code?: string };
    console.error('[v0] API init failed:', e);
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ v0InitError: true, code: e?.code, message: e?.message, stack: e?.stack?.split('\n').slice(0, 15) }));
  }
}
