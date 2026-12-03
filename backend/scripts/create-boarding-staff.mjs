#!/usr/bin/env node
// Operator-only: create a boarding-staff account directly, for a shared door
// login such as boarding1@dltservices.tech that has no mailbox. No HTTP
// endpoint. The operator running this on the server vouches for the address,
// so it is marked verified. A random password is generated and printed ONCE
// on this terminal; it is never stored in plain text or logged. Each account's
// scans and manual boardings are recorded under its own name in the audit log.
//
//   node scripts/create-boarding-staff.mjs EMAIL "Display name" PHONE "reason (10+ chars)"
import pg from 'pg';
import argon2 from 'argon2';
import { randomInt } from 'node:crypto';

/* Same argon2id settings as src/domain/auth.ts; sign-in rehashes if they change. */
const ARGON2 = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
/* No 0/O, 1/l/I: easy to read off a screen and type on a phone. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
const password = () => Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

const [emailRaw, nameRaw, phoneRaw, reasonRaw] = process.argv.slice(2);
const email = (emailRaw || '').trim().toLowerCase();
const name = (nameRaw || '').trim();
const phone = (phoneRaw || '').replace(/[\s-]/g, '').replace(/^(\+91|91)(?=[6-9]\d{9}$)/, '');
const reason = (reasonRaw || '').trim();
const usage = 'Usage: node scripts/create-boarding-staff.mjs EMAIL "Display name" PHONE "reason of at least 10 characters"';

try {
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) throw new Error('A valid email is required.\n' + usage);
  if (name.length < 3) throw new Error('A display name of at least 3 characters is required.\n' + usage);
  if (!/^[6-9]\d{9}$/.test(phone)) throw new Error('A 10-digit Indian mobile number is required.\n' + usage);
  if (reason.length < 10) throw new Error('A reason of at least 10 characters is required.\n' + usage);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
} catch (e) { console.error(e.message); process.exit(1); }

const secret = password();
const hash = await argon2.hash(secret, ARGON2);
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await c.connect(); await c.query('BEGIN');
  if (!(await c.query("SELECT 1 FROM users WHERE role='SUPER_ADMIN' AND status='ACTIVE' LIMIT 1")).rowCount)
    throw new Error('Bootstrap the initial Super Admin before creating boarding staff.');
  if ((await c.query('SELECT 1 FROM users WHERE email=$1', [email])).rowCount)
    throw new Error(`An account for ${email} already exists. Nothing was changed.`);
  const { rows: [u] } = await c.query(
    `INSERT INTO users (email, name, phone, role, status, email_verified_at)
     VALUES ($1,$2,$3,'BOARDING_STAFF','ACTIVE',now()) RETURNING id`, [email, name, phone]);
  await c.query('INSERT INTO user_credentials (user_id, password_hash, kdf) VALUES ($1,$2,$3)', [u.id, hash, 'argon2id']);
  await c.query(`INSERT INTO audit_logs(actor_name,action,entity_type,entity_id,before_value,after_value,reason)
    VALUES('VPS operator','admin.staff_created','user',$1,NULL,'BOARDING_STAFF',$2)`, [u.id, reason]);
  await c.query('COMMIT');
  console.log(`Boarding staff account created: ${name} <${email}>. Audit recorded.`);
  console.log(`Password (shown once, copy it now): ${secret}`);
  console.log('Next: in Operations > Trips, assign this account to its trips. It can change its password under Account.');
} catch (e) {
  await c.query('ROLLBACK').catch(() => {}); console.error(e.message); process.exitCode = 1;
} finally { await c.end(); }
