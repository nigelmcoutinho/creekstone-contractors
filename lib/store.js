// Postgres storage (a free Neon database in production) plus the rules for contractors and ratings.
import pg from 'pg';
import { hashPassword, verifyPassword, cleanUsername, checkPassword, cleanEmail, newToken, tokenHash } from './auth.js';

export const DEFAULT_SKILLS = [
  'Appliance repair', 'Carpentry', 'Cleaning', 'Concrete & masonry', 'Drywall', 'Electrician', 'Fencing',
  'Flooring', 'Garage doors', 'Gutters', 'Handyman', 'HVAC', 'Landscaping', 'Lawn care', 'Painter',
  'Pest control', 'Plumber', 'Pool & spa', 'Pressure washing', 'Roofer', 'Tree service', 'Windows & doors'
];

const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanText = (v, max) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);

export function userError(message, status = 400) {
  const e = new Error(message);
  e.status = status; e.expose = true;
  return e;
}

function cleanSkills(list) {
  const arr = Array.isArray(list) ? list : String(list ?? '').split(',');
  const seen = new Map();
  for (const raw of arr) {
    const s = clean(raw, 40);
    if (!s) continue;
    // Reuse the standard spelling ("painter" -> "Painter") so the filter stays tidy.
    const std = DEFAULT_SKILLS.find((d) => d.toLowerCase() === s.toLowerCase());
    const key = s.toLowerCase();
    if (!seen.has(key)) seen.set(key, std || s.charAt(0).toUpperCase() + s.slice(1));
  }
  return [...seen.values()].slice(0, 12);
}

function cleanUrl(v) {
  let u = clean(v, 300);
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try {
    const p = new URL(u);
    if (!/^https?:$/.test(p.protocol) || !p.hostname.includes('.')) throw new Error();
    return p.toString();
  } catch { throw userError(`"${v}" does not look like a website address.`); }
}

export function normalizeContractor(input = {}) {
  const name = clean(input.name, 100);
  if (!name) throw userError('Please enter the contractor\'s name.');
  const skills = cleanSkills(input.skills);
  if (!skills.length) throw userError('Pick at least one skill.');
  const email = clean(input.email, 120).toLowerCase();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw userError(`"${email}" does not look like an email address.`);
  return {
    name,
    company: clean(input.company, 100),
    skills,
    phone: clean(input.phone, 40),
    email,
    website: cleanUrl(input.website),
    notes: cleanText(input.notes, 1000),
    recommended_by: clean(input.recommended_by, 80)
  };
}

// Checked against when a username doesn't exist, so a failed login takes as long as a real one. Nothing matches it.
const DUMMY_HASH = 'scrypt$00000000000000000000000000000000$' + '0'.repeat(128);

export async function openStore(connectionString) {
  if (!connectionString) throw new Error('DATABASE_URL is not set. See the README, step 1.');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(connectionString);
  const pool = new pg.Pool({
    connectionString,
    max: 3,
    idleTimeoutMillis: 30_000,
    ssl: local || /sslmode=disable/.test(connectionString) ? false : { rejectUnauthorized: false }
  });
  pool.on('error', (e) => console.error('[db]', e.message));

  await pool.query(`
    CREATE TABLE IF NOT EXISTS contractors (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      skills TEXT[] NOT NULL DEFAULT '{}',
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      website TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      recommended_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS ratings (
      id SERIAL PRIMARY KEY,
      contractor_id INTEGER NOT NULL REFERENCES contractors(id) ON DELETE CASCADE,
      voter TEXT NOT NULL,
      stars SMALLINT NOT NULL CHECK (stars BETWEEN 1 AND 5),
      comment TEXT NOT NULL DEFAULT '',
      reviewer TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (contractor_id, voter)
    );
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_login_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (lower(email)) WHERE email <> '';
    CREATE TABLE IF NOT EXISTS password_resets (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    );
  `);

  const LIST_SQL = `
    SELECT c.*, COALESCE(r.avg, 0)::float AS avg_rating, COALESCE(r.n, 0)::int AS rating_count,
           mine.stars AS my_stars, mine.comment AS my_comment, mine.reviewer AS my_reviewer
    FROM contractors c
    LEFT JOIN (SELECT contractor_id, AVG(stars) AS avg, COUNT(*) AS n FROM ratings GROUP BY contractor_id) r
      ON r.contractor_id = c.id
    LEFT JOIN ratings mine ON mine.contractor_id = c.id AND mine.voter = $1`;

  const shape = (row) => ({
    id: row.id, name: row.name, company: row.company, skills: row.skills, phone: row.phone, email: row.email,
    website: row.website, notes: row.notes, recommended_by: row.recommended_by, created_at: row.created_at,
    avg_rating: Math.round(row.avg_rating * 10) / 10, rating_count: row.rating_count,
    mine: row.my_stars ? { stars: row.my_stars, comment: row.my_comment, reviewer: row.my_reviewer } : null
  });

  async function listContractors(voter = '') {
    const { rows } = await pool.query(`${LIST_SQL} ORDER BY lower(c.name)`, [voter]);
    return rows.map(shape);
  }

  async function getContractor(id, voter = '') {
    const { rows } = await pool.query(`${LIST_SQL} WHERE c.id = $2`, [voter, toId(id)]);
    if (!rows[0]) throw userError('That contractor is no longer listed.', 404);
    return shape(rows[0]);
  }

  function toId(id) {
    const n = Number(id);
    if (!Number.isInteger(n) || n < 1 || n > 2_147_483_647) throw userError('That contractor is no longer listed.', 404);
    return n;
  }

  async function addContractor(input) {
    const c = normalizeContractor(input);
    const { rows } = await pool.query(
      `INSERT INTO contractors (name, company, skills, phone, email, website, notes, recommended_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [c.name, c.company, c.skills, c.phone, c.email, c.website, c.notes, c.recommended_by]);
    return getContractor(rows[0].id);
  }

  async function updateContractor(id, input) {
    const c = normalizeContractor(input);
    const { rowCount } = await pool.query(
      `UPDATE contractors SET name=$2, company=$3, skills=$4, phone=$5, email=$6, website=$7, notes=$8, recommended_by=$9
       WHERE id=$1`,
      [toId(id), c.name, c.company, c.skills, c.phone, c.email, c.website, c.notes, c.recommended_by]);
    if (!rowCount) throw userError('That contractor is no longer listed.', 404);
    return getContractor(id);
  }

  async function deleteContractor(id) {
    await pool.query('DELETE FROM contractors WHERE id = $1', [toId(id)]);
    return { ok: true };
  }

  /** One rating per neighbour (browser) per contractor; rating again replaces the earlier one. */
  async function rate(id, voter, input = {}) {
    if (!voter) throw userError('Please allow cookies to rate contractors.');
    const stars = Number(input.stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw userError('Pick between 1 and 5 stars.');
    const cid = toId(id);
    const exists = await pool.query('SELECT 1 FROM contractors WHERE id = $1', [cid]);
    if (!exists.rowCount) throw userError('That contractor is no longer listed.', 404);
    await pool.query(
      `INSERT INTO ratings (contractor_id, voter, stars, comment, reviewer) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (contractor_id, voter) DO UPDATE
       SET stars = EXCLUDED.stars, comment = EXCLUDED.comment, reviewer = EXCLUDED.reviewer, updated_at = now()`,
      [cid, voter, stars, cleanText(input.comment, 1000), clean(input.reviewer, 60)]);
    return getContractor(cid, voter);
  }

  async function removeMyRating(id, voter) {
    await pool.query('DELETE FROM ratings WHERE contractor_id = $1 AND voter = $2', [toId(id), voter]);
    return getContractor(id, voter);
  }

  async function listReviews(id) {
    const { rows } = await pool.query(
      `SELECT id, stars, comment, reviewer, updated_at FROM ratings WHERE contractor_id = $1
       ORDER BY updated_at DESC LIMIT 200`, [toId(id)]);
    return rows;
  }

  async function deleteReview(reviewId) {
    await pool.query('DELETE FROM ratings WHERE id = $1', [toId(reviewId)]);
    return { ok: true };
  }

  async function skillsInUse() {
    const { rows } = await pool.query(
      'SELECT s AS skill, COUNT(*)::int AS n FROM contractors, unnest(skills) s GROUP BY s ORDER BY lower(s)');
    return rows;
  }

  // ---------- Users and sessions ----------

  const userShape = (r) => r && ({ id: r.id, username: r.username, display_name: r.display_name, email: r.email, created_at: r.created_at, last_login_at: r.last_login_at });

  const dupe = (e) => {
    if (e.code !== '23505') return e;
    return /email/.test(e.constraint || '')
      ? userError('That email address is already used by another account.', 409)
      : userError('That username is taken. Try another one.', 409);
  };

  async function createUser({ username, password, display_name, email }, { requireEmail = false } = {}) {
    const u = cleanUsername(username);
    const mail = cleanEmail(email, requireEmail);
    const hash = await hashPassword(checkPassword(password));
    try {
      const { rows } = await pool.query(
        'INSERT INTO users (username, display_name, password_hash, email) VALUES ($1,$2,$3,$4) RETURNING *',
        [u, clean(display_name, 60), hash, mail]);
      return userShape(rows[0]);
    } catch (e) { throw dupe(e); }
  }

  /** Returns the user when the username and password match, otherwise null. */
  async function checkLogin(username, password) {
    const u = String(username ?? '').trim().toLowerCase();
    const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [u]);
    // Hash even when the user doesn't exist, so response time doesn't reveal which usernames are taken.
    const ok = await verifyPassword(password, rows[0]?.password_hash || DUMMY_HASH);
    if (!rows[0] || !ok) return null;
    await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [rows[0].id]);
    return userShape(rows[0]);
  }

  async function changePassword(userId, current, next) {
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    if (!rows[0] || !(await verifyPassword(current, rows[0].password_hash))) throw userError('Your current password is not right.', 401);
    await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await hashPassword(checkPassword(next))]);
    return { ok: true };
  }

  async function setPassword(userId, next) {
    const { rowCount } = await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [toId(userId), await hashPassword(checkPassword(next))]);
    if (!rowCount) throw userError('That user no longer exists.', 404);
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [toId(userId)]);
    return { ok: true };
  }

  async function updateProfile(userId, input = {}) {
    const { rows: [cur] } = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (!cur) throw userError('login', 401);
    const name = 'display_name' in input ? clean(input.display_name, 60) : cur.display_name;
    const mail = 'email' in input ? cleanEmail(input.email) : cur.email;
    try {
      const { rows } = await pool.query('UPDATE users SET display_name = $2, email = $3 WHERE id = $1 RETURNING *', [userId, name, mail]);
      return userShape(rows[0]);
    } catch (e) { throw dupe(e); }
  }

  // ---------- Password reset by email ----------

  /** Finds the account by username or email. Returns { user, token } or null (no account, no email, or asked too recently). */
  async function startPasswordReset(who, minutes = 60) {
    const w = String(who ?? '').trim().toLowerCase();
    if (!w) throw userError('Type your username or email address.');
    const { rows: [u] } = await pool.query("SELECT * FROM users WHERE username = $1 OR (email <> '' AND lower(email) = $1)", [w]);
    if (!u || !u.email) return null;
    // One email a minute per account, so the form can't be used to flood someone's inbox.
    const recent = await pool.query("SELECT 1 FROM password_resets WHERE user_id = $1 AND created_at > now() - interval '1 minute'", [u.id]);
    if (recent.rowCount) return null;
    await pool.query('DELETE FROM password_resets WHERE expires_at < now() - interval \'1 day\'');
    const token = newToken();
    await pool.query(`INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`,
      [tokenHash(token), u.id, minutes]);
    return { user: userShape(u), token };
  }

  /** Sets a new password from an emailed link. Each link works once, and older links for the account stop working. */
  async function finishPasswordReset(token, password) {
    const bad = () => userError('This reset link has expired or was already used. Ask for a new one.', 400);
    if (!/^[a-f0-9]{64}$/.test(String(token || ''))) throw bad();
    checkPassword(password);
    const { rows: [r] } = await pool.query(
      'UPDATE password_resets SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id',
      [tokenHash(token)]);
    if (!r) throw bad();
    await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [r.user_id, await hashPassword(password)]);
    await pool.query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [r.user_id]);
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [r.user_id]);
    const { rows: [u] } = await pool.query('SELECT * FROM users WHERE id = $1', [r.user_id]);
    return userShape(u);
  }

  async function createSession(userId, days = 30) {
    const token = newToken();
    await pool.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
      [tokenHash(token), userId, days]);
    // Tidy up old sessions now and then instead of running a cron job.
    if (Math.random() < 0.05) await pool.query('DELETE FROM sessions WHERE expires_at < now()');
    return token;
  }

  async function userForSession(token) {
    if (!/^[a-f0-9]{64}$/.test(String(token || ''))) return null;
    const { rows } = await pool.query(
      'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()',
      [tokenHash(token)]);
    return userShape(rows[0]) || null;
  }

  async function deleteSession(token) {
    if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash(token)]);
  }

  async function listUsers() {
    const { rows } = await pool.query(
      `SELECT u.*, (SELECT COUNT(*) FROM ratings r WHERE r.voter = 'user:' || u.id)::int AS rating_count
       FROM users u ORDER BY lower(u.username)`);
    return rows.map((r) => ({ ...userShape(r), rating_count: r.rating_count }));
  }

  async function deleteUser(id) {
    const uid = toId(id);
    await pool.query("DELETE FROM ratings WHERE voter = $1", [`user:${uid}`]);
    await pool.query('DELETE FROM users WHERE id = $1', [uid]);
    return { ok: true };
  }

  /** Ratings made before signing in (tied to the browser) move to the account, unless the account already rated that contractor. */
  async function claimRatings(fromVoter, toVoter) {
    if (!fromVoter || fromVoter === toVoter) return;
    await pool.query(
      `UPDATE ratings SET voter = $2 WHERE voter = $1
       AND contractor_id NOT IN (SELECT contractor_id FROM ratings WHERE voter = $2)`, [fromVoter, toVoter]);
  }

  return {
    createUser, checkLogin, changePassword, setPassword, updateProfile, createSession, userForSession, deleteSession,
    listUsers, deleteUser, claimRatings, startPasswordReset, finishPasswordReset,
    pool, listContractors, getContractor, addContractor, updateContractor, deleteContractor,
    rate, removeMyRating, listReviews, deleteReview, skillsInUse,
    close: () => pool.end()
  };
}
