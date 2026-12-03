-- Per-company feature switches set by the platform super admin (override the plan)
ALTER TABLE "tenant_policies" ADD COLUMN "feature_overrides" JSONB NOT NULL DEFAULT '{}';
