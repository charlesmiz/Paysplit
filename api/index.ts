import { createExpressApp } from '../src/app.ts';

/**
 * Vercel Serverless Function entrypoint for the PaySplit Express API.
 * `vercel.json` rewrites every `/api/*` request here before the SPA fallback;
 * the original request path (e.g. `/api/v1/auth/login`) is preserved on `req.url`.
 */
const app = createExpressApp();

export default app;
