CREATE TYPE "public"."allocation_execution_status" AS ENUM('processing', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."beneficiary_reservation_status" AS ENUM('reserved_pending_payout', 'payout_initiated', 'paid', 'released', 'failed');--> statement-breakpoint
ALTER TYPE "public"."destination_type" ADD VALUE 'beneficiary_reserve';--> statement-breakpoint
CREATE TABLE "allocation_executions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"salary_account_id" uuid NOT NULL,
	"inflow_id" uuid NOT NULL,
	"inflow_provider_ref" text NOT NULL,
	"journal_group_id" uuid,
	"status" "allocation_execution_status" DEFAULT 'processing' NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"inflow_net_amount_minor" bigint NOT NULL,
	"total_requested_minor" bigint DEFAULT 0 NOT NULL,
	"total_allocated_minor" bigint DEFAULT 0 NOT NULL,
	"total_wallet_allocated_minor" bigint DEFAULT 0 NOT NULL,
	"total_beneficiary_reserved_minor" bigint DEFAULT 0 NOT NULL,
	"unallocated_remainder_minor" bigint NOT NULL,
	"shortfall_policy" text DEFAULT 'full_rule_atomic_stop' NOT NULL,
	"shortfall_triggered" boolean DEFAULT false NOT NULL,
	"shortfall_rule_id" uuid,
	"shortfall_amount_minor" bigint DEFAULT 0 NOT NULL,
	"evaluated_rules_count" integer DEFAULT 0 NOT NULL,
	"allocated_rules_count" integer DEFAULT 0 NOT NULL,
	"skipped_rules_count" integer DEFAULT 0 NOT NULL,
	"attempt_count" integer DEFAULT 1 NOT NULL,
	"failure_code" text,
	"failure_reason" text,
	"snapshot_json" jsonb NOT NULL,
	"initiated_by_profile_id" uuid,
	"executed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "allocation_executions_inflow_id_unique" UNIQUE("inflow_id"),
	CONSTRAINT "allocation_executions_inflow_provider_ref_unique" UNIQUE("inflow_provider_ref"),
	CONSTRAINT "allocation_exec_inflow_positive" CHECK ("allocation_executions"."inflow_net_amount_minor" > 0),
	CONSTRAINT "allocation_exec_totals_non_negative" CHECK ("allocation_executions"."total_requested_minor" >= 0 AND "allocation_executions"."total_allocated_minor" >= 0 AND "allocation_executions"."total_wallet_allocated_minor" >= 0 AND "allocation_executions"."total_beneficiary_reserved_minor" >= 0 AND "allocation_executions"."unallocated_remainder_minor" >= 0 AND "allocation_executions"."shortfall_amount_minor" >= 0),
	CONSTRAINT "allocation_exec_conservation_check" CHECK ("allocation_executions"."status" <> 'completed' OR ("allocation_executions"."total_wallet_allocated_minor" + "allocation_executions"."total_beneficiary_reserved_minor" = "allocation_executions"."total_allocated_minor" AND "allocation_executions"."total_allocated_minor" + "allocation_executions"."unallocated_remainder_minor" = "allocation_executions"."inflow_net_amount_minor"))
);
--> statement-breakpoint
ALTER TABLE "allocation_executions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "beneficiary_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"allocation_execution_id" uuid NOT NULL,
	"inflow_id" uuid NOT NULL,
	"split_rule_id" uuid,
	"rule_id_snapshot" uuid NOT NULL,
	"rule_name_snapshot" text NOT NULL,
	"rule_priority_snapshot" integer NOT NULL,
	"beneficiary_id" uuid,
	"beneficiary_id_snapshot" uuid NOT NULL,
	"beneficiary_name_snapshot" text NOT NULL,
	"bank_name_snapshot" text NOT NULL,
	"bank_code_snapshot" text,
	"account_number_masked_snapshot" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"status" "beneficiary_reservation_status" DEFAULT 'reserved_pending_payout' NOT NULL,
	"journal_group_id" uuid NOT NULL,
	"ledger_debit_reference" text NOT NULL,
	"ledger_credit_reference" text NOT NULL,
	"narration" text,
	"reserved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "beneficiary_reservations_ledger_debit_reference_unique" UNIQUE("ledger_debit_reference"),
	CONSTRAINT "beneficiary_reservations_ledger_credit_reference_unique" UNIQUE("ledger_credit_reference"),
	CONSTRAINT "beneficiary_reservations_amount_positive" CHECK ("beneficiary_reservations"."amount_minor" > 0)
);
--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD COLUMN "allocation_execution_id" uuid;--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD CONSTRAINT "allocation_executions_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD CONSTRAINT "allocation_executions_salary_account_id_salary_collection_accounts_id_fk" FOREIGN KEY ("salary_account_id") REFERENCES "public"."salary_collection_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD CONSTRAINT "allocation_executions_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD CONSTRAINT "allocation_executions_initiated_by_profile_id_profiles_id_fk" FOREIGN KEY ("initiated_by_profile_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_allocation_execution_id_allocation_executions_id_fk" FOREIGN KEY ("allocation_execution_id") REFERENCES "public"."allocation_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_split_rule_id_split_rules_id_fk" FOREIGN KEY ("split_rule_id") REFERENCES "public"."split_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_reservations" ADD CONSTRAINT "beneficiary_reservations_beneficiary_id_beneficiaries_id_fk" FOREIGN KEY ("beneficiary_id") REFERENCES "public"."beneficiaries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "allocation_exec_profile_created_idx" ON "allocation_executions" USING btree ("profile_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "beneficiary_reservations_exec_rule_uniq" ON "beneficiary_reservations" USING btree ("allocation_execution_id","rule_id_snapshot");--> statement-breakpoint
CREATE INDEX "beneficiary_reservations_profile_status_idx" ON "beneficiary_reservations" USING btree ("profile_id","status");--> statement-breakpoint
CREATE INDEX "beneficiary_reservations_beneficiary_idx" ON "beneficiary_reservations" USING btree ("beneficiary_id");--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_allocation_execution_id_allocation_executions_id_fk" FOREIGN KEY ("allocation_execution_id") REFERENCES "public"."allocation_executions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_tx_alloc_exec_idx" ON "ledger_transactions" USING btree ("allocation_execution_id");--> statement-breakpoint
CREATE POLICY "allocation_exec_select_own_or_admin" ON "allocation_executions" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "allocation_exec_insert_system_only" ON "allocation_executions" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "allocation_exec_update_system_only" ON "allocation_executions" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth' AND status <> 'completed')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "allocation_exec_delete_system_only" ON "allocation_executions" AS PERMISSIVE FOR DELETE TO public USING ((current_setting('app.current_role', true) = 'system_auth' AND status <> 'completed'));--> statement-breakpoint
CREATE POLICY "beneficiary_reservations_select_own_or_admin" ON "beneficiary_reservations" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "beneficiary_reservations_insert_system_only" ON "beneficiary_reservations" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "beneficiary_reservations_update_system_only" ON "beneficiary_reservations" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "beneficiary_reservations_delete_system_only" ON "beneficiary_reservations" AS PERMISSIVE FOR DELETE TO public USING ((current_setting('app.current_role', true) = 'system_auth' AND status = 'failed'));