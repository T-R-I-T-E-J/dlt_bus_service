/* Operations can move a confirmed booking to another departure.
 *
 * Staff only: students ask, operations move. One transaction keeps the
 * booking code, payment and receipt, frees the old seats, books seats on the
 * new departure (same seat number when free) and reissues each pass with a new
 * QR token so the old one - including any downloaded image - stops working. */
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import * as pay from '../src/domain/payments.ts';
import * as admin from '../src/domain/admin.ts';
import * as boarding from '../src/domain/boarding.ts';
import { resetTables } from './_reset.ts';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const q = (sql: string, a: unknown[] = []) => pool.query(sql, a);

let FROM: string, TO: string, PRICEY: string, ALICE: string, BOB: string, OPS: string, STAFF: string;
const ops = () => ({ userId: OPS, role: 'OPS_ADMIN', name: 'Ops' } as any);
const staff = () => ({ userId: STAFF, role: 'BOARDING_STAFF', name: 'Door' } as any);
const student = () => ({ userId: ALICE, role: 'STUDENT', name: 'Alice' } as any);

async function seed() {
  await resetTables(pool, `users, trips, routes, vehicles, trip_seats, bookings, booking_passengers,
    payments, refunds, boarding_passes, boarding_events, trip_staff, waitlist_entries,
    idempotency_keys, guest_hold_attempts, notification_requests, audit_logs,
    provider_events, sessions, user_credentials, student_profiles`);
  const mk = async (e: string, n: string, r: string) =>
    (await q(`INSERT INTO users (email,name,role,phone) VALUES ($1,$2,$3,'9876543210') RETURNING id`, [e, n, r])).rows[0].id;
  ALICE = await mk('alice-move@woxsen.edu.in', 'Alice', 'STUDENT');
  BOB = await mk('bob-move@woxsen.edu.in', 'Bob', 'STUDENT');
  OPS = await mk('ops-move@dlt.co.in', 'Ops', 'OPS_ADMIN');
  STAFF = await mk('door-move@dlt.co.in', 'Door', 'BOARDING_STAFF');
  const r = (await q(`INSERT INTO routes (code,origin,destination,duration_min) VALUES ('MV-1','Woxsen','Miyapur',75) RETURNING id`)).rows[0].id;
  const v = (await q(`INSERT INTO vehicles (name,registration,row_count) VALUES ('DLT-01','TS07 MV 1111',11) RETURNING id`)).rows[0].id;
  const trip = async (days: number, price: number) => {
    const id = (await q(`INSERT INTO trips (route_id,vehicle_id,departure_at,price,status)
      VALUES ($1,$2, now() + ($3 || ' days')::interval, $4,'DRAFT') RETURNING id`, [r, v, String(days), price])).rows[0].id;
    await q('SELECT materialise_trip_seats($1)', [id]);
    await q("UPDATE trips SET status='OPEN' WHERE id=$1", [id]);
    return id;
  };
  FROM = await trip(2, 320);
  TO = await trip(3, 320);
  PRICEY = await trip(4, 350);
}

/** A paid, confirmed booking on FROM for `user`, one passenger per seat. */
async function paidBooking(user: string, seats: string[], code: string) {
  for (const s of seats) await q('SELECT hold_seat($1,$2,$3::uuid,NULL)', [FROM, s, user]);
  const b = await pay.createBooking({
    tripId: FROM, holder: { userId: user }, contactPhone: '9876543210', idempotencyKey: `mv-${code}`,
    passengers: seats.map((s, i) => ({ seatNumber: s, name: `Passenger ${i + 1}`, studentId: `25WU010000${i}` })),
  });
  const { rows: [p] } = await q(`INSERT INTO payments (booking_id,amount,status,provider,provider_order_id,provider_payment_id)
    VALUES ($1,$2,'SUCCESS','RAZORPAY',$3,$4) RETURNING *`, [b.id, b.totalAmount, 'order_' + code, 'pay_' + code]);
  await q('SELECT settle_booking($1,$2)', [b.id, p.id]);
  return b;
}
const passesOf = (bookingId: string) =>
  q(`SELECT bp.seat_number, bp.trip_seat_id, pass.trip_id, pass.qr_token, pass.status
       FROM booking_passengers bp JOIN boarding_passes pass ON pass.passenger_id = bp.id
      WHERE bp.booking_id = $1 ORDER BY bp.seat_number`, [bookingId]).then(r => r.rows);

after(async () => { await pool.end(); });
beforeEach(seed);

describe('moving a booking to another departure (operations only)', () => {
  test('moves seats, passes and the booking; payment and code stay; old QR stops working', async () => {
    const b = await paidBooking(ALICE, ['2A', '2B'], 'M1');
    const before = await passesOf(b.id);
    const out = await admin.moveBooking(b.id, TO, 'Student asked for the later bus', ops());
    assert.equal(out.moved, 2);
    assert.equal(out.code, b.code);

    const { rows: [after] } = await q('SELECT trip_id, status, code FROM bookings WHERE id=$1', [b.id]);
    assert.equal(after.trip_id, TO);
    assert.equal(after.status, 'CONFIRMED');
    assert.equal(after.code, b.code);

    const passes = await passesOf(b.id);
    assert.deepEqual(passes.map(p => p.seat_number), ['2A', '2B'], 'same seats when they are free');
    for (const [i, p] of passes.entries()) {
      assert.equal(p.trip_id, TO);
      assert.equal(p.status, 'VALID');
      assert.notEqual(p.qr_token, before[i].qr_token, 'a new QR token is issued');
    }
    const oldTokens = before.map(p => p.qr_token);
    const { rows: [stale] } = await q('SELECT count(*)::int n FROM boarding_passes WHERE qr_token = ANY($1)', [oldTokens]);
    assert.equal(stale.n, 0, 'the old QR codes no longer exist');

    const seat = (trip: string, n: string) =>
      q('SELECT status, booking_id FROM trip_seats WHERE trip_id=$1 AND seat_number=$2', [trip, n]).then(r => r.rows[0]);
    assert.deepEqual(await seat(FROM, '2A'), { status: 'AVAILABLE', booking_id: null }, 'old seat is free for others');
    assert.deepEqual(await seat(TO, '2A'), { status: 'BOOKED', booking_id: b.id });

    const { rows: pays } = await q("SELECT count(*)::int n FROM payments WHERE booking_id=$1 AND status='SUCCESS'", [b.id]);
    assert.equal(pays[0].n, 1, 'the payment stays with the booking');

    const { rows: [log] } = await q("SELECT action, reason, entity_id FROM audit_logs WHERE action='booking.moved'");
    assert.equal(log.entity_id, b.id);
    assert.equal(log.reason, 'Student asked for the later bus');
  });

  test('a taken seat number on the new departure gets the next free seat', async () => {
    const other = await paidBooking(BOB, ['3C'], 'M2');
    await admin.moveBooking(other.id, TO, 'Moving Bob first', ops());
    const b = await paidBooking(ALICE, ['3C'], 'M3');
    await admin.moveBooking(b.id, TO, 'Student asked for the later bus', ops());
    const [p] = await passesOf(b.id);
    assert.notEqual(p.seat_number, '3C');
    const { rows: [s] } = await q('SELECT status, booking_id FROM trip_seats WHERE id=$1', [p.trip_seat_id]);
    assert.deepEqual(s, { status: 'BOOKED', booking_id: b.id });
  });

  test('refuses when fares differ, so no money changes hands silently', async () => {
    const b = await paidBooking(ALICE, ['4A'], 'M4');
    await assert.rejects(admin.moveBooking(b.id, PRICEY, 'Wants the later bus', ops()), /fare/i);
    const { rows: [after] } = await q('SELECT trip_id FROM bookings WHERE id=$1', [b.id]);
    assert.equal(after.trip_id, FROM, 'nothing changed');
  });

  test('refuses once a passenger has boarded', async () => {
    const b = await paidBooking(ALICE, ['5A'], 'M5');
    await q("UPDATE trips SET status='BOOKING_CLOSED' WHERE id=$1", [FROM]);
    await q("UPDATE trips SET status='BOARDING' WHERE id=$1", [FROM]);
    const { rows: [pax] } = await q('SELECT id FROM booking_passengers WHERE booking_id=$1', [b.id]);
    await boarding.manualBoard(pax.id, 'Verified at the door', ops(), FROM);
    await assert.rejects(admin.moveBooking(b.id, TO, 'Wants the later bus', ops()), /boarded/i);
  });

  test('refuses a departure that has left, the same departure, or one without enough seats', async () => {
    const b = await paidBooking(ALICE, ['6A', '6B'], 'M6');
    await assert.rejects(admin.moveBooking(b.id, FROM, 'Same trip', ops()), /already on that departure/i);
    await q(`UPDATE trip_seats SET status='BLOCKED', block_reason='test' WHERE trip_id=$1 AND status='AVAILABLE'
              AND seat_number NOT IN ('11A')`, [TO]);
    await assert.rejects(admin.moveBooking(b.id, TO, 'Wants the later bus', ops()), /seat/i);
    for (const s of ['BOOKING_CLOSED', 'BOARDING', 'DEPARTED']) await q('UPDATE trips SET status=$2 WHERE id=$1', [TO, s]);
    await assert.rejects(admin.moveBooking(b.id, TO, 'Wants the later bus', ops()), /unavailable|departed|left/i);
  });

  test('students and boarding staff cannot move bookings; a reason is required', async () => {
    const b = await paidBooking(ALICE, ['7A'], 'M7');
    await assert.rejects(admin.moveBooking(b.id, TO, 'I want to move', student()), (e: any) => e.code === 'FORBIDDEN');
    await assert.rejects(admin.moveBooking(b.id, TO, 'Door move', staff()), (e: any) => e.code === 'FORBIDDEN');
    await assert.rejects(admin.moveBooking(b.id, TO, '', ops()), /reason/i);
  });

  test('two simultaneous moves into one remaining seat: exactly one wins, nothing is double-booked', async () => {
    await q(`UPDATE trip_seats SET status='BLOCKED', block_reason='test' WHERE trip_id=$1 AND seat_number <> '9D'`, [TO]);
    const a = await paidBooking(ALICE, ['9A'], 'M9');
    const bb = await paidBooking(BOB, ['9B'], 'M10');
    const results = await Promise.allSettled([
      admin.moveBooking(a.id, TO, 'Race one', ops()),
      admin.moveBooking(bb.id, TO, 'Race two', ops()),
    ]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const { rows } = await q("SELECT count(*)::int n FROM trip_seats WHERE trip_id=$1 AND status='BOOKED'", [TO]);
    assert.equal(rows[0].n, 1);
    const { rows: [loser] } = await q(`SELECT count(*)::int n FROM bookings WHERE id = ANY($1) AND trip_id=$2`, [[a.id, bb.id], FROM]);
    assert.equal(loser.n, 1, 'the losing booking is untouched on its original departure');
  });

  test('outside the move operation, a booking still cannot change departure', async () => {
    const b = await paidBooking(ALICE, ['8A'], 'M8');
    await assert.rejects(q('UPDATE bookings SET trip_id=$2 WHERE id=$1', [b.id, TO]), /Cannot move booking between trips/);
  });
});
