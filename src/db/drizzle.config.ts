import fs from 'node:fs';
import { defineConfig } from 'drizzle-kit';
import * as dotenv from 'dotenv';

dotenv.config();

const PEM_CERT_BLOCK_REGEX =
  /-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END CERTIFICATE-----/g;

function isLocalOrSocketHost(host: string): boolean {
  return (
    host.startsWith('/') ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1'
  );
}

const SUPABASE_MIGRATION_ENV_KEYS = [
  'PAYSPLIT_SUPABASE_MIGRATION_HOST',
  'PAYSPLIT_SUPABASE_MIGRATION_PORT',
  'PAYSPLIT_SUPABASE_MIGRATION_USER',
  'PAYSPLIT_SUPABASE_MIGRATION_PASSWORD',
  'PAYSPLIT_SUPABASE_MIGRATION_DATABASE',
  'PAYSPLIT_SUPABASE_MIGRATION_SSL',
  'PAYSPLIT_SUPABASE_MIGRATION_SSL_CA',
] as const;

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

function assertValidPemCertificate(rawPem: string, sourceName: string): string {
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

  const matches = [...candidate.matchAll(PEM_CERT_BLOCK_REGEX)];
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

function parseOptionalPort(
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

function isSupabaseMigrationMode(env: NodeJS.ProcessEnv): boolean {
  const raw = env['PAYSPLIT_DB_PROVIDER']?.trim().toLowerCase();
  if (raw === 'supabase') {
    return true;
  }
  if (
    raw &&
    raw !== 'legacy' &&
    raw !== 'cloudsql' &&
    raw !== 'postgres'
  ) {
    throw new Error(
      'Invalid PAYSPLIT_DB_PROVIDER: expected "supabase" or unset/legacy.',
    );
  }
  return SUPABASE_MIGRATION_ENV_KEYS.some((key) => Boolean(env[key]?.trim()));
}

function resolveDrizzleCaCertificate(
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

function resolveSupabaseMigrationSslConfig(
  env: NodeJS.ProcessEnv = process.env,
): { rejectUnauthorized: true; ca: string } {
  const context = 'required for Supabase migrations';
  const rawSsl = requireNonEmptyEnv(
    env,
    'PAYSPLIT_SUPABASE_MIGRATION_SSL',
    context,
  ).toLowerCase();

  if (rawSsl !== 'true') {
    throw new Error(
      'Invalid PAYSPLIT_SUPABASE_MIGRATION_SSL: TLS is mandatory for Supabase migration connections and must be set to "true".',
    );
  }

  const inlineCa = requireNonEmptyEnv(
    env,
    'PAYSPLIT_SUPABASE_MIGRATION_SSL_CA',
    context,
  );
  return {
    rejectUnauthorized: true,
    ca: assertValidPemCertificate(
      inlineCa,
      'PAYSPLIT_SUPABASE_MIGRATION_SSL_CA',
    ),
  };
}

/**
 * Resolves TLS settings for Drizzle CLI commands (`migrate`, `introspect`, etc.):
 * - In Supabase migration mode (`PAYSPLIT_DB_PROVIDER=supabase` or any
 *   `PAYSPLIT_SUPABASE_MIGRATION_*` variable set), requires verified TLS using
 *   `PAYSPLIT_SUPABASE_MIGRATION_SSL="true"` and `PAYSPLIT_SUPABASE_MIGRATION_SSL_CA`
 *   exclusively, with zero fallback to legacy `SQL_*` or runtime `PAYSPLIT_DB_*` vars.
 * - In legacy local/test mode, Unix domain sockets and loopback hosts do not use
 *   TCP TLS; remote TCP hosts enforce `rejectUnauthorized: true`.
 */
export function resolveDrizzleSslConfig(
  host: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): false | { rejectUnauthorized: true; ca?: string } {
  if (isSupabaseMigrationMode(env)) {
    return resolveSupabaseMigrationSslConfig(env);
  }

  const trimmedHost = host?.trim();
  if (!trimmedHost || isLocalOrSocketHost(trimmedHost)) {
    return false;
  }

  const isProduction = env['NODE_ENV'] === 'production';
  const sqlSslRaw = env['SQL_SSL']?.trim().toLowerCase();

  if (sqlSslRaw === 'false') {
    if (isProduction) {
      throw new Error(
        'TLS is required for remote PostgreSQL migration connections in production (SQL_SSL=false is forbidden).',
      );
    }
    return false;
  }

  const ca = resolveDrizzleCaCertificate(env);
  return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
}

export function resolveDrizzleDbCredentials(
  env: NodeJS.ProcessEnv = process.env,
): {
  host: string;
  port?: number;
  user: string;
  password: string;
  database: string;
  ssl: false | { rejectUnauthorized: true; ca?: string };
} {
  if (isSupabaseMigrationMode(env)) {
    const context = 'required for Supabase migrations';
    const host = requireNonEmptyEnv(
      env,
      'PAYSPLIT_SUPABASE_MIGRATION_HOST',
      context,
    );
    if (isLocalOrSocketHost(host)) {
      throw new Error(
        'Invalid PAYSPLIT_SUPABASE_MIGRATION_HOST: Supabase migrations require a remote TCP hostname and forbid Unix socket or loopback hosts.',
      );
    }

    const rawPort = requireNonEmptyEnv(
      env,
      'PAYSPLIT_SUPABASE_MIGRATION_PORT',
      context,
    );
    const port = parseOptionalPort(rawPort, 'PAYSPLIT_SUPABASE_MIGRATION_PORT');
    const user = requireNonEmptyEnv(
      env,
      'PAYSPLIT_SUPABASE_MIGRATION_USER',
      context,
    );
    const password = requireNonEmptyEnv(
      env,
      'PAYSPLIT_SUPABASE_MIGRATION_PASSWORD',
      context,
    );
    const database = requireNonEmptyEnv(
      env,
      'PAYSPLIT_SUPABASE_MIGRATION_DATABASE',
      context,
    );

    return {
      host,
      port,
      user,
      password,
      database,
      ssl: resolveSupabaseMigrationSslConfig(env),
    };
  }

  const host = env['SQL_HOST']?.trim() ?? '';
  const port = parseOptionalPort(env['SQL_PORT'], 'SQL_PORT');
  const database = env['SQL_DB_NAME']?.trim() ?? '';
  const user = env['SQL_USER']?.trim() ?? '';
  const password = env['SQL_PASSWORD']?.trim() ?? '';

  return {
    host,
    ...(port ? { port } : {}),
    user,
    password,
    database,
    ssl: resolveDrizzleSslConfig(host, env),
  };
}

function resolveDefaultExportCredentials() {
  if (
    process.env['VITEST'] === 'true' &&
    isSupabaseMigrationMode(process.env) &&
    !process.env['PAYSPLIT_SUPABASE_MIGRATION_USER']?.trim()
  ) {
    // Allow unit tests to import helper exports from drizzle.config.ts without
    // requiring administrative migration credentials in the test runner env.
    return {
      host: '',
      user: '',
      password: '',
      database: '',
      ssl: false as const,
    };
  }
  return resolveDrizzleDbCredentials(process.env);
}

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  schemaFilter: ['public'],
  dbCredentials: resolveDefaultExportCredentials(),
  verbose: true,
});
