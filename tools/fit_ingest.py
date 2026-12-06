#!/usr/bin/env python3
"""Add HealthFit .fit workouts to health.db `workouts` (Health Auto Export files carry no workouts). Idempotent.

Usage: python3 -I fit_ingest.py <health.db> <file.fit> [...]      (--dry-run as first argument: decode and print only)

Reads only the FIT `session` message (sport, start, timer time, distance, calories). A workout is skipped when the table
already has the same activity starting within two minutes of it (the Apple export loader may have it already).
The files are untrusted: the decoder is bounds-checked, reads fixed fields and never executes or evaluates anything.
"""
import os, re, sqlite3, struct, sys
from datetime import datetime, timedelta, timezone

FIT_EPOCH = datetime(1989, 12, 31, tzinfo=timezone.utc)
SPORT = {1: 'Running', 2: 'Cycling', 5: 'Swimming', 11: 'Walking', 17: 'Hiking', 4: 'FunctionalStrengthTraining', 10: 'FunctionalStrengthTraining'}
NAME_RE = re.compile(r'^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})-')
FMT = '%Y-%m-%d %H:%M:%S %z'
MAX_BYTES = 30 * 1024 * 1024


def sessions(buf):
    """Yield {field_number: int} for every session message (global 18) in a FIT file."""
    if len(buf) < 14 or buf[0] not in (12, 14) or buf[8:12] != b'.FIT':
        raise ValueError('not a FIT file')
    pos = buf[0]
    end = min(len(buf), pos + struct.unpack_from('<I', buf, 4)[0])
    defs = {}
    while pos < end:
        h = buf[pos]
        pos += 1
        if h & 0x80:                       # compressed-timestamp data message
            local = (h >> 5) & 0x3
        elif h & 0x40:                     # definition message
            if pos + 5 > end:
                raise ValueError('truncated definition')
            big = buf[pos + 1] == 1
            gnum = struct.unpack_from('>H' if big else '<H', buf, pos + 2)[0]
            n = buf[pos + 4]
            pos += 5
            if pos + 3 * n > end:
                raise ValueError('truncated definition')
            fields = [(buf[pos + 3 * i], buf[pos + 3 * i + 1]) for i in range(n)]
            pos += 3 * n
            if h & 0x20:                   # developer fields: only their sizes matter
                if pos >= end:
                    raise ValueError('truncated definition')
                nd = buf[pos]
                pos += 1
                if pos + 3 * nd > end:
                    raise ValueError('truncated definition')
                fields += [(None, buf[pos + 3 * i + 1]) for i in range(nd)]
                pos += 3 * nd
            defs[h & 0x0F] = (gnum, big, fields)
            continue
        else:
            local = h & 0x0F
        if local not in defs:
            raise ValueError('data message without a definition')
        gnum, big, fields = defs[local]
        size = sum(s for _, s in fields)
        if pos + size > end:
            raise ValueError('truncated data message')
        if gnum == 18:
            out, p = {}, pos
            for num, s in fields:
                if num is not None and s in (1, 2, 4):
                    v = int.from_bytes(buf[p:p + s], 'big' if big else 'little')
                    if v != (1 << (8 * s)) - 1:      # all-ones = "invalid" in FIT
                        out[num] = v
                p += s
            yield out
        pos += size


def decode(path):
    if os.path.getsize(path) > MAX_BYTES:
        raise ValueError('file too large')
    name = os.path.basename(path)
    for s in sessions(open(path, 'rb').read()):
        if 2 not in s or (7 not in s and 8 not in s):
            continue
        start = FIT_EPOCH + timedelta(seconds=s[2])
        timer = s.get(8, s.get(7)) / 1000.0
        elapsed = s.get(7, s.get(8)) / 1000.0
        if not (0 < elapsed < 86400 * 2) or not (datetime(2010, 1, 1, tzinfo=timezone.utc) < start < datetime.now(timezone.utc) + timedelta(days=2)):
            continue
        # FIT times are UTC. The file name carries the local wall-clock start: use it to recover the UTC offset (to 15 min).
        off = timedelta(hours=-6)
        m = NAME_RE.match(name)
        if m:
            try:
                local = datetime(*map(int, m.groups()), tzinfo=timezone.utc)
                q = round((local - start).total_seconds() / 900) * 900
                if abs(q) <= 14 * 3600:
                    off = timedelta(seconds=q)
            except ValueError:
                pass
        tz = timezone(off)
        dist_m = s.get(9, 0) / 100.0
        yield {
            'activity': SPORT.get(s.get(5), 'Other'), 'source': 'HealthFit',
            'duration': timer / 60.0, 'start_dt': start,
            'start': start.astimezone(tz).strftime(FMT), 'end': (start + timedelta(seconds=elapsed)).astimezone(tz).strftime(FMT),
            'distance': round(dist_m / 1609.344, 5) if 0 < dist_m < 500000 else None,
            'energy': float(s[11]) if 0 < s.get(11, 0) < 20000 else None,
        }


def have(con, w):
    lo = (w['start_dt'] - timedelta(days=1)).strftime('%Y-%m-%d')
    hi = (w['start_dt'] + timedelta(days=2)).strftime('%Y-%m-%d')
    for (s,) in con.execute('SELECT start FROM workouts WHERE activity = ? AND start >= ? AND start < ?', (w['activity'], lo, hi)):
        try:
            if abs((datetime.strptime(s, FMT) - w['start_dt']).total_seconds()) <= 120:
                return True
        except (ValueError, TypeError):
            pass
    return False


def main(argv):
    dry = len(argv) > 1 and argv[1] == '--dry-run'
    args = argv[2:] if dry else argv[1:]
    if len(args) < 2:
        print(__doc__)
        return 2
    con = sqlite3.connect(args[0])
    con.execute('PRAGMA busy_timeout = 30000')
    bad = 0
    for p in sorted(args[1:]):
        try:
            ws = list(decode(p))
            if not ws:
                raise ValueError('no session message')
            for w in ws:
                line = '%s %s %.1f min %s mi %s' % (w['activity'], w['start'], w['duration'], w['distance'], os.path.basename(p)[:40])
                if have(con, w):
                    print('have      ' + line)
                elif dry:
                    print('would add ' + line)
                else:
                    with con:
                        con.execute('INSERT INTO workouts(activity, source, duration, duration_unit, start, end, distance, distance_unit, energy, energy_unit) VALUES(?,?,?,?,?,?,?,?,?,?)',
                                    (w['activity'], w['source'], w['duration'], 'min', w['start'], w['end'], w['distance'], 'mi' if w['distance'] else None, w['energy'], 'Cal' if w['energy'] else None))
                    print('added     ' + line)
        except (ValueError, OSError, struct.error, IndexError) as e:
            bad += 1
            print('ERROR     %s: %s' % (os.path.basename(p)[:60], e))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
