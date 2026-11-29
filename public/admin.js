import { api, esc, stars, toast, ago } from './common.js';

const $ = (s) => document.querySelector(s);
const form = $('#form');
const state = { contractors: [], defaults: [], extra: [], picked: new Set(), editing: null, q: '', openReviews: new Set() };

async function start() {
  const s = await api('/api/session').catch(() => ({}));
  if (!s.admin) {
    $('#gate').hidden = false;
    if (s.adminEnabled === false) {
      $('#gate-form').hidden = true;
      $('#gate-err').textContent = 'The admin page is turned off. Set ADMIN_PASSCODE in Render to turn it on.';
    } else $('#gate-pass').focus();
    return;
  }
  $('#gate').hidden = true;
  $('#app').hidden = false;
  state.defaults = (await api('/api/admin/skills')).defaults;
  await load();
}

async function load() {
  const data = await api('/api/contractors');
  state.contractors = data.contractors;
  const known = new Set(state.defaults.map((s) => s.toLowerCase()));
  for (const s of data.skills) if (!known.has(s.skill.toLowerCase()) && !state.extra.includes(s.skill)) state.extra.push(s.skill);
  renderSkills();
  renderList();
}

function renderSkills() {
  const all = [...state.defaults, ...state.extra, ...[...state.picked].filter((p) => !state.defaults.includes(p) && !state.extra.includes(p))];
  $('#skill-pick').innerHTML = all.map((s) =>
    `<button type="button" class="chip" aria-pressed="${state.picked.has(s)}" data-skill="${esc(s)}">${esc(s)}</button>`).join('');
}

$('#skill-pick').addEventListener('click', (e) => {
  const b = e.target.closest('[data-skill]'); if (!b) return;
  const s = b.dataset.skill;
  state.picked.has(s) ? state.picked.delete(s) : state.picked.add(s);
  b.setAttribute('aria-pressed', String(state.picked.has(s)));
});

function addCustomSkill() {
  const input = $('#new-skill');
  let s = input.value.replace(/\s+/g, ' ').trim();
  if (!s) return;
  const match = [...state.defaults, ...state.extra].find((d) => d.toLowerCase() === s.toLowerCase());
  if (match) s = match; else { s = s.charAt(0).toUpperCase() + s.slice(1); state.extra.push(s); }
  state.picked.add(s);
  input.value = '';
  renderSkills();
}
$('#add-skill').addEventListener('click', addCustomSkill);
$('#new-skill').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addCustomSkill(); } });

function fill(c) {
  for (const k of ['name', 'company', 'phone', 'email', 'website', 'notes', 'recommended_by']) form.elements[k].value = c?.[k] || '';
  state.picked = new Set(c?.skills || []);
  state.editing = c?.id || null;
  $('#form-title').textContent = c ? `Edit ${c.name}` : 'Add a contractor';
  $('#save').textContent = c ? 'Save changes' : 'Add contractor';
  $('#cancel').hidden = !c;
  $('#form-err').textContent = '';
  renderSkills();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(['name', 'company', 'phone', 'email', 'website', 'notes', 'recommended_by']
    .map((k) => [k, form.elements[k].value]));
  if ($('#new-skill').value.trim()) addCustomSkill();
  body.skills = [...state.picked];
  const btn = $('#save'); btn.disabled = true;
  try {
    const saved = state.editing
      ? await api(`/api/admin/contractors/${state.editing}`, { method: 'PUT', body })
      : await api('/api/admin/contractors', { method: 'POST', body });
    toast(state.editing ? 'Changes saved.' : `${saved.name} was added.`);
    fill(null);
    await load();
  } catch (err) {
    if (err.code === 'admin-login') return location.reload();
    $('#form-err').textContent = err.message;
  } finally { btn.disabled = false; }
});
$('#cancel').addEventListener('click', () => fill(null));

function renderList() {
  const q = state.q.trim().toLowerCase();
  const list = state.contractors.filter((c) => !q || [c.name, c.company, c.skills.join(' ')].join(' ').toLowerCase().includes(q));
  $('#list-title').textContent = `Contractors (${state.contractors.length})`;
  if (!state.contractors.length) { $('#list').innerHTML = '<div class="rec">No contractors yet. Add the first one with the form.</div>'; return; }
  $('#list').innerHTML = list.map((c) => `<div class="list-item" data-id="${c.id}">
    <div class="top">
      <div class="grow">
        <h3>${esc(c.name)}${c.company ? ` <span class="meta">· ${esc(c.company)}</span>` : ''}</h3>
        <div class="meta">${esc(c.skills.join(', '))}</div>
        <div class="rating-line" style="margin-top:4px">${stars(c.avg_rating)} ${c.rating_count ? `<b>${c.avg_rating.toFixed(1)}</b> (${c.rating_count})` : 'No ratings yet'}</div>
      </div>
      <div class="row">
        <button class="btn" data-edit>Edit</button>
        <button class="btn danger" data-del>Delete</button>
      </div>
    </div>
    ${c.rating_count ? `<div><button class="btn link" data-toggle>${state.openReviews.has(c.id) ? 'Hide' : 'Show'} reviews</button></div>` : ''}
    <div class="mod" data-reviews ${state.openReviews.has(c.id) ? '' : 'hidden'}></div>
  </div>`).join('') || '<div class="rec">No matches.</div>';
  for (const id of state.openReviews) loadReviews(id);
}

async function loadReviews(id) {
  const box = document.querySelector(`.list-item[data-id="${id}"] [data-reviews]`);
  if (!box) return;
  const list = await api(`/api/contractors/${id}/reviews`);
  box.innerHTML = list.map((r) => `<div class="review">
      <div class="grow">
        <div class="row">${stars(r.stars)} <span class="who">${esc(r.reviewer || 'A neighbour')} · ${esc(ago(r.updated_at))}</span></div>
        ${r.comment ? `<p>${esc(r.comment)}</p>` : ''}
      </div>
      <button class="btn link danger" data-del-review="${r.id}">Remove</button>
    </div>`).join('') || '<div class="rec">No reviews.</div>';
}

// Two taps to delete, so nothing disappears by accident.
function armed(btn, label) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  const old = btn.textContent;
  btn.textContent = label;
  setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = old; } }, 3500);
  return false;
}

$('#list').addEventListener('click', async (e) => {
  const item = e.target.closest('.list-item'); if (!item) return;
  const id = +item.dataset.id;
  const c = state.contractors.find((x) => x.id === id);
  try {
    if (e.target.closest('[data-edit]')) { fill(c); form.scrollIntoView({ behavior: 'smooth', block: 'start' }); form.elements.name.focus({ preventScroll: true }); }
    else if (e.target.closest('[data-del]')) {
      const b = e.target.closest('[data-del]');
      if (!armed(b, 'Tap again to delete')) return;
      await api(`/api/admin/contractors/${id}`, { method: 'DELETE' });
      if (state.editing === id) fill(null);
      toast(`${c.name} was deleted.`);
      await load();
    } else if (e.target.closest('[data-toggle]')) {
      state.openReviews.has(id) ? state.openReviews.delete(id) : state.openReviews.add(id);
      renderList();
    } else if (e.target.closest('[data-del-review]')) {
      const b = e.target.closest('[data-del-review]');
      if (!armed(b, 'Tap again to remove')) return;
      await api(`/api/admin/reviews/${b.dataset.delReview}`, { method: 'DELETE' });
      toast('Review removed.');
      await load();
    }
  } catch (err) {
    if (err.code === 'admin-login') return location.reload();
    toast(err.message);
  }
});

$('#q').addEventListener('input', (e) => { state.q = e.target.value; renderList(); });
$('#logout').addEventListener('click', async () => { await api('/api/admin/logout', { method: 'POST' }); location.reload(); });
$('#gate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/api/admin/login', { method: 'POST', body: { passcode: $('#gate-pass').value } }); start(); }
  catch (err) { $('#gate-err').textContent = err.message; }
});

start();
