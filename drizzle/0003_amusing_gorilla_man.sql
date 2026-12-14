DO $$
DECLARE
  inflow_count bigint;
  ledger_count bigint;
  exec_count bigint;
  res_count bigint;
BEGIN
  SELECT COUNT(*) INTO inflow_count FROM "public"."salary_inflows";
  SELECT COUNT(*) INTO ledger_count FROM "public"."ledger_transactions";
  SELECT COUNT(*) INTO exec_count FROM "public"."allocation_executions";
  SELECT COUNT(*) INTO res_count FROM "public"."beneficiary_reservations";

  IF inflow_count > 0 OR ledger_count > 0 OR exec_count > 0 OR res_count > 0 THEN
    RAISE EXCEPTION
      'MIGRATION_ABORTED_EXISTING_FINANCIAL_RECORDS: Found existing records (salary_inflows=%, ledger_transactions=%, allocation_executions=%, beneficiary_reservations=%). Do not rewrite or delete confirmed financial history; run a dedicated non-destructive backfill migration before applying 0003.',
      inflow_count, ledger_count, exec_count, res_count
      USING ERRCODE = 'check_violation';
  END IF;
END $$;--> statement-breakpoint
CREATE TYPE "public"."ledger_account_class" AS ENUM('asset', 'liability', 'equity', 'revenue', 'expense');--> statement-breakpoint
CREATE TYPE "public"."ledger_account_status" AS ENUM('active', 'frozen', 'closed');--> statement-breakpoint
CREATE TYPE "public"."ledger_account_type" AS ENUM('provider_collection_clearing');--> statement-breakpoint
CREATE TYPE "public"."ledger_journal_type" AS ENUM('salary_inflow', 'wallet_allocation', 'beneficiary_reservation', 'salary_allocation', 'internal_transfer', 'reversal');--> statement-breakpoint
CREATE TYPE "public"."ledger_normal_balance" AS ENUM('debit', 'credit');--> statement-breakpoint
CREATE TYPE "public"."ledger_owner_scope" AS ENUM('customer', 'system');--> statement-breakpoint
ALTER TYPE "public"."destination_type" ADD VALUE 'provider_collection_clearing';--> statement-breakpoint
CREATE TABLE "ledger_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"account_class" "ledger_account_class" NOT NULL,
	"normal_balance" "ledger_normal_balance" NOT NULL,
	"account_type" "ledger_account_type" NOT NULL,
	"owner_scope" "ledger_owner_scope" DEFAULT 'system' NOT NULL,
	"provider_name" text NOT NULL,
	"provider_product_id" text,
	"provider_mode" text NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"status" "ledger_account_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_accounts_code_unique" UNIQUE("code"),
	CONSTRAINT "ledger_accounts_provider_scope_uniq" UNIQUE NULLS NOT DISTINCT("account_type","provider_name","provider_product_id","provider_mode","currency"),
	CONSTRAINT "ledger_accounts_owner_scope_system" CHECK ("ledger_accounts"."owner_scope" = 'system'),
	CONSTRAINT "ledger_accounts_provider_mode_valid" CHECK ("ledger_accounts"."provider_mode" IN ('Test', 'Live')),
	CONSTRAINT "ledger_accounts_currency_valid" CHECK ("ledger_accounts"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "ledger_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ledger_journals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"journal_type" "ledger_journal_type" NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"status" "transaction_status" DEFAULT 'confirmed' NOT NULL,
	"inflow_id" uuid,
	"allocation_execution_id" uuid,
	"provider_reference" text,
	"description" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_journals_currency_valid" CHECK ("ledger_journals"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "ledger_journals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "allocation_executions" DROP CONSTRAINT "allocation_executions_profile_id_profiles_id_fk";
--> statement-breakpoint
ALTER TABLE "allocation_executions" DROP CONSTRAINT "allocation_executions_salary_account_id_salary_collection_accounts_id_fk";
--> statement-breakpoint
ALTER TABLE "allocation_executions" DROP CONSTRAINT "allocation_executions_inflow_id_salary_inflows_id_fk";
--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" DROP CONSTRAINT "beneficiary_reservations_profile_id_profiles_id_fk";
--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" DROP CONSTRAINT "beneficiary_reservations_allocation_execution_id_allocation_executions_id_fk";
--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" DROP CONSTRAINT "beneficiary_reservations_inflow_id_salary_inflows_id_fk";
--> statement-breakpoint
ALTER TABLE "ledger_transactions" DROP CONSTRAINT "ledger_transactions_profile_id_profiles_id_fk";
--> statement-breakpoint
ALTER TABLE "ledger_transactions" DROP CONSTRAINT "ledger_transactions_inflow_id_salary_inflows_id_fk";
--> statement-breakpoint
ALTER TABLE "ledger_transactions" DROP CONSTRAINT "ledger_transactions_allocation_execution_id_allocation_executions_id_fk";
--> statement-breakpoint
ALTER TABLE "salary_inflows" DROP CONSTRAINT "salary_inflows_profile_id_profiles_id_fk";
--> statement-breakpoint
ALTER TABLE "salary_inflows" DROP CONSTRAINT "salary_inflows_salary_account_id_salary_collection_accounts_id_fk";
--> statement-breakpoint
ALTER TABLE "ledger_transactions" ALTER COLUMN "profile_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ALTER COLUMN "journal_group_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD COLUMN "owner_scope" "ledger_owner_scope" DEFAULT 'customer' NOT NULL;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD COLUMN "ledger_account_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD COLUMN "related_profile_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_journals" ADD CONSTRAINT "ledger_journals_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_journals" ADD CONSTRAINT "ledger_journals_allocation_execution_id_allocation_executions_id_fk" FOREIGN KEY ("allocation_execution_id") REFERENCES "public"."allocation_executions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_journals_inflow_idx" ON "ledger_journals" USING btree ("inflow_id");--> statement-breakpoint
CREATE INDEX "ledger_journals_alloc_exec_idx" ON "ledger_journals" USING btree ("allocation_execution_id");--> statement-breakpoint
CREATE INDEX "ledger_journals_type_occurred_idx" ON "ledger_journals" USING btree ("journal_type","occurred_at");--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD CONSTRAINT "allocation_executions_journal_group_id_ledger_journals_id_fk" FOREIGN KEY ("journal_group_id") REFERENCES "public"."ledger_journals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD CONSTRAINT "allocation_executions_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD CONSTRAINT "allocation_executions_salary_account_id_salary_collection_accounts_id_fk" FOREIGN KEY ("salary_account_id") REFERENCES "public"."salary_collection_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD CONSTRAINT "allocation_executions_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_journal_group_id_ledger_journals_id_fk" FOREIGN KEY ("journal_group_id") REFERENCES "public"."ledger_journals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_allocation_execution_id_allocation_executions_id_fk" FOREIGN KEY ("allocation_execution_id") REFERENCES "public"."allocation_executions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_ledger_account_id_ledger_accounts_id_fk" FOREIGN KEY ("ledger_account_id") REFERENCES "public"."ledger_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_related_profile_id_profiles_id_fk" FOREIGN KEY ("related_profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_journal_group_id_ledger_journals_id_fk" FOREIGN KEY ("journal_group_id") REFERENCES "public"."ledger_journals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_allocation_execution_id_allocation_executions_id_fk" FOREIGN KEY ("allocation_execution_id") REFERENCES "public"."allocation_executions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "salary_inflows" ADD CONSTRAINT "salary_inflows_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "salary_inflows" ADD CONSTRAINT "salary_inflows_salary_account_id_salary_collection_accounts_id_fk" FOREIGN KEY ("salary_account_id") REFERENCES "public"."salary_collection_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_tx_account_status_occurred_idx" ON "ledger_transactions" USING btree ("ledger_account_id","status","occurred_at");--> statement-breakpoint
CREATE INDEX "ledger_tx_related_profile_idx" ON "ledger_transactions" USING btree ("related_profile_id","occurred_at");--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_tx_currency_valid" CHECK ("ledger_transactions"."currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_tx_owner_scope_consistency" CHECK (("ledger_transactions"."owner_scope" = 'customer' AND "ledger_transactions"."profile_id" IS NOT NULL AND "ledger_transactions"."ledger_account_id" IS NULL AND "ledger_transactions"."destination_type"::text IN ('salary_account', 'wallet', 'beneficiary', 'beneficiary_reserve')) OR ("ledger_transactions"."owner_scope" = 'system' AND "ledger_transactions"."profile_id" IS NULL AND "ledger_transactions"."ledger_account_id" IS NOT NULL AND "ledger_transactions"."destination_type"::text = 'provider_collection_clearing' AND "ledger_transactions"."destination_id" = "ledger_transactions"."ledger_account_id"));--> statement-breakpoint
CREATE POLICY "ledger_accounts_select_admin_or_system" ON "ledger_accounts" AS PERMISSIVE FOR SELECT TO public USING ((current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "ledger_accounts_insert_system_only" ON "ledger_accounts" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "ledger_accounts_update_system_only" ON "ledger_accounts" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "ledger_journals_select_admin_or_system" ON "ledger_journals" AS PERMISSIVE FOR SELECT TO public USING ((current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "ledger_journals_insert_system_only" ON "ledger_journals" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "ledger_journals_update_pending_system_only" ON "ledger_journals" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth' AND status = 'pending')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
ALTER POLICY "ledger_tx_select_own_or_admin" ON "ledger_transactions" TO public USING (((owner_scope = 'customer' AND profile_id IS NOT NULL AND profile_id::text = current_setting('app.current_profile_id', true)) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."validate_ledger_journal_balance"(target_journal_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_header_currency text;
  v_header_status "public"."transaction_status";
  v_leg_count bigint;
  v_total_debits numeric;
  v_total_credits numeric;
  v_currency_count bigint;
  v_mismatched_currency bigint;
  v_status_count bigint;
  v_mismatched_status bigint;
BEGIN
  SELECT j.currency, j.status
    INTO v_header_currency, v_header_status
  FROM "public"."ledger_journals" j
  WHERE j.id = target_journal_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'LEDGER_JOURNAL_MISSING: Journal header % does not exist', target_journal_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT
    COUNT(*),
    COALESCE(SUM(t.amount_minor) FILTER (WHERE t.direction = 'debit'), 0),
    COALESCE(SUM(t.amount_minor) FILTER (WHERE t.direction = 'credit'), 0),
    COUNT(DISTINCT t.currency),
    COUNT(*) FILTER (WHERE t.currency <> v_header_currency),
    COUNT(DISTINCT t.status),
    COUNT(*) FILTER (WHERE t.status <> v_header_status)
  INTO
    v_leg_count,
    v_total_debits,
    v_total_credits,
    v_currency_count,
    v_mismatched_currency,
    v_status_count,
    v_mismatched_status
  FROM "public"."ledger_transactions" t
  WHERE t.journal_group_id = target_journal_id;

  IF v_leg_count < 2 THEN
    RAISE EXCEPTION 'LEDGER_JOURNAL_MIN_LEGS_VIOLATION: Journal % must contain at least 2 legs (found %)', target_journal_id, v_leg_count
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_total_debits <= 0 OR v_total_debits <> v_total_credits THEN
    RAISE EXCEPTION 'LEDGER_JOURNAL_UNBALANCED: Journal % total debits (%) must equal total credits (%) and be positive', target_journal_id, v_total_debits, v_total_credits
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_currency_count <> 1 OR v_mismatched_currency > 0 THEN
    RAISE EXCEPTION 'LEDGER_JOURNAL_CURRENCY_MISMATCH: All legs in journal % must use header currency %', target_journal_id, v_header_currency
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_status_count <> 1 OR v_mismatched_status > 0 THEN
    RAISE EXCEPTION 'LEDGER_JOURNAL_STATUS_MISMATCH: All legs in journal % must match header status %', target_journal_id, v_header_status
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."trg_ledger_journals_validate_balance_fn"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  PERFORM "public"."validate_ledger_journal_balance"(NEW.id);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "trg_ledger_journals_validate_balance"
AFTER INSERT OR UPDATE ON "public"."ledger_journals"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION "public"."trg_ledger_journals_validate_balance_fn"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."trg_ledger_transactions_validate_balance_fn"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM "public"."validate_ledger_journal_balance"(OLD.journal_group_id);
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.journal_group_id IS DISTINCT FROM NEW.journal_group_id THEN
    PERFORM "public"."validate_ledger_journal_balance"(OLD.journal_group_id);
  END IF;

  PERFORM "public"."validate_ledger_journal_balance"(NEW.journal_group_id);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "trg_ledger_transactions_validate_balance"
AFTER INSERT OR UPDATE OR DELETE ON "public"."ledger_transactions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION "public"."trg_ledger_transactions_validate_balance_fn"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."prevent_confirmed_ledger_tx_mutation_fn"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_TX_IMMUTABLE_DELETE: Ledger transaction % cannot be deleted (status=%). Post a compensating reversal journal instead.', OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'LEDGER_TX_IMMUTABLE_UPDATE: Non-pending ledger transaction % (status=%) cannot be modified. Post a compensating reversal journal instead.', OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.profile_id IS DISTINCT FROM OLD.profile_id
    OR NEW.owner_scope IS DISTINCT FROM OLD.owner_scope
    OR NEW.ledger_account_id IS DISTINCT FROM OLD.ledger_account_id
    OR NEW.related_profile_id IS DISTINCT FROM OLD.related_profile_id
    OR NEW.journal_group_id IS DISTINCT FROM OLD.journal_group_id
    OR NEW.entry_type IS DISTINCT FROM OLD.entry_type
    OR NEW.reference IS DISTINCT FROM OLD.reference
    OR NEW.direction IS DISTINCT FROM OLD.direction
    OR NEW.category IS DISTINCT FROM OLD.category
    OR NEW.destination_type IS DISTINCT FROM OLD.destination_type
    OR NEW.destination_id IS DISTINCT FROM OLD.destination_id
    OR NEW.destination_label IS DISTINCT FROM OLD.destination_label
    OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.inflow_id IS DISTINCT FROM OLD.inflow_id
    OR NEW.allocation_execution_id IS DISTINCT FROM OLD.allocation_execution_id
    OR NEW.provider_reference IS DISTINCT FROM OLD.provider_reference
    OR NEW.narration IS DISTINCT FROM OLD.narration
    OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'LEDGER_TX_PENDING_STATUS_ONLY: Only status transitions are permitted on pending ledger transaction %.', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "trg_prevent_confirmed_ledger_tx_mutation"
BEFORE UPDATE OR DELETE ON "public"."ledger_transactions"
FOR EACH ROW
EXECUTE FUNCTION "public"."prevent_confirmed_ledger_tx_mutation_fn"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."prevent_confirmed_ledger_journal_mutation_fn"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_JOURNAL_IMMUTABLE_DELETE: Ledger journal % cannot be deleted (status=%).', OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'LEDGER_JOURNAL_IMMUTABLE_UPDATE: Non-pending ledger journal % (status=%) cannot be modified.', OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.journal_type IS DISTINCT FROM OLD.journal_type
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.inflow_id IS DISTINCT FROM OLD.inflow_id
    OR NEW.allocation_execution_id IS DISTINCT FROM OLD.allocation_execution_id
    OR NEW.provider_reference IS DISTINCT FROM OLD.provider_reference
    OR NEW.description IS DISTINCT FROM OLD.description
    OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'LEDGER_JOURNAL_PENDING_STATUS_ONLY: Only status transitions are permitted on pending ledger journal %.', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "trg_prevent_confirmed_ledger_journal_mutation"
BEFORE UPDATE OR DELETE ON "public"."ledger_journals"
FOR EACH ROW
EXECUTE FUNCTION "public"."prevent_confirmed_ledger_journal_mutation_fn"();