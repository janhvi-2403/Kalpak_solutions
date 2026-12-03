-- Configurable overdue escalation (null hours = automatic, based on each priority's deadline)
ALTER TABLE "tenant_policies" ADD COLUMN "escalation_enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "tenant_policies" ADD COLUMN "escalate_head_after_hours" INTEGER;
ALTER TABLE "tenant_policies" ADD COLUMN "escalate_admins_after_hours" INTEGER;
