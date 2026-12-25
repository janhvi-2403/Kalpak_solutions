-- Sign-in code e-mailed after the password (replaces the authenticator app)
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "otp_hash" VARCHAR(64);
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "otp_expires_at" TIMESTAMPTZ(6);
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "otp_attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "otp_sent_at" TIMESTAMPTZ(6);
