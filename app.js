import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
import { prepare, buildGroups, compatibleWith } from './matching.js';

// ---------------------------------------------------------------- constants
// To change the class years, houses or airports, edit these lists. Airports
// and houses are also checked in supabase/setup.sql, so change them there too.
const CLASS_YEARS = [2027, 2028, 2029, 2030];
const HOUSES = ['Avery', 'Blacker', 'Dabney', 'Fleming', 'Lloyd', 'Page', 'Ricketts', 'Venerable', 'Other'];
const AIRPORTS = ['LAX', 'BUR', 'ONT'];
const WAITS = [
  [0, 'Exact time'], [15, '±15 min'], [30, '±30 min'], [45, '±45 min'],
  [60, '±1 hr'], [90, '±1.5 hr'], [120, '±2 hr'], [180, '±3 hr'],
];
const LUGGAGE = [
  ['backpack', 'Backpack'], ['carryon', 'Carry-on'], ['checked', '1 checked bag'], ['other', 'Other'],
];
const DIRS = {
  to_airport: { label: 'To airport', title: 'To the airport', timeLabel: 'Departure time' },
  to_campus: { label: 'To campus', title: 'Back to campus', timeLabel: 'Arrival time' },
};
const LS = { code: 'carpool_code', mine: 'carpool_mine', profile: 'carpool_profile' };
const EMAIL_RE = /^[a-z0-9._%+-]+@([a-z0-9-]+\.)*caltech\.edu$/;

const ERRORS = {
  invalid: "That code isn't right.",
  throttled: 'Too many wrong attempts. Try again in ten minutes.',
  not_configured: 'Not set up yet. The admin needs to replace the default codes in the database.',
  no_session: 'There is no active session. The admin needs to create one.',
  invalid_name: 'Enter your name (up to 60 characters).',
  invalid_email: 'Use your @caltech.edu email.',
  invalid_phone: 'That phone number is not valid.',
  invalid_class: 'Pick your class.',
  invalid_house: 'Pick your house.',
  invalid_airport: 'Pick an airport.',
  invalid_wait: 'Pick a flexibility.',
  invalid_luggage: 'Luggage details are not valid.',
  invalid_direction: 'Pick a direction.',
  date_out_of_range: 'That date is outside this session.',
  too_many_entries: 'You already have 4 entries for this direction. Edit or delete one first.',
  not_found: 'That entry no longer exists or you cannot change it.',
  duplicate_name: 'A session with that name already exists.',
  invalid_input: 'Some information was not valid. Check the form and try again.',
  network: 'Could not reach the server. Check your connection and try again.',
};

// ------------------------------------------------------------------ helpers
const $ = (sel) => document.querySelector(sel);
const PANELS = ['submit', 'groups', 'sheet', 'mine', 'admin'];

function h(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') node.className = v;
    else if (k === 'value') value = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  if (value !== undefined) node.value = value; // after children, so <select> options exist
  return node;
}

// replaceChildren turns null into the text "null", so filter empty slots first.
function fill(parent, ...kids) {
  parent.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
}

function loadJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

const fmtDate = (d) =>
  new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
function fmtTime(t) {
  const [hh, mm] = t.slice(0, 5).split(':').map(Number);
  return `${((hh + 11) % 12) + 1}:${String(mm).padStart(2, '0')} ${hh >= 12 ? 'PM' : 'AM'}`;
}
const isoOfMinutes = (t) => new Date(t * 60000).toISOString();
const fmtPhone = (p) => (/^\+1\d{10}$/.test(p) ? `(${p.slice(2, 5)}) ${p.slice(5, 8)}-${p.slice(8)}` : p);
const waitLabel = (m) => (WAITS.find((w) => w[0] === m) || [m, `±${m} min`])[1];
function luggageText(e) {
  if (!e.luggage || !e.luggage.length) return '';
  return e.luggage
    .map((k) => {
      const label = (LUGGAGE.find((l) => l[0] === k) || [k, k])[1];
      return k === 'other' && e.luggage_other ? `Other: ${e.luggage_other}` : label;
    })
    .join(', ');
}
function normPhone(p) {
  const v = String(p || '').replace(/[\s\-.()]/g, '');
  if (/^\d{10}$/.test(v)) return `+1${v}`;
  if (/^1\d{10}$/.test(v)) return `+${v}`;
  if (/^\+\d{10,15}$/.test(v)) return v;
  return null;
}
const phoneCell = (e) => (e.phone ? h('a', { href: `tel:${e.phone}` }, fmtPhone(e.phone)) : h('span', { class: 'quiet' }, '—'));

// ---------------------------------------------------------------------- api
class ApiError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

async function rpc(fn, args) {
  const headers = { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' };
  // Legacy anon keys are JWTs and go in Authorization too; new publishable keys are not JWTs.
  if (SUPABASE_ANON_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${SUPABASE_ANON_KEY}`;
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args) });
  } catch {
    throw new ApiError('network', ERRORS.network);
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new ApiError('server', (data && data.message) || `Server error (${res.status})`);
  if (data && data.error) throw new ApiError(data.error, ERRORS[data.error] || data.error);
  return data;
}

// -------------------------------------------------------------------- state
const state = {
  code: null,
  session: null,
  entries: [],
  mine: loadJSON(LS.mine, {}), // entry id -> edit token, only on this browser
  editing: null, // {id, token, entry}
  tab: 'submit',
  adminCode: sessionStorage.getItem('carpool_admin') || null,
  admin: { sessions: [], viewId: null, entries: [] },
};
const isMine = (e) => Object.prototype.hasOwnProperty.call(state.mine, e.id);

function notify(msg, kind) {
  const n = $('#notice');
  if (!msg) { n.hidden = true; return; }
  n.textContent = msg;
  n.className = `notice${kind ? ` ${kind}` : ''}`;
  n.hidden = false;
}

// ---------------------------------------------------------------- boot/gate
async function boot() {
  if (SUPABASE_URL.includes('YOUR-PROJECT') || SUPABASE_ANON_KEY.startsWith('YOUR-')) {
    notify('Setup needed: fill in SUPABASE_URL and SUPABASE_ANON_KEY in config.js (see README.md).');
    return;
  }
  $('#gate-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const err = $('#gate-error');
    err.textContent = '';
    try {
      await enter($('#gate-code').value.trim());
    } catch (e) {
      err.textContent = e.message;
    }
  });
  $('#admin-link').addEventListener('click', (ev) => { ev.preventDefault(); showTab('admin'); });
  const saved = localStorage.getItem(LS.code);
  if (saved) {
    try {
      await enter(saved);
      return;
    } catch (e) {
      if (e.code === 'invalid') localStorage.removeItem(LS.code);
      $('#gate-error').textContent = e.code === 'invalid' ? 'The access code changed. Enter the new one.' : e.message;
    }
  }
  $('#gate').hidden = false;
}

async function enter(code) {
  if (!code) throw new ApiError('invalid', ERRORS.invalid);
  const r = await rpc('verify_code', { p_code: code });
  state.code = code;
  state.session = r.session;
  try { localStorage.setItem(LS.code, code); } catch { /* ignore */ }
  $('#gate').hidden = true;
  $('#app').hidden = false;
  $('#admin-link').hidden = false;
  $('#session-name').textContent = state.session ? state.session.name : 'No active session';
  if (state.session) await refreshEntries();
  renderTabs();
  showTab(location.hash === '#admin' ? 'admin' : 'submit');
}

async function refreshEntries() {
  if (!state.session) { state.entries = []; return; }
  try {
    const r = await rpc('list_entries', { p_code: state.code });
    state.entries = r.entries;
    // Forget edit tokens for entries that no longer exist (deleted, or an older session).
    const ids = new Set(state.entries.map((e) => e.id));
    for (const id of Object.keys(state.mine)) if (!ids.has(id)) delete state.mine[id];
    saveJSON(LS.mine, state.mine);
  } catch (e) {
    if (e.code === 'no_session') { state.entries = []; return; }
    notify(e.message);
  }
}

// --------------------------------------------------------------------- tabs
// The admin panel is not in the tab bar. It opens from the footer link.
const TABS = [
  ['submit', 'Sign up'],
  ['groups', 'Groups'],
  ['sheet', 'Spreadsheet'],
  ['mine', 'My entries'],
];

function renderTabs() {
  const count = state.entries.filter(isMine).length;
  fill($('#tabs'), TABS.map(([id, label]) =>
    h('button', { role: 'tab', 'aria-selected': String(state.tab === id), onclick: () => showTab(id) },
      id === 'mine' && count ? `${label} (${count})` : label)));
}

async function showTab(id) {
  state.tab = id;
  notify('');
  for (const p of PANELS) $(`#panel-${p}`).hidden = p !== id;
  if (['groups', 'sheet', 'mine'].includes(id)) await refreshEntries();
  renderTabs();
  ({ submit: renderSubmit, groups: renderGroups, sheet: renderSheet, mine: renderMine, admin: renderAdmin })[id]();
}

function noSession(panel) {
  fill(panel, h('p', { class: 'empty' }, ERRORS.no_session));
}

// ------------------------------------------------------------ submit / edit
function rideCard(dir, init, editingThis) {
  const d = DIRS[dir];
  const s = state.session;
  const prof = loadJSON(LS.profile, {});
  const use = h('input', { type: 'checkbox', checked: !!init || editingThis, disabled: editingThis });
  const airport = h('select', { value: init?.airport || prof.airport || 'LAX' },
    AIRPORTS.map((a) => h('option', { value: a }, a)));
  const date = h('input', { type: 'date', value: init?.flight_date || '', min: s?.start_date || null, max: s?.end_date || null });
  const time = h('input', { type: 'time', value: init?.flight_time?.slice(0, 5) || '' });
  const wait = h('select', { value: String(init?.wait_minutes ?? 30) },
    WAITS.map(([m, l]) => h('option', { value: String(m) }, l)));
  const lug = LUGGAGE.map(([k, label]) =>
    h('label', { class: 'check' }, h('input', { type: 'checkbox', value: k, checked: !!init?.luggage?.includes(k) }), label));
  const otherBox = lug[3].querySelector('input');
  const other = h('input', { type: 'text', maxlength: '60', 'aria-label': 'Other luggage', placeholder: 'What else? (for example, a guitar)', value: init?.luggage_other || '' });

  const body = h('fieldset', { class: 'section-body' },
    h('div', { class: 'fields' },
      h('label', null, 'Airport', airport),
      h('label', null, 'Date', date),
      h('label', null, d.timeLabel, time),
      h('label', null, 'Flexibility', wait, h('span', { class: 'help' }, 'Only group with flights this close to yours.')),
      h('div', { class: 'luggage' }, h('legend', null, 'Luggage'), h('div', { class: 'checks' }, lug), other)));
  const node = h('section', { class: 'section' },
    h('h2', { class: 'section-title' }, h('label', { class: 'toggle' }, use, h('span', null, d.title))),
    body);
  const sync = () => {
    body.disabled = !use.checked;
    node.classList.toggle('off', !use.checked);
    other.hidden = !otherBox.checked;
  };
  node.addEventListener('change', sync);
  sync();

  return {
    dir,
    node,
    enabled: () => use.checked,
    markSaved() { use.checked = false; use.disabled = true; sync(); node.querySelector('.toggle span').textContent = `${d.title} (saved)`; },
    read: () => ({
      direction: dir,
      airport: airport.value,
      flight_date: date.value,
      flight_time: time.value,
      wait_minutes: Number(wait.value),
      luggage: lug.map((l) => l.querySelector('input')).filter((i) => i.checked).map((i) => i.value),
      luggage_other: other.value.trim(),
    }),
  };
}

function validateEntry(e) {
  if (!e.name) return 'Enter your name.';
  if (!EMAIL_RE.test(e.email)) return 'Use your @caltech.edu email.';
  if (e.phone.trim() && !normPhone(e.phone)) return 'Enter a 10-digit phone number, or leave it blank.';
  if (!e.class_year) return 'Pick your class.';
  if (!e.house) return 'Pick your house.';
  if (!e.flight_date) return 'Enter the date.';
  if (!e.flight_time) return 'Enter the time.';
  const s = state.session;
  if ((s.start_date && e.flight_date < s.start_date) || (s.end_date && e.flight_date > s.end_date)) {
    return `Dates for this session run ${s.start_date ? fmtDate(s.start_date) : 'earlier'} to ${s.end_date ? fmtDate(s.end_date) : 'later'}.`;
  }
  return null;
}

function renderSubmit() {
  const panel = $('#panel-submit');
  if (!state.session) return noSession(panel);
  const editing = state.editing;
  const prof = editing ? { ...editing.entry } : loadJSON(LS.profile, {});

  const name = h('input', { type: 'text', maxlength: '60', autocomplete: 'name', value: prof.name || '' });
  const email = h('input', { type: 'email', autocomplete: 'email', placeholder: 'name@caltech.edu', value: prof.email || '' });
  const phone = h('input', { type: 'tel', autocomplete: 'tel', value: prof.phone ? fmtPhone(prof.phone) : '' });
  const klass = h('select', { value: prof.class_year ? String(prof.class_year) : '' },
    h('option', { value: '' }, ''), CLASS_YEARS.map((y) => h('option', { value: String(y) }, String(y))));
  const house = h('select', { value: prof.house || '' },
    h('option', { value: '' }, ''), HOUSES.map((x) => h('option', { value: x }, x)));
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, editing ? 'Save changes' : 'Sign up');

  const cards = Object.keys(DIRS)
    .filter((dir) => !editing || dir === editing.entry.direction)
    .map((dir) => rideCard(dir, editing && editing.entry.direction === dir ? editing.entry : null, !!editing));

  const form = h('form', { novalidate: true },
    h('section', { class: 'section' },
      h('h2', { class: 'section-title' }, 'Your details'),
      h('div', { class: 'section-body fields' },
        h('label', null, 'Name', name),
        h('label', null, 'Caltech email', email),
        h('label', null, 'Phone (optional)', phone, h('span', { class: 'help' }, 'Shown to people with the access code.')),
        h('label', null, 'Class', klass),
        h('label', null, 'House', house))),
    cards.map((c) => c.node),
    h('div', { class: 'form-actions row' }, submit,
      editing ? h('button', { type: 'button', onclick: () => { state.editing = null; showTab('mine'); } }, 'Cancel') : null,
      error));
  fill(panel, form);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    error.textContent = '';
    const active = cards.filter((c) => c.enabled());
    if (!active.length) { error.textContent = 'Choose at least one direction.'; return; }
    const base = { name: name.value.trim(), email: email.value.trim().toLowerCase(), phone: phone.value.trim(), class_year: Number(klass.value) || null, house: house.value };
    const entries = active.map((c) => ({ ...base, ...c.read() }));
    for (const e of entries) {
      const problem = validateEntry(e);
      if (problem) { error.textContent = problem; return; }
    }
    submit.disabled = true;
    let saved = 0;
    try {
      for (let i = 0; i < active.length; i++) {
        const e = entries[i];
        if (editing) {
          await rpc('update_entry', { p_code: state.code, p_id: editing.id, p_token: editing.token, p_entry: e });
        } else {
          const r = await rpc('submit_entry', { p_code: state.code, p_entry: e });
          state.mine[r.id] = r.edit_token;
          saveJSON(LS.mine, state.mine);
        }
        saved++;
        active[i].markSaved();
      }
    } catch (e) {
      error.textContent = `${saved ? `${saved} saved, but the next one failed. ` : ''}${e.message}`;
      submit.disabled = false;
      await refreshEntries();
      renderTabs();
      return;
    }
    saveJSON(LS.profile, { name: base.name, email: base.email, phone: base.phone, class_year: base.class_year, house: base.house, airport: entries[0].airport });
    state.editing = null;
    await showTab('groups');
    notify(editing ? 'Changes saved.' : 'You are signed up.', 'good');
  });
}

// ------------------------------------------------------------------- tables
const COLS = [
  { key: 'direction', label: 'Direction', get: (e) => DIRS[e.direction].label },
  { key: 'airport', label: 'Airport', get: (e) => e.airport },
  { key: 'date', label: 'Date', get: (e) => e.flight_date, show: (e) => fmtDate(e.flight_date) },
  { key: 'time', label: 'Time', get: (e) => e.flight_time, show: (e) => fmtTime(e.flight_time) },
  { key: 'wait', label: 'Flexibility', get: (e) => e.wait_minutes, show: (e) => waitLabel(e.wait_minutes) },
  { key: 'name', label: 'Name', get: (e) => e.name, show: (e) => (isMine(e) ? [e.name, h('span', { class: 'you' }, ' (you)')] : e.name) },
  { key: 'class', label: 'Class', get: (e) => e.class_year },
  { key: 'house', label: 'House', get: (e) => e.house },
  { key: 'phone', label: 'Phone', get: (e) => e.phone ?? '', show: phoneCell },
  { key: 'email', label: 'Email', get: (e) => e.email, show: (e) => h('a', { href: `mailto:${e.email}` }, e.email) },
  { key: 'luggage', label: 'Luggage', get: luggageText, multiline: true },
  { key: 'submitted', label: 'Submitted', get: (e) => e.created_at, show: (e) => new Date(e.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) },
];
function entryTable(entries, { sort, onSort, actions, columns = COLS } = {}) {
  const head = h('tr', null,
    columns.map((c) => h('th', {
      class: onSort ? 'sortable' : null,
      onclick: onSort ? () => onSort(c.key) : null,
    }, c.label, sort && sort.key === c.key ? (sort.dir > 0 ? ' ↑' : ' ↓') : '')),
    actions ? h('th', null, '') : null);
  const rows = entries.map((e) =>
    h('tr', { class: isMine(e) ? 'mine' : null },
      columns.map((c) => h('td', { class: c.multiline ? 'multi' : null }, c.show ? c.show(e) : String(c.get(e) ?? ''))),
      actions ? h('td', null, actions(e)) : null));
  return h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, head), h('tbody', null, rows)));
}

function csvText(entries) {
  const cell = (v, safe) => {
    let s = String(v ?? '');
    if (!safe && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
    return `"${s.replace(/"/g, '""')}"`;
  };
  const lines = [COLS.map((c) => cell(c.label, true)).join(',')];
  for (const e of entries) lines.push(COLS.map((c) => cell(c.get(e), c.key === 'phone' || c.key === 'submitted')).join(','));
  return `\ufeff${lines.join('\r\n')}`;
}
function downloadCsv(entries, name) {
  const url = URL.createObjectURL(new Blob([csvText(entries)], { type: 'text/csv;charset=utf-8' }));
  const a = h('a', { href: url, download: `${name.replace(/[^\w\-]+/g, '-')}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function sortEntries(entries, sort) {
  const col = COLS.find((c) => c.key === sort.key) || COLS[2];
  const tie = (a, b) => a.flight_date.localeCompare(b.flight_date) || a.flight_time.localeCompare(b.flight_time);
  return [...entries].sort((a, b) => {
    const x = col.get(a) ?? '';
    const y = col.get(b) ?? '';
    const cmp = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
    return (cmp || tie(a, b)) * sort.dir;
  });
}

function select(options, value, label, onchange) {
  return h('select', { 'aria-label': label, value, onchange: (ev) => onchange(ev.target.value) },
    options.map(([v, l]) => h('option', { value: v }, l)));
}

// ------------------------------------------------------------------- groups
const gFilter = { dir: '', airport: '', date: '' };

function copyButton(label, text) {
  const b = h('button', { type: 'button', class: 'link' }, label);
  b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch { b.textContent = 'Copy failed'; }
    setTimeout(() => { b.textContent = label; }, 1500);
  });
  return b;
}

function memberRow(e) {
  return h('div', { class: isMine(e) ? 'member mine' : 'member' },
    h('div', { class: 'm-time' }, fmtTime(e.flight_time)),
    h('div', { class: 'm-name' },
      h('div', null, e.name, isMine(e) ? h('span', { class: 'you' }, ' (you)') : null),
      h('div', { class: 'quiet small' }, `${e.house}, ${e.class_year}`)),
    h('div', { class: 'm-flex' }, waitLabel(e.wait_minutes)),
    h('div', { class: 'm-lug' }, luggageText(e)),
    h('div', { class: 'm-phone' }, phoneCell(e)),
    h('div', { class: 'm-email' }, h('a', { href: `mailto:${e.email}` }, e.email)));
}

function groupBlock(g) {
  const t1 = fmtTime(isoOfMinutes(g.start).slice(11, 16));
  const t2 = fmtTime(isoOfMinutes(g.end).slice(11, 16));
  const phones = g.members.map((m) => m.phone).filter(Boolean);
  return h('div', { class: 'group' },
    h('div', { class: 'group-head' },
      h('span', { class: 'group-time' }, t1 === t2 ? t1 : `${t1} – ${t2}`),
      h('span', { class: 'group-where' }, `${g.airport}, ${DIRS[g.direction].label.toLowerCase()}, ${g.members.length} people`),
      h('span', { class: 'group-actions' },
        phones.length ? copyButton('Copy phone numbers', phones.join(', ')) : null,
        copyButton('Copy emails', g.members.map((m) => m.email).join(', ')))),
    h('div', { class: 'members-head', 'aria-hidden': 'true' },
      ['Time', 'Name', 'Flexibility', 'Luggage', 'Phone', 'Email'].map((t) => h('div', null, t))),
    g.members.map(memberRow));
}

function renderGroups() {
  const panel = $('#panel-groups');
  if (!state.session) return noSession(panel);
  const all = buildGroups(state.entries);
  const prepared = prepare(state.entries);
  const dates = [...new Set(state.entries.map((e) => e.flight_date))].sort();
  const keep = (g) =>
    (!gFilter.dir || g.direction === gFilter.dir) &&
    (!gFilter.airport || g.airport === gFilter.airport) &&
    (!gFilter.date || g.members.some((m) => m.flight_date === gFilter.date));
  const shown = all.filter(keep);
  const matched = shown.filter((g) => g.members.length > 1);
  const solo = shown.filter((g) => g.members.length === 1).map((g) => g.members[0]);

  const toolbar = h('div', { class: 'toolbar' },
    select([['', 'All directions'], ['to_airport', 'To airport'], ['to_campus', 'To campus']], gFilter.dir, 'Direction', (v) => { gFilter.dir = v; renderGroups(); }),
    select([['', 'All airports'], ...AIRPORTS.map((a) => [a, a])], gFilter.airport, 'Airport', (v) => { gFilter.airport = v; renderGroups(); }),
    select([['', 'All dates'], ...dates.map((d) => [d, fmtDate(d)])], gFilter.date, 'Date', (v) => { gFilter.date = v; renderGroups(); }),
    h('button', { type: 'button', class: 'link', onclick: async () => { await refreshEntries(); renderTabs(); renderGroups(); } }, 'Refresh'));

  // This person's own entries and where they landed.
  const mine = prepared.filter(isMine);
  const yours = mine.length
    ? h('section', { class: 'yours' },
        h('h2', null, 'Your rides'),
        h('ul', null, mine.map((me) => {
          const g = all.find((x) => x.members.some((m) => m.id === me.id));
          const others = compatibleWith(me, prepared).filter((o) => !g.members.some((m) => m.id === o.id));
          const n = g.members.length - 1;
          return h('li', null,
            `${DIRS[me.direction].title}, ${me.airport}, ${fmtDate(me.flight_date)} at ${fmtTime(me.flight_time)}: `,
            n > 0 ? h('span', { class: 'ok' }, `grouped with ${n} other${n > 1 ? 's' : ''}`) : h('span', { class: 'none' }, 'no match yet'),
            others.length ? h('span', { class: 'quiet' }, `. Also within range: ${others.map((o) => o.name).join(', ')}.`) : null);
        })))
    : null;

  const byDate = new Map();
  for (const g of matched) {
    const d = isoOfMinutes(g.start).slice(0, 10);
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(g);
  }
  const days = [...byDate.keys()].sort().map((d) =>
    h('section', { class: 'day' },
      h('h2', { class: 'day-heading' }, fmtDate(d)),
      byDate.get(d).sort((a, b) => a.start - b.start || a.airport.localeCompare(b.airport)).map(groupBlock)));

  fill(panel,
    toolbar,
    yours,
    days.length ? days : h('p', { class: 'empty' }, 'No groups yet.'),
    solo.length
      ? h('details', null, h('summary', null, `Not matched yet (${solo.length})`), entryTable(sortEntries(solo, { key: 'date', dir: 1 })))
      : null);
}

// -------------------------------------------------------------------- sheet
const sheet = { sort: { key: 'date', dir: 1 }, dir: '', airport: '', q: '' };

function filteredEntries(entries, f) {
  const q = f.q.trim().toLowerCase();
  return entries.filter((e) =>
    (!f.dir || e.direction === f.dir) &&
    (!f.airport || e.airport === f.airport) &&
    (!q || `${e.name} ${e.email} ${e.house} ${e.class_year}`.toLowerCase().includes(q)));
}

function renderSheet() {
  const panel = $('#panel-sheet');
  if (!state.session) return noSession(panel);
  const q = h('input', { type: 'text', placeholder: 'Search', 'aria-label': 'Search', value: sheet.q });
  q.addEventListener('input', () => { sheet.q = q.value; renderSheetTable(); });
  const holder = h('div');
  const count = h('span', { class: 'count' });
  const renderSheetTable = () => {
    const r = sortEntries(filteredEntries(state.entries, sheet), sheet.sort);
    count.textContent = `${r.length} of ${state.entries.length} entries`;
    fill(holder, entryTable(r, {
      sort: sheet.sort,
      onSort: (key) => { sheet.sort = { key, dir: sheet.sort.key === key ? -sheet.sort.dir : 1 }; renderSheetTable(); },
    }));
  };
  fill(panel,
    h('div', { class: 'toolbar' },
      select([['', 'All directions'], ['to_airport', 'To airport'], ['to_campus', 'To campus']], sheet.dir, 'Direction', (v) => { sheet.dir = v; renderSheetTable(); }),
      select([['', 'All airports'], ...AIRPORTS.map((a) => [a, a])], sheet.airport, 'Airport', (v) => { sheet.airport = v; renderSheetTable(); }),
      q,
      count,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'link', onclick: async () => { await refreshEntries(); renderTabs(); renderSheet(); } }, 'Refresh'),
      h('button', { type: 'button', class: 'link', onclick: () => downloadCsv(sortEntries(filteredEntries(state.entries, sheet), sheet.sort), state.session.name) }, 'Download CSV')),
    holder);
  renderSheetTable();
}

// --------------------------------------------------------------------- mine
function renderMine() {
  const panel = $('#panel-mine');
  if (!state.session) return noSession(panel);
  const mine = state.entries.filter(isMine);
  if (!mine.length) {
    fill(panel, h('p', { class: 'empty' }, 'No entries from this browser. If you signed up on another device, ask the admin to remove the old entry.'));
    return;
  }
  fill(panel, mine.map((e) =>
    h('div', { class: 'entry' },
      h('h2', { class: 'entry-title' }, `${DIRS[e.direction].title}, ${e.airport}`),
      h('p', null, `${fmtDate(e.flight_date)} at ${fmtTime(e.flight_time)}, flexibility ${waitLabel(e.wait_minutes)}`),
      h('p', { class: 'quiet' }, [e.name, e.class_year, e.house, e.phone ? fmtPhone(e.phone) : null, e.email].filter(Boolean).join(', ')),
      luggageText(e) ? h('p', { class: 'quiet' }, `Luggage: ${luggageText(e)}`) : null,
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'link', onclick: () => { state.editing = { id: e.id, token: state.mine[e.id], entry: e }; showTab('submit'); } }, 'Edit'),
        h('button', { type: 'button', class: 'link danger', onclick: async () => {
          if (!confirm('Delete this entry?')) return;
          try {
            await rpc('delete_entry', { p_code: state.code, p_id: e.id, p_token: state.mine[e.id] });
            delete state.mine[e.id];
            saveJSON(LS.mine, state.mine);
            await refreshEntries();
            renderTabs();
            renderMine();
            notify('Entry deleted.', 'good');
          } catch (err) { notify(err.message); }
        } }, 'Delete')))));
}

// -------------------------------------------------------------------- admin
async function adminLoad() {
  const r = await rpc('admin_list_sessions', { p_admin: state.adminCode });
  state.admin.sessions = r.sessions;
  if (state.admin.viewId) {
    if (!r.sessions.some((s) => s.id === state.admin.viewId)) state.admin.viewId = null;
    else state.admin.entries = (await rpc('admin_list_entries', { p_admin: state.adminCode, p_session: state.admin.viewId })).entries;
  }
}

async function adminAction(fn) {
  try {
    await fn();
    // The active session may have changed, so refresh what everyone sees.
    const r = await rpc('verify_code', { p_code: state.code });
    state.session = r.session;
    $('#session-name').textContent = state.session ? state.session.name : 'No active session';
    await refreshEntries();
    renderTabs();
    renderAdmin();
  } catch (e) {
    notify(e.message);
  }
}

async function renderAdmin() {
  const panel = $('#panel-admin');
  if (!state.adminCode) {
    const code = h('input', { type: 'password', 'aria-label': 'Admin code', autocomplete: 'off' });
    const err = h('p', { class: 'error', role: 'alert' });
    fill(panel, h('form', { class: 'gate', onsubmit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      try {
        await rpc('admin_login', { p_admin: code.value.trim() });
        state.adminCode = code.value.trim();
        sessionStorage.setItem('carpool_admin', state.adminCode);
        renderAdmin();
      } catch (e) { err.textContent = e.message; }
    } }, h('h2', null, 'Admin code'), code,
    h('button', { type: 'submit', class: 'primary' }, 'Log in'), err,
    h('button', { type: 'button', class: 'link', onclick: () => showTab('submit') }, 'Back')));
    return;
  }
  try { await adminLoad(); } catch (e) {
    if (e.code === 'invalid') { state.adminCode = null; sessionStorage.removeItem('carpool_admin'); }
    notify(e.message);
    if (!state.adminCode) return renderAdmin();
  }

  const name = h('input', { type: 'text', maxlength: '80', placeholder: 'Spring Break 2027' });
  const start = h('input', { type: 'date' });
  const end = h('input', { type: 'date' });
  const makeActive = h('input', { type: 'checkbox', checked: true });
  const create = h('form', { class: 'new-session', onsubmit: (ev) => {
    ev.preventDefault();
    if (!name.value.trim()) { notify('Enter a session name.'); return; }
    adminAction(() => rpc('admin_create_session', {
      p_admin: state.adminCode, p_name: name.value, p_start: start.value || null, p_end: end.value || null, p_make_active: makeActive.checked,
    }));
  } },
    h('h3', null, 'New session'),
    h('div', { class: 'fields' },
      h('label', null, 'Name', name),
      h('label', null, 'First date (optional)', start),
      h('label', null, 'Last date (optional)', end)),
    h('div', { class: 'row', style: 'margin-top:16px' },
      h('label', { class: 'check' }, makeActive, 'Make active'),
      h('button', { type: 'submit', class: 'primary' }, 'Create session')));

  const sessions = state.admin.sessions.map((s) =>
    h('div', { class: 'entry' },
      h('h2', { class: 'entry-title' }, s.name, s.is_active ? h('span', { class: 'quiet' }, ' (active)') : null),
      h('p', { class: 'quiet' }, `${s.entry_count} entries${s.start_date || s.end_date ? `, ${s.start_date || '…'} to ${s.end_date || '…'}` : ''}`),
      h('div', { class: 'row' },
        s.is_active ? null : h('button', { type: 'button', class: 'link', onclick: () => adminAction(() => rpc('admin_set_active', { p_admin: state.adminCode, p_id: s.id })) }, 'Make active'),
        h('button', { type: 'button', class: 'link', onclick: () => { state.admin.viewId = state.admin.viewId === s.id ? null : s.id; adminAction(async () => {}); } }, state.admin.viewId === s.id ? 'Hide entries' : 'View entries'),
        h('button', { type: 'button', class: 'link danger', onclick: () => {
          if (!confirm(`Delete "${s.name}" and all ${s.entry_count} entries? This cannot be undone.`)) return;
          adminAction(() => rpc('admin_delete_session', { p_admin: state.adminCode, p_id: s.id }));
        } }, 'Delete session'))));

  const viewing = state.admin.sessions.find((s) => s.id === state.admin.viewId);
  const entries = viewing
    ? h('div', { class: 'new-session' },
        h('div', { class: 'row admin-bar' }, h('h3', null, `Entries in ${viewing.name}`), h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'link', onclick: () => downloadCsv(sortEntries(state.admin.entries, { key: 'date', dir: 1 }), viewing.name) }, 'Download CSV')),
        entryTable(sortEntries(state.admin.entries, { key: 'date', dir: 1 }), {
          actions: (e) => h('button', { type: 'button', class: 'link danger', onclick: () => {
            if (confirm(`Delete ${e.name}'s ${DIRS[e.direction].label.toLowerCase()} entry?`)) adminAction(() => rpc('admin_delete_entry', { p_admin: state.adminCode, p_id: e.id }));
          } }, 'Delete'),
        }))
    : null;

  fill(panel,
    h('div', { class: 'row admin-bar' }, h('h2', null, 'Sessions'), h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'link', onclick: () => showTab('submit') }, 'Back'),
      h('button', { type: 'button', class: 'link', onclick: () => { state.adminCode = null; sessionStorage.removeItem('carpool_admin'); renderAdmin(); } }, 'Log out')),
    sessions, create, entries);
}

boot();
