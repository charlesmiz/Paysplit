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

  it('applies 0000 -> 0011 migrations cleanly on a fresh PostgreSQL database with all 26 tables and RLS enabled', async () => {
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
      'notification_deliveries',
      'onboarding_progress',
      'payment_webhook_events',
      'profiles',
      'rate_limit_buckets',
      'salary_collection_accounts',
      'salary_inflows',
      'salary_profiles',
      'sandbox_funding_requests',
      'split_rules',
      'user_roles',
      'wallet_withdrawals',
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
      'notification_deliveries_attempt_positive',
      'notification_deliveries_status_valid',
      'wallet_withdrawals_amount_positive',
      'wallet_withdrawals_fee_non_negative',
      'wallet_withdrawals_currency_valid',
      'wallet_withdrawals_balances_non_negative',
      'salary_inflows_amount_positive',
      'salary_inflows_fee_non_negative',
      'salary_inflows_gross_positive',
      'salary_inflows_net_positive',
      'salary_profiles_expected_non_negative',
      'salary_profiles_payday_range',
      'sandbox_funding_requests_amount_bounds',
      'sandbox_funding_requests_approved_consistency',
      'sandbox_funding_requests_credited_consistency',
      'sandbox_funding_requests_currency_valid',
      'sandbox_funding_requests_reason_non_empty',
      'sandbox_funding_requests_rejected_consistency',
      'split_rules_allocation_positive',
      'split_rules_destination_consistency',
      'split_rules_percentage_cap',
      'split_rules_priority_range',
      'wallets_balance_non_negative',
      'wallets_description_length_check',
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

    // Migration 0010: Priority outside 1..10 rejected
    await expect(
      pg.query(
        `INSERT INTO split_rules (profile_id, name, priority, destination_type, wallet_id, allocation_method, allocation_value)
         VALUES ($1, 'Zero Priority', 0, 'wallet', $2, 'fixed', 10000)`,
        [profileId, walletId],
      ),
    ).rejects.toThrow(/split_rules_priority_range/);

    await expect(
      pg.query(
        `INSERT INTO split_rules (profile_id, name, priority, destination_type, wallet_id, allocation_method, allocation_value)
         VALUES ($1, 'Too High Priority', 11, 'wallet', $2, 'fixed', 10000)`,
        [profileId, walletId],
      ),
    ).rejects.toThrow(/split_rules_priority_range/);

    // Migration 0010: Wallet description > 200 chars rejected
    await expect(
      pg.query(
        `INSERT INTO wallets (profile_id, name, description, balance_minor) VALUES ($1, 'Long Desc', $2, 0)`,
        [profileId, 'x'.repeat(201)],
      ),
    ).rejects.toThrow(/wallets_description_length_check/);

    // Migration 0010: Draft split_rule_status and closed account_status enum values permitted
    const draftRuleRes = await pg.query<{ status: string }>(
      `INSERT INTO split_rules (profile_id, name, priority, destination_type, wallet_id, allocation_method, allocation_value, status)
       VALUES ($1, 'Draft Check Rule', 10, 'wallet', $2, 'fixed', 5000, 'draft') RETURNING status`,
      [profileId, walletId],
    );
    expect(draftRuleRes.rows[0]?.status).toBe('draft');
    await pg.query(`DELETE FROM split_rules WHERE profile_id = $1`, [profileId]);

    const closedProfileRes = await pg.query<{ account_status: string }>(
      `INSERT INTO profiles (auth_user_id, email, first_name, last_name, account_status, closed_at)
       VALUES ('auth-closed-chk', 'closed-chk@paysplit.test', 'Closed', 'User', 'closed', NOW()) RETURNING account_status`,
    );
    expect(closedProfileRes.rows[0]?.account_status).toBe('closed');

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

    // Migration 0006 & 0007: Sandbox funding request CHECK constraints (non-positive amount, nullable pending salary_account_id, credited requires inflow + salary_account_id)
    await expect(
      pg.query(
        `INSERT INTO sandbox_funding_requests (
           profile_id, salary_account_id, amount_minor, currency, reason, status, idempotency_reference
         ) VALUES ($1, $2, 0, 'NGN', 'Zero amount test', 'pending', 'REQ-CHK-ZERO')`,
        [profileId, acctRes.rows[0]!.id],
      ),
    ).rejects.toThrow(/sandbox_funding_requests_amount_bounds/);

    await expect(
      pg.query(
        `INSERT INTO sandbox_funding_requests (
           profile_id, salary_account_id, amount_minor, currency, reason, status, idempotency_reference
         ) VALUES ($1, $2, 50000, 'NGN', 'Credited without inflow test', 'credited', 'REQ-CHK-NOINF')`,
        [profileId, acctRes.rows[0]!.id],
      ),
    ).rejects.toThrow(/sandbox_funding_requests_credited_consistency/);

    // Migration 0007: Pending request with NULL salary_account_id is permitted
    const nullablePending = await pg.query<{ id: string; salary_account_id: string | null }>(
      `INSERT INTO sandbox_funding_requests (
         profile_id, salary_account_id, amount_minor, currency, reason, status, idempotency_reference
       ) VALUES ($1, NULL, 75000, 'NGN', 'Pending before provisioning', 'pending', 'REQ-CHK-NULLACCT')
       RETURNING id, salary_account_id`,
      [profileId],
    );
    expect(nullablePending.rows).toHaveLength(1);
    expect(nullablePending.rows[0]!.salary_account_id).toBeNull();

    // Migration 0007: Credited request with NULL salary_account_id is strictly rejected at DB layer
    await expect(
      pg.query(
        `INSERT INTO sandbox_funding_requests (
           profile_id, salary_account_id, amount_minor, currency, reason, status, idempotency_reference,
           reviewed_by_profile_id, reviewed_at, approved_at, credited_at, inflow_id, provider_transaction_ref
         ) VALUES ($1, NULL, 75000, 'NGN', 'Credited without account', 'credited', 'REQ-CHK-CREDNULL', $1, now(), now(), now(), $2, 'SBOX-CHK-CREDNULL')`,
        [profileId, inflowRes.rows[0]!.id],
      ),
    ).rejects.toThrow(/sandbox_funding_requests_credited_consistency/);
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

    // Migration 0006: RLS on sandbox_funding_requests (owner-only read, no customer direct insert/update/delete, terminal immutability)
    const pendingReqRes = await pg.query<{ id: string }>(
      `INSERT INTO sandbox_funding_requests (
         profile_id, salary_account_id, amount_minor, currency, reason, status, idempotency_reference
       ) VALUES ($1, $2, 250000, 'NGN', 'RLS pending request', 'pending', 'REQ-RLS-PEND-1')
       RETURNING id`,
      [p1, acct1Res.rows[0]!.id],
    );
    const pendingReqId = pendingReqRes.rows[0]!.id;

    const rejectedReqRes = await pg.query<{ id: string }>(
      `INSERT INTO sandbox_funding_requests (
         profile_id, salary_account_id, amount_minor, currency, reason, status, idempotency_reference,
         reviewed_by_profile_id, reviewed_at, rejected_at, rejection_reason
       ) VALUES ($1, $2, 100000, 'NGN', 'RLS rejected request', 'rejected', 'REQ-RLS-REJ-1', $3, now(), now(), 'Not approved')
       RETURNING id`,
      [p1, acct1Res.rows[0]!.id, p2],
    );
    const rejectedReqId = rejectedReqRes.rows[0]!.id;

    // Customer A can read own requests, CANNOT directly insert, update, or delete
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_runtime_user`);
      await tx.query(`SELECT set_config('app.current_profile_id', $1, true)`, [p1]);
      await tx.query(`SELECT set_config('app.current_role', 'customer', true)`);

      const ownReqs = await tx.query<{ id: string }>(
        `SELECT id FROM sandbox_funding_requests WHERE id = $1`,
        [pendingReqId],
      );
      expect(ownReqs.rows).toHaveLength(1);

      await tx.exec(`SAVEPOINT sp_rls_sfr_insert`);
      await expect(
        tx.query(
          `INSERT INTO sandbox_funding_requests (
             profile_id, salary_account_id, amount_minor, currency, reason, status, idempotency_reference
           ) VALUES ($1, $2, 50000, 'NGN', 'Direct bypass', 'pending', 'REQ-RLS-HACK')`,
          [p1, acct1Res.rows[0]!.id],
        ),
      ).rejects.toThrow(/row-level security/);
      await tx.exec(`ROLLBACK TO SAVEPOINT sp_rls_sfr_insert`);

      const tampered = await tx.query<{ id: string }>(
        `UPDATE sandbox_funding_requests SET status = 'approved' WHERE id = $1 RETURNING id`,
        [pendingReqId],
      );
      expect(tampered.rows).toHaveLength(0);

      const deleted = await tx.query<{ id: string }>(
        `DELETE FROM sandbox_funding_requests WHERE id = $1 RETURNING id`,
        [pendingReqId],
      );
      expect(deleted.rows).toHaveLength(0);
    });

    // Customer B CANNOT read Customer A's funding requests
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_runtime_user`);
      await tx.query(`SELECT set_config('app.current_profile_id', $1, true)`, [p2]);
      await tx.query(`SELECT set_config('app.current_role', 'customer', true)`);

      const leaked = await tx.query<{ id: string }>(
        `SELECT id FROM sandbox_funding_requests WHERE id = $1`,
        [pendingReqId],
      );
      expect(leaked.rows).toHaveLength(0);
    });

    // Terminal rejected row is immutable even under system_auth
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_runtime_user`);
      await tx.query(`SELECT set_config('app.current_profile_id', '', true)`);
      await tx.query(`SELECT set_config('app.current_role', 'system_auth', true)`);

      const mutatedTerminal = await tx.query<{ id: string }>(
        `UPDATE sandbox_funding_requests SET status = 'pending' WHERE id = $1 RETURNING id`,
        [rejectedReqId],
      );
      expect(mutatedTerminal.rows).toHaveLength(0);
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

  it('enforces Migration 0009 portal-scoped email uniqueness (allows same email across customer & admin, rejects same-portal duplicates) and partially_completed enum', async () => {
    // Same email is allowed across 'customer' and 'admin' portal scopes
    await pg.query(`
      INSERT INTO profiles (auth_user_id, email, portal_scope, first_name, last_name)
      VALUES
        ('portal-scope-cust-1', 'shared.owner@paysplit.test', 'customer', 'Owner', 'Customer'),
        ('portal-scope-admin-1', 'shared.owner@paysplit.test', 'admin', 'Owner', 'Admin')
    `);

    // Duplicate email within the SAME portal scope MUST fail
    await expect(
      pg.query(`
        INSERT INTO profiles (auth_user_id, email, portal_scope, first_name, last_name)
        VALUES ('portal-scope-cust-dup', 'SHARED.OWNER@paysplit.test', 'customer', 'Dup', 'Customer')
      `),
    ).rejects.toThrow();

    await expect(
      pg.query(`
        INSERT INTO profiles (auth_user_id, email, portal_scope, first_name, last_name)
        VALUES ('portal-scope-admin-dup', 'shared.owner@paysplit.test', 'admin', 'Dup', 'Admin')
      `),
    ).rejects.toThrow();

    // Enum includes 'partially_completed'
    const enumVals = await pg.query<{ enumlabel: string }>(`
      SELECT e.enumlabel
      FROM pg_enum e
      JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'allocation_execution_status'
      ORDER BY e.enumsortorder
    `);
    expect(enumVals.rows.map((r) => r.enumlabel)).toContain(
      'partially_completed',
    );
  });

  it('enforces Migration 0011 notification_deliveries constraints, idempotency uniqueness, and RLS policies', async () => {
    const pARes = await pg.query<{ id: string }>(`
      INSERT INTO profiles (auth_user_id, email, first_name, last_name)
      VALUES ('auth-notif-a', 'notif-a@paysplit.test', 'Notif', 'A')
      RETURNING id
    `);
    const pBRes = await pg.query<{ id: string }>(`
      INSERT INTO profiles (auth_user_id, email, first_name, last_name)
      VALUES ('auth-notif-b', 'notif-b@paysplit.test', 'Notif', 'B')
      RETURNING id
    `);
    const pA = pARes.rows[0]!.id;
    const pB = pBRes.rows[0]!.id;

    // Invalid status rejected
    await expect(
      pg.query(
        `INSERT INTO notification_deliveries (profile_id, notification_type, reporting_period, idempotency_key, recipient_email, subject, status)
         VALUES ($1, 'monthly_split_summary', '2026-04', 'notif-bad-status', 'notif-a@paysplit.test', 'Summary', 'unknown_status')`,
        [pA],
      ),
    ).rejects.toThrow(/notification_deliveries_status_valid/);

    // Non-positive attempt_count rejected
    await expect(
      pg.query(
        `INSERT INTO notification_deliveries (profile_id, notification_type, reporting_period, idempotency_key, recipient_email, subject, status, attempt_count)
         VALUES ($1, 'monthly_split_summary', '2026-04', 'notif-bad-attempt', 'notif-a@paysplit.test', 'Summary', 'sent', 0)`,
        [pA],
      ),
    ).rejects.toThrow(/notification_deliveries_attempt_positive/);

    // Valid insert succeeds and duplicate idempotency_key is rejected
    const ins = await pg.query<{ id: string }>(
      `INSERT INTO notification_deliveries (profile_id, notification_type, reporting_period, idempotency_key, recipient_email, subject, status, sent_at)
       VALUES ($1, 'monthly_split_summary', '2026-04', 'monthly_split_summary:rls:2026-04', 'notif-a@paysplit.test', 'Summary April', 'sent', now())
       RETURNING id`,
      [pA],
    );
    expect(ins.rows).toHaveLength(1);

    await expect(
      pg.query(
        `INSERT INTO notification_deliveries (profile_id, notification_type, reporting_period, idempotency_key, recipient_email, subject, status)
         VALUES ($1, 'monthly_split_summary', '2026-04', 'monthly_split_summary:rls:2026-04', 'notif-a@paysplit.test', 'Dup', 'sent')`,
        [pA],
      ),
    ).rejects.toThrow(/unique|duplicate/i);

    // RLS: Customer A sees own row, cannot insert or update directly; Customer B sees 0 rows
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_runtime_user`);
      await tx.query(`SELECT set_config('app.current_profile_id', $1, true)`, [pA]);
      await tx.query(`SELECT set_config('app.current_role', 'customer', true)`);

      const own = await tx.query<{ id: string }>(
        `SELECT id FROM notification_deliveries WHERE id = $1`,
        [ins.rows[0]!.id],
      );
      expect(own.rows).toHaveLength(1);

      const upd = await tx.query<{ id: string }>(
        `UPDATE notification_deliveries SET status = 'failed' WHERE id = $1 RETURNING id`,
        [ins.rows[0]!.id],
      );
      expect(upd.rows).toHaveLength(0);

      await tx.exec(`SAVEPOINT sp_notif_ins`);
      await expect(
        tx.query(
          `INSERT INTO notification_deliveries (profile_id, notification_type, reporting_period, idempotency_key, recipient_email, subject, status)
           VALUES ($1, 'monthly_split_summary', '2026-05', 'cust-bypass', 'notif-a@paysplit.test', 'Hack', 'sent')`,
          [pA],
        ),
      ).rejects.toThrow(/row-level security/);
      await tx.exec(`ROLLBACK TO SAVEPOINT sp_notif_ins`);
    });

    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_runtime_user`);
      await tx.query(`SELECT set_config('app.current_profile_id', $1, true)`, [pB]);
      await tx.query(`SELECT set_config('app.current_role', 'customer', true)`);

      const leaked = await tx.query<{ id: string }>(
        `SELECT id FROM notification_deliveries WHERE id = $1`,
        [ins.rows[0]!.id],
      );
      expect(leaked.rows).toHaveLength(0);
    });
  });
});
