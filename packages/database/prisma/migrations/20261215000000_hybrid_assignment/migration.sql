-- Hybrid assignment: automatic when routing is confident, otherwise the department head decides
ALTER TYPE "AssignmentStrategy" ADD VALUE IF NOT EXISTS 'HYBRID';

ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "hybrid_min_confidence" INTEGER NOT NULL DEFAULT 70;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "hybrid_critical_mode" VARCHAR(20) NOT NULL DEFAULT 'AUTO_NOTIFY_HEAD';
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "hybrid_hold_contract" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "hybrid_hold_reopened" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "routing_method" VARCHAR(20);
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "routing_confidence" INTEGER;
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "assignment_hold_reason" VARCHAR(500);
