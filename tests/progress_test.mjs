// Unit test for the progression engine (src/public/progress.js). Usage: node tests/progress_test.mjs
import { suggest, succeeded, deload, stepFor, targetReps, epley, liftTrends, sessions } from '../src/public/progress.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${extra}`); } };

// A tiny plan: an assessment day, then strength days with goblet squat (lower, knee-sensitive), RDL (lower) and OHP (upper).
const plan = { knee: { swap_at: 4 }, days: {
  '2026-12-06': { kind: 'assess', blocks: [{ title: '3. Strength baseline', items: [{ ex: 'goblet_squat', ask: 'num', unit: 'lb', label: 'Goblet squat: weight for 10' }] }] },
} };
const strength = { kind: 'strength', blocks: [{ title: 'Warm-up (5 min)', items: [{ ex: 'bw_squat', sets: 1, reps: '10', unit: 'reps' }] },
  { title: 'Strength', items: [{ ex: 'goblet_squat', sets: 3, reps: '5', unit: 'reps', load: true }, { ex: 'rdl', sets: 3, reps: '5', unit: 'reps', load: true }, { ex: 'ohp', sets: 3, reps: '5', unit: 'reps', load: true }, { ex: 'plank', sets: 2, reps: '30', unit: 'sec' }] }] };
for (const d of ['2026-12-07', '2026-12-09', '2026-12-11', '2026-12-14', '2026-12-16', '2026-12-18', '2026-12-21']) plan.days[d] = strength;
const sets = (n, reps, lb) => Array.from({ length: n }, () => [reps, lb]);
const ctx = (logs, extra = {}) => ({ plan, logs, dec: 'train', score: 78, knee: null, swapAt: 4, day: '2026-12-21', ...extra });

// helpers
ok('targetReps: "10" → 10, "8/side" → 8, "max-2" → null', targetReps('10') === 10 && targetReps('8/side') === 8 && targetReps('max-2') === null);
ok('steps: upper +5, lower +10, knee-sensitive lower +5', stepFor('ohp') === 5 && stepFor('rdl') === 10 && stepFor('goblet_squat') === 5 && stepFor('split_squat') === 5);
ok('deload: 10% off, down to the 5 lb', deload(50) === 45 && deload(35) === 30 && deload(100) === 90 && deload(5) === 5);
ok('Epley: 100 lb × 10 → 133.3', Math.abs(epley(10, 100) - 133.33) < 0.01 && epley(5, 0) === 0);
ok('success needs every set at target and RPE ≤ 8', succeeded({ target: 5, planned: 3, sets: sets(3, 5, 40), rpe: 8 }) && !succeeded({ target: 5, planned: 3, sets: sets(3, 5, 40), rpe: 9 }) && !succeeded({ target: 5, planned: 3, sets: [[5, 40], [5, 40], [4, 40]], rpe: 7 }));
ok('an easy day (one set dropped) can still succeed; two short cannot', succeeded({ target: 5, planned: 3, sets: sets(2, 5, 40), rpe: null }) && !succeeded({ target: 5, planned: 3, sets: sets(1, 5, 40), rpe: null }));

// seed from the assessment
const assess = { '2026-12-06': { items: { '0.0': { val: 35 } } } };
let r = suggest('goblet_squat', '2026-12-07', ctx(assess, { day: '2026-12-07' }));
ok('no history: seeded from the assessment goblet squat 10-rep weight', r.lb === 35 && r.change === 'seed' && /assessment/.test(r.reason), JSON.stringify(r));
r = suggest('rdl', '2026-12-07', ctx(assess, { day: '2026-12-07' }));
ok('RDL seeded from the goblet squat too', r.lb === 35 && r.change === 'seed', JSON.stringify(r));
r = suggest('ohp', '2026-12-07', ctx(assess, { day: '2026-12-07' }));
ok('no history, no seed: no number, a hint instead', r.lb == null && r.change === 'none', JSON.stringify(r));

// progression
const L1 = { ...assess, '2026-12-07': { items: { '1.0': { sets: sets(3, 5, 35), rpe: 7 }, '1.1': { sets: sets(3, 5, 40), rpe: 7 }, '1.2': { sets: sets(3, 5, 20), rpe: 7 } } } };
r = suggest('goblet_squat', '2026-12-09', ctx(L1));
ok('all sets hit at RPE 7 → +5 on the knee-sensitive squat, reason line', r.lb === 40 && r.change === 'up' && r.reason === '+5 lb: all 3×5 at RPE 7 · readiness 78', JSON.stringify(r));
ok('lower body → +10 (RDL)', suggest('rdl', '2026-12-09', ctx(L1)).lb === 50);
ok('upper body → +5 (OHP)', suggest('ohp', '2026-12-09', ctx(L1)).lb === 25);
r = suggest('ohp', '2026-12-09', ctx({ '2026-12-07': { items: { '1.2': { sets: sets(3, 5, 20), rpe: 9 } } } }));
ok('target hit but last-set RPE 9 → same load', r.lb === 20 && r.change === 'hold' && /RPE 9/.test(r.reason), JSON.stringify(r));
r = suggest('ohp', '2026-12-09', ctx({ '2026-12-07': { items: { '1.2': { sets: sets(3, 5, 20) } } } }));
ok('no RPE recorded counts as a pass', r.lb === 25 && r.change === 'up', JSON.stringify(r));

// readiness + knee gates
r = suggest('goblet_squat', '2026-12-09', ctx(L1, { dec: 'easy', score: 52 }));
ok('easy → hold the load', r.lb === 35 && r.change === 'hold' && /easy day/.test(r.reason) && /readiness 52/.test(r.reason), JSON.stringify(r));
r = suggest('goblet_squat', '2026-12-09', ctx(L1, { dec: 'recover', score: 38 }));
ok('recover → no heavy work', r.lb == null && r.change === 'rest' && /no heavy work/.test(r.reason), JSON.stringify(r));
r = suggest('goblet_squat', '2026-12-09', ctx(L1, { knee: 5 }));
ok('knee 5 on a knee-sensitive lift → hold', r.lb === 35 && r.change === 'hold' && /knee at 5\/10/.test(r.reason), JSON.stringify(r));
ok('knee 5 does not hold the upper body', suggest('ohp', '2026-12-09', ctx(L1, { knee: 5 })).lb === 25);
ok('no readiness data (plan as written) still progresses, no score in the reason', (() => { const x = suggest('rdl', '2026-12-09', ctx(L1, { dec: 'feel', score: null })); return x.lb === 50 && !/readiness/.test(x.reason); })());

// misses: repeat, then 3 in a row → deload 10%
const miss = (lb) => ({ items: { '1.1': { sets: [[5, lb], [5, lb], [3, lb]], rpe: 9 } } });
const M = { '2026-12-07': { items: { '1.1': { sets: sets(3, 5, 50) } } }, '2026-12-09': miss(60) };
r = suggest('rdl', '2026-12-11', ctx(M));
ok('missed → repeat the same load', r.lb === 60 && r.change === 'hold' && /missed 3×5/.test(r.reason), JSON.stringify(r));
r = suggest('rdl', '2026-12-14', ctx({ ...M, '2026-12-11': miss(60) }));
ok('2 misses → still repeat', r.lb === 60 && r.change === 'hold' && /2 in a row/.test(r.reason), JSON.stringify(r));
r = suggest('rdl', '2026-12-16', ctx({ ...M, '2026-12-11': miss(60), '2026-12-14': miss(60) }));
ok('3 failed sessions in a row → deload 10%', r.lb === 50 && r.change === 'deload' && /−10%/.test(r.reason), JSON.stringify(r));
r = suggest('rdl', '2026-12-18', ctx({ ...M, '2026-12-11': miss(60), '2026-12-14': miss(60), '2026-12-16': { items: { '1.1': { sets: sets(3, 5, 50), rpe: 7 } } } }));
ok('a success after the deload resets the count → +10', r.lb === 60 && r.change === 'up', JSON.stringify(r));

// a knee swap keeps its own history; warm-ups and same-day logs are ignored
const SW = { '2026-12-07': { items: { '1.0': { ex: 'box_squat', sets: sets(3, 5, 30) }, '0.0': { sets: [[10, null]] } } } };
ok('swapped lift logs under its own name', suggest('box_squat', '2026-12-09', ctx(SW)).lb === 35 && sessions(plan, SW).every((s) => s.ex === 'box_squat'));
ok("today's own sets don't move today's suggestion", suggest('goblet_squat', '2026-12-07', ctx(L1, { day: '2026-12-07' })).change === 'seed');

// trends: e1RM, weekly volume, badges
const T = { '2026-12-07': { items: { '1.1': { sets: sets(3, 5, 40) } } }, '2026-12-09': { items: { '1.1': { sets: sets(3, 5, 50) } } }, '2026-12-14': { items: { '1.1': { sets: [[5, 50], [5, 50], [4, 50]] } } } };
let tr = liftTrends(plan, T).find((x) => x.ex === 'rdl');
ok('e1RM per session (Epley, best set)', Math.abs(tr.sessions[0].e1rm - 46.67) < 0.01 && Math.abs(tr.best - 58.33) < 0.01, JSON.stringify(tr.sessions));
ok('weekly volume (reps × lb, by Monday)', tr.weeks.length === 2 && tr.weeks[0].w === '2026-12-07' && tr.weeks[0].vol === 600 + 750 && tr.weeks[1].vol === 700, JSON.stringify(tr.weeks));
ok('no badge when the last session was not better', tr.badge === null);
tr = liftTrends(plan, { ...T, '2026-12-16': { items: { '1.1': { sets: sets(3, 6, 50) } } } }).find((x) => x.ex === 'rdl');
ok('PR badge for a best-ever e1RM', tr.badge === 'PR');
tr = liftTrends(plan, { ...T, '2026-12-16': { items: { '1.1': { sets: sets(3, 5, 45).concat([[5, 45]]) } } } }).find((x) => x.ex === 'rdl');
ok('"beat last time" badge when volume beats the last session', tr.badge === 'beat', JSON.stringify(tr.last));
ok('only loaded lifts are trended (plank is not)', !liftTrends(plan, { '2026-12-07': { items: { '1.3': { sets: [[40, null]] } } } }).length);

console.log(`\n${fail ? fail + ' FAILED' : 'ALL PASS'} (${pass} ok)`);
process.exit(fail ? 1 : 0);
