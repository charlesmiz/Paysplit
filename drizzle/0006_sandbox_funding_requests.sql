CREATE TYPE "public"."sandbox_funding_request_status" AS ENUM('pending', 'approved', 'rejected', 'credited');--> statement-breakpoint
CREATE TABLE "sandbox_funding_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"salary_account_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"reason" text NOT NULL,
	"status" "sandbox_funding_request_status" DEFAULT 'pending' NOT NULL,
	"idempotency_reference" text NOT NULL,
	"reviewed_by_profile_id" uuid,
	"reviewed_at" timestamp with time zone,
	"approved_at" timestamp with time zone,
	"rejected_at" timestamp with time zone,
	"credited_at" timestamp with time zone,
	"rejection_reason" text,
	"inflow_id" uuid,
	"provider_transaction_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_funding_requests_idempotency_reference_unique" UNIQUE("idempotency_reference"),
	CONSTRAINT "sandbox_funding_requests_inflow_id_unique" UNIQUE("inflow_id"),
	CONSTRAINT "sandbox_funding_requests_provider_transaction_ref_unique" UNIQUE("provider_transaction_ref"),
	CONSTRAINT "sandbox_funding_requests_amount_bounds" CHECK ("sandbox_funding_requests"."amount_minor" > 0 AND "sandbox_funding_requests"."amount_minor" <= 50000000000),
	CONSTRAINT "sandbox_funding_requests_currency_valid" CHECK ("sandbox_funding_requests"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "sandbox_funding_requests_reason_non_empty" CHECK (length(btrim("sandbox_funding_requests"."reason")) >= 3),
	CONSTRAINT "sandbox_funding_requests_credited_consistency" CHECK (("sandbox_funding_requests"."status" = 'credited' AND "sandbox_funding_requests"."inflow_id" IS NOT NULL AND "sandbox_funding_requests"."provider_transaction_ref" IS NOT NULL AND "sandbox_funding_requests"."credited_at" IS NOT NULL AND "sandbox_funding_requests"."approved_at" IS NOT NULL AND "sandbox_funding_requests"."reviewed_by_profile_id" IS NOT NULL) OR ("sandbox_funding_requests"."status" <> 'credited' AND "sandbox_funding_requests"."inflow_id" IS NULL AND "sandbox_funding_requests"."provider_transaction_ref" IS NULL AND "sandbox_funding_requests"."credited_at" IS NULL)),
	CONSTRAINT "sandbox_funding_requests_rejected_consistency" CHECK ("sandbox_funding_requests"."status" <> 'rejected' OR ("sandbox_funding_requests"."reviewed_by_profile_id" IS NOT NULL AND "sandbox_funding_requests"."rejected_at" IS NOT NULL AND "sandbox_funding_requests"."inflow_id" IS NULL)),
	CONSTRAINT "sandbox_funding_requests_approved_consistency" CHECK ("sandbox_funding_requests"."status" <> 'approved' OR ("sandbox_funding_requests"."reviewed_by_profile_id" IS NOT NULL AND "sandbox_funding_requests"."approved_at" IS NOT NULL))
);--> statement-breakpoint
ALTER TABLE "sandbox_funding_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sandbox_funding_requests" ADD CONSTRAINT "sandbox_funding_requests_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_funding_requests" ADD CONSTRAINT "sandbox_funding_requests_salary_account_id_salary_collection_accounts_id_fk" FOREIGN KEY ("salary_account_id") REFERENCES "public"."salary_collection_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_funding_requests" ADD CONSTRAINT "sandbox_funding_requests_reviewed_by_profile_id_profiles_id_fk" FOREIGN KEY ("reviewed_by_profile_id") REFERENCES "public"."profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_funding_requests" ADD CONSTRAINT "sandbox_funding_requests_inflow_id_salary_inflows_id_fk" FOREIGN KEY ("inflow_id") REFERENCES "public"."salary_inflows"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sandbox_funding_requests_profile_created_idx" ON "sandbox_funding_requests" USING btree ("profile_id","created_at");--> statement-breakpoint
CREATE INDEX "sandbox_funding_requests_status_created_idx" ON "sandbox_funding_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE POLICY "sandbox_funding_requests_select_own_or_admin" ON "sandbox_funding_requests" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "sandbox_funding_requests_insert_system_only" ON "sandbox_funding_requests" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "sandbox_funding_requests_update_system_only" ON "sandbox_funding_requests" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth' AND status IN ('pending', 'approved'))) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paysplit_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE "public"."sandbox_funding_requests" TO paysplit_app;
  END IF;
END $$;
