import serverless from 'serverless-http';
import { createExpressApp } from '../../src/app.ts';

const app = createExpressApp();

/**
 * Netlify Serverless Function entrypoint for the PaySplit Express API.
 * All `/api/*` requests (including Batch 2 public HTTPS webhooks under `/api/v1/webhooks/*`)
 * are routed here via `netlify.toml` before the SPA static fallback.
 */
export const handler = serverless(app);
