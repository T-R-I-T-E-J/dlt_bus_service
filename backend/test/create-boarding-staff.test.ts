/* Operators create shared door logins (boarding1@dltservices.tech) on the
 * server without a mailbox. The account can sign in at once with the printed
 * password, is boarding staff only, and its creation is in the audit log. */
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as auth from '../src/domain/auth.ts';
import { resetTables } from './_reset.ts';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../scripts/create-boarding-staff.mjs', import.meta.url));
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const q = (sql: string, a: unknown[] = []) => pool.query(sql, a);
const create = (...args: string[]) =>
  run(process.execPath, [SCRIPT, ...args], { env: { ...process.env } })
    .then(r => ({ ok: true, out: r.stdout, err: r.stderr }), (e: any) => ({ ok: false, out: e.stdout, err: e.stderr }));

/* The password is printed alone on a line indented by four spaces. */
const passwordOf = (out: string) => /^ {4}(\S+)$/m.exec(out)?.[1];

after(async () => { await pool.end(); });
beforeEach(async () => {
  await resetTables(pool, `users, sessions, user_credentials, student_profiles, audit_logs, login_attempts`);
  await q(`INSERT INTO users (email,name,role,status,email_verified_at) VALUES ('owner@dlt.co.in','Owner','SUPER_ADMIN','ACTIVE',now())`);
});

describe('creating a boarding-staff account on the server', () => {
  test('creates a verified boarding account that signs in with the printed password', async () => {
    const r = await create('Boarding1@dltservices.tech', 'Boarding 1 pm', '+91 98765 43210', 'Door login for the 1 pm departure');
    assert.ok(r.ok, r.err);
    const pw = passwordOf(r.out);
    assert.match(pw!, /^[a-hj-km-np-z2-9]{4}(-[a-hj-km-np-z2-9]{4}){3}$/, 'lowercase, no look-alikes, four groups of four');

    const { rows: [u] } = await q(`SELECT u.id, u.email, u.name, u.phone, u.role, u.status, u.email_verified_at IS NOT NULL AS verified,
        c.password_hash FROM users u JOIN user_credentials c ON c.user_id=u.id WHERE u.email='boarding1@dltservices.tech'`);
    assert.equal(u.role, 'BOARDING_STAFF');
    assert.equal(u.name, 'Boarding 1 pm');
    assert.equal(u.phone, '9876543210');
    assert.equal(u.verified, true);
    assert.ok(u.password_hash.startsWith('$argon2id$'), 'only the argon2id hash is stored');
    assert.ok(!u.password_hash.includes(pw!));

    const login = await auth.signIn('boarding1@dltservices.tech', pw!, { ip: '203.0.113.9' });
    assert.equal(login.user.role, 'BOARDING_STAFF');

    const { rows: [log] } = await q("SELECT action, entity_id, after_value, reason FROM audit_logs WHERE action='admin.staff_created'");
    assert.equal(log.entity_id, u.id);
    assert.equal(log.after_value, 'BOARDING_STAFF');
    assert.equal(log.reason, 'Door login for the 1 pm departure');
    const { rows: [leak] } = await q('SELECT count(*)::int n FROM audit_logs WHERE reason LIKE $1 OR after_value LIKE $1', ['%' + pw + '%']);
    assert.equal(leak.n, 0, 'the password is never written to the audit log');
  });

  test('two accounts stay separate, and an existing address is never overwritten', async () => {
    assert.ok((await create('boarding1@dltservices.tech', 'Boarding 1 pm', '9876543210', 'Door login for the 1 pm departure')).ok);
    assert.ok((await create('boarding5@dltservices.tech', 'Boarding 5:30 pm', '9876543210', 'Door login for the 5:30 pm departure')).ok);
    const { rows } = await q("SELECT email, name FROM users WHERE role='BOARDING_STAFF' ORDER BY email");
    assert.deepEqual(rows, [{ email: 'boarding1@dltservices.tech', name: 'Boarding 1 pm' },
      { email: 'boarding5@dltservices.tech', name: 'Boarding 5:30 pm' }]);

    const before = (await q("SELECT password_hash FROM user_credentials c JOIN users u ON u.id=c.user_id WHERE u.email='boarding1@dltservices.tech'")).rows[0];
    const again = await create('boarding1@dltservices.tech', 'Someone else', '9876543210', 'Trying to take over this login');
    assert.equal(again.ok, false);
    assert.match(again.err, /already exists/);
    const afterRow = (await q("SELECT password_hash FROM user_credentials c JOIN users u ON u.id=c.user_id WHERE u.email='boarding1@dltservices.tech'")).rows[0];
    assert.equal(afterRow.password_hash, before.password_hash, 'password unchanged');
  });

  test('refuses bad input and a database with no Super Admin', async () => {
    for (const args of [
      ['not-an-email', 'Boarding 1 pm', '9876543210', 'Door login for the 1 pm departure'],
      ['b@dltservices.tech', 'Bo', '9876543210', 'Door login for the 1 pm departure'],
      ['b@dltservices.tech', 'Boarding 1 pm', '12345', 'Door login for the 1 pm departure'],
      ['b@dltservices.tech', 'Boarding 1 pm', '9876543210', 'short'],
    ]) assert.equal((await create(...args)).ok, false, args.join(' | '));
    await q("DELETE FROM users WHERE role='SUPER_ADMIN'");
    const r = await create('b@dltservices.tech', 'Boarding 1 pm', '9876543210', 'Door login for the 1 pm departure');
    assert.equal(r.ok, false);
    assert.match(r.err, /Super Admin/);
    const { rows: [n] } = await q("SELECT count(*)::int n FROM users WHERE role='BOARDING_STAFF'");
    assert.equal(n.n, 0);
  });

  test('--reset gives a boarding account a new password, lifts a lockout and signs old sessions out', async () => {
    const made = await create('boarding5@dltservices.tech', 'Boarding 5:30 pm', '9876543210', 'Door login for the 5:30 pm departure');
    const oldPw = passwordOf(made.out)!;
    await auth.signIn('boarding5@dltservices.tech', oldPw, { ip: '203.0.113.9' });
    for (let i = 0; i < 5; i++)
      await auth.signIn('boarding5@dltservices.tech', 'wrong-guess', { ip: `203.0.113.${10 + i}` }).catch(() => {});
    await assert.rejects(auth.signIn('boarding5@dltservices.tech', oldPw, { ip: '203.0.113.20' }), /Too many attempts/);

    const r = await create('--reset', 'Boarding5@dltservices.tech', 'Staff could not sign in at the door');
    assert.ok(r.ok, r.err);
    const pw = passwordOf(r.out)!;
    assert.notEqual(pw, oldPw);
    const login = await auth.signIn('boarding5@dltservices.tech', pw, { ip: '203.0.113.21' });
    assert.equal(login.user.role, 'BOARDING_STAFF');
    await assert.rejects(auth.signIn('boarding5@dltservices.tech', oldPw, { ip: '203.0.113.22' }), /incorrect/);

    const { rows: [s] } = await q(`SELECT count(*)::int n FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE u.email='boarding5@dltservices.tech' AND s.revoked_at IS NULL`);
    assert.equal(s.n, 1, 'only the session from the new password is live');
    const { rows: [log] } = await q("SELECT reason FROM audit_logs WHERE action='admin.staff_password_reset'");
    assert.equal(log.reason, 'Staff could not sign in at the door');
    const { rows: [leak] } = await q('SELECT count(*)::int n FROM audit_logs WHERE reason LIKE $1', ['%' + pw + '%']);
    assert.equal(leak.n, 0);
  });

  test('--reset never touches an admin or a missing account', async () => {
    const before = (await q('SELECT count(*)::int n FROM user_credentials')).rows[0].n;
    for (const who of ['owner@dlt.co.in', 'nobody@dltservices.tech']) {
      const r = await create('--reset', who, 'Trying to take over this login');
      assert.equal(r.ok, false, who);
      assert.match(r.err, /not a boarding-staff account|No account/);
    }
    assert.equal((await q('SELECT count(*)::int n FROM user_credentials')).rows[0].n, before);
    assert.equal((await q("SELECT count(*)::int n FROM audit_logs WHERE action='admin.staff_password_reset'")).rows[0].n, 0);
  });
});
