-- CreateTable
CREATE TABLE "email_otp_signups" (
    "id" TEXT NOT NULL,
    "challenge_hash" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "device_name" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "client_name" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_otp_signups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "access_auth_codes" (
    "id" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "code_challenge" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "access_auth_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_otp_signups_challenge_hash_key" ON "email_otp_signups"("challenge_hash");

-- CreateIndex
CREATE INDEX "email_otp_signups_email_created_at_idx" ON "email_otp_signups"("email", "created_at");

-- CreateIndex
CREATE INDEX "email_otp_signups_created_at_idx" ON "email_otp_signups"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "access_auth_codes_code_hash_key" ON "access_auth_codes"("code_hash");

-- CreateIndex
CREATE INDEX "access_auth_codes_email_created_at_idx" ON "access_auth_codes"("email", "created_at");

-- CreateIndex
CREATE INDEX "access_auth_codes_expires_at_idx" ON "access_auth_codes"("expires_at");
