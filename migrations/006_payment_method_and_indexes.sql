-- Teach-to-learn credits: an offer (and the booking made from it) is paid either in rupees or in
-- credits. For credits, amount_cents holds the number of credits (1 credit = 1 minute).
ALTER TABLE resolution_requests
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'money' CHECK (payment_method IN ('money', 'credits'));
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'money' CHECK (payment_method IN ('money', 'credits'));

-- Booking lists filter by one person and sort newest first. A composite index serves both the
-- filter and the ORDER BY, so the single-column indexes become redundant.
CREATE INDEX IF NOT EXISTS idx_bookings_poster_created ON bookings (poster_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bookings_resolver_created ON bookings (resolver_user_id, created_at DESC);
DROP INDEX IF EXISTS idx_bookings_poster;
DROP INDEX IF EXISTS idx_bookings_resolver;

-- "My offers" lists a resolver's requests newest first.
CREATE INDEX IF NOT EXISTS idx_resolution_requests_resolver_created ON resolution_requests (resolver_user_id, created_at DESC);
