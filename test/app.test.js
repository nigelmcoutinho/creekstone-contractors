import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, normalizeContractor } from '../lib/store.js';
import { createApp } from '../server.js';

const DB = process.env.TEST_DATABASE_URL;
const opts = { skip: DB ? false : 'set TEST_DATABASE_URL to a throwaway Postgres database to run this' };
const cleanup = [];
after(() => Promise.all(cleanup.map((f) => f())));

async function freshStore() {
  const s = await openStore(DB);
  cleanup.push(() => s.close());
  await s.pool.query('TRUNCATE contractors, users RESTART IDENTITY CASCADE');
  return s;
}

async function serve(store, env) {
  const server = createApp({ store, env }).listen(0);
  cleanup.push(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = {};
  const call = async (path, { method = 'GET', body, as = 'a' } = {}) => {
    const res = await fetch(base + path, {
      method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), cookie: jar[as] || '' },
      body: body ? JSON.stringify(body) : undefined
    });
    const set = res.headers.getSetCookie();
    if (set.length) {
      const cur = Object.fromEntries((jar[as] || '').split('; ').filter(Boolean).map((p) => p.split('=')));
      for (const c of set) { const [kv] = c.split(';'); const [k, v] = kv.split('='); cur[k] = v; }
      jar[as] = Object.entries(cur).map(([k, v]) => `${k}=${v}`).join('; ');
    }
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return call;
}

test('contractor input is cleaned and validated', () => {
  const c = normalizeContractor({ name: '  Sam   Ortiz ', skills: ['painter', 'Painter', ' solar  panels '], website: 'example.com', email: 'A@B.CO' });
  assert.equal(c.name, 'Sam Ortiz');
  assert.deepEqual(c.skills, ['Painter', 'Solar panels']);
  assert.equal(c.website, 'https://example.com/');
  assert.equal(c.email, 'a@b.co');
  assert.throws(() => normalizeContractor({ skills: ['Painter'] }), /name/);
  assert.throws(() => normalizeContractor({ name: 'x', skills: [] }), /skill/);
  assert.throws(() => normalizeContractor({ name: 'x', skills: ['Roofer'], email: 'nope' }), /email/);
  assert.throws(() => normalizeContractor({ name: 'x', skills: ['Roofer'], website: 'javascript:alert(1)' }), /website/);
});

test('ratings: one per neighbour, averages, skills in use', opts, async () => {
  const s = await freshStore();
  const a = await s.addContractor({ name: 'Ortiz Painting', skills: ['Painter'] });
  const b = await s.addContractor({ name: 'Ridgeline', skills: ['Roofer', 'Gutters'] });
  await s.rate(a.id, 'v1', { stars: 5 });
  await s.rate(a.id, 'v2', { stars: 4, comment: 'ok', reviewer: 'Priya' });
  await s.rate(a.id, 'v1', { stars: 3 }); // replaces v1's earlier rating
  const mine = await s.getContractor(a.id, 'v1');
  assert.equal(mine.rating_count, 2);
  assert.equal(mine.avg_rating, 3.5);
  assert.equal(mine.mine.stars, 3);
  await assert.rejects(s.rate(a.id, 'v3', { stars: 6 }), /1 and 5/);
  await assert.rejects(s.rate(9999, 'v3', { stars: 4 }), /no longer listed/);
  assert.deepEqual((await s.skillsInUse()).map((x) => [x.skill, x.n]), [['Gutters', 1], ['Painter', 1], ['Roofer', 1]]);
  await s.deleteContractor(b.id);
  assert.equal((await s.listContractors()).length, 1);
  assert.equal((await s.removeMyRating(a.id, 'v1')).rating_count, 1);
});

test('admin routes need the admin passcode', opts, async () => {
  const call = await serve(await freshStore(), { ADMIN_PASSCODE: 'secret1', SESSION_SECRET: 'x' });
  assert.equal((await call('/api/admin/contractors', { method: 'POST', body: { name: 'X', skills: ['Roofer'] } })).status, 401);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { passcode: 'wrong' } })).status, 401);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { passcode: 'secret1' } })).status, 200);
  const added = await call('/api/admin/contractors', { method: 'POST', body: { name: 'Handy Hank', skills: ['Handyman'] } });
  assert.equal(added.status, 200);
  assert.equal((await call('/api/admin/contractors', { method: 'POST', body: { name: '', skills: [] } })).status, 400);

  // A neighbour (different browser) must log in, then can see and rate, but not edit.
  assert.equal((await call('/api/contractors', { as: 'n' })).status, 401);
  assert.equal((await call('/api/signup', { as: 'n', method: 'POST', body: { username: 'priya', password: 'longenough' } })).status, 200);
  const list = await call('/api/contractors', { as: 'n' });
  assert.equal(list.body.contractors[0].name, 'Handy Hank');
  const rated = await call(`/api/contractors/${added.body.id}/rating`, { as: 'n', method: 'PUT', body: { stars: 4, comment: 'Great' } });
  assert.equal(rated.body.mine.stars, 4);
  assert.equal((await call(`/api/admin/contractors/${added.body.id}`, { as: 'n', method: 'DELETE' })).status, 401);
  const reviews = await call(`/api/contractors/${added.body.id}/reviews`, { as: 'n' });
  assert.equal(reviews.body[0].comment, 'Great');
  assert.equal(reviews.body[0].voter, undefined, 'voter ids are never shown');
  assert.equal((await call(`/api/admin/reviews/${reviews.body[0].id}`, { method: 'DELETE' })).status, 200);

  // Admin sees accounts, can reset a password, and deleting an account removes its ratings.
  await call(`/api/contractors/${added.body.id}/rating`, { as: 'n', method: 'PUT', body: { stars: 2 } });
  assert.equal((await call('/api/admin/users', { as: 'n' })).status, 401);
  const users = await call('/api/admin/users');
  assert.deepEqual(users.body.map((u) => [u.username, u.rating_count]), [['priya', 1]]);
  assert.equal(users.body[0].password_hash, undefined, 'password hashes are never sent');
  assert.equal((await call(`/api/admin/users/${users.body[0].id}/password`, { method: 'POST', body: { password: 'reset-pass-1' } })).status, 200);
  assert.equal((await call('/api/contractors', { as: 'n' })).status, 401, 'a reset signs the user out everywhere');
  assert.equal((await call('/api/login', { as: 'n', method: 'POST', body: { username: 'priya', password: 'reset-pass-1' } })).status, 200);
  assert.equal((await call(`/api/admin/users/${users.body[0].id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call('/api/contractors')).body.contractors[0].rating_count, 0);
  assert.equal((await call('/api/contractors', { as: 'n' })).status, 401);
});

test('accounts: sign up, log in, log out, change password', opts, async () => {
  const store = await freshStore();
  const c = await store.addContractor({ name: 'Ridgeline Roofing', skills: ['Roofer'] });
  const call = await serve(store, {});
  let s = await call('/api/session');
  assert.equal(s.body.user, null);
  assert.equal(s.body.needsCode, false);

  // Validation
  assert.equal((await call('/api/signup', { method: 'POST', body: { username: 'a b', password: 'longenough' } })).status, 400);
  assert.equal((await call('/api/signup', { method: 'POST', body: { username: 'sam', password: 'short' } })).status, 400);
  assert.equal((await call('/api/signup', { method: 'POST', body: { username: 'sam', password: 'longenough', confirm: 'different' } })).status, 400);

  const up = await call('/api/signup', { method: 'POST', body: { username: 'Sam.Ortiz', password: 'longenough', display_name: 'Sam, Creek Hollow Ct' } });
  assert.equal(up.status, 200);
  assert.equal(up.body.user.username, 'sam.ortiz');
  s = await call('/api/session');
  assert.equal(s.body.user.display_name, 'Sam, Creek Hollow Ct');
  const { rows } = await store.pool.query('SELECT password_hash FROM users');
  assert.match(rows[0].password_hash, /^scrypt\$/);
  assert.ok(!rows[0].password_hash.includes('longenough'));

  // Usernames are unique, ignoring case.
  assert.equal((await call('/api/signup', { as: 'b', method: 'POST', body: { username: 'SAM.ORTIZ', password: 'longenough' } })).status, 409);

  await call(`/api/contractors/${c.id}/rating`, { method: 'PUT', body: { stars: 5 } });
  assert.equal((await call('/api/logout', { method: 'POST' })).status, 200);
  assert.equal((await call('/api/contractors')).status, 401);

  assert.equal((await call('/api/login', { as: 'b', method: 'POST', body: { username: 'sam.ortiz', password: 'wrongpass' } })).status, 401);
  assert.equal((await call('/api/login', { as: 'b', method: 'POST', body: { username: 'nobody', password: 'longenough' } })).status, 401);
  assert.equal((await call('/api/login', { as: 'b', method: 'POST', body: { username: 'Sam.Ortiz', password: 'longenough' } })).status, 200);
  // The rating follows the account to another device.
  assert.equal((await call('/api/contractors', { as: 'b' })).body.contractors[0].mine.stars, 5);

  assert.equal((await call('/api/account/password', { as: 'b', method: 'POST', body: { current: 'nope', password: 'newpassword' } })).status, 401);
  assert.equal((await call('/api/account/password', { as: 'b', method: 'POST', body: { current: 'longenough', password: 'newpassword' } })).status, 200);
  assert.equal((await call('/api/login', { as: 'c', method: 'POST', body: { username: 'sam.ortiz', password: 'newpassword' } })).status, 200);
  assert.equal((await call('/api/account', { as: 'c', method: 'PUT', body: { display_name: 'Sam O.' } })).body.user.display_name, 'Sam O.');
});

test('a forged or expired session cookie is not accepted', opts, async () => {
  const store = await freshStore();
  const user = await store.createUser({ username: 'lee', password: 'longenough' });
  const token = await store.createSession(user.id);
  assert.equal((await store.userForSession(token)).username, 'lee');
  assert.equal(await store.userForSession('f'.repeat(64)), null);
  assert.equal(await store.userForSession("x' OR 1=1 --"), null);
  await store.pool.query("UPDATE sessions SET expires_at = now() - interval '1 minute'");
  assert.equal(await store.userForSession(token), null);
});

test('neighbourhood code is needed to sign up when set; admin can be off', opts, async () => {
  const call = await serve(await freshStore(), { NEIGHBOR_PASSCODE: 'creek' });
  assert.equal((await call('/api/session')).body.needsCode, true);
  assert.equal((await call('/api/contractors')).status, 401);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { passcode: '' } })).status, 503);
  assert.equal((await call('/api/signup', { method: 'POST', body: { username: 'jo', password: 'longenough', code: 'wrong' } })).status, 401);
  assert.equal((await call('/api/signup', { method: 'POST', body: { username: 'jo1', password: 'longenough', code: 'creek' } })).status, 200);
  assert.equal((await call('/api/contractors')).status, 200);
});

test('neighbour sign-ups and wrong logins never lock out the admin', opts, async () => {
  const call = await serve(await freshStore(), { ADMIN_PASSCODE: 'secret1' });
  for (let i = 0; i < 12; i++) await call('/api/login', { method: 'POST', body: { username: 'x', password: 'wrongpass' } });
  for (let i = 0; i < 6; i++) await call('/api/signup', { method: 'POST', body: { username: `n${i}xx`, password: 'longenough' } });
  assert.equal((await call('/api/login', { method: 'POST', body: { username: 'x', password: 'wrongpass' } })).status, 429);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { passcode: 'secret1' } })).status, 200);
});
