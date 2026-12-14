CREATE TYPE "public"."account_status" AS ENUM('pending_verification', 'active', 'restricted', 'suspended');--> statement-breakpoint
CREATE TYPE "public"."auth_token_type" AS ENUM('email_verification', 'password_reset');--> statement-breakpoint
CREATE TYPE "public"."kyc_status" AS ENUM('not_started', 'pending_submission', 'in_review', 'approved', 'rejected', 'expired');--> statement-breakpoint
CREATE TYPE "public"."onboarding_step" AS ENUM('email_verification', 'profile_basics', 'kyc_identity', 'kyc_liveness', 'completed');--> statement-breakpoint
CREATE TYPE "public"."salary_account_status" AS ENUM('not_provisioned', 'pending_kyc', 'provisioning', 'active', 'frozen', 'closed');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('customer', 'admin', 'super_admin');--> statement-breakpoint
CREATE TABLE "auth_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"password_hash" text NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"password_updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_credentials_profile_id_unique" UNIQUE("profile_id")
);
--> statement-breakpoint
ALTER TABLE "auth_credentials" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "auth_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "auth_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"type" "auth_token_type" NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "auth_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kyc_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"status" "kyc_status" DEFAULT 'not_started' NOT NULL,
	"tier" text DEFAULT 'tier_0' NOT NULL,
	"provider_name" text,
	"provider_reference" text,
	"submitted_at" timestamp with time zone,
	"reviewed_at" timestamp with time zone,
	"rejection_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kyc_verifications_profile_id_unique" UNIQUE("profile_id")
);
--> statement-breakpoint
ALTER TABLE "kyc_verifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "onboarding_progress" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"current_step" "onboarding_step" DEFAULT 'email_verification' NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"profile_basics_completed" boolean DEFAULT false NOT NULL,
	"profile_basics_skipped" boolean DEFAULT false NOT NULL,
	"kyc_identity_completed" boolean DEFAULT false NOT NULL,
	"kyc_liveness_completed" boolean DEFAULT false NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "onboarding_progress_profile_id_unique" UNIQUE("profile_id")
);
--> statement-breakpoint
ALTER TABLE "onboarding_progress" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"auth_user_id" text NOT NULL,
	"email" text NOT NULL,
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"country_code" text,
	"phone_number" text,
	"email_verified_at" timestamp with time zone,
	"account_status" "account_status" DEFAULT 'pending_verification' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profiles_auth_user_id_unique" UNIQUE("auth_user_id"),
	CONSTRAINT "profiles_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "rate_limit_buckets" (
	"bucket_key" text PRIMARY KEY NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"request_count" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rate_limit_buckets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "salary_collection_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"status" "salary_account_status" DEFAULT 'not_provisioned' NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"provider_name" text,
	"provider_reference" text,
	"provisioned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "salary_collection_accounts_profile_id_unique" UNIQUE("profile_id")
);
--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "user_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"role" "user_role" DEFAULT 'customer' NOT NULL,
	"assigned_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_roles_profile_id_unique" UNIQUE("profile_id")
);
--> statement-breakpoint
ALTER TABLE "user_roles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "auth_credentials" ADD CONSTRAINT "auth_credentials_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kyc_verifications" ADD CONSTRAINT "kyc_verifications_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_progress" ADD CONSTRAINT "onboarding_progress_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "salary_collection_accounts" ADD CONSTRAINT "salary_collection_accounts_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_assigned_by_profiles_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "auth_credentials_system_only" ON "auth_credentials" AS PERMISSIVE FOR ALL TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "auth_sessions_system_only" ON "auth_sessions" AS PERMISSIVE FOR ALL TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "auth_tokens_system_only" ON "auth_tokens" AS PERMISSIVE FOR ALL TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "kyc_select_own_or_admin" ON "kyc_verifications" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "kyc_insert_system_only" ON "kyc_verifications" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "kyc_update_own_or_system" ON "kyc_verifications" AS PERMISSIVE FOR UPDATE TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "onboarding_select_own_or_admin" ON "onboarding_progress" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "onboarding_insert_system_only" ON "onboarding_progress" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "onboarding_update_own_or_system" ON "onboarding_progress" AS PERMISSIVE FOR UPDATE TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "profiles_select_own_or_admin" ON "profiles" AS PERMISSIVE FOR SELECT TO public USING ((id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "profiles_insert_system_only" ON "profiles" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "profiles_update_own_or_system" ON "profiles" AS PERMISSIVE FOR UPDATE TO public USING ((id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "profiles_delete_system_only" ON "profiles" AS PERMISSIVE FOR DELETE TO public USING ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "rate_limit_buckets_system_only" ON "rate_limit_buckets" AS PERMISSIVE FOR ALL TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "salary_accounts_select_own_or_admin" ON "salary_collection_accounts" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "salary_accounts_insert_system_only" ON "salary_collection_accounts" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "salary_accounts_update_own_or_system" ON "salary_collection_accounts" AS PERMISSIVE FOR UPDATE TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "user_roles_select_own_or_admin" ON "user_roles" AS PERMISSIVE FOR SELECT TO public USING ((profile_id::text = current_setting('app.current_profile_id', true) OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')));--> statement-breakpoint
CREATE POLICY "user_roles_write_system_only" ON "user_roles" AS PERMISSIVE FOR INSERT TO public WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "user_roles_update_system_only" ON "user_roles" AS PERMISSIVE FOR UPDATE TO public USING ((current_setting('app.current_role', true) = 'system_auth')) WITH CHECK ((current_setting('app.current_role', true) = 'system_auth'));--> statement-breakpoint
CREATE POLICY "user_roles_delete_system_only" ON "user_roles" AS PERMISSIVE FOR DELETE TO public USING ((current_setting('app.current_role', true) = 'system_auth'));