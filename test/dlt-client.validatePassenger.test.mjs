/* DLT · test/dlt-client.validatePassenger.test.mjs
 *
 * Regression test for a bug reported directly on the Booking passenger step:
 * a valid phone (8886791166) and a valid name ("tritej") both showed inline
 * "invalid" errors that never cleared.
 *
 * ROOT CAUSE: dlt-client.js's validatePassenger() returned a single collapsed
 * boolean, but Booking.dc.html's renderVals() reads it as an object with
 * per-field flags (v.name / v.studentId / v.phone). On a boolean primitive
 * those are always undefined, so every field read as invalid the instant it
 * was touched — regardless of the actual value. The validation RULES
 * (regex, length thresholds) were never wrong; only the return shape was.
 * Confirmed against dlt-store.js's pre-migration prototype, which returned
 * exactly this per-field object shape.
 *
 * dlt-client.js is a browser module (references `window` at load time), so a
 * minimal window stub is provided here purely to let Node import it — this
 * does not change or duplicate any of the module's logic.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis.window || {};
const { DLT } = await import('../dlt-client.js');
const { validatePassenger } = DLT.bookings;

describe('DLT.bookings.validatePassenger — per-field result shape', () => {
  test('THE REPRODUCED BUG · a genuinely valid passenger is reported valid on every field', () => {
    const v = validatePassenger({ name: 'tritej', studentId: '25WU0101168', phone: '8886791166' });
    assert.equal(v.name, true, 'name "tritej" (6 chars) must pass — the ≥3 char rule is unchanged');
    assert.equal(v.studentId, true);
    assert.equal(v.phone, true, '8886791166 matches ^[6-9]\\d{9}$ — starts with 8, 10 digits');
  });

  test('the result is a per-field object, not a collapsed boolean', () => {
    const v = validatePassenger({ name: 'Aarav Menon', studentId: '25WU0101168', phone: '9876543210' });
    assert.equal(typeof v, 'object', 'must be an object so v.name/v.studentId/v.phone are readable');
    assert.notEqual(typeof v, 'boolean');
    assert.deepEqual(Object.keys(v).sort(), ['name', 'phone', 'studentId']);
  });

  test('a phone starting 6, 7, 8, or 9 is accepted — the documented product contract', () => {
    for (const prefix of ['6', '7', '8', '9']) {
      const phone = prefix + '123456789';
      assert.equal(validatePassenger({ name: 'Test User', studentId: '25WU0100000', phone }).phone, true,
        `${phone} should be accepted`);
    }
  });

  test('a phone NOT starting 6-9, or the wrong length, is still correctly rejected', () => {
    assert.equal(validatePassenger({ name: 'Test User', studentId: '25WU0100000', phone: '5886791166' }).phone,
      false, 'leading 5 is not a valid Indian mobile prefix');
    assert.equal(validatePassenger({ name: 'Test User', studentId: '25WU0100000', phone: '888679116' }).phone,
      false, '9 digits is too short');
    assert.equal(validatePassenger({ name: 'Test User', studentId: '25WU0100000', phone: '88867911660' }).phone,
      false, '11 digits is too long');
  });

  test('an empty phone remains permitted — the field is optional, matching the server schema', () => {
    assert.equal(validatePassenger({ name: 'Test User', studentId: '25WU0100000', phone: '' }).phone, true);
    assert.equal(validatePassenger({ name: 'Test User', studentId: '25WU0100000' }).phone, true);
  });

  test('a short name is still correctly rejected — the rule itself did not weaken', () => {
    assert.equal(validatePassenger({ name: 'Al', studentId: '25WU0100000', phone: '9876543210' }).name, false);
    assert.equal(validatePassenger({ name: '  ', studentId: '25WU0100000', phone: '9876543210' }).name, false);
  });

  test('a malformed student ID is still correctly rejected', () => {
    assert.equal(validatePassenger({ name: 'Test User', studentId: 'WU', phone: '9876543210' }).studentId, false);
    assert.equal(validatePassenger({ name: 'Test User', studentId: '', phone: '9876543210' }).studentId, false);
  });

  test('no passenger object at all — every field reads false, not a crash', () => {
    const v = validatePassenger(null);
    assert.deepEqual(v, { name: false, studentId: false, phone: false });
  });
});

test('DLT.admin.overrideRefund keeps the object-shaped admin API and sends an idempotency key', async () => {
  let seen;
  globalThis.fetch = async (url, options) => {
    seen = { url, options };
    return new Response(JSON.stringify({ amount: 150, refundId: 'refund-1' }), { status: 200 });
  };

  const out = await DLT.admin.overrideRefund({
    bookingId: 'booking-1',
    amount: 150,
    reason: 'operator approved correction',
    cancelBooking: true,
  });

  assert.equal(out.amount, 150);
  assert.equal(seen.url, '/api/admin/bookings/booking-1/override-refund');
  assert.equal(seen.options.method, 'POST');
  assert.match(seen.options.headers['Idempotency-Key'], /^[a-f0-9]{32}$/);
  assert.deepEqual(JSON.parse(seen.options.body), {
    amount: 150,
    reason: 'operator approved correction',
    cancelBooking: true,
  });
});

test('the Roll Number is 2X + WU + 0X0 + four digits, in any case, spaced or not', () => {
  const ok = (studentId) => validatePassenger({ name: 'Asha Rao', studentId, phone: '9876543210' }).studentId;
  for (const v of ['25WU0101168', '26WU0200001', '27wu0100042', ' 25WU 010 1168 ']) assert.equal(ok(v), true, v);
  for (const v of ['', 'WU204118', '15WU0101168', '25AB0101168', '25WU1101168', '25WU0111168', '25WU010116', '25WU01011680'])
    assert.equal(ok(v), false, v);
});
