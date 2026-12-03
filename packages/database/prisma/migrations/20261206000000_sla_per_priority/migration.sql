-- Resolution deadline per priority (hours) instead of one "tolerable open days" for every ticket
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "sla_hours_critical" INTEGER NOT NULL DEFAULT 4;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "sla_hours_high" INTEGER NOT NULL DEFAULT 24;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "sla_hours_medium" INTEGER NOT NULL DEFAULT 72;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "sla_hours_low" INTEGER NOT NULL DEFAULT 120;

-- Keep each company's existing deadline for medium tickets
UPDATE "tenant_policies" SET "sla_hours_medium" = "tolerable_open_days" * 24 WHERE "tolerable_open_days" IS NOT NULL;

-- The deadline clock stops while we wait for the customer
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "sla_paused_at" TIMESTAMPTZ(6);
