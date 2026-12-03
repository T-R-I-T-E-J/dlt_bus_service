#!/usr/bin/env node
// Operator-only: create a boarding-staff account directly, for a shared door
// login such as boarding1@dltservices.tech that has no mailbox, or give one a
// new password. No HTTP endpoint. The operator running this on the server
// vouches for the address, so it is marked verified. A random password is
// generated and printed ONCE on this terminal; it is never stored in plain
// text or logged. Each account's scans and manual boardings are recorded under
// its own name in the audit log.
//
//   node scripts/create-boarding-staff.mjs EMAIL "Display name" PHONE "reason (10+ chars)"
//   node scripts/create-boarding-staff.mjs --reset EMAIL "reason (10+ chars)"
//
// --reset works only on an existing boarding-staff account. It replaces the
// password, signs the account out everywhere and lifts a sign-in lockout.
import pg from 'pg';
import argon2 from 'argon2';
import { randomInt } from 'node:crypto';

/* Same argon2id settings as src/domain/auth.ts; sign-in rehashes if they change. */
const ARGON2 = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
/* Typed by door staff on a phone: lowercase only (no shift, no autocapital
 * surprises), no look-alikes (0/o, 1/l/i), in four groups of four joined by
 * hyphens, like k7mq-x4tp-9vbn-r2hw. The hyphens are part of the password.
 * 31 symbols x 16 characters is about 79 bits. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const group = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
const password = () => [group(), group(), group(), group()].join('-');

const args = process.argv.slice(2);
const reset = args[0] === '--reset';
const [emailRaw, nameRaw, phoneRaw, reasonRaw] = reset ? [args[1], '', '', args[2]] : args;
const email = (emailRaw || '').trim().toLowerCase();
const name = (nameRaw || '').trim();
const phone = (phoneRaw || '').replace(/[\s-]/g, '').replace(/^(\+91|91)(?=[6-9]\d{9}$)/, '');
const reason = (reasonRaw || '').trim();
const usage = 'Usage:\n'
  + '  node scripts/create-boarding-staff.mjs EMAIL "Display name" PHONE "reason of at least 10 characters"\n'
  + '  node scripts/create-boarding-staff.mjs --reset EMAIL "reason of at least 10 characters"';

try {
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) throw new Error('A valid email is required.\n' + usage);
  if (!reset && name.length < 3) throw new Error('A display name of at least 3 characters is required.\n' + usage);
  if (!reset && !/^[6-9]\d{9}$/.test(phone)) throw new Error('A 10-digit Indian mobile number is required.\n' + usage);
  if (reason.length < 10) throw new Error('A reason of at least 10 characters is required.\n' + usage);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
} catch (e) { console.error(e.message); process.exit(1); }

const secret = password();
const hash = await argon2.hash(secret, ARGON2);
/* Never print a password that would not sign in. */
if (!(await argon2.verify(hash, secret))) { console.error('Password check failed. Nothing was changed.'); process.exit(1); }

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await c.connect(); await c.query('BEGIN');
  let label;
  if (reset) {
    const { rows: [u] } = await c.query('SELECT id, name, role FROM users WHERE email=$1 FOR UPDATE', [email]);
    if (!u) throw new Error(`No account for ${email}. Nothing was changed.`);
    if (u.role !== 'BOARDING_STAFF')
      throw new Error(`${email} is not a boarding-staff account. Nothing was changed.`);
    await c.query(`INSERT INTO user_credentials (user_id, password_hash, kdf) VALUES ($1,$2,'argon2id')
      ON CONFLICT (user_id) DO UPDATE SET password_hash=EXCLUDED.password_hash, kdf=EXCLUDED.kdf, updated_at=now()`, [u.id, hash]);
    await c.query("UPDATE users SET status='ACTIVE', email_verified_at=COALESCE(email_verified_at, now()) WHERE id=$1", [u.id]);
    await c.query('SELECT revoke_user_sessions($1,$2)', [u.id, 'password reset by VPS operator']);
    await c.query('SELECT clear_login_failures($1)', [`email:${email}`]);
    await c.query(`INSERT INTO audit_logs(actor_name,action,entity_type,entity_id,before_value,after_value,reason)
      VALUES('VPS operator','admin.staff_password_reset','user',$1,NULL,NULL,$2)`, [u.id, reason]);
    label = `New password set for ${u.name} <${email}>. Old sessions signed out. Audit recorded.`;
  } else {
    if (!(await c.query("SELECT 1 FROM users WHERE role='SUPER_ADMIN' AND status='ACTIVE' LIMIT 1")).rowCount)
      throw new Error('Bootstrap the initial Super Admin before creating boarding staff.');
    if ((await c.query('SELECT 1 FROM users WHERE email=$1', [email])).rowCount)
      throw new Error(`An account for ${email} already exists. Nothing was changed. To give it a new password, use --reset.`);
    const { rows: [u] } = await c.query(
      `INSERT INTO users (email, name, phone, role, status, email_verified_at)
       VALUES ($1,$2,$3,'BOARDING_STAFF','ACTIVE',now()) RETURNING id`, [email, name, phone]);
    await c.query('INSERT INTO user_credentials (user_id, password_hash, kdf) VALUES ($1,$2,$3)', [u.id, hash, 'argon2id']);
    await c.query(`INSERT INTO audit_logs(actor_name,action,entity_type,entity_id,before_value,after_value,reason)
      VALUES('VPS operator','admin.staff_created','user',$1,NULL,'BOARDING_STAFF',$2)`, [u.id, reason]);
    label = `Boarding staff account created: ${name} <${email}>. Audit recorded.`;
  }
  await c.query('COMMIT');
  console.log(label);
  console.log('Password (shown once, copy it now; all lowercase, hyphens included):');
  console.log('');
  console.log(`    ${secret}`);
  console.log('');
  console.log(`Sign in at https://dltservices.tech/account with ${email} and this password.`);
  if (!reset) console.log('Next: in Operations > Trips, assign this account to its trips. It can change its password under Account.');
} catch (e) {
  await c.query('ROLLBACK').catch(() => {}); console.error(e.message); process.exitCode = 1;
} finally { await c.end(); }
