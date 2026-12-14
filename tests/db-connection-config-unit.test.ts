import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildRuntimePoolConfig,
  createPool,
  normalizePemCertificate,
  resolvePoolMax,
  resolveSslConfig,
  sanitizeDbErrorForLog,
} from '../src/db/index.ts';
import {
  resolveDrizzleDbCredentials,
  resolveDrizzleSslConfig,
} from '../src/db/drizzle.config.ts';

const SAMPLE_CERT_BODY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtestOnlyNotReal12345';
const SAMPLE_PEM_MULTILINE = [
  '-----BEGIN CERTIFICATE-----',
  SAMPLE_CERT_BODY,
  '-----END CERTIFICATE-----',
].join('\n');
const SAMPLE_PEM_ESCAPED = `-----BEGIN CERTIFICATE-----\\n${SAMPLE_CERT_BODY}\\n-----END CERTIFICATE-----`;
const SAMPLE_PEM_CHAIN_ESCAPED = `${SAMPLE_PEM_ESCAPED}\\n${SAMPLE_PEM_ESCAPED}`;

const CLOUD_SQL_COLLISION_ENV: NodeJS.ProcessEnv = {
  SQL_HOST: '/app/cloudsql/legacy-project:europe-west2:ai-studio-legacy',
  SQL_PORT: '5432',
  SQL_USER: 'ai_studio_app_user',
  SQL_PASSWORD: 'cloudsql-overlaid-password',
  SQL_DB_NAME: 'cloud_sql_development_database',
  SQL_SSL: 'false',
  SQL_SSL_CA: 'INVALID_LEGACY_CA_SHOULD_BE_IGNORED',
  SQL_POOL_MAX: '25',
  SQL_ADMIN_HOST: '/app/cloudsql/legacy-project:europe-west2:ai-studio-legacy',
  SQL_ADMIN_PORT: '5432',
  SQL_ADMIN_USER: 'ai_studio_admin',
  SQL_ADMIN_PASSWORD: 'cloudsql-admin-password',
};

const VALID_SUPABASE_RUNTIME_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'development',
  PAYSPLIT_DB_PROVIDER: 'supabase',
  PAYSPLIT_DB_HOST: 'aws-1-eu-west-1.pooler.supabase.com',
  PAYSPLIT_DB_PORT: '6543',
  PAYSPLIT_DB_USER: 'paysplit_app.exampleprojectref',
  PAYSPLIT_DB_PASSWORD: 'restricted-runtime-password',
  PAYSPLIT_DB_NAME: 'postgres',
  PAYSPLIT_DB_SSL: 'true',
  PAYSPLIT_DB_SSL_CA: SAMPLE_PEM_ESCAPED,
  PAYSPLIT_DB_POOL_MAX: '1',
};

describe('PaySplit Isolated Supabase & Legacy Database Configuration', () => {
  it('1 & 2 & 4: Supabase mode uses PAYSPLIT_DB_* exclusively and Cloud SQL SQL_* variables cannot override it', () => {
    const combinedEnv: NodeJS.ProcessEnv = {
      ...CLOUD_SQL_COLLISION_ENV,
      ...VALID_SUPABASE_RUNTIME_ENV,
    };

    const poolCfg = buildRuntimePoolConfig(combinedEnv);

    expect(poolCfg.host).toBe('aws-1-eu-west-1.pooler.supabase.com');
    expect(poolCfg.port).toBe(6543);
    expect(poolCfg.user).toBe('paysplit_app.exampleprojectref');
    expect(poolCfg.password).toBe('restricted-runtime-password');
    expect(poolCfg.database).toBe('postgres');
    expect(poolCfg.max).toBe(1);
    expect(poolCfg.ssl).toEqual({
      rejectUnauthorized: true,
      ca: SAMPLE_PEM_MULTILINE,
    });
  });

  it('3: Supabase mode fails closed if required PAYSPLIT_DB_* vars are absent even when SQL_* Cloud SQL vars are populated', () => {
    const requiredKeys = [
      'PAYSPLIT_DB_HOST',
      'PAYSPLIT_DB_PORT',
      'PAYSPLIT_DB_USER',
      'PAYSPLIT_DB_PASSWORD',
      'PAYSPLIT_DB_NAME',
      'PAYSPLIT_DB_SSL_CA',
    ] as const;

    for (const missingKey of requiredKeys) {
      const env: NodeJS.ProcessEnv = {
        ...CLOUD_SQL_COLLISION_ENV,
        ...VALID_SUPABASE_RUNTIME_ENV,
      };
      delete env[missingKey];

      let thrown: Error | null = null;
      try {
        buildRuntimePoolConfig(env);
      } catch (err) {
        thrown = err as Error;
      }

      expect(thrown).not.toBeNull();
      expect(thrown?.message).toContain(missingKey);
      expect(thrown?.message).not.toContain('restricted-runtime-password');
      expect(thrown?.message).not.toContain('cloudsql-overlaid-password');
      expect(thrown?.message).not.toContain(SAMPLE_CERT_BODY);
    }

    // Never allow a Cloud SQL Unix socket or loopback host inside PAYSPLIT_DB_HOST
    expect(() =>
      buildRuntimePoolConfig({
        ...VALID_SUPABASE_RUNTIME_ENV,
        PAYSPLIT_DB_HOST: '/app/cloudsql/project:region:instance',
      }),
    ).toThrow(/Invalid PAYSPLIT_DB_HOST/);

    expect(() =>
      buildRuntimePoolConfig({
        ...VALID_SUPABASE_RUNTIME_ENV,
        PAYSPLIT_DB_HOST: 'localhost',
      }),
    ).toThrow(/Invalid PAYSPLIT_DB_HOST/);
  });

  it('5: TLS remains mandatory for Supabase and refuses plaintext fallback in every environment', () => {
    // Even in development, PAYSPLIT_DB_SSL=false must fail closed
    expect(() =>
      buildRuntimePoolConfig({
        ...VALID_SUPABASE_RUNTIME_ENV,
        NODE_ENV: 'development',
        PAYSPLIT_DB_SSL: 'false',
      }),
    ).toThrow(/Invalid PAYSPLIT_DB_SSL/);

    expect(() =>
      resolveSslConfig('aws-1-eu-west-1.pooler.supabase.com', {
        ...VALID_SUPABASE_RUNTIME_ENV,
        NODE_ENV: 'production',
        PAYSPLIT_DB_SSL: 'disable',
      }),
    ).toThrow(/Invalid PAYSPLIT_DB_SSL/);

    // Even if PAYSPLIT_DB_SSL is omitted, verified TLS with CA is still enforced
    const omittedSslEnv: NodeJS.ProcessEnv = { ...VALID_SUPABASE_RUNTIME_ENV };
    delete omittedSslEnv['PAYSPLIT_DB_SSL'];
    expect(buildRuntimePoolConfig(omittedSslEnv).ssl).toEqual({
      rejectUnauthorized: true,
      ca: SAMPLE_PEM_MULTILINE,
    });
  });

  it('6 & 7: accepts valid single/chained PEM certificates (including escaped \\n) and rejects malformed or missing PEM certificates safely', () => {
    expect(normalizePemCertificate(SAMPLE_PEM_ESCAPED)).toBe(
      SAMPLE_PEM_MULTILINE,
    );

    // Multiline PEM accepted
    expect(
      buildRuntimePoolConfig({
        ...VALID_SUPABASE_RUNTIME_ENV,
        PAYSPLIT_DB_SSL_CA: SAMPLE_PEM_MULTILINE,
      }).ssl,
    ).toEqual({
      rejectUnauthorized: true,
      ca: SAMPLE_PEM_MULTILINE,
    });

    // Multi-cert PEM chain with escaped \n accepted
    expect(
      buildRuntimePoolConfig({
        ...VALID_SUPABASE_RUNTIME_ENV,
        PAYSPLIT_DB_SSL_CA: SAMPLE_PEM_CHAIN_ESCAPED,
      }).ssl,
    ).toEqual({
      rejectUnauthorized: true,
      ca: `${SAMPLE_PEM_MULTILINE}\n${SAMPLE_PEM_MULTILINE}`,
    });

    // Single-line PEM with stripped newlines (HTML single-line secret input behavior)
    expect(
      buildRuntimePoolConfig({
        ...VALID_SUPABASE_RUNTIME_ENV,
        PAYSPLIT_DB_SSL_CA: `-----BEGIN CERTIFICATE-----${SAMPLE_CERT_BODY}-----END CERTIFICATE-----`,
      }).ssl,
    ).toEqual({
      rejectUnauthorized: true,
      ca: SAMPLE_PEM_MULTILINE,
    });

    // Single-line PEM with spaces replacing newlines and outer quotes
    expect(
      buildRuntimePoolConfig({
        ...VALID_SUPABASE_RUNTIME_ENV,
        PAYSPLIT_DB_SSL_CA: `"-----BEGIN CERTIFICATE----- ${SAMPLE_CERT_BODY.slice(0, 32)} ${SAMPLE_CERT_BODY.slice(32)} -----END CERTIFICATE-----"`,
      }).ssl,
    ).toEqual({
      rejectUnauthorized: true,
      ca: SAMPLE_PEM_MULTILINE,
    });

    // Base64-encoded PEM certificate accepted and decoded to canonical PEM
    expect(
      buildRuntimePoolConfig({
        ...VALID_SUPABASE_RUNTIME_ENV,
        PAYSPLIT_DB_SSL_CA: Buffer.from(SAMPLE_PEM_MULTILINE, 'utf8').toString(
          'base64',
        ),
      }).ssl,
    ).toEqual({
      rejectUnauthorized: true,
      ca: SAMPLE_PEM_MULTILINE,
    });

    // Raw base64 without BEGIN/END headers or truncated/empty PEM must fail without echoing certificate content
    const malformedSamples = [
      'RAW_BASE64_WITHOUT_PEM_MARKERS_SECRET_FRAGMENT_9911',
      '-----BEGIN CERTIFICATE-----\nshort\n-----END CERTIFICATE-----',
      `-----BEGIN CERTIFICATE-----\n${SAMPLE_CERT_BODY}`,
    ];

    for (const badCert of malformedSamples) {
      let thrown: Error | null = null;
      try {
        buildRuntimePoolConfig({
          ...VALID_SUPABASE_RUNTIME_ENV,
          PAYSPLIT_DB_SSL_CA: badCert,
        });
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown).not.toBeNull();
      expect(thrown?.message).toMatch(/Invalid PAYSPLIT_DB_SSL_CA/);
      expect(thrown?.message).not.toContain(badCert);
      expect(thrown?.message).not.toContain(SAMPLE_CERT_BODY);
    }

    // Legacy PGSSLROOTCERT missing file & invalid content fail closed
    const missingPath = path.join(
      os.tmpdir(),
      `non-existent-ca-${Date.now()}.crt`,
    );
    expect(() =>
      resolveSslConfig('db.example.com', {
        NODE_ENV: 'production',
        PGSSLROOTCERT: missingPath,
      }),
    ).toThrow(/Configured PGSSLROOTCERT certificate file does not exist/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paysplit-ca-test-'));
    try {
      const validFile = path.join(tmpDir, 'root.crt');
      fs.writeFileSync(validFile, SAMPLE_PEM_MULTILINE, 'utf8');
      expect(
        resolveSslConfig('db.example.com', {
          NODE_ENV: 'production',
          PGSSLROOTCERT: validFile,
        }),
      ).toEqual({
        rejectUnauthorized: true,
        ca: SAMPLE_PEM_MULTILINE,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('8: uses PAYSPLIT_SUPABASE_MIGRATION_* exclusively and blocks PAYSPLIT_DB_ADMIN_*, SQL_ADMIN_*, and Cloud SQL overrides', () => {
    const validMigrationEnv: NodeJS.ProcessEnv = {
      PAYSPLIT_SUPABASE_MIGRATION_HOST: 'db.exampleprojectref.supabase.co',
      PAYSPLIT_SUPABASE_MIGRATION_PORT: '5432',
      PAYSPLIT_SUPABASE_MIGRATION_USER: 'postgres',
      PAYSPLIT_SUPABASE_MIGRATION_PASSWORD: 'fresh-migration-password',
      PAYSPLIT_SUPABASE_MIGRATION_DATABASE: 'postgres',
      PAYSPLIT_SUPABASE_MIGRATION_SSL: 'true',
      PAYSPLIT_SUPABASE_MIGRATION_SSL_CA: SAMPLE_PEM_ESCAPED,
    };

    const staleAdminEnv: NodeJS.ProcessEnv = {
      PAYSPLIT_DB_ADMIN_HOST: 'aws-1-eu-west-1.pooler.supabase.com',
      PAYSPLIT_DB_ADMIN_PORT: '6543',
      PAYSPLIT_DB_ADMIN_USER: 'stale_admin_user',
      PAYSPLIT_DB_ADMIN_PASSWORD: 'stale-admin-password',
    };

    // Runtime pool works with zero migration vars and ignores both fresh & stale migration vars
    const runtimeWithoutMigration = buildRuntimePoolConfig(
      VALID_SUPABASE_RUNTIME_ENV,
    );
    expect(runtimeWithoutMigration.user).toBe('paysplit_app.exampleprojectref');
    expect(runtimeWithoutMigration.port).toBe(6543);

    const runtimeWithMigrationPresent = buildRuntimePoolConfig({
      ...CLOUD_SQL_COLLISION_ENV,
      ...VALID_SUPABASE_RUNTIME_ENV,
      ...staleAdminEnv,
      ...validMigrationEnv,
    });
    expect(runtimeWithMigrationPresent.host).toBe(
      'aws-1-eu-west-1.pooler.supabase.com',
    );
    expect(runtimeWithMigrationPresent.user).toBe(
      'paysplit_app.exampleprojectref',
    );
    expect(runtimeWithMigrationPresent.password).toBe(
      'restricted-runtime-password',
    );
    expect(runtimeWithMigrationPresent.port).toBe(6543);
    expect(runtimeWithMigrationPresent.database).toBe('postgres');

    // Drizzle migration config uses PAYSPLIT_SUPABASE_MIGRATION_* exclusively and ignores stale PAYSPLIT_DB_ADMIN_*, SQL_ADMIN_*, SQL_*, and runtime PAYSPLIT_DB_* vars
    const migrationCreds = resolveDrizzleDbCredentials({
      ...CLOUD_SQL_COLLISION_ENV,
      ...VALID_SUPABASE_RUNTIME_ENV,
      ...staleAdminEnv,
      ...validMigrationEnv,
    });
    expect(migrationCreds).toEqual({
      host: 'db.exampleprojectref.supabase.co',
      port: 5432,
      user: 'postgres',
      password: 'fresh-migration-password',
      database: 'postgres',
      ssl: {
        rejectUnauthorized: true,
        ca: SAMPLE_PEM_MULTILINE,
      },
    });

    // Missing ANY of the 7 PAYSPLIT_SUPABASE_MIGRATION_* variables must fail closed with the exact missing key name
    // even when old PAYSPLIT_DB_ADMIN_*, SQL_ADMIN_*, SQL_*, and PAYSPLIT_DB_* vars are all populated.
    const requiredMigrationKeys = [
      'PAYSPLIT_SUPABASE_MIGRATION_HOST',
      'PAYSPLIT_SUPABASE_MIGRATION_PORT',
      'PAYSPLIT_SUPABASE_MIGRATION_USER',
      'PAYSPLIT_SUPABASE_MIGRATION_PASSWORD',
      'PAYSPLIT_SUPABASE_MIGRATION_DATABASE',
      'PAYSPLIT_SUPABASE_MIGRATION_SSL',
      'PAYSPLIT_SUPABASE_MIGRATION_SSL_CA',
    ] as const;

    for (const missingKey of requiredMigrationKeys) {
      const env: NodeJS.ProcessEnv = {
        ...CLOUD_SQL_COLLISION_ENV,
        ...VALID_SUPABASE_RUNTIME_ENV,
        ...staleAdminEnv,
        ...validMigrationEnv,
      };
      delete env[missingKey];

      let thrown: Error | null = null;
      try {
        resolveDrizzleDbCredentials(env);
      } catch (err) {
        thrown = err as Error;
      }

      expect(thrown).not.toBeNull();
      expect(thrown?.message).toContain(missingKey);
      expect(thrown?.message).not.toContain('fresh-migration-password');
      expect(thrown?.message).not.toContain('stale-admin-password');
      expect(thrown?.message).not.toContain('cloudsql-admin-password');
      expect(thrown?.message).not.toContain(SAMPLE_CERT_BODY);
    }

    // Cloud SQL Unix socket and loopback hosts are forbidden in Supabase migration mode
    expect(() =>
      resolveDrizzleDbCredentials({
        ...validMigrationEnv,
        PAYSPLIT_SUPABASE_MIGRATION_HOST:
          '/app/cloudsql/legacy-project:europe-west2:ai-studio-legacy',
      }),
    ).toThrow(/Invalid PAYSPLIT_SUPABASE_MIGRATION_HOST/);

    expect(() =>
      resolveDrizzleDbCredentials({
        ...validMigrationEnv,
        PAYSPLIT_SUPABASE_MIGRATION_HOST: 'localhost',
      }),
    ).toThrow(/Invalid PAYSPLIT_SUPABASE_MIGRATION_HOST/);

    // TLS verification cannot be disabled in Supabase migration mode and rejects malformed certs safely
    expect(() =>
      resolveDrizzleDbCredentials({
        ...validMigrationEnv,
        PAYSPLIT_SUPABASE_MIGRATION_SSL: 'false',
      }),
    ).toThrow(/Invalid PAYSPLIT_SUPABASE_MIGRATION_SSL/);

    expect(() =>
      resolveDrizzleDbCredentials({
        ...validMigrationEnv,
        PAYSPLIT_SUPABASE_MIGRATION_SSL_CA: 'NOT_A_VALID_PEM_CERT_SECRET',
      }),
    ).toThrow(/Invalid PAYSPLIT_SUPABASE_MIGRATION_SSL_CA/);
  });

  it('8b: ensures migration credentials never enter runtime DB config, frontend source files, or Vite config', () => {
    const forbiddenTokens = [
      'PAYSPLIT_DB_ADMIN_HOST',
      'PAYSPLIT_DB_ADMIN_PORT',
      'PAYSPLIT_DB_ADMIN_USER',
      'PAYSPLIT_DB_ADMIN_PASSWORD',
      'SQL_ADMIN_HOST',
      'SQL_ADMIN_PORT',
      'SQL_ADMIN_USER',
      'SQL_ADMIN_PASSWORD',
    ];

    // src/db/drizzle.config.ts must contain zero obsolete admin aliases
    const drizzleConfigSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/db/drizzle.config.ts'),
      'utf8',
    );
    for (const token of forbiddenTokens) {
      expect(drizzleConfigSource).not.toContain(token);
    }

    // src/db/index.ts and vite.config.ts must never reference migration credentials or obsolete admin vars
    const runtimeDbSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/db/index.ts'),
      'utf8',
    );
    const viteConfigSource = fs.readFileSync(
      path.resolve(process.cwd(), 'vite.config.ts'),
      'utf8',
    );
    for (const source of [runtimeDbSource, viteConfigSource]) {
      expect(source).not.toContain('PAYSPLIT_SUPABASE_MIGRATION_');
      for (const token of forbiddenTokens) {
        expect(source).not.toContain(token);
      }
    }

    // Walk all files in src/ (excluding src/db/drizzle.config.ts) to ensure no frontend or runtime file references migration secrets or imports drizzle.config.ts
    const collectFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectFiles(fullPath));
        } else if (/\.(ts|tsx|js|jsx|html)$/.test(entry.name)) {
          results.push(fullPath);
        }
      }
      return results;
    };

    const srcDir = path.resolve(process.cwd(), 'src');
    const drizzleConfigPath = path.resolve(srcDir, 'db/drizzle.config.ts');
    for (const filePath of collectFiles(srcDir)) {
      if (filePath === drizzleConfigPath) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      expect(content).not.toContain('PAYSPLIT_SUPABASE_MIGRATION_');
      expect(content).not.toContain('drizzle.config');
      for (const token of forbiddenTokens) {
        expect(content).not.toContain(token);
      }
    }
  });

  it('9: preserves legacy local/non-Supabase test configurations when PAYSPLIT_DB_PROVIDER is unset without SQL_ADMIN_* overrides', () => {
    const cloudSqlSocket =
      '/app/cloudsql/project-id:europe-west2:ai-studio-instance';

    expect(resolveSslConfig(cloudSqlSocket, { NODE_ENV: 'production' })).toBe(
      false,
    );
    expect(resolveSslConfig('localhost', { NODE_ENV: 'development' })).toBe(
      false,
    );
    expect(
      resolveDrizzleSslConfig(cloudSqlSocket, { NODE_ENV: 'production' }),
    ).toBe(false);

    const legacyPoolCfg = buildRuntimePoolConfig({
      NODE_ENV: 'production',
      SQL_HOST: cloudSqlSocket,
      SQL_USER: 'app_user',
      SQL_PASSWORD: 'legacy-test-password',
      SQL_DB_NAME: 'cloud_sql_development_database',
    });
    expect(legacyPoolCfg.host).toBe(cloudSqlSocket);
    expect(legacyPoolCfg.port).toBeUndefined();
    expect(legacyPoolCfg.ssl).toBe(false);

    // Even in legacy non-Supabase mode, obsolete SQL_ADMIN_* vars are completely ignored
    const legacyMigrationCreds = resolveDrizzleDbCredentials({
      NODE_ENV: 'production',
      SQL_HOST: 'db.legacy.example.com',
      SQL_PORT: '5432',
      SQL_USER: 'legacy_app',
      SQL_PASSWORD: 'legacy-app-password',
      SQL_DB_NAME: 'legacy_db',
      SQL_ADMIN_HOST: 'stale.sql-admin.example.com',
      SQL_ADMIN_PORT: '9999',
      SQL_ADMIN_USER: 'stale_sql_admin',
      SQL_ADMIN_PASSWORD: 'stale-sql-admin-password',
      SQL_SSL_CA: SAMPLE_PEM_ESCAPED,
    });
    expect(legacyMigrationCreds).toEqual({
      host: 'db.legacy.example.com',
      port: 5432,
      user: 'legacy_app',
      password: 'legacy-app-password',
      database: 'legacy_db',
      ssl: {
        rejectUnauthorized: true,
        ca: SAMPLE_PEM_MULTILINE,
      },
    });
  });

  it('10: defaults pool max to 1 in serverless mode (ignoring SQL_POOL_MAX in Supabase mode) and keeps singleton pool at module scope', () => {
    // Supabase serverless defaults to 1 even if legacy SQL_POOL_MAX is 25
    expect(
      resolvePoolMax({
        PAYSPLIT_DB_PROVIDER: 'supabase',
        NETLIFY: 'true',
        SQL_POOL_MAX: '25',
      }),
    ).toBe(1);
    expect(
      resolvePoolMax({
        PAYSPLIT_DB_PROVIDER: 'supabase',
        AWS_LAMBDA_FUNCTION_NAME: 'paysplit-api',
      }),
    ).toBe(1);
    expect(
      resolvePoolMax({
        PAYSPLIT_DB_PROVIDER: 'supabase',
        VERCEL: '1',
      }),
    ).toBe(1);

    // Explicit PAYSPLIT_DB_POOL_MAX overrides default
    expect(
      resolvePoolMax({
        PAYSPLIT_DB_PROVIDER: 'supabase',
        NETLIFY: 'true',
        PAYSPLIT_DB_POOL_MAX: '3',
      }),
    ).toBe(3);

    // Invalid PAYSPLIT_DB_POOL_MAX fails closed
    expect(() =>
      resolvePoolMax({
        PAYSPLIT_DB_PROVIDER: 'supabase',
        PAYSPLIT_DB_POOL_MAX: '0',
      }),
    ).toThrow(/Invalid PAYSPLIT_DB_POOL_MAX/);

    // Legacy serverless default is also 1
    expect(resolvePoolMax({ NETLIFY: 'true' })).toBe(1);
    expect(resolvePoolMax({})).toBe(10);

    // Singleton pool at module scope
    const poolA = createPool();
    const poolB = createPool();
    expect(poolA).toBe(poolB);
  });

  it('11: redacts passwords, connection URIs, and PEM certificates from logs and loads dotenv before app import in server.ts', () => {
    const rawErr = Object.assign(
      new Error(
        `Connection failed for postgresql://paysplit_app:SuperSecretPw123@aws-1-eu-west-1.pooler.supabase.com:6543/postgres password=AnotherSecret456 cert=${SAMPLE_PEM_MULTILINE}`,
      ),
      { code: 'SELF_SIGNED_CERT_IN_CHAIN' },
    );

    const sanitized = sanitizeDbErrorForLog(rawErr);
    expect(sanitized.code).toBe('SELF_SIGNED_CERT_IN_CHAIN');
    expect(sanitized.message).not.toContain('SuperSecretPw123');
    expect(sanitized.message).not.toContain('AnotherSecret456');
    expect(sanitized.message).not.toContain(SAMPLE_CERT_BODY);
    expect(sanitized.message).toContain('[REDACTED_DATABASE_URI]');
    expect(sanitized.message).toContain('password=[REDACTED]');
    expect(sanitized.message).toContain('[REDACTED_PEM]');

    const serverSource = fs.readFileSync(
      path.resolve(process.cwd(), 'server.ts'),
      'utf8',
    );
    const dotenvIndex = serverSource.indexOf("import 'dotenv/config'");
    const appImportIndex = serverSource.indexOf("from './src/app.ts'");
    expect(dotenvIndex).toBeGreaterThanOrEqual(0);
    expect(appImportIndex).toBeGreaterThan(dotenvIndex);
  });
});
