-- Invitations remember the exact department (instead of matching by name on acceptance)
ALTER TABLE "invitations" ADD COLUMN IF NOT EXISTS "department_id" UUID;
