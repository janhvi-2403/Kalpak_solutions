-- Department notice board: notices a department head or company admin posts for the department's engineers
CREATE TABLE IF NOT EXISTS "department_announcements" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "title" VARCHAR(150) NOT NULL,
    "message" VARCHAR(2000) NOT NULL,
    "is_urgent" BOOLEAN NOT NULL DEFAULT false,
    "created_by_id" UUID,
    "author_name" VARCHAR(150) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(6),
    CONSTRAINT "department_announcements_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "idx_department_announcements_dept" ON "department_announcements"("tenant_id", "department_id", "created_at");
