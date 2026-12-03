-- Saved replies staff can insert into the customer chat or notes
CREATE TABLE "canned_replies" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "body" TEXT NOT NULL,
    "visibility" VARCHAR(20) NOT NULL DEFAULT 'PERSONAL',
    "owner_user_id" UUID NOT NULL,
    "usage_count" INTEGER NOT NULL DEFAULT 0,
    "last_used_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "canned_replies_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_canned_replies_tenant_visibility" ON "canned_replies"("tenant_id", "visibility");
CREATE INDEX "idx_canned_replies_tenant_owner" ON "canned_replies"("tenant_id", "owner_user_id");

ALTER TABLE "canned_replies" ADD CONSTRAINT "canned_replies_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
