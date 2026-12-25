-- Ticket numbers carry the company's own prefix (INF-2026-0001); null = first letters of the company name
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "ticket_prefix" VARCHAR(6);
