import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveDrizzleSslConfig } from '../src/db/drizzle.config.ts';
import { resolveSslConfig } from '../src/db/index.ts';

interface JournalEntry {
  idx: number;
  tag: string;
}

function loadVersionedMigrationStatements(): {
  tags: string[];
  statements: string[];
} {
  const drizzleDir = path.resolve(process.cwd(), 'drizzle');
  const journalPath = path.join(drizzleDir, 'meta', '_journal.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
    entries: JournalEntry[];
  };

  const tags: string[] = [];
  const statements: string[] = [];

  for (const entry of journal.entries) {
    tags.push(entry.tag);
    const sqlPath = path.join(drizzleDir, `${entry.tag}.sql`);
    const content = fs.readFileSync(sqlPath, 'utf8');
    const chunks = content
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    statements.push(...chunks);
  }

  return { tags, statements };
}

describe('Phase 1 — Drizzle SQL Migrations, Constraints, RLS & SSL Hardening', () => {
  let pg: PGlite;

  beforeAll(async () => {
    pg = new PGlite();
    const { tags, statements } = loadVersionedMigrationStatements();
    expect(tags.length).toBeGreaterThanOrEqual(2);
    expect(tags[0]).toBe('0000_ancient_jack_murdock');

    for (const stmt of statements) {
      await pg.exec(stmt);
    }

    // Create a non-superuser runtime role mirroring Cloud SQL's `ai_studio_app_user`
    await pg.exec(`
      CREATE ROLE app_runtime_user NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      GRANT USAGE ON SCHEMA public TO app_runtime_user;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime_user;
    `);
  });

  afterAll(async () => {
    await pg.close();
  });

  it('applies 0000 + 0001 + 0002 + 0003 + 0004 migrations cleanly on a fresh PostgreSQL database with all 23 tables and RLS enabled', async () => {
    const tables = await pg.query<{ tablename: string; rowsecurity: boolean }>(`
      SELECT tablename, rowsecurity
      FROM pg_tables
      WHERE schemaname = 'public'
      ORDER BY tablename
    `);

    const expectedTables = [
      'allocation_executions',
      'auth_credentials',
      'auth_sessions',
      'auth_tokens',
      'beneficiaries',
      'beneficiary_payouts',
      'beneficiary_reservations',
      'kyc_audit_events',
      'kyc_verifications',
      'kyc_webhook_events',
      'ledger_accounts',
      'ledger_journals',
      'ledger_transactions',
      'onboarding_progress',
      'payment_webhook_events',
      'profiles',
      'rate_limit_buckets',
      'salary_collection_accounts',
      'salary_inflows',
      'salary_profiles',
      'split_rules',
      'user_roles',
      'wallets',
    ];

    expect(tables.rows.map((r) => r.tablename)).toEqual(expectedTables);
    for (const row of tables.rows) {
      expect(row.rowsecurity).toBe(true);
    }
  });

  it('installs all financial CHECK constraints and enforces them at the PostgreSQL layer', async () => {
    const checks = await pg.query<{ conname: string }>(`
      SELECT conname
      FROM pg_constraint
      WHERE contype = 'c'
        AND connamespace = 'public'::regnamespace
      ORDER BY conname
    `);
    const names = checks.rows.map((r) => r.conname);

    for (const requiredCheck of [
      'allocation_exec_conservation_check',
      'allocation_exec_inflow_positive',
      'allocation_exec_totals_non_negative',
      'beneficiary_payouts_amount_positive',
      'beneficiary_payouts_currency_valid',
      'beneficiary_payouts_fee_non_negative',
      'beneficiary_reservations_amount_positive',
      'ledger_accounts_currency_valid',
      'ledger_accounts_owner_scope_system',
      'ledger_accounts_provider_mode_valid',
      'ledger_journals_currency_valid',
      'ledger_tx_amount_positive',
      'ledger_tx_currency_valid',
      'ledger_tx_owner_scope_consistency',
      'salary_inflows_amount_positive',
      'salary_inflows_fee_non_negative',
      'salary_inflows_gross_positive',
      'salary_inflows_net_positive',
      'salary_profiles_expected_non_negative',
      'salary_profiles_payday_range',
      'split_rules_allocation_positive',
      'split_rules_destination_consistency',
      'split_rules_percentage_cap',
      'split_rules_priority_positive',
      'wallets_balance_non_negative',
      'wallets_target_positive',
    ]) {
      expect(names).toContain(requiredCheck);
    }

    // Seed a profile to test CHECK violations
    const profileRes = await pg.query<{ id: string }>(`
      INSERT INTO profiles (auth_user_id, email, first_name, last_name)
      VALUES ('auth-check-1', 'check-test@paysplit.test', 'Check', 'Test')
      RETURNING id
    `);
    const profileId = profileRes.rows[0]!.id;

    // Negative wallet balance rejected
    await expect(
      pg.query(
        `INSERT INTO wallets (profile_id, name, balance_minor) VALUES ($1, 'Bad Wallet', -100)`,
        [profileId],
      ),
    ).rejects.toThrow(/wallets_balance_non_negative/);

    // Zero or negative ledger transaction rejected
    await expect(
      pg.transaction(async (tx) => {
        const jRes = await tx.query<{ id: string }>(
          `INSERT INTO ledger_journals (journal_type, currency, status) VALUES ('salary_inflow', 'NGN', 'confirmed') RETURNING id`,
        );
        await tx.query(
          `INSERT INTO ledger_transactions (profile_id, owner_scope, journal_group_id, reference, direction, category, destination_type, destination_label, amount_minor)
           VALUES ($1, 'customer', $2, 'LED-ZERO', 'credit', 'Salary Inflow', 'salary_account', 'Account', 0)`,
          [profileId, jRes.rows[0]!.id],
        );
      }),
    ).rejects.toThrow(/ledger_tx_amount_positive/);

    // Percentage > 10000 bps (100%) rejected
    const walletRes = await pg.query<{ id: string }>(
      `INSERT INTO wallets (profile_id, name, balance_minor) VALUES ($1, 'Rent', 0) RETURNING id`,
      [profileId],
    );
    const walletId = walletRes.rows[0]!.id;

    await expect(
      pg.query(
        `INSERT INTO split_rules (profile_id, name, priority, destination_type, wallet_id, allocation_method, allocation_value)
         VALUES ($1, 'Over 100%', 1, 'wallet', $2, 'percentage', 10001)`,
        [profileId, walletId],
      ),
    ).rejects.toThrow(/split_rules_percentage_cap/);

    // Mismatched split rule destination (wallet type without wallet_id) rejected
    await expect(
      pg.query(
        `INSERT INTO split_rules (profile_id, name, priority, destination_type, wallet_id, beneficiary_id, allocation_method, allocation_value)
         VALUES ($1, 'Bad Dest', 1, 'wallet', NULL, NULL, 'fixed', 10000)`,
        [profileId],
      ),
    ).rejects.toThrow(/split_rules_destination_consistency/);

    // Invalid payday > 31 rejected
    await expect(
      pg.query(
        `INSERT INTO salary_profiles (profile_id, payday_day_of_month) VALUES ($1, 32)`,
        [profileId],
      ),
    ).rejects.toThrow(/salary_profiles_payday_range/);

    // Batch 3B: Conservation invariant violation on allocation_executions rejected
    const acctRes = await pg.query<{ id: string }>(
      `INSERT INTO salary_collection_accounts (profile_id, status) VALUES ($1, 'active') RETURNING id`,
      [profileId],
    );
    const inflowRes = await pg.query<{ id: string }>(
      `INSERT INTO salary_inflows (profile_id, salary_account_id, provider_name, provider_event_id, provider_transaction_ref, gross_amount_minor, provider_fee_minor, net_amount_minor, amount_minor, status)
       VALUES ($1, $2, 'hepaid', 'evt-chk-1', 'CHK-INF-1', 100000, 0, 100000, 100000, 'confirmed') RETURNING id`,
      [profileId, acctRes.rows[0]!.id],
    );
    await expect(
      pg.query(
        `INSERT INTO allocation_executions (
           profile_id, salary_account_id, inflow_id, inflow_provider_ref, status, inflow_net_amount_minor,
           total_wallet_allocated_minor, total_beneficiary_reserved_minor,
           total_allocated_minor, unallocated_remainder_minor, snapshot_json
         ) VALUES ($1, $2, $3, 'CHK-INF-1', 'completed', 100000, 60000, 30000, 90000, 5000, '{}'::jsonb)`,
        [profileId, acctRes.rows[0]!.id, inflowRes.rows[0]!.id],
      ),
    ).rejects.toThrow(/allocation_exec_conservation_check/);
  });

  it('enforces RLS for non-superuser runtime role on wallets, ledger_transactions, and salary_collection_accounts', async () => {
    const p1Res = await pg.query<{ id: string }>(`
      INSERT INTO profiles (auth_user_id, email, first_name, last_name)
      VALUES ('auth-rls-a', 'rls-a@paysplit.test', 'User', 'A')
      RETURNING id
    `);
    const p2Res = await pg.query<{ id: string }>(`
      INSERT INTO profiles (auth_user_id, email, first_name, last_name)
      VALUES ('auth-rls-b', 'rls-b@paysplit.test', 'User', 'B')
      RETURNING id
    `);
    const p1 = p1Res.rows[0]!.id;
    const p2 = p2Res.rows[0]!.id;

    const w1Res = await pg.query<{ id: string }>(
      `INSERT INTO wallets (profile_id, name, balance_minor) VALUES ($1, 'Funded Wallet', 50000) RETURNING id`,
      [p1],
    );
    const w1 = w1Res.rows[0]!.id;

    const clearingRes = await pg.query<{ id: string }>(`
      INSERT INTO ledger_accounts (code, name, account_class, normal_balance, account_type, owner_scope, provider_name, provider_product_id, provider_mode, currency, status)
      VALUES ('ASSET:PROVIDER_COLLECTION_CLEARING:HEPAID:DEFAULT:TEST:NGN', 'HEPAID Collection Clearing (Test · NGN)', 'asset', 'debit', 'provider_collection_clearing', 'system', 'hepaid', NULL, 'Test', 'NGN', 'active')
      RETURNING id
    `);
    const clearingId = clearingRes.rows[0]!.id;

    const l1 = await pg.transaction(async (tx) => {
      const jRes = await tx.query<{ id: string }>(
        `INSERT INTO ledger_journals (journal_type, currency, status) VALUES ('salary_inflow', 'NGN', 'confirmed') RETURNING id`,
      );
      const journalId = jRes.rows[0]!.id;
      await tx.query(
        `INSERT INTO ledger_transactions (profile_id, owner_scope, ledger_account_id, related_profile_id, journal_group_id, reference, direction, category, destination_type, destination_id, destination_label, amount_minor, status)
         VALUES (NULL, 'system', $1, $2, $3, 'LED-CLR-1', 'debit', 'Provider Collection Clearing', 'provider_collection_clearing', $1, 'HEPAID Collection Clearing', 50000, 'confirmed')`,
        [clearingId, p1, journalId],
      );
      const custLeg = await tx.query<{ id: string }>(
        `INSERT INTO ledger_transactions (profile_id, owner_scope, journal_group_id, reference, direction, category, destination_type, destination_label, amount_minor, status)
         VALUES ($1, 'customer', $2, 'LED-CONF-1', 'credit', 'Salary Inflow', 'salary_account', 'Salary Account', 50000, 'confirmed') RETURNING id`,
        [p1, journalId],
      );
      return custLeg.rows[0]!.id;
    });

    const acct1Res = await pg.query<{ id: string }>(
      `INSERT INTO salary_collection_accounts (profile_id, status) VALUES ($1, 'not_provisioned') RETURNING id`,
      [p1],
    );
    const inf1Res = await pg.query<{ id: string }>(
      `INSERT INTO salary_inflows (profile_id, salary_account_id, provider_name, provider_event_id, provider_transaction_ref, gross_amount_minor, provider_fee_minor, net_amount_minor, amount_minor, status)
       VALUES ($1, $2, 'hepaid', 'evt-rls-1', 'RLS-INF-1', 50000, 0, 50000, 50000, 'confirmed') RETURNING id`,
      [p1, acct1Res.rows[0]!.id],
    );
    const exec1Res = await pg.query<{ id: string }>(
      `INSERT INTO allocation_executions (
         profile_id, salary_account_id, inflow_id, inflow_provider_ref, status, inflow_net_amount_minor,
         total_wallet_allocated_minor, total_beneficiary_reserved_minor,
         total_allocated_minor, unallocated_remainder_minor, snapshot_json
       ) VALUES ($1, $2, $3, 'RLS-INF-1', 'completed', 50000, 50000, 0, 50000, 0, '{"immutable":true}'::jsonb)
       RETURNING id`,
      [p1, acct1Res.rows[0]!.id, inf1Res.rows[0]!.id],
    );
    const exec1 = exec1Res.rows[0]!.id;

    // Switch to non-superuser runtime role
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_runtime_user`);
      await tx.query(`SELECT set_config('app.current_profile_id', $1, true)`, [
        p1,
      ]);
      await tx.query(`SELECT set_config('app.current_role', 'customer', true)`);

      // Customer cannot see User B's profile
      const seenProfiles = await tx.query<{ id: string }>(
        `SELECT id FROM profiles WHERE id = $1`,
        [p2],
      );
      expect(seenProfiles.rows).toHaveLength(0);

      // Customer cannot insert wallet with non-zero initial balance
      await tx.exec(`SAVEPOINT sp_rls_wallet_insert`);
      await expect(
        tx.query(
          `INSERT INTO wallets (profile_id, name, balance_minor) VALUES ($1, 'Hacked', 999999)`,
          [p1],
        ),
      ).rejects.toThrow(/row-level security/);
      await tx.exec(`ROLLBACK TO SAVEPOINT sp_rls_wallet_insert`);

      // Customer CAN insert wallet with zero initial balance
      const zeroWallet = await tx.query<{ id: string }>(
        `INSERT INTO wallets (profile_id, name, balance_minor) VALUES ($1, 'Legit Zero', 0) RETURNING id`,
        [p1],
      );
      expect(zeroWallet.rows).toHaveLength(1);

      // Customer CANNOT update wallets (0 rows updated; balance_minor protected)
      const hackedUpdate = await tx.query<{ id: string }>(
        `UPDATE wallets SET balance_minor = 99999999 WHERE id = $1 RETURNING id`,
        [w1],
      );
      expect(hackedUpdate.rows).toHaveLength(0);

      // Customer CANNOT delete wallets directly
      const hackedDelete = await tx.query<{ id: string }>(
        `DELETE FROM wallets WHERE id = $1 RETURNING id`,
        [w1],
      );
      expect(hackedDelete.rows).toHaveLength(0);

      // Customer CANNOT update salary_collection_accounts directly
      const hackedAccountUpdate = await tx.query<{ id: string }>(
        `UPDATE salary_collection_accounts SET status = 'active' WHERE profile_id = $1 RETURNING id`,
        [p1],
      );
      expect(hackedAccountUpdate.rows).toHaveLength(0);

      // Customer CAN view own allocation_executions, but CANNOT mutate or delete them
      const ownExecs = await tx.query<{ id: string }>(
        `SELECT id FROM allocation_executions WHERE id = $1`,
        [exec1],
      );
      expect(ownExecs.rows).toHaveLength(1);

      const hackedExecUpdate = await tx.query<{ id: string }>(
        `UPDATE allocation_executions SET snapshot_json = '{"tampered":true}'::jsonb WHERE id = $1 RETURNING id`,
        [exec1],
      );
      expect(hackedExecUpdate.rows).toHaveLength(0);

      const hackedExecDelete = await tx.query<{ id: string }>(
        `DELETE FROM allocation_executions WHERE id = $1 RETURNING id`,
        [exec1],
      );
      expect(hackedExecDelete.rows).toHaveLength(0);
    });

    // Customer B CANNOT see Customer A's allocation_executions under RLS
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_runtime_user`);
      await tx.query(`SELECT set_config('app.current_profile_id', $1, true)`, [
        p2,
      ]);
      await tx.query(`SELECT set_config('app.current_role', 'customer', true)`);

      const leakedExecs = await tx.query<{ id: string }>(
        `SELECT id FROM allocation_executions WHERE id = $1`,
        [exec1],
      );
      expect(leakedExecs.rows).toHaveLength(0);
    });

    // Even under system_auth, confirmed ledger rows AND completed allocation_executions are immutable AND funded wallets cannot be deleted
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_runtime_user`);
      await tx.query(`SELECT set_config('app.current_profile_id', '', true)`);
      await tx.query(
        `SELECT set_config('app.current_role', 'system_auth', true)`,
      );

      const confirmedMutate = await tx.query<{ id: string }>(
        `UPDATE ledger_transactions SET amount_minor = 1 WHERE id = $1 RETURNING id`,
        [l1],
      );
      expect(confirmedMutate.rows).toHaveLength(0);

      const completedExecMutate = await tx.query<{ id: string }>(
        `UPDATE allocation_executions SET snapshot_json = '{"rewritten":true}'::jsonb WHERE id = $1 RETURNING id`,
        [exec1],
      );
      expect(completedExecMutate.rows).toHaveLength(0);

      const fundedDelete = await tx.query<{ id: string }>(
        `DELETE FROM wallets WHERE id = $1 RETURNING id`,
        [w1],
      );
      expect(fundedDelete.rows).toHaveLength(0);
    });
  });

  it('enforces verified TLS on remote TCP hosts and never uses rejectUnauthorized: false', () => {
    expect(resolveSslConfig('/cloudsql/project:region:instance')).toBe(false);
    expect(resolveSslConfig('localhost')).toBe(false);
    expect(resolveSslConfig('127.0.0.1')).toBe(false);
    expect(resolveDrizzleSslConfig('/cloudsql/project:region:instance')).toBe(
      false,
    );
    expect(resolveDrizzleSslConfig('localhost')).toBe(false);

    const prevSqlSsl = process.env['SQL_SSL'];
    delete process.env['SQL_SSL'];
    try {
      const runtimeRemote = resolveSslConfig('34.12.34.56');
      const drizzleRemote = resolveDrizzleSslConfig('db.example.com');
      expect(runtimeRemote).toEqual(
        expect.objectContaining({ rejectUnauthorized: true }),
      );
      expect(drizzleRemote).toEqual(
        expect.objectContaining({ rejectUnauthorized: true }),
      );
    } finally {
      if (prevSqlSsl !== undefined) {
        process.env['SQL_SSL'] = prevSqlSsl;
      }
    }
  });

  it('aborts migration 0003 safely without modifying records if pre-existing financial rows are present', async () => {
    const guardedPg = new PGlite();
    try {
      const drizzleDir = path.resolve(process.cwd(), 'drizzle');
      const journalPath = path.join(drizzleDir, 'meta', '_journal.json');
      const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
        entries: JournalEntry[];
      };

      // Apply 0000 -> 0002 (pre-remediation schema)
      for (const entry of journal.entries.filter((e) => e.idx <= 2)) {
        const content = fs.readFileSync(
          path.join(drizzleDir, `${entry.tag}.sql`),
          'utf8',
        );
        const chunks = content
          .split('--> statement-breakpoint')
          .map((s) => s.trim())
          .filter(Boolean);
        await guardedPg.transaction(async (tx) => {
          for (const stmt of chunks) {
            await tx.exec(stmt);
          }
        });
      }

      // Insert a pre-existing confirmed financial record before 0003
      const pRes = await guardedPg.query<{ id: string }>(`
        INSERT INTO profiles (auth_user_id, email, first_name, last_name)
        VALUES ('auth-legacy-1', 'legacy@paysplit.test', 'Legacy', 'User')
        RETURNING id
      `);
      await guardedPg.query(
        `INSERT INTO ledger_transactions (profile_id, reference, direction, category, destination_type, destination_label, amount_minor, status)
         VALUES ($1, 'LEGACY-LED-1', 'credit', 'Salary Inflow', 'salary_account', 'Salary Account', 250000, 'confirmed')`,
        [pRes.rows[0]!.id],
      );

      // Attempting to apply 0003 MUST abort cleanly at the pre-flight guard
      const m0003 = journal.entries.find((e) => e.idx === 3)!;
      const m0003Chunks = fs
        .readFileSync(path.join(drizzleDir, `${m0003.tag}.sql`), 'utf8')
        .split('--> statement-breakpoint')
        .map((s) => s.trim())
        .filter(Boolean);

      await expect(
        guardedPg.transaction(async (tx) => {
          for (const stmt of m0003Chunks) {
            await tx.exec(stmt);
          }
        }),
      ).rejects.toThrow(/MIGRATION_ABORTED_EXISTING_FINANCIAL_RECORDS/);

      // Existing record remains completely untouched
      const surviving = await guardedPg.query<{ reference: string }>(
        `SELECT reference FROM ledger_transactions`,
      );
      expect(surviving.rows).toEqual([{ reference: 'LEGACY-LED-1' }]);
    } finally {
      await guardedPg.close();
    }
  });
});
