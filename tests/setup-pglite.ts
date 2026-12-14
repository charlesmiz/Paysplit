import { afterAll, beforeAll } from 'vitest';
import { setTestDbOverrideForVitest } from '../src/db/index.ts';
import {
  createIsolatedMigratedPgliteDb,
  type IsolatedMigratedTestDb,
} from './helpers/pglite-test-db.ts';

let isolatedDb: IsolatedMigratedTestDb | null = null;

beforeAll(async () => {
  if (process.env['PAYSPLIT_USE_EXTERNAL_DB'] === 'true') {
    return;
  }
  isolatedDb = await createIsolatedMigratedPgliteDb();
  setTestDbOverrideForVitest(isolatedDb.db);
}, 30_000);

afterAll(async () => {
  if (isolatedDb) {
    setTestDbOverrideForVitest(null);
    await isolatedDb.close();
    isolatedDb = null;
  }
});
