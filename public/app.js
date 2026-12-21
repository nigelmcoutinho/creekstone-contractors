import { api, esc, stars, starSvg, toast, telHref, prettyUrl, ago } from './common.js';

const $ = (s) => document.querySelector(s);
const state = { contractors: [], skills: [], skill: 'All', q: '', sort: 'rating', open: null, pick: 0, user: null, mode: 'login', needsCode: false };
const LABELS = ['', 'Poor', 'Fair', 'Good', 'Very good', 'Excellent'];

try {
  const saved = JSON.parse(localStorage.getItem('cc_view') || '{}');
  if (saved.sort) state.sort = saved.sort;
} catch { /* storage blocked */ }
$('#sort').value = state.sort;

// An emailed reset link opens the site at /#reset=<token>. Keep the token out of the address bar after reading it.
function readResetLink() {
  const m = location.hash.match(/^#reset=([a-f0-9]{64})$/);
  if (m) { state.resetToken = m[1]; history.replaceState(null, '', location.pathname); }
  return !!m;
}
readResetLink();
// The link can also be opened in a tab that already has the site open.
window.addEventListener('hashchange', () => { if (readResetLink()) showAuth(); });

async function start() {
  let s;
  try { s = await api('/api/session'); }
  catch (e) { $('#grid').innerHTML = `<div class="empty"><h3>Could not reach the server</h3>${esc(e.message)}</div>`; $('#app').hidden = false; return; }
  state.user = s.user;
  state.needsCode = s.needsCode;
  state.emailReset = s.emailReset;
  if (state.resetToken) return showAuth();
  if (!s.user && !s.admin) return showAuth();
  $('#gate').hidden = true;
  $('#app').hidden = false;
  showUser();
  await load();
}

// ---- Log in / create account ----
const COPY = {
  login: { title: 'Welcome back, neighbour', sub: 'Log in to see the contractors and rate the ones you hire.', btn: 'Log in',
    sw: 'New here? <button type="button" class="btn link" data-mode="signup">Create an account</button>' },
  signup: { title: 'Create your account', sub: 'Pick a username and password. You\'ll use them to log in on any device.', btn: 'Create account',
    sw: 'Already have an account? <button type="button" class="btn link" data-mode="login">Log in</button>' },
  forgot: { title: 'Forgot your password?', sub: 'Type your username or email address and we\'ll email you a link to choose a new password.', btn: 'Email me a reset link',
    sw: 'Remembered it? <button type="button" class="btn link" data-mode="login">Back to log in</button>' },
  reset: { title: 'Choose a new password', sub: 'Pick a new password for your account. You\'ll be logged in straight away.', btn: 'Save new password',
    sw: '<button type="button" class="btn link" data-mode="login">Back to log in</button>' }
};

function setMode(mode) {
  state.mode = mode;
  const c = COPY[mode];
  $('#auth-title').textContent = c.title;
  $('#auth-sub').textContent = c.sub;
  $('#auth-btn').textContent = c.btn;
  $('#auth-switch').innerHTML = c.sw;
  $('#auth-err').textContent = '';
  $('#auth-ok').hidden = true;
  $('#auth-tabs').hidden = mode === 'forgot' || mode === 'reset';
  $('#pass-label').textContent = mode === 'reset' ? 'New password' : 'Password';
  document.querySelectorAll('[data-mode][role="tab"]').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.mode === mode)));
  document.querySelectorAll('#auth-form [data-modes]').forEach((el) => {
    const need = el.dataset.needs;
    el.hidden = !el.dataset.modes.split(' ').includes(mode) ||
      (need === 'code' && !state.needsCode) || (need === 'email' && !state.emailReset);
  });
  $('#a-pass').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  (mode === 'forgot' ? $('#a-who') : mode === 'reset' ? $('#a-pass') : $('#a-user')).focus();
}

function showAuth() {
  $('#app').hidden = true;
  $('#hero-user').hidden = true;
  $('#gate').hidden = false;
  setMode(state.resetToken ? 'reset' : location.hash === '#signup' ? 'signup' : 'login');
}

$('#gate').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); if (b) setMode(b.dataset.mode); });

const SUBMIT = {
  async login() {
    const username = $('#a-user').value.trim(), password = $('#a-pass').value;
    if (!username || !password) throw new Error('Please fill in your username and password.');
    await api('/api/login', { method: 'POST', body: { username, password } });
    return 'You\'re logged in.';
  },
  async signup() {
    const username = $('#a-user').value.trim(), password = $('#a-pass').value, email = $('#a-email').value.trim();
    if (!username) throw new Error('Please choose a username.');
    if (!email) throw new Error('Please enter your email address. It\'s only used to reset your password.');
    if (!$('#a-email').checkValidity()) throw new Error(`"${email}" does not look like an email address.`);
    if (password.length < 8) throw new Error('Passwords need at least 8 characters.');
    if (password !== $('#a-pass2').value) throw new Error('The two passwords don\'t match.');
    await api('/api/signup', { method: 'POST', body: {
      username, password, email, confirm: $('#a-pass2').value, display_name: $('#a-name').value, code: $('#a-code').value } });
    return 'Your account is ready. Welcome!';
  },
  async forgot() {
    const who = $('#a-who').value.trim();
    if (!who) throw new Error('Type your username or email address.');
    await api('/api/password/forgot', { method: 'POST', body: { who } });
    const ok = $('#auth-ok');
    ok.textContent = 'If that account has an email address, a reset link is on its way. It works for 1 hour. Check your spam folder if it doesn\'t arrive in a few minutes.';
    ok.hidden = false;
    return null;
  },
  async reset() {
    const password = $('#a-pass').value;
    if (password.length < 8) throw new Error('Passwords need at least 8 characters.');
    if (password !== $('#a-pass2').value) throw new Error('The two passwords don\'t match.');
    await api('/api/password/reset', { method: 'POST', body: { token: state.resetToken, password, confirm: $('#a-pass2').value } });
    state.resetToken = '';
    return 'Your new password is saved. You\'re logged in.';
  }
};

$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#auth-err'); err.textContent = '';
  const btn = $('#auth-btn'); btn.disabled = true;
  try {
    const done = await SUBMIT[state.mode]();
    if (done) {
      $('#auth-form').reset();
      if (location.hash) history.replaceState(null, '', location.pathname);
      toast(done);
      await start();
    }
  } catch (ex) { err.textContent = ex.message; }
  finally { btn.disabled = false; }
});

const acct = $('#acct');

function showUser() {
  $('#hero-user').hidden = false;
  $('#account-btn').hidden = !state.user;
  $('#logout-btn').hidden = !state.user;
  if (state.user) $('#who').textContent = state.user.display_name || state.user.username;
  // Accounts made before emails were collected get a nudge to add one.
  $('#add-email').hidden = !state.user || !!state.user.email;
}
$('#add-email-btn').addEventListener('click', () => { openAccount(); $('#p-email').focus(); });

$('#logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});

// ---- Account dialog ----
function openAccount() {
  $('#acct-sub').textContent = `Signed in as ${state.user.username}`;
  $('#p-name').value = state.user.display_name;
  $('#p-email').value = state.user.email || '';
  $('#p-err').textContent = '';
  $('#pw-user').value = state.user.username;
  $('#pw-form').reset(); $('#pw-err').textContent = '';
  acct.showModal();
}
$('#account-btn').addEventListener('click', openAccount);
acct.addEventListener('click', (e) => { if (e.target === acct || e.target.closest('[data-close]')) acct.close(); });
$('#name-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    $('#p-err').textContent = '';
    state.user = (await api('/api/account', { method: 'PUT', body: { display_name: $('#p-name').value, email: $('#p-email').value } })).user;
    showUser(); toast('Saved.');
  } catch (ex) { $('#p-err').textContent = ex.message; }
});
$('#pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#pw-err').textContent = '';
  try {
    await api('/api/account/password', { method: 'POST', body: { current: $('#pw-cur').value, password: $('#pw-new').value } });
    acct.close(); toast('Password changed.');
  } catch (ex) { $('#pw-err').textContent = ex.message; }
});

async function load() {
  try {
    const data = await api('/api/contractors');
    state.contractors = data.contractors;
    state.skills = data.skills;
    if (state.skill !== 'All' && !state.skills.some((s) => s.skill === state.skill)) state.skill = 'All';
    render();
  } catch (e) {
    if (e.code === 'login') return showAuth();
    $('#grid').innerHTML = `<div class="empty"><h3>Could not load the list</h3>${esc(e.message)}</div>`;
  }
}

function visible() {
  const q = state.q.trim().toLowerCase();
  let list = state.contractors.filter((c) =>
    (state.skill === 'All' || c.skills.includes(state.skill)) &&
    (!q || [c.name, c.company, c.notes, c.skills.join(' ')].join(' ').toLowerCase().includes(q)));
  const by = {
    rating: (a, b) => b.avg_rating - a.avg_rating || b.rating_count - a.rating_count || a.name.localeCompare(b.name),
    reviews: (a, b) => b.rating_count - a.rating_count || b.avg_rating - a.avg_rating,
    name: (a, b) => a.name.localeCompare(b.name),
    new: (a, b) => new Date(b.created_at) - new Date(a.created_at)
  }[state.sort];
  return list.sort(by);
}

function render() {
  const chips = [{ skill: 'All', n: state.contractors.length }, ...state.skills];
  $('#chips').innerHTML = chips.map((s) =>
    `<button class="chip" aria-pressed="${s.skill === state.skill}" data-skill="${esc(s.skill)}">${esc(s.skill)} <span class="n">${s.n}</span></button>`).join('');

  const list = visible();
  const what = state.skill === 'All' ? 'contractors' : `${state.skill.toLowerCase()} contractors`;
  $('#count').textContent = state.contractors.length ? `Showing ${list.length} ${list.length === 1 ? what.replace(/s$/, '') : what}` : '';

  if (!state.contractors.length) {
    $('#grid').innerHTML = `<div class="empty" style="grid-column:1/-1"><h3>No contractors yet</h3>Contractors appear here once they are added on the admin page.</div>`;
    return;
  }
  if (!list.length) {
    $('#grid').innerHTML = `<div class="empty" style="grid-column:1/-1"><h3>No matches</h3>Try another skill or clear the search.</div>`;
    return;
  }
  $('#grid').innerHTML = list.map(card).join('');
}

function card(c) {
  const rating = c.rating_count
    ? `${stars(c.avg_rating)} <b>${c.avg_rating.toFixed(1)}</b> <span>(${c.rating_count} ${c.rating_count === 1 ? 'rating' : 'ratings'})</span>`
    : `${stars(0)} <span>No ratings yet</span>`;
  return `<article class="card">
    <div>
      <h3>${esc(c.name)}</h3>
      ${c.company ? `<div class="company">${esc(c.company)}</div>` : ''}
    </div>
    <div class="tags">${c.skills.map((s) => `<span class="tag">${esc(s)}</span>`).join('')}</div>
    <div class="rating-line">${rating}</div>
    <div class="contact">
      ${c.phone ? `<a href="${esc(telHref(c.phone))}">📞 ${esc(c.phone)}</a>` : ''}
      ${c.email ? `<a href="mailto:${esc(c.email)}">✉️ ${esc(c.email)}</a>` : ''}
      ${c.website ? `<a href="${esc(c.website)}" target="_blank" rel="noopener noreferrer">🔗 ${esc(prettyUrl(c.website))}</a>` : ''}
    </div>
    ${c.notes ? `<p class="notes">${esc(c.notes)}</p>` : ''}
    ${c.recommended_by ? `<div class="rec">Recommended by ${esc(c.recommended_by)}</div>` : ''}
    ${c.mine ? `<div class="mine">You rated ${c.mine.stars} ${c.mine.stars === 1 ? 'star' : 'stars'}</div>` : ''}
    <div class="actions">
      <button class="btn primary" data-rate="${c.id}">${c.mine ? 'Change rating' : 'Rate'}</button>
      <button class="btn" data-reviews="${c.id}">Reviews${c.rating_count ? ` (${c.rating_count})` : ''}</button>
    </div>
  </article>`;
}

// ---- Rating dialog ----
const dlg = $('#dlg');

function setPick(n) {
  state.pick = n;
  [...$('#star-pick').children].forEach((b, i) => {
    b.classList.toggle('on', i < n);
    b.setAttribute('aria-checked', String(i + 1 === n));
    b.tabIndex = (n ? i + 1 === n : i === 0) ? 0 : -1;
  });
  $('#star-label').textContent = n ? `${n} of 5: ${LABELS[n]}` : 'Tap a star';
}
$('#star-pick').innerHTML = [1, 2, 3, 4, 5].map((n) =>
  `<button type="button" role="radio" aria-label="${n} ${n === 1 ? 'star' : 'stars'}, ${LABELS[n]}" data-n="${n}">${starSvg}</button>`).join('');
$('#star-pick').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setPick(+b.dataset.n); });
$('#star-pick').addEventListener('mouseover', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  [...$('#star-pick').children].forEach((x, i) => x.classList.toggle('on', i < +b.dataset.n));
});
$('#star-pick').addEventListener('mouseleave', () => setPick(state.pick));
$('#star-pick').addEventListener('keydown', (e) => {
  const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
  if (!d) return;
  e.preventDefault();
  setPick(Math.min(5, Math.max(1, (state.pick || 0) + d)));
  $('#star-pick').children[state.pick - 1].focus();
});

async function openDialog(id, focusRate) {
  const c = state.contractors.find((x) => x.id === id);
  if (!c) return;
  state.open = c;
  $('#dlg-title').textContent = c.name;
  $('#dlg-sub').textContent = [c.company, c.skills.join(', ')].filter(Boolean).join(' · ');
  $('#r-comment').value = c.mine?.comment || '';
  $('#r-name').value = c.mine ? c.mine.reviewer : (state.user?.display_name || '');
  $('#r-remove').hidden = !c.mine;
  $('#r-err').textContent = '';
  setPick(c.mine?.stars || 0);
  $('#reviews').innerHTML = '<div class="rec">Loading reviews…</div>';
  if (!dlg.open) dlg.showModal();
  if (focusRate) $('#star-pick').querySelector('[tabindex="0"]').focus();
  else $('#rev-title').scrollIntoView({ block: 'start' });
  loadReviews(c.id);
}

async function loadReviews(id) {
  try {
    const list = await api(`/api/contractors/${id}/reviews`);
    if (state.open?.id !== id) return;
    $('#rev-title').textContent = list.length ? `Neighbour reviews (${list.length})` : 'Neighbour reviews';
    $('#reviews').innerHTML = list.length ? list.map((r) => `<div class="review">
        <div class="row">${stars(r.stars)} <span class="who">${esc(r.reviewer || 'A neighbour')} · ${esc(ago(r.updated_at))}</span></div>
        ${r.comment ? `<p>${esc(r.comment)}</p>` : ''}
      </div>`).join('') : '<div class="rec">No reviews yet. Be the first to rate them.</div>';
  } catch (e) { $('#reviews').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

$('#rate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.pick) { $('#r-err').textContent = 'Tap a star to choose your rating.'; return; }
  const btn = $('#r-save'); btn.disabled = true;
  try {
    const name = $('#r-name').value.trim();
    const updated = await api(`/api/contractors/${state.open.id}/rating`, {
      method: 'PUT', body: { stars: state.pick, comment: $('#r-comment').value, reviewer: name }
    });
    replace(updated);
    toast('Thanks! Your rating is saved.');
    dlg.close();
  } catch (err) { if (err.code === 'login') { dlg.close(); return showAuth(); } $('#r-err').textContent = err.message; }
  finally { btn.disabled = false; }
});

$('#r-remove').addEventListener('click', async () => {
  try {
    replace(await api(`/api/contractors/${state.open.id}/rating`, { method: 'DELETE' }));
    toast('Your rating was removed.');
    dlg.close();
  } catch (err) { if (err.code === 'login') { dlg.close(); return showAuth(); } $('#r-err').textContent = err.message; }
});

async function replace(updated) {
  state.contractors = state.contractors.map((c) => (c.id === updated.id ? updated : c));
  render();
}

dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('[data-close]')) dlg.close(); });
dlg.addEventListener('close', () => { state.open = null; });

// ---- Toolbar & cards ----
$('#chips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-skill]'); if (!b) return;
  state.skill = b.dataset.skill; render();
});
$('#q').addEventListener('input', (e) => { state.q = e.target.value; render(); });
$('#sort').addEventListener('change', (e) => {
  state.sort = e.target.value;
  try { localStorage.setItem('cc_view', JSON.stringify({ sort: state.sort })); } catch { /* ignore */ }
  render();
});
$('#grid').addEventListener('click', (e) => {
  const r = e.target.closest('[data-rate]'); if (r) return openDialog(+r.dataset.rate, true);
  const v = e.target.closest('[data-reviews]'); if (v) return openDialog(+v.dataset.reviews, false);
});

start();
