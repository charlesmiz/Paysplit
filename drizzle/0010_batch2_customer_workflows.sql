-- ============================================================================
-- PaySplit Migration 0010 — Batch 2: Complete Customer Workflows, Split Rules,
-- Wallet Descriptions, and Safe Account Closure (PRD v1.2 FR-06, FR-09, FR-14..17, FR-26)
--
-- Forward-only, idempotent migration. Safe to apply on top of 0000 -> 0009.
-- Never mutates or deletes existing financial ledger or audit records.
-- ============================================================================

ALTER TYPE "public"."split_rule_status" ADD VALUE IF NOT EXISTS 'draft';
--> statement-breakpoint

ALTER TYPE "public"."account_status" ADD VALUE IF NOT EXISTS 'closed';
--> statement-breakpoint

-- Clamp any hypothetical pre-existing split_rules priorities outside 1..10
-- before tightening the PostgreSQL CHECK constraint to 1..10 inclusive (FR-15).
UPDATE "public"."split_rules"
SET "priority" = LEAST(GREATEST("priority", 1), 10)
WHERE "priority" < 1 OR "priority" > 10;
--> statement-breakpoint

ALTER TABLE "public"."split_rules"
  DROP CONSTRAINT IF EXISTS "split_rules_priority_positive";
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'split_rules_priority_range'
      AND connamespace = 'public'::regnamespace
  ) THEN
    ALTER TABLE "public"."split_rules"
      ADD CONSTRAINT "split_rules_priority_range"
      CHECK ("priority" >= 1 AND "priority" <= 10);
  END IF;
END $$;
--> statement-breakpoint

-- Optional nullable wallet description (max 200 characters) — FR-09
ALTER TABLE "public"."wallets"
  ADD COLUMN IF NOT EXISTS "description" text;
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'wallets_description_length_check'
      AND connamespace = 'public'::regnamespace
  ) THEN
    ALTER TABLE "public"."wallets"
      ADD CONSTRAINT "wallets_description_length_check"
      CHECK ("description" IS NULL OR char_length("description") <= 200);
  END IF;
END $$;
--> statement-breakpoint

-- Safe customer account closure timestamp (preserves all financial records) — FR-26
ALTER TABLE "public"."profiles"
  ADD COLUMN IF NOT EXISTS "closed_at" timestamp with time zone;
--> statement-breakpoint
