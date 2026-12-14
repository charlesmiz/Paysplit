CREATE TYPE "public"."allocation_method" AS ENUM('fixed', 'percentage');--> statement-breakpoint
CREATE TYPE "public"."beneficiary_status" AS ENUM('active', 'paused');--> statement-breakpoint
CREATE TYPE "public"."destination_type" AS ENUM('salary_account', 'wallet', 'beneficiary');--> statement-breakpoint
CREATE TYPE "public"."identity_type" AS ENUM('BVN', 'NIN');--> statement-breakpoint
CREATE TYPE "public"."ledger_direction" AS ENUM('credit', 'debit');--> statement-breakpoint
CREATE TYPE "public"."salary_inflow_status" AS ENUM('pending', 'confirmed', 'failed', 'reversed');--> statement-breakpoint
CREATE TYPE "public"."split_destination_type" AS ENUM('wallet', 'beneficiary');--> statement-breakpoint
CREATE TYPE "public"."split_rule_status" AS ENUM('active', 'paused');--> statement-breakpoint
CREATE TYPE "public"."transaction_status" AS ENUM('pending', 'confirmed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."verification_status" AS ENUM('NOT_STARTED', 'IN_PROGRESS', 'PENDING_REVIEW', 'ACTION_REQUIRED', 'APPROVED', 'REJECTED', 'REVERIFICATION_REQUIRED');--> statement-breakpoint
CREATE TYPE "public"."wallet_status" AS ENUM('active', 'archived');--> statement-breakpoint
ALTER TYPE "public"."salary_account_status" ADD VALUE 'failed';--> statement-breakpoint
CREATE TABLE "beneficiaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"bank_name" text NOT NULL,
	"bank_code" text,
	"account_number" text NOT NULL,
	"account_name" text NOT NULL,
	"category" text DEFAULT 'Family' NOT NULL,
	"default_narration" text,
	"status" "beneficiary_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "beneficiaries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kyc_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"kyc_verification_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"actor_type" text NOT NULL,
	"previous_overall_status" "verification_status",
	"next_overall_status" "verification_status" NOT NULL,
	"previous_identity_status" "verification_status",
	"next_identity_status" "verification_status" NOT NULL,
	"previous_liveness_status" "verification_status",
	"next_liveness_status" "verification_status" NOT NULL,
	"previous_face_match_status" "verification_status",
	"next_face_match_status" "verification_status" DEFAULT 'NOT_STARTED' NOT NULL,
	"provider_name" text,
	"provider_reference" text,
	"reason_code" text,
	"summary" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kyc_audit_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kyc_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_name" text NOT NULL,
	"provider_event_id" text NOT NULL,
	"provider_reference" text NOT NULL,
	"event_type" text NOT NULL,
	"event_timestamp" timestamp with time zone NOT NULL,
	"signature_verified" boolean DEFAULT false NOT NULL,
	"processing_status" text NOT NULL,
	"sanitized_summary" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "kyc_webhook_events_provider_event_id_unique" UNIQUE("provider_event_id")
);
--> statement-breakpoint
ALTER TABLE "kyc_webhook_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ledger_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"journal_group_id" uuid,
	"entry_type" text DEFAULT 'salary_inflow' NOT NULL,
	"reference" text NOT NULL,
	"direction" "ledger_direction" NOT NULL,
	"category" text NOT NULL,
	"destination_type" "destination_type" NOT NULL,
	"destination_id" uuid,
	"destination_label" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"status" "transaction_status" DEFAULT 'confirmed' NOT NULL,
	"inflow_id" uuid,
	"provider_reference" text,
	"narration" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_transactions_reference_unique" UNIQUE("reference"),
	CONSTRAINT "ledger_tx_amount_positive" CHECK ("ledger_transactions"."amount_minor" > 0)
);
--> statement-breakpoint
ALTER TABLE "ledger_transactions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_name" text NOT NULL,
	"provider_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"provider_mode" text,
	"event_created_at" timestamp with time zone,
	"signature_timestamp" bigint,
	"signature_verified" boolean DEFAULT false NOT NULL,
	"processing_status" text NOT NULL,
	"failure_reason" text,
	"provider_transaction_ref" text,
	"profile_id" uuid,
	"sanitized_summary" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "payment_webhook_events_provider_event_id_unique" UNIQUE("provider_event_id")
);
--> statement-breakpoint
ALTER TABLE "payment_webhook_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "salary_inflows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"salary_account_id" uuid NOT NULL,
	"provider_name" text NOT NULL,
	"provider_transaction_ref" text NOT NULL,
	"provider_transaction_id" text,
	"provider_event_id" text NOT NULL,
	"provider_mode" text,
	"provider_product_id" text,
	"amount_minor" bigint NOT NULL,
	"gross_amount_minor" bigint,
	"provider_fee_minor" bigint DEFAULT 0 NOT NULL,
	"net_amount_minor" bigint,
	"fee_bearer" text,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"status" "salary_inflow_status" DEFAULT 'confirmed' NOT NULL,
	"payer_name" text,
	"payer_account_masked" text,
	"payer_bank_name" text,
	"sender_bank_code" text,
	"sender_session_id" text,
	"narration" text,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "salary_inflows_provider_transaction_ref_unique" UNIQUE("provider_transaction_ref"),
	CONSTRAINT "salary_inflows_amount_positive" CHECK ("salary_inflows"."amount_minor" > 0),
	CONSTRAINT "salary_inflows_gross_positive" CHECK ("salary_inflows"."gross_amount_minor" IS NULL OR "salary_inflows"."gross_amount_minor" > 0),
	CONSTRAINT "salary_inflows_fee_non_negative" CHECK ("salary_inflows"."provider_fee_minor" >= 0),
	CONSTRAINT "salary_inflows_net_positive" CHECK ("salary_inflows"."net_amount_minor" IS NULL OR "salary_inflows"."net_amount_minor" > 0)
);
--> statement-breakpoint
ALTER TABLE "salary_inflows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "salary_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"employer_name" text,
	"expected_monthly_salary_minor" bigint,
	"payday_day_of_month" integer,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "salary_profiles_profile_id_unique" UNIQUE("profile_id"),
	CONSTRAINT "salary_profiles_expected_non_negative" CHECK ("salary_profiles"."expected_monthly_salary_minor" IS NULL OR "salary_profiles"."expected_monthly_salary_minor" >= 0),
	CONSTRAINT "salary_profiles_payday_range" CHECK ("salary_profiles"."payday_day_of_month" IS NULL OR ("salary_profiles"."payday_day_of_month" >= 1 AND "salary_profiles"."payday_day_of_month" <= 31))
);
--> statement-breakpoint
ALTER TABLE "salary_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "split_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"name" text NOT NULL,
	"priority" integer DEFAULT 1 NOT NULL,
	"destination_type" "split_destination_type" NOT NULL,
	"wallet_id" uuid,
	"beneficiary_id" uuid,
	"allocation_method" "allocation_method" NOT NULL,
	"allocation_value" bigint NOT NULL,
	"status" "split_rule_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "split_rules_priority_positive" CHECK ("split_rules"."priority" >= 1),
	CONSTRAINT "split_rules_allocation_positive" CHECK ("split_rules"."allocation_value" > 0),
	CONSTRAINT "split_rules_percentage_cap" CHECK ("split_rules"."allocation_method" <> 'percentage' OR "split_rules"."allocation_value" <= 10000),
	CONSTRAINT "split_rules_destination_consistency" CHECK (("split_rules"."destination_type" = 'wallet' AND "split_rules"."wallet_id" IS NOT NULL AND "split_rules"."beneficiary_id" IS NULL) OR ("split_rules"."destination_type" = 'beneficiary' AND "split_rules"."beneficiary_id" IS NOT NULL AND "split_rules"."wallet_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "split_rules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "wallets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"name" text NOT NULL,
	"category" text DEFAULT 'Savings' NOT NULL,
	"target_amount_minor" bigint,
	"accent_color" text DEFAULT '#2563EB' NOT NULL,
	"balance_minor" bigint DEFAULT 0 NOT NULL,
	"status" "wallet_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallets_balance_non_negative" CHECK ("wallets"."balance_minor" >= 0),
	CONSTRAINT "wallets_target_positive" CHECK ("wallets"."target_amount_minor" IS NULL OR "wallets"."target_amount_minor" > 0)
);
--> statement-breakpoint
ALTER TABLE "wallets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "overall_status" "verification_status" DEFAULT 'NOT_STARTED' NOT NULL;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "identity_type" "identity_type";--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "identity_status" "verification_status" DEFAULT 'NOT_STARTED' NOT NULL;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "identity_masked_value" text;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "identity_number_hmac" text;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "identity_provider_reference" text;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "identity_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "liveness_status" "verification_status" DEFAULT 'NOT_STARTED' NOT NULL;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "liveness_provider_reference" text;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "liveness_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "face_match_status" "verification_status" DEFAULT 'NOT_STARTED' NOT NULL;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "face_match_provider_reference" text;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "face_match_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "challenge_reference" text;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "challenge_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "last_provider_event_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD COLUMN "attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "account_purpose" text DEFAULT 'salary_collection' NOT NULL;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provider_customer_id" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provider_account_id" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provisioning_idempotency_key" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provisioning_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provider_product_id" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provider_mode" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provider_identity_type" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provider_gateway" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "provider_accounts_json" jsonb;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "account_number" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "account_name" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "bank_name" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "bank_code" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "failure_reason" text;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD COLUMN "last_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "beneficiaries" ADD CONSTRAINT "beneficiaries_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kyc_audit_events" ADD CONSTRAINT "kyc_audit_events_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kyc_audit_events" ADD CONSTRAINT "kyc_audit_events_kyc_verification_id_kyc_verifications_id_fk" FOREIGN KEY ("kyc_verification_id") REFERENCES "public"."kyc_verifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_webhook_events" ADD CONSTRAINT "payment_webhook_events_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "salary_inflows" ADD CONSTRAINT "salary_inflows_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "salary_inflows" ADD CONSTRAINT "salary_inflows_salary_account_id_salary_collection_accounts_id_fk" FOREIGN KEY ("salary_account_id") REFERENCES "public"."salary_collection_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "salary_profiles" ADD CONSTRAINT "salary_profiles_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "split_rules" ADD CONSTRAINT "split_rules_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "split_rules" ADD CONSTRAINT "split_rules_wallet_id_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."wallets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "split_rules" ADD CONSTRAINT "split_rules_beneficiary_id_beneficiaries_id_fk" FOREIGN KEY ("beneficiary_id") REFERENCES "public"."beneficiaries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_tx_profile_occurred_idx" ON "ledger_transactions" USING btree ("profile_id","occurred_at");--> statement-breakpoint
CREATE INDEX "ledger_tx_profile_dest_idx" ON "ledger_transactions" USING btree ("profile_id","destination_type","destination_id");--> statement-breakpoint
CREATE INDEX "ledger_tx_journal_group_idx" ON "ledger_transactions" USING btree ("journal_group_id");--> statement-breakpoint
CREATE INDEX "salary_inflows_profile_created_idx" ON "salary_inflows" USING btree ("profile_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "salary_accounts_profile_purpose_currency_uniq" ON "salary_collection_accounts" USING btree ("profile_id","account_purpose","currency");--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD CONSTRAINT "salary_collection_accounts_provider_account_id_unique" UNIQUE("provider_account_id");--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD CONSTRAINT "salary_collection_accounts_provisioning_idempotency_key_unique" UNIQUE("provisioning_idempotency_key");--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD CONSTRAINT "salary_collection_accounts_account_number_unique" UNIQUE("account_number");--> statement-breakpoint
CREATE POLICY "beneficiaries_select_own_or_admin" ON "beneficiaries" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "beneficiaries_insert_own_or_system" ON "beneficiaries" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "beneficiaries_update_own_or_system" ON "beneficiaries" AS PERMISSIVE FOR UPDATE TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "beneficiaries_delete_own_or_system" ON "beneficiaries" AS PERMISSIVE FOR DELETE TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "kyc_audit_select_own_or_admin" ON "kyc_audit_events" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "kyc_audit_insert_system_only" ON "kyc_audit_events" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "kyc_webhook_select_admin_or_system" ON "kyc_webhook_events" AS PERMISSIVE FOR SELECT TO public USING ((current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "kyc_webhook_write_system_only" ON "kyc_webhook_events" AS PERMISSIVE FOR ALL TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "ledger_tx_select_own_or_admin" ON "ledger_transactions" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "ledger_tx_insert_system_only" ON "ledger_transactions" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "ledger_tx_update_system_only" ON "ledger_transactions" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth' AND status = 'pending')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "payment_webhook_select_admin_or_system" ON "payment_webhook_events" AS PERMISSIVE FOR SELECT TO public USING ((current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "payment_webhook_write_system_only" ON "payment_webhook_events" AS PERMISSIVE FOR ALL TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "salary_inflows_select_own_or_admin" ON "salary_inflows" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "salary_inflows_insert_system_only" ON "salary_inflows" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "salary_inflows_update_system_only" ON "salary_inflows" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "salary_profiles_select_own_or_admin" ON "salary_profiles" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "salary_profiles_insert_own_or_system" ON "salary_profiles" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "salary_profiles_update_own_or_system" ON "salary_profiles" AS PERMISSIVE FOR UPDATE TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "split_rules_select_own_or_admin" ON "split_rules" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "split_rules_insert_own_or_system" ON "split_rules" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "split_rules_update_own_or_system" ON "split_rules" AS PERMISSIVE FOR UPDATE TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "split_rules_delete_own_or_system" ON "split_rules" AS PERMISSIVE FOR DELETE TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "wallets_select_own_or_admin" ON "wallets" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "wallets_insert_own_or_system" ON "wallets" AS PERMISSIVE FOR INSERT TO public WITH CHECK (((profile_id::text = current_setting('app.current_profile_id', true) AND balance_minor = 0) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "wallets_update_own_or_system" ON "wallets" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "wallets_delete_own_or_system" ON "wallets" AS PERMISSIVE FOR DELETE TO public USING ((current_setting('app.current_role', true) = 'system_auth' AND balance_minor = 0));--> statement-breakpoint
ALTER POLICY "kyc_update_own_or_system" ON "kyc_verifications" TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
ALTER POLICY "salary_accounts_update_own_or_system" ON "salary_collection_accounts" TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));