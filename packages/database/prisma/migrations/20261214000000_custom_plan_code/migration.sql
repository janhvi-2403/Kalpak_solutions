-- Custom plans: keep the bought plan's own code next to the built-in plan column
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "plan_code" VARCHAR(50);
ALTER TABLE "payment_transactions" ADD COLUMN IF NOT EXISTS "plan_code" VARCHAR(50);
