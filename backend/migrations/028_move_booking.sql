-- 028 · Operations can move a confirmed booking to another departure.
--
-- Students ask; operations move. A booking stays bound to its trip everywhere
-- else: guard_trip_booking still refuses a trip change, except inside
-- move_booking(), which marks its own transaction for that one booking.
--
-- One transaction: the booking keeps its code, payment and receipt; seats on
-- the old departure are freed; seats on the new one are booked (the same seat
-- number when it is free, otherwise the next free seat); every pass moves to
-- the new departure with a NEW QR token, so the old one - including a
-- downloaded image - stops working. Refused when fares differ (no money moves
-- silently), when anyone has boarded or been recorded at the door, when the
-- new departure has left or lacks seats, or for anything but a confirmed
-- booking. Seat-hold admission uses the same per-trip advisory locks, taken in
-- a fixed order, so a move cannot race a student holding seats.

BEGIN;

INSERT INTO role_permissions (role, permission) VALUES
  ('OPS_ADMIN', 'booking.move'),
  ('SUPER_ADMIN', 'booking.move')
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION guard_trip_booking() RETURNS trigger AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM check_trip_action(NEW.trip_id,CASE WHEN NEW.kind='ONLINE' THEN 'book' ELSE 'settle' END);
  ELSE
    IF NEW.trip_id<>OLD.trip_id
       AND current_setting('dlt.moving_booking', true) IS DISTINCT FROM OLD.id::text THEN
      RAISE EXCEPTION 'Cannot move booking between trips' USING ERRCODE='23514';
    END IF;
    IF (NEW.status,NEW.unit_price,NEW.total_amount) IS DISTINCT FROM (OLD.status,OLD.unit_price,OLD.total_amount) THEN
      PERFORM check_trip_action(OLD.trip_id,'settle');
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION move_booking(p_booking uuid, p_target uuid)
RETURNS TABLE(moved int, from_trip uuid, to_trip uuid, seats text) AS $$
DECLARE
  b bookings; src trips; dst trips; pax record; seat trip_seats;
  lock_a uuid; lock_b uuid; wanted int; free int; n int := 0; list text := '';
BEGIN
  SELECT * INTO b FROM bookings WHERE id=p_booking FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Booking not found' USING ERRCODE='P0002'; END IF;
  IF b.trip_id = p_target THEN
    RAISE EXCEPTION 'The booking is already on that departure' USING ERRCODE='23514'; END IF;
  IF b.status <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'Only a confirmed booking can be moved (this one is %)', lower(b.status::text) USING ERRCODE='23514'; END IF;

  -- Same admission locks as seat holds, in a fixed order across both trips.
  IF b.trip_id::text < p_target::text THEN lock_a := b.trip_id; lock_b := p_target;
  ELSE lock_a := p_target; lock_b := b.trip_id; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('dlt:hold-budget:' || lock_a::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('dlt:hold-budget:' || lock_b::text, 0));
  PERFORM require_trip_action(lock_a, 'settle');
  PERFORM require_trip_action(lock_b, 'settle');
  SELECT * INTO src FROM trips WHERE id = b.trip_id;
  SELECT * INTO dst FROM trips WHERE id = p_target;
  IF dst.departure_at <= now() THEN
    RAISE EXCEPTION 'That departure has already left' USING ERRCODE='23514'; END IF;
  IF dst.price <> b.unit_price THEN
    RAISE EXCEPTION 'The fare differs (₹% paid, ₹% on that departure). Cancel and rebook instead.', b.unit_price, dst.price
      USING ERRCODE='23514'; END IF;
  IF EXISTS (SELECT 1 FROM booking_passengers WHERE booking_id=b.id
              AND boarding_status NOT IN ('NOT_BOARDED','CANCELLED')) THEN
    RAISE EXCEPTION 'A passenger on this booking has already boarded or been recorded at the door' USING ERRCODE='23514'; END IF;

  SELECT count(*) INTO wanted FROM booking_passengers WHERE booking_id=b.id AND boarding_status='NOT_BOARDED';
  IF wanted = 0 THEN RAISE EXCEPTION 'No passenger on this booking is travelling' USING ERRCODE='23514'; END IF;
  SELECT count(*) INTO free FROM trip_seats WHERE trip_id=p_target AND status='AVAILABLE';
  IF free < wanted THEN
    RAISE EXCEPTION 'Only % seat(s) free on that departure; this booking needs %', free, wanted USING ERRCODE='23514'; END IF;

  -- The one sanctioned trip change, for this booking, in this transaction only.
  PERFORM set_config('dlt.moving_booking', b.id::text, true);

  UPDATE trip_seats SET status='AVAILABLE', booking_id=NULL, hold_by=NULL, hold_guest_token=NULL,
         hold_expires_at=NULL, updated_at=now()
   WHERE trip_id=b.trip_id AND booking_id=b.id;
  UPDATE bookings SET trip_id=p_target, updated_at=now() WHERE id=b.id;

  FOR pax IN SELECT id, seat_number FROM booking_passengers
              WHERE booking_id=b.id AND boarding_status='NOT_BOARDED'
              ORDER BY seat_row_order, seat_number LOOP
    SELECT * INTO seat FROM trip_seats
     WHERE trip_id=p_target AND status='AVAILABLE'
     ORDER BY (seat_number = pax.seat_number) DESC, seat_row, seat_number
     LIMIT 1 FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ran out of seats on that departure' USING ERRCODE='23514'; END IF;
    UPDATE trip_seats SET status='BOOKED', booking_id=b.id, updated_at=now() WHERE id=seat.id;
    UPDATE booking_passengers SET trip_seat_id=seat.id, seat_number=seat.seat_number, seat_type=seat.seat_type
     WHERE id=pax.id;
    UPDATE boarding_passes
       SET trip_id=p_target, qr_token='dlt.' || encode(gen_random_bytes(14), 'hex'),
           status='VALID', issued_at=now(), voided_at=NULL
     WHERE passenger_id=pax.id;
    n := n + 1;
    list := list || CASE WHEN list = '' THEN '' ELSE ', ' END || seat.seat_number;
  END LOOP;

  RETURN QUERY SELECT n, src.id, dst.id, list;
END;
$$ LANGUAGE plpgsql;

INSERT INTO schema_migrations (filename) VALUES ('028_move_booking.sql');

COMMIT;
