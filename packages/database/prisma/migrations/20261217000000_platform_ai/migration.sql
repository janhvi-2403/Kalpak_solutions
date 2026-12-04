-- Platform AI: Kalpak provides the AI (one platform key); companies only switch it on or off
ALTER TABLE "tenant_policies" ALTER COLUMN "ai_routing_enabled" SET DEFAULT true;
UPDATE "tenant_policies" SET "ai_routing_enabled" = true;
ALTER TABLE "chatbot_settings" ALTER COLUMN "ai_enabled" SET DEFAULT true;
UPDATE "chatbot_settings" SET "ai_enabled" = true WHERE "ai_api_key_enc" IS NULL;

CREATE TABLE IF NOT EXISTS "ai_usage" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "day" DATE NOT NULL,
    "routing_calls" INTEGER NOT NULL DEFAULT 0,
    "chatbot_calls" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "limited" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ai_usage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_ai_usage_tenant_day" ON "ai_usage"("tenant_id", "day");
CREATE INDEX IF NOT EXISTS "idx_ai_usage_day" ON "ai_usage"("day");
DO $$ BEGIN
  ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "platform_settings" (
    "key" VARCHAR(100) NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
);
