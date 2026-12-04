-- Monthly AI allowance per plan (plan limits JSON), custom allowance per company, token counts, alerts.
ALTER TABLE "tenant_policies" ADD COLUMN "ai_monthly_allowance" INTEGER;

ALTER TABLE "ai_usage" ADD COLUMN "input_tokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ai_usage" ADD COLUMN "output_tokens" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "ai_usage_alerts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "month" VARCHAR(7) NOT NULL,
    "threshold" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ai_usage_alerts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "uq_ai_usage_alerts" ON "ai_usage_alerts"("tenant_id", "month", "threshold");
ALTER TABLE "ai_usage_alerts" ADD CONSTRAINT "ai_usage_alerts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Account notices in the bell (AI allowance alerts)
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'SYSTEM_ALERT';
