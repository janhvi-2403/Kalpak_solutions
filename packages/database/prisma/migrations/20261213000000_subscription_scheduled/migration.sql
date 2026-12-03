-- Plans paid in advance that start when the current plan ends
ALTER TYPE "SubscriptionStatus" ADD VALUE IF NOT EXISTS 'SCHEDULED';
