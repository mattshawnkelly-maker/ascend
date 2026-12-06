// Browser checks at phone size with a CDP virtual authenticator standing in for Face ID.
// Usage (local, after tests/serve.sh <health.json>): OUT=/tmp/fitui node tests/ui.mjs
// Drives the date through /tmp/fit-test-today and rewrites the throwaway src/private/data/health.json, so local only.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const BASE = process.env.BASE || 'http://localhost:8775/fit/';
const PW = process.env.PW || 'test-fit-pass-1';
const OUT = process.env.OUT || '/tmp/fitui';
const HEALTH = new URL('../src/private/data/health.json', import.meta.url).pathname;
const TODAY_FILE = '/tmp/fit-test-today';
fs.mkdirSync(OUT, { recursive: true });
let pass = 0, fail = 0;
const errs = [];
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${extra}`); } };
const realHealth = fs.readFileSync(HEALTH, 'utf8');
const setHealth = (fn) => { const d = JSON.parse(realHealth); fn(d); fs.writeFileSync(HEALTH, JSON.stringify(d)); };
const setToday = (d) => (d ? fs.writeFileSync(TODAY_FILE, d) : fs.rmSync(TODAY_FILE, { force: true }));

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const page = await ctx.newPage();
page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/401|403|Failed to load resource/.test(m.text())) errs.push(`[${m.type()}] ${m.text()}`); });
page.on('pageerror', (e) => errs.push(`[pageerror] ${e.message}`));
const dataCalls = [];
page.on('response', (r) => { if (r.url().includes('api.php?action=data')) dataCalls.push(r.status()); });
const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
const shot = async (n) => { await page.waitForTimeout(350); await page.screenshot({ path: `${OUT}/${n}.png`, fullPage: true }); };
const text = () => page.locator('#app').innerText();
const noOverflow = async (n) => ok(`${n}: no sideways scroll at 390px`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
const tab = async (name) => { await page.locator('.tab', { hasText: name }).click(); await page.waitForTimeout(250); };
const reload = async () => { await page.reload(); await page.waitForSelector('.tabs, .login'); await page.waitForTimeout(300); };

try {
  // ---------- 1. the gate ----------
  setToday('2026-12-14');
  await page.goto(BASE);
  await page.waitForSelector('.login');
  ok('login gate shown, no app behind it', (await page.locator('.tabs').count()) === 0 && /Private\. Sign in/.test(await text()));
  ok('no passkey yet: the passphrase form leads', await page.locator('input[name=pw]').isVisible() && (await page.locator('#pk-btn').count()) === 0);
  ok('nothing fetched from data before sign-in', dataCalls.length === 0, String(dataCalls));
  await shot('01-login');
  await page.fill('input[name=pw]', 'not-the-passphrase');
  await page.click('.pw-form button');
  await page.waitForSelector('.err');
  ok('wrong passphrase: error, still at the gate', /not it/i.test(await text()) && (await page.locator('.tabs').count()) === 0);
  await page.fill('input[name=pw]', PW);
  await page.click('.pw-form button');
  await page.waitForSelector('.tabs');
  ok('right passphrase opens Today', /Good (morning|afternoon|evening), Alex/.test(await text()));

  // ---------- 2. Today on a strength day (Mon Dec 14), stale health data → "go by feel" ----------
  let t = await text();
  ok('verse of the day from Proverbs', /Proverbs \d+:\d+/.test(t));
  ok('stale data → scheduled plan as written, says when the last data was, offers Sync now / Upload', /As planned/.test(t) && /Health data not synced yet: showing your scheduled plan/.test(t) && /Last health data:/.test(t) && (await page.locator('[data-sync="now"]').count()) === 1, t.slice(0, 400));
  ok("today's session: Strength A with sets x reps", /Strength A: legs \+ core/.test(t) && /Goblet squat/.test(t) && /3 × 10/.test(t));
  const demo = await page.locator('.session a.demo').first().getAttribute('href');
  const demos = await page.locator('a.demo').evaluateAll((as) => as.map((a) => [a.href, a.target, a.rel]));
  ok('demo links go to YouTube in a new tab', /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(demo) && demos.length > 15 && demos.every(([hf, tg, rel]) => hf.startsWith('https://www.youtube.com/') && tg === '_blank' && rel.includes('noopener')), demo);
  ok('daily mobility + mindful minutes cards', /Daily 10-minute mobility/.test(t) && /Mindful minutes/.test(t) && /Insight Timer|last synced day/.test(t));
  await noOverflow('today');

  // ---------- 3. Face ID: add, sign out, sign back in with it ----------
  ok('offers to turn on Face ID', /Turn on Face ID/.test(t));
  await page.locator('.nudge .btn').click();
  await page.waitForFunction(() => !document.querySelector('.nudge'));
  ok('passkey registered (nudge gone)', true);
  await page.locator('.icon-btn[aria-label=Settings]').click();
  ok('settings lists the passkey', /added 20\d\d-/.test(await text()));
  await page.locator('button', { hasText: 'Sign out' }).click();
  await page.waitForSelector('.login');
  ok('signed out: back at the gate, Face ID button leads', await page.locator('#pk-btn').isVisible() && !(await page.locator('input[name=pw]').count()) && !/null|undefined/.test(await text()));
  await shot('02-login-faceid');
  const before = dataCalls.length;
  await page.evaluate(() => fetch('/fit/api.php?action=data').then((r) => r.status)).then((s) => ok('data is 401 while signed out', s === 401, String(s)));
  await page.click('#pk-btn');
  await page.waitForSelector('.tabs');
  ok('Face ID signs in', /Good (morning|afternoon|evening), Alex/.test(await text()) && dataCalls.slice(before).includes(200));

  // ---------- 4. readiness states ----------
  setHealth((d) => { d.readiness.date = '2026-12-14'; d.readiness.score = 84; d.readiness.decision = 'train'; d.data_through = '2026-12-14'; });
  await reload(); t = await text();
  ok('fresh + high score → Train, components shown against "usual"', /\bTrain\b/.test(t) && /Green light/.test(t) && /usual/.test(t) && /this morning/.test(t), t.slice(0, 300));
  await shot('03-today-train');
  setHealth((d) => { d.readiness.date = '2026-12-13'; d.readiness.score = 52; d.readiness.decision = 'easy'; });
  await reload(); t = await text();
  ok("yesterday's data never steers today: scheduled plan as written, no easy banner", /As planned/.test(t) && !/Easy version today/.test(t) && /Goblet squat/.test(t) && /Last health data/.test(t), t.slice(0, 300));
  setHealth((d) => { d.readiness.date = '2026-12-14'; d.readiness.score = 52; d.readiness.decision = 'easy'; });
  await reload(); t = await text();
  ok("today's data + middling score → Train easy, with the easy-version banner", /Train easy/.test(t) && /Easy version today/.test(t));
  setHealth((d) => { d.readiness.date = '2026-12-14'; d.readiness.score = 31; d.readiness.decision = 'recover'; });
  await reload(); t = await text();
  ok('low score → Recover: the session is parked', /\bRecover\b/.test(t) && /Today becomes a recovery day/.test(t) && !/Goblet squat/.test(t));
  await shot('04-today-recover');
  await page.locator('button', { hasText: 'Show it anyway' }).click();
  ok('…but he can still open it', /Goblet squat/.test(await text()));
  setHealth((d) => { d.readiness.date = '2026-12-14'; d.readiness.score = 84; d.readiness.decision = 'train'; d.data_through = '2026-12-14'; });
  await reload();

  // ---------- 5. knee rule ----------
  await page.locator('.knee-pick').first().locator('.knee-btn', { hasText: /^5$/ }).click();
  await page.waitForFunction(() => /knee-friendly swaps are on/.test(document.body.innerText));
  t = await text();
  ok('knee 5 → squat becomes the bench squat, single-leg work becomes a bridge', /Goblet box squat \(to bench\)/.test(t) && /knee swap for goblet squat/.test(t) && /knee swap for step-up/.test(t), t.slice(600, 1400));
  ok('knee 5 → mobility swaps the couch stretch too', /Half-kneeling hip flexor stretch/.test(t));
  await shot('05-today-knee-swap');
  await page.locator('.knee-pick').first().locator('.knee-btn', { hasText: /^8$/ }).click();
  await page.waitForFunction(() => /get it looked at/.test(document.body.innerText));
  ok('knee 8 → recovery day and "get it looked at"', /\bRecover\b/.test(await text()));
  await page.locator('.knee-pick').first().locator('.knee-btn', { hasText: /^2$/ }).click();
  await page.waitForFunction(() => !/knee-friendly swaps are on/.test(document.body.innerText));
  ok('knee 2 → back to the normal session', /Goblet squat/.test(await text()) && !/knee swap/.test(await text()));

  // ---------- 6. log planned vs actual ----------
  await page.locator('button', { hasText: 'Log this session' }).click();
  await page.waitForSelector('.day-nav');
  t = await text();
  ok('log shows the planned session with targets', /Plan: 3 × 10/.test(t) && /Goblet squat/.test(t) && /Knee after/.test(t));
  const goblet = page.locator('.log-item', { hasText: 'Goblet squat' });
  await goblet.locator('input[aria-label="Goblet squat, set 1, weight in pounds"]').fill('35');
  await goblet.locator('button', { hasText: 'Did it as planned' }).click();
  await page.locator('.log-item', { hasText: 'Goblet squat' }).locator('input[aria-label="Goblet squat, set 3, reps"]').fill('8');
  ok('"as planned" fills reps and carries the weight down', await page.locator('input[aria-label="Goblet squat, set 2, reps"]').inputValue() === '10' && await page.locator('input[aria-label="Goblet squat, set 2, weight in pounds"]').inputValue() === '35');
  await page.locator('input[aria-label="Plank, set 1, seconds"]').fill('50');
  await page.locator('.card', { hasText: 'Knee after' }).locator('.knee-btn', { hasText: /^1$/ }).click();
  await page.locator('textarea').fill('Felt strong <b>really</b>');
  await page.locator('.card', { hasText: 'Knee after' }).locator('input[type=checkbox]').check();
  await noOverflow('log');
  await shot('06-log-filled');
  await page.locator('.save-row .btn', { hasText: 'Done' }).click();
  await page.waitForSelector('.hist');
  t = await page.locator('.hist').first().innerText();
  ok('history: planned vs actual side by side', /Goblet squat\s+3 × 10\s+3 sets: 10, 10, 8 @ 35 lb/.test(t) && /Plank\s+2 × 45 s\s+1 set: 50 s/.test(t), t);
  ok('history: knee, mobility and the note as plain text', /Knee after: 1\/10/.test(t) && /mobility ✓/.test(t) && t.includes('Felt strong <b>really</b>') && (await page.locator('.hist b', { hasText: 'really' }).count()) === 0, t);
  await shot('07-log-history');
  await reload();
  await tab('Log');
  ok('the log survives a reload (saved on the server)', await page.locator('input[aria-label="Goblet squat, set 3, reps"]').inputValue() === '8');

  // ---------- 7. plan ----------
  await tab('Plan');
  t = await text();
  ok('plan: assessment, ramp week, 12 weeks', /Assessment day/.test(t) && /Ramp week/.test(t) && /Week 1 · Foundation/.test(t) && /Week 12 · Sharpen \(deload\)/.test(t));
  await page.locator('.day-row', { hasText: 'Sat Feb 27' }).click();
  ok('plan: the long run reaches 10K in week 11', /6\.2 mi/.test(await page.locator('.day.open').innerText()) && /10K day/.test(await text()));
  ok('plan: today is marked done', /✓/.test(await page.locator('#plan-today').innerText()));
  await page.locator('.day-row', { hasText: 'Sun Dec 6' }).click();
  t = await text();
  ok('assessment day: knee self-check, mobility screen, strength baseline, easy mile', /1\. Knee self-check/i.test(t) && /2\. Mobility screen/i.test(t) && /3\. Strength baseline/i.test(t) && /Easy 1 mile/i.test(t), t.slice(0, 300));
  ok('knee rule and gear list on the plan page', /The knee rule/.test(t) && /Slant board/.test(t));
  await noOverflow('plan');
  await shot('08-plan');
  // log the assessment (a past day)
  await page.locator('.day.open .btn', { hasText: 'Log it' }).click();
  await page.waitForSelector('.day-nav');
  await page.locator('input[aria-label="Push-ups, max clean reps"]').fill('22');
  await page.locator('input[aria-label="Balance time, eyes open (max 30), left"]').fill('30');
  await page.locator('input[aria-label="Balance time, eyes open (max 30), right"]').fill('24');
  await page.locator('.log-item', { hasText: 'Toe touch' }).locator('.pick', { hasText: 'Ankles' }).click();
  await page.locator('input[aria-label="Run distance in miles"]').fill('1');
  await page.locator('input[aria-label="Run time, minutes and seconds"]').fill('11:30');
  await shot('09-log-assessment');
  await page.locator('.save-row .btn', { hasText: 'Done' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.hist')].some((e) => /Assessment day/.test(e.innerText)));
  t = await page.locator('.hist', { hasText: 'Assessment day' }).innerText();
  ok('assessment results logged: numbers, left/right, picks, the mile with pace', /22 reps/.test(t) && /L 30 \/ R 24 s/.test(t) && /Ankles/.test(t) && /1 mi in 11:30 \(11:30\/mi\)/.test(t), t);

  // ---------- 8. make-up day ----------
  setToday('2026-12-16'); // Wed: recovery day; Tue's speed run was never done
  setHealth((d) => { d.readiness.date = '2026-12-16'; d.readiness.score = 70; d.readiness.decision = 'train'; d.data_through = '2026-12-16'; });
  await reload();
  t = await text();
  ok('recovery day + green light + an open session → offers the make-up', /Make-up day/.test(t) && /Tue Dec 15/.test(t) && /Speed: Easy \+ strides/.test(t), t.slice(300, 900));
  await page.locator('button', { hasText: 'Log this session' }).click();
  await page.waitForSelector('.day-nav');
  await page.locator('input[aria-label="Run distance in miles"]').fill('1.6');
  await page.locator('input[aria-label="Run time, minutes and seconds"]').fill('19:12');
  await page.locator('.save-row .btn', { hasText: 'Done' }).click();
  await page.waitForFunction(() => /make-up for Tue Dec 15/i.test(document.querySelector('.hist')?.innerText || ''));
  t = await page.locator('.hist').first().innerText();
  ok('make-up logged against Tuesday: planned 1.5 mi → actual with pace', /Easy \+ strides\s+1\.5 mi\s+1\.6 mi in 19:12 \(12:00\/mi\)/.test(t), t);
  await tab('Plan');
  ok('plan: Tuesday now shows done', /✓/.test(await page.locator('.day', { hasText: 'Tue Dec 15' }).innerText()));
  await tab('Today');
  ok('today: no second make-up once it is logged', !/Make-up day/.test(await text()));

  // ---------- 9. trends ----------
  await tab('Trends');
  t = await text();
  ok('trends: streaks and wins', /sessions this week/.test(t) && /2\/4/.test(t) && /days meditating/.test(t) && /Wins/.test(t), t.slice(0, 500));
  for (const c of ['Resting heart rate', 'HRV', 'VO2max', 'Weight', 'Body fat', 'Sleep', 'Mindful minutes', 'Weekly miles', 'Knee after sessions']) {
    const card = page.locator('.card', { has: page.locator('h3', { hasText: new RegExp('^' + c + '$') }) });
    ok(`trends: ${c} chart drawn`, (await card.locator('svg.chart').count()) === 1 && (await card.locator('svg.chart .dot, svg.chart .bar, svg.chart .line').count()) > 0);
  }
  await noOverflow('trends');
  await shot('10-trends-90');
  await page.locator('.seg-btn', { hasText: '1 year' }).click();
  ok('range switch: 1 year draws more points', (await page.locator('.card', { hasText: 'Resting heart rate' }).locator('.dot').count()) > 150);
  await shot('11-trends-365');

  // ---------- 9b. inline logging on Today (2026-12-06): plan vs actual on the same row ----------
  const serverLog = (day) => page.evaluate(async (d) => (await (await fetch('/fit/api.php?action=data', { cache: 'no-store' })).json()).logs[d] || null, day);
  const waitSaved = () => page.waitForFunction(() => document.getElementById('sync-pill')?.hidden !== false, null, { timeout: 8000 }).then(() => page.waitForTimeout(400));
  setToday('2026-12-06');
  setHealth((d) => { d.readiness.date = '2026-12-06'; d.readiness.score = 78; d.readiness.decision = 'train'; d.data_through = '2026-12-06'; });
  await reload();
  t = await text();
  ok('app name: Ascend on the header and the tab title', /Ascend · Sun Dec 6/i.test(t) && (await page.title()) === 'Ascend', await page.title());
  ok('assessment questions get inputs right on Today', (await page.locator('.session input[aria-label="Push-ups, max clean reps"]').count()) === 1 && (await page.locator('.session .item.inline', { hasText: 'Toe touch' }).locator('.pick').count()) === 5);
  ok('earlier Log-tab answers show inline (same log keys)', await page.locator('.session input[aria-label="Push-ups, max clean reps"]').inputValue() === '22' && await page.locator('.session input[aria-label="Balance time, eyes open (max 30), right"]').inputValue() === '24');
  await page.locator('.session input[aria-label="10 slow squats: knee pain"]').fill('2');
  await page.locator('.session input[aria-label="10 slow squats: knee pain"]').press('Enter');
  await page.locator('.session input[aria-label="Goblet squat: weight for 10 smooth reps"]').fill('35');
  await page.locator('.session input[aria-label="Goblet squat: weight for 10 smooth reps"]').blur();
  await waitSaved();
  await page.locator('.session .item.inline', { hasText: 'Deep squat, heels down' }).locator('.pick', { hasText: 'With support' }).click();
  await waitSaved();
  await page.locator('button[aria-label="Start timer: Plank hold (cap 120)"]').click();
  await page.waitForTimeout(2300);
  ok('hold timer counts up on the button', /■ [12] s/.test(await page.locator('button[aria-label="Stop timer: Plank hold (cap 120)"]').innerText()));
  await page.locator('button[aria-label="Stop timer: Plank hold (cap 120)"]').click();
  await page.locator('button[aria-label="Start timer: Side plank hold (cap 60), left"]').click();
  await page.waitForTimeout(1300);
  await page.locator('button[aria-label="Stop timer: Side plank hold (cap 60), left"]').click();
  await waitSaved();
  let L = await serverLog('2026-12-06');
  const it6 = L.items;
  ok('inline answers saved into the same items keys (num, pick, auto-done)', it6['0.1'].val === 2 && it6['0.1'].done === true && it6['1.1'].pick === 'With support' && it6['2.5'].val === 35 && it6['2.0'].val === 22, JSON.stringify(it6));
  ok('timers save seconds: plank, and side plank per leg', it6['2.3'].val >= 2 && it6['2.3'].val <= 3 && it6['2.4'].l >= 1 && it6['2.4'].r == null, JSON.stringify([it6['2.3'], it6['2.4']]));
  ok('Log-tab answers untouched by the inline edits', it6['0.0'].l === 30 && it6['0.0'].r === 24 && it6['1.0'].pick === 'Ankles' && L.run && L.run.mi === 1 && L.status === 'done', JSON.stringify(L));
  await page.locator('input[aria-label="Session note"]').fill('Assessment done, knee quiet.');
  await page.locator('input[aria-label="Session note"]').blur();
  await waitSaved();
  ok('one-line session note saved', (await serverLog('2026-12-06')).notes === 'Assessment done, knee quiet.');
  await tab('Log');
  ok('the Log tab shows the inline actuals', await page.locator('input[aria-label="Goblet squat: weight for 10 smooth reps"]').inputValue() === '35' && await page.locator('input[aria-label="10 slow squats: knee pain"]').inputValue() === '2');
  await tab('Today');
  await noOverflow('today-assessment-inline');
  await shot('12-today-assessment-inline');

  // strength day: set chips, seeded load, rest timer, edit, RPE
  setToday('2026-12-07');
  setHealth((d) => { d.readiness.date = '2026-12-07'; d.readiness.score = 78; d.readiness.decision = 'train'; d.data_through = '2026-12-07'; });
  await reload();
  await page.evaluate(() => { window.__buzz = []; navigator.vibrate = (p) => { window.__buzz.push(p); return true; }; });
  const gob = page.locator('.session .item.inline[data-key="1.0"]');
  ok('load seeded from the assessment, with a reason line', /Start: 35 lb from your assessment/.test(await gob.innerText()), await gob.innerText());
  ok('one chip per set, pre-filled planned reps × suggested weight', (await gob.locator('.set-chip').count()) === 2 && (await gob.locator('.set-chip').first().innerText()) === '10 × 35');
  await gob.locator('.set-chip').nth(0).click();
  await page.waitForSelector('.rest-bar');
  ok('logging a set starts the rest countdown', /Rest \d:\d\d · next: Goblet squat/.test(await page.locator('.rest-bar').innerText()), await page.locator('.rest-bar').innerText());
  await page.waitForTimeout(1200);
  await gob.locator('.set-chip').nth(1).click();
  await waitSaved();
  ok('last set clears the rest bar and checks the lift off', (await page.locator('.rest-bar').count()) === 0 && await gob.locator('.item-check').isChecked());
  await gob.locator('input[aria-label="Goblet squat, RPE of the last set, 1 to 10"]').fill('7');
  await gob.locator('input[aria-label="Goblet squat, RPE of the last set, 1 to 10"]').blur();
  await waitSaved();
  L = await serverLog('2026-12-07');
  const g7 = L.items['1.0'];
  ok('sets saved with a time each, rest seconds between them, RPE', JSON.stringify(g7.sets) === '[[10,35],[10,35]]' && g7.ts.length === 2 && g7.ts.every(Boolean) && g7.rest[0] == null && g7.rest[1] >= 1 && g7.rest[1] < 30 && g7.rpe === 7 && g7.done === true, JSON.stringify(g7));
  // RDL: tap = as planned, long-press = edit to 8 reps @ 40
  const rdl = page.locator('.session .item.inline[data-key="1.1"]');
  await rdl.locator('.set-chip').nth(0).click();
  const chip2 = rdl.locator('.set-chip').nth(1), box = await chip2.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down(); await page.waitForTimeout(800); await page.mouse.up();
  await page.waitForSelector('.set-edit');
  await page.locator('input[aria-label="Dumbbell Romanian deadlift, set 2, reps"]').fill('8');
  await page.locator('input[aria-label="Dumbbell Romanian deadlift, set 2, weight in pounds"]').fill('40');
  await page.locator('.set-edit .btn', { hasText: 'Save' }).click();
  await waitSaved();
  ok('long-press edits a set: 10 planned, 8 done @ 40', (await rdl.locator('.set-chip').nth(1).innerText()) === '8 × 40', await rdl.locator('.set-chip').nth(1).innerText());
  // checkbox = whole item as planned; plank chip = start/stop timer
  const calf = page.locator('.session .item.inline[data-key="1.3"]');
  await calf.locator('.item-check').check();
  const plank = page.locator('.session .item.inline[data-key="2.1"]');
  await plank.locator('.set-chip').nth(0).click();
  await page.waitForTimeout(1300);
  await plank.locator('.set-chip').nth(0).click();
  await waitSaved();
  L = await serverLog('2026-12-07');
  ok('checkbox = done as planned (actual = plan)', JSON.stringify(L.items['1.3'].sets) === '[[10,null],[10,null]]' && L.items['1.3'].done === true, JSON.stringify(L.items['1.3']));
  ok('RDL edit saved on the server', JSON.stringify(L.items['1.1'].sets) === '[[10,35],[8,40]]', JSON.stringify(L.items['1.1']));
  ok('hold chip timer saved its seconds', L.items['2.1'].sets[0][0] >= 1 && L.items['2.1'].sets[0][0] <= 2, JSON.stringify(L.items['2.1']));
  const small = await page.locator('.session button, .session input, .session .hit, .session a.demo').evaluateAll((els) => els.filter((e) => e.offsetParent && e.type !== 'checkbox').map((e) => [e.getAttribute('aria-label') || e.textContent.trim().slice(0, 20), Math.round(e.getBoundingClientRect().height)]).filter(([, hgt]) => hgt < 44));
  ok('every tap target on the session is at least 44px tall', small.length === 0, JSON.stringify(small.slice(0, 6)));
  await noOverflow('today-strength-inline');
  await shot('13-today-set-logger');

  // offline: writes queue in memory, sync when back
  await ctx.setOffline(true);
  await plank.locator('.item-check').check();
  await page.waitForSelector('#sync-pill:not([hidden])');
  ok('offline: the write waits, shown as pending', /1 change waiting/.test(await page.locator('#sync-pill').innerText()) && await plank.locator('.item-check').isChecked());
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForSelector('#sync-pill[hidden]', { state: 'attached', timeout: 10000 });
  ok('back online: the queued write synced', (await serverLog('2026-12-07')).items['2.1'].done === true);

  // next goblet day: progression +5 with the reason line; badge after beating it
  const nextDay = await page.evaluate(async () => { const p = (await (await fetch('/fit/api.php?action=data')).json()).plan; return Object.keys(p.days).sort().find((d) => d > '2026-12-07' && (p.days[d].blocks || []).some((b) => b.items.some((i) => i.ex === 'goblet_squat' && i.load))); });
  setToday(nextDay);
  setHealth((d) => { d.readiness.date = nextDay; d.readiness.score = 78; d.readiness.decision = 'train'; d.data_through = nextDay; });
  await reload();
  const gob2 = page.locator('.session .item.inline', { has: page.locator('.item-name', { hasText: /^Goblet squat/ }) }).first();
  ok(`next session (${nextDay}): +5 lb with the reason`, /\+5 lb: all 2×10 at RPE 7 · readiness 78/.test(await gob2.innerText()), await gob2.innerText());
  ok('beat-last-time / PR badge on the lift logged today', /PR|Beat last time/i.test(await gob2.locator('.tag.pr').innerText()));
  setHealth((d) => { d.readiness.date = nextDay; d.readiness.score = 50; d.readiness.decision = 'easy'; });
  await reload();
  ok('easy readiness holds the load', /Hold 35 lb: easy day/.test(await gob2.innerText()), await gob2.innerText());
  await tab('Trends');
  t = await page.locator('[data-lifts]').innerText();
  ok('trends: est. 1RM and weekly volume per lift', /Goblet squat/.test(t) && /e1RM \d+ lb/.test(t) && /lb moved/.test(t) && (await page.locator('[data-lifts] svg.chart').count()) >= 1, t);
  ok('no streak guilt in the lift cards', !/streak|missed|broke/i.test(t));
  await shot('14-trends-lifts');

  // ---------- 10. nothing private persisted on the device ----------
  const stored = await page.evaluate(async () => {
    const keys = Object.keys(localStorage).concat(Object.keys(sessionStorage));
    const names = 'caches' in window ? await caches.keys() : [];
    const cached = [];
    for (const n of names) for (const r of await (await caches.open(n)).keys()) cached.push(r.url);
    return { keys, cached, cookie: document.cookie };
  });
  ok('no health data in localStorage/sessionStorage, session cookie not readable by scripts', stored.keys.length === 0 && !stored.cookie.includes('fitsid'), JSON.stringify(stored));
  ok('no API response in any cache', !stored.cached.some((u) => u.includes('.php')), JSON.stringify(stored.cached));
} catch (e) {
  fail++;
  console.log(`  ✗ threw: ${e.message.split('\n')[0]}`);
  await page.screenshot({ path: `${OUT}/zz-failure.png`, fullPage: true }).catch(() => {});
} finally {
  fs.writeFileSync(HEALTH, realHealth);
  setToday(null);
}
ok('no console errors or CSP violations', errs.length === 0, '\n    ' + errs.slice(0, 8).join('\n    '));
await browser.close();
console.log(`\n${fail ? fail + ' FAILED' : 'ALL PASS'} (${pass} ok)`);
process.exit(fail ? 1 : 0);
