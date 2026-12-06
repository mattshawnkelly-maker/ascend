// Fit: a private fitness dashboard. All data arrives from api.php after sign-in and lives in memory only
// (nothing health-related is written to localStorage or the service-worker cache).
// Bump ?v= when progress.js changes (the service worker serves cached static files first, then refreshes them).
import { suggest, liftTrends, targetReps } from './progress.js?v=1';
const BASE = '/fit/';
// The app's name has one home: manifest.webmanifest (the server copies it into <title>).
const APP_NAME = document.title || 'Ascend';
const S = { csrf: '', authed: false, hasPasskey: false, data: null, tab: 'today', logDay: null, range: 90, draft: null, showAnyway: false, planOpen: null,
  queue: [], timers: {}, rest: null, edit: null, lastAt: {} };
const app = document.getElementById('app');

// ---------- tiny DOM helpers (no innerHTML anywhere: everything is text nodes) ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
function toast(msg, bad) {
  const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), 3800);
}

// ---------- dates (plain YYYY-MM-DD strings; Date objects pinned to local noon) ----------
const D = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d, 12); };
const iso = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
const addDays = (s, n) => { const d = D(s); d.setDate(d.getDate() + n); return iso(d); };
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const nice = (s) => { const d = D(s); return `${WD[d.getDay()]} ${MO[d.getMonth()]} ${d.getDate()}`; };
const monday = (s) => addDays(s, -((D(s).getDay() + 6) % 7));
const daysBetween = (a, b) => Math.round((D(b) - D(a)) / 86400000);
const today = () => S.data.today;
const fmtTime = (sec) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
const num = (v) => (v == null ? '' : String(+(+v).toFixed(1)));

// ---------- api ----------
async function api(action, body, retried) {
  let res;
  try {
    res = await fetch(`${BASE}api.php?action=${action}`, body === undefined
      ? { credentials: 'same-origin', cache: 'no-store' }
      : { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': S.csrf }, body: JSON.stringify(body) });
  } catch {
    const e = new Error('No connection. Try again when you are back online.');
    e.offline = true;
    throw e;
  }
  let j = null;
  try { j = await res.json(); } catch { /* not json */ }
  if (res.status === 403 && j && j.csrf && !retried) { await loadState(); return api(action, body, true); }
  if (res.status === 401 && S.authed && !action.startsWith('passkey_login') && action !== 'login') {
    S.authed = false; S.data = null; render();
    const e = new Error('Signed out. Sign in again.');
    e.auth = true;
    throw e;
  }
  if (!res.ok || !j || j.ok === false) throw new Error((j && j.error) || 'Something went wrong.');
  return j;
}
async function loadState() {
  const st = await api('state');
  S.csrf = st.csrf; S.authed = st.authed; S.hasPasskey = st.has_passkey;
  return st;
}
async function loadData() {
  S.data = await api('data');
  for (const q of S.queue) applyLocal(q.action, q.body); // writes still waiting for a connection stay visible
  if (S.queue.length) setTimeout(flush, 0);
  if (!S.logDay) S.logDay = today();
}

// ---------- passkeys ----------
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (str) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer;
// The server sends binary fields as base64url strings: turn the ones WebAuthn wants as bytes back into buffers.
function unbin(pk) {
  const o = { ...pk, challenge: unb64u(pk.challenge) };
  if (pk.user) o.user = { ...pk.user, id: unb64u(pk.user.id) };
  for (const k of ['excludeCredentials', 'allowCredentials']) if (Array.isArray(pk[k])) o[k] = pk[k].map((c) => ({ ...c, id: unb64u(c.id) }));
  return o;
}
const canPasskey = () => !!(window.PublicKeyCredential && navigator.credentials);
async function passkeyLogin() {
  const o = await api('passkey_login_options', {});
  const cred = await navigator.credentials.get({ publicKey: unbin(o.publicKey) });
  const r = cred.response;
  const st = await api('passkey_login_finish', { id: b64u(cred.rawId), clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.authenticatorData), signature: b64u(r.signature), userHandle: r.userHandle ? b64u(r.userHandle) : '' });
  S.csrf = st.csrf; S.authed = st.authed; S.hasPasskey = true;
}
async function passkeyAdd() {
  const o = await api('passkey_reg_options', {});
  const cred = await navigator.credentials.create({ publicKey: unbin(o.publicKey) });
  const r = await api('passkey_reg_finish', { clientDataJSON: b64u(cred.response.clientDataJSON), attestationObject: b64u(cred.response.attestationObject) });
  S.data.passkeys = r.passkeys; S.hasPasskey = true;
}
const waCancelled = (e) => e && (e.name === 'NotAllowedError' || e.name === 'AbortError');

// ---------- plan / log logic ----------
const plan = () => S.data.plan || { days: {}, exercises: {}, mobility: { items: [] }, knee: { swap_at: 4, stop_at: 7 } };
const logs = () => S.data.logs || {};
const EX = (id) => plan().exercises[id] || { name: id, cue: '' };
const isTraining = (def) => !!def && (def.kind === 'strength' || def.kind === 'run' || def.kind === 'assess');
const completed = (log) => !!log && (log.status === 'done' || log.status === 'partial');
/** Logged on Today (any item checked or with actuals) counts as showing up, like "partial" on the Log tab. */
const inlineLogged = (log) => !!log && !!log.items && Object.values(log.items).some((x) => x && (x.done || (x.sets && x.sets.length) || x.val != null || x.l != null || x.r != null || x.pick));
/** A planned day counts as done when it was logged that day, or made up later (another day's log points at it). */
function dayDone(day) {
  if (completed(logs()[day]) && !logs()[day].src) return true;
  if (inlineLogged(logs()[day]) && !logs()[day].src) return true;
  return Object.values(logs()).some((l) => l.src === day && completed(l));
}
/** Latest knee rating that should steer `day`: that day's pre-session rating, else the newest rating from the 3 days before. */
function kneeFor(day) {
  const t = logs()[day];
  if (t && t.knee_pre != null) return { v: t.knee_pre, from: day };
  for (let i = 1; i <= 3; i++) {
    const d = addDays(day, -i), l = logs()[d];
    if (l && (l.knee != null || l.knee_pre != null)) return { v: l.knee != null ? l.knee : l.knee_pre, from: d };
  }
  return null;
}
/** Earliest unfinished, non-optional training day earlier this week (offered on recovery days when the body says go). */
function makeupFor(day) {
  for (let d = monday(day); d < day; d = addDays(d, 1)) {
    const def = plan().days[d];
    if (def && (def.kind === 'strength' || def.kind === 'run') && !def.optional && !dayDone(d)) return d;
  }
  return null;
}
/** What the Log tab shows for a day: the planned session, or the made-up one the saved log points at. */
function sessionFor(day, src) {
  const from = src || (logs()[day] && logs()[day].src) || null;
  return { def: plan().days[from || day] || null, src: from };
}
function readinessView() {
  const hl = S.data.health, r = hl && hl.readiness;
  if (!r) return { state: 'none' };
  const age = daysBetween(r.date, today());
  // Only today's numbers may change today's plan. Anything older: the scheduled plan stands as written.
  return { state: age === 0 ? 'ok' : 'stale', r, age };
}
function decisionFor(day) {
  const rv = readinessView(), k = kneeFor(day), stop = plan().knee.stop_at, swap = plan().knee.swap_at;
  let dec = rv.state === 'ok' ? rv.r.decision : 'feel';
  if (k && k.v >= stop) dec = 'recover';
  return { dec, knee: k, swaps: !!k && k.v >= swap, kneeStop: !!k && k.v >= stop, rv };
}
function swapItem(item, on) {
  const e = EX(item.ex);
  return on && e.swap ? { ...item, ex: e.swap, was: item.ex } : item;
}
function targetText(it) {
  const u = it.unit === 'sec' ? ' s' : it.unit === 'm' ? ' m' : '';
  return `${it.sets} × ${it.reps}${u}`;
}
function ytLink(id, label) {
  const e = EX(id);
  const url = e.yt ? `https://www.youtube.com/watch?v=${encodeURIComponent(e.yt.id)}` : `https://www.youtube.com/results?search_query=${encodeURIComponent(e.q || e.name)}`;
  return h('a', { class: 'demo', href: url, target: '_blank', rel: 'noopener noreferrer', title: e.yt ? `${e.yt.title} · ${e.yt.ch}` : 'Search YouTube', 'aria-label': `Demo video: ${e.name}` }, label || '▶ Demo');
}
function mobilityStreak() {
  let n = 0, d = today();
  if (!(logs()[d] && logs()[d].mobility)) d = addDays(d, -1);
  while (logs()[d] && logs()[d].mobility) { n++; d = addDays(d, -1); }
  return n;
}
function weekSessions(day) {
  let done = 0, planned = 0;
  const m = monday(day);
  for (let i = 0; i < 7; i++) {
    const d = addDays(m, i), def = plan().days[d];
    if (def && (def.kind === 'strength' || def.kind === 'run' || def.kind === 'assess')) { planned++; if (dayDone(d)) done++; }
  }
  return { done, planned };
}
function summarize(def, log, swapped) {
  const out = [];
  if (!def) return out;
  (def.blocks || []).forEach((b, bi) => b.items.forEach((raw, ii) => {
    const got = log && log.items && log.items[`${bi}.${ii}`];
    if (raw.ask) {
      if (!got) return;
      const v = raw.ask === 'lr' ? `L ${num(got.l) || '–'} / R ${num(got.r) || '–'}` : raw.ask === 'pick' ? got.pick : num(got.val);
      out.push({ name: raw.label, plan: '', did: `${v}${raw.unit && raw.ask !== 'pick' ? ' ' + raw.unit : ''}` });
      return;
    }
    if (/^Warm-up/.test(b.title)) return;
    const it = swapItem(raw, swapped);
    const sets = got && got.sets;
    let did = '–';
    if (sets && sets.length) {
      const reps = sets.map((s) => (s[0] == null ? '?' : num(s[0]))).join(', ');
      const wts = [...new Set(sets.map((s) => s[1]).filter((w) => w != null))];
      did = `${sets.length} set${sets.length > 1 ? 's' : ''}: ${reps}${it.unit === 'sec' ? ' s' : ''}${wts.length ? ' @ ' + wts.map(num).join('/') + ' lb' : ''}`;
    }
    out.push({ name: EX(it.ex).name, plan: targetText(it), did });
  }));
  if (def.run) {
    const r = log && log.run;
    let did = '–';
    if (r && r.mi) did = `${num(r.mi)} mi${r.sec ? ` in ${fmtTime(r.sec)} (${fmtTime(r.sec / r.mi)}/mi)` : ''}${r.rpe ? `, effort ${r.rpe}/10` : ''}`;
    out.push({ name: def.run.type, plan: `${num(def.run.mi)} mi`, did });
  }
  return out;
}

// ---------- views: shared pieces ----------
/** Manual fallback when the automatic Health Auto Export sync misses: ask the server to re-run the Drive import, or upload the file. */
function syncTools() {
  const sy = S.data.sync || {};
  const pend = (sy.pending_uploads || []).length, req = sy.requested_at && (!sy.synced_at || sy.requested_at > sy.synced_at);
  const file = h('input', { type: 'file', accept: '.json,application/json', class: 'sr-only', id: 'hae-file', 'aria-label': 'Health Auto Export file',
    onchange: async (ev) => {
      const f = ev.target.files && ev.target.files[0]; if (!f) return;
      if (f.size > 12 * 1024 * 1024) { toast('That file is over 12 MB.', true); return; }
      try {
        const res = await fetch(`${BASE}api.php?action=hae_upload&name=${encodeURIComponent(f.name)}`, { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': S.csrf }, body: await f.text() });
        let j = null; try { j = await res.json(); } catch { /* not json */ }
        if (!res.ok || !j || !j.ok) throw new Error((j && j.error) || 'Upload failed.');
        S.data.sync = j.sync; toast(`Got ${nice(j.day)}. Importing in the next few minutes.`); render();
      } catch (e) { toast(e.message, true); }
    } });
  return h('div', { class: 'sync-tools', 'data-sync': 'tools' },
    h('div', { class: 'demo-row' },
      h('button', { class: 'btn small', 'data-sync': 'now', onclick: async (ev) => { ev.target.disabled = true; try { const j = await api('sync_request', {}); S.data.sync = j.sync; toast('Sync requested. New numbers in about 5 minutes.'); } catch (e) { toast(e.message, true); } render(); } }, 'Sync now'),
      h('label', { class: 'btn small ghost', for: 'hae-file' }, 'Upload health data'), file),
    req || pend ? h('p', { class: 'muted small', 'data-sync': 'pending' }, `Sync requested${pend ? ` (${pend} file${pend > 1 ? 's' : ''} waiting)` : ''}. Your checks are safe either way.`) : null);
}

/** Check one item off: server merges it into the day's log, last write wins per key (same API an automation service uses). */
async function setItem(day, key, done) {
  write('item_set', { day, key, done, at: stamp(day + '|' + key) });
  return true;
}
const itemDone = (day, key) => { const l = logs()[day]; return key === 'mobility' ? !!(l && l.mobility) : !!(l && l.items && l.items[key] && l.items[key].done); };
function itemCheck(day, key, name) {
  return h('input', { type: 'checkbox', class: 'item-check', 'data-key': key, 'aria-label': `Done: ${name}`, checked: itemDone(day, key),
    onchange: async (ev) => { ev.target.disabled = true; if (await setItem(day, key, ev.target.checked)) { if (key === 'mobility' && ev.target.checked) toast('Ten minutes banked.'); render(); } else ev.target.disabled = false; } });
}
// ---------- inline logging on Today: offline write queue, timers, set logger ----------
// Writes go through a queue held in memory only (health data never touches device storage). Each write is applied to the
// in-memory log at once, then sent; with no signal it waits and is retried when the connection comes back. Every write carries
// its own `at`, and the server keeps the newer one per key, so replaying a queued write is always safe.
const ACTUALS = ['sets', 'val', 'l', 'r', 'pick', 'ex', 'rpe', 'ts', 'rest'];
const isoS = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** Strictly increasing whole-second time per key: the server treats an equal time as a no-op. */
function stamp(id) {
  let t = Math.floor(Date.now() / 1000) * 1000;
  if (t <= (S.lastAt[id] || 0)) t = S.lastAt[id] + 1000;
  S.lastAt[id] = t;
  return isoS(t);
}
function applyLocal(action, b) {
  if (!S.data) return;
  S.data.logs = S.data.logs || {};
  const L = (S.data.logs[b.day] = S.data.logs[b.day] || {});
  if (action === 'item_set' && b.key === 'mobility') { if (b.done) L.mobility = true; else delete L.mobility; L.mobility_t = b.at; }
  else if (action === 'item_set') { L.items = L.items || {}; L.items[b.key] = { ...(L.items[b.key] || {}), done: b.done, t: b.at }; }
  else if (action === 'item_put') {
    L.items = L.items || {};
    const o = { ...(L.items[b.key] || {}) };
    for (const k of ACTUALS) delete o[k];
    Object.assign(o, JSON.parse(JSON.stringify(b.item)), { u: b.at });
    if (b.done != null) { o.done = b.done; o.t = b.at; }
    L.items[b.key] = o;
  } else if (action === 'note_set') { if (b.note) L.notes = b.note; else delete L.notes; L.notes_t = b.at; }
}
function write(action, body) {
  applyLocal(action, body);
  const id = `${action}|${body.day}|${body.key || ''}`;
  S.queue = S.queue.filter((q) => q.id !== id); // same key: the newer write replaces the queued one
  S.queue.push({ id, action, body });
  syncPill();
  flush();
}
let flushing = false;
async function flush() {
  if (flushing || !S.queue.length || !S.authed) return;
  flushing = true;
  try {
    while (S.queue.length) {
      const q = S.queue[0];
      try {
        const r = await api(q.action, q.body);
        S.queue = S.queue.filter((x) => x !== q);
        // Take the server's copy unless more writes for that day are still waiting (they are already applied locally).
        if (!S.queue.some((x) => x.body.day === q.body.day)) { if (r.log) S.data.logs[q.body.day] = r.log; else delete S.data.logs[q.body.day]; }
      } catch (e) {
        if (e.offline || e.auth) break; // keep it: retried when back online / signed in
        S.queue = S.queue.filter((x) => x !== q);
        toast(e.message, true);
        loadData().then(render).catch(() => {}); // refused: show what the server really has
      }
    }
  } finally { flushing = false; syncPill(); }
}
window.addEventListener('online', () => flush());
setInterval(() => { if (S.queue.length) flush(); }, 15000);
window.addEventListener('beforeunload', (ev) => { if (S.queue.length) { ev.preventDefault(); ev.returnValue = ''; } });
function syncPill() {
  const el = document.getElementById('sync-pill');
  if (!el) return;
  const n = S.queue.length;
  el.hidden = !n;
  el.textContent = n ? `${n} change${n > 1 ? 's' : ''} waiting for a connection · keep the app open, they sync on their own` : '';
}

const logItem = (day, key) => { const l = logs()[day]; return (l && l.items && l.items[key]) || {}; };
const actualOf = (o) => { const a = {}; for (const k of ACTUALS) if (o[k] != null) a[k] = JSON.parse(JSON.stringify(o[k])); return a; };
function putItem(day, key, item, done) {
  const b = { day, key, item, at: stamp(day + '|' + key) };
  if (done != null) b.done = done;
  write('item_put', b);
  render();
}
const parseNum = (v) => { const x = String(v).trim().replace(',', '.'); return x === '' || isNaN(+x) ? null : +x; };
function numBox(value, label, onSet, ph) {
  return h('input', { class: 'in num-in', type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: ph || '–', 'aria-label': label, value: value == null ? '' : num(value),
    onchange: (ev) => onSet(parseNum(ev.target.value)) });
}
const vibrate = (p) => { try { if (navigator.vibrate) navigator.vibrate(p); } catch { /* not supported */ } };

// timers: count-up stopwatches for holds / balance (auto-stop at the test's cap), one rest countdown between sets
const elapsed = (tm) => Math.floor((Date.now() - tm.start) / 1000);
function startTimer(id, opt, onStop) { S.timers[id] = { start: Date.now(), cap: opt.cap || null, target: opt.target || null, buzzed: false, onStop }; render(); }
function stopTimer(id) {
  const tm = S.timers[id];
  if (!tm) return;
  delete S.timers[id];
  tm.onStop(Math.max(0, tm.cap ? Math.min(tm.cap, elapsed(tm)) : elapsed(tm)));
}
function timerBtn(id, label, opt, onStop) {
  const tm = S.timers[id];
  return h('button', { type: 'button', class: 'btn small timer' + (tm ? ' on' : ''), 'data-timer': id, 'aria-label': `${tm ? 'Stop' : 'Start'} timer: ${label}`,
    onclick: () => (S.timers[id] ? stopTimer(id) : startTimer(id, opt, onStop)) }, tm ? `■ ${elapsed(tm)} s` : '▶ Timer');
}
function startRest(sec, label) { S.rest = sec > 0 ? { end: Date.now() + sec * 1000, sec, label, buzzed: false } : null; }
function restBar() {
  if (!S.rest || S.tab !== 'today') return null;
  return h('div', { class: 'rest-bar', role: 'timer', 'aria-live': 'off' },
    h('span', { class: 'rest-t', 'data-rest': '1' }, restText()),
    h('button', { type: 'button', class: 'btn small ghost', onclick: () => { S.rest = null; render(); } }, 'Hide'));
}
function restText() {
  const left = Math.ceil((S.rest.end - Date.now()) / 1000);
  return left > 0 ? `Rest ${fmtTime(left)} · next: ${S.rest.label}` : `Rest done (${fmtTime(S.rest.sec)}): next set of ${S.rest.label}`;
}
setInterval(() => {
  for (const [id, tm] of Object.entries(S.timers)) {
    const sec = elapsed(tm);
    if (tm.cap && sec >= tm.cap) { vibrate([200, 100, 200]); stopTimer(id); continue; }
    if (tm.target && sec >= tm.target && !tm.buzzed) { tm.buzzed = true; vibrate([200, 100, 200]); }
    const el = document.querySelector(`[data-timer="${CSS.escape(id)}"]`);
    if (el) el.textContent = `■ ${sec} s`;
  }
  if (S.rest) {
    if (!S.rest.buzzed && Date.now() >= S.rest.end) { S.rest.buzzed = true; vibrate([300, 120, 300]); }
    const el = document.querySelector('[data-rest]');
    if (el) el.textContent = restText();
  }
}, 250);

/** Inputs for an assessment question (num / lr / pick), saved into the same items[key].val | l | r | pick the Log tab uses. */
function askInline(day, key, raw) {
  const g = logItem(day, key), timed = raw.unit === 's', cap = +((/\((?:max|cap) (\d+)\)/.exec(raw.label) || [])[1] || 0) || null;
  const save = (patch) => {
    const a = { ...actualOf(logItem(day, key)), ...patch };
    for (const k of Object.keys(a)) if (a[k] == null) delete a[k];
    putItem(day, key, a, a.val != null || a.l != null || a.r != null || a.pick != null);
  };
  if (raw.ask === 'pick') {
    return h('div', { class: 'picks' }, raw.options.map((o) => h('button', { type: 'button', class: 'pick' + (g.pick === o ? ' on' : ''), 'aria-pressed': g.pick === o ? 'true' : 'false',
      onclick: () => save({ pick: g.pick === o ? null : o }) }, o)));
  }
  const one = (field, label) => [numBox(g[field], label, (v) => save({ [field]: v })),
    timed ? timerBtn(`${day}|${key}|${field}`, label, { cap }, (sec) => save({ [field]: sec })) : null];
  if (raw.ask === 'lr') {
    return h('div', { class: 'ask-in' }, ['l', 'r'].map((s) => h('span', { class: 'side' }, h('span', { class: 'unit' }, s.toUpperCase()), one(s, `${raw.label}, ${s === 'l' ? 'left' : 'right'}`))), h('span', { class: 'unit' }, raw.unit || ''));
  }
  return h('div', { class: 'ask-in' }, one('val', raw.label), h('span', { class: 'unit' }, raw.unit || ''));
}

/**
 * One chip per planned set. Tap an open chip = done as planned (target × suggested weight); hold times start/stop a timer.
 * Tap a logged chip, or long-press any chip = edit reps / weight. Each logged set records its time and the rest since the last one.
 */
function setLogger(day, key, it, o) {
  const g = logItem(day, key), sets = (g.sets || []).filter((x) => x), tgt = targetReps(it.reps), isSec = it.unit === 'sec';
  const unitS = isSec ? ' s' : it.unit === 'm' ? ' m' : '';
  const name = EX(it.ex).name;
  const lastW = [...sets].reverse().map((x) => x[1]).find((x) => x != null);
  const wt = it.load ? (lastW != null ? lastW : o.sugg && o.sugg.lb != null ? o.sugg.lb : null) : null;
  const logSet = (idx, reps, w) => {
    const cur = actualOf(logItem(day, key)), now = Date.now();
    cur.sets = (cur.sets || []).filter((x) => x); cur.ts = cur.ts || []; cur.rest = cur.rest || [];
    const s = Math.min(idx, cur.sets.length);
    cur.sets[s] = [reps, w];
    if (!cur.ts[s]) cur.ts[s] = isoS(now);
    const prev = s > 0 && cur.ts[s - 1] ? Date.parse(cur.ts[s - 1]) : null;
    if (cur.rest[s] == null) cur.rest[s] = prev ? Math.min(3600, Math.max(0, Math.round((now - prev) / 1000))) : null;
    for (let x = 0; x < cur.sets.length; x++) { if (cur.ts[x] === undefined) cur.ts[x] = null; if (cur.rest[x] === undefined) cur.rest[x] = null; }
    if (o.swapEx) cur.ex = o.swapEx;
    const full = cur.sets.length >= o.planned;
    if (s < o.planned - 1 && !o.warm) startRest(o.rest, name); else if (full) S.rest = null;
    putItem(day, key, cur, full ? true : undefined);
  };
  const chips = [];
  for (let s = 0; s < Math.max(o.planned, sets.length); s++) {
    const got = sets[s], tid = `${day}|${key}|set${s}`, tm = S.timers[tid];
    const label = got ? `${num(got[0])}${unitS}${got[1] != null ? ` × ${num(got[1])}` : ''}` : `${tgt != null ? tgt : it.reps}${unitS}${wt != null ? ` × ${num(wt)}` : ''}`;
    let pressT = null, longed = false;
    chips.push(h('button', { type: 'button', class: 'set-chip' + (got ? ' on' : '') + (tm ? ' running' : '') + (S.edit && S.edit.key === key && S.edit.day === day && S.edit.s === s ? ' editing' : ''),
      'data-set': String(s), 'data-timer': tm ? tid : null, 'aria-label': `${name}, set ${s + 1}: ${got ? 'logged ' + label + '. Tap to edit' : isSec ? 'tap to start the timer' : 'tap if done as planned, hold to change'}`,
      onpointerdown: () => { longed = false; pressT = setTimeout(() => { longed = true; S.edit = { day, key, s }; render(); }, 550); },
      onpointerup: () => clearTimeout(pressT), onpointerleave: () => clearTimeout(pressT), oncontextmenu: (ev) => ev.preventDefault(),
      onclick: () => {
        if (longed) { longed = false; return; }
        if (got || (tgt == null && !isSec)) { S.edit = { day, key, s }; render(); return; }
        if (isSec) { if (S.timers[tid]) stopTimer(tid); else startTimer(tid, { target: tgt }, (sec) => logSet(s, sec, wt)); return; }
        logSet(s, tgt, wt);
      } }, tm ? `■ ${elapsed(tm)} s` : label));
  }
  const out = [h('div', { class: 'set-chips', role: 'group', 'aria-label': `${name} sets` }, chips)];
  if (S.edit && S.edit.day === day && S.edit.key === key) {
    const s = S.edit.s, got = sets[s] || [tgt, wt];
    let reps = got[0], w = got[1];
    out.push(h('div', { class: 'set-edit' },
      h('span', { class: 'unit' }, `Set ${s + 1}`),
      numBox(reps, `${name}, set ${s + 1}, ${isSec ? 'seconds' : it.unit === 'm' ? 'metres' : 'reps'}`, (v) => { reps = v; }, String(tgt != null ? tgt : '')), h('span', { class: 'unit' }, isSec ? 's' : it.unit === 'm' ? 'm' : 'reps'),
      it.load ? [numBox(w, `${name}, set ${s + 1}, weight in pounds`, (v) => { w = v; }, 'lb'), h('span', { class: 'unit' }, 'lb')] : null,
      h('button', { type: 'button', class: 'btn small', onclick: () => {
        S.edit = null;
        if (reps == null && w == null) { render(); return; }
        if (s < sets.length) { const cur = actualOf(logItem(day, key)); cur.sets = cur.sets.filter((x) => x); cur.sets[s] = [reps, w]; if (o.swapEx) cur.ex = o.swapEx; putItem(day, key, cur, cur.sets.length >= o.planned ? true : undefined); } else logSet(s, reps, w);
      } }, 'Save'),
      s < sets.length ? h('button', { type: 'button', class: 'btn small ghost', onclick: () => {
        S.edit = null;
        const cur = actualOf(logItem(day, key)); cur.sets = (cur.sets || []).filter((x) => x);
        for (const k of ['sets', 'ts', 'rest']) if (Array.isArray(cur[k])) cur[k].splice(s, 1);
        for (const k of ['sets', 'ts', 'rest']) if (Array.isArray(cur[k]) && !cur[k].some((x) => x != null)) delete cur[k];
        putItem(day, key, cur, logItem(day, key).done && (cur.sets || []).length < o.planned ? false : undefined);
      } }, 'Remove set') : null,
      h('button', { type: 'button', class: 'link', onclick: () => { S.edit = null; render(); } }, 'Cancel')));
  }
  if (!o.warm && !isSec && sets.length) {
    out.push(h('label', { class: 'rpe' }, 'Last set RPE (optional)',
      numBox(g.rpe, `${name}, RPE of the last set, 1 to 10`, (v) => { const cur = actualOf(logItem(day, key)); if (v == null) delete cur.rpe; else if (v >= 1 && v <= 10) cur.rpe = v; else { toast('RPE is 1 to 10.', true); return; } putItem(day, key, cur); }, '1-10')));
  }
  return out;
}

/** Today's row for one plan item: plan on the left, the actual recorded right there. */
function inlineRow(day, bi, ii, raw, it, b, ctx) {
  const key = `${bi}.${ii}`, g = logItem(day, key), e = EX(it.ex), warm = /^Warm-up/.test(b.title);
  const done = !!g.done;
  if (raw.ask) {
    return h('li', { class: 'item inline' + (done ? ' done' : ''), 'data-key': key },
      h('div', { class: 'item-top' }, h('label', { class: 'hit' }, itemCheck(day, key, raw.label)),
        h('div', { class: 'item-main' }, h('div', { class: 'item-name' }, raw.label), raw.note || e.cue ? h('div', { class: 'item-sub' }, raw.note || e.cue) : null),
        ytLink(raw.ex)),
      askInline(day, key, raw));
  }
  const planned = ctx.dec === 'easy' && !warm && it.sets > 1 ? it.sets - 1 : it.sets;
  const sugg = it.load && !warm ? suggest(it.ex, day, { plan: plan(), logs: logs(), dec: ctx.dec, score: ctx.score, knee: ctx.knee, swapAt: plan().knee.swap_at, day }) : null;
  const tgt = targetReps(it.reps), sets = (g.sets || []).filter((x) => x);
  const lastW = [...sets].reverse().map((x) => x[1]).find((x) => x != null);
  const wt = it.load ? (lastW != null ? lastW : sugg && sugg.lb != null ? sugg.lb : null) : null;
  const trend = it.load && sets.length ? ctx.trends.find((x) => x.ex === it.ex && x.last.day === day) : null;
  const rest = it.unit === 'sec' ? 60 : it.load ? (LIFT_LOWER.has(it.ex) ? 120 : 90) : 60;
  const check = h('input', { type: 'checkbox', class: 'item-check', 'data-key': key, 'aria-label': `Done as planned: ${e.name}`, checked: done,
    onchange: (ev) => {
      const cur = actualOf(logItem(day, key));
      if (ev.target.checked && tgt != null) {
        cur.sets = (cur.sets || []).filter((x) => x); cur.ts = cur.ts || []; cur.rest = cur.rest || [];
        const now = isoS(Date.now());
        for (let s = cur.sets.length; s < planned; s++) { cur.sets[s] = [tgt, wt]; cur.ts[s] = now; cur.rest[s] = null; }
        if (it.was) cur.ex = it.ex;
      }
      putItem(day, key, cur, ev.target.checked);
    } });
  return h('li', { class: 'item inline' + (done ? ' done' : ''), 'data-key': key },
    h('div', { class: 'item-top' }, h('label', { class: 'hit' }, check),
      h('div', { class: 'item-main' },
        h('div', { class: 'item-name' }, e.name, it.was ? h('span', { class: 'tag knee' }, `knee swap for ${EX(it.was).name.toLowerCase()}`) : null,
          trend && trend.badge ? h('span', { class: 'tag pr' }, trend.badge === 'PR' ? 'PR' : 'Beat last time') : null),
        h('div', { class: 'item-sub' }, h('b', {}, targetText(it)), planned < it.sets ? ` (easy: ${planned})` : '', it.note ? ` · ${it.note}` : '', ' · ', e.cue)),
      ytLink(it.ex)),
    sugg ? h('p', { class: 'reason' + (sugg.change === 'up' ? ' up' : sugg.change === 'deload' || sugg.change === 'rest' ? ' down' : '') }, sugg.reason) : null,
    setLogger(day, key, it, { planned, sugg, swapEx: it.was ? it.ex : null, warm, rest }));
}
const LIFT_LOWER = new Set(['goblet_squat', 'box_squat', 'split_squat', 'reverse_lunge', 'step_up', 'rdl', 'hip_thrust', 'kb_swing', 'sl_glute_bridge']);

function sessionBody(def, swapped, checkDay) {
  const out = [];
  let ctx = null;
  if (checkDay) { const dd = decisionFor(checkDay); ctx = { dec: dd.dec, score: dd.rv.state === 'ok' ? dd.rv.r.score : null, knee: dd.knee ? dd.knee.v : null, trends: liftTrends(plan(), logs()) }; }
  for (const [bi, b] of (def.blocks || []).entries()) {
    out.push(h('h4', { class: 'block-title' }, b.title));
    if (b.note) out.push(h('p', { class: 'muted small' }, b.note));
    out.push(h('ul', { class: 'items' }, b.items.map((raw, ii) => {
      const it = raw.ask ? raw : swapItem(raw, swapped), e = EX(it.ex);
      if (checkDay) return inlineRow(checkDay, bi, ii, raw, it, b, ctx);
      return h('li', { class: 'item' + (checkDay && itemDone(checkDay, `${bi}.${ii}`) ? ' done' : '') },
        checkDay ? itemCheck(checkDay, `${bi}.${ii}`, raw.ask ? raw.label : e.name) : null,
        h('div', { class: 'item-main' },
          h('div', { class: 'item-name' }, raw.ask ? raw.label : e.name, it.was ? h('span', { class: 'tag knee' }, `knee swap for ${EX(it.was).name.toLowerCase()}`) : null),
          h('div', { class: 'item-sub' }, raw.ask ? (raw.note || e.cue) : [h('b', {}, targetText(it)), it.note ? ` · ${it.note}` : '', ' · ', e.cue])),
        ytLink(it.ex));
    })));
  }
  if (def.run) {
    const kneeRun = swapped && def.kind !== 'assess';
    out.push(h('h4', { class: 'block-title' }, def.blocks ? 'Run' : def.run.type));
    out.push(h('div', { class: 'run-box' },
      h('div', { class: 'run-mi' }, `${num(def.run.mi)} mi`),
      h('p', {}, def.run.detail),
      kneeRun ? h('p', { class: 'knee-note' }, plan().knee.run_swap) : null,
      h('div', { class: 'demo-row' }, (def.run.ex || []).concat(kneeRun ? ['run_walk'] : []).map((id) => ytLink(id, `▶ ${EX(id).name}`)))));
  }
  return out;
}
function kneePicker(value, onPick, label) {
  return h('div', { class: 'knee-pick', role: 'group', 'aria-label': label },
    Array.from({ length: 11 }, (_, i) => h('button', { type: 'button', class: 'knee-btn' + (value === i ? ' on' : '') + (i >= 7 ? ' k-bad' : i >= 4 ? ' k-warn' : ''), 'aria-pressed': value === i ? 'true' : 'false', onclick: () => onPick(value === i ? null : i) }, i)));
}
async function saveLog(day, log, quiet) {
  try {
    const r = await api('log_save', { day, log });
    if (r.log) S.data.logs[day] = r.log; else delete S.data.logs[day];
    if (!quiet) toast(log.status === 'done' ? 'Logged. One more in the bank.' : log.status === 'partial' ? 'Partial still counts. Showing up is the habit.' : log.status === 'skipped' ? 'Noted. Rest is part of the plan: back at it next session.' : 'Saved.');
    return true;
  } catch (e) { toast(e.message, true); return false; }
}
const cloneLog = (day) => { const l = JSON.parse(JSON.stringify(logs()[day] || {})); delete l.at; return l; };

// ---------- Today ----------
const READY_TEXT = {
  train: ['Train', 'Green light. Your body is ready: go earn it.'],
  easy: ['Train easy', 'Yellow light. Train, but cap the effort: one set fewer on each lift, and runs stay conversational.'],
  recover: ['Recover', 'Red light. Recovery is the session today: mobility, a walk, your sit. You are not skipping, you are investing.'],
  feel: ['As planned', 'Health data not synced yet: showing your scheduled plan. Do it as written; readiness can adjust it once today\u2019s numbers land.'],
};
function ring(score, cls) {
  const R = 52, C = 2 * Math.PI * R;
  return svg('svg', { viewBox: '0 0 120 120', class: `ring ${cls}`, role: 'img', 'aria-label': score == null ? 'No readiness score' : `Readiness ${score} out of 100` },
    svg('circle', { cx: 60, cy: 60, r: R, class: 'ring-bg' }),
    score == null ? null : svg('circle', { cx: 60, cy: 60, r: R, class: 'ring-fg', 'stroke-dasharray': `${(C * score / 100).toFixed(1)} ${C.toFixed(1)}`, transform: 'rotate(-90 60 60)' }),
    svg('text', { x: 60, y: 66, class: 'ring-num', 'text-anchor': 'middle' }, score == null ? '–' : score),
    svg('text', { x: 60, y: 84, class: 'ring-cap', 'text-anchor': 'middle' }, 'readiness'));
}
function viewToday() {
  const t = today(), d = decisionFor(t), rv = d.rv, def = plan().days[t], log = logs()[t] || {};
  const hl = S.data.health;
  const out = [];
  const hour = new Date().getHours();
  out.push(h('header', { class: 'top' },
    h('div', {}, h('div', { class: 'eyebrow' }, `${APP_NAME} · ${nice(t)}`), h('h1', {}, `${hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}, ${document.querySelector('meta[name=fit-user]')?.content || 'there'}`)),
    h('button', { class: 'icon-btn', 'aria-label': 'Settings', onclick: () => { S.tab = 'settings'; render(); } }, '⚙')));

  if (!S.hasPasskey && canPasskey()) {
    out.push(h('section', { class: 'card nudge' }, h('div', {}, h('b', {}, 'Turn on Face ID'), h('p', { class: 'muted small' }, 'One tap next time, no passphrase.')),
      h('button', { class: 'btn small', onclick: async (ev) => { ev.target.disabled = true; try { await passkeyAdd(); toast('Face ID is on.'); render(); } catch (e) { if (!waCancelled(e)) toast(e.message || 'That did not work.', true); ev.target.disabled = false; } } }, 'Set up')));
  }

  const vs = S.data.verses && S.data.verses.verses;
  if (vs && vs.length) {
    const v = vs[Math.floor(D(t) / 86400000) % vs.length];
    out.push(h('section', { class: 'card verse' }, h('p', { class: 'verse-text' }, `“${v.text}”`), h('p', { class: 'verse-ref' }, v.ref)));
  }

  // readiness
  const [label, msg] = READY_TEXT[d.dec];
  const score = rv.state === 'ok' ? rv.r.score : null;
  const comp = rv.r ? rv.r.components : {};
  const chip = (k, name, unit) => comp[k] ? h('div', { class: 'chip ' + (comp[k].score >= 60 ? 'good' : comp[k].score >= 45 ? 'warn' : 'bad') },
    h('span', { class: 'chip-k' }, name), h('span', { class: 'chip-v' }, `${num(comp[k].value)}${unit}`), h('span', { class: 'chip-b' }, `usual ${num(comp[k].base)}`)) : null;
  let src = 'No health data has synced yet.';
  if (rv.r) src = rv.age === 0 ? "From this morning's numbers." : `Last health data: ${nice(rv.r.date)}. Today's has not synced yet, so it does not steer today.`;
  out.push(h('section', { class: `card ready ${d.dec}` },
    h('div', { class: 'ready-row' }, ring(score, d.dec),
      h('div', { class: 'ready-txt' }, h('div', { class: 'ready-label' }, label), h('p', {}, d.kneeStop ? `Knee is at ${d.knee.v}/10. ${plan().knee.stop}` : msg + (d.dec === 'train' && score >= 80 ? ' A good day to own the last set.' : '')))),
    rv.r ? h('div', { class: 'chips' }, chip('hrv', 'HRV', ' ms'), chip('rhr', 'Resting HR', ''), chip('sleep', 'Sleep', ' h')) : null,
    h('p', { class: 'muted small' }, src),
    rv.state !== 'ok' ? syncTools() : null));

  // knee right now
  out.push(h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h3', {}, 'Knee right now'), h('span', { class: 'muted small' }, '0 = silent · 10 = worst')),
    kneePicker(log.knee_pre != null ? log.knee_pre : null, async (v) => { const l = cloneLog(t); if (v == null) delete l.knee_pre; else l.knee_pre = v; if (await saveLog(t, l, true)) render(); }, 'Knee rating before training'),
    d.swaps ? h('p', { class: 'knee-note' }, `Knee at ${d.knee.v}/10${d.knee.from !== t ? ` (${nice(d.knee.from)})` : ''}: knee-friendly swaps are on.`) : h('p', { class: 'muted small' }, `A ${plan().knee.swap_at} or more swaps in knee-friendly exercises.`)));

  // the session
  let showDef = def, src2 = null, banner = null;
  const training = def && (def.kind === 'strength' || def.kind === 'run' || def.kind === 'assess');
  const anyChecked = !!(log.items && Object.values(log.items).some((x) => x && x.done));
  if (training && d.dec === 'recover' && !completed(log) && !anyChecked) {
    banner = h('div', { class: 'banner bad' }, h('b', {}, 'Today becomes a recovery day. '), `"${def.title}" waits for you: it comes back as a make-up on your next green day.`,
      h('button', { class: 'link', onclick: () => { S.showAnyway = !S.showAnyway; render(); } }, S.showAnyway ? 'Hide the session' : 'Show it anyway'));
    if (!S.showAnyway) showDef = null;
  } else if (training && d.dec === 'easy') {
    banner = h('div', { class: 'banner warn' }, h('b', {}, 'Easy version today. '), def.kind === 'run' ? 'Run it all at talking pace and skip the fast parts.' : 'Drop one set from each lift and leave 4 reps in the tank.');
  } else if (def && def.kind === 'recover' && d.dec !== 'recover') {
    const mk = makeupFor(t);
    if (mk && !completed(log)) {
      src2 = mk; showDef = plan().days[mk];
      banner = h('div', { class: 'banner good' }, h('b', {}, 'Make-up day. '), `You are ready, and ${nice(mk)}'s session is still open. Take it today.`);
    }
  }
  if (!def) {
    out.push(h('section', { class: 'card' }, h('h3', {}, 'No plan for today'), h('p', { class: 'muted' }, 'The current plan ends before today. Time to build the next block.')));
  } else {
    const ws = weekSessions(t);
    out.push(h('section', { class: 'card session' },
      h('div', { class: 'card-head' }, h('div', {}, h('div', { class: 'eyebrow' }, (showDef || def).phase || ''), h('h2', {}, showDef ? showDef.title : 'Recovery day')),
        h('span', { class: 'pill' }, completed(log) ? '✓ logged' : `${(showDef || { mins: 10 }).mins} min`)),
      banner,
      showDef ? h('p', { class: 'why' }, showDef.why) : h('p', { class: 'why' }, 'Mobility below, a 20-minute walk, and your sit. That is the whole job.'),
      showDef && showDef.optional ? h('p', { class: 'muted small' }, `Bonus session: you have ${ws.done} of ${ws.planned} done this week.`) : null,
      showDef ? sessionBody(showDef, d.swaps, src2 ? null : t) : null,
      showDef && isTraining(showDef) ? h('button', { class: 'btn wide', onclick: () => { S.tab = 'log'; S.logDay = t; S.draft = null; S.logSrc = src2; render(); } }, completed(log) ? 'Edit today’s log' : 'Log this session') : null));
  }

  // daily mobility
  const mob = plan().mobility;
  out.push(h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h3', {}, mob.title || 'Daily mobility'), h('span', { class: 'pill' }, `streak ${mobilityStreak()}`)),
    h('ul', { class: 'items compact' }, mob.items.map((m) => { const it = swapItem({ ex: m.ex }, d.swaps); return h('li', { class: 'item' }, h('div', { class: 'item-main' }, h('div', { class: 'item-name' }, EX(it.ex).name), h('div', { class: 'item-sub' }, m.time)), ytLink(it.ex)); })),
    h('div', { class: 'demo-row' }, mob.follow ? ytLink(mob.follow, '▶ Follow-along version') : null, mob.extra ? ytLink(mob.extra, '▶ Foam roll') : null),
    h('label', { class: 'check' }, itemCheck(t, 'mobility', 'daily mobility'), ' Done today')));

  // one-line note for the day (optional)
  out.push(h('section', { class: 'card' },
    h('label', { class: 'field' }, 'Session note (optional)',
      h('input', { class: 'in note-in', type: 'text', maxlength: 200, placeholder: 'One line about today', 'aria-label': 'Session note', value: log.notes || '',
        onchange: (ev) => { write('note_set', { day: t, note: ev.target.value.replace(/\s+/g, ' ').trim(), at: stamp(t + '|note') }); toast('Note saved.'); } }))));

  // mindful + wins
  if (hl) {
    const last = hl.days && hl.days.length ? hl.days[hl.days.length - 1] : null;
    const st = hl.streaks && hl.streaks.mindful;
    out.push(h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', {}, 'Mindful minutes'), st ? h('span', { class: 'pill' }, `streak ${st.now}`) : null),
      h('p', {}, last && last.mindful ? `${Math.round(last.mindful)} min on ${nice(last.d)} via Insight Timer.` : 'Nothing logged on the last synced day.', st ? ` ${st.min30} min in the last 30 days.` : ''),
      h('p', { class: 'muted small' }, 'Your sit is recovery work. It counts.')));
    const notes = [...(hl.wins || []).slice(0, 2).map((w) => ['win', w]), ...(hl.pushes || []).slice(0, 1).map((w) => ['push', w])];
    if (notes.length) out.push(h('section', { class: 'card' }, h('h3', {}, 'Wins and one push'), h('ul', { class: 'notes' }, notes.map(([k, w]) => h('li', { class: k }, w)))));
  }
  return out;
}

// ---------- Plan ----------
function viewPlan() {
  const t = today(), days = Object.keys(plan().days).sort();
  const out = [h('header', { class: 'top' }, h('div', {}, h('div', { class: 'eyebrow' }, 'Assessment → ramp → 12 weeks'), h('h1', {}, 'The plan')))];
  const weeks = new Map();
  for (const d of days) { const m = monday(d); if (!weeks.has(m)) weeks.set(m, []); weeks.get(m).push(d); }
  const icon = { strength: '🏋️', run: '🏃', assess: '📋', recover: '🧘' };
  for (const [m, ds] of weeks) {
    const past = addDays(m, 6) < t;
    const head = plan().days[ds[ds.length - 1]].phase || '';
    const miles = ds.reduce((a, d) => a + ((plan().days[d].run && plan().days[d].kind === 'run' && plan().days[d].run.mi) || 0), 0);
    out.push(h('section', { class: 'card week' + (past ? ' past' : '') + (m === monday(t) ? ' current' : '') },
      h('div', { class: 'card-head' }, h('h3', {}, head), h('span', { class: 'muted small' }, `${MO[D(m).getMonth()]} ${D(m).getDate()}${miles ? ` · ${num(miles)} mi` : ''}`)),
      h('ul', { class: 'days' }, ds.map((d) => {
        const def = plan().days[d], log = logs()[d], open = S.planOpen === d;
        const status = dayDone(d) ? '✓' : log && log.status === 'skipped' ? 'skipped' : d < t && isTraining(def) ? 'open' : '';
        return h('li', { class: 'day' + (d === t ? ' is-today' : '') + (open ? ' open' : ''), id: d === t ? 'plan-today' : null },
          h('button', { class: 'day-row', 'aria-expanded': open ? 'true' : 'false', onclick: () => { S.planOpen = open ? null : d; render(); } },
            h('span', { class: 'day-date' }, nice(d)), h('span', { class: 'day-icon', 'aria-hidden': 'true' }, icon[def.kind] || ''),
            h('span', { class: 'day-title' }, def.title, def.optional ? h('span', { class: 'tag' }, 'bonus') : null),
            h('span', { class: 'day-status' + (status === '✓' ? ' good' : '') }, status)),
          open ? h('div', { class: 'day-body' }, h('p', { class: 'why' }, def.why), sessionBody(def, false),
            d <= t && isTraining(def) ? h('button', { class: 'btn small', onclick: () => { S.tab = 'log'; S.logDay = d; S.draft = null; S.logSrc = null; render(); } }, log ? 'Open log' : 'Log it') : null) : null);
      }))));
  }
  const k = plan().knee;
  out.push(h('section', { class: 'card' }, h('h3', {}, 'The knee rule'),
    h('p', {}, `Rate the knee 0-10 before and after. ${k.swap_at}+ swaps squats, lunges and step-ups for bench squats, bridges and hip thrusts, and turns runs into a walk or run-walk. `, k.stop),
    h('div', { class: 'demo-row' }, (k.extras || []).map((id) => ytLink(id, `▶ ${EX(id).name}`)))));
  if (plan().gear) out.push(h('section', { class: 'card' }, h('h3', {}, 'Worth adding to the gym'), h('ul', { class: 'notes' }, plan().gear.map((g) => h('li', {}, g))), h('p', { class: 'muted small' }, 'The 12 weeks are the starting version: they get tuned from your assessment and ramp-week logs.')));
  return out;
}

// ---------- Log ----------
function viewLog() {
  const t = today(), day = S.logDay || t;
  if (!S.draft || S.draft.day !== day) {
    const l = cloneLog(day);
    if (S.logSrc && !l.src && day === t) l.src = S.logSrc;
    S.draft = { day, log: l };
    if (l.swapped == null && !logs()[day]) { const k = kneeFor(day); if (k && k.v >= plan().knee.swap_at) l.swapped = true; }
  }
  const L = S.draft.log, { def, src } = sessionFor(day, L.src);
  L.items = L.items || {};
  const out = [h('header', { class: 'top' }, h('div', {}, h('div', { class: 'eyebrow' }, 'Planned vs. actual'), h('h1', {}, 'Log')))];
  out.push(h('div', { class: 'day-nav' },
    h('button', { class: 'icon-btn', 'aria-label': 'Previous day', onclick: () => { S.logDay = addDays(day, -1); S.draft = null; S.logSrc = null; render(); } }, '‹'),
    h('div', { class: 'day-nav-label' }, h('b', {}, day === t ? 'Today' : nice(day)), h('span', { class: 'muted small' }, day === t ? nice(day) : `${daysBetween(day, t)} day${daysBetween(day, t) === 1 ? '' : 's'} ago`)),
    h('button', { class: 'icon-btn', 'aria-label': 'Next day', disabled: day >= t, onclick: () => { S.logDay = addDays(day, 1); S.draft = null; S.logSrc = null; render(); } }, '›')));

  const numIn = (get, set, ph, label, cls) => h('input', { class: 'in ' + (cls || ''), type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: ph, 'aria-label': label, value: get() == null ? '' : get(),
    oninput: (ev) => { const v = ev.target.value.trim().replace(',', '.'); set(v === '' || isNaN(+v) ? null : +v); } });

  if (!def) {
    out.push(h('section', { class: 'card' }, h('p', { class: 'muted' }, 'Nothing planned for this day. You can still log mobility, the knee and a note.')));
  } else {
    const swapped = !!L.swapped;
    const sec = h('section', { class: 'card session' },
      h('div', { class: 'card-head' }, h('div', {}, h('div', { class: 'eyebrow' }, src ? `Make-up for ${nice(src)}` : def.phase || ''), h('h2', {}, def.title)), h('span', { class: 'pill' }, `${def.mins} min`)));
    if ((def.blocks || []).some((b) => b.items.some((i) => !i.ask && EX(i.ex).swap)) || (def.run && def.kind === 'run')) {
      sec.append(h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: swapped, onchange: (ev) => { if (ev.target.checked) L.swapped = true; else delete L.swapped; render(); } }), ' Knee-friendly swaps'));
    }
    (def.blocks || []).forEach((b, bi) => {
      sec.append(h('h4', { class: 'block-title' }, b.title));
      if (/^Warm-up/.test(b.title)) { // nothing to record for the warm-up: just show it
        sec.append(h('ul', { class: 'items compact' }, b.items.map((it) => h('li', { class: 'item' }, h('div', { class: 'item-main' }, h('div', { class: 'item-name' }, EX(it.ex).name), h('div', { class: 'item-sub' }, targetText(it))), ytLink(it.ex)))));
        return;
      }
      b.items.forEach((raw, ii) => {
        const key = `${bi}.${ii}`;
        // Edits here stamp `u` (actuals updated), so the server keeps them over an older inline write and vice versa.
        const cur = () => { L.items[key] = L.items[key] || {}; L.items[key].u = new Date().toISOString(); return L.items[key]; };
        const tidy = () => { const o = L.items[key]; if (o && !Object.keys(o).length) delete L.items[key]; };
        if (raw.ask) {
          const g = L.items[key] || {};
          let input;
          if (raw.ask === 'num') input = h('div', { class: 'ask-in' }, numIn(() => g.val, (v) => { if (v == null) delete cur().val; else cur().val = v; tidy(); }, '–', raw.label), h('span', { class: 'unit' }, raw.unit || ''));
          else if (raw.ask === 'lr') input = h('div', { class: 'ask-in' }, ['l', 'r'].map((s) => [h('span', { class: 'unit' }, s.toUpperCase()), numIn(() => g[s], (v) => { if (v == null) delete cur()[s]; else cur()[s] = v; tidy(); }, '–', `${raw.label}, ${s === 'l' ? 'left' : 'right'}`)]), h('span', { class: 'unit' }, raw.unit || ''));
          else input = h('div', { class: 'picks' }, raw.options.map((o) => h('button', { type: 'button', class: 'pick' + (g.pick === o ? ' on' : ''), 'aria-pressed': g.pick === o ? 'true' : 'false', onclick: () => { if (g.pick === o) delete cur().pick; else cur().pick = o; tidy(); render(); } }, o)));
          sec.append(h('div', { class: 'log-item' }, h('div', { class: 'item-main' }, h('div', { class: 'item-name' }, raw.label), raw.note ? h('div', { class: 'item-sub' }, raw.note) : null), ytLink(raw.ex), input));
          return;
        }
        const it = swapItem(raw, swapped), e = EX(it.ex);
        const target = /^\d+(\.\d+)?$/.test(it.reps) ? +it.reps : (/^(\d+)\/side$/.exec(it.reps) || [])[1];
        const rows = h('div', { class: 'sets' });
        for (let s = 0; s < it.sets; s++) {
          const get = (j) => { const a = L.items[key] && L.items[key].sets && L.items[key].sets[s]; return a ? a[j] : null; };
          const set = (j, v) => { const o = cur(); o.sets = o.sets || []; for (let x = 0; x <= s; x++) o.sets[x] = o.sets[x] || [null, null]; o.sets[s][j] = v; if (it.was) o.ex = it.ex; };
          rows.append(h('div', { class: 'set' }, h('span', { class: 'set-n' }, s + 1),
            numIn(() => get(0), (v) => set(0, v), target != null ? String(target) : it.reps, `${e.name}, set ${s + 1}, ${it.unit === 'sec' ? 'seconds' : it.unit === 'm' ? 'metres' : 'reps'}`),
            h('span', { class: 'unit' }, it.unit === 'sec' ? 's' : it.unit === 'm' ? 'm' : 'reps'),
            it.load ? [numIn(() => get(1), (v) => set(1, v), 'lb', `${e.name}, set ${s + 1}, weight in pounds`), h('span', { class: 'unit' }, 'lb')] : null));
        }
        sec.append(h('div', { class: 'log-item' },
          h('div', { class: 'item-main' }, h('div', { class: 'item-name' }, e.name, it.was ? h('span', { class: 'tag knee' }, 'knee swap') : null), h('div', { class: 'item-sub' }, h('b', {}, 'Plan: ' + targetText(it)), it.note ? ` · ${it.note}` : '')),
          ytLink(it.ex),
          rows,
          target != null ? h('button', { type: 'button', class: 'link', onclick: () => { const o = cur(); const w = (o.sets || []).map((x) => x && x[1]).find((x) => x != null); o.sets = Array.from({ length: it.sets }, (_, s) => [+target, (o.sets && o.sets[s] && o.sets[s][1]) ?? w ?? null]); if (it.was) o.ex = it.ex; render(); } }, 'Did it as planned') : null));
      });
    });
    if (def.run) {
      L.run = L.run || {};
      const r = L.run;
      sec.append(h('h4', { class: 'block-title' }, `Run · plan ${num(def.run.mi)} mi`), h('p', { class: 'muted small' }, def.run.detail),
        h('div', { class: 'run-in' },
          h('label', {}, 'Distance', h('div', { class: 'ask-in' }, numIn(() => r.mi, (v) => { if (v == null) delete r.mi; else r.mi = v; }, num(def.run.mi), 'Run distance in miles'), h('span', { class: 'unit' }, 'mi'))),
          h('label', {}, 'Time', h('div', { class: 'ask-in' }, h('input', { class: 'in wide-in', type: 'text', inputmode: 'numeric', placeholder: 'mm:ss', 'aria-label': 'Run time, minutes and seconds', value: r.sec ? fmtTime(r.sec) : '',
            oninput: (ev) => { const m = /^(\d{1,3})(?::([0-5]?\d))?$/.exec(ev.target.value.trim()); if (m) r.sec = +m[1] * 60 + +(m[2] || 0); else delete r.sec; } }))),
          h('label', {}, 'Effort', h('div', { class: 'ask-in' }, numIn(() => r.rpe, (v) => { if (v == null) delete r.rpe; else r.rpe = v; }, '1-10', 'Run effort, 1 to 10'), h('span', { class: 'unit' }, '/10')))));
    }
    out.push(sec);
  }

  out.push(h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h3', {}, 'Knee after'), h('span', { class: 'muted small' }, '0 = silent · 10 = worst')),
    kneePicker(L.knee != null ? L.knee : null, (v) => { if (v == null) delete L.knee; else L.knee = v; render(); }, 'Knee rating after the session'),
    L.knee >= plan().knee.stop_at ? h('p', { class: 'knee-note' }, plan().knee.stop) : L.knee >= plan().knee.swap_at ? h('p', { class: 'knee-note' }, 'Heard. The next sessions switch to knee-friendly exercises until it settles under 4.') : null,
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!L.mobility, onchange: (ev) => { if (ev.target.checked) L.mobility = true; else delete L.mobility; L.mobility_t = new Date().toISOString(); } }), ' 10-minute mobility done'),
    h('label', { class: 'field' }, 'Notes', h('textarea', { class: 'in area', rows: 2, maxlength: 1000, placeholder: 'How did it feel?', value: L.notes || '', oninput: (ev) => { L.notes = ev.target.value; L.notes_t = new Date().toISOString(); } }))));

  const save = async (status) => {
    const l = JSON.parse(JSON.stringify(L));
    if (status) l.status = status;
    if (l.run && !Object.keys(l.run).length) delete l.run;
    if (def) l.title = def.title;
    if (await saveLog(day, l)) { S.draft = null; S.logSrc = null; render(); }
  };
  out.push(h('div', { class: 'save-row' },
    def && isTraining(def) ? [h('button', { class: 'btn', onclick: () => save('done') }, 'Done ✓'), h('button', { class: 'btn ghost', onclick: () => save('partial') }, 'Partial'), h('button', { class: 'btn ghost', onclick: () => save('skipped') }, 'Skipped')]
      : h('button', { class: 'btn', onclick: () => save(null) }, 'Save')));

  // planned vs actual, most recent first
  const hist = Object.keys(logs()).sort().reverse().filter((d) => logs()[d].status || logs()[d].knee != null).slice(0, 14);
  if (hist.length) {
    out.push(h('h3', { class: 'section-title' }, 'Recent sessions'));
    for (const d of hist) {
      const l = logs()[d], s = sessionFor(d), rows = summarize(s.def, l, !!l.swapped);
      out.push(h('section', { class: 'card hist' },
        h('div', { class: 'card-head' }, h('div', {}, h('div', { class: 'eyebrow' }, nice(d) + (l.src ? ` · make-up for ${nice(l.src)}` : '')), h('h3', {}, l.title || (s.def && s.def.title) || 'Day log')),
          h('span', { class: 'pill ' + (completed(l) ? 'good' : '') }, l.status || 'note')),
        rows.length ? h('table', { class: 'pva' }, h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', {}, 'Planned'), h('th', {}, 'Actual'))),
          h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, r.name), h('td', {}, r.plan), h('td', {}, r.did))))) : null,
        h('p', { class: 'muted small' }, [l.knee != null ? `Knee after: ${l.knee}/10` : null, l.mobility ? 'mobility ✓' : null, l.notes || null].filter(Boolean).join(' · ')),
        h('button', { class: 'link', onclick: () => { S.logDay = d; S.draft = null; S.logSrc = null; render(); window.scrollTo(0, 0); } }, 'Edit')));
    }
  }
  return out;
}

// ---------- Trends ----------
function chart(points, opt) {
  // points: [{x: index 0..n-1, y}] over n slots. Dots = raw, line = rolling mean (or the raw series when sparse).
  const Wd = 320, Ht = 120, padL = 30, padR = 6, padT = 8, padB = 18, n = opt.n;
  const ys = points.map((p) => p.y);
  if (!ys.length) return h('p', { class: 'muted small' }, 'No data in this range yet.');
  let lo = Math.min(...ys), hi = Math.max(...ys);
  if (opt.bars) lo = 0;
  if (hi - lo < (opt.minSpan || 1)) { const mid = (hi + lo) / 2; lo = opt.bars ? 0 : mid - (opt.minSpan || 1) / 2; hi = (opt.bars ? 0 : mid) + (opt.minSpan || 1) / (opt.bars ? 1 : 2); }
  const pad = (hi - lo) * 0.08; if (!opt.bars) lo -= pad; hi += pad;
  const X = (i) => padL + (n <= 1 ? 0.5 : i / (n - 1)) * (Wd - padL - padR);
  const Y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (Ht - padT - padB);
  const g = svg('svg', { viewBox: `0 0 ${Wd} ${Ht}`, class: 'chart', role: 'img', 'aria-label': opt.label });
  for (const v of [lo + (hi - lo) * 0.1, (lo + hi) / 2, hi - (hi - lo) * 0.1]) {
    g.append(svg('line', { x1: padL, x2: Wd - padR, y1: Y(v), y2: Y(v), class: 'grid' }), svg('text', { x: padL - 4, y: Y(v) + 3, class: 'axis', 'text-anchor': 'end' }, opt.fmt ? opt.fmt(v) : Math.round(v)));
  }
  g.append(svg('text', { x: padL, y: Ht - 4, class: 'axis' }, opt.x0), svg('text', { x: Wd - padR, y: Ht - 4, class: 'axis', 'text-anchor': 'end' }, opt.x1));
  if (opt.bars) {
    const bw = Math.max(1.5, (Wd - padL - padR) / n * 0.7);
    for (const p of points) if (p.y > 0) g.append(svg('rect', { x: X(p.x) - bw / 2, y: Y(p.y), width: bw, height: Math.max(0.5, Y(0) - Y(p.y)), rx: 1, class: 'bar' }));
    return g;
  }
  if (points.length > 12 && !opt.sparse) {
    for (const p of points) g.append(svg('circle', { cx: X(p.x), cy: Y(p.y), r: 1.4, class: 'dot' }));
    const avg = [];
    for (const p of points) { const w = points.filter((q) => q.x <= p.x && q.x > p.x - 7); if (w.length >= 3) avg.push([X(p.x), Y(w.reduce((a, q) => a + q.y, 0) / w.length)]); }
    if (avg.length > 1) g.append(svg('path', { d: 'M' + avg.map((a) => a.map((v) => v.toFixed(1)).join(',')).join(' L'), class: 'line' }));
  } else {
    if (points.length > 1) g.append(svg('path', { d: 'M' + points.map((p) => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(' L'), class: 'line' }));
    for (const p of points) g.append(svg('circle', { cx: X(p.x), cy: Y(p.y), r: 2.4, class: 'dot big' }));
  }
  return g;
}
function viewTrends() {
  const hl = S.data.health, t = today();
  const out = [h('header', { class: 'top' }, h('div', {}, h('div', { class: 'eyebrow' }, hl && hl.data_through ? `Health data through ${nice(hl.data_through)}` : 'No health data yet'), h('h1', {}, 'Trends')))];
  const ws = weekSessions(t), st = (hl && hl.streaks) || {};
  const stat = (v, label, sub) => h('div', { class: 'stat' }, h('div', { class: 'stat-v' }, v), h('div', { class: 'stat-l' }, label), sub ? h('div', { class: 'stat-s' }, sub) : null);
  out.push(h('section', { class: 'card' }, h('h3', {}, 'Streaks'), h('div', { class: 'stats' },
    stat(`${ws.done}/${ws.planned}`, 'sessions this week', '3 is a win, 4 is a bonus'),
    stat(st.mindful ? st.mindful.now : '–', 'days meditating', st.mindful ? `best ${st.mindful.best}` : ''),
    stat(mobilityStreak(), 'days of mobility', 'logged here'),
    stat(st.run_weeks != null ? st.run_weeks : '–', 'weeks running', 'in a row'),
    stat(st.sleep7 ? st.sleep7.now : '–', 'nights of 7 h+', st.sleep7 ? `best ${st.sleep7.best}` : ''))));
  if (hl && ((hl.wins || []).length || (hl.pushes || []).length)) {
    out.push(h('section', { class: 'card' }, h('h3', {}, 'Wins'), h('ul', { class: 'notes' }, (hl.wins || []).map((w) => h('li', { class: 'win' }, w))),
      (hl.pushes || []).length ? [h('h3', { class: 'gap' }, 'The push'), h('ul', { class: 'notes' }, hl.pushes.map((w) => h('li', { class: 'push' }, w)))] : null));
  }
  // lifts: estimated 1RM (Epley) per session + weekly volume (reps × lb); a badge only for a PR or beating last time
  const lifts = liftTrends(plan(), logs());
  out.push(h('section', { class: 'card', 'data-lifts': '1' }, h('h3', {}, 'Lifts'),
    lifts.length ? null : h('p', { class: 'muted small' }, 'Log a weighted set on Today and your estimated 1-rep max and weekly volume show up here.'),
    lifts.map((L) => {
      const wk = L.weeks.slice(-8), ss = L.sessions.slice(-12);
      return h('div', { class: 'lift' },
        h('div', { class: 'card-head' }, h('div', {}, h('b', {}, EX(L.ex).name), L.badge ? h('span', { class: 'tag pr' }, L.badge === 'PR' ? 'PR' : 'Beat last time') : null),
          h('span', { class: 'big-v' }, `e1RM ${Math.round(L.last.e1rm)} lb`)),
        h('p', { class: 'muted small' }, `Best ${Math.round(L.best)} lb · ${nice(L.last.day)}: ${Math.round(L.last.vol)} lb moved · this week ${Math.round((wk[wk.length - 1] || { vol: 0 }).vol)} lb`),
        ss.length > 1 ? chart(ss.map((x, i) => ({ x: i, y: x.e1rm })), { n: ss.length, sparse: true, minSpan: 10, label: `${EX(L.ex).name}: estimated 1-rep max per session`, x0: nice(ss[0].day).slice(4), x1: nice(ss[ss.length - 1].day).slice(4) }) : null,
        wk.length > 1 ? chart(wk.map((x, i) => ({ x: i, y: x.vol })), { n: wk.length, bars: true, minSpan: 100, label: `${EX(L.ex).name}: weekly volume`, x0: nice(wk[0].w).slice(4), x1: 'this week' }) : null);
    })));
  if (!hl) { out.push(h('section', { class: 'card' }, h('p', { class: 'muted' }, 'Health data has not been synced to the app yet.'))); return out; }

  out.push(h('div', { class: 'seg', role: 'group', 'aria-label': 'Range' }, [[30, '30 days'], [90, '90 days'], [365, '1 year']].map(([n, l]) => h('button', { class: 'seg-btn' + (S.range === n ? ' on' : ''), 'aria-pressed': S.range === n ? 'true' : 'false', onclick: () => { S.range = n; render(); } }, l))));
  const end = hl.data_through || t, n = S.range, start = addDays(end, -(n - 1));
  const byDay = new Map(hl.days.map((d) => [d.d, d]));
  const series = (key) => { const p = []; for (let i = 0; i < n; i++) { const d = byDay.get(addDays(start, i)); if (d && d[key] != null) p.push({ x: i, y: d[key] }); } return p; };
  const avgOf = (p) => (p.length ? p.reduce((a, q) => a + q.y, 0) / p.length : null);
  const card = (title, key, unit, o = {}) => {
    const p = series(key), last = p[p.length - 1];
    const recent = avgOf(p.filter((q) => q.x > n - 8)), all = avgOf(p);
    const head = o.sum ? `${Math.round(p.reduce((a, q) => a + q.y, 0))}${unit} total` : last ? `${num(last.y)}${unit}` : '–';
    const delta = !o.sum && recent != null && all != null && p.length > 10 ? `7-day avg ${num(recent)} · range avg ${num(all)}` : o.sum && p.length ? `${p.length} of ${n} days` : '';
    return h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', {}, title), h('span', { class: 'big-v' }, head)),
      chart(p, { n, label: `${title}, last ${n} days`, x0: nice(start).slice(4), x1: nice(end).slice(4), ...o }), delta ? h('p', { class: 'muted small' }, delta) : null);
  };
  out.push(card('Resting heart rate', 'rhr', ' bpm', { minSpan: 8 }), card('HRV', 'hrv', ' ms', { minSpan: 10 }), card('VO2max', 'vo2', '', { sparse: true, minSpan: 3, fmt: (v) => v.toFixed(1) }),
    card('Weight', 'weight', ' lb', { sparse: true, minSpan: 6 }), card('Body fat', 'bf', ' %', { sparse: true, minSpan: 3, fmt: (v) => v.toFixed(1) }),
    card('Sleep', 'sleep', ' h', { minSpan: 3, fmt: (v) => v.toFixed(1) }), card('Mindful minutes', 'mindful', ' min', { bars: true, sum: true, minSpan: 30 }));
  const wk = hl.weekly_miles || [], rs = (hl.stats && hl.stats.runs) || {};
  out.push(h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', {}, 'Weekly miles'), h('span', { class: 'big-v' }, `${num(rs.week_mi || 0)} mi this week`)),
    chart(wk.map((w, i) => ({ x: i, y: w.mi })), { n: wk.length, bars: true, minSpan: 4, label: 'Running miles per week, last 26 weeks', x0: wk.length ? nice(wk[0].w).slice(4) : '', x1: 'this week' }),
    h('p', { class: 'muted small' }, `${num(rs.mi30 || 0)} mi in 30 days · ${num(rs.year_mi || 0)} mi and ${rs.year_n || 0} runs this year · longest in 90 days ${num(rs.longest90 || 0)} mi`),
    (hl.runs || []).length ? h('table', { class: 'pva' }, h('thead', {}, h('tr', {}, h('th', {}, 'Run'), h('th', {}, 'Miles'), h('th', {}, 'Pace'))),
      h('tbody', {}, hl.runs.slice(-6).reverse().map((r) => h('tr', {}, h('td', {}, nice(r.d)), h('td', {}, num(r.mi)), h('td', {}, `${fmtTime(r.pace * 60)}/mi`))))) : null));
  const kn = Object.keys(logs()).sort().filter((d) => logs()[d].knee != null).slice(-30);
  if (kn.length) out.push(h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', {}, 'Knee after sessions'), h('span', { class: 'big-v' }, `${logs()[kn[kn.length - 1]].knee}/10`)),
    chart(kn.map((d, i) => ({ x: i, y: logs()[d].knee })), { n: kn.length, sparse: true, minSpan: 4, label: 'Knee rating after sessions', x0: nice(kn[0]).slice(4), x1: nice(kn[kn.length - 1]).slice(4) })));
  return out;
}

// ---------- Settings ----------
function viewSettings() {
  const hl = S.data.health, r = hl && hl.rules;
  const out = [h('header', { class: 'top' }, h('div', {}, h('div', { class: 'eyebrow' }, 'Private to you'), h('h1', {}, 'Settings')))];
  out.push(h('section', { class: 'card' }, h('h3', {}, 'Face ID / passkeys'),
    (S.data.passkeys || []).length ? h('ul', { class: 'notes' }, S.data.passkeys.map((p) => h('li', {}, `${p.name}${p.synced ? ' (synced)' : ''} · added ${p.created_at.slice(0, 10)}`,
      h('button', { class: 'link', onclick: async () => { if (!confirm(`Remove the passkey on "${p.name}"?`)) return; try { const x = await api('passkey_delete', { id: p.id }); S.data.passkeys = x.passkeys; S.hasPasskey = x.passkeys.length > 0; render(); } catch (e) { toast(e.message, true); } } }, 'Remove'))))
      : h('p', { class: 'muted' }, 'No passkey yet: you are signing in with the passphrase.'),
    canPasskey() ? h('button', { class: 'btn small', onclick: async (ev) => { ev.target.disabled = true; try { await passkeyAdd(); toast('Passkey added.'); } catch (e) { if (!waCancelled(e)) toast(e.message || 'That did not work.', true); } render(); } }, 'Add Face ID on this device') : h('p', { class: 'muted small' }, 'This browser does not support passkeys.')));
  out.push(h('section', { class: 'card' }, h('h3', {}, 'Put it on your home screen'), h('p', { class: 'muted' }, 'In Safari: Share → Add to Home Screen. Open it from the icon and sign in once with Face ID.')));
  out.push(h('section', { class: 'card' }, h('h3', {}, 'How readiness works'),
    h('p', { class: 'muted' }, `Each morning's HRV, resting heart rate and sleep are compared with your own last ${r ? r.baseline_days : 30} days. A normal day for you scores 60. ${r ? r.train : 60}+ means train, ${r ? r.easy : 45}-${r ? r.train - 1 : 59} means train easy, below that is a recovery day. A knee rating of 7+ overrides everything.`),
    h('p', { class: 'muted small' }, hl ? `Health data through ${hl.data_through || '–'}, synced ${hl.generated_at ? hl.generated_at.replace('T', ' ').replace('Z', ' UTC') : '–'}.` : 'No health data synced yet.'),
    h('p', { class: 'muted small' }, 'This is a training guide, not medical advice.')));
  if (S.data.verses) out.push(h('section', { class: 'card' }, h('p', { class: 'muted small' }, `Verses: ${S.data.verses.translation}.`)));
  out.push(h('button', { class: 'btn ghost wide', onclick: async () => { try { const st = await api('logout', {}); S.csrf = st.csrf; } catch { /* signed out either way */ } S.authed = false; S.data = null; S.tab = 'today'; render(); } }, 'Sign out'));
  return out;
}

// ---------- Login ----------
function viewLogin() {
  let showPw = !(S.hasPasskey && canPasskey());
  const box = h('div', { class: 'login' });
  const draw = (err) => {
    box.replaceChildren(...[
      h('div', { class: 'login-mark', 'aria-hidden': 'true' }, ring(null, 'train')),
      h('h1', {}, APP_NAME), h('p', { class: 'muted' }, 'Private. Sign in to continue.'),
      err ? h('p', { class: 'err', role: 'alert' }, err) : null,
      S.hasPasskey && canPasskey() ? h('button', { class: 'btn wide', id: 'pk-btn', onclick: async (ev) => {
        ev.target.disabled = true;
        try { await passkeyLogin(); await loadData(); render(); } catch (e) { draw(waCancelled(e) ? 'Face ID was cancelled.' : e.message || 'That did not work.'); }
      } }, 'Sign in with Face ID') : null,
      showPw ? h('form', { class: 'pw-form', onsubmit: async (ev) => {
        ev.preventDefault();
        const pw = ev.target.elements.pw.value, btn = ev.target.querySelector('button');
        if (!pw) return;
        btn.disabled = true;
        try { const st = await api('login', { password: pw }); S.csrf = st.csrf; S.authed = st.authed; S.hasPasskey = st.has_passkey; await loadData(); render(); } catch (e) { draw(e.message); }
      } }, h('label', { class: 'field' }, 'Passphrase', h('input', { class: 'in', name: 'pw', type: 'password', autocomplete: 'current-password', autocapitalize: 'off', spellcheck: 'false' })), h('button', { class: 'btn wide' + (S.hasPasskey && canPasskey() ? ' ghost' : ''), type: 'submit' }, 'Sign in'))
        : h('button', { class: 'link', onclick: () => { showPw = true; draw(); } }, 'Use the passphrase instead')].filter(Boolean));
  };
  draw();
  return [box];
}

// ---------- shell ----------
const TABS = [['today', 'Today', '☀'], ['plan', 'Plan', '🗓'], ['log', 'Log', '✎'], ['trends', 'Trends', '📈']];
function render() {
  const y = window.scrollY, keep = S.lastTab === S.tab;
  if (!S.authed || !S.data) { app.className = 'app gate'; app.replaceChildren(...viewLogin()); return; }
  const view = { today: viewToday, plan: viewPlan, log: viewLog, trends: viewTrends, settings: viewSettings }[S.tab] || viewToday;
  app.className = 'app';
  app.replaceChildren(h('main', { class: 'view', id: 'view-' + S.tab }, view()),
    h('div', { class: 'float-stack' }, h('div', { id: 'sync-pill', class: 'sync-pill', role: 'status', hidden: true }), restBar()),
    h('nav', { class: 'tabs', 'aria-label': 'Sections' }, TABS.map(([id, label, ic]) => h('button', { class: 'tab' + (S.tab === id ? ' on' : ''), 'aria-current': S.tab === id ? 'page' : null, onclick: () => { S.tab = id; if (id !== 'log') S.draft = null; render(); } }, h('span', { class: 'tab-ic', 'aria-hidden': 'true' }, ic), label))));
  syncPill();
  if (keep) window.scrollTo(0, y);
  else if (S.tab === 'plan') { const el = document.getElementById('plan-today'); if (el) el.scrollIntoView({ block: 'center' }); } else window.scrollTo(0, 0);
  S.lastTab = S.tab;
}

async function boot() {
  try {
    await loadState();
    if (S.authed) await loadData();
  } catch (e) {
    app.replaceChildren(h('div', { class: 'login' }, h('h1', {}, APP_NAME), h('p', { class: 'err' }, e.message), h('button', { class: 'btn', onclick: () => location.reload() }, 'Try again')));
    return;
  }
  render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE }).catch(() => {});
}
// Coming back to the app after a while (the 5am open): refresh so "today" and the numbers are current.
let lastLoad = Date.now();
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !S.authed || Date.now() - lastLoad < 15 * 60 * 1000 || (S.tab === 'log' && S.draft) || S.queue.length || Object.keys(S.timers).length) return;
  lastLoad = Date.now();
  try { await loadData(); render(); } catch { /* shown on next action */ }
});
// Check-offs can also come from an automation service: while Today is open and visible, pull every 60 s and redraw only if logs changed.
setInterval(async () => {
  if (document.visibilityState !== 'visible' || !S.authed || !S.data || S.tab !== 'today' || document.activeElement && document.activeElement.tagName === 'INPUT') return;
  if (S.queue.length || S.edit || Object.keys(S.timers).length) return; // mid-set: don't redraw under the thumb
  try {
    const before = JSON.stringify(S.data.logs);
    await loadData(); lastLoad = Date.now();
    if (JSON.stringify(S.data.logs) !== before) render();
  } catch { /* next tick */ }
}, Number(window.FIT_POLL_MS) || 60000);
boot();
