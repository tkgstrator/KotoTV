-- AlterTable
ALTER TABLE "users" ADD COLUMN     "email" TEXT;

-- CreateTable
CREATE TABLE "email_otp_challenges" (
    "id" TEXT NOT NULL,
    "challenge_hash" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "device_name" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "client_name" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_otp_challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_otp_limits" (
    "user_id" TEXT NOT NULL,
    "last_sent_at" TIMESTAMPTZ,
    "send_count" INTEGER NOT NULL DEFAULT 0,
    "send_window_started_at" TIMESTAMPTZ,
    "fail_count" INTEGER NOT NULL DEFAULT 0,
    "fail_window_started_at" TIMESTAMPTZ,

    CONSTRAINT "email_otp_limits_pkey" PRIMARY KEY ("user_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_otp_challenges_challenge_hash_key" ON "email_otp_challenges"("challenge_hash");

-- CreateIndex
CREATE INDEX "email_otp_challenges_user_id_created_at_idx" ON "email_otp_challenges"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- AddForeignKey
ALTER TABLE "email_otp_challenges" ADD CONSTRAINT "email_otp_challenges_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_otp_limits" ADD CONSTRAINT "email_otp_limits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
