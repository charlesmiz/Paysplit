import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createExpressApp } from './src/app.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = createExpressApp();

  if (process.env['NODE_ENV'] !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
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

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`PaySplit server running on http://0.0.0.0:${port}`);
  });
  server.on('error', (err) => {
    console.error('PaySplit server listen error:', err.message);
    process.exit(1);
  });
}

startServer().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('Failed to start PaySplit server:', message);
  process.exit(1);
});
