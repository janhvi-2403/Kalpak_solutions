-- Department skills, services and issue types (they were only kept in the browser before)
ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "skills" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "services" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "issue_types" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
