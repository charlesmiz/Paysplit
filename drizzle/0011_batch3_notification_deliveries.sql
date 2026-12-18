-- Batch 3: Persistent Notification Delivery Audit & Duplicate-Send Protection (FR-24)
-- Forward-only, idempotent migration. Safe to apply on top of Migrations 0000–0010.

CREATE TABLE IF NOT EXISTS "public"."notification_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "profile_id" uuid NOT NULL REFERENCES "public"."profiles"("id") ON DELETE CASCADE,
  "notification_type" text NOT NULL,
  "reporting_period" text,
  "idempotency_key" text NOT NULL UNIQUE,
  "recipient_email" text NOT NULL,
  "subject" text NOT NULL,
  "status" text NOT NULL,
  "attempt_count" integer NOT NULL DEFAULT 1,
  "provider_message_id" text,
  "failure_reason" text,
  "sent_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "notification_deliveries_status_valid" CHECK ("status" IN ('sent', 'failed', 'skipped_disabled')),
  CONSTRAINT "notification_deliveries_attempt_positive" CHECK ("attempt_count" >= 1)
);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "notification_deliveries_profile_created_idx"
  ON "public"."notification_deliveries" ("profile_id", "created_at");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "notification_deliveries_type_period_idx"
  ON "public"."notification_deliveries" ("notification_type", "reporting_period");
--> statement-breakpoint

ALTER TABLE "public"."notification_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

ALTER TABLE "public"."notification_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

DROP POLICY IF EXISTS "notification_deliveries_select_own_or_admin" ON "public"."notification_deliveries";
--> statement-breakpoint

CREATE POLICY "notification_deliveries_select_own_or_admin"
  ON "public"."notification_deliveries"
  AS PERMISSIVE
  FOR SELECT
  TO public
  USING (
    profile_id::text = current_setting('app.current_profile_id', true)
    OR current_setting('app.current_role', true) IN ('admin', 'super_admin', 'system_auth')
  );
--> statement-breakpoint

DROP POLICY IF EXISTS "notification_deliveries_insert_system_only" ON "public"."notification_deliveries";
--> statement-breakpoint

CREATE POLICY "notification_deliveries_insert_system_only"
  ON "public"."notification_deliveries"
  AS PERMISSIVE
  FOR INSERT
  TO public
  WITH CHECK (current_setting('app.current_role', true) = 'system_auth');
--> statement-breakpoint

DROP POLICY IF EXISTS "notification_deliveries_update_system_only" ON "public"."notification_deliveries";
--> statement-breakpoint

CREATE POLICY "notification_deliveries_update_system_only"
  ON "public"."notification_deliveries"
  AS PERMISSIVE
  FOR UPDATE
  TO public
  USING (current_setting('app.current_role', true) = 'system_auth')
  WITH CHECK (current_setting('app.current_role', true) = 'system_auth');
