#!/usr/bin/env python3
"""Ingest test on a throwaway DB. Usage: python3 tests/ingest_test.py   (no arguments; builds its own fixtures in a temp dir)"""
import json, os, sqlite3, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, '..', 'tools', 'hae_ingest.py')
fails = 0


def check(name, cond, extra=''):
    global fails
    print(('ok   ' if cond else 'FAIL ') + name + (' ' + str(extra) if extra and not cond else ''))
    fails += 0 if cond else 1


def hae(day, steps, extra_metrics=()):
    return {'data': {'metrics': [
        {'name': 'step_count', 'units': 'count', 'data': [{'date': '%s %02d:00:00 -0600' % (day, h), 'qty': q, 'source': 'W'} for h, q in steps]},
        {'name': 'resting_heart_rate', 'units': 'count/min', 'data': [{'date': day + ' 00:05:00 -0600', 'qty': 66, 'source': 'W'}]},
        {'name': 'body_fat_percentage', 'units': '%', 'data': [{'date': day + ' 07:50:00 -0600', 'qty': 20.7, 'source': 'S'}]},
        {'name': 'mindful_minutes', 'units': 'min', 'data': [{'date': day + ' 06:20:00 -0600', 'qty': 29.05, 'source': 'Insight Timer'}]},
        {'name': 'heart_rate', 'units': 'count/min', 'data': [{'date': day + ' 09:00:00 -0600', 'Min': 60, 'Avg': 62.5, 'Max': 70, 'source': 'W'}]},
        {'name': 'sleep_analysis', 'units': 'hr', 'data': [{'date': day + ' 00:00:00 -0600', 'totalSleep': 6.8, 'core': 4.6, 'deep': 0.7, 'rem': 1.5, 'awake': 0.2,
                                                            'sleepStart': '2026-01-01 22:00:00 -0600', 'sleepEnd': day + ' 05:00:00 -0600', 'source': 'W'}]},
        {'name': 'made_up_metric', 'units': 'x', 'data': [{'date': day + ' 01:00:00 -0600', 'qty': 1}]},
        {'name': 'step_count', 'units': 'count', 'data': 'not-a-list'},
    ] + list(extra_metrics)}}


with tempfile.TemporaryDirectory() as tmp:
    db = os.path.join(tmp, 'h.db')
    inbox = os.path.join(tmp, 'inbox')
    os.mkdir(inbox)
    con = sqlite3.connect(db)
    con.executescript("""CREATE TABLE records(type TEXT, source TEXT, unit TEXT, value TEXT, start TEXT, end TEXT);
    CREATE TABLE workouts(activity TEXT, source TEXT, duration REAL, duration_unit TEXT, start TEXT, end TEXT, distance REAL, distance_unit TEXT, energy REAL, energy_unit TEXT);
    CREATE INDEX ix_rt ON records(type, start);""")
    # "Apple export" ends 2026-01-02 04:54 -0600; one row carries another UTC offset to exercise the instant comparison.
    con.executemany('INSERT INTO records VALUES(?,?,?,?,?,?)', [
        ('StepCount', 'W', 'count', '100', '2026-01-02 03:00:00 -0600', '2026-01-02 03:10:00 -0600'),
        ('StepCount', 'W', 'count', '50', '2026-01-02 04:54:00 -0600', '2026-01-02 04:54:30 -0600'),
        ('StepCount', 'W', 'count', '7', '2026-01-01 23:00:00 -0500', '2026-01-01 23:01:00 -0500'),
        ('RestingHeartRate', 'W', 'count/min', '65', '2026-01-01 00:04:53 -0600', '2026-01-01 21:10:12 -0600'),
    ])
    con.commit()

    def run(*files):
        r = subprocess.run([sys.executable, '-I', TOOL, db] + list(files), capture_output=True, text=True)
        return r.returncode, r.stdout + r.stderr

    def write(name, doc):
        p = os.path.join(inbox, name)
        open(p, 'w').write(doc if isinstance(doc, str) else json.dumps(doc))
        return p

    def count(where='1'):
        return con.execute('SELECT count(*) FROM records WHERE ' + where).fetchone()[0]

    f1 = write('HealthAutoExport-2026-01-02.json', hae('2026-01-02', [(2, 10), (4, 20), (5, 30), (9, 40)]))
    f2 = write('HealthAutoExport-2026-01-03.json', hae('2026-01-03', [(8, 500)]))
    rc, out = run(f1, f2)
    check('first run exits 0', rc == 0, out)
    cut = dict(con.execute("SELECT key, value FROM hae_meta"))
    check('step cutoff = latest export END, rounded up to the minute', cut.get('cutoff:StepCount') == '2026-01-02 04:55:00 -0600', cut)
    check('steps at/before the cutoff are skipped (02:00, 04:00), later ones kept', count("type='StepCount' AND start LIKE '2026-01-02%'") == 4, count("type='StepCount'"))
    check('RHR: the export stopped a day earlier for this type, so both HAE days are kept', count("type='RestingHeartRate'") == 3)
    check('body fat stored as a fraction', con.execute("SELECT value FROM records WHERE type='BodyFatPercentage' LIMIT 1").fetchone()[0] == '0.207')
    check('heart rate uses Avg', con.execute("SELECT value FROM records WHERE type='HeartRate' LIMIT 1").fetchone()[0] == '62.5')
    m = con.execute("SELECT start, end FROM records WHERE type='MindfulSession' ORDER BY start LIMIT 1").fetchone()
    check('mindful session gets an end time', m == ('2026-01-02 06:20:00 -0600', '2026-01-02 06:49:03 -0600'), m)
    check('sleep summary kept when the night ends after the cutoff', count("type='SleepSummary'") == 2)
    check('unknown metric ignored', count("type LIKE '%made_up%'") == 0 and 'unmapped=made_up_metric' in out)
    n1 = count()
    rc, out = run(f1, f2)
    check('second run: unchanged, same row count', rc == 0 and out.count('unchanged') == 2 and count() == n1, out)
    # today's file grows: more steps later in the day
    write('HealthAutoExport-2026-01-03.json', hae('2026-01-03', [(8, 500), (12, 250)]))
    rc, out = run(f2)
    check('changed file is replaced, not appended', 'updated' in out and count() == n1 + 1 and count("type='StepCount' AND start LIKE '2026-01-03%'") == 2, out)
    check('hae_rows tracks exactly the HAE rows', con.execute('SELECT count(*) FROM hae_rows').fetchone()[0] == count() - 4)
    check('export rows untouched', count("source='W' AND value IN ('100','50','7','65')") == 4)
    bad = write('HealthAutoExport-2026-01-04.json', '{"data": {"metrics": [{"name": "step_count", "data": [{"date": "2026-01-04 01:00:00 -0600", "qty": "5; DROP TABLE records"}, {"date": "nope", "qty": 5}, {"date": "2026-01-04 01:00:00 -0600", "qty": 1e99}]}]}}')
    rc, out = run(bad)
    check('hostile values are dropped, not stored', rc == 0 and count("start LIKE '2026-01-04%'") == 0, out)
    junk = write('HealthAutoExport-2026-01-05.json', '[1, 2, 3')
    rc, out = run(junk, f1)
    check('a broken file fails alone (exit 1) and the others still load', rc == 1 and 'ERROR' in out and 'unchanged' in out, out)
    check('table still there', count() == n1 + 1)

print('\n%s' % ('ALL PASS' if not fails else '%d FAILED' % fails))
sys.exit(1 if fails else 0)
