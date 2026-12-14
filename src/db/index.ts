import fs from 'node:fs';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export type PaySplitDb = NodePgDatabase<typeof schema>;
export type PaySplitDbTx = Parameters<Parameters<PaySplitDb['transaction']>[0]>[0];
export type PaySplitDbProvider = 'supabase' | 'legacy';

const PEM_CERT_BLOCK_REGEX =
  /-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END CERTIFICATE-----/g;

export function isLocalOrSocketHost(sqlHost: string): boolean {
  return (
    sqlHost.startsWith('/') ||
    sqlHost === 'localhost' ||
    sqlHost === '127.0.0.1' ||
    sqlHost === '::1'
  );
}

function stripOuterQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}

export function normalizePemCertificate(rawPem: string): string {
  let candidate = stripOuterQuotes(rawPem.trim())
    .replace(/\\+r\\+n/g, '\n')
    .replace(/\\+n/g, '\n')
    .replace(/\r\n/g, '\n');

  if (
    !candidate.includes('-----BEGIN CERTIFICATE-----') &&
    /^[A-Za-z0-9+/=\s]+$/.test(candidate)
  ) {
    try {
      const decoded = Buffer.from(
        candidate.replace(/\s+/g, ''),
        'base64',
      ).toString('utf8');
      if (
        decoded.includes('-----BEGIN CERTIFICATE-----') &&
        decoded.includes('-----END CERTIFICATE-----')
      ) {
        candidate = decoded.trim().replace(/\r\n/g, '\n');
      }
    } catch {
      // Fall through to strict PEM validation below
    }
  }

  return candidate;
}

export function assertValidPemCertificate(
  pem: string,
  sourceName: string,
): string {
  const normalized = normalizePemCertificate(pem);
  const matches = [...normalized.matchAll(PEM_CERT_BLOCK_REGEX)];
  const canonicalBlocks: string[] = [];

  for (const match of matches) {
    const compactBody = (match[1] ?? '').replace(/\s+/g, '');
    if (
      compactBody.length < 32 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(compactBody)
    ) {
      throw new Error(
        `Invalid ${sourceName}: expected a complete PEM-encoded X.509 certificate with BEGIN/END CERTIFICATE markers.`,
      );
    }
    const wrappedLines = compactBody.match(/.{1,64}/g)?.join('\n') ?? compactBody;
    canonicalBlocks.push(
      `-----BEGIN CERTIFICATE-----\n${wrappedLines}\n-----END CERTIFICATE-----`,
    );
  }

  if (canonicalBlocks.length === 0) {
    throw new Error(
      `Invalid ${sourceName}: expected a complete PEM-encoded X.509 certificate with BEGIN/END CERTIFICATE markers.`,
    );
  }

  return canonicalBlocks.join('\n');
}

export function resolveDbProvider(
  env: NodeJS.ProcessEnv = process.env,
): PaySplitDbProvider {
  const raw = env['PAYSPLIT_DB_PROVIDER']?.trim().toLowerCase();
  if (!raw || raw === 'legacy' || raw === 'cloudsql' || raw === 'postgres') {
    return 'legacy';
  }
  if (raw === 'supabase') {
    return 'supabase';
  }
  throw new Error(
    'Invalid PAYSPLIT_DB_PROVIDER: expected "supabase" or unset/legacy.',
  );
}

function requireNonEmptyEnv(
  env: NodeJS.ProcessEnv,
  envName: string,
  context: string,
): string {
  const value = env[envName]?.trim();
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${envName} (${context}).`,
    );
  }
  return value;
}

export function resolveCaCertificate(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const inlineCa = env['SQL_SSL_CA']?.trim();
  if (inlineCa) {
    return assertValidPemCertificate(inlineCa, 'SQL_SSL_CA');
  }

  const rootCertPath = env['PGSSLROOTCERT']?.trim();
  if (rootCertPath) {
    if (!fs.existsSync(rootCertPath)) {
      throw new Error(
        'Configured PGSSLROOTCERT certificate file does not exist.',
      );
    }
    const fileContents = fs.readFileSync(rootCertPath, 'utf8').trim();
    return assertValidPemCertificate(fileContents, 'PGSSLROOTCERT');
  }

  return undefined;
}

export function resolveSupabaseCaCertificate(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const inlineCa = requireNonEmptyEnv(
    env,
    'PAYSPLIT_DB_SSL_CA',
    'required when PAYSPLIT_DB_PROVIDER=supabase',
  );
  return assertValidPemCertificate(inlineCa, 'PAYSPLIT_DB_SSL_CA');
}

export function parseOptionalSqlPort(
  rawPort: string | undefined,
  envName: string,
): number | undefined {
  const trimmed = rawPort?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Invalid ${envName}: expected an integer TCP port between 1 and 65535.`,
    );
  }
  return parsed;
}

export function isServerlessRuntime(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env['NETLIFY'] === 'true' ||
    Boolean(env['AWS_LAMBDA_FUNCTION_NAME']) ||
    env['VERCEL'] === '1'
  );
}

export function resolvePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const provider = resolveDbProvider(env);
  if (provider === 'supabase') {
    const rawMax = env['PAYSPLIT_DB_POOL_MAX']?.trim();
    if (rawMax !== undefined && rawMax !== '') {
      const parsed = Number(rawMax);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(
          'Invalid PAYSPLIT_DB_POOL_MAX: expected a positive integer.',
        );
      }
      return parsed;
    }
    return isServerlessRuntime(env) ? 1 : 10;
  }

  const rawMax = env['SQL_POOL_MAX']?.trim();
  if (rawMax) {
    const parsed = Number(rawMax);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return isServerlessRuntime(env) ? 1 : 10;
}

export function resolveSupabaseSslConfig(
  env: NodeJS.ProcessEnv = process.env,
): { rejectUnauthorized: true; ca: string } {
  const rawSsl = env['PAYSPLIT_DB_SSL']?.trim().toLowerCase();
  if (rawSsl !== undefined && rawSsl !== '' && rawSsl !== 'true') {
    throw new Error(
      'Invalid PAYSPLIT_DB_SSL: TLS is mandatory when PAYSPLIT_DB_PROVIDER=supabase and cannot be disabled.',
    );
  }

  const ca = resolveSupabaseCaCertificate(env);
  return { rejectUnauthorized: true, ca };
}

export function resolveSslConfig(
  sqlHost: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): false | { rejectUnauthorized: true; ca?: string } {
  if (resolveDbProvider(env) === 'supabase') {
    return resolveSupabaseSslConfig(env);
  }

  const trimmedHost = sqlHost?.trim();
  if (!trimmedHost || isLocalOrSocketHost(trimmedHost)) {
    // Cloud SQL Auth Proxy Unix domain socket and local loopback do not use TCP TLS
    return false;
  }

  const isProduction = env['NODE_ENV'] === 'production';
  const sqlSslRaw = env['SQL_SSL']?.trim().toLowerCase();

  if (sqlSslRaw === 'false') {
    if (isProduction) {
      throw new Error(
        'TLS is required for remote PostgreSQL connections in production (SQL_SSL=false is forbidden).',
      );
    }
    return false;
  }

  const ca = resolveCaCertificate(env);
  return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
}

export function sanitizeDbErrorForLog(err: unknown): {
  name: string;
  code?: string;
  message: string;
} {
  const rawName = err instanceof Error ? err.name : 'DatabaseError';
  const rawCode =
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  const rawMessage = err instanceof Error ? err.message : String(err);

  const redactedMessage = rawMessage
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DATABASE_URI]')
    .replace(/(password\s*[:=]\s*)[^\s,;'"&]+/gi, '$1[REDACTED]')
    .replace(
      /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
      '[REDACTED_PEM]',
    );

  return rawCode
    ? { name: rawName, code: rawCode, message: redactedMessage }
    : { name: rawName, message: redactedMessage };
}

export function buildRuntimePoolConfig(
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  const isServerless = isServerlessRuntime(env);
  const provider = resolveDbProvider(env);

  if (provider === 'supabase') {
    const context = 'required when PAYSPLIT_DB_PROVIDER=supabase';
    const host = requireNonEmptyEnv(env, 'PAYSPLIT_DB_HOST', context);
    if (isLocalOrSocketHost(host)) {
      throw new Error(
        'Invalid PAYSPLIT_DB_HOST: Supabase mode requires a remote TCP hostname and forbids Unix socket or loopback hosts.',
      );
    }

    const rawPort = requireNonEmptyEnv(env, 'PAYSPLIT_DB_PORT', context);
    const port = parseOptionalSqlPort(rawPort, 'PAYSPLIT_DB_PORT');
    const user = requireNonEmptyEnv(env, 'PAYSPLIT_DB_USER', context);
    const password = requireNonEmptyEnv(env, 'PAYSPLIT_DB_PASSWORD', context);
    const database = requireNonEmptyEnv(env, 'PAYSPLIT_DB_NAME', context);

    return {
      host,
      port,
      user,
      password,
      database,
      ssl: resolveSupabaseSslConfig(env),
      max: resolvePoolMax(env),
      idleTimeoutMillis: isServerless ? 10000 : 30000,
      connectionTimeoutMillis: 15000,
    };
  }

  const sqlHost = env['SQL_HOST']?.trim() || undefined;
  const sqlPort = parseOptionalSqlPort(env['SQL_PORT'], 'SQL_PORT');

  return {
    host: sqlHost,
    ...(sqlPort ? { port: sqlPort } : {}),
    user: env['SQL_USER'],
    password: env['SQL_PASSWORD'],
    database: env['SQL_DB_NAME'],
    ssl: resolveSslConfig(sqlHost, env),
    max: resolvePoolMax(env),
    idleTimeoutMillis: isServerless ? 10000 : 30000,
    connectionTimeoutMillis: 15000,
  };
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildRuntimePoolConfig(process.env));

    global._postgresPool.on('error', (err) => {
      const safe = sanitizeDbErrorForLog(err);
      console.error('Unexpected error on idle SQL pool client:', safe);
    });
  }
  return global._postgresPool;
};

let _dbInstance: PaySplitDb | undefined;

export function getDb(): PaySplitDb {
  if (!_dbInstance) {
    _dbInstance = drizzle(createPool(), { schema });
  }
  return _dbInstance;
}

export const db: PaySplitDb = new Proxy({} as PaySplitDb, {
  get(_target, prop, receiver) {
    const instance = getDb();
    const value = Reflect.get(instance, prop, receiver);
    return typeof value === 'function' ? value.bind(instance) : value;
  },
});

let testDbOverride: PaySplitDb | null = null;

/**
 * Test-only hook (strictly blocked outside Vitest) allowing integration suites
 * to execute against an isolated PostgreSQL (PGlite) database replaying the
 * exact versioned SQL migrations under a restricted non-owner runtime role,
 * without touching the live Cloud SQL database.
 */
export function setTestDbOverrideForVitest(
  overrideDb: PaySplitDb | null,
): void {
  if (
    process.env['VITEST'] !== 'true' &&
    process.env['NODE_ENV'] !== 'test'
  ) {
    throw new Error('setTestDbOverrideForVitest is strictly restricted to test runs.');
  }
  testDbOverride = overrideDb;
}

/**
 * Executes a callback inside a PostgreSQL transaction with transaction-local
 * RLS session settings (`set_config(..., is_local = true)`), ensuring pooled
 * connections never bleed identity across concurrent requests.
 */
export async function withActorDbContext<T>(
  actor: { profileId?: string | null; role: 'customer' | 'admin' | 'super_admin' | 'system_auth' },
  fn: (tx: PaySplitDbTx) => Promise<T>,
): Promise<T> {
  const activeDb = testDbOverride ?? getDb();
  return activeDb.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('app.current_profile_id', ${actor.profileId ?? ''}, true)`,
    );
    await tx.execute(
      sql`SELECT set_config('app.current_role', ${actor.role}, true)`,
    );
    return fn(tx);
  });
}

export async function withSystemAuthDbContext<T>(
  fn: (tx: PaySplitDbTx) => Promise<T>,
): Promise<T> {
  return withActorDbContext({ profileId: '', role: 'system_auth' }, fn);
}
