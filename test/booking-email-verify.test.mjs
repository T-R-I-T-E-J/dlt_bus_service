/* The server now refuses holds, bookings and checkout for a student whose
 * email is unverified. A student who signs up on the booking page must be
 * able to enter the emailed code right there - not be sent to Account while
 * their 10-minute hold runs down. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function booking(api) {
  const source = readFileSync(new URL('../DLT Booking.dc.html', import.meta.url), 'utf8')
    .match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  class Logic { setState(p, done) { Object.assign(this.state, typeof p === 'function' ? p(this.state) : p); done?.(); } }
  return new (new Function('DCLogic', 'DLT', 'window', 'location', source + '\nreturn Component;')(Logic, api, { DLT: api }, { search: '', href: '' }))();
}

/* A forgiving DLT for renderVals: every helper exists and returns something inert. */
function inert(overrides) {
  const fn = () => '';
  const deep = new Proxy(fn, { get: (_, k) => (k === 'then' ? undefined : deep), apply: () => '' });
  return new Proxy(overrides, { get: (t, k) => (k in t ? t[k] : deep) });
}

function atReview(account) {
  const me = { name: 'Asha Rao', phone: '9876543210', ...account };
  const p = booking(inert({ auth: { current: () => me }, fare: { split: () => null } }));
  Object.assign(p.state, { ready: true, step: 'review', tripId: 't1', contact: '9876543210',
    data: { ...p.state.data, trip: { id: 't1', price: 320, departureAt: '2026-12-04T07:30:00Z' }, held: [{ seatNumber: '2A' }] } });
  return p.renderVals();
}

test('an unverified student sees the verify panel and cannot pay yet', () => {
  const v = atReview({ role: 'STUDENT', email: 'asha@example.com', emailVerified: false });
  assert.equal(v.needsVerify, true);
  assert.equal(v.verifyEmailAddress, 'asha@example.com');
  assert.equal(v.primaryLabel, 'Verify email to pay');
  assert.equal(v.primaryDisabled, true);
});

test('a verified student pays as before, with no verify panel', () => {
  const v = atReview({ role: 'STUDENT', email: 'asha@example.com', emailVerified: true });
  assert.equal(v.needsVerify, false);
  assert.match(v.primaryLabel, /^Pay /);
});

test('staff, and accounts whose status is unknown, are never blocked by the panel', () => {
  assert.equal(atReview({ role: 'SUPER_ADMIN', emailVerified: false }).needsVerify, false);
  assert.equal(atReview({ role: 'STUDENT' }).needsVerify, false);
});

test('entering the code verifies once, clears the box and confirms', async () => {
  let calls = 0, sent, resolve;
  const p = booking({ auth: { verifyEmail: code => { calls++; sent = code; return new Promise(r => { resolve = r; }); } } });
  p.state.verifyCode = '  a1b2c3d4e5f6a7b8 ';
  const first = p.verifyEmail(); const second = p.verifyEmail();
  resolve({ emailVerified: true }); await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(sent, 'A1B2C3D4E5F6A7B8');
  assert.equal(p.state.verifyCode, '');
  assert.match(p.state.notice, /verified/i);
  assert.equal(p.state.busy, false);
});

test('an empty code is not sent', async () => {
  let calls = 0;
  const p = booking({ auth: { verifyEmail: async () => { calls++; } } });
  p.state.verifyCode = '   ';
  await p.verifyEmail();
  assert.equal(calls, 0);
  assert.match(p.state.error, /code/i);
});

test('a wrong code shows the server message and keeps what was typed', async () => {
  const p = booking({ auth: { verifyEmail: async () => { throw Object.assign(new Error('That verification link is not valid'), {}); } } });
  p.state.verifyCode = 'WRONGCODE1234567';
  await p.verifyEmail();
  assert.equal(p.state.error, 'That verification link is not valid');
  assert.equal(p.state.verifyCode, 'WRONGCODE1234567');
});

test('a new code can be requested, and says where it went', async () => {
  let calls = 0;
  const p = booking({ auth: { current: () => ({ email: 'asha@example.com' }), resendVerification: async () => { calls++; } } });
  await p.resendVerification(); await p.resendVerification();
  assert.equal(calls >= 1, true);
  assert.match(p.state.verifySent, /asha@example\.com/);
});

test('signing up on the booking page says a code was emailed', async () => {
  let me = null;
  const p = booking({ auth: {
    signUp: async () => ({}),
    signIn: async e => { me = { role: 'STUDENT', email: e, emailVerified: false, phone: '9876543210' }; return me; },
    current: () => me,
  } });
  Object.assign(p.state, { authMode: 'signup', authName: 'Asha', authEmail: 'asha@example.com', authPassword: 'longenough', authPhone: '9876543210' });
  await p.doAuth();
  assert.match(p.state.verifySent, /asha@example\.com/);
});

test('a pasted full code verifies by itself, cleaned of spaces and dashes', async () => {
  let sent;
  const p = booking({ auth: { verifyEmail: async code => { sent = code; return {}; } } });
  p.renderVals = p.renderVals.bind(p);
  await p.onVerifyCodeInput(' a1b2-c3d4 e5f6-a7b8 ');
  assert.equal(sent, 'A1B2C3D4E5F6A7B8');
  assert.match(p.state.notice, /verified/i);
});

test('a partial code waits for the student, and Enter submits it', async () => {
  let calls = 0;
  const p = booking({ auth: { verifyEmail: async () => { calls++; return {}; } } });
  await p.onVerifyCodeInput('a1b2c3d4');
  assert.equal(calls, 0);
  assert.equal(p.state.verifyCode, 'A1B2C3D4');
  await p.onVerifyKey({ key: 'Enter', preventDefault() {} });
  assert.equal(calls, 1);
});

test('security: a code that failed is not re-sent automatically on further input events', async () => {
  let calls = 0;
  const p = booking({ auth: { verifyEmail: async () => { calls++; throw new Error('That verification link is not valid'); } } });
  await p.onVerifyCodeInput('WRONGCODE0000000');
  await p.onVerifyCodeInput('WRONGCODE0000000');   // e.g. a re-render or repeated paste
  await p.onVerifyCodeInput('wrong-code 0000000');  // same code, different formatting
  assert.equal(calls, 1);
  assert.equal(p.state.error, 'That verification link is not valid');
});

test('security: a new code cannot be requested again within 30 seconds', async () => {
  let calls = 0;
  const p = booking({ auth: { current: () => ({ email: 'asha@example.com' }), resendVerification: async () => { calls++; } } });
  await p.resendVerification(); await p.resendVerification(); await p.resendVerification();
  assert.equal(calls, 1);
  assert.ok(p.state.resendUntil > Date.now() + 25000);
});

test('security: the code is never written to browser storage', async () => {
  const src = readFileSync(new URL('../DLT Booking.dc.html', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /(localStorage|sessionStorage)[^\n]*verif/i);
});
