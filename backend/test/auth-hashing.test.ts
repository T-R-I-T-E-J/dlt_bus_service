/* Password hashing is deliberately expensive (Argon2id). Anything an attacker
 * can trigger anonymously must be refused BEFORE that work, and a reset code
 * must stay single-use even when two requests race. */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import argon2 from 'argon2';
import { pool, query, close } from '../src/db/index.ts';
import * as auth from '../src/domain/auth.ts';
import { resetTables } from './_reset.ts';

after(close);
beforeEach(async () => { await resetTables(pool, 'users, audit_logs'); });

const input = { name: 'Hash Student', email: 'hash-student@example.invalid', password: 'hash-test-password', phone: '9876543210', course: 'BCA', studyYear: 1, consent: true, adult: true };

test('a duplicate sign-up is refused without hashing the password', async t => {
  await auth.signUp(input, { ip: '198.51.100.81' });
  const hashing = t.mock.method(argon2, 'hash', async () => { throw new Error('duplicate sign-up reached the KDF'); });
  await assert.rejects(auth.signUp({ ...input, email: 'HASH-student@example.invalid' }, { ip: '198.51.100.81' }),
    (e: any) => e.code === 'CONFLICT');
  assert.equal(hashing.mock.callCount(), 0);
});

test('a sign-up reusing a student ID is refused without hashing the password', async t => {
  await auth.signUp({ ...input, studentId: '25WU0102017' }, { ip: '198.51.100.82' });
  const hashing = t.mock.method(argon2, 'hash', async () => { throw new Error('duplicate student ID reached the KDF'); });
  await assert.rejects(auth.signUp({ ...input, email: 'other-hash@example.invalid', studentId: '25wu0102017' }, { ip: '198.51.100.82' }),
    (e: any) => e.code === 'CONFLICT');
  assert.equal(hashing.mock.callCount(), 0);
});

test('two simultaneous resets with one code: exactly one succeeds, the code cannot be reused', async () => {
  const user = await auth.signUp(input, { ip: '198.51.100.83' });
  const code = randomBytes(8).toString('hex').toUpperCase();
  await query(`INSERT INTO password_resets (user_id, code_hash, expires_at) VALUES ($1,$2, now() + interval '15 minutes')`,
    [user.id, createHash('sha256').update(code).digest('hex')]);

  const results = await Promise.allSettled([
    auth.resetPassword(code, 'first-new-password'),
    auth.resetPassword(code, 'second-new-password'),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const refused = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal(refused.reason.code, 'INVALID');

  const { rows: [cred] } = await query('SELECT password_hash FROM user_credentials WHERE user_id=$1', [user.id]);
  const firstWon = await argon2.verify(cred.password_hash, 'first-new-password');
  const secondWon = await argon2.verify(cred.password_hash, 'second-new-password');
  assert.equal(Number(firstWon) + Number(secondWon), 1, 'exactly one new password is in force');
  await assert.rejects(auth.resetPassword(code, 'third-new-password'), (e: any) => e.code === 'INVALID');
});
