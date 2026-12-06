// Fit progression engine (StrongLifts-style), pure functions: no DOM, no storage. Imported by app.js and tests/progress_test.mjs.
//
// Rules:
//  - Last session hit target reps on every set (and enough sets) with last-set RPE <= 8 (or no RPE recorded) → +5 lb upper body,
//    +10 lb lower body, +5 lb for knee-sensitive lower-body lifts.
//  - Missed → repeat the same load. 3 failed sessions in a row → deload 10% (rounded down to 5 lb).
//  - Readiness gate: train (or no data: plan as written) → progress; easy → hold the load; recover → no heavy work today.
//  - Knee at the swap threshold or above on a knee-sensitive lift → hold (the knee rule in app.js already swaps the lift).
//  - No history: seed from the assessment (goblet squat weight for 10 smooth reps).

/** Loaded lifts: region decides the step; knee = knee-sensitive (smaller step, held when the knee talks). */
export const LIFTS = {
  goblet_squat: { region: 'lower', knee: true },
  box_squat: { region: 'lower', knee: true },
  split_squat: { region: 'lower', knee: true },
  reverse_lunge: { region: 'lower', knee: true },
  step_up: { region: 'lower', knee: true },
  sl_glute_bridge: { region: 'lower', knee: false },
  rdl: { region: 'lower', knee: false },
  hip_thrust: { region: 'lower', knee: false },
  kb_swing: { region: 'lower', knee: false },
  db_bench: { region: 'upper' },
  ohp: { region: 'upper' },
  db_row: { region: 'upper' },
  rev_fly: { region: 'upper' },
  suitcase_carry: { region: 'upper' },
  farmer_carry: { region: 'upper' },
};
/** Assessment seeds: which logged assessment answer gives a lift its starting load. */
export const SEEDS = { goblet_squat: 'goblet_squat', box_squat: 'goblet_squat', rdl: 'goblet_squat' };

export const stepFor = (ex) => { const m = LIFTS[ex] || { region: 'upper' }; return m.region === 'lower' ? (m.knee ? 5 : 10) : 5; };
export const deload = (lb) => Math.max(5, Math.floor((lb * 0.9) / 5) * 5);
/** "10" → 10, "8/side" → 8, "max-2" → null. */
export const targetReps = (reps) => { const m = /^(\d+(?:\.\d+)?)(?:\/side)?$/.exec(String(reps == null ? '' : reps)); return m ? +m[1] : null; };
export const epley = (reps, lb) => (lb > 0 && reps > 0 ? lb * (1 + reps / 30) : 0);

const DAYMS = 86400000;
const D = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
export const mondayOf = (s) => { const t = D(s), wd = (new Date(t).getUTCDay() + 6) % 7; return new Date(t - wd * DAYMS).toISOString().slice(0, 10); };

/**
 * Every logged session of every exercise, oldest first: {ex, day, key, sets: [[reps, lb]], target, planned, rpe, loaded}.
 * `ex` follows a knee swap (items[k].ex) so a swapped lift keeps its own history.
 */
export function sessions(plan, logs) {
  const out = [];
  for (const day of Object.keys(logs || {}).sort()) {
    const l = logs[day] || {}, def = (plan.days || {})[l.src || day];
    for (const [key, it] of Object.entries(l.items || {})) {
      const [bi, ii] = key.split('.').map(Number);
      const raw = def && def.blocks && def.blocks[bi] && def.blocks[bi].items[ii];
      if (!raw || raw.ask || !Array.isArray(it.sets) || !it.sets.length) continue;
      if (/^Warm-up/.test(def.blocks[bi].title)) continue;
      const sets = it.sets.filter((s) => s && s[0] != null);
      if (!sets.length) continue;
      out.push({ ex: it.ex || raw.ex, day, key, sets, target: targetReps(raw.reps), planned: raw.sets, rpe: it.rpe != null ? it.rpe : null, loaded: !!raw.load, unit: raw.unit });
    }
  }
  return out;
}

/** Did a session earn a step up? Every logged set at or above target, at most one set short (easy days drop one), RPE <= 8. */
export function succeeded(s) {
  if (s.target == null) return false;
  if (s.sets.length < Math.max(1, (s.planned || 1) - 1)) return false;
  if (!s.sets.every((x) => x[0] >= s.target)) return false;
  return s.rpe == null || s.rpe <= 8;
}
const workLoad = (s) => { const w = s.sets.map((x) => x[1]).filter((x) => x != null && x > 0); return w.length ? w[w.length - 1] : null; };
const fmtLb = (n) => String(+n.toFixed(1));

/**
 * Suggested load for `ex` on `day`. ctx: {logs, plan, dec: 'train'|'easy'|'recover'|'feel', score, knee, swapAt}.
 * Returns {lb: number|null, change: 'up'|'hold'|'deload'|'seed'|'none'|'rest', reason}.
 */
export function suggest(ex, day, ctx) {
  const hist = sessions(ctx.plan, ctx.logs).filter((s) => s.ex === ex && s.day < day && workLoad(s) != null);
  const ready = ctx.score != null ? ` · readiness ${ctx.score}` : '';
  if (ctx.dec === 'recover') return { lb: null, change: 'rest', reason: `Recovery day: no heavy work${ready}` };
  if (!hist.length) {
    const seed = seedFor(ex, ctx);
    if (seed) return { lb: seed.lb, change: 'seed', reason: `Start: ${fmtLb(seed.lb)} lb from your assessment (${seed.what})` };
    return { lb: null, change: 'none', reason: 'First time: pick a weight you could lift 3 more times' };
  }
  const last = hist[hist.length - 1], lastLb = workLoad(last);
  let fails = 0;
  for (let i = hist.length - 1; i >= 0 && !succeeded(hist[i]); i--) fails++;
  const meta = LIFTS[ex] || {};
  const kneeHold = meta.knee && ctx.knee != null && ctx.knee >= (ctx.swapAt || 4);
  const what = `${last.sets.length}×${last.target != null ? last.target : '?'}`;
  const rpe = last.rpe != null ? ` at RPE ${fmtLb(last.rpe)}` : '';
  if (fails >= 3) {
    const lb = deload(lastLb);
    return { lb, change: 'deload', reason: `−10% to ${fmtLb(lb)} lb: missed ${fails} sessions in a row, reset and build back${ready}` };
  }
  if (fails > 0) {
    const why = last.rpe != null && last.rpe > 8 && last.sets.every((x) => x[0] >= (last.target || 0)) ? `last set RPE ${fmtLb(last.rpe)}` : `missed ${what}`;
    return { lb: lastLb, change: 'hold', reason: `Same ${fmtLb(lastLb)} lb: ${why} last time${fails > 1 ? ` (${fails} in a row)` : ''}${ready}` };
  }
  if (kneeHold) return { lb: lastLb, change: 'hold', reason: `Hold ${fmtLb(lastLb)} lb: knee at ${ctx.knee}/10${ready}` };
  if (ctx.dec === 'easy') return { lb: lastLb, change: 'hold', reason: `Hold ${fmtLb(lastLb)} lb: easy day, earned the step for next time${ready}` };
  const step = stepFor(ex);
  return { lb: lastLb + step, change: 'up', reason: `+${step} lb: all ${what}${rpe}${ready}` };
}

/** Starting load from the assessment (the latest logged answer for the seed's assessment item). */
export function seedFor(ex, ctx) {
  const src = SEEDS[ex];
  if (!src) return null;
  for (const day of Object.keys(ctx.logs || {}).sort().reverse()) {
    if (day >= (ctx.day || '9999')) continue;
    const def = (ctx.plan.days || {})[day];
    if (!def || def.kind !== 'assess') continue;
    for (const [key, it] of Object.entries((ctx.logs[day] || {}).items || {})) {
      const [bi, ii] = key.split('.').map(Number);
      const raw = def.blocks && def.blocks[bi] && def.blocks[bi].items[ii];
      if (raw && raw.ask === 'num' && raw.ex === src && raw.unit === 'lb' && it.val > 0) return { lb: it.val, what: `${raw.ex === 'goblet_squat' ? 'goblet squat' : raw.ex} ×10` };
    }
  }
  return null;
}

/**
 * Trends per loaded lift: [{ex, sessions: [{day, e1rm, vol, best: bool}], weeks: [{w, vol}], best, last, badge}].
 * badge: 'PR' (best estimated 1RM ever, needs history) | 'beat' (beat the previous session's e1RM or volume) | null.
 */
export function liftTrends(plan, logs) {
  const by = new Map();
  for (const s of sessions(plan, logs)) {
    if (!s.loaded) continue;
    const e1 = Math.max(0, ...s.sets.map((x) => epley(x[0], x[1] || 0)));
    const vol = s.sets.reduce((a, x) => a + (x[0] || 0) * (x[1] || 0), 0);
    if (!e1 && !vol) continue;
    if (!by.has(s.ex)) by.set(s.ex, []);
    const arr = by.get(s.ex), prev = arr.find((x) => x.day === s.day);
    if (prev) { prev.e1rm = Math.max(prev.e1rm, e1); prev.vol += vol; } else arr.push({ day: s.day, e1rm: e1, vol });
  }
  const out = [];
  for (const [ex, ss] of by) {
    const weeks = new Map();
    for (const x of ss) { const w = mondayOf(x.day); weeks.set(w, (weeks.get(w) || 0) + x.vol); }
    const last = ss[ss.length - 1], prior = ss.slice(0, -1), prev = prior[prior.length - 1];
    let badge = null;
    if (prior.length && last.e1rm > Math.max(...prior.map((x) => x.e1rm))) badge = 'PR';
    else if (prev && (last.e1rm > prev.e1rm || last.vol > prev.vol)) badge = 'beat';
    out.push({ ex, sessions: ss, weeks: [...weeks].map(([w, vol]) => ({ w, vol })), best: Math.max(...ss.map((x) => x.e1rm)), last, badge });
  }
  return out.sort((a, b) => (a.last.day < b.last.day ? 1 : a.last.day > b.last.day ? -1 : 0));
}
