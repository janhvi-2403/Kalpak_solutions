-- Customer satisfaction (CSAT) rating asked for when a ticket is closed
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "satisfaction_score" INTEGER;
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "satisfaction_comment" TEXT;
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "satisfaction_at" TIMESTAMPTZ(6);
CREATE INDEX IF NOT EXISTS "idx_tickets_satisfaction_at" ON "service_tickets" ("tenant_id", "satisfaction_at");
