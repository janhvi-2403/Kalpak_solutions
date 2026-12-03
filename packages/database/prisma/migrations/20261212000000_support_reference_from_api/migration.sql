-- The API now sets the reference (works with "prisma db push", which cannot create sequences)
CREATE SEQUENCE IF NOT EXISTS "platform_support_ref_seq" START 1001;
ALTER TABLE "platform_support_requests" ALTER COLUMN "reference" DROP DEFAULT;
