/* A student should never type the same detail twice. Each test below is a
 * place where the site used to ask again for something it already had. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function page(file, api) {
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    .match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  class Logic { setState(p, done) { Object.assign(this.state, typeof p === 'function' ? p(this.state) : p); done?.(); } }
  return new (new Function('DCLogic', 'DLT', 'window', 'location', source + '\nreturn Component;')(Logic, api, { DLT: api }, { search: '', href: '' }))();
}
const inert = overrides => {
  const deep = new Proxy(() => '', { get: (_, k) => (k === 'then' ? undefined : deep), apply: () => '' });
  return new Proxy(overrides, { get: (t, k) => (k in t ? t[k] : deep) });
};
const validate = p => ({ name: !!p.name, studentId: !!p.studentId, phone: /^[6-9]\d{9}$/.test(p.phone) });

function signedOutAtPassengers(pax) {
  const p = page('DLT Booking.dc.html', { auth: { current: () => null }, bookings: { validatePassenger: validate } });
  Object.assign(p.state, { ready: true, step: 'passengers', tripId: 't1', contact: '', pax,
    data: { ...p.state.data, held: [{ seatNumber: '2A' }, { seatNumber: '2B' }] } });
  return p;
}

test('booking: sign-up reuses passenger 1 name, phone and student ID instead of asking again', () => {
  const p = signedOutAtPassengers({
    '2A': { name: 'Asha Rao', studentId: 'WU2024017', phone: '9876543210' },
    '2B': { name: 'Friend', studentId: 'WU2024099', phone: '9123456780' },
  });
  p.toReview();
  assert.equal(p.state.step, 'review');
  assert.equal(p.state.authName, 'Asha Rao');
  assert.equal(p.state.authPhone, '9876543210');
  assert.equal(p.state.authStudentId, 'WU2024017');
});

test('booking: anything already typed into sign-up is never overwritten', () => {
  const p = signedOutAtPassengers({
    '2A': { name: 'Asha Rao', studentId: 'WU2024017', phone: '9876543210' },
    '2B': { name: 'Friend', studentId: 'WU2024099', phone: '9123456780' },
  });
  Object.assign(p.state, { authName: 'Someone Else', authPhone: '9000000000' });
  p.toReview();
  assert.equal(p.state.authName, 'Someone Else');
  assert.equal(p.state.authPhone, '9000000000');
  assert.equal(p.state.authStudentId, 'WU2024017');
});

test('booking: the new account is created with the student ID shown in the form', async () => {
  let sent = null, me = null;
  const p = page('DLT Booking.dc.html', { auth: {
    signUp: async body => { sent = body; return {}; },
    signIn: async () => { me = { role: 'STUDENT', email: 'asha@example.com', emailVerified: false, phone: '9876543210' }; return me; },
    current: () => me,
  } });
  Object.assign(p.state, { authMode: 'signup', authName: 'Asha Rao', authEmail: 'asha@example.com',
    authPassword: 'longenough', authPhone: '9876543210', authStudentId: ' WU2024017 ' });
  await p.doAuth();
  assert.equal(sent.studentId, 'WU2024017');
});

test('booking: the sign-up form shows a Student ID field bound to that value', () => {
  const src = readFileSync(new URL('../DLT Booking.dc.html', import.meta.url), 'utf8');
  assert.match(src, /id="booking-auth-student-id"[^>]*value="\{\{ authStudentId \}\}"/);
});

test('booking: the sold-out notify box already shows the signed-in email', () => {
  const me = { name: 'Asha Rao', email: 'asha@example.com', role: 'STUDENT', emailVerified: true, phone: '9876543210' };
  const p = page('DLT Booking.dc.html', inert({ auth: { current: () => me }, fare: { split: () => null } }));
  Object.assign(p.state, { ready: true, step: 'trips' });
  assert.equal(p.renderVals().notifyContact, 'asha@example.com');
  p.state.notifyContact = 'other@example.com';
  assert.equal(p.renderVals().notifyContact, 'other@example.com');
});

function homepage(me, vote) {
  const api = {
    auth: { current: () => me },
    trips: { listPublic: async () => [] },
    polls: { busTime: async () => ({ vote }) },
    bookings: { mine: async () => [] },
  };
  return page('DLT Homepage.dc.html', api);
}

test('homepage poll: a signed-in student starts with their own details filled in', async () => {
  const p = homepage({ role: 'STUDENT', name: 'Asha Rao', phone: '9876543210', studentId: 'WU2024017' }, null);
  await p._load();
  assert.equal(p.state.pollName, 'Asha Rao');
  assert.equal(p.state.pollPhone, '9876543210');
  assert.equal(p.state.pollStudentId, 'WU2024017');
});

test('homepage poll: a saved vote still wins over the account, and guests start empty', async () => {
  const p = homepage({ role: 'STUDENT', name: 'Asha Rao', phone: '9876543210', studentId: 'WU2024017' },
    { choices: ['7:30'], name: 'Asha R', phone: '9000000000', studentId: 'WU2024017' });
  await p._load();
  assert.equal(p.state.pollName, 'Asha R');
  const guest = homepage(null, null);
  await guest._load();
  assert.equal(guest.state.pollName, '');
});

/* Double taps: every button that changes something on the server sends one request. */
const twice = async (fn) => { const a = fn(); const b = fn(); await Promise.all([a, b]); };
const slow = (counter) => async () => { counter.n++; await new Promise(r => setTimeout(r, 5)); return {}; };

test('double tap: accepting a new fare sends one acceptance', async () => {
  const c = { n: 0 };
  const p = page('DLT Booking.dc.html', { bookings: { acceptPrice: slow(c) } });
  p.startPayment = async () => {};
  p.state.bookingId = 'b1';
  await twice(() => p.acceptReprice());
  assert.equal(c.n, 1);
});

test('double tap: claiming a waitlist seat sends one claim', async () => {
  const c = { n: 0 };
  const p = page('DLT Booking.dc.html', { waitlist: { claim: slow(c) } });
  p._load = async () => {}; p._watchSeats = () => {};
  await twice(() => p.claimSeat('w1'));
  assert.equal(c.n, 1);
});

test('double tap: declining a waitlist seat and asking to be notified each send once', async () => {
  const declines = { n: 0 }, notifies = { n: 0 };
  const me = { name: 'Asha Rao', email: 'asha@example.com', role: 'STUDENT', emailVerified: true, phone: '9876543210' };
  const p = page('DLT Booking.dc.html', inert({ auth: { current: () => me }, fare: { split: () => null },
    waitlist: { decline: slow(declines) }, notifications: { requestNotify: slow(notifies) } }));
  p._load = async () => {};
  Object.assign(p.state, { ready: true, step: 'trips', waitlist: { id: 'w1', status: 'CLAIM_OFFERED' },
    data: { ...p.state.data, waits: [{ id: 'w1', status: 'CLAIM_OFFERED', tripId: 't1' }] } });
  const v = p.renderVals();
  await twice(() => v.notify());
  await twice(() => p.declineSeat('w1'));
  assert.equal(notifies.n, 1);
  assert.equal(declines.n, 1);
});

test('two seats cannot carry the same Roll Number', () => {
  const p = page('DLT Booking.dc.html', { auth: { current: () => null }, bookings: { validatePassenger: validate } });
  p.state.data.held = [{ seatNumber: '2A' }, { seatNumber: '2B' }];
  p.state.pax = { '2A': { name: 'Asha Rao', studentId: '25WU0101168', phone: '9876543210' },
    '2B': { name: 'Friend', studentId: '25wu0101168', phone: '9123456780' } };
  assert.equal(p.allValid(), false);
  p.setField('2B', 'studentId', '25WU0101169');
  assert.equal(p.allValid(), true);
});
