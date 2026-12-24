-- A resolver could send any number of pending offers for the same doubt, cluttering the poster's
-- list with near-identical cards. Keep only each resolver's newest pending offer per doubt,
-- then enforce one at a time. A rejected offer doesn't count, so they can still offer again.
UPDATE resolution_requests r
SET status = 'rejected', updated_at = now()
WHERE r.status = 'pending'
  AND EXISTS (
    SELECT 1 FROM resolution_requests newer
    WHERE newer.doubt_id = r.doubt_id
      AND newer.resolver_user_id = r.resolver_user_id
      AND newer.status = 'pending'
      AND (newer.created_at, newer.id) > (r.created_at, r.id)
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_resolution_requests_one_pending_per_resolver
  ON resolution_requests (doubt_id, resolver_user_id) WHERE status = 'pending';
