-- Additive, idempotent extension of HwAccelType for Intel QSV and AMD AMF.
-- Hand-authored so raw-SQL partial unique indexes and CHECK constraints from
-- Phase 1/2 (encode_jobs_active_recording_id_idx,
-- recording_schedules_active_program_id_idx, recording_playbacks_scope_key_chk)
-- remain untouched.
ALTER TYPE "HwAccelType" ADD VALUE IF NOT EXISTS 'qsv';
ALTER TYPE "HwAccelType" ADD VALUE IF NOT EXISTS 'amf';

-- DB-level guard against AMF + VP9 (no FFmpeg vp9_amf encoder exists), so
-- concurrent partial PATCHes can never persist the unsupported combination.
-- `hw_accel::text` avoids referencing the just-added 'amf' enum label, which
-- PostgreSQL rejects ("unsafe use of new value") inside the same transaction.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'encode_profiles_hw_accel_codec_chk'
  ) THEN
    ALTER TABLE "encode_profiles"
      ADD CONSTRAINT "encode_profiles_hw_accel_codec_chk"
      CHECK (NOT ("hw_accel"::text = 'amf' AND "codec"::text = 'vp9'));
  END IF;
END $$;
