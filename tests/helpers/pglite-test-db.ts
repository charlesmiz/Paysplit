import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type { PaySplitDb } from '../../src/db/index.ts';
import * as schema from '../../src/db/schema.ts';

interface MigrationJournalEntry {
  idx: number;
  tag: string;
}

export interface LoadedMigrationFile {
  idx: number;
  tag: string;
  statements: string[];
}

export function loadVersionedMigrations(): LoadedMigrationFile[] {
  const drizzleDir = path.resolve(process.cwd(), 'drizzle');
  const journalPath = path.join(drizzleDir, 'meta', '_journal.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
    entries: MigrationJournalEntry[];
  };

  return journal.entries.map((entry) => {
    const sqlPath = path.join(drizzleDir, `${entry.tag}.sql`);
    const content = fs.readFileSync(sqlPath, 'utf8');
    const statements = content
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return {
      idx: entry.idx,
      tag: entry.tag,
      statements,
    };
  });
}

export interface IsolatedMigratedTestDb {
  pg: PGlite;
  db: PaySplitDb;
  close: () => Promise<void>;
}

/**
 * Provisions a fresh in-memory PostgreSQL (PGlite) database, replays the exact
 * versioned Drizzle SQL migrations (`0000` -> latest) inside one transaction
 * per migration file, creates the restricted non-owner `app_runtime_user` role
 * (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) mirroring Cloud SQL's
 * `ai_studio_app_user`, and activates `SET ROLE app_runtime_user` for all
 * runtime Drizzle queries.
 */
export async function createIsolatedMigratedPgliteDb(options?: {
  maxMigrationIdx?: number;
  activateRuntimeRole?: boolean;
}): Promise<IsolatedMigratedTestDb> {
  const pg = new PGlite();
  const migrations = loadVersionedMigrations();

  for (const migration of migrations) {
    if (
      options?.maxMigrationIdx !== undefined &&
      migration.idx > options.maxMigrationIdx
    ) {
      break;
    }
    await pg.transaction(async (tx) => {
      for (const stmt of migration.statements) {
        await tx.exec(stmt);
      }
    });
  }

  await pg.exec(`
    CREATE ROLE app_runtime_user NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    GRANT USAGE ON SCHEMA public TO app_runtime_user;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime_user;
  `);

  if (options?.activateRuntimeRole !== false) {
    await pg.exec(`SET ROLE app_runtime_user;`);
  }

  const db = drizzle(pg, { schema }) as unknown as PaySplitDb;

  return {
    pg,
    db,
    close: async () => {
      await pg.close();
    },
  };
}
