-- One free trial per business: hashed e-mail / phone / company domain of companies that had a trial.
CREATE TABLE "trial_claims" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "kind" VARCHAR(10) NOT NULL,
    "value_hash" VARCHAR(64) NOT NULL,
    "tenant_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "trial_claims_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "uq_trial_claims_kind_value" ON "trial_claims"("kind", "value_hash");
ALTER TABLE "trial_claims" ADD CONSTRAINT "trial_claims_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE SET NULL ON UPDATE CASCADE;
