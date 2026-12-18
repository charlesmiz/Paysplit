-- Batch 1 Migration: Same-Email Admin/Customer Auth Separation, Partially Completed Split Status, and Idempotent Wallet Withdrawals
-- Forward-only, idempotent migration. Preserves all existing customer and administrator records without deletion.

ALTER TABLE "public"."profiles"
  ADD COLUMN IF NOT EXISTS "portal_scope" text NOT NULL DEFAULT 'customer';
--> statement-breakpoint

UPDATE "public"."profiles" AS p
SET "portal_scope" = 'admin'
WHERE EXISTS (
  SELECT 1
  FROM "public"."user_roles" AS ur
  WHERE ur."profile_id" = p."id"
    AND ur."role" IN ('admin', 'super_admin')
);
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'profiles_portal_scope_valid'
      AND connamespace = 'public'::regnamespace
  ) THEN
    ALTER TABLE "public"."profiles"
      ADD CONSTRAINT "profiles_portal_scope_valid"
      CHECK ("portal_scope" IN ('customer', 'admin'));
  END IF;
END $$;
--> statement-breakpoint

ALTER TABLE "public"."profiles" DROP CONSTRAINT IF EXISTS "profiles_email_unique";
--> statement-breakpoint
DROP INDEX IF EXISTS "public"."profiles_email_unique";
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "profiles_email_portal_scope_unique"
  ON "public"."profiles" ("email", "portal_scope");
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "profiles_lower_email_portal_scope_uidx"
  ON "public"."profiles" (lower("email"), "portal_scope");
--> statement-breakpoint

ALTER TABLE "public"."auth_sessions"
  ADD COLUMN IF NOT EXISTS "portal_scope" text NOT NULL DEFAULT 'customer';
--> statement-breakpoint

UPDATE "public"."auth_sessions" AS s
SET "portal_scope" = p."portal_scope"
FROM "public"."profiles" AS p
WHERE p."id" = s."profile_id";
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'auth_sessions_portal_scope_valid'
      AND connamespace = 'public'::regnamespace
  ) THEN
    ALTER TABLE "public"."auth_sessions"
      ADD CONSTRAINT "auth_sessions_portal_scope_valid"
      CHECK ("portal_scope" IN ('customer', 'admin'));
  END IF;
END $$;
--> statement-breakpoint

ALTER TABLE "public"."auth_tokens"
  ADD COLUMN IF NOT EXISTS "portal_scope" text NOT NULL DEFAULT 'customer';
--> statement-breakpoint

UPDATE "public"."auth_tokens" AS t
SET "portal_scope" = p."portal_scope"
FROM "public"."profiles" AS p
WHERE p."id" = t."profile_id";
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'auth_tokens_portal_scope_valid'
      AND connamespace = 'public'::regnamespace
  ) THEN
    ALTER TABLE "public"."auth_tokens"
      ADD CONSTRAINT "auth_tokens_portal_scope_valid"
      CHECK ("portal_scope" IN ('customer', 'admin'));
  END IF;
END $$;
--> statement-breakpoint

ALTER TYPE "public"."allocation_execution_status" ADD VALUE IF NOT EXISTS 'partially_completed';
--> statement-breakpoint

ALTER TABLE "public"."allocation_executions"
  DROP CONSTRAINT IF EXISTS "allocation_exec_conservation_check";
--> statement-breakpoint

ALTER TABLE "public"."allocation_executions"
  ADD CONSTRAINT "allocation_exec_conservation_check"
  CHECK (
    "status"::text NOT IN ('completed', 'partially_completed')
    OR (
      "total_wallet_allocated_minor" + "total_beneficiary_reserved_minor" = "total_allocated_minor"
      AND "total_allocated_minor" + "unallocated_remainder_minor" = "inflow_net_amount_minor"
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS "allocation_exec_update_system_only" ON "public"."allocation_executions";
--> statement-breakpoint

CREATE POLICY "allocation_exec_update_system_only"
  ON "public"."allocation_executions"
  AS PERMISSIVE
  FOR UPDATE
  TO public
  USING (
    current_setting('app.current_role', true) = 'system_auth'
    AND "status"::text NOT IN ('completed', 'partially_completed')
  )
  WITH CHECK (
    current_setting('app.current_role', true) = 'system_auth'
  );
--> statement-breakpoint

DROP POLICY IF EXISTS "allocation_exec_delete_system_only" ON "public"."allocation_executions";
--> statement-breakpoint

CREATE POLICY "allocation_exec_delete_system_only"
  ON "public"."allocation_executions"
  AS PERMISSIVE
  FOR DELETE
  TO public
  USING (
    current_setting('app.current_role', true) = 'system_auth'
    AND "status"::text NOT IN ('completed', 'partially_completed')
  );
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "public"."wallet_withdrawals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "profile_id" uuid NOT NULL REFERENCES "public"."profiles"("id") ON DELETE RESTRICT,
  "wallet_id" uuid NOT NULL REFERENCES "public"."wallets"("id") ON DELETE RESTRICT,
  "salary_account_id" uuid NOT NULL REFERENCES "public"."salary_collection_accounts"("id") ON DELETE RESTRICT,
  "idempotency_key" text NOT NULL,
  "payload_hash" text NOT NULL,
  "amount_minor" bigint NOT NULL,
  "fee_minor" bigint DEFAULT 0 NOT NULL,
  "currency" text DEFAULT 'NGN' NOT NULL,
  "narration" text NOT NULL,
  "reference" text NOT NULL UNIQUE,
  "journal_group_id" uuid NOT NULL REFERENCES "public"."ledger_journals"("id") ON DELETE RESTRICT,
  "wallet_balance_after_minor" bigint NOT NULL,
  "spendable_balance_after_minor" bigint NOT NULL,
  "occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "wallet_withdrawals_amount_positive" CHECK ("amount_minor" > 0),
  CONSTRAINT "wallet_withdrawals_fee_non_negative" CHECK ("fee_minor" >= 0),
  CONSTRAINT "wallet_withdrawals_currency_valid" CHECK ("currency" = 'NGN'),
  CONSTRAINT "wallet_withdrawals_balances_non_negative" CHECK ("wallet_balance_after_minor" >= 0 AND "spendable_balance_after_minor" >= 0),
  CONSTRAINT "wallet_withdrawals_idempotency_key_non_empty" CHECK (length(trim("idempotency_key")) >= 8)
);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "wallet_withdrawals_profile_idempotency_uidx"
  ON "public"."wallet_withdrawals" ("profile_id", "idempotency_key");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "wallet_withdrawals_wallet_created_idx"
  ON "public"."wallet_withdrawals" ("wallet_id", "created_at" DESC);
--> statement-breakpoint

ALTER TABLE "public"."wallet_withdrawals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

DROP POLICY IF EXISTS "wallet_withdrawals_select_own_or_admin" ON "public"."wallet_withdrawals";
--> statement-breakpoint

CREATE POLICY "wallet_withdrawals_select_own_or_admin"
  ON "public"."wallet_withdrawals"
  AS PERMISSIVE
  FOR SELECT
  TO public
  USING (
    (profile_id::text = current_setting('app.current_profile_id', true))
    OR (current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth'))
  );
--> statement-breakpoint

DROP POLICY IF EXISTS "wallet_withdrawals_insert_system_only" ON "public"."wallet_withdrawals";
--> statement-breakpoint

CREATE POLICY "wallet_withdrawals_insert_system_only"
  ON "public"."wallet_withdrawals"
  AS PERMISSIVE
  FOR INSERT
  TO public
  WITH CHECK (
    current_setting('app.current_role', true) = 'system_auth'
  );
