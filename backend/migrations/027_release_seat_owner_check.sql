-- 027 · release_seat must refuse anyone who is not the holder.
--
-- The ownership test was `IF NOT ((caller is account AND hold_by = caller) OR
-- (caller is guest AND hold_guest_token = caller))`. When the seat had no owner
-- of the caller's kind (hold_by or hold_guest_token NULL), the comparison was
-- NULL, so the whole condition was NULL and the "not yours" exit was skipped.
-- COALESCE makes an unknown owner a definite "no". Behaviour for the real
-- holder is unchanged; CREATE OR REPLACE keeps the function's owner and grants.

BEGIN;

CREATE OR REPLACE FUNCTION release_seat(
  p_trip_id uuid, p_seat_number text, p_user_id uuid, p_guest_token text DEFAULT NULL
) RETURNS boolean AS $$
DECLARE s trip_seats; owner bookings;
BEGIN
  PERFORM require_trip_action(p_trip_id,'release');
  SELECT * INTO s FROM trip_seats WHERE trip_id=p_trip_id AND seat_number=p_seat_number FOR UPDATE;
  IF NOT FOUND OR s.status<>'HELD' THEN RETURN false; END IF;
  IF NOT COALESCE((p_user_id IS NOT NULL AND s.hold_by=p_user_id) OR
                  (p_guest_token IS NOT NULL AND s.hold_guest_token=p_guest_token), false) THEN
    RETURN false;
  END IF;
  IF s.booking_id IS NOT NULL THEN
    SELECT * INTO owner FROM bookings WHERE id=s.booking_id;
    IF FOUND AND owner.status IN ('PENDING','PAYMENT_PENDING')
       AND owner.hold_expires_at IS NOT NULL AND owner.hold_expires_at>now() THEN
      RAISE EXCEPTION 'seat % belongs to your pending booking % — cancel that booking first, then choose seats again',
        p_seat_number,owner.code USING ERRCODE='unique_violation';
    END IF;
  END IF;
  UPDATE trip_seats SET status='AVAILABLE',hold_by=NULL,hold_guest_token=NULL,
    hold_expires_at=NULL,booking_id=NULL,updated_at=now() WHERE id=s.id;
  RETURN true;
END;
$$ LANGUAGE plpgsql;

INSERT INTO schema_migrations(filename) VALUES ('027_release_seat_owner_check.sql')
  ON CONFLICT (filename) DO NOTHING;

COMMIT;
