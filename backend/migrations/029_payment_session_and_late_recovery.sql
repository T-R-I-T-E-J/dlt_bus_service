-- 029 · Payment session deadline, payment-aware sweeper, safe late-payment recovery.
--
-- INCIDENT (DLT-94094, 9 Dec 2026): checkout was opened at 13:22, the 10-minute
-- hold lapsed at 13:32 and the sweeper abandoned the booking, then the student
-- paid by UPI at 13:42. The capture landed on an abandoned booking whose seats
-- were still free, and settle_booking_v2 refused to reuse them.
--
-- WHAT THIS MIGRATION DOES (refunds are deliberately NOT touched):
--
--  1. PAYMENT SESSION. A payment attempt gets a deadline exactly 15 minutes
--     after checkout opens: payments.checkout_opened_at / checkout_expires_at.
--       * the CHECK constraint pins expires = opened + 15 minutes;
--       * a trigger makes both columns write-once, so no code path (or later
--         bug) can ever extend a session, and re-opening checkout cannot
--         renew it. There is no separate "ceiling": the 15 minutes IS the limit.
--
--  2. SWEEPER. sweep_expired_holds() now
--       * locks candidate bookings first (FOR UPDATE SKIP LOCKED) so it never
--         waits on, or fights, a booking that is being settled (same lock
--         order as settle_booking_v2: booking before seats; removes the
--         seats-then-bookings inversion behind the observed 40P01 deadlock);
--       * leaves a booking alone while a payment session is still open;
--       * when it does abandon a booking it also closes that booking's open
--         payment sessions (status CANCELLED), and releases only the seats of
--         bookings it actually abandoned, plus ordinary cart holds.
--
--  3. LATE-PAYMENT RECOVERY. settle_booking_v2 used to answer REFUND_REQUIRED for
--     every ABANDONED booking, even when its seats were still free. Now, for an
--     ABANDONED booking on an open trip, it claims the booking's own seats only
--     if EVERY one of them is still AVAILABLE; it takes the per-seat locks first
--     and decides before it writes anything. If any seat has gone to someone
--     else (or is missing) it returns REFUND_REQUIRED exactly as before and has
--     changed nothing. CANCELLED_* bookings and closed trips are unchanged.
--     Never overwrites another customer's seat: the per-seat row lock and the
--     partial unique index trip_seats_one_booking_per_seat still apply.
--
-- Additive and forward-only: two nullable columns, one constraint, one trigger,
-- and CREATE OR REPLACE of two functions with unchanged signatures.

BEGIN;

ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_opened_at  timestamptz;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_expires_at timestamptz;

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_session_is_15_minutes;
ALTER TABLE payments ADD CONSTRAINT payments_session_is_15_minutes CHECK (
  (checkout_opened_at IS NULL AND checkout_expires_at IS NULL)
  OR (checkout_opened_at IS NOT NULL
      AND checkout_expires_at = checkout_opened_at + interval '15 minutes'));

CREATE OR REPLACE FUNCTION payments_session_write_once() RETURNS trigger AS $$
BEGIN
  IF OLD.checkout_opened_at IS NOT NULL
     AND (NEW.checkout_opened_at  IS DISTINCT FROM OLD.checkout_opened_at
       OR NEW.checkout_expires_at IS DISTINCT FROM OLD.checkout_expires_at) THEN
    RAISE EXCEPTION 'A payment session deadline cannot be changed once set'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS payments_session_write_once_trg ON payments;
CREATE TRIGGER payments_session_write_once_trg
  BEFORE UPDATE OF checkout_opened_at, checkout_expires_at ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_session_write_once();

-- ---------------------------------------------------------------- sweeper
CREATE OR REPLACE FUNCTION sweep_expired_holds() RETURNS TABLE(seats_released int,bookings_abandoned int) AS $$
DECLARE ns int := 0; nb int := 0; ids uuid[];
BEGIN
  -- 1. Lock the bookings whose hold has lapsed AND that have no open payment
  --    session. SKIP LOCKED: a booking being settled right now is simply left
  --    for the next run rather than waited on.
  SELECT COALESCE(array_agg(x.id), '{}') INTO ids FROM (
    SELECT b.id FROM bookings b
     WHERE b.status IN ('PENDING','PAYMENT_PENDING')
       AND b.hold_expires_at <= now()
       AND b.trip_id IN (SELECT id FROM trips WHERE status IN ('OPEN','BOOKING_CLOSED','BOARDING'))
       AND NOT EXISTS (SELECT 1 FROM payments p
                        WHERE p.booking_id = b.id AND p.status IN ('CREATED','PENDING')
                          AND p.checkout_expires_at > now())
     FOR UPDATE OF b SKIP LOCKED) x;

  -- 2. Abandon them, and close their open payment sessions.
  WITH changed AS (UPDATE bookings SET status='ABANDONED', updated_at=now()
                    WHERE id = ANY(ids) RETURNING id)
    SELECT count(*) INTO nb FROM changed;
  UPDATE payments SET status='CANCELLED', updated_at=now()
   WHERE booking_id = ANY(ids) AND status IN ('CREATED','PENDING')
     AND checkout_opened_at IS NOT NULL;

  -- 3. Release lapsed HELD seats: cart holds (no booking), seats of the bookings
  --    just abandoned, and seats pointing at a booking that is no longer
  --    PENDING/PAYMENT_PENDING. A seat of a booking that is still alive (open
  --    payment session, or locked by a settlement) is never released here.
  WITH changed AS (UPDATE trip_seats s SET status='AVAILABLE', hold_by=NULL, hold_guest_token=NULL,
        hold_expires_at=NULL, booking_id=NULL, updated_at=now()
      WHERE s.status='HELD' AND s.hold_expires_at <= now()
        AND s.trip_id IN (SELECT id FROM trips WHERE status IN ('DRAFT','OPEN','BOOKING_CLOSED','BOARDING'))
        AND (s.booking_id IS NULL
             OR s.booking_id = ANY(ids)
             OR NOT EXISTS (SELECT 1 FROM bookings b2 WHERE b2.id = s.booking_id
                             AND b2.status IN ('PENDING','PAYMENT_PENDING')))
      RETURNING s.id)
    SELECT count(*) INTO ns FROM changed;

  RETURN QUERY SELECT ns, nb;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------- settlement
CREATE OR REPLACE FUNCTION settle_booking_v2(p_booking_id uuid, p_payment_id uuid)
RETURNS TABLE(outcome text, seats_claimed integer, seats_lost integer, refund_amount integer)
LANGUAGE plpgsql AS $$
DECLARE b bookings; pax booking_passengers; s trip_seats; tok text; t trips;
  found_seat boolean; claimable boolean; n_claimed int:=0; n_lost int:=0; n_pax int:=0;
BEGIN
  SELECT b0.* INTO b FROM bookings b0 WHERE b0.id=p_booking_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'booking not found' USING ERRCODE='no_data_found'; END IF;
  SELECT * INTO t FROM trips WHERE id=b.trip_id FOR UPDATE;
  SELECT b0.* INTO b FROM bookings b0 WHERE b0.id=p_booking_id FOR UPDATE;
  IF b.status='CONFIRMED' THEN RETURN QUERY SELECT 'ALREADY_CONFIRMED'::text,0,0,0; RETURN; END IF;
  IF b.status IN ('CANCELLED_BY_STUDENT','CANCELLED_BY_DLT')
     OR t.status NOT IN ('OPEN','BOOKING_CLOSED','BOARDING') THEN
    RETURN QUERY SELECT 'REFUND_REQUIRED'::text,0,0,0; RETURN;
  END IF;

  IF b.status='ABANDONED' THEN
    -- LATE-PAYMENT RECOVERY (all-or-nothing). Lock every seat first, in the same
    -- order as the claim loop, and decide before writing anything.
    FOR pax IN SELECT * FROM booking_passengers WHERE booking_id=b.id ORDER BY seat_number LOOP
      n_pax:=n_pax+1;
      found_seat:=false;
      IF pax.trip_seat_id IS NOT NULL THEN
        SELECT * INTO s FROM trip_seats WHERE id=pax.trip_seat_id FOR UPDATE;
        found_seat:=FOUND;
      END IF;
      IF NOT (found_seat AND (s.status='AVAILABLE' OR (s.status='BOOKED' AND s.booking_id=b.id))) THEN
        RETURN QUERY SELECT 'REFUND_REQUIRED'::text,0,0,0; RETURN;   -- nothing was changed
      END IF;
    END LOOP;
    IF n_pax=0 THEN RETURN QUERY SELECT 'REFUND_REQUIRED'::text,0,0,0; RETURN; END IF;
    -- every seat is still free: fall through to the normal claim loop below.
  END IF;

  FOR pax IN SELECT * FROM booking_passengers WHERE booking_id=b.id ORDER BY seat_number LOOP
    found_seat:=false;
    IF pax.trip_seat_id IS NOT NULL THEN
      SELECT * INTO s FROM trip_seats WHERE id=pax.trip_seat_id FOR UPDATE;
      found_seat:=FOUND;
    END IF;
    claimable:=found_seat AND (s.status='AVAILABLE'
      OR (s.status='HELD' AND s.booking_id IS NOT DISTINCT FROM b.id)
      OR (s.status='BOOKED' AND s.booking_id=b.id));
    IF claimable THEN
      UPDATE trip_seats SET status='BOOKED',booking_id=b.id,hold_by=NULL,hold_guest_token=NULL,
        hold_expires_at=NULL,updated_at=now() WHERE id=s.id;
      tok:='dlt.' || encode(gen_random_bytes(14),'hex');
      INSERT INTO boarding_passes (passenger_id,booking_id,trip_id,qr_token)
      VALUES (pax.id,b.id,b.trip_id,tok) ON CONFLICT (passenger_id) DO NOTHING;
      n_claimed:=n_claimed+1;
    ELSE
      UPDATE boarding_passes SET status='VOID',voided_at=now()
        WHERE passenger_id=pax.id AND status='VALID';
      UPDATE booking_passengers SET boarding_status='CANCELLED',trip_seat_id=NULL WHERE id=pax.id;
      n_lost:=n_lost+1;
    END IF;
  END LOOP;
  IF n_claimed=0 THEN RETURN QUERY SELECT 'REFUND_REQUIRED'::text,0,n_lost,0; RETURN; END IF;
  UPDATE bookings SET status='CONFIRMED',hold_expires_at=NULL,updated_at=now() WHERE id=b.id;
  PERFORM convert_waitlist_entry(b.user_id,b.trip_id,b.id);
  IF n_lost=0 THEN
    RETURN QUERY SELECT 'CONFIRMED'::text,n_claimed,0,0;
  ELSE
    RETURN QUERY SELECT 'PARTIAL'::text,n_claimed,n_lost,b.unit_price*n_lost;
  END IF;
END;
$$;

INSERT INTO schema_migrations(filename) VALUES ('029_payment_session_and_late_recovery.sql');
COMMIT;
