-- 'missed': the slot passed without the resolver attending enough of it; the poster is refunded
ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_status_check;
ALTER TABLE bookings ADD CONSTRAINT bookings_status_check
  CHECK (status IN ('scheduled', 'completed', 'cancelled', 'missed'));
CREATE INDEX IF NOT EXISTS idx_bookings_scheduled_slot ON bookings (slot_at) WHERE status = 'scheduled';
