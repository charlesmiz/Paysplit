import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const vercelBundle = require('../dist-api/index.cjs');
const app = vercelBundle.default || vercelBundle;

export default app;
