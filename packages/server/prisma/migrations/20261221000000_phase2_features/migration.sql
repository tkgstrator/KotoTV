-- Phase 2: playback resume/history, inline TS packet counters, post-recording encode queue.
-- Fully idempotent (IF NOT EXISTS / DO $$ guards) so it can be re-applied safely.
-- IMPORTANT: raw-SQL invariants below are NOT expressible in the Prisma DSL and must never be
-- dropped by `prisma migrate dev`:
--   * recording_schedules_active_program_id_idx (Phase 1 partial unique index, preserved)
--   * encode_jobs_active_recording_id_idx       (at most one pending/running job per recording)
--   * recording_playbacks_scope_key_chk         (scope_key = COALESCE(user_id, '__anonymous__'))

DO $$ BEGIN
  CREATE TYPE "EncodeJobStatus" AS ENUM ('pending', 'running', 'completed', 'failed', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "encode_profiles"
  ADD COLUMN IF NOT EXISTS "delete_original" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "recordings"
  ADD COLUMN IF NOT EXISTS "drop_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "error_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "scramble_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "encoded_profile_id" TEXT,
  ADD COLUMN IF NOT EXISTS "original_file_path" TEXT;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recordings_encoded_profile_id_fkey') THEN
    ALTER TABLE "recordings"
      ADD CONSTRAINT "recordings_encoded_profile_id_fkey"
      FOREIGN KEY ("encoded_profile_id") REFERENCES "encode_profiles"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "recordings_encoded_profile_id_idx"
  ON "recordings"("encoded_profile_id");

CREATE TABLE IF NOT EXISTS "recording_playbacks" (
  "id" TEXT NOT NULL,
  "recording_id" TEXT NOT NULL,
  "user_id" TEXT,
  "scope_key" TEXT NOT NULL,
  "position_sec" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "duration_sec" DOUBLE PRECISION,
  "completed" BOOLEAN NOT NULL DEFAULT false,
  "client_updated_at_ms" BIGINT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "recording_playbacks_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recording_playbacks_scope_key_chk') THEN
    ALTER TABLE "recording_playbacks"
      ADD CONSTRAINT "recording_playbacks_scope_key_chk"
      CHECK ("scope_key" = COALESCE("user_id", '__anonymous__'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recording_playbacks_recording_id_fkey') THEN
    ALTER TABLE "recording_playbacks"
      ADD CONSTRAINT "recording_playbacks_recording_id_fkey"
      FOREIGN KEY ("recording_id") REFERENCES "recordings"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recording_playbacks_user_id_fkey') THEN
    ALTER TABLE "recording_playbacks"
      ADD CONSTRAINT "recording_playbacks_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "recording_playbacks_recording_id_scope_key_key"
  ON "recording_playbacks"("recording_id", "scope_key");
CREATE INDEX IF NOT EXISTS "recording_playbacks_scope_key_updated_at_id_idx"
  ON "recording_playbacks"("scope_key", "updated_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "recording_playbacks_user_id_idx"
  ON "recording_playbacks"("user_id");

CREATE TABLE IF NOT EXISTS "encode_jobs" (
  "id" TEXT NOT NULL,
  "recording_id" TEXT NOT NULL,
  "profile_id" TEXT,
  "timing" "RuleEncodeTiming" NOT NULL DEFAULT 'immediate',
  "status" "EncodeJobStatus" NOT NULL DEFAULT 'pending',
  "progress" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "delete_original" BOOLEAN NOT NULL DEFAULT false,
  "output_path" TEXT,
  "temp_output_path" TEXT,
  "pending_original_delete_paths" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "original_size_bytes" BIGINT,
  "encoded_size_bytes" BIGINT,
  "error_reason" TEXT,
  "started_at" TIMESTAMPTZ,
  "completed_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "encode_jobs_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'encode_jobs_recording_id_fkey') THEN
    ALTER TABLE "encode_jobs"
      ADD CONSTRAINT "encode_jobs_recording_id_fkey"
      FOREIGN KEY ("recording_id") REFERENCES "recordings"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'encode_jobs_profile_id_fkey') THEN
    ALTER TABLE "encode_jobs"
      ADD CONSTRAINT "encode_jobs_profile_id_fkey"
      FOREIGN KEY ("profile_id") REFERENCES "encode_profiles"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "encode_jobs_status_created_at_idx" ON "encode_jobs"("status", "created_at");
CREATE INDEX IF NOT EXISTS "encode_jobs_recording_id_idx" ON "encode_jobs"("recording_id");
CREATE INDEX IF NOT EXISTS "encode_jobs_profile_id_idx" ON "encode_jobs"("profile_id");

-- At most one active (pending/running) encode job per recording.
CREATE UNIQUE INDEX IF NOT EXISTS "encode_jobs_active_recording_id_idx"
  ON "encode_jobs"("recording_id")
  WHERE "status" IN ('pending', 'running');

-- Preserve Phase 1 partial unique index verbatim.
CREATE UNIQUE INDEX IF NOT EXISTS "recording_schedules_active_program_id_idx"
  ON "recording_schedules"("program_id")
  WHERE "status" IN ('pending', 'recording');
