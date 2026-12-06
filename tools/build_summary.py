#!/usr/bin/env python3
"""Build the dashboard summary (daily series, 30-day baselines, readiness, streaks, wins) from health.db.

Usage: python3 -I build_summary.py <health.db> <out.json> [--today YYYY-MM-DD]

The output is private health data: it is uploaded outside the web root and only ever served to a signed-in session.
"""
import json, math, os, sqlite3, sys
from datetime import date, datetime, timedelta, timezone

FMT = '%Y-%m-%d %H:%M:%S %z'
DAYS = 400
BASE_DAYS = 30
MIN_BASE = 7
W = {'hrv': 0.4, 'rhr': 0.3, 'sleep': 0.3}
SD_FLOOR = {'hrv': 3.0, 'rhr': 1.5, 'sleep': 0.5}
TRAIN, EASY = 60, 45
Z_CAP = 2.5


def parse(s):
    try:
        return datetime.strptime(s, FMT)
    except (ValueError, TypeError):
        return None


def fnum(s):
    try:
        v = float(s)
        return v if v == v and abs(v) < 1e9 else None
    except (ValueError, TypeError):
        return None


def mean(xs):
    return sum(xs) / len(xs) if xs else None


def median(xs):
    xs = sorted(xs)
    n = len(xs)
    return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2.0


def sdev(xs):
    if len(xs) < 2:
        return 0.0
    m = mean(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / (len(xs) - 1))


def clamp(v, lo=0.0, hi=100.0):
    return max(lo, min(hi, v))


def union_minutes(spans):
    """Total minutes covered by (start, end) datetimes, overlaps counted once (two apps can log the same night)."""
    tot, cur_a, cur_b = 0.0, None, None
    for a, b in sorted(spans):
        if cur_b is None or a > cur_b:
            if cur_b is not None:
                tot += (cur_b - cur_a).total_seconds()
            cur_a, cur_b = a, b
        elif b > cur_b:
            cur_b = b
    if cur_b is not None:
        tot += (cur_b - cur_a).total_seconds()
    return tot / 60.0


def readiness(day, series):
    """series: {'hrv'|'rhr'|'sleep': {date: value}}. Scores `day` against the 30 days before it.

    Each signal: z-score vs its own baseline -> sub-score 60 + 20*z (60 = a normal day for you; RHR inverted).
    Sleep is also bounded by absolute hours. Weighted 40/30/30 over whatever signals exist that day.
    """
    comps, total, wsum = {}, 0.0, 0.0
    for k in ('hrv', 'rhr', 'sleep'):
        v = series[k].get(day)
        base = [series[k][d] for d in (day - timedelta(days=i) for i in range(1, BASE_DAYS + 1)) if d in series[k]]
        if v is None or len(base) < MIN_BASE:
            continue
        m, sd = mean(base), max(sdev(base), SD_FLOOR[k])
        z = (v - m) / sd
        if k == 'rhr':
            z = -z
        z = max(-Z_CAP, min(Z_CAP, z))   # one freak reading must not decide the day
        sub = clamp(60 + 20 * z)
        if k == 'sleep':
            if v < 5:
                sub = min(sub, 35)
            elif v < 6:
                sub = min(sub, 55)
            elif v >= 7.5:
                sub = max(sub, 65)
        comps[k] = {'value': round(v, 1), 'base': round(m, 1), 'z': round(z, 2), 'score': round(sub)}
        total += W[k] * sub
        wsum += W[k]
    if wsum == 0:
        return None
    score = round(total / wsum)
    return {'date': day.isoformat(), 'score': score, 'decision': 'train' if score >= TRAIN else 'easy' if score >= EASY else 'recover',
            'components': comps, 'partial': len(comps) < 3}


def load(con, today):
    first = today - timedelta(days=DAYS - 1)
    lo = (first - timedelta(days=1)).isoformat()
    days = {first + timedelta(days=i): {} for i in range(DAYS)}

    def rows(typ):
        return con.execute('SELECT value, start, end, source FROM records WHERE type = ? AND start >= ?', (typ, lo))

    def put(d, k, v):
        if d in days and v is not None:
            days[d][k] = v

    # resting HR: one value per day (mean if the day has several)
    acc = {}
    for v, s, _, _ in rows('RestingHeartRate'):
        t, x = parse(s), fnum(v)
        if t and x and 25 < x < 150:
            acc.setdefault(t.date(), []).append(x)
    for d, xs in acc.items():
        put(d, 'rhr', round(mean(xs), 1))
    # HRV (SDNN): median of the night's samples (before 06:00) when there are at least two, else of the whole day.
    # Median, not mean: single SDNN readings spike (one odd beat can triple a sample).
    night, allday = {}, {}
    for v, s, _, _ in rows('HeartRateVariabilitySDNN'):
        t, x = parse(s), fnum(v)
        if t and x and 1 < x < 400:
            allday.setdefault(t.date(), []).append(x)
            if t.hour < 6:
                night.setdefault(t.date(), []).append(x)
    for d, xs in allday.items():
        n = night.get(d, [])
        put(d, 'hrv', round(median(n if len(n) >= 2 else xs), 1))
    # sleep: nightly summary (HAE) wins; else the union of the "asleep" segments. A night belongs to the day it ends on
    # (anything starting after 18:00 counts toward the next day).
    spans = {}
    for v, s, e, _ in rows('SleepAnalysis'):
        if 'Asleep' not in (v or ''):
            continue
        a, b = parse(s), parse(e)
        if a and b and timedelta(0) < b - a < timedelta(hours=16):
            spans.setdefault((a + timedelta(hours=6)).date(), []).append((a, b))
    for d, sp in spans.items():
        put(d, 'sleep', round(union_minutes(sp) / 60.0, 2))
    for v, s, e, _ in rows('SleepSummary'):
        b = parse(e)
        try:
            tot = fnum(json.loads(v).get('totalSleep'))
        except (ValueError, AttributeError, TypeError):
            tot = None
        if b and tot is not None and 0 < tot <= 24:
            put(b.date(), 'sleep', round(tot, 2))
    # mindful minutes
    spans = {}
    for _, s, e, _ in rows('MindfulSession'):
        a, b = parse(s), parse(e)
        if a and b and timedelta(0) < b - a < timedelta(hours=6):
            spans.setdefault(a.date(), []).append((a, b))
    for d, sp in spans.items():
        put(d, 'mindful', round(union_minutes(sp), 1))
    # weight / body fat / VO2max: the day's last reading
    for typ, key, lo_v, hi_v, scale in (('BodyMass', 'weight', 80, 400, 1), ('BodyFatPercentage', 'bf', 0.03, 0.6, 100), ('VO2Max', 'vo2', 10, 90, 1)):
        last = {}
        for v, s, _, _ in rows(typ):
            t, x = parse(s), fnum(v)
            if t and x is not None and lo_v < x < hi_v and (t.date() not in last or t > last[t.date()][0]):
                last[t.date()] = (t, x)
        for d, (_, x) in last.items():
            put(d, key, round(x * scale, 1))
    # runs
    runs = []
    for dur, s, dist, unit in con.execute("SELECT duration, start, distance, distance_unit FROM workouts WHERE activity = 'Running' AND start >= ? ORDER BY start", (lo,)):
        t, mi, mins = parse(s), fnum(dist), fnum(dur)
        if not t or not mi or not mins or t.date() not in days:
            continue
        if unit == 'km':
            mi *= 0.621371
        if not 0.1 <= mi <= 60:
            continue
        runs.append({'d': t.date().isoformat(), 'mi': round(mi, 2), 'min': round(mins, 1), 'pace': round(mins / mi, 2)})
        days[t.date()]['run'] = round(days[t.date()].get('run', 0) + mi, 2)
    return days, runs


def streak(days, last, ok):
    """(current, best) run of consecutive days where ok(day) holds; the current one may end on `last` or the day before."""
    best = cur = 0
    for d in sorted(days):
        if d > last:
            break
        cur = cur + 1 if ok(days[d]) else 0
        best = max(best, cur)
    now, d = 0, last
    if not ok(days.get(d, {})):
        d -= timedelta(days=1)
    while d in days and ok(days[d]):
        now += 1
        d -= timedelta(days=1)
    return now, best


def avg(days, key, end, n):
    xs = [days[d][key] for d in (end - timedelta(days=i) for i in range(n)) if d in days and key in days[d]]
    return mean(xs), len(xs)


def build(con, today):
    days, runs = load(con, today)
    core = ('hrv', 'rhr', 'sleep')
    have = [d for d in days if any(k in days[d] for k in core)]
    through = max(have) if have else None
    series = {k: {d: v[k] for d, v in days.items() if k in v} for k in core}
    ready, history = None, []
    if through:
        for i in range(29, -1, -1):
            r = readiness(through - timedelta(days=i), series)
            if r:
                history.append({'d': r['date'], 'score': r['score']})
        ready = readiness(through, series)

    wins, pushes, stats = [], [], {}
    if through:
        for key, label, unit, better in (('rhr', 'Resting HR', 'bpm', -1), ('hrv', 'HRV', 'ms', 1), ('sleep', 'Sleep', 'h', 1)):
            a7, n7 = avg(days, key, through, 7)
            a30, n30 = avg(days, key, through - timedelta(days=7), 30)
            stats[key] = {'avg7': round(a7, 1) if a7 is not None else None, 'avg30': round(a30, 1) if a30 is not None else None}
            if a7 is None or a30 is None or n7 < 3 or n30 < 10:
                continue
            diff = a7 - a30
            thresh = {'rhr': 1.0, 'hrv': 2.0, 'sleep': 0.25}[key]
            if diff * better >= thresh:
                wins.append('%s is averaging %.1f %s this week, %s your last month (%.1f).' % (label, a7, unit, 'better than' if key != 'rhr' else 'down from', a30))
            elif key == 'sleep' and a7 < 6.5:
                pushes.append('Sleep is averaging %.1f h this week. Lights out 30 minutes earlier tonight: it is the cheapest training you can do.' % a7)
            elif key == 'rhr' and diff >= 3:
                pushes.append('Resting HR is up %.0f bpm on your month. Travel, sleep or stress: keep today honest and easy.' % diff)
        vo = sorted((d, v['vo2']) for d, v in days.items() if 'vo2' in v)
        if vo:
            stats['vo2'] = {'latest': vo[-1][1], 'date': vo[-1][0].isoformat()}
            old = [x for d, x in vo if d <= vo[-1][0] - timedelta(days=75)]
            if old and vo[-1][1] - old[-1] >= 0.5:
                wins.append('VO2max is %.1f, up %.1f in about three months. The engine is growing.' % (vo[-1][1], vo[-1][1] - old[-1]))
        wt = sorted((d, v['weight']) for d, v in days.items() if 'weight' in v)
        if wt:
            stats['weight'] = {'latest': wt[-1][1], 'date': wt[-1][0].isoformat()}
        bf = sorted((d, v['bf']) for d, v in days.items() if 'bf' in v)
        if bf:
            stats['bf'] = {'latest': bf[-1][1], 'date': bf[-1][0].isoformat()}

    m_now, m_best = streak(days, through or today, lambda v: v.get('mindful', 0) >= 1)
    s_now, s_best = streak(days, through or today, lambda v: v.get('sleep', 0) >= 7)
    m30 = sum(days[d].get('mindful', 0) for d in (today - timedelta(days=i) for i in range(30)) if d in days)
    if m_now >= 3:
        wins.append('%d days of meditation in a row. That is recovery you are banking.' % m_now)
    elif m_now == 0:
        pushes.append('No mindful minutes on the last day of data. Ten minutes on Insight Timer restarts the streak.')
    # mileage: weeks start Monday
    wk0 = today - timedelta(days=today.weekday())
    weekly = []
    for i in range(25, -1, -1):
        a = wk0 - timedelta(days=7 * i)
        weekly.append({'w': a.isoformat(), 'mi': round(sum(days[a + timedelta(days=j)].get('run', 0) for j in range(7) if a + timedelta(days=j) in days), 2)})
    run_weeks = 0
    for w in reversed(weekly[:-1] if weekly[-1]['mi'] == 0 else weekly):
        if w['mi'] <= 0:
            break
        run_weeks += 1
    yr = [r for r in runs if r['d'][:4] == str(today.year)]
    r90 = [r for r in runs if r['d'] >= (today - timedelta(days=90)).isoformat()]
    stats['runs'] = {'year_mi': round(sum(r['mi'] for r in yr), 1), 'year_n': len(yr), 'week_mi': weekly[-1]['mi'],
                     'mi30': round(sum(r['mi'] for r in runs if r['d'] >= (today - timedelta(days=29)).isoformat()), 1),
                     'longest90': max((r['mi'] for r in r90), default=0)}
    if yr:
        wins.append('%d runs and %.0f miles in %d so far.' % (len(yr), stats['runs']['year_mi'], today.year))
    if r90:
        best = max(r90, key=lambda r: r['mi'])
        if (today - date.fromisoformat(best['d'])).days <= 14:
            wins.append('Your longest run in 90 days was %.1f mi on %s.' % (best['mi'], date.fromisoformat(best['d']).strftime('%b %-d')))
    last_run = date.fromisoformat(runs[-1]['d']) if runs else None
    if last_run and (today - last_run).days >= 7:
        pushes.append('%d days since your last run. An easy mile counts: lace up when the plan says go.' % (today - last_run).days)

    return {
        'v': 1,
        'generated_at': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'today': today.isoformat(),
        'data_through': through.isoformat() if through else None,
        'readiness': ready,
        'readiness_history': history,
        'rules': {'train': TRAIN, 'easy': EASY, 'weights': W, 'baseline_days': BASE_DAYS},
        'stats': stats,
        'streaks': {'mindful': {'now': m_now, 'best': m_best, 'min30': round(m30)}, 'sleep7': {'now': s_now, 'best': s_best}, 'run_weeks': run_weeks},
        'wins': wins, 'pushes': pushes,
        'days': [dict(d=d.isoformat(), **v) for d, v in sorted(days.items()) if v],
        'runs': runs[-40:],
        'weekly_miles': weekly,
    }


def main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 2
    today = None
    if '--today' in argv:
        today = date.fromisoformat(argv[argv.index('--today') + 1])
    if today is None:
        try:
            from zoneinfo import ZoneInfo
            today = datetime.now(ZoneInfo('America/Chicago')).date()
        except Exception:
            today = (datetime.now(timezone.utc) - timedelta(hours=6)).date()
    con = sqlite3.connect('file:' + argv[1] + '?mode=ro', uri=True)
    out = build(con, today)
    tmp = argv[2] + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(out, f, separators=(',', ':'))
    os.replace(tmp, argv[2])
    r = out['readiness']
    print('summary: %d days, through %s, readiness %s, %d wins, %d pushes, %d bytes' % (
        len(out['days']), out['data_through'], ('%d (%s)' % (r['score'], r['decision'])) if r else 'n/a', len(out['wins']), len(out['pushes']), os.path.getsize(argv[2])))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
