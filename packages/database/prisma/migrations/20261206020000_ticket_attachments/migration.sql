-- Files attached to ticket messages (photos of the problem, PDFs, logs).
-- Stored in the database (no paid object storage needed); size and type are limited by the API.
CREATE TABLE IF NOT EXISTS "ticket_attachments" (
  "id"                   UUID         NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"            UUID         NOT NULL,
  "ticket_id"            UUID         NOT NULL,
  "timeline_id"          UUID,
  "file_name"            VARCHAR(255) NOT NULL,
  "mime_type"            VARCHAR(100) NOT NULL,
  "size_bytes"           INTEGER      NOT NULL,
  "sha256"               VARCHAR(64)  NOT NULL,
  "data"                 BYTEA        NOT NULL,
  "visibility"           VARCHAR(20)  NOT NULL DEFAULT 'PUBLIC',
  "uploaded_by_user_id"  UUID,
  "uploaded_by_customer" BOOLEAN      NOT NULL DEFAULT false,
  "created_at"           TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "ticket_attachments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ticket_attachments_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ticket_attachments_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "service_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ticket_attachments_timeline_id_fkey" FOREIGN KEY ("timeline_id") REFERENCES "ticket_timeline"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "idx_ticket_attachments_ticket_id" ON "ticket_attachments" ("ticket_id");
CREATE INDEX IF NOT EXISTS "idx_ticket_attachments_timeline_id" ON "ticket_attachments" ("timeline_id");
CREATE INDEX IF NOT EXISTS "idx_ticket_attachments_tenant_id" ON "ticket_attachments" ("tenant_id");
