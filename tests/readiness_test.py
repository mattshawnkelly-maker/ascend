#!/usr/bin/env python3
"""Readiness scoring test. Usage: python3 tests/readiness_test.py"""
import os, sys
from datetime import date, timedelta
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'tools'))
from build_summary import readiness, union_minutes, streak
from datetime import datetime

D = date(2026, 12, 2)
fails = 0


def check(name, cond, extra=''):
    global fails
    print(('ok   ' if cond else 'FAIL ') + name + ((' ' + str(extra)) if not cond else ''))
    fails += 0 if cond else 1


def series(hrv, rhr, sleep, n=30):
    # baseline: HRV 40±4, RHR 60±2, sleep 7±0.6 (alternating), then the test day
    s = {'hrv': {}, 'rhr': {}, 'sleep': {}}
    for i in range(1, n + 1):
        sign = 1 if i % 2 else -1
        d = D - timedelta(days=i)
        s['hrv'][d], s['rhr'][d], s['sleep'][d] = 40 + 4 * sign, 60 + 2 * sign, 7 + 0.6 * sign
    for k, v in (('hrv', hrv), ('rhr', rhr), ('sleep', sleep)):
        if v is not None:
            s[k][D] = v
    return s


r = readiness(D, series(40, 60, 7))
check('a normal day scores 60 and says train', r['score'] == 60 and r['decision'] == 'train', r)
r = readiness(D, series(48, 56, 8))
check('a great day scores high', r['score'] >= 85 and r['decision'] == 'train', r)
r = readiness(D, series(30, 66, 4.5))
check('low HRV + high RHR + short sleep says recover', r['decision'] == 'recover' and r['score'] < 30, r)
r = readiness(D, series(40, 60, 6.0))
check('a short night alone pulls a normal day down to easy', r['decision'] == 'easy', r)
r = readiness(D, series(400, 60, 7))
check('one freak HRV reading is capped (z <= 2.5)', r['components']['hrv']['z'] == 2.5, r)
r = readiness(D, series(40, 60, 9))
check('RHR is inverted: higher is worse', readiness(D, series(40, 66, 7))['score'] < 60 < readiness(D, series(40, 55, 7))['score'])
r = readiness(D, series(40, None, None))
check('missing signals: partial score from what exists', r['partial'] and list(r['components']) == ['hrv'] and r['score'] == 60, r)
check('no data that day: no score', readiness(D, series(None, None, None)) is None)
check('too little baseline: no score', readiness(D, series(40, 60, 7, n=5)) is None)
t = lambda h, m=0: datetime(2026, 1, 1, h, m)
check('overlapping sleep segments are counted once', union_minutes([(t(1), t(3)), (t(2), t(4)), (t(5), t(5, 30))]) == 210)
days = {D - timedelta(days=i): ({'mindful': 10} if i not in (0, 4) else {}) for i in range(10)}
check('a streak survives "today has no data yet"', streak(days, D, lambda v: v.get('mindful', 0) >= 1) == (3, 5), streak(days, D, lambda v: v.get('mindful', 0) >= 1))
print('\n%s' % ('ALL PASS' if not fails else '%d FAILED' % fails))
sys.exit(1 if fails else 0)
