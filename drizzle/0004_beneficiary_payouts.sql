ALTER TYPE "public"."ledger_journal_type" ADD VALUE IF NOT EXISTS 'beneficiary_payout';--> statement-breakpoint
CREATE TYPE "public"."beneficiary_payout_status" AS ENUM('initiated', 'pending', 'processing', 'succeeded', 'failed', 'rejected', 'reversed');--> statement-breakpoint
CREATE TABLE "beneficiary_payouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reservation_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"allocation_execution_id" uuid NOT NULL,
	"inflow_id" uuid NOT NULL,
	"beneficiary_id" uuid,
	"provider_name" text DEFAULT 'hepaid' NOT NULL,
	"operation_reference" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"provider_transfer_id" text,
	"provider_reference" text,
	"provider_mode" text,
	"provider_gateway" text,
	"verified_bank_code" text NOT NULL,
	"verified_bank_name" text NOT NULL,
	"verified_account_number_masked" text NOT NULL,
	"verified_account_name" text NOT NULL,
	"account_verified_at" timestamp with time zone NOT NULL,
	"amount_minor" bigint NOT NULL,
	"provider_fee_minor" bigint DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"narration" text NOT NULL,
	"status" "beneficiary_payout_status" DEFAULT 'initiated' NOT NULL,
	"initiated_by_profile_id" uuid NOT NULL,
	"initiated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_reconciled_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"failure_code" text,
	"failure_reason" text,
	"settlement_journal_group_id" uuid,
	"reversal_journal_group_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "beneficiary_payouts_operation_reference_unique" UNIQUE("operation_reference"),
	CONSTRAINT "beneficiary_payouts_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "beneficiary_payouts_amount_positive" CHECK ("beneficiary_payouts"."amount_minor" > 0),
	CONSTRAINT "beneficiary_payouts_fee_non_negative" CHECK ("beneficiary_payouts"."provider_fee_minor" >= 0),
	CONSTRAINT "beneficiary_payouts_currency_valid" CHECK ("beneficiary_payouts"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "beneficiary_payouts_provider_mode_valid" CHECK ("beneficiary_payouts"."provider_mode" IS NULL OR "beneficiary_payouts"."provider_mode" IN ('Test', 'Live'))
);--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ADD CONSTRAINT "beneficiary_payouts_reservation_id_beneficiary_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."beneficiary_reservations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ADD CONSTRAINT "beneficiary_payouts_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ADD CONSTRAINT "beneficiary_payouts_allocation_execution_id_allocation_executions_id_fk" FOREIGN KEY ("allocation_execution_id") REFERENCES "public"."allocation_executions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ADD CONSTRAINT "beneficiary_payouts_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ADD CONSTRAINT "beneficiary_payouts_beneficiary_id_beneficiaries_id_fk" FOREIGN KEY ("beneficiary_id") REFERENCES "public"."beneficiaries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ADD CONSTRAINT "beneficiary_payouts_initiated_by_profile_id_profiles_id_fk" FOREIGN KEY ("initiated_by_profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ADD CONSTRAINT "beneficiary_payouts_settlement_journal_group_id_ledger_journals_id_fk" FOREIGN KEY ("settlement_journal_group_id") REFERENCES "public"."ledger_journals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "beneficiary_payouts" ADD CONSTRAINT "beneficiary_payouts_reversal_journal_group_id_ledger_journals_id_fk" FOREIGN KEY ("reversal_journal_group_id") REFERENCES "public"."ledger_journals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "beneficiary_payouts_active_or_settled_res_uniq" ON "beneficiary_payouts" USING btree ("reservation_id") WHERE "beneficiary_payouts"."status" IN ('initiated', 'pending', 'processing', 'succeeded');--> statement-breakpoint
CREATE INDEX "beneficiary_payouts_reservation_idx" ON "beneficiary_payouts" USING btree ("reservation_id","created_at");--> statement-breakpoint
CREATE INDEX "beneficiary_payouts_profile_status_idx" ON "beneficiary_payouts" USING btree ("profile_id","status");--> statement-breakpoint
CREATE INDEX "beneficiary_payouts_provider_transfer_idx" ON "beneficiary_payouts" USING btree ("provider_transfer_id");--> statement-breakpoint
CREATE POLICY "beneficiary_payouts_select_own_or_admin" ON "beneficiary_payouts" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "beneficiary_payouts_insert_system_only" ON "beneficiary_payouts" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "beneficiary_payouts_update_system_only" ON "beneficiary_payouts" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paysplit_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE "public"."beneficiary_payouts" TO paysplit_app;
  END IF;
END $$;
