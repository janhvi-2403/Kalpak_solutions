-- WhatsApp Business (Meta Cloud API): one connection per company + message log
CREATE TABLE IF NOT EXISTS "whatsapp_connections" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "phone_number_id" VARCHAR(40) NOT NULL,
  "business_account_id" VARCHAR(40),
  "display_phone" VARCHAR(40),
  "verified_name" VARCHAR(150),
  "access_token_enc" TEXT NOT NULL,
  "app_secret_enc" TEXT NOT NULL,
  "verify_token" VARCHAR(80) NOT NULL,
  "template_name" VARCHAR(100) NOT NULL DEFAULT 'kalpak_ticket_update',
  "template_language" VARCHAR(15) NOT NULL DEFAULT 'en',
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "last_error" TEXT,
  "last_inbound_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "whatsapp_connections_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_connections_tenant_id_key" ON "whatsapp_connections"("tenant_id");
DO $$ BEGIN
  ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_connections_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "whatsapp_messages" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "direction" VARCHAR(3) NOT NULL,
  "phone" VARCHAR(20) NOT NULL,
  "ticket_id" UUID,
  "wa_message_id" VARCHAR(128),
  "kind" VARCHAR(20) NOT NULL,
  "body" TEXT NOT NULL,
  "status" VARCHAR(20) NOT NULL,
  "error" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "whatsapp_messages_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_messages_wa_message_id_key" ON "whatsapp_messages"("wa_message_id");
CREATE INDEX IF NOT EXISTS "idx_whatsapp_messages_window" ON "whatsapp_messages"("tenant_id", "phone", "direction", "created_at");
CREATE INDEX IF NOT EXISTS "idx_whatsapp_messages_tenant" ON "whatsapp_messages"("tenant_id", "created_at");
