/* Two follow-ups to the verified-booking release.
 *
 * 1. Guest holds move to an account only once its email is verified (so an
 *    unverified account cannot park inventory). A student who signs up in the
 *    middle of booking must not lose the seats they already picked: the guest
 *    cookie is kept until they verify, and verifying moves those seats over.
 * 2. Rate limits for signed-in requests are per account, not per network, so
 *    a shared campus address cannot lock every student out for an hour. */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createApp } from '../src/app.ts';
import { pool, query, close } from '../src/db/index.ts';
import { outbox } from '../src/integrations/email/index.ts';
import { resetTables } from './_reset.ts';

let server: Server, base: string;
before(() => {
  server = createApp().app.listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await close();
});
beforeEach(async () => {
  await resetTables(pool, 'users, routes, vehicles, trips, audit_logs');
  outbox.length = 0;
});

async function trip() {
  const route = (await query("INSERT INTO routes(code,origin,destination,duration_min) VALUES('ADOPT','Adopt Origin','Adopt Destination',90) RETURNING id")).rows[0].id;
  const vehicle = (await query("INSERT INTO vehicles(name,registration,row_count,status) VALUES('Adopt Coach','TS09ADOPT',11,'AVAILABLE') RETURNING id")).rows[0].id;
  const id = (await query("INSERT INTO trips(route_id,vehicle_id,departure_at,price,status) VALUES($1,$2,now()+interval '3 days',320,'DRAFT') RETURNING id", [route, vehicle])).rows[0].id;
  await query('SELECT materialise_trip_seats($1)', [id]);
  await query("UPDATE trips SET status='OPEN' WHERE id=$1", [id]);
  return id;
}

/* A tiny browser: remembers cookies across requests, like a phone would. */
function browser(ip: string) {
  const jar = new Map<string, string>();
  return {
    jar,
    async call(path: string, body?: unknown, method?: string) {
      const response = await fetch(base + '/api' + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip,
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      for (const c of response.headers.getSetCookie()) {
        const [pair, ...attrs] = c.split(';');
        const [k, v] = pair.split('=');
        const expired = attrs.some(a => /expires=Thu, 01 Jan 1970/i.test(a)) || v === '';
        if (expired) jar.delete(k); else jar.set(k, v);
      }
      return { status: response.status, body: (await response.json().catch(() => null)) as any };
    },
  };
}

const student = (n: number) => ({ name: `Adopt Student ${n}`, email: `adopt-${n}@example.invalid`,
  password: 'adopt-test-password', phone: '987654321' + n, course: 'BCA', studyYear: 1, consent: true, adult: true });

test('signing up mid-booking keeps the seats, and verifying moves them to the account', async () => {
  const id = await trip();
  const b = browser('198.51.100.71');
  assert.equal((await b.call(`/trips/${id}/seats/2A/hold`, {})).status, 200);
  assert.equal((await b.call(`/trips/${id}/seats/2B/hold`, {})).status, 200);
  assert.ok(b.jar.has('dlt_guest'));

  const s = student(1);
  assert.equal((await b.call('/auth/signup', s)).status, 201);
  const code = String(outbox.at(-1)!.vars.code);
  assert.equal((await b.call('/auth/login', { email: s.email, password: s.password })).status, 200);
  assert.ok(b.jar.has('dlt_guest'), 'an unverified sign-in keeps the guest cookie so the seats are not lost');

  // While verifying, the student still sees the seats as theirs.
  const before = await b.call(`/trips/${id}/seats`);
  assert.deepEqual(before.body.held.map((x: any) => x.seatNumber).sort(), ['2A', '2B']);
  const { rows: [g] } = await query("SELECT count(*)::int n FROM trip_seats WHERE trip_id=$1 AND hold_guest_token IS NOT NULL", [id]);
  assert.equal(g.n, 2, 'still guest-held: an unverified account holds nothing');

  assert.equal((await b.call('/auth/verify-email', { code })).status, 200);
  assert.ok(!b.jar.has('dlt_guest'), 'the guest cookie is cleared once the seats have moved');
  const { rows: [u] } = await query('SELECT id FROM users WHERE email=$1', [s.email]);
  const { rows: [moved] } = await query("SELECT count(*)::int n FROM trip_seats WHERE trip_id=$1 AND hold_by=$2 AND status='HELD'", [id, u.id]);
  assert.equal(moved.n, 2);
  const after = await b.call(`/trips/${id}/seats`);
  assert.deepEqual(after.body.held.map((x: any) => x.seatNumber).sort(), ['2A', '2B']);
});

test('verifying cannot move guest seats past the five-seat basket', async () => {
  const id = await trip();
  const b = browser('198.51.100.72');
  for (const seat of ['2A', '2B']) assert.equal((await b.call(`/trips/${id}/seats/${seat}/hold`, {})).status, 200);
  const s = student(2);
  await b.call('/auth/signup', s);
  const code = String(outbox.at(-1)!.vars.code);
  await b.call('/auth/login', { email: s.email, password: s.password });
  const { rows: [u] } = await query('SELECT id FROM users WHERE email=$1', [s.email]);
  await query(`UPDATE trip_seats SET status='HELD', hold_by=$1, hold_expires_at=now()+interval '10 minutes'
                WHERE trip_id=$2 AND seat_number IN ('3A','3B','3C','3D')`, [u.id, id]);
  assert.equal((await b.call('/auth/verify-email', { code })).status, 200);
  const { rows: [c] } = await query(
    `SELECT count(*) FILTER (WHERE hold_by=$1)::int AS account_held,
            count(*) FILTER (WHERE hold_guest_token IS NOT NULL)::int AS guest_held
       FROM trip_seats WHERE trip_id=$2 AND status='HELD'`, [u.id, id]);
  assert.equal(c.account_held, 4);
  assert.equal(c.guest_held, 2);
});

test('an unverified student can release the seats their browser holds', async () => {
  const id = await trip();
  const b = browser('198.51.100.73');
  assert.equal((await b.call(`/trips/${id}/seats/2A/hold`, {})).status, 200);
  const s = student(3);
  await b.call('/auth/signup', s);
  await b.call('/auth/login', { email: s.email, password: s.password });
  assert.equal((await b.call(`/trips/${id}/seats/2A/hold`, undefined, 'DELETE')).body.released, true);
  const { rows: [h] } = await query("SELECT status FROM trip_seats WHERE trip_id=$1 AND seat_number='2A'", [id]);
  assert.notEqual(h.status, 'HELD');
});

test('new-code requests are limited per account, not per campus network', async () => {
  const ip = '198.51.100.74';
  const first = browser(ip), second = browser(ip);
  for (const [b, n] of [[first, 4], [second, 5]] as const) {
    const s = student(n);
    await b.call('/auth/signup', s);
    await b.call('/auth/login', { email: s.email, password: s.password });
  }
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) statuses.push((await first.call('/auth/resend-verification', {})).status);
  assert.deepEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
  assert.equal(statuses[5], 429, 'one account is still capped');
  assert.equal((await second.call('/auth/resend-verification', {})).status, 200, 'another student on the same network is not blocked');
});

test('forgot-password allows a campus-sized burst from one network, then limits it', async () => {
  const b = browser('198.51.100.75');
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push((await b.call('/auth/forgot-password', { email: `nobody-${i}@example.invalid` })).status);
  assert.equal(statuses.filter(s => s === 200).length, 30);
  assert.equal(statuses[30], 429);
});

/* release_seat compared owners with NULL-unsafe logic: when a seat had no
 * owner of the caller's kind, the ownership test was NULL, not false, so the
 * "not yours" exit never ran and anyone could release anyone's held seat. */
test('only the holder can release a held seat - not another account, not a stranger browser', async () => {
  const id = await trip();
  const { rows: [owner] } = await query("INSERT INTO users(email,name,role,email_verified_at) VALUES('owner-release@example.invalid','Owner','STUDENT',now()) RETURNING id");
  const { rows: [other] } = await query("INSERT INTO users(email,name,role,email_verified_at) VALUES('other-release@example.invalid','Other','STUDENT',now()) RETURNING id");
  await query(`UPDATE trip_seats SET status='HELD', hold_guest_token='guest-owner', hold_expires_at=now()+interval '10 minutes' WHERE trip_id=$1 AND seat_number='2A'`, [id]);
  await query(`UPDATE trip_seats SET status='HELD', hold_by=$2, hold_expires_at=now()+interval '10 minutes' WHERE trip_id=$1 AND seat_number='2B'`, [id, owner.id]);
  const release = async (seat: string, user: string | null, guest: string | null) =>
    (await query('SELECT release_seat($1,$2,$3::uuid,$4::text) AS ok', [id, seat, user, guest])).rows[0].ok;

  assert.equal(await release('2A', other.id, null), false, 'an account cannot release a guest-held seat');
  assert.equal(await release('2B', null, 'guest-stranger'), false, 'a browser cannot release an account-held seat');
  assert.equal(await release('2B', other.id, null), false, 'an account cannot release another account\'s seat');
  assert.equal(await release('2A', null, 'guest-stranger'), false, 'a browser cannot release another browser\'s seat');
  const { rows: [still] } = await query("SELECT count(*)::int n FROM trip_seats WHERE trip_id=$1 AND status='HELD'", [id]);
  assert.equal(still.n, 2);

  assert.equal(await release('2A', null, 'guest-owner'), true);
  assert.equal(await release('2B', owner.id, null), true);
});
