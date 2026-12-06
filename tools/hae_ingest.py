#!/usr/bin/env python3
"""Merge Health Auto Export (HAE) daily JSON files into health.db. Idempotent.

Usage: python3 -I hae_ingest.py <health.db> <HealthAutoExport-YYYY-MM-DD.json> [...]

- Rows go into the existing `records` table (same type names / date format as the Apple Health export loader).
- `hae_files` remembers each file's sha256: an unchanged file is skipped; a changed one (today's file grows during the day)
  has its old rows removed (tracked in `hae_rows`) and is loaded again. Nothing else in `records` is ever touched.
- The full Apple export already covers each record type up to its last record of that type. HAE rows at or before that
  moment are skipped (they are per-minute aggregates of the same samples and would double-count). The per-type cutoffs
  are computed once, before the first HAE row is inserted, and stored in `hae_meta`.
- Sleep arrives as one nightly summary, stored as type `SleepSummary` (value = JSON, unit hr, start/end = sleepStart/sleepEnd).
- The files are untrusted input: only json.load, fixed field names, type checks; nothing is executed or formatted into SQL.
"""
import hashlib, json, os, re, sqlite3, sys
from datetime import datetime, timedelta, timezone

# HAE metric name -> (records.type, unit as the Apple export wrote it)
MAP = {
    'active_energy': ('ActiveEnergyBurned', 'Cal'),
    'basal_energy_burned': ('BasalEnergyBurned', 'Cal'),
    'apple_exercise_time': ('AppleExerciseTime', 'min'),
    'apple_stand_time': ('AppleStandTime', 'min'),
    'apple_sleeping_wrist_temperature': ('AppleSleepingWristTemperature', 'degF'),
    'blood_oxygen_saturation': ('OxygenSaturation', '%'),
    'body_fat_percentage': ('BodyFatPercentage', '%'),
    'body_mass_index': ('BodyMassIndex', 'count'),
    'lean_body_mass': ('LeanBodyMass', 'lb'),
    'weight_body_mass': ('BodyMass', 'lb'),
    'flights_climbed': ('FlightsClimbed', 'count'),
    'heart_rate': ('HeartRate', 'count/min'),
    'heart_rate_variability': ('HeartRateVariabilitySDNN', 'ms'),
    'mindful_minutes': ('MindfulSession', None),
    'respiratory_rate': ('RespiratoryRate', 'count/min'),
    'resting_heart_rate': ('RestingHeartRate', 'count/min'),
    'walking_heart_rate_average': ('WalkingHeartRateAverage', 'count/min'),
    'step_count': ('StepCount', 'count'),
    'walking_running_distance': ('DistanceWalkingRunning', 'mi'),
    'vo2_max': ('VO2Max', 'mL/min·kg'),
    'time_in_daylight': ('TimeInDaylight', 'min'),
    'running_speed': ('RunningSpeed', 'mi/hr'),
    'running_power': ('RunningPower', 'W'),
    'running_ground_contact_time': ('RunningGroundContactTime', 'ms'),
    'running_stride_length': ('RunningStrideLength', 'm'),
    'running_vertical_oscillation': ('RunningVerticalOscillation', 'cm'),
    'walking_speed': ('WalkingSpeed', 'mi/hr'),
    'walking_step_length': ('WalkingStepLength', 'in'),
    'walking_double_support_percentage': ('WalkingDoubleSupportPercentage', '%'),
    'walking_asymmetry_percentage': ('WalkingAsymmetryPercentage', '%'),
    'stair_speed_down': ('StairDescentSpeed', 'ft/s'),
    'stair_speed_up': ('StairAscentSpeed', 'ft/s'),
    'six_minute_walking_test_distance': ('SixMinuteWalkTestDistance', 'm'),
    'physical_effort': ('PhysicalEffort', 'kcal/hr·kg'),
    'environmental_audio_exposure': ('EnvironmentalAudioExposure', 'dBASPL'),
}
# Percentages: the Apple export stores fractions (0.207), HAE sends 20.7.
FRACTION = {'BodyFatPercentage', 'OxygenSaturation', 'WalkingDoubleSupportPercentage', 'WalkingAsymmetryPercentage'}
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}$')
FMT = '%Y-%m-%d %H:%M:%S %z'
MAX_BYTES = 50 * 1024 * 1024


def ts(s):
    """Validated HAE timestamp -> aware datetime, or None."""
    if not isinstance(s, str) or not DATE_RE.match(s):
        return None
    try:
        return datetime.strptime(s, FMT)
    except ValueError:
        return None


def num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    return float(v) if v == v and abs(v) < 1e9 else None


def text(v, n=80):
    return v[:n] if isinstance(v, str) else ''


def setup(con):
    """Create the tracking tables; on the very first run, record where the Apple export ends for each record type."""
    con.executescript("""
    CREATE TABLE IF NOT EXISTS hae_files(name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, ingested_at TEXT NOT NULL, n_rows INTEGER NOT NULL, n_skipped INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hae_rows(name TEXT NOT NULL, rid INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS ix_hae_rows ON hae_rows(name);
    CREATE TABLE IF NOT EXISTS hae_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """)
    if not con.execute("SELECT 1 FROM hae_meta WHERE key = 'cutoffs_done'").fetchone():
        # No HAE rows exist yet, so everything in `records` is the export. Per type: the latest END of any record, as an
        # instant (offsets differ across DST), rounded up to the whole minute because HAE timestamps are minute-rounded.
        best = {}
        for typ, s in con.execute("SELECT type, max(end) FROM records GROUP BY type, substr(end, 21)"):
            d = ts(s)
            if d and (typ not in best or d > best[typ]):
                best[typ] = d
        for typ, d in best.items():
            if d.second or d.microsecond:
                d = d.replace(second=0, microsecond=0) + timedelta(minutes=1)
            con.execute("INSERT OR REPLACE INTO hae_meta VALUES(?, ?)", ('cutoff:' + typ, d.strftime(FMT)))
        con.execute("INSERT INTO hae_meta VALUES('cutoffs_done', '1')")
    return {k[7:]: ts(v) for k, v in con.execute("SELECT key, value FROM hae_meta WHERE key LIKE 'cutoff:%'")}


def rows_from(doc, cutoffs):
    """Rows (type, source, unit, value, start, end) newer than the export cutoff of their type; the rest are counted."""
    out, skipped, unknown = [], 0, set()
    metrics = doc.get('data', {}).get('metrics') if isinstance(doc, dict) and isinstance(doc.get('data'), dict) else None
    if not isinstance(metrics, list):
        raise ValueError('not a Health Auto Export file (no data.metrics)')
    for m in metrics:
        if not isinstance(m, dict) or not isinstance(m.get('data'), list):
            continue
        name = m.get('name')
        if name == 'sleep_analysis':
            for r in m['data']:
                if not isinstance(r, dict):
                    continue
                a, b = ts(r.get('sleepStart')), ts(r.get('sleepEnd'))
                tot = num(r.get('totalSleep'))
                if not a or not b or tot is None or not 0 <= tot <= 24:
                    continue
                cut = cutoffs.get('SleepAnalysis')
                if cut and b <= cut:
                    skipped += 1
                    continue
                val = {k: round(num(r.get(k)) or 0.0, 4) for k in ('totalSleep', 'core', 'deep', 'rem', 'awake', 'inBed', 'asleep')}
                out.append(('SleepSummary', text(r.get('source')), 'hr', json.dumps(val, sort_keys=True), r['sleepStart'], r['sleepEnd']))
            continue
        if name not in MAP:
            if isinstance(name, str):
                unknown.add(name[:60])
            continue
        typ, unit = MAP[name]
        cut = cutoffs.get(typ)
        for r in m['data']:
            if not isinstance(r, dict):
                continue
            d = ts(r.get('date'))
            if not d:
                continue
            if cut and d <= cut:
                skipped += 1
                continue
            src = text(r.get('source'))
            if typ == 'MindfulSession':
                q = num(r.get('qty'))
                if q is None or not 0 < q <= 1440:
                    continue
                out.append((typ, src, None, 'HKCategoryValueNotApplicable', r['date'], (d + timedelta(minutes=q)).strftime(FMT)))
                continue
            q = num(r.get('Avg')) if typ == 'HeartRate' else num(r.get('qty'))
            if q is None:
                continue
            if typ in FRACTION:
                q = q / 100.0
            out.append((typ, src, unit, repr(round(q, 6)), r['date'], r['date']))
    return out, skipped, unknown


def ingest(con, path, cutoffs):
    name = os.path.basename(path)
    if os.path.getsize(path) > MAX_BYTES:
        raise ValueError('file too large')
    raw = open(path, 'rb').read()
    sha = hashlib.sha256(raw).hexdigest()
    old = con.execute('SELECT sha256 FROM hae_files WHERE name = ?', (name,)).fetchone()
    if old and old[0] == sha:
        return 'unchanged', 0, 0, set()
    rows, skipped, unknown = rows_from(json.loads(raw.decode('utf-8')), cutoffs)
    con.execute('DELETE FROM records WHERE rowid IN (SELECT rid FROM hae_rows WHERE name = ?)', (name,))
    con.execute('DELETE FROM hae_rows WHERE name = ?', (name,))
    cur = con.cursor()
    ids = []
    for r in rows:
        cur.execute('INSERT INTO records(type, source, unit, value, start, end) VALUES(?,?,?,?,?,?)', r)
        ids.append((name, cur.lastrowid))
    con.executemany('INSERT INTO hae_rows VALUES(?,?)', ids)
    con.execute('INSERT OR REPLACE INTO hae_files VALUES(?,?,?,?,?)', (name, sha, datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), len(rows), skipped))
    return ('updated' if old else 'new'), len(rows), skipped, unknown


def main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 2
    con = sqlite3.connect(argv[1])
    con.execute('PRAGMA busy_timeout = 30000')
    bad = 0
    with con:
        cutoffs = setup(con)
    for p in sorted(argv[2:]):
        try:
            with con:  # one transaction per file: all of it or none of it
                status, n, skipped, unknown = ingest(con, p, cutoffs)
            print('%-9s %s rows=%d skipped_before_cutoff=%d%s' % (status, os.path.basename(p), n, skipped,
                  (' unmapped=' + ','.join(sorted(unknown))) if unknown else ''))
        except (ValueError, OSError, UnicodeDecodeError) as e:
            bad += 1
            print('ERROR     %s: %s' % (os.path.basename(p), e))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
