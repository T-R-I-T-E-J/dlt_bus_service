/* DLT · test/auth.test.ts — integration tests for the authentication layer.
 *
 * These run against a REAL throwaway PostgreSQL database, not a mock. Mocking
 * the database here would test nothing: half of what is being asserted is that
 * a constraint, a trigger or a lock behaves as claimed.
 *
 *   createdb dlt_test
 *   DATABASE_URL=postgres://localhost/dlt_test npm run migrate
 *   DATABASE_URL=postgres://localhost/dlt_test npm test
 *
 * STATUS: WRITTEN, NOT EXECUTED. No Node runtime, no PostgreSQL and no package
 * installer exist in the environment these were authored in. Every assertion
 * below is a claim about what SHOULD happen, not a result that HAS happened.
 * Do not report any of them as passing until they have actually been run.
 */

import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as auth from '../src/domain/auth.ts';
import * as admin from '../src/domain/admin.ts';
import { query, tx, pool } from '../src/db/index.ts';
import { AppError } from '../src/domain/errors.ts';
import { outbox } from '../src/integrations/email/index.ts';   // test transport
import { resetTables } from './_reset.ts';

const STUDENT = { name: 'Aarav Menon', email: 'aarav@woxsen.edu.in',
  password: 'correct-horse-battery', phone: '9876543210', studentId: '25WU0104118',
  course: 'B.Tech (CSE)', studyYear: 2, consent: true, adult: true };
const STUDY = { course: STUDENT.course, studyYear: STUDENT.studyYear };

async function truncateAll() {
  /* routes/vehicles/trips/trip_seats too: a prior test file leaves a vehicle
   * behind (no afterEach), and seedGuestHeldSeat inserts a fixed registration. */
  await resetTables(pool, `users, sessions, user_credentials, student_profiles,
    password_resets, email_verifications, login_attempts, audit_logs,
    routes, vehicles, trips, trip_seats, notification_requests`);
}
const codeFromLastEmail = () => outbox.at(-1)!.vars.code as string;
const rejectsWith = async (p: Promise<unknown>, code: string, match?: RegExp) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof AppError, `expected AppError, got ${e}`);
    assert.equal(e.code, code);
    if (match) assert.match(e.message, match);
    return true;
  });
};

describe('authentication', () => {
  beforeEach(async () => { await truncateAll(); outbox.length = 0; });

  /* ---------------------------------------------------------- signup */

  describe('signup', () => {
    test('creates an account with a profile and no session', async () => {
      const u = await auth.signUp(STUDENT, {});
      assert.equal(u.email, 'aarav@woxsen.edu.in');
      assert.equal(u.role, 'STUDENT');
      assert.equal(u.emailVerified, false);
      assert.equal(u.studentId, '25WU0104118');
      const { rows } = await query('SELECT count(*)::int n FROM sessions');
      assert.equal(rows[0].n, 0, 'signup must not sign anybody in');
    });

    test('never stores the password in a recoverable form', async () => {
      await auth.signUp(STUDENT, {});
      const { rows: [c] } = await query('SELECT password_hash, kdf FROM user_credentials');
      assert.equal(c.kdf, 'argon2id');
      assert.ok(c.password_hash.startsWith('$argon2id$'), 'must be an argon2id encoded hash');
      assert.ok(!c.password_hash.includes(STUDENT.password));
    });

    test('two accounts differ in hash even with the same password (per-user salt)', async () => {
      await auth.signUp(STUDENT, {});
      await auth.signUp({ ...STUDENT, email: 'diya@woxsen.edu.in', studentId: '25WU0104119' }, {});
      const { rows } = await query('SELECT password_hash FROM user_credentials');
      assert.notEqual(rows[0].password_hash, rows[1].password_hash);
    });

    test('rejects a duplicate email regardless of case', async () => {
      await auth.signUp(STUDENT, {});
      await rejectsWith(auth.signUp({ ...STUDENT, email: 'AARAV@WOXSEN.EDU.IN' }, {}),
        'CONFLICT', /already exists/);
    });

    test('validates name, email, password length and Indian mobile', async () => {
      await rejectsWith(auth.signUp({ ...STUDENT, name: 'Al' }, {}), 'VALIDATION', /full name/);
      await rejectsWith(auth.signUp({ ...STUDENT, email: 'not-an-email' }, {}), 'VALIDATION', /valid email/);
      await rejectsWith(auth.signUp({ ...STUDENT, password: 'short' }, {}), 'VALIDATION', /8 characters/);
      await rejectsWith(auth.signUp({ ...STUDENT, phone: '1234567890' }, {}), 'VALIDATION', /mobile/);
    });

    test('sign-up needs a course and a year that course has', async () => {
      const u = await auth.signUp(STUDENT, {});
      assert.deepEqual([u.course, u.studyYear], ['B.Tech (CSE)', 2]);
      const next = { ...STUDENT, email: 'diya@woxsen.edu.in', studentId: '25WU0104119' };
      await rejectsWith(auth.signUp({ ...next, course: undefined }, {}), 'VALIDATION', /course/);
      await rejectsWith(auth.signUp({ ...next, studyYear: 5 }, {}), 'VALIDATION', /year/);
    });

    test('F-15 · signup issues a verification the student can actually use', async () => {
      await auth.signUp(STUDENT, {});
      assert.equal(outbox.length, 1);
      assert.equal(outbox[0].template, 'verify-email');
      const u = await auth.verifyEmail(codeFromLastEmail());
      assert.equal(u.emailVerified, true);
    });

    test('a verification code is single-use and expires', async () => {
      await auth.signUp(STUDENT, {});
      const code = codeFromLastEmail();
      await auth.verifyEmail(code);
      await rejectsWith(auth.verifyEmail(code), 'INVALID', /not valid/);
      await query(`UPDATE email_verifications SET used_at = NULL, expires_at = now() - interval '1 hour'`);
      await rejectsWith(auth.verifyEmail(code), 'INVALID');
    });
  });

  /* ---------------------------------------------------------- login */

  describe('login', () => {
    beforeEach(async () => { await auth.signUp(STUDENT, {}); outbox.length = 0; });

    test('issues a session and returns the token only to the caller', async () => {
      const r = await auth.signIn(STUDENT.email, STUDENT.password, { ip: '10.0.0.1' });
      assert.equal(r.user.email, STUDENT.email);
      assert.ok(r.sessionToken.length >= 32);
      const { rows: [s] } = await query('SELECT token_hash FROM sessions');
      assert.notEqual(s.token_hash, r.sessionToken, 'the raw token must never be stored');
    });

    test('resolves that session, and stops resolving it after sign-out', async () => {
      const r = await auth.signIn(STUDENT.email, STUDENT.password, {});
      assert.equal((await auth.resolveSession(r.sessionToken))?.email, STUDENT.email);
      await auth.signOut(r.sessionToken);
      assert.equal(await auth.resolveSession(r.sessionToken), null);
    });

    test('an expired session does not resolve', async () => {
      const r = await auth.signIn(STUDENT.email, STUDENT.password, {});
      await query(`UPDATE sessions SET expires_at = now() - interval '1 second'`);
      assert.equal(await auth.resolveSession(r.sessionToken), null);
    });

    test('a suspended account cannot sign in, and its live sessions stop resolving', async () => {
      const r = await auth.signIn(STUDENT.email, STUDENT.password, {});
      await query(`UPDATE users SET status = 'SUSPENDED'`);
      assert.equal(await auth.resolveSession(r.sessionToken), null);
      await rejectsWith(auth.signIn(STUDENT.email, STUDENT.password, {}), 'FORBIDDEN', /not active/);
    });

    test('a wrong password and an unknown address are indistinguishable', async () => {
      const a = await auth.signIn(STUDENT.email, 'wrong', {}).catch(e => e);
      const b = await auth.signIn('nobody@woxsen.edu.in', 'wrong', {}).catch(e => e);
      assert.equal(a.message, b.message);
      assert.equal(a.code, b.code);
    });

    test('signing out of all devices revokes every session', async () => {
      const a = await auth.signIn(STUDENT.email, STUDENT.password, {});
      const b = await auth.signIn(STUDENT.email, STUDENT.password, {});
      assert.equal(await auth.signOutEverywhere(a.user.id), 2);
      assert.equal(await auth.resolveSession(a.sessionToken), null);
      assert.equal(await auth.resolveSession(b.sessionToken), null);
    });

    test('F-08 · anonymous seat holds are adopted on sign-in', async () => {
      /* fixture: one OPEN trip with a guest-held seat */
      const seat = await seedGuestHeldSeat('guest-abc');
      await query('UPDATE users SET email_verified_at = now() WHERE email = $1', [STUDENT.email]);
      const r = await auth.signIn(STUDENT.email, STUDENT.password, { guestToken: 'guest-abc' });
      const { rows: [s] } = await query('SELECT hold_by, hold_guest_token FROM trip_seats WHERE id = $1', [seat]);
      assert.equal(s.hold_by, r.user.id);
      assert.equal(s.hold_guest_token, null);
    });

    test('unverified sign-in cannot convert a guest hold into an account hold', async () => {
      const seat = await seedGuestHeldSeat('guest-unverified');
      await auth.signIn(STUDENT.email, STUDENT.password, { guestToken: 'guest-unverified' });
      const { rows: [s] } = await query('SELECT hold_by, hold_guest_token FROM trip_seats WHERE id = $1', [seat]);
      assert.equal(s.hold_by, null);
      assert.equal(s.hold_guest_token, 'guest-unverified');
    });

    test('verified sign-in cannot adopt guest holds beyond the five-seat basket cap', async () => {
      const seat = await seedGuestHeldSeat('guest-over-cap');
      const { rows: [held] } = await query('SELECT trip_id FROM trip_seats WHERE id = $1', [seat]);
      const { rows: [student] } = await query('UPDATE users SET email_verified_at = now() WHERE email = $1 RETURNING id', [STUDENT.email]);
      await query(`UPDATE trip_seats SET status='HELD', hold_by=$1,
                    hold_expires_at=now()+interval '10 minutes'
                    WHERE trip_id=$2 AND seat_number IN ('3A','3B','3C','3D')`, [student.id, held.trip_id]);
      await query(`UPDATE trip_seats SET status='HELD', hold_guest_token='guest-over-cap',
                    hold_expires_at=now()+interval '10 minutes'
                    WHERE trip_id=$1 AND seat_number='2C'`, [held.trip_id]);
      await auth.signIn(STUDENT.email, STUDENT.password, { guestToken: 'guest-over-cap' });
      const { rows: [counts] } = await query(
        `SELECT count(*) FILTER (WHERE hold_by=$1)::int AS account_held,
                count(*) FILTER (WHERE hold_guest_token='guest-over-cap')::int AS guest_held
           FROM trip_seats WHERE trip_id=$2 AND status='HELD'`, [student.id, held.trip_id]);
      assert.equal(counts.account_held, 4);
      assert.equal(counts.guest_held, 2);
    });

    test('concurrent sign-ins cannot combine two guest baskets past five seats', async () => {
      const seat = await seedGuestHeldSeat('guest-first');
      const { rows: [held] } = await query('SELECT trip_id FROM trip_seats WHERE id = $1', [seat]);
      const { rows: [student] } = await query('UPDATE users SET email_verified_at = now() WHERE email = $1 RETURNING id', [STUDENT.email]);
      await query(`UPDATE trip_seats SET status='HELD', hold_guest_token='guest-first',
                    hold_expires_at=now()+interval '10 minutes'
                    WHERE trip_id=$1 AND seat_number IN ('2C','2D')`, [held.trip_id]);
      await query(`UPDATE trip_seats SET status='HELD', hold_guest_token='guest-second',
                    hold_expires_at=now()+interval '10 minutes'
                    WHERE trip_id=$1 AND seat_number IN ('3A','3B','3C')`, [held.trip_id]);
      await Promise.all([
        auth.signIn(STUDENT.email, STUDENT.password, { guestToken: 'guest-first' }),
        auth.signIn(STUDENT.email, STUDENT.password, { guestToken: 'guest-second' }),
      ]);
      const { rows: [counts] } = await query(
        `SELECT count(*) FILTER (WHERE hold_by=$1)::int AS account_held,
                count(*) FILTER (WHERE hold_guest_token IS NOT NULL)::int AS guest_held
           FROM trip_seats WHERE trip_id=$2 AND status='HELD'`, [student.id, held.trip_id]);
      assert.equal(counts.account_held, 3);
      assert.equal(counts.guest_held, 3);
    });
  });

  /* ---------------------------------------------------------- brute force */

  describe('F-06 · brute-force protection', () => {
    beforeEach(async () => { await auth.signUp(STUDENT, {}); });

    test('locks the account after five failures', async () => {
      for (let i = 0; i < 5; i++)
        await auth.signIn(STUDENT.email, 'wrong', { ip: '10.0.0.1' }).catch(() => {});
      await rejectsWith(auth.signIn(STUDENT.email, STUDENT.password, { ip: '10.0.0.1' }),
        'RATE_LIMITED', /Try again in/);
    });

    test('THE DEFECT: further attempts do not extend the window', async () => {
      for (let i = 0; i < 5; i++)
        await auth.signIn(STUDENT.email, 'wrong', { ip: '10.0.0.1' }).catch(() => {});
      const { rows: [first] } = await query('SELECT locked_until FROM login_attempts WHERE key = $1',
        [`email:${STUDENT.email}`]);
      for (let i = 0; i < 5; i++)
        await auth.signIn(STUDENT.email, 'wrong', { ip: '10.0.0.1' }).catch(() => {});
      const { rows: [after] } = await query('SELECT locked_until FROM login_attempts WHERE key = $1',
        [`email:${STUDENT.email}`]);
      assert.deepEqual(after.locked_until, first.locked_until,
        'a victim must not be lockable indefinitely by a stranger');
    });

    test('a successful sign-in clears the counter', async () => {
      for (let i = 0; i < 3; i++)
        await auth.signIn(STUDENT.email, 'wrong', {}).catch(() => {});
      await auth.signIn(STUDENT.email, STUDENT.password, {});
      const { rows } = await query('SELECT * FROM login_attempts WHERE key = $1', [`email:${STUDENT.email}`]);
      assert.equal(rows.length, 0);
    });

    test('the lockout survives a process restart (it is in the database)', async () => {
      for (let i = 0; i < 5; i++) await auth.signIn(STUDENT.email, 'wrong', {}).catch(() => {});
      const { rows: [l] } = await query('SELECT is_login_locked($1) AS until', [`email:${STUDENT.email}`]);
      assert.ok(l.until, 'in-memory rate limiting would be gone here');
    });
  });

  /* ---------------------------------------------------------- reset */

  describe('F-06 · password reset', () => {
    beforeEach(async () => { await auth.signUp(STUDENT, {}); outbox.length = 0; });

    test('THE DEFECT: the response never contains the code', async () => {
      const r = await auth.requestPasswordReset(STUDENT.email, {});
      assert.deepEqual(r, { sent: true });
      assert.ok(!JSON.stringify(r).includes(codeFromLastEmail()));
    });

    test('the code is stored hashed, never in clear', async () => {
      await auth.requestPasswordReset(STUDENT.email, {});
      const { rows: [p] } = await query('SELECT code_hash FROM password_resets');
      assert.notEqual(p.code_hash, codeFromLastEmail());
      assert.equal(p.code_hash.length, 64);
    });

    test('an unknown address gets the same response and sends nothing', async () => {
      const r = await auth.requestPasswordReset('stranger@woxsen.edu.in', {});
      assert.deepEqual(r, { sent: true });
      assert.equal(outbox.length, 0);
    });

    test('a reset changes the password, is single-use, and kills every session', async () => {
      const live = await auth.signIn(STUDENT.email, STUDENT.password, {});
      await auth.requestPasswordReset(STUDENT.email, {});
      const code = codeFromLastEmail();
      await auth.resetPassword(code, 'a-brand-new-password');
      assert.equal(await auth.resolveSession(live.sessionToken), null, 'an attacker session must die');
      await rejectsWith(auth.signIn(STUDENT.email, STUDENT.password, {}), 'INVALID_CREDENTIALS');
      await auth.signIn(STUDENT.email, 'a-brand-new-password', {});
      await rejectsWith(auth.resetPassword(code, 'yet-another-one'), 'INVALID', /expired/);
    });

    test('an expired code is refused', async () => {
      await auth.requestPasswordReset(STUDENT.email, {});
      await query(`UPDATE password_resets SET expires_at = now() - interval '1 minute'`);
      await rejectsWith(auth.resetPassword(codeFromLastEmail(), 'a-brand-new-password'), 'INVALID');
    });

    test('requesting a new code invalidates the previous one', async () => {
      await auth.requestPasswordReset(STUDENT.email, {});
      const first = codeFromLastEmail();
      await auth.requestPasswordReset(STUDENT.email, {});
      await rejectsWith(auth.resetPassword(first, 'a-brand-new-password'), 'INVALID');
      await auth.resetPassword(codeFromLastEmail(), 'a-brand-new-password');
    });

    test('changing a password requires the current one and re-authenticates', async () => {
      const s = await auth.signIn(STUDENT.email, STUDENT.password, {});
      await rejectsWith(auth.changePassword(s.user.id, 'not-it', 'a-brand-new-password'),
        'INVALID_CREDENTIALS');
      await auth.changePassword(s.user.id, STUDENT.password, 'a-brand-new-password');
      assert.equal(await auth.resolveSession(s.sessionToken), null);
    });
  });

  /* ---------------------------------------------------------- authorization */

  describe('role enforcement', () => {
    test('permissions come from the database, per role', async () => {
      assert.equal(await auth.can('STUDENT', 'boarding.scan'), false);
      assert.equal(await auth.can('BOARDING_STAFF', 'boarding.scan'), true);
      assert.equal(await auth.can('BOARDING_STAFF', 'boarding.manual'), false,
        'least privilege: staff scan, they do not board by hand');
      assert.equal(await auth.can('BOARDING_STAFF', 'report.read'), false);
      assert.equal(await auth.can('OPS_ADMIN', 'refund.create'), true);
      assert.equal(await auth.can('OPS_ADMIN', 'refund.override'), false,
        'F-12 · the policy override is Super Admin only');
      assert.equal(await auth.can('SUPER_ADMIN', 'refund.override'), true);
      assert.equal(await auth.can('OPS_ADMIN', 'booking.manual'), false);
      assert.equal(await auth.can('SUPER_ADMIN', 'booking.manual'), true);
    });

    test('SUPER_ADMIN holds everything OPS_ADMIN holds', async () => {
      const { rows } = await query(
        `SELECT permission FROM role_permissions WHERE role='OPS_ADMIN'
         EXCEPT SELECT permission FROM role_permissions WHERE role='SUPER_ADMIN'`);
      assert.equal(rows.length, 0);
    });

    test('requirePermission throws FORBIDDEN rather than returning false', async () => {
      await rejectsWith(auth.requirePermission('STUDENT', 'refund.override'), 'FORBIDDEN');
    });

    test('a role change revokes live sessions, so a demoted admin loses admin', async () => {
      await auth.signUp(STUDENT, {});
      const s = await auth.signIn(STUDENT.email, STUDENT.password, {});
      await query(`UPDATE users SET role='OPS_ADMIN' WHERE id=$1`, [s.user.id]);
      await query('SELECT revoke_user_sessions($1,$2)', [s.user.id, 'role changed']);
      assert.equal(await auth.resolveSession(s.sessionToken), null);
    });
  });

  /* ---------------------------------------------------------- disclosure */

  describe('what must never leave the server', () => {
    test('the public user projection carries no secret of any kind', async () => {
      const u = await auth.signUp(STUDENT, {});
      const keys = Object.keys(u);
      for (const forbidden of ['passwordHash', 'password_hash', 'passwordSalt', 'kdf',
        'resetToken', 'verifyToken', 'code', 'token', 'sessionToken'])
        assert.ok(!keys.includes(forbidden), `${forbidden} must not be exposed`);
    });

    test('audit entries record auth events without recording secrets', async () => {
      await auth.signUp(STUDENT, {});
      await auth.requestPasswordReset(STUDENT.email, {});
      const { rows } = await query(`SELECT action, before_value, after_value, reason FROM audit_logs`);
      const actions = rows.map(r => r.action);
      assert.ok(actions.includes('auth.signup'));
      assert.ok(actions.includes('auth.reset_requested'));
      const blob = JSON.stringify(rows);
      assert.ok(!blob.includes(codeFromLastEmail()), 'a reset code must never reach the audit log');
      assert.ok(!blob.includes(STUDENT.password));
    });
  });

  /* ---------------------------------------------------------- student_id
   * nullable (migration 014) — the Account migration's approved fix for the
   * signup crash: student_profiles.student_id was NOT NULL, but signup always
   * allowed studentId to be absent. */
  describe('signup without a student ID (migration 014)', () => {
    test('signup succeeds with no studentId at all, and the profile row exists with NULL', async () => {
      const { studentId, ...noId } = STUDENT;
      const u = await auth.signUp(noId, {});
      assert.equal(u.studentId, null);
      const { rows: [row] } = await query(
        'SELECT student_id FROM student_profiles WHERE user_id=$1', [u.id]);
      assert.equal(row.student_id, null, 'the profile row must exist, just with a null id');
    });

    test('two studentId-less signups do not collide with each other', async () => {
      const { studentId, ...noId } = STUDENT;
      await auth.signUp(noId, {});
      const u2 = await auth.signUp({ ...noId, email: 'diya@woxsen.edu.in' }, {});
      assert.equal(u2.studentId, null, 'a second NULL studentId must not violate uniqueness');
    });

    test('signup with a valid studentId still works exactly as before', async () => {
      const u = await auth.signUp(STUDENT, {});
      assert.equal(u.studentId, '25WU0104118');
    });

    test('two accounts still cannot share one real studentId', async () => {
      await auth.signUp(STUDENT, {});
      await rejectsWith(
        auth.signUp({ ...STUDENT, email: 'diya@woxsen.edu.in' }, {}),
        'CONFLICT',
        /Roll Number/);
    });
  });

  /* ---------------------------------------------------------- profile */

  describe('updateProfile', () => {
    let userId: string;
    beforeEach(async () => { userId = (await auth.signUp(STUDENT, {})).id; });

    test('updates name and phone immediately, no review needed', async () => {
      const u = await auth.updateProfile(userId,
        { name: 'Aarav K Menon', phone: '9876500000', emergencyContact: null, ...STUDY },
        { userId });
      assert.equal(u.name, 'Aarav K Menon');
      assert.equal(u.phone, '9876500000');
    });

    test('sets and clears the emergency contact, relation included (mismatch fix, migration 015)', async () => {
      const withEc = await auth.updateProfile(userId,
        { name: STUDENT.name, phone: STUDENT.phone,
          emergencyContact: { name: 'Lakshmi Menon', phone: '9840012233', relation: 'Mother' }, ...STUDY },
        { userId });
      assert.deepEqual(withEc.emergencyContact, { name: 'Lakshmi Menon', phone: '9840012233', relation: 'Mother' });

      const cleared = await auth.updateProfile(userId,
        { name: STUDENT.name, phone: STUDENT.phone, emergencyContact: null, ...STUDY }, { userId });
      assert.equal(cleared.emergencyContact, null);
    });

    test('never touches studentId — that is requestStudentIdChange\'s job, not this one', async () => {
      const u = await auth.updateProfile(userId,
        { name: STUDENT.name, phone: STUDENT.phone, emergencyContact: null, ...STUDY }, { userId });
      assert.equal(u.studentId, '25WU0104118', 'updateProfile must be a no-op on the protected field');
    });

    test('validates the same rules signup does', async () => {
      await rejectsWith(auth.updateProfile(userId,
        { name: 'Al', phone: STUDENT.phone, emergencyContact: null, ...STUDY }, { userId }), 'VALIDATION', /full name/);
      await rejectsWith(auth.updateProfile(userId,
        { name: STUDENT.name, phone: '123', emergencyContact: null, ...STUDY }, { userId }), 'VALIDATION', /mobile/);
    });

    test('course and year: chosen from the list, required, and changed immediately', async () => {
      const base = { name: STUDENT.name, phone: STUDENT.phone, emergencyContact: null };
      const save = (course: any, studyYear: any) => auth.updateProfile(userId, { ...base, course, studyYear }, { userId });
      const u = await save('B.Arch', 5);
      assert.deepEqual([u.course, u.studyYear], ['B.Arch', 5]);
      await rejectsWith(save(null, 1), 'VALIDATION', /course/);
      await rejectsWith(save('Astrology', 1), 'VALIDATION', /course/);
      await rejectsWith(save('B.Arch', null), 'VALIDATION', /year/);
      await rejectsWith(save('MBA (General)', 3), 'VALIDATION', /year/);
      const { rows: [p] } = await query('SELECT course, study_year FROM student_profiles WHERE user_id=$1', [userId]);
      assert.deepEqual(p, { course: 'B.Arch', study_year: 5 }, 'a refused save changes nothing');
    });

    test('consent: recorded at sign-up, withdrawn by a deletion request, asked for again on the next save', async () => {
      const rows = async () => (await query('SELECT notice_version, withdrawn_at FROM privacy_consents WHERE user_id=$1 ORDER BY given_at', [userId])).rows;
      assert.deepEqual(await rows(), [{ notice_version: auth.PRIVACY_NOTICE_VERSION, withdrawn_at: null }]);
      const other = { ...STUDENT, email: 'diya@woxsen.edu.in', studentId: '25WU0104119' };
      await rejectsWith(auth.signUp({ ...other, consent: false }, {}), 'VALIDATION', /privacy notice/);
      await rejectsWith(auth.signUp({ ...other, adult: undefined }, {}), 'VALIDATION', /18 or older/);

      await auth.requestAccountDeletion(userId, null, { userId });
      assert.ok((await rows())[0].withdrawn_at);
      assert.equal((await auth.currentUser(userId))!.consentAt, null);
      const save = (extra: object) => auth.updateProfile(userId,
        { name: STUDENT.name, phone: STUDENT.phone, emergencyContact: null, ...STUDY, ...extra }, { userId });
      await rejectsWith(save({}), 'VALIDATION', /privacy notice/);
      assert.ok((await save({ consent: true, adult: true })).consentAt);
      await save({});
      assert.equal((await rows()).length, 2, 'an ordinary save does not add another consent');
    });

    test('staff save their details without a course', async () => {
      await query("UPDATE users SET role='OPS_ADMIN' WHERE id=$1", [userId]);
      const u = await auth.updateProfile(userId, { name: 'Ops Person', phone: STUDENT.phone, emergencyContact: null }, { userId });
      assert.equal(u.name, 'Ops Person');
    });
  });

  /* ---------------------------------------------------------- account requests
   * The student-facing half of notification_requests — domain/admin.ts already
   * approves STUDENT_ID_CHANGE and ACCOUNT_DELETION; nothing previously let a
   * student file either. requests_one_open_per_kind (F-15) is the database's
   * own duplicate-request guard, exercised here, not simulated. */
  describe('account requests (student ID change / deletion)', () => {
    let userId: string, opsId: string;
    beforeEach(async () => {
      userId = (await auth.signUp(STUDENT, {})).id;
      opsId = (await query(
        `INSERT INTO users (email,name,role,phone) VALUES ('ops@dlt.co.in','Ops','OPS_ADMIN','9876500001') RETURNING id`
      )).rows[0].id;
    });
    const ops = () => ({ userId: opsId, role: 'OPS_ADMIN' });

    test('files a student ID change request without changing the ID yet', async () => {
      const r = await auth.requestStudentIdChange(userId, '25WU0109999', 'lost my card', { userId });
      assert.deepEqual(r, { requested: true });
      const me = await auth.currentUser(userId);
      assert.equal(me!.studentId, '25WU0104118', 'the old ID stays active until operations approves');
      const mine = await auth.myPendingRequests(userId);
      assert.equal(mine.length, 1);
      assert.equal(mine[0].kind, 'STUDENT_ID_CHANGE');
    });

    test('rejects a malformed requested student ID', async () => {
      await rejectsWith(auth.requestStudentIdChange(userId, '!!', null, { userId }), 'VALIDATION');
    });

    test('F-15 — a second open student ID change request is refused, not silently queued', async () => {
      await auth.requestStudentIdChange(userId, '25WU0109999', null, { userId });
      await rejectsWith(auth.requestStudentIdChange(userId, '25WU0108888', null, { userId }),
        'CONFLICT', /already have a Roll Number change request/);
    });

    test('operations approving the request is what actually changes the ID (existing admin.ts path)', async () => {
      await auth.requestStudentIdChange(userId, '25WU0109999', null, { userId });
      const { rows: [row] } = await query(
        `SELECT id FROM notification_requests WHERE user_id=$1 AND kind='STUDENT_ID_CHANGE'`, [userId]);
      await admin.decideRequest(row.id, 'approve', 'verified new ID card', ops());
      const me = await auth.currentUser(userId);
      assert.equal(me!.studentId, '25WU0109999');
    });

    test('files a deletion request', async () => {
      const r = await auth.requestAccountDeletion(userId, 'graduating', { userId });
      assert.deepEqual(r, { requested: true });
      const mine = await auth.myPendingRequests(userId);
      assert.equal(mine.some(x => x.kind === 'ACCOUNT_DELETION'), true);
    });

    test('F-15 — a second open deletion request is refused', async () => {
      await auth.requestAccountDeletion(userId, null, { userId });
      await rejectsWith(auth.requestAccountDeletion(userId, null, { userId }),
        'CONFLICT', /already filed/);
    });

    test('a student ID change and a deletion request can both be open at once — different kinds', async () => {
      await auth.requestStudentIdChange(userId, '25WU0109999', null, { userId });
      await auth.requestAccountDeletion(userId, null, { userId });
      const mine = await auth.myPendingRequests(userId);
      assert.equal(mine.length, 2);
    });

    test('myPendingRequests never returns another student\'s request', async () => {
      const other = (await auth.signUp({ ...STUDENT, email: 'diya@woxsen.edu.in', studentId: '25WU0101111' }, {})).id;
      await auth.requestAccountDeletion(userId, null, { userId });
      const mineForOther = await auth.myPendingRequests(other);
      assert.equal(mineForOther.length, 0);
    });
  });
});

/* ---------------------------------------------------------------- fixtures */

async function seedGuestHeldSeat(guestToken: string): Promise<string> {
  return tx(async (c) => {
    const { rows: [r] } = await c.query(
      `INSERT INTO routes (code,origin,destination,duration_min)
       VALUES ('WX-MYP','Woxsen','Miyapur Metro',75)
       ON CONFLICT (code) DO UPDATE SET origin=EXCLUDED.origin RETURNING id`);
    const { rows: [v] } = await c.query(
      `INSERT INTO vehicles (name,registration,row_count) VALUES ('DLT-01','TS07 AA 1111',11)
       RETURNING id`);
    const { rows: [t] } = await c.query(
      `INSERT INTO trips (route_id,vehicle_id,departure_at,price,status)
       VALUES ($1,$2, now() + interval '2 days', 259,'DRAFT') RETURNING id`, [r.id, v.id]);
    await c.query('SELECT materialise_trip_seats($1)', [t.id]);
    await c.query("UPDATE trips SET status='OPEN' WHERE id=$1", [t.id]);
    const { rows: [s] } = await c.query(
      `UPDATE trip_seats SET status='HELD', hold_guest_token=$1,
              hold_expires_at = now() + interval '10 minutes'
        WHERE trip_id=$2 AND seat_number='2B' RETURNING id`, [guestToken, t.id]);
    return s.id;
  });
}
