-- Per-company customer chatbot: knowledge base, settings, conversations
CREATE TABLE IF NOT EXISTS "knowledge_articles" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "title" VARCHAR(200) NOT NULL,
  "body" TEXT NOT NULL,
  "keywords" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "category" VARCHAR(80),
  "product_id" UUID,
  "is_published" BOOLEAN NOT NULL DEFAULT true,
  "view_count" INTEGER NOT NULL DEFAULT 0,
  "helpful_count" INTEGER NOT NULL DEFAULT 0,
  "not_helpful_count" INTEGER NOT NULL DEFAULT 0,
  "created_by_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deleted_at" TIMESTAMPTZ(6),
  CONSTRAINT "knowledge_articles_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "idx_knowledge_articles_tenant" ON "knowledge_articles"("tenant_id", "is_published");
DO $$ BEGIN
  ALTER TABLE "knowledge_articles" ADD CONSTRAINT "knowledge_articles_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "chatbot_settings" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "bot_name" VARCHAR(60) NOT NULL DEFAULT 'Support Assistant',
  "greeting" TEXT NOT NULL DEFAULT 'Hi! Ask me anything about our products and services, or I can raise a support ticket for you.',
  "accent_color" VARCHAR(9) NOT NULL DEFAULT '#2563eb',
  "allow_ticket_creation" BOOLEAN NOT NULL DEFAULT true,
  "instructions" TEXT,
  "ai_enabled" BOOLEAN NOT NULL DEFAULT false,
  "ai_provider" VARCHAR(20) NOT NULL DEFAULT 'GEMINI',
  "ai_model" VARCHAR(80),
  "ai_api_key_enc" TEXT,
  "ai_last_error" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "chatbot_settings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "chatbot_settings_tenant_id_key" ON "chatbot_settings"("tenant_id");
DO $$ BEGIN
  ALTER TABLE "chatbot_settings" ADD CONSTRAINT "chatbot_settings_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "chatbot_conversations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "session_key" VARCHAR(64) NOT NULL,
  "messages" JSONB NOT NULL DEFAULT '[]',
  "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  "last_question" TEXT,
  "unanswered" INTEGER NOT NULL DEFAULT 0,
  "ticket_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "chatbot_conversations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "chatbot_conversations_session_key_key" ON "chatbot_conversations"("session_key");
CREATE INDEX IF NOT EXISTS "idx_chatbot_conversations_tenant" ON "chatbot_conversations"("tenant_id", "updated_at");
