/* DLT · domain/payments.ts — booking creation, payment, settlement, refunds.
 *
 * The rules are the rules the 222 browser assertions pinned down. What changes
 * is that the browser can no longer reach them, and that the indivisible parts
 * are SQL functions holding row locks rather than JavaScript reading and then
 * writing.
 *
 * The three defects this file exists to keep closed:
 *   F-01  a late settlement must never resurrect an abandoned booking
 *   F-03  a price change must be data the student can accept, never an exception
 *   F-05  money out can never exceed money in
 *
 * PROVIDER NEUTRALITY (Razorpay migration): this file names no acquirer. It
 * depends on the PaymentProvider interface, reads NORMALISED columns from
 * provider_events rather than any raw provider body, and works in whole rupees
 * throughout. Adding or swapping a provider touches an adapter, not this file.
 *
 * WRITTEN, NOT EXECUTED.
 */

import type { PoolClient } from 'pg';
import { query, tx } from '../db/index.ts';
import { AppError } from './errors.ts';
import { audit } from './audit.ts';
import type { PaymentProvider, NormalizedEvent } from './payment-provider.ts';
import { REPORTING_LEAD_MIN, MAX_SEATS_PER_BOOKING, tripEndedSql, type Holder } from './seats.ts';
import { bookingFor, paymentFor, requireOperator, type AnyActor, type Actor } from './authz.ts';
import { can } from './auth.ts';
import { rollNumber, ROLL_NUMBER_HELP } from './roll-number.ts';
import { createHash } from 'node:crypto';
import { requireTripAction } from './trip-policy.ts';

export const CANCELLATION_CUTOFF_HOURS = 24;
/** A payment session lasts AT MOST this long from the moment checkout first
 *  opens for a booking. Enforced in the database (migration 029): the deadline
 *  is stored once, is write-once, and re-opening checkout cannot renew it. The
 *  browser countdown and Razorpay's modal are presentation only. */
export const PAYMENT_SESSION_MIN = 15;

/** Reads the actor's role from the database when a caller did not supply it.
 *  The role is NEVER taken from a request body. */
async function roleOf(userId: string): Promise<string> {
  const { rows: [u] } = await query('SELECT role FROM users WHERE id = $1', [userId]);
  if (!u) throw new AppError('UNAUTHENTICATED', 'Sign in required');
  return u.role;
}

// Human-readable codes use a small random namespace. Retry only their unique
// constraints after a full rollback; seat ownership conflicts must still fail.
export async function withBookingCodeRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt=0;;attempt++) {
    try { return await operation(); }
    catch(e: any) {
      if (e.code !== '23505' || !['bookings_code_key','bookings_boarding_code_key'].includes(e.constraint)) throw e;
      if (attempt>=7) throw new AppError('CONFLICT', 'Could not allocate a booking reference. Please try again.');
    }
  }
}

/* ---------------------------------------------------------------- creation */

export interface PassengerInput { seatNumber: string; name: string; studentId: string; phone?: string }

/** §5: booking creation is idempotent on the client's Idempotency-Key. Two taps
 *  of Continue produce one booking, not two. */
export async function createBooking(input: {
  tripId: string; holder: Holder; contactPhone: string;
  passengers: PassengerInput[]; idempotencyKey: string;
}) {
  validatePassengers(input.passengers, input.contactPhone);

  return withBookingCodeRetry(() => tx(async (c) => {
    const actor: AnyActor = input.holder.userId
      ? { userId: input.holder.userId, role: 'STUDENT' }
      : { guestToken: input.holder.guestToken! };
    const prior = await claimIdempotency(c, input.idempotencyKey, 'POST /bookings', input, actor);
    if (prior) return prior;

    try {
      const { rows: [b] } = await c.query(
        `SELECT * FROM create_booking_from_holds($1,$2::uuid,$3::text,$4,$5::jsonb)`,
        [input.tripId, input.holder.userId ?? null, input.holder.guestToken ?? null,
         input.contactPhone, JSON.stringify(input.passengers)]);
      await audit(c, { actorId: input.holder.userId ?? undefined }, 'booking.created',
        'booking', b.id, null, b.code, null);
      const view = await bookingView(c, b.id);
      await completeIdempotency(c, input.idempotencyKey, 'POST /bookings', view);
      return view;
    } catch (e: any) {
      if (e.code === '23505' && ['bookings_code_key','bookings_boarding_code_key'].includes(e.constraint)) throw e;
      if (e.code === '23505' && /hold on seat/.test(e.message ?? ''))
        throw new AppError('CONFLICT', e.message);
      if (e.code === '23514' || e.code === '23505') throw new AppError('CONFLICT', e.message);
      throw e;
    }
  }));
}

/** `staffTravel`: a complimentary booking by Super Admin may carry an escort or
 *  crew member, who has no Roll Number. Everyone else needs one. */
function validatePassengers(pax: PassengerInput[], contactPhone: string, staffTravel = false) {
  if (!pax?.length) throw new AppError('VALIDATION', 'Add at least one passenger');
  if (pax.length > MAX_SEATS_PER_BOOKING)
    throw new AppError('VALIDATION', `Up to ${MAX_SEATS_PER_BOOKING} passengers in one booking`);
  if (!/^[6-9]\d{9}$/.test((contactPhone ?? '').replace(/\s/g, '')))
    throw new AppError('VALIDATION', 'Enter a valid Indian mobile number for the booking contact');
  for (const p of pax) {
    if (!p.name || p.name.trim().length < 3)
      throw new AppError('VALIDATION', 'Enter a full name for every passenger');
    const roll = rollNumber(p.studentId);
    if (roll) p.studentId = roll;
    else if (!staffTravel) throw new AppError('VALIDATION', `${ROLL_NUMBER_HELP}, for ${p.name.trim()}`);
    else if (!/^[A-Za-z0-9]{4,20}$/.test(p.studentId ?? ''))
      throw new AppError('VALIDATION', 'Enter a Roll Number or staff ID for every passenger');
    if (pax.some((o) => o !== p && rollNumber(o.studentId) === roll && roll))
      throw new AppError('VALIDATION', `Roll Number ${roll} is entered twice. Each passenger has their own.`);
  }
}

/* ---------------------------------------------------------------- repricing
 *
 * F-03, the reproduced defect. The prototype recomputed the total, wrote it,
 * then THREW — and the throw rolled its own correction back, so the same error
 * recurred forever and the booking could never be paid. Here a price change is
 * a RETURN VALUE. Nothing is thrown, the new figure is persisted, and the
 * student is given something they can actually accept.
 */

export async function priceCheck(bookingId: string) {
  const { rows: [r] } = await query('SELECT * FROM check_booking_price($1)', [bookingId]);
  return { changed: r.changed, oldTotal: r.old_total, newTotal: r.new_total };
}

export async function acceptReprice(bookingId: string, actor: Actor) {
  const userId = actor.userId;
  return tx(async (c) => {
    await bookingFor(actor, bookingId, { forUpdate: true, client: c });
    const { rows: [b] } = await c.query('SELECT * FROM accept_reprice($1)', [bookingId]);
    await audit(c, { actorId: userId }, 'booking.reprice_accepted', 'booking', bookingId,
      null, `₹${b.total_amount}`, null);
    return bookingView(c, bookingId);
  });
}

/* ---------------------------------------------------------------- checkout */

export interface CheckoutSession {
  paymentId: string; providerOrderId: string;
  /** What the browser checkout needs to open. Provider-neutral name: for
   *  Razorpay this is the order id; another provider may return a session
   *  token. The client hands it straight to the checkout and interprets nothing. */
  checkoutHandle: string;
  amount: number;
  /** Server-authoritative payment session (migration 029). ISO timestamps; the
   *  client derives its countdown from these and never decides expiry itself. */
  sessionExpiresAt: string;
  holdExpiresAt: string;
  sessionSeconds: number;
  serverNow: string;
}

/** Creates OUR payment row, then the provider order for it. The amount is read
 *  from the booking — never from the request. A client that posts an amount is
 *  ignored, because the browser is not the authority for what anything costs. */
export async function createCheckout(
  bookingId: string, actor: Actor, provider: PaymentProvider
): Promise<CheckoutSession | { repriced: true; oldTotal: number; newTotal: number }> {

  /* F-03: revalidate the fare first, and RETURN the change rather than throwing. */
  /* Authorize BEFORE anything else, including the price read. */
  await bookingFor(actor, bookingId, { permission: 'payment.read' });
  const price = await priceCheck(bookingId);
  if (price.changed) return { repriced: true, oldTotal: price.oldTotal, newTotal: price.newTotal };

  const { payment, booking } = await tx(async (c) => {
    const { rows: [candidate] } = await c.query(
      'SELECT trip_id FROM bookings WHERE id = $1', [bookingId]);
    if (!candidate) throw new AppError('NOT_FOUND', 'Booking not found');
    await requireTripAction(c, candidate.trip_id, 'settle');
    const { rows: [b] } = await c.query(
      /* FOR UPDATE OF b: the row we actually lock is the booking. Postgres
       * refuses a bare FOR UPDATE here because u is the nullable side of the
       * LEFT JOIN (a guest booking has no user row). The join is read-only. */
      `SELECT b.*, u.name, u.phone, u.email FROM bookings b
         LEFT JOIN users u ON u.id = b.user_id WHERE b.id = $1 FOR UPDATE OF b`, [bookingId]);
    if (!b) throw new AppError('NOT_FOUND', 'Booking not found');
    if (b.status === 'CONFIRMED') throw new AppError('CONFLICT', 'That booking is already paid');
    if (['ABANDONED', 'CANCELLED_BY_STUDENT', 'CANCELLED_BY_DLT'].includes(b.status))
      throw new AppError('CONFLICT', 'That booking is no longer active. Start again.');
    if (b.hold_expires_at && new Date(b.hold_expires_at) <= new Date())
      throw new AppError('CONFLICT', 'Your seats went back on sale. Choose again.');

    /* PAYMENT SESSION (029). The payment window is exactly PAYMENT_SESSION_MIN
     * minutes from the first moment checkout opens for this booking, and no
     * longer. The deadline is booking-level (a retry after a failed attempt
     * shares it), is stored once and is write-once in the database, so
     * reopening checkout, retrying, or a repriced second intent can never renew
     * it. Once it has passed no new payment attempt is accepted here, whatever
     * the browser or Razorpay's modal still shows. */
    const { rows: [sess] } = await c.query(
      `SELECT (min(checkout_opened_at) IS NOT NULL
               AND min(checkout_opened_at) + interval '15 minutes' <= now()) AS ended
         FROM payments WHERE booking_id = $1`, [bookingId]);
    if (sess.ended)
      throw new AppError('CONFLICT',
        'The 15-minute payment window has ended, so no new payment can be started. Choose your seats again.');

    /* An existing live intent is reused, so a double tap does not create two
     * provider orders for one booking. */
    const { rows: [live] } = await c.query(
      `SELECT * FROM payments WHERE booking_id = $1 AND status IN ('CREATED','PENDING')
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [bookingId]);
    let p = live && live.amount === b.total_amount ? live : null;
    if (!p) {
      const ins = await c.query(
        `INSERT INTO payments (booking_id, amount, status, provider)
         VALUES ($1,$2,'CREATED',$3) RETURNING *`, [bookingId, b.total_amount, provider.name]);
      p = ins.rows[0];
    }

    /* Open the session on first use only; later calls change nothing. */
    await c.query(
      `UPDATE payments SET checkout_opened_at = s.opened,
              checkout_expires_at = s.opened + interval '15 minutes'
         FROM (SELECT COALESCE(min(checkout_opened_at), now()) AS opened
                 FROM payments WHERE booking_id = $1) s
        WHERE payments.id = $2 AND payments.checkout_opened_at IS NULL`, [bookingId, p.id]);

    /* The seats stay held for the whole session: the booking hold is raised to
     * the session deadline (never lowered, never beyond it), and the seats take
     * the same value in the same transaction (D-4: two clocks for one fact). The
     * sweeper also refuses to abandon a booking with an open session. The 15
     * minutes is the only limit; there is no separate ceiling. */
    await c.query(
      `UPDATE bookings
          SET hold_expires_at = GREATEST(hold_expires_at,
                (SELECT checkout_expires_at FROM payments WHERE id = $2)),
              updated_at = now()
        WHERE id = $1`, [b.id, p.id]);
    await c.query(
      `UPDATE trip_seats
          SET hold_expires_at = (SELECT hold_expires_at FROM bookings WHERE id = $1),
              updated_at = now()
        WHERE booking_id = $1 AND status = 'HELD'`, [b.id]);
    const { rows: [fresh] } = await c.query('SELECT * FROM payments WHERE id = $1', [p.id]);
    return { payment: fresh, booking: b };
  });

  const session = await sessionOf(payment.id);

  if (payment.provider_order_id)
    return { paymentId: payment.id, providerOrderId: payment.provider_order_id,
      checkoutHandle: payment.provider_order_id, amount: payment.amount, ...session };

  /* Outside the transaction: a network call must never hold a row lock. */
  const order = await provider.createOrder({
    reference: payment.id,
    amountRupees: payment.amount,
    customer: {
      id: booking.user_id ?? payment.id,
      name: booking.name ?? 'DLT student',
      phone: booking.contact_phone ?? booking.phone,
      email: booking.email ?? undefined,
    },
    note: `DLT ${booking.code}`,
  });

  await query(
    `UPDATE payments SET provider_order_id = $1, status = 'PENDING', updated_at = now()
      WHERE id = $2 AND status = 'CREATED'`, [order.providerOrderId, payment.id]);

  /* checkoutHandle is what the browser checkout needs. It is not a credential,
   * but it is scoped to this one order. */
  return { paymentId: payment.id, providerOrderId: order.providerOrderId,
    checkoutHandle: order.checkoutHandle, amount: payment.amount, ...session };
}

/** The server's view of one payment session: what the client countdown is built
 *  from. serverNow lets the browser correct for a wrong device clock. */
async function sessionOf(paymentId: string) {
  const { rows: [r] } = await query(
    `SELECT p.checkout_expires_at AS "sessionExpiresAt", b.hold_expires_at AS "holdExpiresAt",
            clock_timestamp() AS "serverNow"
       FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE p.id = $1`, [paymentId]);
  const left = Math.floor((new Date(r.sessionExpiresAt).getTime() - new Date(r.serverNow).getTime()) / 1000);
  return {
    sessionExpiresAt: new Date(r.sessionExpiresAt).toISOString(),
    holdExpiresAt: new Date(r.holdExpiresAt).toISOString(),
    serverNow: new Date(r.serverNow).toISOString(),
    sessionSeconds: Math.max(0, left),
  };
}

/* ---------------------------------------------------------------- webhook
 *
 * The handler's whole job is: verify, record, return 200 fast. Processing runs
 * from provider_events, so a replay is a duplicate-key no-op and a slow
 * database never makes the provider retry. Razorpay treats any non-2xx as a
 * delivery failure and retries with exponential backoff for 24 hours, so
 * responding fast and processing afterwards is not an optimisation — it is what
 * keeps a slow query from turning into a retry storm.
 */

export async function recordWebhook(event: NormalizedEvent, signatureOk: boolean): Promise<{ stored: boolean }> {
  try {
    /* Everything the domain will later act on is normalised HERE, once, by the
     * adapter that produced the event. `raw_body` is kept for audit and for
     * re-normalising if an adapter bug is found — business logic never reads it.
     *
     * Replay protection is the UNIQUE (provider, provider_event_id) index. For
     * Razorpay that id is the `x-razorpay-event-id` header, which their
     * documentation states is unique per event and is their own recommended
     * dedupe key. There is no timestamp in a Razorpay webhook signature, so
     * this index is the ONLY thing preventing a double apply — it carries more
     * weight here than it did under the previous provider. */
    await query(
      `INSERT INTO provider_events (
         provider, provider_event_id, kind, raw_body, signature_ok,
         kind_normalized, amount_rupees, subject_order_id, subject_payment_id,
         subject_refund_id, failure_reason, provider_status,
         payment_id, refund_id)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,
         (SELECT id FROM payments WHERE provider_order_id = $8
             OR (provider_payment_id IS NOT NULL AND provider_payment_id = $9)),
         (SELECT id FROM refunds WHERE provider_refund_id = $10))`,
      [event.provider, event.providerEventId, event.providerStatus ?? event.kind,
       JSON.stringify(event.raw), signatureOk,
       event.kind, event.amountRupees, event.orderId, event.paymentId,
       event.refundId, event.failureReason, event.providerStatus]);
    return { stored: true };
  } catch (e: any) {
    /* §5 replay protection. A second delivery of the same event collides here,
     * and that is SUCCESS — the event is already recorded. Returning an error
     * would make the provider retry: Razorpay treats any non-2xx as a delivery
     * failure and retries with exponential backoff for 24 hours. */
    if (e.code === '23505') return { stored: false };
    throw e;
  }
}

/* ---------------------------------------------------------------- settlement shape
 *
 * 019 adds settle_booking_v2 beside the original scalar settle_booking. Keeping
 * both function names makes a migration-first deploy safe: old code can still
 * call settle_booking, and new code calls settle_booking_v2 once assertReady()
 * has confirmed all migrations are present.
 *
 * Anything other than the expected v2 row is REFUSED and retried rather than
 * guessed at. A shape we do not recognise means the database is not the one this
 * code was built for, and the only safe move is to leave the money untouched
 * and come back. */
const SETTLEMENT_OUTCOMES = new Set(
  ['CONFIRMED', 'ALREADY_CONFIRMED', 'REFUND_REQUIRED', 'PARTIAL']);

interface Settlement {
  outcome: string; seatsClaimed: number; seatsLost: number; refundAmount: number;
}

export function readSettlement(raw: any): Settlement {
  const outcome = raw?.outcome;
  if (typeof outcome !== 'string' || !SETTLEMENT_OUTCOMES.has(outcome)) {
    const e: any = new Error(
      'settle_booking_v2 returned an unrecognised shape — refusing to settle. ' +
      'The application and the database schema are out of step.');
    /* Retryable: during a deploy this resolves by itself once migration and
     * code agree, and retrying is what keeps the payment from being lost. */
    e.retryable = true;
    throw e;
  }
  return {
    outcome,
    seatsClaimed: Number(raw.seats_claimed ?? 0),
    seatsLost: Number(raw.seats_lost ?? 0),
    refundAmount: Number(raw.refund_amount ?? 0),
  };
}

/* 020. Postgres raises these when it wants the CALLER to try again — the work
 * did not fail, it was rolled back so somebody else could proceed. Treating one
 * as terminal discards a captured payment (see 020's header). */
const TRANSIENT_PG = new Set([
  '40001',    // serialization_failure
  '40P01',    // deadlock_detected        <- observed in production on trip_seats
  '55P03',    // lock_not_available
  '57P01',    // admin_shutdown
  '08000', '08003', '08006',  // connection lost mid-statement
]);

/** How many times a transient failure is retried before it is finally recorded
 *  as an error. Bounded so a fault that merely looks transient cannot loop. */
const EVENT_MAX_ATTEMPTS = 8;

let providerEventRetryColumns: boolean | null = null;

export function automaticRefundsEnabled(): boolean {
  const raw = String(process.env.AUTO_REFUNDS_ENABLED ?? 'true').trim().toLowerCase();
  return !['0', 'false', 'off', 'no', 'disabled'].includes(raw);
}

async function hasProviderEventRetryColumns(): Promise<boolean> {
  if (providerEventRetryColumns !== null) return providerEventRetryColumns;
  const { rows } = await query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'provider_events'
        AND column_name IN ('attempts','next_attempt_at')`);
  const cols = new Set(rows.map((r: any) => r.column_name));
  providerEventRetryColumns = cols.has('attempts') && cols.has('next_attempt_at');
  return providerEventRetryColumns;
}

/** Processes unapplied provider events. Safe to run concurrently: each event is
 *  taken with FOR UPDATE SKIP LOCKED, so two workers never process one twice. */
export async function processPendingEvents(provider: PaymentProvider, limit = 50): Promise<number> {
  let done = 0;
  const hasRetryColumns = await hasProviderEventRetryColumns();
  for (;;) {
    let event: { id: string; attempts: number } | null = null;
    const handled = await tx(async (c) => {
      const { rows: [ev] } = await c.query(
        hasRetryColumns
          ? `SELECT * FROM provider_events
              WHERE processed_at IS NULL AND signature_ok = true
                AND (next_attempt_at IS NULL OR next_attempt_at <= now())
              ORDER BY received_at
              FOR UPDATE SKIP LOCKED LIMIT 1`
          : `SELECT * FROM provider_events
              WHERE processed_at IS NULL AND signature_ok = true
              ORDER BY received_at
              FOR UPDATE SKIP LOCKED LIMIT 1`);
      if (!ev) return false;
      event = { id: ev.id, attempts: Number(ev.attempts ?? 0) };
      try {
        await applyEvent(c, ev, provider);
        await c.query('UPDATE provider_events SET processed_at = now() WHERE id = $1', [ev.id]);
      } catch (e: any) {
        /* Let the transaction roll back before recording the error. A database
         * exception leaves the current transaction aborted; writing process_error
         * inside it would mask the original failure and leave the event stuck. */
        throw e;
      }
      return true;
    }).catch(async (e: any) => {
      if (!event) throw e;
      const { id, attempts } = event;
      const next = attempts + 1;
      const message = String(e?.message ?? e).slice(0, 500);

      /* THE FIX: a transient failure is rescheduled, not buried. processed_at
       * stays NULL so the event is genuinely retried; next_attempt_at backs off
       * (2s, 4s, 8s … capped at 5 min) so a contended row does not spin and does
       * not block the events queued behind it. */
      if (hasRetryColumns && (TRANSIENT_PG.has(e?.code) || e?.retryable === true) && next < EVENT_MAX_ATTEMPTS) {
        const backoffSec = Math.min(2 ** next, 300);
        await query(
          `UPDATE provider_events
              SET attempts = $2, process_error = $3,
                  next_attempt_at = now() + ($4 || ' seconds')::interval
            WHERE id = $1`,
          [id, next, `retrying after: ${message}`, String(backoffSec)]);
        return true;
      }

      /* Terminal: a logic failure, or a transient one that never cleared. Same
       * outcome as before — recorded, and visible in operational_alerts. */
      if (hasRetryColumns) {
        await query(
          `UPDATE provider_events
              SET processed_at = now(), attempts = $2, process_error = $3 WHERE id = $1`,
          [id, next, message]);
      } else {
        await query(
          `UPDATE provider_events
              SET processed_at = now(), process_error = $2 WHERE id = $1`,
          [id, message]);
      }
      return true;
    });
    if (!handled || ++done >= limit) break;
  }
  return done;
}

/* Applies ONE recorded event. Reads only NORMALISED columns — no provider
 * payload shape appears here, which is exactly what the Cashfree version leaked
 * when it read `raw_body.data.payment.payment_status` inside business logic. */
async function applyEvent(c: PoolClient, ev: any, provider: PaymentProvider) {
  /* Refund outcomes first: they name a refund, not a payment. Razorpay's
   * documentation calls `refund.processed` the definitive final status, so this
   * is what finally moves a refund off REFUND_PENDING — the gap left open at
   * the end of the previous phase. */
  if (ev.kind_normalized === 'REFUND_PROCESSED' || ev.kind_normalized === 'REFUND_FAILED') {
    if (!ev.refund_id) return;
    const settled = ev.kind_normalized === 'REFUND_PROCESSED';
    await c.query(
      `UPDATE refunds SET status = $2, provider_status = $3, updated_at = now()
        WHERE id = $1 AND status = 'REFUND_PENDING'`,
      [ev.refund_id, settled ? 'REFUNDED' : 'REFUND_FAILED', ev.provider_status]);
    await audit(c, {}, settled ? 'refund.processed' : 'refund.failed',
      'refund', ev.refund_id, 'REFUND_PENDING', ev.provider_status, null);
    return;
  }

  if (!ev.payment_id) return;                       // an event for something we do not have
  const { rows: [target] } = await c.query(
    `SELECT b.trip_id FROM payments p JOIN bookings b ON b.id = p.booking_id
      WHERE p.id = $1`, [ev.payment_id]);
  if (!target) return;
  await c.query('SELECT id FROM trips WHERE id=$1 FOR UPDATE', [target.trip_id]);
  const { rows: [p] } = await c.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [ev.payment_id]);
  if (!p) return;

  /* An order can have a failed attempt followed by a successful one. A capture
   * must replace the failed attempt's ID, since refunds target the capture.
   * Out-of-order failure/authorization events must never replace a settled ID. */
  if (ev.subject_payment_id && (!p.provider_payment_id ||
      (ev.kind_normalized === 'PAYMENT_SUCCEEDED' && !['SUCCESS','DUPLICATE'].includes(p.status)))) {
    await c.query('UPDATE payments SET provider_payment_id = $2, updated_at = now() WHERE id = $1',
      [p.id, ev.subject_payment_id]);
  }

  /* IGNORED covers states that are real but not actionable — notably
   * `payment.authorized`, which may arrive AFTER `payment.captured` because
   * Razorpay does not guarantee webhook ordering. Treating an authorisation as
   * money received would confirm a booking before the funds are ours. */
  if (ev.kind_normalized === 'IGNORED') return;

  const paidAmount = Number(ev.amount_rupees ?? 0);
  const reference = ev.subject_payment_id ?? null;

  if (ev.kind_normalized === 'PAYMENT_FAILED') {
    if (p.status === 'SUCCESS' || p.status === 'DUPLICATE') return; // never downgrade a settled receipt
    await c.query(
      `UPDATE payments SET status='FAILED', failure_reason=$2, provider_reference=$3, updated_at=now()
        WHERE id=$1`, [p.id, ev.failure_reason ?? ev.provider_status, reference]);
    return;
  }
  if (ev.kind_normalized !== 'PAYMENT_SUCCEEDED') return;

  /* A terminal outcome has already been applied to this payment, so a redelivery
   * or a re-queued event must do nothing. Two reasons this guard is explicit
   * rather than implied:
   *
   *   1. a re-queued mismatch would otherwise raise a SECOND discrepancy refund
   *   2. because amount now records what was RECEIVED, a re-queued mismatch
   *      would find the amounts equal and fall through to settle_booking,
   *      confirming a booking that was deliberately left unconfirmed
   *
   * CANCELLED and FAILED are deliberately NOT terminal here: a late capture on
   * a superseded intent must still reach settle_booking, which is what refuses
   * to resurrect an abandoned booking (F-01). */
  if (p.status === 'SUCCESS' || p.status === 'DUPLICATE') return;

  /* Amount mismatch is a discrepancy for operations, never a silent accept. */
  if (paidAmount && Math.round(paidAmount) !== p.amount) {
    const expected = p.amount;                  // what the order asked for
    const received = Math.round(paidAmount);    // what actually arrived
    /* amount records MONEY ACTUALLY RECEIVED. booking_money.received sums it,
     * and the refunds_within_receipts trigger caps refunds by it, so neither can
     * report or return money the acquirer never sent. The intended figure is not
     * lost — it stays on bookings.total_amount, and is named in failure_reason
     * and in the audit entry below. */
    await c.query(
      `UPDATE payments SET amount=$2, status='SUCCESS', provider_reference=$3,
              failure_reason=$4, updated_at=now() WHERE id=$1`,
      [p.id, received, reference,
       `amount mismatch: expected ₹${expected}, received ₹${received}`]);
    await raiseRefund(c, p.booking_id, p.id, received,
      'Amount received does not match the fare — full refund pending', null, false);
    await audit(c, {}, 'payment.amount_mismatch', 'payment', p.id,
      `₹${expected}`, `₹${received}`, null);
    return;
  }

  /* A second successful payment on one booking is a DUPLICATE, refunded, not
   * kept. payments_one_success_per_booking makes the first one authoritative. */
  const { rows: [already] } = await c.query(
    `SELECT id FROM payments WHERE booking_id=$1 AND status='SUCCESS' AND id <> $2`,
    [p.booking_id, p.id]);
  if (already) {
    await c.query(
      `UPDATE payments SET status='DUPLICATE', provider_reference=$2, updated_at=now() WHERE id=$1`,
      [p.id, reference]);
    await raiseRefund(c, p.booking_id, p.id, p.amount, 'Duplicate payment — full refund pending', null, false);
    return;
  }

  await c.query(
    `UPDATE payments SET status='SUCCESS', provider_reference=$2, updated_at=now() WHERE id=$1`,
    [p.id, reference]);

  /* F-01. settle_booking_v2 claims every seat that is still free or already ours,
   * under a per-seat lock, and refuses any seat somebody else now holds — that
   * per-seat refusal, not a booking-status check, is what stops two students
   * landing on one seat.
   *
   * 019 made it allocate seat by seat rather than all-or-nothing. Three
   * outcomes carry money:
   *
   *   CONFIRMED       every seat claimed; nothing to return
   *   PARTIAL         some claimed, some lost — the booking stands on what it
   *                   got and only the lost seats are refunded
   *   REFUND_REQUIRED nothing claimable — full refund, as before
   *
   * The old behaviour refunded a whole booking when ONE seat was gone, and
   * refunded on booking status alone — so a lapsed hold returned money for a
   * seat that was still sitting empty. Both are why this ran five times in two
   * hours in production. */
  const { rows: [before] } = await c.query('SELECT status FROM bookings WHERE id = $1', [p.booking_id]);
  const { rows: [rawSettlement] } = await c.query(
    'SELECT * FROM settle_booking_v2($1,$2)', [p.booking_id, p.id]);
  const s = readSettlement(rawSettlement);

  /* 029 · late-payment recovery. The booking had been abandoned, but every one
   * of its own seats was still free, so settle_booking_v2 claimed them and
   * confirmed it. Recorded distinctly so it is never mistaken for a normal sale. */
  if (s.outcome === 'CONFIRMED' && before?.status === 'ABANDONED')
    await audit(c, {}, 'booking.recovered_late_payment', 'booking', p.booking_id,
      'ABANDONED', `CONFIRMED · ${s.seatsClaimed} seat(s) · ₹${p.amount}`,
      'Payment captured after the booking expired; all original seats were still free');

  if (s.outcome === 'PARTIAL') {
    const lost = s.seatsLost;
    const total = lost + s.seatsClaimed;
    await raiseRefund(c, p.booking_id, p.id, s.refundAmount,
      `${lost} of ${total} seats could not be allocated when payment was confirmed — refund pending for those seats`,
      null, false);
    await c.query(
      `INSERT INTO notification_requests (kind, user_id, reason, status)
       SELECT 'GET_NOTIFIED', user_id,
              'Partial settlement on ' || code || ' — ' || $2::text ||
              ' seat(s) could not be held, refund raised for those seats', 'PENDING'
         FROM bookings WHERE id = $1
       ON CONFLICT (user_id, kind) WHERE status = 'PENDING'
       DO UPDATE SET reason =
         CASE
           WHEN notification_requests.reason LIKE '%Partial settlement%'
             THEN notification_requests.reason
           ELSE concat_ws(' | ', notification_requests.reason, EXCLUDED.reason)
         END`, [p.booking_id, String(lost)]);
    await audit(c, {}, 'payment.partial_settlement', 'booking', p.booking_id,
      `${total} seats`, `${s.seatsClaimed} kept, ₹${s.refundAmount} refund pending`, null);
    return;
  }

  if (s.outcome === 'REFUND_REQUIRED') {
    const { rows: [state] } = await c.query(
      `SELECT b.status, t.status AS trip_status FROM bookings b JOIN trips t ON t.id=b.trip_id
        WHERE b.id=$1`, [p.booking_id]);
    const reason = state.status === 'ABANDONED'
      ? 'Booking expired or was abandoned before payment was verified'
      : ['CANCELLED_BY_STUDENT','CANCELLED_BY_DLT'].includes(state.status)
        ? 'Booking was cancelled before payment was verified'
        : !['OPEN','BOOKING_CLOSED','BOARDING'].includes(state.trip_status)
          ? 'Trip was no longer accepting payment confirmations'
          : 'Selected seats could not be allocated when payment was verified';
    await raiseRefund(c, p.booking_id, p.id, p.amount,
      `${reason} — full refund pending`, null, false);
    await c.query(
      `INSERT INTO notification_requests (kind, user_id, reason, status)
       SELECT 'GET_NOTIFIED', user_id,
              'Late settlement on ' || code || ' — refund raised, seat not reissued', 'PENDING'
         FROM bookings WHERE id = $1
       ON CONFLICT (user_id, kind) WHERE status = 'PENDING'
       DO UPDATE SET reason =
         CASE
           WHEN notification_requests.reason LIKE '%Late settlement%'
             THEN notification_requests.reason
           ELSE concat_ws(' | ', notification_requests.reason, EXCLUDED.reason)
         END`, [p.booking_id]);
    await audit(c, {}, 'payment.late_settlement', 'booking', p.booking_id,
      null, `₹${p.amount} refund pending`, reason);
    return;
  }
  if (s.outcome === 'CONFIRMED')
    await audit(c, {}, 'booking.confirmed', 'booking', p.booking_id, null, `₹${p.amount}`, null);
}

/** Pull-based reconciliation for anything the webhook never delivered. */
/* C-2. THE DEFECT: this took a payment id with no ownership check and returned
 * bookingViewById() — so any authenticated student could reconcile any payment
 * and receive that booking in full (names, student IDs, phone, money).
 *
 * The actor is now required, and the return is a STATUS, not a booking. A caller
 * who is entitled to the booking reads it from GET /bookings/:id, which has its
 * own guard. One disclosure path, one check. */
export async function reconcile(
  paymentId: string, actor: AnyActor, provider: PaymentProvider
): Promise<{ paymentStatus: string; bookingStatus: string; bookingId: string }> {
  const p = await paymentFor(actor, paymentId, { permission: 'payment.reconcile' });
  if (!p.provider_order_id) throw new AppError('INVALID', 'That payment never reached the provider');

  await reconcileOrder({ id: p.id, provider_order_id: p.provider_order_id }, provider);

  const { rows: [after] } = await query(
    `SELECT p.status AS payment_status, b.status AS booking_status
       FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE p.id = $1`, [paymentId]);
  return { paymentStatus: after.payment_status, bookingStatus: after.booking_status,
    bookingId: p.booking_id };
}

async function reconcileOrder(p: { id: string; provider_order_id: string }, provider: PaymentProvider) {
  const order = await provider.fetchOrder(p.provider_order_id);
  /* A deterministic synthesised id, so polling repeatedly cannot apply the same
   * outcome twice, and namespaced so it can never collide with a real provider
   * event id. */
  const event: NormalizedEvent = {
    providerEventId: `reconcile:${p.id}:${order.kind}:${order.providerStatus}`,
    provider: provider.name,
    kind: order.kind,
    providerStatus: order.providerStatus,
    amountRupees: order.amountRupees,
    orderId: order.providerOrderId,
    paymentId: order.paymentId,
    refundId: null,
    failureReason: null,
    raw: { source: 'reconciliation', order },
  };
  await recordWebhook(event, true);
  await processPendingEvents(provider);

}

/** Recover captures even if the browser closes and the webhook is delayed.
 * Claims are persisted before network I/O, bounded and shared across workers.
 * This does not extend holds or resurrect abandoned/cancelled bookings. */
export async function reconcilePendingPayments(provider: PaymentProvider, limit = 25): Promise<number> {
  let checked = 0;
  while (checked < limit) {
    const { rows: [p] } = await query(
      `WITH candidate AS (
         SELECT id FROM payments
          WHERE provider = $1 AND provider_order_id IS NOT NULL
            AND status IN ('CREATED','PENDING','FAILED','CANCELLED')
            AND created_at > now() - interval '24 hours'
            AND (last_reconciled_at IS NULL OR last_reconciled_at < now() - interval '60 seconds')
          ORDER BY last_reconciled_at NULLS FIRST, created_at
          FOR UPDATE SKIP LOCKED LIMIT 1
       ) UPDATE payments p SET last_reconciled_at = now()
          FROM candidate c WHERE p.id = c.id RETURNING p.id, p.provider_order_id`, [provider.name]);
    if (!p) break;
    checked++;
    try {
      await reconcileOrder(p, provider);
      await query('UPDATE payments SET reconciliation_error = NULL WHERE id = $1', [p.id]);
    } catch {
      // An unavailable provider is not evidence of failure or grounds for a refund.
      await query(`UPDATE payments SET reconciliation_error = 'Provider reconciliation failed; retry pending'
                    WHERE id = $1`, [p.id]);
    }
  }
  return checked;
}

/* ---------------------------------------------------------------- refunds
 *
 * F-05 / F-12. One helper raises every refund in the system, so the cap is
 * applied once. booking_money.refundable is the reading; the
 * refunds_within_receipts trigger is the enforcement. A ₹0 booking has
 * received = 0, so refundable = 0, so nothing can be raised against it.
 */

async function raiseRefund(
  c: PoolClient, bookingId: string, paymentId: string | null, amount: number,
  reason: string, actorId: string | null, isOverride: boolean
) {
  const { rows: [m] } = await c.query('SELECT * FROM booking_money WHERE booking_id = $1', [bookingId]);
  const capped = Math.min(Math.round(amount), m?.refundable ?? 0);
  if (capped <= 0) return null;
  const { rows: [r] } = await c.query(
    `INSERT INTO refunds (booking_id, payment_id, amount, reason, requested_by, is_override)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [bookingId, paymentId, capped, reason, actorId, isOverride]);
  return r;
}

/* Refund rows are created inside the transaction that frees the seats, and
 * DISPATCHED afterwards by this job. Two reasons, both deliberate:
 *
 *   1. A network call must never be made while holding a row lock.
 *   2. If the provider call fails, the refund is still recorded as owed.
 *
 * The previous phase had no dispatch at all — refunds were written as
 * REFUND_PENDING and never sent anywhere, so the money never actually moved.
 * That gap is what this closes.
 *
 * Safe to run concurrently: each row is taken FOR UPDATE SKIP LOCKED, and the
 * adapter sends our refund id in the provider's idempotency header. Legacy
 * ambiguous errors (sent without that header) and interrupted dispatches stay
 * for manual reconciliation; never blindly retry them under a new contract. */
export async function dispatchPendingRefunds(provider: PaymentProvider, limit = 25): Promise<number> {
  if (!automaticRefundsEnabled()) return 0;
  let sent = 0;
  const attempted: string[] = [];
  while (attempted.length < limit) {
    const row = await tx(async (c) => {
      const { rows: [r] } = await c.query(
        `SELECT r.*, p.provider_payment_id
           FROM refunds r
           LEFT JOIN payments p ON p.booking_id = r.booking_id AND p.provider = $2
             AND ((r.payment_id IS NOT NULL AND p.id = r.payment_id
                   AND p.status IN ('SUCCESS','DUPLICATE'))
               OR (r.payment_id IS NULL AND p.status = 'SUCCESS'))
          WHERE r.status = 'REFUND_PENDING' AND r.provider_refund_id IS NULL
            AND COALESCE(r.provider_status,'') <> 'dispatching'
            AND COALESCE(r.provider_status,'') <> 'no captured provider payment — needs manual settlement'
            AND COALESCE(r.provider_status,'') NOT LIKE 'dispatch error:%'
            AND (COALESCE(r.provider_status,'') NOT LIKE 'retryable dispatch error:%'
                 OR r.updated_at < now() - interval '60 seconds')
            AND NOT (r.id = ANY($1::uuid[]))
          ORDER BY r.updated_at, r.created_at
          FOR UPDATE OF r SKIP LOCKED LIMIT 1`, [attempted, provider.name]);
      if (!r) return null;
      /* A missing captured payment ID or a different provider needs manual
       * reconciliation. It does not prove that the student was never charged. */
      if (!r.provider_payment_id) {
        await c.query(
          `UPDATE refunds SET provider_status = $2, updated_at = now() WHERE id = $1`,
          [r.id, 'no captured provider payment — needs manual settlement']);
        return { ...r, manual: true };
      }
      /* Claim it, so a second worker does not pick it up while we are on the
       * network. */
      await c.query(`UPDATE refunds SET provider_status = 'dispatching', updated_at = now()
                      WHERE id = $1`, [r.id]);
      return r;
    });
    if (!row) break;
    attempted.push(row.id);
    if (row.manual) continue;

    try {
      const out = await provider.createRefund({
        providerPaymentId: row.provider_payment_id,
        amountRupees: row.amount,
        reference: row.id,                    // our id IS the idempotency handle
        note: row.reason,
      });
      await query(
        `UPDATE refunds SET provider_refund_id = $2, provider_status = $3,
                acquirer_reference = $4,
                status = CASE WHEN $5 = 'REFUND_PROCESSED' THEN 'REFUNDED'::refund_status
                              WHEN $5 = 'REFUND_FAILED'    THEN 'REFUND_FAILED'::refund_status
                              ELSE 'REFUND_PENDING'::refund_status END,
                updated_at = now()
          WHERE id = $1`,
        [row.id, out.providerRefundId, out.providerStatus, out.acquirerReference, out.kind]);
    } catch (e: any) {
      /* Left REFUND_PENDING with the error recorded, so the next run retries.
       * Never marked REFUND_FAILED on OUR network error — that would tell
       * operations the provider refused when it may never have been asked. */
      await query(
        `UPDATE refunds SET provider_status = $2, updated_at = now() WHERE id = $1`,
        [row.id, `retryable dispatch error: ${String(e?.message ?? e).slice(0, 200)}`]);
    }
    if (++sent >= limit) break;
  }
  return sent;
}

export async function cancellationQuote(bookingId: string, actor: AnyActor) {
  await bookingFor(actor, bookingId);
  const { rows: [b] } = await query(
    `SELECT b.status, t.departure_at, m.refundable
       FROM bookings b JOIN trips t ON t.id = b.trip_id
       JOIN booking_money m ON m.booking_id = b.id WHERE b.id = $1`, [bookingId]);
  if (!b) throw new AppError('NOT_FOUND', 'Booking not found');
  const hours = (new Date(b.departure_at).getTime() - Date.now()) / 3600_000;
  const withinPolicy = hours >= CANCELLATION_CUTOFF_HOURS;
  return {
    refundable: withinPolicy && b.refundable > 0,
    amount: withinPolicy ? b.refundable : 0,
    hoursToDeparture: Math.max(0, Math.round(hours)),
    reason: withinPolicy ? null
      : `Cancellations within ${CANCELLATION_CUTOFF_HOURS} hours of departure are not refunded`,
  };
}

/* A passenger may drop an unpaid booking. Once money has been received the
 * ticket is cancelled by DLT support (they message us on WhatsApp), never by the
 * passenger directly, whatever page or script the request came from. */
export const CANCEL_VIA_SUPPORT =
  'Paid tickets are cancelled by DLT support. Message us on WhatsApp with your booking ID.';

export async function cancelBooking(bookingId: string, actor: Actor, reason?: string, unpaidOnly = false) {
  const actorId = actor.userId;
  return tx(async (c) => {
    const { rows: [candidate] } = await c.query(
      'SELECT trip_id FROM bookings WHERE id = $1', [bookingId]);
    if (!candidate) throw new AppError('NOT_FOUND', 'Booking not found');
    await requireTripAction(c, candidate.trip_id, 'cancel');
    /* Ownership OR booking.cancel, via the central guard, with the row locked
     * so the check and the mutation it guards are one transaction. */
    const b = await bookingFor(actor, bookingId,
      { permission: 'booking.cancel', forUpdate: true, client: c });
    if (!unpaidOnly && !(await can(actor.role, 'booking.cancel'))) {
      const { rows: [m] } = await c.query('SELECT received FROM booking_money WHERE booking_id=$1', [bookingId]);
      if (!['PENDING', 'PAYMENT_PENDING', 'CANCELLED_BY_STUDENT', 'CANCELLED_BY_DLT'].includes(b.status) || m.received > 0)
        throw new AppError('FORBIDDEN', CANCEL_VIA_SUPPORT);
    }
    if (unpaidOnly) {
      const { rows: [received] } = await c.query(
        "SELECT EXISTS(SELECT 1 FROM payments WHERE booking_id=$1 AND status IN ('SUCCESS','NOT_APPLICABLE')) AS paid", [bookingId]);
      if (b.status !== 'PAYMENT_PENDING' || received.paid)
        throw new AppError('CONFLICT', 'This booking is already paid or being processed. Manage it explicitly from My Trips.');
    }
    if (['CANCELLED_BY_STUDENT', 'CANCELLED_BY_DLT'].includes(b.status))
      throw new AppError('CONFLICT', 'That booking is already cancelled');

    const quote = await cancellationQuote(bookingId, actor);
    const isStudent = b.user_id === actorId;
    const refund = quote.amount > 0
      ? await raiseRefund(c, bookingId, null, quote.amount,
          reason ?? 'Cancelled by the student', actorId, false)
      : null;

    const released = await c.query('SELECT release_booking_seats($1,$2) AS n',
      [bookingId, isStudent ? 'CANCELLED_BY_STUDENT' : 'CANCELLED_BY_DLT']);
    await audit(c, { actorId }, 'booking.cancelled', 'booking', bookingId, b.status,
      refund ? `refund ₹${refund.amount}` : 'no refund', reason ?? null);

    return { cancelled: true, refundAmount: refund?.amount ?? 0,
      seatsReleased: released.rows[0].n, refundId: refund?.id ?? null };
  });
}

/** How a seat held back after a cancellation is labelled, so the booking can
 *  find it again and offer to put it back on sale. */
export const heldBackReason = (code: string) => `Cancelled · ${code}`;

/** Operations cancels some or all seats of a confirmed booking on request.
 *
 *  - The refund follows the same 24-hour rule as everywhere else. `requestedInTime`
 *    honours a passenger who messaged before the limit but was handled after it;
 *    that is money outside the automatic rule, so it needs refund.override.
 *  - `resell` true returns the seats to sale (waitlist first). False keeps them
 *    off sale, blocked under this booking's code, until someone releases them. */
export async function cancelSeats(bookingId: string, input: {
  passengerIds: string[]; reason: string; resell: boolean; requestedInTime?: boolean;
}, actor: Actor) {
  await requireOperator(actor, 'booking.cancel');
  if (!input.resell) await requireOperator(actor, 'seat.block');
  if (input.requestedInTime) await requireOperator(actor, 'refund.override');
  const why = (input.reason ?? '').trim();
  if (why.length < 4) throw new AppError('VALIDATION', 'A reason is required to cancel seats');
  const wanted = [...new Set(input.passengerIds)];
  if (!wanted.length) throw new AppError('VALIDATION', 'Choose at least one seat to cancel');

  return tx(async (c) => {
    const { rows: [candidate] } = await c.query('SELECT trip_id FROM bookings WHERE id=$1', [bookingId]);
    if (!candidate) throw new AppError('NOT_FOUND', 'Booking not found');
    const trip: any = await requireTripAction(c, candidate.trip_id, 'cancel');
    const b = await bookingFor(actor, bookingId, { permission: 'booking.cancel', forUpdate: true, client: c });
    if (b.trip_id !== candidate.trip_id)
      throw new AppError('CONFLICT', 'This booking was just moved to another trip. Refresh and try again.');
    if (b.status !== 'CONFIRMED')
      throw new AppError('CONFLICT', 'Only a confirmed booking has seats to cancel');

    const { rows: pax } = await c.query(
      `SELECT id, name, seat_number, boarding_status FROM booking_passengers
        WHERE booking_id=$1 AND boarding_status <> 'CANCELLED' ORDER BY seat_number FOR UPDATE`, [bookingId]);
    const chosen = pax.filter((p) => wanted.includes(p.id));
    if (chosen.length !== wanted.length)
      throw new AppError('CONFLICT', 'One of those seats is already cancelled. Refresh and try again.');
    const done = chosen.find((p) => p.boarding_status !== 'NOT_BOARDED');
    if (done) throw new AppError('CONFLICT',
      `${done.name} (seat ${done.seat_number}) is already recorded at the door, so that seat cannot be cancelled`);

    const whole = chosen.length === pax.length;
    const quote = await cancellationQuote(bookingId, actor);
    const { rows: [m] } = await c.query('SELECT refundable FROM booking_money WHERE booking_id=$1', [bookingId]);
    const inPolicy = quote.amount > 0 || !!input.requestedInTime;
    const due = !inPolicy ? 0 : whole ? m.refundable : Math.min(m.refundable, b.unit_price * chosen.length);
    const late = !!input.requestedInTime && quote.amount === 0;
    const refund = due > 0
      ? await raiseRefund(c, bookingId, null, due,
          late ? `Requested before the ${CANCELLATION_CUTOFF_HOURS}-hour limit: ${why}` : why, actor.userId, late)
      : null;

    const ids = chosen.map((p) => p.id), seats = chosen.map((p) => p.seat_number);
    await c.query(`UPDATE booking_passengers SET boarding_status='CANCELLED' WHERE id=ANY($1::uuid[])`, [ids]);
    await c.query(`UPDATE boarding_passes SET status='VOID', voided_at=now()
                    WHERE passenger_id=ANY($1::uuid[]) AND status='VALID'`, [ids]);
    /* Canonical lock order: ascending seat_number (019). */
    await c.query(`SELECT id FROM trip_seats WHERE trip_id=$1 AND booking_id=$2 AND seat_number=ANY($3::text[])
                    ORDER BY seat_number FOR UPDATE`, [b.trip_id, bookingId, seats]);
    const { rows: freed } = await c.query(
      `UPDATE trip_seats SET status=$4::seat_status, block_reason=$5, booking_id=NULL, hold_by=NULL,
              hold_guest_token=NULL, hold_expires_at=NULL, updated_at=now()
        WHERE trip_id=$1 AND booking_id=$2 AND seat_number=ANY($3::text[]) RETURNING id, seat_number`,
      [b.trip_id, bookingId, seats, input.resell ? 'AVAILABLE' : 'BLOCKED',
        input.resell ? null : heldBackReason(b.code)]);
    if (whole) await c.query(`UPDATE bookings SET status='CANCELLED_BY_DLT', updated_at=now() WHERE id=$1`, [bookingId]);

    const held = input.resell ? 'back on sale' : 'kept off sale';
    await audit(c, actor, whole ? 'booking.cancelled' : 'booking.seats_cancelled', 'booking', bookingId,
      'seats ' + pax.map((p) => p.seat_number).join(', '),
      `cancelled ${seats.join(', ')} · ${refund ? 'refund ₹' + refund.amount : 'no refund'} · ${held}`, why);
    if (input.resell) for (const _ of freed) await c.query('SELECT offer_seat_to_waitlist($1)', [b.trip_id]);
    else for (const s of freed)
      await audit(c, actor, 'seat.blocked', 'trip_seat', s.id, 'BOOKED', `Seat ${s.seat_number} BLOCKED`, heldBackReason(b.code));

    return { cancelled: true, whole, seats, refundAmount: refund?.amount ?? 0, refundId: refund?.id ?? null,
      seatsReleased: freed.length, resell: input.resell, bookable: trip.status === 'OPEN' };
  });
}

/** F-12. Super Admin only, explicit amount, mandatory reason, capped by money
 *  actually held, refuses ₹0 — and returns what it really raised, so nothing
 *  can report success on a zero-value action. */
export async function overrideRefund(input: {
  bookingId: string; amount: number; reason: string; cancelBooking?: boolean; actorId: string; idempotencyKey?: string;
}) {
  /* Super Admin only, checked here and not merely on the route.
   *
   * N-1: an earlier draft accepted an optional `actorRole`, so a future caller
   * could have passed a role of its choosing. The role is ALWAYS read from the
   * database for the given actor id — there is no parameter to supply it. */
  await requireOperator({ userId: input.actorId, role: await roleOf(input.actorId) },
    'refund.override');
  if (!input.reason || input.reason.trim().length < 4)
    throw new AppError('VALIDATION', 'A reason is required for a policy override');
  const want = Math.round(Number(input.amount));
  if (!(want > 0))
    throw new AppError('VALIDATION', 'Enter the refund amount. A zero-value override is not an override.');

  return tx(async (c) => {
    if (input.idempotencyKey) {
      const prior = await claimIdempotency(c, input.idempotencyKey, 'refund.override', input, { userId: input.actorId, role: 'SUPER_ADMIN' });
      if (prior) return prior;
    }
    const { rows: [booking] } = await c.query('SELECT trip_id FROM bookings WHERE id=$1', [input.bookingId]);
    if (!booking) throw new AppError('NOT_FOUND', 'Booking not found');
    await requireTripAction(c, booking.trip_id, 'refund');
    const { rows: [m] } = await c.query('SELECT * FROM booking_money WHERE booking_id=$1', [input.bookingId]);
    if (!m) throw new AppError('NOT_FOUND', 'Booking not found');
    if (m.refundable <= 0)
      throw new AppError('CONFLICT',
        `Nothing is left to refund on ${m.code} — ₹${m.received} received, ₹${m.returned} already returned.`);
    if (want > m.refundable)
      throw new AppError('VALIDATION', `₹${want} is more than the ₹${m.refundable} still refundable on ${m.code}.`);

    const r = await raiseRefund(c, input.bookingId, null, want,
      `Policy override: ${input.reason.trim()}`, input.actorId, true);
    let released = 0;
    if (input.cancelBooking) {
      const out = await c.query('SELECT release_booking_seats($1,$2) AS n',
        [input.bookingId, 'CANCELLED_BY_DLT']);
      released = out.rows[0].n;
    }
    await audit(c, { actorId: input.actorId }, 'refund.policy_override', 'booking', input.bookingId,
      'refundable by policy: ₹0', `₹${want}`, input.reason.trim());
    const result = { amount: r!.amount, refundId: r!.id, seatsReleased: released,
      remainingRefundable: m.refundable - want };
    if (input.idempotencyKey) await completeIdempotency(c, input.idempotencyKey, 'refund.override', result);
    return result;
  });
}

/* ---------------------------------------------------------------- manual */

/** §40. Super Admin only. A complimentary booking is worth ₹0 and therefore can
 *  never produce a refund — F-05 by construction, not by a check. */
export async function createManualBooking(input: {
  tripId: string; type: 'COMPLIMENTARY' | 'PAID_EXTERNALLY';
  passengers: PassengerInput[]; contactPhone: string; reason: string; actorId: string; idempotencyKey?: string;
  userId?: string; assignBlocked?: boolean; externalReference?: string; paymentConfirmed?: boolean;
}) {
  /* N-1: role read from the database, never accepted as an argument. */
  await requireOperator({ userId: input.actorId, role: await roleOf(input.actorId) },
    'booking.manual');
  if (!input.reason || input.reason.trim().length < 4)
    throw new AppError('VALIDATION', 'A reason is required for a manual booking');
  validatePassengers(input.passengers, input.contactPhone, input.type === 'COMPLIMENTARY');
  if (input.assignBlocked) {
    await requireOperator({ userId: input.actorId, role: await roleOf(input.actorId) }, 'seat.block');
    if (input.paymentConfirmed !== true || input.type !== 'PAID_EXTERNALLY' || !input.userId || input.passengers.length !== 1 ||
        !input.externalReference?.trim())
      throw new AppError('VALIDATION', 'Choose a customer and enter the collected QR payment reference for one blocked seat');
  }
  if (input.externalReference && input.externalReference.trim().length > 120)
    throw new AppError('VALIDATION', 'Payment reference must be at most 120 characters');

  return withBookingCodeRetry(() => tx(async (c) => {
    if (input.idempotencyKey) {
      const prior = await claimIdempotency(c, input.idempotencyKey, 'booking.manual', input, { userId: input.actorId, role: 'SUPER_ADMIN' });
      if (prior) return prior;
    }
    if (input.externalReference?.trim()) {
      const ref = input.externalReference.trim();
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['dlt:external-payment:' + ref]);
      const { rowCount } = await c.query(
        "SELECT 1 FROM payments WHERE provider='MANUAL_EXTERNAL' AND provider_reference=$1", [ref]);
      if (rowCount) throw new AppError('CONFLICT', 'That external payment reference is already recorded');
    }
    const t = await requireTripAction(c, input.tripId, 'settle');
    if (new Date(t.departure_at).getTime() <= Date.now())
      throw new AppError('CONFLICT', 'That departure has already left');
    if (input.userId) {
      const { rows: [customer] } = await c.query(
        "SELECT id FROM users WHERE id=$1 AND role='STUDENT' AND status='ACTIVE' FOR SHARE", [input.userId]);
      if (!customer) throw new AppError('VALIDATION', 'Choose an active customer account');
    }

    const comp = input.type === 'COMPLIMENTARY';
    const unit = comp ? 0 : t.price;
    const { rows: [b] } = await c.query(
      `INSERT INTO bookings (code, boarding_code, trip_id, status, kind, unit_price,
                             total_amount, contact_phone, manual_reason, user_id)
       VALUES (new_booking_code(), new_boarding_code(), $1, 'CONFIRMED', $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [input.tripId, comp ? 'MANUAL_COMPLIMENTARY' : 'MANUAL_EXTERNAL',
       unit, unit * input.passengers.length, input.contactPhone, input.reason.trim(), input.userId ?? null]);

    for (const p of [...input.passengers].sort((a,b) => a.seatNumber.localeCompare(b.seatNumber))) {
      const { rows: [s] } = await c.query(
        `SELECT * FROM trip_seats WHERE trip_id=$1 AND seat_number=$2 FOR UPDATE`,
        [input.tripId, p.seatNumber]);
      if (!s || s.status !== (input.assignBlocked ? 'BLOCKED' : 'AVAILABLE'))
        throw new AppError('CONFLICT', `Seat ${p.seatNumber} is not ${input.assignBlocked ? 'blocked' : 'available'}`);
      const { rows: [pax] } = await c.query(
        `INSERT INTO booking_passengers (booking_id, trip_seat_id, name, student_id, phone,
                                         seat_number, seat_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [b.id, s.id, p.name, p.studentId, p.phone ?? input.contactPhone, s.seat_number, s.seat_type]);
      await c.query(
        `UPDATE trip_seats SET status='BOOKED', booking_id=$2, hold_by=NULL,
                hold_guest_token=NULL, hold_expires_at=NULL, block_reason=NULL, updated_at=now() WHERE id=$1`,
        [s.id, b.id]);
      if (input.assignBlocked) await audit(c, { actorId: input.actorId }, 'seat.assigned', 'trip_seat', s.id,
        `Seat ${s.seat_number} BLOCKED: ${s.block_reason ?? ''}`, `Seat ${s.seat_number} BOOKED · ${b.code}`,
        input.reason.trim());
      await c.query(
        `INSERT INTO boarding_passes (passenger_id, booking_id, trip_id, qr_token)
         VALUES ($1,$2,$3, 'dlt.' || encode(gen_random_bytes(14),'hex'))`,
        [pax.id, b.id, input.tripId]);
    }

    /* The payment record says plainly what it is. A complimentary seat is
     * NOT_APPLICABLE and never presented as a provider payment. */
    await c.query(
      `INSERT INTO payments (booking_id, amount, status, provider, provider_reference)
       VALUES ($1,$2,$3,$4,$5)`,
      [b.id, unit * input.passengers.length,
       comp ? 'NOT_APPLICABLE' : 'SUCCESS',
       comp ? 'NONE_COMPLIMENTARY' : 'MANUAL_EXTERNAL', input.externalReference?.trim() || null]);

    if (input.userId) await c.query(
      `UPDATE waitlist_entries SET status='CONVERTED', booking_id=$3, updated_at=now()
        WHERE trip_id=$1 AND user_id=$2 AND status='WAITING' AND seats_wanted=1`,
      [input.tripId, input.userId, b.id]);

    await audit(c, { actorId: input.actorId }, 'booking.manual_created', 'booking', b.id,
      null, `${b.kind} ₹${b.total_amount}`, input.reason.trim());
    const result = await bookingView(c, b.id);
    if (input.idempotencyKey) await completeIdempotency(c, input.idempotencyKey, 'booking.manual', result);
    return result;
  }));
}

/* ---------------------------------------------------------------- idempotency */

/* H-4. THE DEFECT: request_hash was JSON.stringify(req).length — a LENGTH, not
 * a digest — and was never compared on replay, so a caller presenting a known
 * key received the stored response of the ORIGINAL request (a full booking
 * view). Keys are client-chosen; key quality was never ours to assume.
 *
 * Now: a real SHA-256 over a canonicalised body, compared on every replay, and
 * every record bound to its caller. */

/** Stable JSON: keys sorted at every depth, so two semantically identical
 * bodies hash the same regardless of property order. */
function canonicalise(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(canonicalise).join(',') + ']';
  const o = v as Record<string, unknown>;
  return '{' + Object.keys(o).sort()
    .map(k => JSON.stringify(k) + ':' + canonicalise(o[k])).join(',') + '}';
}

const requestDigest = (req: unknown) =>
  createHash('sha256').update(canonicalise(req), 'utf8').digest('hex');

export async function claimIdempotency(
  c: PoolClient, key: string, endpoint: string, req: unknown, actor: AnyActor
) {
  if (!key) throw new AppError('VALIDATION', 'An Idempotency-Key is required');
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]);
  const digest = requestDigest(req);
  const userId = (actor as Actor).userId ?? null;
  const guestToken = (actor as { guestToken?: string | null }).guestToken ?? null;

  const { rows: [existing] } = await c.query(
    'SELECT * FROM idempotency_keys WHERE key = $1 FOR UPDATE',
    [key]);

  if (existing) {
    /* Bound to the caller: one caller's key can never be another's. Same
     * message for a foreign key and a changed body, so this cannot be used to
     * probe which keys exist. */
    const sameCaller = userId
      ? existing.user_id === userId
      : !!guestToken && existing.guest_token === guestToken;
    if (!sameCaller || existing.endpoint !== endpoint || existing.request_hash !== digest)
      throw new AppError('CONFLICT',
        'That Idempotency-Key was already used for a different request. Use a new key.');

    if (existing.completed_at) return existing.response_body;
    /* In flight: a concurrent duplicate. Refuse rather than racing — the row
     * lock above serialises the two, so exactly one proceeds. */
    throw new AppError('CONFLICT', 'That request is already in progress');
  }

  await c.query(
    `INSERT INTO idempotency_keys (key, endpoint, request_hash, user_id, guest_token)
     VALUES ($1,$2,$3,$4,$5)`,
    [key, endpoint, digest, userId, guestToken]);
  return null;
}

export async function completeIdempotency(c: PoolClient, key: string, endpoint: string, body: unknown) {
  await c.query(
    `UPDATE idempotency_keys SET completed_at = now(), response_code = 201, response_body = $3::jsonb
      WHERE key = $1 AND endpoint = $2`, [key, endpoint, JSON.stringify(body)]);
}

/* ---------------------------------------------------------------- views */

const BOOKING_SQL = `
  SELECT b.id, b.code, b.boarding_code AS "boardingCode", b.status, b.kind,
         b.user_id AS "userId",
         b.unit_price AS "unitPrice", b.total_amount AS "totalAmount",
         b.contact_phone AS "contactPhone", b.hold_expires_at AS "holdExpiresAt",
         b.reprice_to AS "repriceTo", b.created_at AS "createdAt",
         /* reportingAt uses the SAME derivation as TRIP_SQL (B-1): one policy,
          * one home. cancelledReason is trips.cancel_reason — an existing
          * authoritative column, not a new one. There is deliberately no
          * pickupPoint: no column anywhere holds one, and a default would be
          * fabricated operational instruction printed on a boarding pass. */
         json_build_object(
           'id', t.id, 'departureAt', t.departure_at, 'status', t.status,
           'origin', trip_route.origin, 'destination', trip_route.destination,
           'reportingAt', t.departure_at - (${REPORTING_LEAD_MIN} || ' minutes')::interval,
           'cancelledReason', t.cancel_reason,
           'ended', ${tripEndedSql('t', 'trip_route')}) AS trip,
         COALESCE(pax.rows,'[]'::json) AS passengers,
         m.received, m.returned, m.refundable,
         COALESCE(rf.rows,'[]'::json) AS refunds,
         (SELECT row_to_json(x) FROM (
            SELECT p.id, p.status, p.amount, p.provider, p.provider_reference AS "reference",
                   /* M-2: settlement time, from the payment record itself. Only a
                    * SUCCESS payment has been paid, so anything else is null
                    * rather than a misleading timestamp. */
                   CASE WHEN p.status = 'SUCCESS' THEN p.updated_at END AS "paidAt",
                   /* 029: the server-side payment session deadline, so a reload
                    * or a second device shows the same countdown. */
                   p.checkout_expires_at AS "sessionExpiresAt"
              FROM payments p WHERE p.booking_id = b.id
             ORDER BY CASE p.status WHEN 'SUCCESS' THEN 0 WHEN 'NOT_APPLICABLE' THEN 1 ELSE 2 END,
                      p.created_at DESC LIMIT 1) x) AS payment
    FROM bookings b
    JOIN trips t ON t.id = b.trip_id
    JOIN routes trip_route ON trip_route.id = t.route_id
    JOIN booking_money m ON m.booking_id = b.id
    /* M-3: the refund ROWS, not just the totals. "Refunded" and "refund pending"
     * are different things to a student, and a returned total cannot tell them
     * apart. Money stays authoritative in booking_money; this is the detail. */
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object(
        'id', r.id, 'amount', r.amount, 'status', r.status,
        'createdAt', r.created_at) ORDER BY r.created_at) AS rows
        FROM refunds r WHERE r.booking_id = b.id
    ) rf ON true
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object(
        'id', bp.id, 'name', bp.name, 'studentId', bp.student_id,
        'seatNumber', bp.seat_number, 'seatType', bp.seat_type,
        'boardingStatus', bp.boarding_status,
        /* When they actually boarded, from the boarding event that did it.
         * booking_passengers has no boarded_at column; boarding_events is the
         * record of record. */
        'boardedAt', (SELECT max(e.occurred_at) FROM boarding_events e
                       WHERE e.passenger_id = bp.id AND e.result = 'VALID'),
        'passStatus', pass.status) ORDER BY bp.seat_number) AS rows
        FROM booking_passengers bp
        LEFT JOIN boarding_passes pass ON pass.passenger_id = bp.id
       WHERE bp.booking_id = b.id
    ) pax ON true`;

async function bookingView(c: PoolClient, id: string) {
  const { rows: [b] } = await c.query(`${BOOKING_SQL} WHERE b.id = $1`, [id]);
  return b;
}
/** Ownership-checked read. The route previously compared a `userId` field that
 *  BOOKING_SQL did not select, so the comparison was always false and any
 *  authenticated user could read any booking. */
/** Ownership-checked payment read, for the handback. Returns the row, not a
 *  booking — the caller must not be able to reach PII through this. */
export async function paymentForActor(id: string, actor: AnyActor) {
  return paymentFor(actor, id, { permission: 'payment.read' });
}

export async function bookingForActor(id: string, actor: AnyActor) {
  await bookingFor(actor, id);          // the check; throws on failure
  const { rows: [b] } = await query(`${BOOKING_SQL} WHERE b.id = $1`, [id]);
  return b;
}

export async function bookingViewById(id: string) {
  const { rows: [b] } = await query(`${BOOKING_SQL} WHERE b.id = $1`, [id]);
  if (!b) throw new AppError('NOT_FOUND', 'Booking not found');
  return b;
}
export async function myBookings(userId: string) {
  const { rows } = await query(`${BOOKING_SQL} WHERE b.user_id = $1
    AND b.status <> 'ABANDONED' ORDER BY t.departure_at DESC`, [userId]);
  return rows;
}
