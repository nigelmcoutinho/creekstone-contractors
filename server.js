import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, DEFAULT_SKILLS } from './lib/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp({ store, env = process.env } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '50kb' }));

  const adminPass = env.ADMIN_PASSCODE || '';
  const neighborPass = env.NEIGHBOR_PASSCODE || '';
  const secret = env.SESSION_SECRET || adminPass || 'dev';
  const sign = (what, pass) => crypto.createHmac('sha256', secret).update(`creekstone:${what}:${pass}`).digest('hex');
  const adminToken = sign('admin', adminPass);
  const neighborToken = sign('neighbor', neighborPass);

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

  // Basic brute-force guard for both passcode forms.
  const attempts = new Map();
  const tooMany = (req) => {
    const ip = req.ip || 'x';
    const a = attempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60_000) { a.n = 0; a.t = Date.now(); }
    attempts.set(ip, a);
    return a;
  };

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  // ---------- Neighbours ----------

  // Every browser gets an anonymous id so each neighbour has one rating per contractor.
  app.use('/api', (req, res, next) => {
    let voter = readCookie(req, 'cc_voter');
    if (!/^[a-f0-9]{32}$/.test(voter)) {
      voter = crypto.randomBytes(16).toString('hex');
      setCookie(req, res, 'cc_voter', voter, 63072000);
    }
    req.voter = voter;
    next();
  });

  const neighborOk = (req) => !neighborPass || safeEqual(readCookie(req, 'cc_neighbor'), neighborToken) || isAdmin(req);
  const isAdmin = (req) => !!adminPass && safeEqual(readCookie(req, 'cc_admin'), adminToken);

  app.get('/api/session', (req, res) => res.json({
    neighbor: neighborOk(req), needsPasscode: !!neighborPass, admin: isAdmin(req), adminEnabled: !!adminPass
  }));

  app.post('/api/login', (req, res) => {
    const a = tooMany(req);
    if (a.n >= 10) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes and try again.' });
    if (!neighborPass || safeEqual(String(req.body?.passcode || '').trim(), neighborPass)) {
      setCookie(req, res, 'cc_neighbor', neighborToken, 31536000);
      return res.json({ ok: true });
    }
    a.n++;
    res.status(401).json({ error: 'That passcode is not right.' });
  });

  app.post('/api/admin/login', (req, res) => {
    if (!adminPass) return res.status(503).json({ error: 'The admin page is turned off. Set ADMIN_PASSCODE on Render to turn it on.' });
    const a = tooMany(req);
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

  // Everything else under /api is for neighbours.
  app.use('/api', (req, res, next) => {
    if (neighborOk(req)) return next();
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
