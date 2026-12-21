import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, DEFAULT_SKILLS, userError } from './lib/store.js';
import { mailEnabled, sendEmail, resetEmail } from './lib/mail.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp({ store, env = process.env, fetchImpl = fetch } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '50kb' }));

  const adminPass = env.ADMIN_PASSCODE || '';
  const neighborPass = env.NEIGHBOR_PASSCODE || '';
  const secret = env.SESSION_SECRET || adminPass || 'dev';
  const sign = (what, pass) => crypto.createHmac('sha256', secret).update(`creekstone:${what}:${pass}`).digest('hex');
  const adminToken = sign('admin', adminPass);

  const readCookie = (req, name) => {
    const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    return m ? decodeURIComponent(m[1]) : '';
  };
  const safeEqual = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };
  const setCookie = (req, res, name, value, maxAge) => {
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.append('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
  };

  const wrap = (fn) => async (req, res) => {
    try { res.json(await fn(req, res)); } catch (e) { fail(res, e); }
  };
  const fail = (res, e) => {
    if (!e.expose) console.error(e);
    res.status(e.status || 500).json({ error: e.expose ? e.message : 'Something went wrong. Please try again.' });
  };

  // Basic brute-force guard for the login, sign-up and passcode forms.
  const attempts = new Map();
  // Each form has its own count, so neighbour sign-ups and logins never lock the admin out.
  const tooMany = (req, form) => {
    const key = `${form}:${req.ip || 'x'}`;
    const a = attempts.get(key) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60_000) { a.n = 0; a.t = Date.now(); }
    attempts.set(key, a);
    return a;
  };

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  // ---------- Neighbours ----------

  // Every browser gets an anonymous id. Ratings made with it (before accounts existed, or by the admin) move to
  // the neighbour's account when they sign in.
  app.use('/api', (req, res, next) => {
    let voter = readCookie(req, 'cc_voter');
    if (!/^[a-f0-9]{32}$/.test(voter)) {
      voter = crypto.randomBytes(16).toString('hex');
      setCookie(req, res, 'cc_voter', voter, 63072000);
    }
    req.voter = voter;
    next();
  });

  // Signed-in neighbours: a random session token in an HttpOnly cookie, looked up in the sessions table.
  const SESSION_DAYS = 30;
  app.use('/api', async (req, _res, next) => {
    try {
      req.user = await store.userForSession(readCookie(req, 'cc_session'));
      if (req.user) req.voter = `user:${req.user.id}`;
      next();
    } catch (e) { next(e); }
  });

  const isAdmin = (req) => !!adminPass && safeEqual(readCookie(req, 'cc_admin'), adminToken);
  const signIn = async (req, res, user) => {
    await store.claimRatings(readCookie(req, 'cc_voter'), `user:${user.id}`);
    setCookie(req, res, 'cc_session', await store.createSession(user.id, SESSION_DAYS), SESSION_DAYS * 86400);
    return { user };
  };

  app.get('/api/session', (req, res) => res.json({
    user: req.user || null, needsCode: !!neighborPass, admin: isAdmin(req), adminEnabled: !!adminPass, emailReset: mailEnabled(env)
  }));

  // Create an account. If NEIGHBOR_PASSCODE is set, it works as an invite code so only neighbours can sign up.
  app.post('/api/signup', wrap(async (req, res) => {
    const a = tooMany(req, 'signup');
    if (a.n >= 10) throw userError('Too many tries. Wait 15 minutes and try again.', 429);
    const b = req.body || {};
    if (neighborPass && !safeEqual(String(b.code || '').trim(), neighborPass)) {
      a.n++;
      throw userError('That neighbourhood code is not right. Ask a neighbour or the site admin for it.', 401);
    }
    if (String(b.password ?? '') !== String(b.confirm ?? b.password ?? '')) throw userError('The two passwords don\'t match.');
    const user = await store.createUser(b, { requireEmail: true });
    a.n += 2; // each new account counts against this device's tries, so one device can't create hundreds
    return signIn(req, res, user);
  }));

  app.post('/api/login', wrap(async (req, res) => {
    const a = tooMany(req, 'login');
    if (a.n >= 10) throw userError('Too many tries. Wait 15 minutes and try again.', 429);
    const user = await store.checkLogin(req.body?.username, req.body?.password);
    if (!user) { a.n++; throw userError('That username and password don\'t match.', 401); }
    return signIn(req, res, user);
  }));

  // ---------- Forgot password ----------
  const RESET_MINUTES = 60;
  // Links in emails must point at the real site, never at whatever Host header a request claims.
  // Render sets RENDER_EXTERNAL_URL automatically; APP_URL overrides it (for a custom domain).
  const siteUrl = (req) => (env.APP_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${req.socket.localPort}`).replace(/\/$/, '');

  app.post('/api/password/forgot', wrap(async (req) => {
    if (!mailEnabled(env)) throw userError('Password reset emails are not set up yet. Ask the site admin to reset your password.', 503);
    const a = tooMany(req, 'forgot');
    if (a.n >= 10) throw userError('Too many tries. Wait 15 minutes and try again.', 429);
    a.n++;
    const found = await store.startPasswordReset(req.body?.who, RESET_MINUTES);
    if (found) {
      const link = `${siteUrl(req)}/#reset=${found.token}`;
      try { await sendEmail({ to: found.user.email, ...resetEmail({ user: found.user, link, minutes: RESET_MINUTES }) }, env, fetchImpl); }
      catch (e) { console.error('[mail]', e.message); throw userError('We could not send the email just now. Please try again in a few minutes.', 502); }
    }
    // Same answer whether or not the account exists, so the form can't be used to find out who has one.
    return { ok: true };
  }));

  app.post('/api/password/reset', wrap(async (req, res) => {
    const a = tooMany(req, 'reset');
    if (a.n >= 10) throw userError('Too many tries. Wait 15 minutes and try again.', 429);
    if (String(req.body?.password ?? '') !== String(req.body?.confirm ?? req.body?.password ?? '')) throw userError('The two passwords don\'t match.');
    try { return await signIn(req, res, await store.finishPasswordReset(req.body?.token, req.body?.password)); }
    catch (e) { a.n++; throw e; }
  }));

  app.post('/api/logout', wrap(async (req, res) => {
    await store.deleteSession(readCookie(req, 'cc_session'));
    setCookie(req, res, 'cc_session', '', 0);
    return { ok: true };
  }));

  const needUser = (req) => { if (!req.user) throw userError('login', 401); return req.user; };
  app.put('/api/account', wrap(async (req) => ({ user: await store.updateProfile(needUser(req).id, req.body || {}) })));
  app.post('/api/account/password', wrap(async (req) => {
    const u = needUser(req);
    const a = tooMany(req, 'password');
    if (a.n >= 10) throw userError('Too many tries. Wait 15 minutes and try again.', 429);
    try { return await store.changePassword(u.id, req.body?.current, req.body?.password); }
    catch (e) { if (e.status === 401) a.n++; throw e; }
  }));

  app.post('/api/admin/login', (req, res) => {
    if (!adminPass) return res.status(503).json({ error: 'The admin page is turned off. Set ADMIN_PASSCODE on Render to turn it on.' });
    const a = tooMany(req, 'admin');
    if (a.n >= 10) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes and try again.' });
    if (safeEqual(String(req.body?.passcode || '').trim(), adminPass)) {
      setCookie(req, res, 'cc_admin', adminToken, 30 * 86400);
      return res.json({ ok: true });
    }
    a.n++;
    res.status(401).json({ error: 'That admin passcode is not right.' });
  });

  app.post('/api/admin/logout', (req, res) => { setCookie(req, res, 'cc_admin', '', 0); res.json({ ok: true }); });

  // Admin-only routes.
  app.use('/api/admin', (req, res, next) => {
    if (isAdmin(req)) return next();
    res.status(401).json({ error: 'admin-login' });
  });
  app.get('/api/admin/skills', (_req, res) => res.json({ defaults: DEFAULT_SKILLS }));
  app.post('/api/admin/contractors', wrap((req) => store.addContractor(req.body)));
  app.put('/api/admin/contractors/:id', wrap((req) => store.updateContractor(req.params.id, req.body)));
  app.delete('/api/admin/contractors/:id', wrap((req) => store.deleteContractor(req.params.id)));
  app.delete('/api/admin/reviews/:id', wrap((req) => store.deleteReview(req.params.id)));
  app.get('/api/admin/users', wrap(() => store.listUsers()));
  app.delete('/api/admin/users/:id', wrap((req) => store.deleteUser(req.params.id)));
  app.post('/api/admin/users/:id/password', wrap((req) => store.setPassword(req.params.id, req.body?.password)));

  // Everything else under /api is for neighbours.
  app.use('/api', (req, res, next) => {
    if (req.user || isAdmin(req)) return next();
    res.status(401).json({ error: 'login' });
  });
  app.get('/api/contractors', wrap(async (req) => ({
    contractors: await store.listContractors(req.voter), skills: await store.skillsInUse()
  })));
  app.get('/api/contractors/:id/reviews', wrap((req) => store.listReviews(req.params.id)));
  app.put('/api/contractors/:id/rating', wrap((req) => store.rate(req.params.id, req.voter, req.body)));
  app.delete('/api/contractors/:id/rating', wrap((req) => store.removeMyRating(req.params.id, req.voter)));

  app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
  app.use(express.static(path.join(__dirname, 'public'), { maxAge: '5m' }));
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
    fail(res, err);
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const store = await openStore(process.env.DATABASE_URL);
  const app = createApp({ store });
  app.set('trust proxy', 1);
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`Creekstone Estates Contractor Inventory running on http://localhost:${port}`));
  if (!process.env.ADMIN_PASSCODE) console.warn('ADMIN_PASSCODE is not set: the admin page is turned off.');
}
