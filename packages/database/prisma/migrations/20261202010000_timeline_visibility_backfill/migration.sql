-- Hide existing staff-only history from customers.
-- Before visibility existed, internal notes were written with an "[INTERNAL NOTE]" prefix,
-- and assignment history was shown to customers in the portal.
UPDATE "ticket_timeline"
SET "visibility" = 'INTERNAL'
WHERE "visibility" = 'PUBLIC'
  AND (
    "note" LIKE '[INTERNAL NOTE]%'
    OR "event_type" IN ('ASSIGNED', 'REASSIGNED')
  );
