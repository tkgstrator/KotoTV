-- Backend hardening migration:
-- 1. Add RBAC ownership columns (created_by_user_id) to recording_rules & recording_schedules
-- 2. Add explicit is_manual & dedup_key columns to recording_schedules
-- 3. Change recording_rules.avoid_duplicates default to false
-- 4. Add partial unique index preventing duplicate active schedules for the same program
-- 5. Add missing performance indexes on programs, recording_schedules, and recordings

ALTER TABLE "recording_rules"
  ALTER COLUMN "avoid_duplicates" SET DEFAULT false,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" TEXT;

ALTER TABLE "recording_schedules"
  ADD COLUMN IF NOT EXISTS "is_manual" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "dedup_key" TEXT,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" TEXT;

-- Backfill existing manual schedules (rule_id IS NULL) as is_manual = true
UPDATE "recording_schedules" SET "is_manual" = true WHERE "rule_id" IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'recording_rules_created_by_user_id_fkey'
  ) THEN
    ALTER TABLE "recording_rules"
      ADD CONSTRAINT "recording_rules_created_by_user_id_fkey"
      FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'recording_schedules_created_by_user_id_fkey'
  ) THEN
    ALTER TABLE "recording_schedules"
      ADD CONSTRAINT "recording_schedules_created_by_user_id_fkey"
      FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "programs_end_at_idx" ON "programs"("end_at");
CREATE INDEX IF NOT EXISTS "programs_channel_id_fetched_at_idx" ON "programs"("channel_id", "fetched_at" DESC);
CREATE INDEX IF NOT EXISTS "recording_rules_created_by_user_id_idx" ON "recording_rules"("created_by_user_id");
CREATE INDEX IF NOT EXISTS "recording_schedules_rule_id_status_start_at_idx" ON "recording_schedules"("rule_id", "status", "start_at");
CREATE INDEX IF NOT EXISTS "recording_schedules_program_id_idx" ON "recording_schedules"("program_id");
CREATE INDEX IF NOT EXISTS "recording_schedules_created_by_user_id_idx" ON "recording_schedules"("created_by_user_id");
CREATE INDEX IF NOT EXISTS "recordings_started_at_idx" ON "recordings"("started_at" DESC);

CREATE UNIQUE INDEX IF NOT EXISTS "recording_schedules_active_program_id_idx"
  ON "recording_schedules"("program_id")
  WHERE "status" IN ('pending', 'recording');
