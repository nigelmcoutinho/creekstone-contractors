// Password hashing and the rules for usernames and passwords. Uses Node's built-in scrypt, so no extra packages.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { userError } from './store.js';

const scrypt = promisify(crypto.scrypt);
const KEYLEN = 64;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password), salt, KEYLEN);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [kind, saltHex, keyHex] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = await scrypt(String(password), Buffer.from(saltHex, 'hex'), KEYLEN);
  const want = Buffer.from(keyHex, 'hex');
  return want.length === key.length && crypto.timingSafeEqual(want, key);
}

/** Usernames: 3 to 30 letters, numbers, dots, dashes or underscores. Not case sensitive. */
export function cleanUsername(v) {
  const u = String(v ?? '').trim().toLowerCase();
  if (!u) throw userError('Please choose a username.');
  if (!/^[a-z0-9._-]{3,30}$/.test(u)) throw userError('Usernames are 3 to 30 letters or numbers (dots, dashes and underscores are fine too), with no spaces.');
  return u;
}

export function cleanEmail(v, required = false) {
  const e = String(v ?? '').trim().toLowerCase().slice(0, 120);
  if (!e) { if (required) throw userError('Please enter your email address. It\'s only used to reset your password.'); return ''; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw userError(`"${e}" does not look like an email address.`);
  return e;
}

export function checkPassword(v) {
  const p = String(v ?? '');
  if (p.length < 8) throw userError('Passwords need at least 8 characters.');
  if (p.length > 200) throw userError('That password is too long.');
  return p;
}

/** Session tokens go to the browser; only their SHA-256 is stored, so a database leak can't be replayed. */
export const newToken = () => crypto.randomBytes(32).toString('hex');
export const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
