#!/usr/bin/env python3
"""Generate FAKE demo data and run it through the real pipeline (Health Auto Export JSON -> health.db -> health.json).

Usage: python3 -I tools/make_demo_data.py [out_dir=demo] [--today YYYY-MM-DD]
Every number is synthetic (seeded random walk). Nothing here came from a real person.
"""
import json, os, random, sqlite3, subprocess, sys
from datetime import date, datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
args = [a for a in sys.argv[1:] if not a.startswith('--')]
OUT = os.path.abspath(args[0] if args else os.path.join(HERE, '..', 'demo'))
TODAY = date.fromisoformat(sys.argv[sys.argv.index('--today') + 1]) if '--today' in sys.argv else date.today()
DAYS = 380
R = random.Random(int(os.environ.get('FIT_DEMO_SEED', '42')))
TZ = '-0600'


def stamp(d, h=0, m=0):
    return datetime(d.year, d.month, d.day, h, m).strftime('%Y-%m-%d %H:%M:%S ') + TZ


os.makedirs(os.path.join(OUT, 'hae'), exist_ok=True)
db = os.path.join(OUT, 'health.db')
if os.path.exists(db):
    os.remove(db)
con = sqlite3.connect(db)
con.executescript("""CREATE TABLE records(type TEXT, source TEXT, unit TEXT, value TEXT, start TEXT, end TEXT);
CREATE TABLE workouts(activity TEXT, source TEXT, duration REAL, duration_unit TEXT, start TEXT, end TEXT, distance REAL, distance_unit TEXT, energy REAL, energy_unit TEXT);""")

hrv, rhr, wt = 44.0, 61.0, 138.0
for i in range(DAYS, -1, -1):
    d = TODAY - timedelta(days=i)
    fitness = (DAYS - i) / DAYS            # slow improvement over the window
    hrv = max(22, min(80, hrv + R.gauss(0, 4) + (46 + 8 * fitness - hrv) * 0.25))
    rhr = max(48, min(75, rhr + R.gauss(0, 1.2) + (60 - 3 * fitness - rhr) * 0.3))
    wt = max(128.0, min(146.0, wt + R.gauss(-0.01, 0.35)))
    sleep = max(4.6, min(8.8, R.gauss(6.9, 0.7)))
    if i == 1:                             # one rough night so the demo shows an "easy day" call nearby
        sleep, hrv = 5.1, 28.0
    metrics = [
        {'name': 'heart_rate_variability', 'units': 'ms', 'data': [{'date': stamp(d, 3, 10), 'qty': round(hrv + R.gauss(0, 3), 1), 'source': 'Demo Watch'},
                                                                    {'date': stamp(d, 4, 40), 'qty': round(hrv + R.gauss(0, 3), 1), 'source': 'Demo Watch'}]},
        {'name': 'resting_heart_rate', 'units': 'count/min', 'data': [{'date': stamp(d), 'qty': round(rhr), 'source': 'Demo Watch'}]},
        {'name': 'step_count', 'units': 'count', 'data': [{'date': stamp(d, 12), 'qty': int(R.gauss(8200, 2200)), 'source': 'Demo Phone'}]},
        {'name': 'sleep_analysis', 'units': 'hr', 'data': [{'sleepStart': stamp(d - timedelta(days=1), 22, 30), 'sleepEnd': stamp(d, 6, 15),
                                                           'totalSleep': round(sleep, 2), 'core': round(sleep * .55, 2), 'deep': round(sleep * .15, 2),
                                                           'rem': round(sleep * .3, 2), 'awake': 0.3, 'inBed': round(sleep + .4, 2), 'asleep': 0, 'source': 'Demo Watch'}]},
    ]
    if R.random() < 0.6:
        metrics.append({'name': 'mindful_minutes', 'units': 'min', 'data': [{'date': stamp(d, 6, 30), 'qty': 10, 'source': 'Demo App'}]})
    if i % 7 == 0:
        metrics.append({'name': 'weight_body_mass', 'units': 'lb', 'data': [{'date': stamp(d, 7), 'qty': round(wt, 1), 'source': 'Demo Scale'}]})
        metrics.append({'name': 'body_fat_percentage', 'units': '%', 'data': [{'date': stamp(d, 7), 'qty': round(25.5 - 2 * fitness + R.gauss(0, .3), 1), 'source': 'Demo Scale'}]})
    if i % 14 == 3:
        metrics.append({'name': 'vo2_max', 'units': 'mL/min·kg', 'data': [{'date': stamp(d, 18), 'qty': round(44.5 + 3 * fitness, 1), 'source': 'Demo Watch'}]})
    json.dump({'data': {'metrics': metrics}}, open(os.path.join(OUT, 'hae', 'HealthAutoExport-%s.json' % d.isoformat()), 'w'))
    if d.weekday() in (1, 3, 5) and i > 1 and R.random() < 0.85:
        mi = round(R.uniform(1.5, 2.5) + 2 * fitness * (1.6 if d.weekday() == 5 else 1), 2)
        mins = round(mi * R.uniform(10.5, 12.5) - 0.8 * fitness * mi, 1)
        s = datetime(d.year, d.month, d.day, 6, 40)
        con.execute('INSERT INTO workouts VALUES(?,?,?,?,?,?,?,?,?,?)', ('Running', 'Demo Watch', mins, 'min', s.strftime('%Y-%m-%d %H:%M:%S ') + TZ,
                    (s + timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S ') + TZ, mi, 'mi', mi * 105, 'Cal'))
con.commit(); con.close()

files = sorted(os.path.join(OUT, 'hae', f) for f in os.listdir(os.path.join(OUT, 'hae')))
subprocess.run([sys.executable, '-I', os.path.join(HERE, 'hae_ingest.py'), db] + files, check=True, stdout=subprocess.DEVNULL)
subprocess.run([sys.executable, '-I', os.path.join(HERE, 'build_summary.py'), db, os.path.join(OUT, 'health.json'), '--today', TODAY.isoformat()], check=True)
print('demo data ->', os.path.join(OUT, 'health.json'))
