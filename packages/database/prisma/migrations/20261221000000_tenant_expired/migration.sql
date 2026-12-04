-- Companies whose free trial or paid plan ended without payment: set automatically, and back
-- to ACTIVE when they pay. Different from SUSPENDED / CANCELLED, which only the super admin sets.
ALTER TYPE "TenantStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';
