-- Super admin per-company changes to plan limits, e.g. {"maxUsers": 10, "maxDepartments": "UNLIMITED"}
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "limit_adjustments" JSONB NOT NULL DEFAULT '{}';
