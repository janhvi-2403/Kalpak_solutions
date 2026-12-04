-- Smart assignment: previous technician, AI routing fallback, learning from corrections
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "prefer_previous_technician" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "ai_routing_enabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "ai_routing_trust" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "dismissed_keyword_suggestions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "ai_routing_suggestion" JSONB;

CREATE TABLE IF NOT EXISTS "routing_corrections" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "ticket_id" UUID NOT NULL,
    "from_department_id" UUID,
    "to_department_id" UUID NOT NULL,
    "from_method" VARCHAR(20),
    "text" VARCHAR(1200) NOT NULL,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "routing_corrections_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_routing_corrections_ticket_to" ON "routing_corrections"("tenant_id", "ticket_id", "to_department_id");
CREATE INDEX IF NOT EXISTS "idx_routing_corrections_tenant_created" ON "routing_corrections"("tenant_id", "created_at");
DO $$ BEGIN
  ALTER TABLE "routing_corrections" ADD CONSTRAINT "routing_corrections_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
