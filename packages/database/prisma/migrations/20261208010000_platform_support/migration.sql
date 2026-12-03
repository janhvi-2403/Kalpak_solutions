-- Company → Kalpak support requests and their conversation
CREATE SEQUENCE IF NOT EXISTS "platform_support_ref_seq" START 1001;

CREATE TABLE "platform_support_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "reference" VARCHAR(20) NOT NULL DEFAULT ('KSR-'::text || lpad((nextval('platform_support_ref_seq'::regclass))::text, 6, '0'::text)),
    "tenant_id" UUID NOT NULL,
    "raised_by_user_id" UUID NOT NULL,
    "subject" VARCHAR(200) NOT NULL,
    "category" VARCHAR(40) NOT NULL,
    "priority" VARCHAR(4) NOT NULL DEFAULT 'P3',
    "status" VARCHAR(30) NOT NULL DEFAULT 'OPEN',
    "assigned_to_user_id" UUID,
    "last_message_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_message_by" VARCHAR(10) NOT NULL DEFAULT 'COMPANY',
    "company_last_seen_at" TIMESTAMPTZ(6),
    "kalpak_last_seen_at" TIMESTAMPTZ(6),
    "first_response_at" TIMESTAMPTZ(6),
    "resolved_at" TIMESTAMPTZ(6),
    "closed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "platform_support_requests_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "platform_support_requests_reference_key" ON "platform_support_requests"("reference");
CREATE INDEX "idx_platform_support_tenant_status" ON "platform_support_requests"("tenant_id", "status");
CREATE INDEX "idx_platform_support_status_last" ON "platform_support_requests"("status", "last_message_at");
ALTER TABLE "platform_support_requests" ADD CONSTRAINT "platform_support_requests_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "platform_support_messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "request_id" UUID NOT NULL,
    "author_type" VARCHAR(10) NOT NULL,
    "author_user_id" UUID,
    "author_name" VARCHAR(150),
    "body" TEXT NOT NULL,
    "is_internal" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "platform_support_messages_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "idx_platform_support_messages_request" ON "platform_support_messages"("request_id", "created_at");
ALTER TABLE "platform_support_messages" ADD CONSTRAINT "platform_support_messages_request_id_fkey"
    FOREIGN KEY ("request_id") REFERENCES "platform_support_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
