import type { Request, Response } from 'express';
import { createExpressApp } from '../app.ts';

/**
 * Shared Express application instance for Vercel Serverless Functions.
 * Reuses the exact framework-independent `createExpressApp()` factory
 * without binding a TCP listening port (`app.listen()`).
 */
export const app = createExpressApp();

export function handler(req: Request, res: Response): void {
  app(req, res);
}

export default app;
