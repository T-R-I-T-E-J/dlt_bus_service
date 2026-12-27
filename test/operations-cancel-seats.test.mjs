import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
globalThis.window ||= {};
const { DLT } = await import('../dlt-client.js');

function console_(hours, { role = 'SUPER_ADMIN', ...over } = {}) {
  const source = readFileSync(new URL('../DLT Admin.dc.html', import.meta.url), 'utf8').match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  class Logic { setState(p, done) { Object.assign(this.state, typeof p === 'function' ? p(this.state) : p); done?.(); } }
  const sent = [], sold = [];
  const api = { ...DLT, can: () => true, auth: { current: () => ({ role, name: 'Ops' }) },
    admin: { dashboard: async () => ({}), cancelSeats: async (id, input) => { sent.push([id, input]); return { seats: ['2A'], refundAmount: 320, resell: input.resell, bookable: true }; },
      unblockSeat: async (...a) => { sold.push(a); } } };
  const page = new (new Function('DCLogic', 'DLT', 'window', source + '\nreturn Component;')(Logic, api, { DLT: api }))();
  page._loadBooking = page._reloadTrips = page._searchBookings = async () => {};
  const pax = (id, seatNumber, boardingStatus = 'NOT_BOARDED') => ({ id, seatNumber, name: 'P ' + seatNumber, boardingStatus });
  page.state.data.booking = { id: 'b1', code: 'DLT-1', status: 'CONFIRMED', unitPrice: 320, refundable: 640,
    trip: { id: 't1', status: 'OPEN', departureAt: new Date(Date.now() + hours * 3600000).toISOString() },
    passengers: [pax('p1', '2A'), pax('p2', '2B')], heldBackSeats: [], ...over };
  const allow = a => a !== 'nothing';
  return { page, sent, sold, vals: () => page._cancelVals(page.state.data.booking, allow, role === 'SUPER_ADMIN') };
}
const tick = on => ({ target: { checked: on } });

test('all seats are chosen by default; unticking one changes the refund and what is sent', async () => {
  const { page, vals, sent } = console_(48);
  assert.equal(vals().cancelSeatsLabel, 'Cancel 2 seats · ₹640 refund');
  vals().cancelPax[1].onToggle(tick(false));
  assert.equal(vals().cancelSeatsLabel, 'Cancel 1 seat · ₹320 refund');
  await vals().cancelSeats();
  assert.equal(sent.length, 0, 'a reason is required');
  page.state.adminReason = 'Asked on WhatsApp';
  await vals().cancelSeats();
  assert.deepEqual(sent, [['b1', { passengerIds: ['p1'], reason: 'Asked on WhatsApp', resell: true, requestedInTime: false }]]);
  assert.match(page.state.toast.text || page.state.toast, /back on sale/);
});

test('inside 24 hours only a Super Admin can honour an earlier message', () => {
  const s = console_(10);
  assert.equal(s.vals().cancelSeatsLabel, 'Cancel 2 seats · no refund');
  s.vals().onCancelInTime(tick(true));
  assert.equal(s.vals().cancelSeatsLabel, 'Cancel 2 seats · ₹640 refund');
  assert.equal(console_(10, { role: 'OPS_ADMIN' }).vals().canHonourTime, false);
});

test('seats kept off sale are offered for sale again from the booking', async () => {
  const { vals, sold } = console_(48, { status: 'CANCELLED_BY_DLT', heldBackSeats: ['2A'] });
  assert.equal(vals().canCancelSeats, false);
  await vals().heldBack[0].onSell();
  assert.equal(sold[0][0], 't1'); assert.equal(sold[0][1], '2A');
});

test('a choice made on one booking never carries over to the next', () => {
  const { page, vals } = console_(48);
  vals().cancelPax[0].onToggle(tick(false)); vals().onCancelResell(tick(false));
  page.state.data.booking = { ...page.state.data.booking, id: 'b2' };
  assert.equal(vals().cancelPax[0].on, true); assert.equal(vals().cancelResell, true);
});
