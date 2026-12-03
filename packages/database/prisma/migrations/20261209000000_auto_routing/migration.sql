-- Automatic ticket flow: company keywords per department + on/off switch
ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "routing_keywords" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "auto_routing" BOOLEAN NOT NULL DEFAULT true;
