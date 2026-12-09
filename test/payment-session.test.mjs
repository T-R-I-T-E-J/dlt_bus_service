/* Payment session (migration 029): the browser side.
 *
 * The 15-minute deadline is enforced by the server. These tests pin the parts
 * the browser owns, which are presentation only: the timer bar, closing the
 * Razorpay modal at the deadline, and honest messages. None of this decides
 * whether money is owed - after the window ends the page asks the server. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.window = {};

function booking(api) {
  const source = readFileSync(new URL('../DLT Booking.dc.html', import.meta.url), 'utf8')
    .match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  class Logic { setState(p, done) { Object.assign(this.state, typeof p === 'function' ? p(this.state) : p); done?.(); } }
  return new (new Function('DCLogic', 'DLT', 'window', 'location', source + '\nreturn Component;')(Logic, api, { DLT: api }, { search: '', href: '' }))();
}
const inertFn = () => '';
const deep = new Proxy(inertFn, { get: (_, k) => (k === 'then' ? undefined : deep), apply: () => '' });
const inert = (overrides) => new Proxy(overrides, { get: (t, k) => (k in t ? t[k] : deep) });
const countdown = (ms) => { const t = Math.max(0, Math.floor(ms / 1000)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
const fmt = new Proxy({ countdown }, { get: (t, k) => (k in t ? t[k] : deep) });

async function client(name) {
  const mod = await import('../dlt-client.js?payment-session=' + name);
  globalThis.fetch = async () => new Response(JSON.stringify({ user: null, permissions: [] }), { status: 200 });
  await mod.boot();
  return mod;
}

/* ---------------------------------------------------------------- client */

test('sessionEndsAt converts the server deadline into this device\'s clock', async () => {
  const { DLT } = await client('skew');
  const deviceNow = Date.now();
  /* the device clock is 5 minutes FAST relative to the server */
  const serverNow = new Date(deviceNow - 5 * 60_000);
  const ends = DLT.payments.sessionEndsAt({
    serverNow: serverNow.toISOString(),
    sessionExpiresAt: new Date(serverNow.getTime() + 15 * 60_000).toISOString(),
  });
  assert.ok(Math.abs(ends - (deviceNow + 15 * 60_000)) < 50, 'a wrong device clock still gives a 15-minute countdown');
  assert.equal(DLT.payments.sessionEndsAt({}), null);
});

function fakeRazorpay() {
  const made = [];
  globalThis.window.Razorpay = class {
    constructor(opts) { this.opts = opts; this.closed = 0; made.push(this); }
    on() {} open() {}
    close() { this.closed++; this.opts.modal.ondismiss(); }   // like the real widget: close -> dismiss
  };
  return made;
}

test('Checkout is opened with the server\'s remaining seconds and closed at the deadline', async (t) => {
  const { DLT } = await client('timeout');
  const made = fakeRazorpay();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-09T13:22:00Z') });
  const now = Date.now();
  globalThis.fetch = async () => new Response(JSON.stringify({
    paymentId: 'p1', providerOrderId: 'order_1', checkoutHandle: 'order_1', keyId: 'rzp_test',
    serverNow: new Date(now).toISOString(), sessionSeconds: 900,
    sessionExpiresAt: new Date(now + 15 * 60_000).toISOString(),
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  let session = null;
  const opening = DLT.checkout.open({ bookingId: 'b1', onSession: s => { session = s; } });
  opening.catch(() => {});
  await new Promise(r => setImmediate(r));
  assert.equal(made.length, 1, 'Checkout opened');
  assert.equal(made[0].opts.timeout, 900, 'Razorpay is told the remaining seconds');
  assert.equal(session.endsAt - now, 15 * 60_000);

  t.mock.timers.tick(15 * 60_000 - 1);
  assert.equal(made[0].closed, 0, 'still open one millisecond before the deadline');
  t.mock.timers.tick(1);
  await assert.rejects(opening, { code: 'CHECKOUT_EXPIRED' });
  assert.equal(made[0].closed, 1, 'the payment modal is closed at the deadline');
});

test('closing Checkout early is a plain dismissal, not an expiry', async (t) => {
  const { DLT } = await client('dismiss');
  const made = fakeRazorpay();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-09T13:22:00Z') });
  const now = Date.now();
  globalThis.fetch = async () => new Response(JSON.stringify({
    paymentId: 'p1', providerOrderId: 'order_1', checkoutHandle: 'order_1', keyId: 'rzp_test',
    serverNow: new Date(now).toISOString(), sessionSeconds: 900,
    sessionExpiresAt: new Date(now + 15 * 60_000).toISOString(),
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const opening = DLT.checkout.open({ bookingId: 'b1' });
  opening.catch(() => {});
  await new Promise(r => setImmediate(r));
  t.mock.timers.tick(60_000);
  made[0].opts.modal.ondismiss();
  await assert.rejects(opening, (e) => { assert.equal(e.code, 'CHECKOUT_DISMISSED');
    assert.doesNotMatch(e.message, /still held/i, 'never claims the seats are held'); return true; });
});

/* ---------------------------------------------------------------- page */

function payingPage(overrides) {
  const intent = { paymentId: 'p1', providerOrderId: 'order_1', sessionSeconds: 900,
    sessionExpiresAt: new Date(Date.now() + 900_000).toISOString(), serverNow: new Date().toISOString() };
  const api = inert({
    bookings: { create: async () => ({ id: 'b1' }), get: async () => ({ id: 'b1', status: 'PAYMENT_PENDING', passengers: [] }),
      validatePassenger: () => ({ name: true, studentId: true, phone: true }) },
    payments: { createIntent: async () => intent, ...(overrides.payments || {}) },
    checkout: overrides.checkout,
    trips: { listPublic: async () => [], get: async () => ({ id: 't1', price: 320 }), seatMap: async () => ({ rows: [], held: [] }) },
    auth: { current: () => ({ name: 'Asha Rao', phone: '9876543210', role: 'STUDENT', emailVerified: true }) },
    fare: { split: () => null }, fmt,
  });
  const page = booking(api);
  page.state.tripId = 't1';
  page.heldSeats = () => [{ seatNumber: '2B' }];
  page.paxFor = () => ({ name: 'Student' });
  page.state.data.held = [{ seatNumber: '2B' }];
  page._load = async () => {};
  return page;
}

test('the payment-window bar shows the server deadline and drains', async () => {
  let release;
  const page = payingPage({ checkout: { open: () => new Promise(r => { release = r; }), awaitConfirmation: async () => ({ status: 'CONFIRMED' }) } });
  const paying = page.startPayment();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(page.state.step, 'checkout');
  assert.ok(page.state.sessionEndsAt > Date.now() + 14 * 60_000, 'deadline taken from the server session');

  Object.assign(page.state, { ready: true, data: { ...page.state.data, trip: { id: 't1', price: 320, departureAt: '2026-12-11T07:30:00Z' } } });
  let v = page.renderVals();
  assert.equal(v.sessionActive, true);
  assert.equal(v.sessionRunning, true);
  assert.match(v.sessionClock, /^(14:5\d|15:00)$/);
  assert.ok(Number(v.sessionPct) > 98, 'the bar starts full');

  page.state.sessionEndsAt = Date.now() + 5 * 60_000;                    // 5 minutes left
  v = page.renderVals();
  assert.ok(Number(v.sessionPct) > 32 && Number(v.sessionPct) < 34.5, 'a third left = a third of the bar');
  assert.equal(v.sessionFg, '#0E4B34');
  page.state.sessionEndsAt = Date.now() + 90_000;                        // under two minutes
  v = page.renderVals();
  assert.equal(v.sessionFg, '#8A5A0E', 'the bar turns amber in the last two minutes');

  page.state.sessionEndsAt = Date.now() - 1000;                          // deadline passed
  v = page.renderVals();
  assert.equal(v.sessionRunning, false);
  assert.equal(v.sessionEnded, true);
  assert.equal(v.sessionClock, '0:00');
  release({}); await paying.catch(() => {});
});

test('window ends with no payment: the page shows "payment window ended", not "hold expired"', async () => {
  const page = payingPage({
    payments: { reconcile: async () => ({ paymentStatus: 'PENDING', bookingStatus: 'PAYMENT_PENDING' }) },
    checkout: { open: async () => { const e = new Error('The 15-minute payment window has ended.'); e.code = 'CHECKOUT_EXPIRED'; throw e; } },
  });
  await page.startPayment();
  assert.equal(page.state.step, 'expired');
  assert.equal(page.state.expiredReason, 'payment-window');
  assert.equal(page.state.sessionEndsAt, null);
  Object.assign(page.state, { ready: true });
  const v = page.renderVals();
  assert.equal(v.expiredByPayment, true);
  assert.equal(v.expiredByHold, false);
  assert.match(v.primaryHint, /15-minute payment window/);
});

test('window ends but the payment actually landed: the server decides, and the customer sees the booking', async () => {
  const page = payingPage({
    payments: { reconcile: async () => ({ paymentStatus: 'SUCCESS', bookingStatus: 'CONFIRMED' }) },
    checkout: { open: async () => { const e = new Error('ended'); e.code = 'CHECKOUT_EXPIRED'; throw e; } },
  });
  await page.startPayment();
  assert.equal(page.state.step, 'done', 'a captured payment is never shown as expired');
});

test('the server refusing a new payment after the deadline shows the same screen', async () => {
  const page = payingPage({
    payments: { createIntent: async () => { const e = new Error('The 15-minute payment window has ended, so no new payment can be started.'); e.isConflict = true; e.status = 409; throw e; } },
    checkout: { open: async () => { throw new Error('must not open'); } },
  });
  await page.startPayment();
  assert.equal(page.state.step, 'expired');
  assert.equal(page.state.expiredReason, 'payment-window');
});

test('after closing Checkout, the review screen keeps the payment-window bar', () => {
  const page = payingPage({ checkout: {} });
  Object.assign(page.state, { ready: true, step: 'review', bookingId: 'b1', paymentId: 'p1',
    sessionEndsAt: Date.now() + 10 * 60_000,
    data: { ...page.state.data, trip: { id: 't1', price: 320, departureAt: '2026-12-11T07:30:00Z' } } });
  const v = page.renderVals();
  assert.equal(v.sessionActive, true);
  assert.equal(v.sessionRunning, true);
});

test('window runs out on the review screen: server is asked, and the copy is the payment window, not the hold', async () => {
  let asked = 0;
  const page = payingPage({ payments: { reconcile: async () => { asked++; return { paymentStatus: 'PENDING', bookingStatus: 'ABANDONED' }; } }, checkout: {} });
  Object.assign(page.state, { ready: true, step: 'review', bookingId: 'b1', paymentId: 'p1',
    sessionEndsAt: Date.now() - 1000, pax: {} });
  page.state.data.held = [];                 // the sweeper released the seats
  page._expireCheck(); page._expireCheck();  // two presentation ticks in a row
  await new Promise(r => setTimeout(r, 0));
  assert.equal(asked, 1, 'asks the server once, however many ticks fire');
  assert.equal(page.state.step, 'expired');
  assert.equal(page.state.expiredReason, 'payment-window');
});

test('window runs out on the review screen but the payment landed: shows the booking', async () => {
  const page = payingPage({ payments: { reconcile: async () => ({ paymentStatus: 'SUCCESS', bookingStatus: 'CONFIRMED' }) }, checkout: {} });
  Object.assign(page.state, { ready: true, step: 'review', bookingId: 'b1', paymentId: 'p1',
    sessionEndsAt: Date.now() - 1000, pax: {} });
  page.state.data.held = [];
  page._expireCheck();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(page.state.step, 'done');
});

test('a hold that lapses before payment still shows the 10-minute copy', () => {
  const page = payingPage({ checkout: {} });
  Object.assign(page.state, { ready: true, step: 'expired', expiredReason: null });
  const v = page.renderVals();
  assert.equal(v.expiredByHold, true);
  assert.equal(v.expiredByPayment, false);
  assert.match(v.primaryHint, /10-minute hold/);
});

test('page copy: no claim that seats are held after the window, and no false "nothing was charged"', () => {
  const html = readFileSync(new URL('../DLT Booking.dc.html', import.meta.url), 'utf8');
  const clientJs = readFileSync(new URL('../dlt-client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(clientJs, /Your seats are still held/);                      // old checkout-dismiss text
  assert.doesNotMatch(clientJs, /Nothing was charged\.'/);                         // old payment.failed text
  assert.doesNotMatch(html, /Nothing was charged\. Your seats \{\{ seatList \}\} are still held/);
  assert.match(html, /Payment window/);
  assert.match(html, /do not pay again/i);
});
