-- Phase 1: Recording reliability, margin preservation, protection & crash recovery columns.
-- IMPORTANT: Preserves partial unique index "recording_schedules_active_program_id_idx"
-- (managed outside the Prisma schema DSL; NEVER drop it when running `prisma migrate dev`).

ALTER TABLE "recording_schedules"
  ADD COLUMN IF NOT EXISTS "margin_start_sec" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "margin_end_sec" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "custom_time" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "recordings"
  ADD COLUMN IF NOT EXISTS "protected" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "is_partial" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "warning_reason" TEXT,
  ADD COLUMN IF NOT EXISTS "temp_file_path" TEXT;

-- Backfill 1: Preserve existing pre-migration manual schedules' custom time windows
-- so the first EPG sync after upgrade never overwrites user-chosen times.
UPDATE "recording_schedules"
SET "custom_time" = true
WHERE "is_manual" = true
  AND "custom_time" = false
  AND "margin_start_sec" = 0
  AND "margin_end_sec" = 0;

-- Backfill 2: Tag existing cancelled schedules of disabled rules as 'rule_disabled'
-- so re-enabling those rules after upgrade reactivates them properly.
UPDATE "recording_schedules" AS s
SET "failure_reason" = 'rule_disabled'
FROM "recording_rules" AS r
WHERE s."rule_id" = r."id"
  AND s."status" = 'cancelled'
  AND s."failure_reason" IS NULL
  AND r."enabled" = false;

-- Assert/preserve guarded partial unique index preventing duplicate active schedules per program
CREATE UNIQUE INDEX IF NOT EXISTS "recording_schedules_active_program_id_idx"
  ON "recording_schedules"("program_id")
  WHERE "status" IN ('pending', 'recording');
