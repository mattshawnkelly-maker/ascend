#!/usr/bin/env python3
"""Generate src/private/plan.json: exercise library (with verified YouTube demos), daily mobility flow, and the dated plan.

Usage: python3 tools/build_plan.py [--offline]
  Every YouTube id is checked against YouTube's oEmbed endpoint (title + channel come from there, cached in
  tools/yt_cache.json). --offline uses the cache only. An exercise without a verified video gets a YouTube search link.

Dates: assessment on FIT_PLAN_START (a Sunday; default: the most recent Sunday), a 7-day ramp, then 12 weeks from
the following Monday (re-test in week 12). The 12-week program is the v1 default: it is meant to be tuned from the assessment and ramp-week logs.
"""
import json, os, sys, urllib.parse, urllib.request
from datetime import date, timedelta

_s = os.environ.get('FIT_PLAN_START')
PLAN_START = date.fromisoformat(_s) if _s else date.today() - timedelta(days=(date.today().weekday() + 1) % 7)

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'src', 'private', 'plan.json')
CACHE = os.path.join(HERE, 'yt_cache.json')

# id: (name, youtube id, one-line cue, knee-friendly swap id or None)
EX = {
    # lower
    'goblet_squat': ('Goblet squat', 'gCESNsDsbqk', 'Chest tall, elbows inside knees, sit between your hips. Depth you own, no pain.', 'box_squat'),
    'box_squat': ('Goblet box squat (to bench)', 'mIJub2k6YNg', 'Sit back to the bench, light touch, stand. Shins stay close to vertical.', None),
    'bw_squat': ('Bodyweight squat', 'P-yaD24bUE8', 'Slow down, stand up strong. Knees track over toes.', 'box_squat'),
    'rdl': ('Dumbbell Romanian deadlift', 'hQgFixeXdZo', 'Soft knees, push hips back, flat back, feel the hamstrings.', None),
    'split_squat': ('Split squat', 'SX7BtPh_pL0', 'Tall torso, drop straight down, front heel heavy.', 'sl_glute_bridge'),
    'reverse_lunge': ('Reverse lunge', 'Ry-wqegeKlE', 'Step back softly, front shin vertical, drive through the front heel.', 'hip_thrust'),
    'step_up': ('Step-up', '7AtIjR-QqVA', 'Whole foot on the bench or step, stand tall, lower slowly for 3 seconds.', 'sl_glute_bridge'),
    'hip_thrust': ('Hip thrust (shoulders on bench)', 'Q2PMzlxGRFU', 'Ribs down, chin tucked, squeeze glutes for a full second at the top.', None),
    'sl_glute_bridge': ('Single-leg glute bridge', 'b1zTCyGJXCQ', 'Hips level, push through the heel, pause at the top.', None),
    'kb_swing': ('Kettlebell swing', 'bDCeXbMJVNs', 'It is a hinge, not a squat. Snap the hips, arms are ropes.', None),
    'calf_raise': ('Single-leg calf raise', 'qPd73snQfUs', 'Full range: up for 1, down for 3. Hold the rack for balance.', None),
    'wall_sit': ('Wall sit', 'cWTZ8Am1Ee0', 'Back flat on the wall, only as low as is pain-free.', None),
    'tke': ('Banded terminal knee extension', 'W7n9dUiEbLM', 'Band behind the knee, straighten fully and squeeze the quad. (Needs a band.)', None),
    # upper
    'push_up': ('Push-up', 'IODxDxX7oi4', 'Body like a plank, elbows about 45 degrees, chest to the floor.', None),
    'db_bench': ('Dumbbell bench press', None, 'Feet planted, shoulder blades pinned, lower with control.', None),
    'pull_up': ('Pull-up', 'eGo4IYlbE5g', 'Start from a dead hang, pull elbows to ribs. No rep yet? Do 5-second lowers.', None),
    'inverted_row': ('Inverted row (bar in the rack)', 'TNmIC0slenQ', 'Body straight, pull chest to the bar, pause.', None),
    'db_row': ('Single-arm dumbbell row', 'dFzUjzfih7k', 'Flat back, pull to the hip, no twisting.', None),
    'ohp': ('Standing dumbbell overhead press', 'Did01dFR3Lk', 'Glutes and abs tight, press straight up, biceps by ears.', None),
    'rev_fly': ('Dumbbell reverse fly', '3MKmYlhxgOo', 'Light weight, hinge forward, lead with the elbows.', None),
    'dead_hang': ('Dead hang', '3CEmHJXbNpc', 'Hang long, shoulders relaxed then lightly packed. Breathe.', None),
    # core
    'plank': ('Plank', 'A2b2EmIg0dA', 'Squeeze glutes, pull elbows toward toes, do not sag.', None),
    'side_plank': ('Side plank', 'XeN4pEZZJNI', 'Straight line ear to ankle, hips high.', None),
    'dead_bug': ('Dead bug', 'GbSC02oU3To', 'Low back stays on the floor. Slow is the whole point.', None),
    'bird_dog': ('Bird dog', 'xEDnlOxeJH4', 'Reach long, hips square, no rocking.', None),
    'hollow_hold': ('Hollow body hold', 'hf00_b2sRdc', 'Low back glued down. Bend the knees to make it doable.', None),
    'hanging_knee_raise': ('Hanging knee raise', 'l7OroezzX9k', 'No swing: curl the pelvis up, lower slowly.', None),
    'suitcase_carry': ('Suitcase carry (one side)', 'y-hn_Ha1-RE', 'One heavy bell, walk tall, do not lean.', None),
    'farmer_carry': ('Farmer carry', 'lLAw6fUccKA', 'Heavy in both hands, shoulders back, quick short steps.', None),
    # mobility
    'cat_cow': ('Cat-cow', '1Y0YjXS9sKI', 'Move one segment at a time, breathe with it.', None),
    'wgs': ("World's greatest stretch", '-CiWQ2IvY34', 'Lunge, elbow to instep, rotate and reach to the ceiling.', None),
    'hip_9090': ('90/90 hip switches', 'qq_Z7sAmVrA', 'Sit tall, rotate the knees side to side, hands down if needed.', None),
    'couch_stretch': ('Couch stretch', 'd9pOjXCKGN8', 'Squeeze the glute of the back leg, ribs down. Pad under the knee.', 'hk_hip_flexor'),
    'hk_hip_flexor': ('Half-kneeling hip flexor stretch', 'gqoPYLUgP48', 'Tuck the tailbone, shift forward, reach the same-side arm up.', None),
    'open_book': ('Open book (thoracic rotation)', 'YMswmjk7Qj4', 'Knees stacked, open the top arm, follow it with your eyes.', None),
    'ankle_wall': ('Knee-to-wall ankle rocks', 'uippmmTdoWw', 'Heel stays down, drive the knee over the little toe.', None),
    'down_dog_cobra': ('Down dog to cobra', 'QcMv2yclgxk', 'Flow slowly, long spine at both ends.', None),
    'deep_squat_hold': ('Deep squat hold', 'IHApHfNA2Ag', 'Heels down, hold the rack if needed, pry the knees out gently.', 'hip_9090'),
    'hamstring_stretch': ('Active hamstring stretch', 'Gli_DYT8W7U', 'On your back, thigh vertical, straighten and bend the knee.', None),
    'foam_roll': ('Foam roll: quads, glutes, calves', '9a3awO81tUM', 'Slow passes, pause on the tender spots, about a minute each.', None),
    'mobility_flow': ('10-minute follow-along mobility', '0VrLgzwTmTg', 'Prefer to follow a video? This one covers the whole body.', None),
    # running
    'run_warmup': ('5-minute run warm-up', 'DsqS-yuthWk', 'Leg swings, lunges, skips: arrive at the first step warm.', None),
    'strides': ('Strides', '1i2ZPpXtuOk', '20 seconds building to fast-but-relaxed, walk back, repeat. Never a sprint.', None),
    'run_form': ('Running form basics', 'brFHyOtTwH4', 'Tall, slight lean from the ankles, quick light steps.', None),
    'easy_run': ('Why easy runs are easy', 'Lny8Zr-es1Y', 'You should be able to talk in full sentences.', None),
    'tempo_run': ('Tempo run', 'k5vqiyry2z8', 'Comfortably hard: you could say a few words, not chat.', None),
    'fartlek': ('Fartlek', 'Z3crT2UBeJE', 'Speed play: surge, float, repeat.', None),
    'intervals_400': ('400 m repeats', 'YovXoP1DXaU', 'Even pace on every rep. The last one should look like the first.', None),
    'run_walk': ('Run-walk method', '65_LMjoYFaI', 'Short run, short walk, repeat. Kind to a cranky knee.', None),
    # assessment
    'sl_balance': ('Single-leg balance', 'KOWGQVDx_8o', 'Hands on hips, stand on one leg, eyes open. Time it, up to 30 s.', None),
    'step_down': ('Lateral step-down', 'sSCKl_cbzuY', 'From a low step, tap the heel down slowly. Watch the knee: does it track over the toes?', None),
    'toe_touch': ('Toe touch', 'gxwYY7wPJX8', 'Feet together, knees straight, reach down slowly. No bouncing.', None),
    'apley': ('Shoulder scratch test', 'EKiTmkgEFH4', 'One hand over the shoulder, one up the back. How close are the fingers?', None),
    'knee_wall_test': ('Knee-to-wall ankle test', 'kbzYML05Vac', 'Heel down, knee touches the wall. Measure toe-to-wall distance.', None),
}

# The daily 10 minutes: (exercise, how long)
MOBILITY = [('cat_cow', '1 min'), ('wgs', '1 min per side'), ('hip_9090', '1 min'), ('couch_stretch', '1 min per side'),
            ('open_book', '45 s per side'), ('ankle_wall', '45 s per side'), ('down_dog_cobra', '1 min'), ('deep_squat_hold', '1 min')]


def it(ex, sets, reps, unit='reps', load=False, note=''):
    """A strength-style line: `sets` x `reps` (unit: reps | sec | m); load=True shows a weight box when logging."""
    d = {'ex': ex, 'sets': sets, 'reps': str(reps), 'unit': unit}
    if load:
        d['load'] = True
    if note:
        d['note'] = note
    return d


def ask(ex, kind, label, unit='', options=None, note=''):
    """An assessment line: kind = num | lr (left/right numbers) | pick."""
    d = {'ex': ex, 'ask': kind, 'label': label}
    if unit:
        d['unit'] = unit
    if options:
        d['options'] = options
    if note:
        d['note'] = note
    return d


WARM_A = {'title': 'Warm-up (5 min)', 'items': [it('cat_cow', 1, 8), it('wgs', 1, '4/side'), it('bw_squat', 1, 10), it('sl_glute_bridge', 1, '8/side')]}
WARM_B = {'title': 'Warm-up (5 min)', 'items': [it('cat_cow', 1, 8), it('open_book', 1, '6/side'), it('dead_hang', 1, 20, 'sec'), it('push_up', 1, 5)]}


def strength_a(sets, reps, phase, wk):
    """Lower body + core."""
    single = ('split_squat', 'step_up', 'reverse_lunge')[wk % 3]
    main = [it('goblet_squat', sets, reps, load=True), it('rdl', sets, reps, load=True),
            it(single, max(2, sets - 1), '%s/side' % (8 if phase < 3 else 6), load=True), it('calf_raise', max(2, sets - 1), '12/side')]
    core = [it('dead_bug', 2, '8/side'), it('side_plank', 2, 20 + 10 * phase, 'sec', note='each side'), it('plank', 2, 30 + 15 * phase, 'sec')]
    return [WARM_A, {'title': 'Strength', 'items': main}, {'title': 'Core', 'items': core}]


def strength_b(sets, reps, phase, wk):
    """Upper body + hips + carries."""
    press = it('push_up', sets, 'max-2', note='stop 2 short of failure') if phase == 1 else it('db_bench', sets, reps, load=True)
    pull = it('inverted_row', sets, reps) if phase == 1 and wk % 2 else it('pull_up', sets, 'max-1', note='or 5-second lowers x4')
    hips = it('hip_thrust', sets, 12, load=True) if phase == 1 else it('kb_swing', sets + 1, 12, load=True)
    main = [press, pull, it('ohp', max(2, sets - 1), reps, load=True), it('db_row', max(2, sets - 1), '%s/side' % reps, load=True), hips]
    core = [it('suitcase_carry', 2, 30, 'm', load=True, note='each side'), it('hollow_hold', 2, 15 + 5 * phase, 'sec')]
    core.append(it('rev_fly', 2, 15, load=True) if phase == 1 else it('hanging_knee_raise', 2, 8 + 2 * (phase - 2)))
    return [WARM_B, {'title': 'Strength', 'items': main}, {'title': 'Core + carry', 'items': core}]


RECOVER_WHY = ['Recovery is where the work turns into fitness. Mobility, a walk, and your sit.',
               'Easy day. Ten minutes on the mat keeps tomorrow honest.',
               'No session today: move a little, breathe a lot.']
# week -> (Tuesday speed session, Saturday miles)
SPEED = {
    1: ('Easy + strides', 1.5, '1.5 mi easy, then 4 x 20 s strides with a walk back.', ['run_warmup', 'strides']),
    2: ('Easy + strides', 2.0, '2 mi easy, then 6 x 20 s strides with a walk back.', ['run_warmup', 'strides']),
    3: ('Fartlek', 2.5, '10 min easy, 6 x (1 min quick / 2 min easy), 5 min easy.', ['run_warmup', 'fartlek']),
    4: ('Easy + strides (deload)', 1.5, '1.5 mi easy, 4 relaxed strides. Bank the month.', ['run_warmup', 'strides']),
    5: ('400s', 2.5, '10 min easy, 6 x 400 m (about 2 min) at "strong, not straining", 2 min walk-jog between, 5 min easy.', ['run_warmup', 'intervals_400']),
    6: ('Tempo', 2.5, '10 min easy, 10 min comfortably hard, 5 min easy.', ['run_warmup', 'tempo_run']),
    7: ('400s', 3.0, '10 min easy, 8 x 400 m, 2 min walk-jog between, 5 min easy.', ['run_warmup', 'intervals_400']),
    8: ('Easy + strides (deload)', 2.0, '2 mi easy, 6 strides.', ['run_warmup', 'strides']),
    9: ('Tempo', 3.0, '10 min easy, 15 min comfortably hard, 5 min easy.', ['run_warmup', 'tempo_run']),
    10: ('800s', 3.5, '10 min easy, 5 x 800 m (about 4 min) strong, 2.5 min walk-jog between, 5 min easy.', ['run_warmup', 'intervals_400']),
    11: ('Tempo', 3.5, '10 min easy, 20 min comfortably hard, 5 min easy.', ['run_warmup', 'tempo_run']),
    12: ('Mile re-test', 2.0, '10 min easy + 4 strides, then 1 mile at a strong, even effort. Compare with assessment day. Jog home.', ['run_warmup', 'strides']),
}
LONG = {1: 2.0, 2: 2.5, 3: 3.0, 4: 2.5, 5: 3.5, 6: 4.0, 7: 4.5, 8: 3.5, 9: 5.0, 10: 5.5, 11: 6.2, 12: 3.0}
# phase -> (sets, reps, name, guidance)
PHASE = {1: (3, 10, 'Foundation', 'Leave 3 reps in the tank. Own the positions before you chase the load.'),
         2: (4, 8, 'Build', 'Heavier now: the last 2 reps should be work, never ugly.'),
         3: (4, 6, 'Sharpen', 'Strong and crisp. Move the weight fast, lower it slowly.')}


def recover(d, why):
    return {'kind': 'recover', 'title': 'Recovery day', 'mins': 10, 'why': why}


def assessment():
    knee = {'title': '1. Knee self-check', 'note': 'Rate pain 0-10 as you go. Anything 4+ on a test: stop that test and note it.', 'items': [
        ask('sl_balance', 'lr', 'Balance time, eyes open (max 30)', 's'),
        ask('bw_squat', 'num', '10 slow squats: knee pain', '/10'),
        ask('step_down', 'lr', '5 step-downs per side: pain', '/10', note='Low step. Does the knee stay over the toes?'),
        ask('wall_sit', 'num', '30 s wall sit: knee pain', '/10'),
    ]}
    mob = {'title': '2. Mobility screen', 'items': [
        ask('toe_touch', 'pick', 'Toe touch: fingertips reach', options=['Knees', 'Shins', 'Ankles', 'Toes', 'Floor']),
        ask('deep_squat_hold', 'pick', 'Deep squat, heels down, 30 s', options=['Easy', 'With support', 'Not yet']),
        ask('apley', 'pick', 'Shoulder scratch, right hand on top', options=['Touch', 'Close', 'Far']),
        ask('apley', 'pick', 'Shoulder scratch, left hand on top', options=['Touch', 'Close', 'Far']),
        ask('knee_wall_test', 'lr', 'Knee-to-wall: toe distance', 'cm'),
        ask('hip_9090', 'pick', '90/90 sit, tall spine', options=['Easy', 'Leaning', 'Not yet']),
    ]}
    strength = {'title': '3. Strength baseline', 'note': 'Good reps only. Rest 2-3 minutes between tests.', 'items': [
        ask('push_up', 'num', 'Push-ups, max clean reps', 'reps'),
        ask('pull_up', 'num', 'Pull-ups, max (0 is a fine start)', 'reps'),
        ask('dead_hang', 'num', 'Dead hang', 's'),
        ask('plank', 'num', 'Plank hold (cap 120)', 's'),
        ask('side_plank', 'lr', 'Side plank hold (cap 60)', 's'),
        ask('goblet_squat', 'num', 'Goblet squat: weight for 10 smooth reps', 'lb', note='Skip or go to the bench if the knee test said 4+.'),
        ask('sl_glute_bridge', 'lr', 'Single-leg bridges (cap 15)', 'reps'),
    ]}
    return {'kind': 'assess', 'title': 'Assessment day', 'mins': 45,
            'why': 'Today is not a workout, it is a starting line. Honest numbers now make every win later visible.',
            'blocks': [knee, mob, strength],
            'run': {'type': 'Easy mile', 'mi': 1.0, 'detail': '4. Easy 1 mile, conversational. Note the time, the effort and the knee.', 'ex': ['run_warmup', 'run_form']}}


def build_days():
    days = {}
    A = PLAN_START
    D = lambda m, d: A + timedelta(days=d - 6)   # day offsets relative to assessment day (d=6)
    days[D(12, 6)] = dict(assessment(), phase='Assessment')
    # ramp week: learn the moves, two easy runs
    lite_a = [WARM_A, {'title': 'Strength (light)', 'items': [it('goblet_squat', 2, 10, load=True), it('rdl', 2, 10, load=True), it('sl_glute_bridge', 2, '8/side'), it('calf_raise', 2, '10/side')]},
              {'title': 'Core', 'items': [it('dead_bug', 2, '6/side'), it('plank', 2, 30, 'sec')]}]
    lite_b = [WARM_B, {'title': 'Strength (light)', 'items': [it('push_up', 2, 'max-3', note='stop 3 short of failure'), it('inverted_row', 2, 8), it('ohp', 2, 10, load=True), it('db_row', 2, '10/side', load=True)]},
              {'title': 'Core + carry', 'items': [it('suitcase_carry', 2, 20, 'm', load=True, note='each side'), it('side_plank', 2, 20, 'sec', note='each side')]}]
    ramp = {
        D(12, 7): {'kind': 'strength', 'title': 'Strength A, light', 'mins': 30, 'blocks': lite_a, 'why': 'Ramp week: light weights, perfect positions. You are teaching the pattern, not testing it.'},
        D(12, 8): recover(None, 'Walk 20 minutes if you can. Notice how the knee feels the day after.'),
        D(12, 9): {'kind': 'run', 'title': 'Easy run + strides', 'mins': 25, 'why': 'Conversational pace. If you cannot talk, slow down: that is the skill.',
                   'run': {'type': 'Easy + strides', 'mi': 1.5, 'detail': '1.5 mi easy, then 4 x 20 s relaxed strides with a walk back.', 'ex': ['run_warmup', 'strides', 'easy_run']}},
        D(12, 10): {'kind': 'strength', 'title': 'Strength B, light', 'mins': 30, 'blocks': lite_b, 'why': 'Upper body and carries. Finish feeling like you could do it again.'},
        D(12, 11): recover(None, RECOVER_WHY[1]),
        D(12, 12): {'kind': 'run', 'title': 'Easy run', 'mins': 28, 'why': 'Two easy miles. Smooth is the goal: speed comes later, and it will.',
                    'run': {'type': 'Easy', 'mi': 2.0, 'detail': '2 mi easy and relaxed. Walk breaks are allowed.', 'ex': ['run_warmup', 'run_form']}},
        D(12, 13): recover(None, 'Rest and get ready. Tomorrow the real program starts: lay out your gear tonight.'),
    }
    for d, v in ramp.items():
        days[d] = dict(v, phase='Ramp week')
    start = D(12, 14)
    for wk in range(1, 13):
        phase = (wk - 1) // 4 + 1
        sets, reps, pname, guide = PHASE[phase]
        deload = wk % 4 == 0
        if deload:
            sets -= 1
        mon = start + timedelta(days=7 * (wk - 1))
        label = 'Week %d · %s%s' % (wk, pname, ' (deload)' if deload else '')
        sp = SPEED[wk]
        week = {
            0: {'kind': 'strength', 'title': 'Strength A: legs + core', 'mins': 40, 'blocks': strength_a(sets, reps, phase, wk),
                'why': 'Deload week: fewer sets, same quality. Let the work sink in.' if deload else guide},
            1: {'kind': 'run', 'title': 'Speed: ' + sp[0], 'mins': 30, 'why': 'This is the one that makes you faster. Controlled, never all-out.' if not deload else 'Easy week for the legs. Keep it light and quick.',
                'run': {'type': sp[0], 'mi': sp[1], 'detail': sp[2], 'ex': sp[3]}},
            2: recover(None, RECOVER_WHY[0]),
            3: {'kind': 'strength', 'title': 'Strength B: upper + hips', 'mins': 40, 'blocks': strength_b(sets, reps, phase, wk),
                'why': 'Deload week: fewer sets, same quality.' if deload else guide},
            4: recover(None, RECOVER_WHY[1]),
            5: {'kind': 'run', 'title': 'Long easy run', 'mins': int(LONG[wk] * 12.5) + 5, 'optional': True,
                'why': ('10K day. You built this one mile at a time: run it easy and enjoy it.' if LONG[wk] >= 6.2 else
                        'Session four is the bonus. Easy pace, walk breaks allowed. Three sessions is still a winning week.'),
                'run': {'type': 'Long easy', 'mi': LONG[wk], 'detail': '%.1f mi at conversational pace.' % LONG[wk], 'ex': ['run_warmup', 'easy_run']}},
            6: recover(None, RECOVER_WHY[2]),
        }
        if wk == 12:
            week[6] = dict(assessment(), title='Re-assessment day', why='Same tests as assessment day. Put the two days side by side and see what twelve weeks built.')
            week[6]['run'] = None
        for off, v in week.items():
            days[mon + timedelta(days=off)] = dict(v, phase=label, week=wk)
    return days


def verify(offline):
    cache = json.load(open(CACHE)) if os.path.exists(CACHE) else {}
    out = {}
    for k, (name, yid, cue, swap) in EX.items():
        if not yid:
            continue
        if yid not in cache and not offline:
            url = 'https://www.youtube.com/oembed?format=json&url=' + urllib.parse.quote('https://www.youtube.com/watch?v=' + yid, safe='')
            try:
                d = json.loads(urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'}), timeout=20).read())
                cache[yid] = {'title': str(d['title'])[:120], 'ch': str(d['author_name'])[:60]}
            except Exception as e:
                print('  ! %s (%s): not verified: %s' % (k, yid, e))
        if yid in cache:
            out[k] = dict(cache[yid], id=yid)
    json.dump(cache, open(CACHE, 'w'), indent=1, sort_keys=True, ensure_ascii=False)
    return out


def main():
    yt = verify('--offline' in sys.argv)
    for k, (name, yid, cue, swap) in EX.items():
        assert swap is None or swap in EX, k
    ex = {}
    for k, (name, yid, cue, swap) in EX.items():
        e = {'name': name, 'cue': cue, 'q': name + ' proper form'}
        if k in yt:
            e['yt'] = yt[k]
        if swap:
            e['swap'] = swap
        ex[k] = e
    days = build_days()
    for d, v in days.items():
        for b in v.get('blocks') or []:
            for i in b['items']:
                assert i['ex'] in EX, i
        for x in (v.get('run') or {}).get('ex', []):
            assert x in EX, x
    for x, _ in MOBILITY:
        assert x in EX
    ds = sorted(days)
    assert all(ds[i + 1] - ds[i] == timedelta(days=1) for i in range(len(ds) - 1)), 'gap in the calendar'
    plan = {
        'v': 1, 'start': ds[0].isoformat(), 'end': ds[-1].isoformat(),
        'exercises': ex,
        'mobility': {'title': 'Daily 10-minute mobility', 'items': [{'ex': a, 'time': b} for a, b in MOBILITY], 'follow': 'mobility_flow', 'extra': 'foam_roll'},
        'knee': {'swap_at': 4, 'stop_at': 7,
                 'run_swap': 'Knee is talking: swap the run for a brisk 20-30 minute walk or easy bike. Pain-free walking? Try 1 min jog / 1 min walk for 15 minutes on flat ground.',
                 'stop': 'A 7 or more, swelling, or the knee giving way is not a training problem. Rest it and get it looked at.',
                 'extras': ['tke', 'wall_sit', 'run_walk']},
        'gear': ['Mini bands + a pull-up assist band', 'Slant board', 'Ab wheel'],
        'days': {d.isoformat(): v for d, v in sorted(days.items())},
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    json.dump(plan, open(OUT, 'w'), separators=(',', ':'), ensure_ascii=False)
    kinds = {}
    for v in days.values():
        kinds[v['kind']] = kinds.get(v['kind'], 0) + 1
    print('plan: %s..%s, %d days %s, %d exercises (%d with a verified video), %d bytes' % (plan['start'], plan['end'], len(days), kinds, len(ex), len(yt), os.path.getsize(OUT)))


if __name__ == '__main__':
    main()
