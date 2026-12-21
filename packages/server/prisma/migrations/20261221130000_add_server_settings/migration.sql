-- Additive, idempotent general-purpose server settings key/value table.
-- Hand-authored so raw-SQL partial unique indexes and CHECK constraints
-- (encode_jobs_active_recording_id_idx, recording_schedules_active_program_id_idx,
-- recording_playbacks_scope_key_chk, encode_profiles_hw_accel_codec_chk) remain untouched.
CREATE TABLE IF NOT EXISTS "server_settings" (
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "server_settings_pkey" PRIMARY KEY ("key")
);
