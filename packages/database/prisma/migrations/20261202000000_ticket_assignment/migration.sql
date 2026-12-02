-- Ticket assignment, work and closure workflow (Phase 1 foundation)

-- Company assignment settings
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "max_open_tickets_per_agent" INTEGER NOT NULL DEFAULT 10;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "accept_timeout_minutes" INTEGER NOT NULL DEFAULT 120;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "allow_self_assign" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "auto_close_resolved_days" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "reopen_window_days" INTEGER NOT NULL DEFAULT 7;
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "default_department_id" UUID;

-- Employee fairness / capacity
ALTER TABLE "employee_profiles" ADD COLUMN IF NOT EXISTS "last_assigned_at" TIMESTAMPTZ(6);
ALTER TABLE "employee_profiles" ADD COLUMN IF NOT EXISTS "max_open_tickets" INTEGER;

-- Ticket lifecycle tracking
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "category" VARCHAR(100);
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "assigned_at" TIMESTAMPTZ(6);
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "accepted_at" TIMESTAMPTZ(6);
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "first_response_at" TIMESTAMPTZ(6);
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "escalation_level" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "reopen_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "resolution_summary" TEXT;

-- Internal notes vs customer-visible replies
ALTER TABLE "ticket_timeline" ADD COLUMN IF NOT EXISTS "visibility" VARCHAR(20) NOT NULL DEFAULT 'PUBLIC';

