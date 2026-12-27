import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

globalThis.window ||= {};
const { DLT } = await import('../dlt-client.js');

function scanner({ native, scan = async () => ({ result: 'VALID' }), dashboard } = {}) {
  const source = readFileSync(new URL('../DLT Admin.dc.html', import.meta.url), 'utf8')
    .match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  class Logic { setState(patch, done) { Object.assign(this.state, typeof patch === 'function' ? patch(this.state) : patch); done?.(); } }
  const frames = [], timers = [];
  let stopped = 0, contextReads = 0;
  const stream = { getTracks: () => [{ stop: () => stopped++ }] };
  const win = { BarcodeDetector: native, jsQR: () => ({ data: 'real-test-token' }), isSecureContext: true };
  const doc = { createElement: () => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) }) }) };
  const api = { can: () => true, fmt: DLT.fmt, fare: DLT.fare, roleLabel: DLT.roleLabel,
    auth: { current: () => ({ role: 'BOARDING_STAFF', name: 'Door' }) }, boarding: {
    scan, context: async () => { contextReads++; return { assigned: true, trip: { id: 'assigned-trip' } }; },
    manifest: async () => ({ passengers: [] }), events: async () => [],
  }, admin: { dashboard } };
  const Page = new Function('DCLogic', 'DLT', 'window', 'navigator', 'document', 'setInterval', 'clearInterval', 'setTimeout',
    source + '\nreturn Component;')(Logic, api, win,
    { mediaDevices: { getUserMedia: async () => stream } }, doc,
    fn => { frames.push(fn); return frames.length; }, () => {}, fn => { timers.push(fn); return timers.length; });
  const page = new Page();
  page._video = { readyState: 2, videoWidth: 1280, videoHeight: 720, play: () => Promise.resolve() };
  return { page, frames, timers, stopped: () => stopped, contextReads: () => contextReads };
}

test('unsupported native QR decoder falls back to jsQR before starting capture', async () => {
  class Unsupported { constructor() { throw new Error('QR not supported'); } }
  const { page } = scanner({ native: Unsupported });
  await page._startCamera();
  assert.equal(page.state.engine, 'jsqr');
  page._stopCamera();
});

test('native detection failure falls back to decoding the same frame', async () => {
  class Broken { async detect() { throw new Error('native capture failed'); } }
  const { page, frames } = scanner({ native: Broken });
  const codes = [];
  page._doScan = async code => { codes.push(code); };
  await page._startCamera();
  await frames[0]();
  assert.deepEqual(codes, ['real-test-token']);
  assert.equal(page.state.engine, 'jsqr');
  page._stopCamera();
});

test('repeated scan clicks send only one in-flight validation request', async () => {
  let resolve, calls = 0;
  const pending = new Promise(r => { resolve = r; });
  const { page } = scanner({ scan: () => { calls++; return pending; } });
  page._loadBoarding = async () => {};
  page.state.data.scannerTrip = { assigned: true, trip: { id: 'assigned-trip' } };
  const first = page._doScan('token');
  const second = page._doScan('token');
  assert.equal(calls, 1);
  resolve({ result: 'VALID' });
  await Promise.all([first, second]);
});

test('boarding refresh picks up an assignment made after the page opened', async () => {
  const { page, contextReads } = scanner();
  page.state.data.scannerTrip = { assigned: false, trip: null };
  await page._loadBoarding();
  assert.equal(contextReads(), 1);
  assert.equal(page.state.data.scannerTrip.trip.id, 'assigned-trip');
});

test('every supported boarding QR version decodes back to its exact token', () => {
  const ctx = vm.createContext({ window: {}, TextEncoder, Uint8Array, Uint8ClampedArray, console });
  vm.runInContext(readFileSync(new URL('../dlt-qr.js', import.meta.url), 'utf8'), ctx);
  vm.runInContext(readFileSync(new URL('../jsqr.vendor.js', import.meta.url), 'utf8'), ctx);
  for (const length of [6, 16, 30, 43, 60, 80, 100]) {
    const token = 'aB_09-'.repeat(18).slice(0, length);
    const qr = ctx.window.DLTQR.matrix(token), scale = 6, width = (qr.size + 8) * scale;
    const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
    for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) if (qr.get(x, y))
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const i = (((y + 4) * scale + dy) * width + (x + 4) * scale + dx) * 4;
        pixels[i] = pixels[i + 1] = pixels[i + 2] = 0;
      }
    assert.equal(ctx.jsQR(pixels, width, width)?.data, token, `version ${qr.version}`);
  }
});

/* ---- the result must be unmistakably about THIS pass ---- */
const asha = { id: 'p1', name: 'Asha Rao', seatNumber: '2A', studentId: 'WU1', bookingCode: 'DLT-1', boardedAt: new Date().toISOString() };
function ready(scan) {
  const h = scanner({ scan });
  Object.assign(h.page.state, { ready: true, section: 'Boarding' });
  h.page.state.data.scannerTrip = { assigned: true, trip: { id: 'assigned-trip' } };
  h.page._loadBoarding = async () => {};
  h.look = () => scanPanel(h.page);
  return h;
}
/* The panel reads only its own state; stub the rest of the console API it touches. */
function scanPanel(page) { const v = page.renderVals(); return { result: v.scanResult, name: v.scanName, stamp: v.scanStamp, anim: v.scanAnim, detail: v.scanDetail, log: v.scanLog }; }

test('each boarded pass shows its own name, number and time, then clears for the next', async () => {
  const names = ['Asha Rao', 'Ravi Kumar'];
  const { page, look, timers } = ready(async () => ({ result: 'VALID', detail: 'ok', passenger: { ...asha, name: names.shift() } }));
  assert.equal(look().result, 'Ready for next pass');
  await page._doScan('a');
  const first = look();
  assert.equal(first.result, 'Boarded');
  assert.equal(first.name, 'Asha Rao');
  assert.match(first.stamp, /^Scan 1 · \d+:\d\d:\d\d/);
  await page._doScan('b');
  const second = look();
  assert.equal(second.name, 'Ravi Kumar');
  assert.match(second.stamp, /^Scan 2 /);
  assert.notEqual(second.anim, first.anim, 'the flash replays for a second identical result');
  timers[0]();
  assert.equal(look().name, 'Ravi Kumar', 'an old timer never clears a newer result');
  timers[1]();
  assert.equal(look().result, 'Ready for next pass');
  assert.deepEqual(look().log.map(l => l.no), ['#2', '#1']);
});

test('the previous result disappears while the next pass is checked, and a failed check never looks boarded', async () => {
  let fail;
  const answers = [Promise.resolve({ result: 'VALID', passenger: asha }), new Promise((_, r) => { fail = r; })];
  const { page, look } = ready(() => answers.shift());
  await page._doScan('a');
  const pending = page._doScan('b');
  assert.equal(look().result, 'Checking…');
  assert.equal(look().name, '');
  fail(new Error('No connection.'));
  await pending;
  assert.equal(look().result, 'Not checked');
  assert.match(look().detail, /No connection/);
});

test('a failed list refresh does not undo a good scan', async () => {
  const { page, look } = ready(async () => ({ result: 'VALID', passenger: asha }));
  page._loadBoarding = async () => { throw new Error('offline'); };
  await page._doScan('a');
  assert.equal(look().result, 'Boarded');
});

test('a blurred frame does not scan the same pass twice, but a later return does', async () => {
  const realNow = Date.now; let now = 1000000; Date.now = () => now;
  try {
    let seen = 'pass-a'; const codes = [];
    class Native { async detect() { return seen ? [{ rawValue: seen }] : []; } }
    const { page, frames } = scanner({ native: Native });
    page._doScan = async code => { codes.push(code); };
    await page._startCamera();
    const frame = async (value, ms) => { seen = value; now += ms; await frames[0](); };
    await frame('pass-a', 300); await frame(null, 300); await frame('pass-a', 300);
    assert.deepEqual(codes, ['pass-a']);
    await frame('pass-b', 300);
    assert.deepEqual(codes, ['pass-a', 'pass-b'], 'a different pass is read at once');
    await frame(null, 2100); await frame('pass-b', 300);
    assert.deepEqual(codes, ['pass-a', 'pass-b', 'pass-b']);
    page._stopCamera();
  } finally { Date.now = realNow; }
});

test('the Boarding count in the menu follows each scan, and its failure never touches the scan', async () => {
  let boarded = 0;
  const { page } = scanner({ scan: async () => { boarded++; return { result: 'VALID', passenger: asha }; },
    dashboard: async () => { if (boarded > 1) throw new Error('offline'); return { boarded, passengers: 7 }; } });
  Object.assign(page.state, { ready: true, section: 'Boarding' });
  page.state.data.scannerTrip = { assigned: true, trip: { id: 'assigned-trip' } };
  page.state.data.dashboard = { boarded: 0, passengers: 7 };
  await page._doScan('a');
  await new Promise(r => setImmediate(r));
  assert.equal(page.state.data.dashboard.boarded, 1);
  await page._doScan('b');
  await new Promise(r => setImmediate(r));
  assert.equal(page.state.data.dashboard.boarded, 1);
  assert.equal(page.state.scan.result, 'VALID');
  assert.equal(page.state.toast ?? null, null);
});
