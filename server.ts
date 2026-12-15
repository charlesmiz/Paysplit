import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createExpressApp } from './src/app.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = createExpressApp();
  const httpServer = http.createServer(app);

  if (process.env['NODE_ENV'] !== 'production') {
    const disableHmr = process.env['DISABLE_HMR'] === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
        ...(disableHmr ? { ws: false } : {}),
      },
      appType: 'spa',
    });

    if (disableHmr) {
      app.get('/@vite/client', async (_req: Request, res: Response, next) => {
        try {
          const result = await vite.transformRequest('/@vite/client');
          if (!result) {
            next();
            return;
          }
          const patchedCode = result.code.replace(
            'transport.connect(createHMRHandler(handleMessage));',
            '/* HMR WebSocket connection disabled via DISABLE_HMR=true */',
          );
          res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.send(patchedCode);
        } catch (err) {
          next(err);
        }
      });
    }

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const rawPort =
    process.env['NODE_ENV'] === 'production' && !process.env['NGINX_PORT']
      ? (process.env['PORT'] ?? '3000')
      : (process.env['DEFAULT_APP_PORT'] ?? '3000');
  const parsedPort = Number(rawPort);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3000;

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`PaySplit server running on http://0.0.0.0:${port}`);
  });
  httpServer.on('error', (err) => {
    console.error('PaySplit server listen error:', err.message);
    process.exit(1);
  });
}

startServer().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('Failed to start PaySplit server:', message);
  process.exit(1);
});
