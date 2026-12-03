-- Ticket chat: presence and read receipts between the customer and the support team
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "customer_last_seen_at" TIMESTAMPTZ(6);
ALTER TABLE "service_tickets" ADD COLUMN IF NOT EXISTS "staff_last_seen_at" TIMESTAMPTZ(6);
