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

async function serve(store, env, fetchImpl) {
  const server = createApp({ store, env, fetchImpl }).listen(0);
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
  assert.equal((await call('/api/signup', { as: 'n', method: 'POST', body: { username: 'priya', password: 'longenough', email: 'priya@example.com' } })).status, 200);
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

  const up = await call('/api/signup', { method: 'POST', body: { username: 'Sam.Ortiz', password: 'longenough', display_name: 'Sam, Creek Hollow Ct', email: 'sam@example.com' } });
  assert.equal(up.status, 200);
  assert.equal(up.body.user.username, 'sam.ortiz');
  s = await call('/api/session');
  assert.equal(s.body.user.display_name, 'Sam, Creek Hollow Ct');
  const { rows } = await store.pool.query('SELECT password_hash FROM users');
  assert.match(rows[0].password_hash, /^scrypt\$/);
  assert.ok(!rows[0].password_hash.includes('longenough'));

  assert.equal((await call('/api/signup', { as: 'b', method: 'POST', body: { username: 'noemail', password: 'longenough' } })).status, 400, 'email is required to sign up');
  assert.equal((await call('/api/signup', { as: 'b', method: 'POST', body: { username: 'dupemail', password: 'longenough', email: 'SAM@example.com' } })).status, 409, 'one account per email');
  // Usernames are unique, ignoring case.
  assert.equal((await call('/api/signup', { as: 'b', method: 'POST', body: { username: 'SAM.ORTIZ', password: 'longenough', email: 'other@example.com' } })).status, 409);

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
  assert.equal((await call('/api/signup', { method: 'POST', body: { username: 'jo1', password: 'longenough', code: 'creek', email: 'jo@example.com' } })).status, 200);
  assert.equal((await call('/api/contractors')).status, 200);
});

test('neighbour sign-ups and wrong logins never lock out the admin', opts, async () => {
  const call = await serve(await freshStore(), { ADMIN_PASSCODE: 'secret1' });
  for (let i = 0; i < 12; i++) await call('/api/login', { method: 'POST', body: { username: 'x', password: 'wrongpass' } });
  for (let i = 0; i < 6; i++) await call('/api/signup', { method: 'POST', body: { username: `n${i}xx`, password: 'longenough', email: `n${i}@example.com` } });
  assert.equal((await call('/api/login', { method: 'POST', body: { username: 'x', password: 'wrongpass' } })).status, 429);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { passcode: 'secret1' } })).status, 200);
});

test('forgot password: email a one-time link, then set a new password', opts, async () => {
  const store = await freshStore();
  const sent = [];
  const fakeBrevo = async (url, init) => { sent.push({ url, body: JSON.parse(init.body), key: init.headers['api-key'] }); return new Response('{}', { status: 201 }); };
  const env = { BREVO_API_KEY: 'xkeysib-test', MAIL_FROM: 'admin@example.com', RENDER_EXTERNAL_URL: 'https://creekstone.example.com' };
  const call = await serve(store, env, fakeBrevo);
  assert.equal((await call('/api/session')).body.emailReset, true);
  await call('/api/signup', { method: 'POST', body: { username: 'lee', password: 'oldpassword', email: 'lee@example.com' } });
  await store.createUser({ username: 'old', password: 'longenough' }); // an account from before emails were collected

  // Unknown names and accounts without email get the same answer, and nothing is sent.
  assert.equal((await call('/api/password/forgot', { as: 'x', method: 'POST', body: { who: 'nobody' } })).status, 200);
  assert.equal((await call('/api/password/forgot', { as: 'x', method: 'POST', body: { who: 'old' } })).status, 200);
  assert.equal(sent.length, 0);

  // By email address (any case) or username.
  assert.equal((await call('/api/password/forgot', { as: 'x', method: 'POST', body: { who: 'LEE@example.com' } })).status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(sent[0].key, 'xkeysib-test');
  assert.deepEqual(sent[0].body.to, [{ email: 'lee@example.com' }]);
  const link = sent[0].body.htmlContent.match(/https:\/\/creekstone\.example\.com\/#reset=([a-f0-9]{64})/);
  assert.ok(link, 'link uses the site address, not the request Host header');
  assert.ok(sent[0].body.textContent.includes(link[0]));
  // Asking again within a minute doesn't send another email.
  await call('/api/password/forgot', { as: 'x', method: 'POST', body: { who: 'lee' } });
  assert.equal(sent.length, 1);

  assert.equal((await call('/api/password/reset', { as: 'x', method: 'POST', body: { token: 'f'.repeat(64), password: 'newpassword' } })).status, 400);
  assert.equal((await call('/api/password/reset', { as: 'x', method: 'POST', body: { token: link[1], password: 'short' } })).status, 400);
  const done = await call('/api/password/reset', { as: 'x', method: 'POST', body: { token: link[1], password: 'newpassword', confirm: 'newpassword' } });
  assert.equal(done.status, 200);
  assert.equal(done.body.user.username, 'lee');
  assert.equal((await call('/api/contractors', { as: 'x' })).status, 200, 'logged in after the reset');
  assert.equal((await call('/api/contractors')).status, 401, 'other sessions are signed out');
  assert.equal((await call('/api/password/reset', { as: 'y', method: 'POST', body: { token: link[1], password: 'another-one' } })).status, 400, 'links work once');
  assert.equal((await call('/api/login', { as: 'z', method: 'POST', body: { username: 'lee', password: 'oldpassword' } })).status, 401);
  assert.equal((await call('/api/login', { as: 'z', method: 'POST', body: { username: 'lee', password: 'newpassword' } })).status, 200);

  // Expired links don't work.
  await store.pool.query("UPDATE password_resets SET created_at = now() - interval '2 hours'");
  const again = await store.startPasswordReset('lee', 60);
  await store.pool.query("UPDATE password_resets SET expires_at = now() - interval '1 minute'");
  await assert.rejects(store.finishPasswordReset(again.token, 'whatever123'), /expired/);

  // Existing accounts can add an email later.
  await call('/api/login', { as: 'o', method: 'POST', body: { username: 'old', password: 'longenough' } });
  assert.equal((await call('/api/account', { as: 'o', method: 'PUT', body: { email: 'lee@example.com' } })).status, 409);
  assert.equal((await call('/api/account', { as: 'o', method: 'PUT', body: { email: 'not-an-email' } })).status, 400);
  const saved = await call('/api/account', { as: 'o', method: 'PUT', body: { email: 'Old@Example.com' } });
  assert.equal(saved.body.user.email, 'old@example.com');
  assert.equal(saved.body.user.display_name, '', 'saving the email leaves the name alone');
});

test('forgot password is off until Brevo is set up', opts, async () => {
  const call = await serve(await freshStore(), {});
  assert.equal((await call('/api/session')).body.emailReset, false);
  assert.equal((await call('/api/password/forgot', { method: 'POST', body: { who: 'x' } })).status, 503);
});
