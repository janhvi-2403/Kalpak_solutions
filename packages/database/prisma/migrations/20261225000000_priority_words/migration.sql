-- Each company's own urgency words (set by its admin in Settings), checked before the built-in ones
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "priority_words_critical" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "priority_words_high" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "tenant_policies" ADD COLUMN IF NOT EXISTS "priority_words_low" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
