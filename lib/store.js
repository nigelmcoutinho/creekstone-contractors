// Postgres storage (a free Neon database in production) plus the rules for contractors and ratings.
import pg from 'pg';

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

  return {
    pool, listContractors, getContractor, addContractor, updateContractor, deleteContractor,
    rate, removeMyRating, listReviews, deleteReview, skillsInUse,
    close: () => pool.end()
  };
}
