-- Catch-up: tables and columns that were only ever added with `prisma db push`, so a brand-new
-- database (e.g. Neon) could not run 20261220000000_plan_feature_text. Every statement checks
-- first, so it is safe on databases that already have some or all of these objects.

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "CustomerType" AS ENUM ('INDIVIDUAL', 'BUSINESS_PARTNER', 'CORPORATE');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AlterEnum
ALTER TYPE "SupportEmailVerificationStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';
ALTER TYPE "SupportEmailVerificationStatus" ADD VALUE IF NOT EXISTS 'FAILED';

-- AlterEnum

-- AlterTable
ALTER TABLE "customer_assets" ADD COLUMN IF NOT EXISTS "branch_id" UUID;

-- AlterTable
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "alternate_phone" VARCHAR(30),
ADD COLUMN IF NOT EXISTS "billing_address" TEXT,
ADD COLUMN IF NOT EXISTS "business_type" VARCHAR(80),
ADD COLUMN IF NOT EXISTS "country" VARCHAR(100) DEFAULT 'India',
ADD COLUMN IF NOT EXISTS "customer_code" VARCHAR(60),
ADD COLUMN IF NOT EXISTS "customer_type" "CustomerType" NOT NULL DEFAULT 'INDIVIDUAL',
ADD COLUMN IF NOT EXISTS "state" VARCHAR(100),
ADD COLUMN IF NOT EXISTS "tax_id" VARCHAR(50);

-- AlterTable
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "customer_branch_id" UUID,
ADD COLUMN IF NOT EXISTS "customer_contact_id" UUID;

-- AlterTable
ALTER TABLE "support_emails" ADD COLUMN IF NOT EXISTS "last_verification_sent_at" TIMESTAMPTZ(6),
ADD COLUMN IF NOT EXISTS "verification_code_hash" VARCHAR(255),
ADD COLUMN IF NOT EXISTS "verification_expires_at" TIMESTAMPTZ(6),
ADD COLUMN IF NOT EXISTS "verification_token_hash" VARCHAR(255);

-- CreateTable
CREATE TABLE IF NOT EXISTS "customer_branches" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "branch_name" VARCHAR(150) NOT NULL,
    "branch_code" VARCHAR(50),
    "contact_person" VARCHAR(100),
    "phone" VARCHAR(30),
    "email" VARCHAR(255),
    "address" TEXT,
    "city" VARCHAR(100),
    "state" VARCHAR(100),
    "country" VARCHAR(100) DEFAULT 'India',
    "pincode" VARCHAR(20),
    "is_headquarters" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "customer_branches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "customer_contacts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "branch_id" UUID,
    "name" VARCHAR(150) NOT NULL,
    "designation" VARCHAR(100),
    "department" VARCHAR(100),
    "email" VARCHAR(255),
    "phone" VARCHAR(30) NOT NULL,
    "alternate_phone" VARCHAR(30),
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "customer_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "customer_users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "branch_id" UUID,
    "role_title" VARCHAR(100),
    "status" VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_plans" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(50) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "badge" VARCHAR(100),
    "description" TEXT,
    "monthly_price" DECIMAL(12,2) NOT NULL,
    "annual_monthly_price" DECIMAL(12,2) NOT NULL,
    "annual_total_price" DECIMAL(12,2) NOT NULL,
    "discount_percent" INTEGER NOT NULL DEFAULT 20,
    "currency" VARCHAR(10) NOT NULL DEFAULT 'INR',
    "trial_days" INTEGER NOT NULL DEFAULT 0,
    "is_free_trial_allowed" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    "is_recommended" BOOLEAN NOT NULL DEFAULT false,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "limits" JSONB NOT NULL DEFAULT '{}',
    "features" JSONB NOT NULL DEFAULT '{}',
    "highlights" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_plans_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_branches_tenant_id" ON "customer_branches"("tenant_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_branches_customer_id" ON "customer_branches"("customer_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_branches_deleted_at" ON "customer_branches"("deleted_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "customer_branches_customer_id_branch_name_key" ON "customer_branches"("customer_id", "branch_name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_contacts_tenant_id" ON "customer_contacts"("tenant_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_contacts_customer_id" ON "customer_contacts"("customer_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_contacts_branch_id" ON "customer_contacts"("branch_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_contacts_email" ON "customer_contacts"("email");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_contacts_phone" ON "customer_contacts"("phone");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_contacts_deleted_at" ON "customer_contacts"("deleted_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_users_tenant_id" ON "customer_users"("tenant_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_users_customer_id" ON "customer_users"("customer_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_users_user_id" ON "customer_users"("user_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customer_users_branch_id" ON "customer_users"("branch_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "customer_users_customer_id_user_id_key" ON "customer_users"("customer_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_plans_code_key" ON "subscription_plans"("code");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_subscription_plans_status" ON "subscription_plans"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_subscription_plans_display_order" ON "subscription_plans"("display_order");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_assets_branch_id" ON "customer_assets"("branch_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customers_tenant_type" ON "customers"("tenant_id", "customer_type");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_customers_code" ON "customers"("customer_code");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "customers_tenant_id_customer_code_key" ON "customers"("tenant_id", "customer_code");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_tickets_customer_branch_id" ON "service_tickets"("customer_branch_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "idx_tickets_customer_contact_id" ON "service_tickets"("customer_contact_id");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_branches" ADD CONSTRAINT "customer_branches_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_branches" ADD CONSTRAINT "customer_branches_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_contacts" ADD CONSTRAINT "customer_contacts_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_contacts" ADD CONSTRAINT "customer_contacts_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "customer_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_contacts" ADD CONSTRAINT "customer_contacts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_users" ADD CONSTRAINT "customer_users_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_users" ADD CONSTRAINT "customer_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_users" ADD CONSTRAINT "customer_users_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "customer_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_users" ADD CONSTRAINT "customer_users_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "customer_assets" ADD CONSTRAINT "customer_assets_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "customer_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "service_tickets" ADD CONSTRAINT "service_tickets_customer_branch_id_fkey" FOREIGN KEY ("customer_branch_id") REFERENCES "customer_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "service_tickets" ADD CONSTRAINT "service_tickets_customer_contact_id_fkey" FOREIGN KEY ("customer_contact_id") REFERENCES "customer_contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

