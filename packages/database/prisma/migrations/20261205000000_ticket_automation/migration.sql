-- Phase 4: background ticket automation (accept timeout, queue reminders, overdue escalation, auto-close)

-- When the current assignee was chased for not accepting (reset on every new assignment)
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "accept_escalated_at" TIMESTAMPTZ(6);
-- When the ticket (re-)entered the unassigned queue, and when we last reminded someone about it
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "queued_at" TIMESTAMPTZ(6);
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "queue_reminded_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "idx_tickets_status_due_at" ON "service_tickets" ("status", "due_at");

-- Lease so only one API instance runs the automation at a time (e.g. during a deploy overlap)
CREATE TABLE IF NOT EXISTS "scheduler_leases" (
  "name"        VARCHAR(100) PRIMARY KEY,
  "holder"      VARCHAR(100) NOT NULL,
  "lease_until" TIMESTAMPTZ(6) NOT NULL
);
