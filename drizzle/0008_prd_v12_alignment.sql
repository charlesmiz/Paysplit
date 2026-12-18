-- Migration 0008: PRD v1.2 Alignment
-- 1. Enforce max one split rule per Wallet or Beneficiary per customer (FR-09, FR-12, FR-14)
-- 2. Track automatic vs manual allocation execution trigger type (FR-18) & align shortfall policy default (FR-19)
-- 3. Persist per-customer notification preferences (FR-24)

CREATE UNIQUE INDEX IF NOT EXISTS "split_rules_unique_wallet_idx" ON "split_rules" USING btree ("profile_id", "wallet_id") WHERE "wallet_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "split_rules_unique_beneficiary_idx" ON "split_rules" USING btree ("profile_id", "beneficiary_id") WHERE "beneficiary_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "allocation_executions" ADD COLUMN IF NOT EXISTS "trigger_type" text DEFAULT 'manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE "allocation_executions" ALTER COLUMN "shortfall_policy" SET DEFAULT 'skip_and_continue';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'allocation_exec_trigger_type_valid'
      AND connamespace = 'public'::regnamespace
  ) THEN
    ALTER TABLE "allocation_executions"
      ADD CONSTRAINT "allocation_exec_trigger_type_valid"
      CHECK ("trigger_type" IN ('automatic', 'manual'));
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN IF NOT EXISTS "notification_preferences" jsonb DEFAULT '{"salaryArrivalAlerts":true,"disbursementReceipts":true,"failedTransferAlerts":true,"kycStatusUpdates":true,"monthlySplitSummary":true}'::jsonb NOT NULL;
