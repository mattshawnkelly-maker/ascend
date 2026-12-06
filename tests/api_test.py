#!/usr/bin/env python3
"""Login gate + API checks. Usage: python3 tests/api_test.py <base-url> [--local]
  PW=<passphrase> in the environment adds the signed-in checks (a log round-trip on 2020-01-01, removed again).
  SVC=<service token> adds the automation-service checks (tower + item_set with X-Fit-Service-Token, on 2020-01-01, removed again).
  --local also exercises the rate limit (it locks this IP out for 15 minutes, so never on live).
"""
import http.cookiejar, json, os, sys, urllib.error, urllib.request

BASE = sys.argv[1].rstrip('/') + '/'
LOCAL = '--local' in sys.argv
PW = os.environ.get('PW', '')
SVC = os.environ.get('SVC', '')
ORIGIN = BASE.split('/fit/')[0]
fails = 0


def check(name, cond, extra=''):
    global fails
    print(('ok   ' if cond else 'FAIL ') + name + ((' → ' + str(extra)[:300]) if not cond else ''))
    fails += 0 if cond else 1


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar), NoRedirect())
        self.csrf = ''

    def req(self, path, body=None, headers=None, raw=False):
        h = {'User-Agent': 'fit-api-test/1.0'}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h.update({'Content-Type': 'application/json', 'Origin': ORIGIN, 'X-CSRF-Token': self.csrf})
        h.update(headers or {})
        h = {k: v for k, v in h.items() if v is not None}
        try:
            r = self.op.open(urllib.request.Request(BASE + path, data=data, headers=h), timeout=30)
            code, hdr, txt = r.status, r.headers, r.read().decode('utf-8', 'replace')
        except urllib.error.HTTPError as e:
            code, hdr, txt = e.code, e.headers, e.read().decode('utf-8', 'replace')
        if raw:
            return code, hdr, txt
        try:
            return code, hdr, json.loads(txt)
        except ValueError:
            return code, hdr, {'_raw': txt[:200]}

    def api(self, action, body=None, **kw):
        return self.req('api.php?action=' + action, body, **kw)

    def state(self):
        code, hdr, j = self.api('state')
        self.csrf = j.get('csrf', '')
        return code, hdr, j


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


c = Client()
# ---- the shell is public but empty ----
code, hdr, html = c.req('', raw=True)
check('GET /fit/ → 200 html', code == 200 and '<div id="app"' in html, code)
check('shell carries no data (no numbers, no plan, no verse)', not any(w in html.lower() for w in ('hrv', 'readiness', 'proverbs', 'goblet', 'resting')), html[:200])
check('CSP on the shell: scripts and connections from self only', "script-src 'self'" in (hdr.get('Content-Security-Policy') or '') and "connect-src 'self'" in (hdr.get('Content-Security-Policy') or ''))
check('noindex header', 'noindex' in (hdr.get('X-Robots-Tag') or ''))
check('frame embedding denied', (hdr.get('X-Frame-Options') or '').upper() == 'DENY')
for f in ('app.js', 'app.css', 'sw.js', 'manifest.webmanifest', 'icons/icon-192.png'):
    code, _, _ = c.req(f, raw=True)
    check('static %s → 200' % f, code == 200, code)

# ---- the gate ----
code, hdr, j = c.state()
check('state: not signed in, csrf issued', code == 200 and j.get('authed') is False and len(c.csrf) >= 32, j)
ck = ' '.join(v for k, v in hdr.items() if k.lower() == 'set-cookie')
check('session cookie: HttpOnly, SameSite=Strict, Path=/fit/' + ('' if LOCAL else ', Secure'),
      'fitsid=' in ck and 'httponly' in ck.lower() and 'samesite=strict' in ck.lower() and 'path=/fit/' in ck.lower() and (LOCAL or 'secure' in ck.lower()), ck)
check('no-store on API responses', 'no-store' in (hdr.get('Cache-Control') or ''))
code, _, j = c.api('data')
check('data without a session → 401, nothing leaked', code == 401 and set(j) == {'ok', 'error'}, (code, list(j)))
code, _, j = Client().api('data')
check('data with no cookie at all → 401', code == 401 and 'health' not in j, code)
code, _, j = c.api('log_save', {'day': '2020-01-01', 'log': {'status': 'done'}})
check('log_save without a session → 401', code == 401, (code, j))
code, _, j = c.api('passkey_reg_options', {})
check('adding a passkey without a session → 401', code == 401, (code, j))
code, _, j = c.api('passkey_delete', {'id': 1})
check('removing a passkey without a session → 401', code == 401, (code, j))
code, _, j = c.api('login', {'password': 'x'}, headers={'X-CSRF-Token': 'nope'})
check('login with a bad CSRF token → 403', code == 403, (code, j))
code, _, j = c.api('login', {'password': 'x'}, headers={'Origin': 'https://evil.example'})
check('login from another origin → 403', code == 403, (code, j))
code, _, j = c.api('login', {'password': 'definitely-not-the-passphrase'})
check('wrong passphrase → 401', code == 401 and j.get('ok') is False, (code, j))
code, _, j = c.api('data')
check('still 401 after the failed login', code == 401, code)
code, _, j = c.api('passkey_login_options', {})
check('passkey login offers a challenge to anyone (no credential list leaked)', code == 200 and 'challenge' in j.get('publicKey', {}) and not j['publicKey'].get('allowCredentials'), j)
code, _, j = c.api('passkey_login_finish', {'id': 'AAAAAAAAAAAAAAAA', 'clientDataJSON': 'e30', 'authenticatorData': 'AAAA', 'signature': 'AAAA'})
check('forged passkey assertion → 401', code == 401, (code, j))
code, _, j = c.api('data')
check('still 401 after the forged assertion', code == 401, code)
code, _, j = c.api('nope')
check('unknown action → 404', code == 404, code)
# ---- automation-service endpoints: closed without a session or a valid service token ----
code, _, j = c.api('tower')
check('tower without a session → 401, nothing leaked', code == 401 and set(j) == {'ok', 'error'}, (code, j))
code, _, j = c.api('item_set', {'day': '2020-01-01', 'key': '0.0', 'done': True})
check('item_set without a session → 401', code == 401, (code, j))
bad = {'X-Fit-Service-Token': 'f' * 64, 'Origin': None, 'X-CSRF-Token': None}
code, _, j = Client().api('tower', headers=bad)
check('tower with a wrong service token → 401', code == 401 and set(j) == {'ok', 'error'}, (code, j))
code, _, j = Client().api('item_set', {'day': '2020-01-01', 'key': '0.0', 'done': True}, headers=bad)
check('item_set with a wrong service token → 401', code == 401, (code, j))
code, _, j = Client().api('tower', headers={'X-Fit-Service-Token': ''})
check('tower with an empty service token → 401', code == 401, (code, j))
# ---- inline logging on Today (2026-12-06): item_put + note_set are session-only ----
code, _, j = c.api('item_put', {'day': '2020-01-01', 'key': '0.0', 'item': {'sets': [[5, 20]]}})
check('item_put without a session → 401', code == 401 and set(j) == {'ok', 'error'}, (code, j))
code, _, j = c.api('note_set', {'day': '2020-01-01', 'note': 'x'})
check('note_set without a session → 401', code == 401, (code, j))
code, _, j = Client().api('item_put', {'day': '2020-01-01', 'key': '0.0', 'item': {'sets': [[5, 20]]}}, headers=bad)
check('item_put with a wrong service token → 401', code == 401, (code, j))
# ---- manual health sync (2026-12-06): closed without a session; the service token cannot use them ----
code, _, j = c.api('sync_request', {})
check('sync_request without a session → 401', code == 401, (code, j))
code, _, j = c.api('hae_upload', {'data': {'metrics': [{'name': 'x', 'data': []}]}})
check('hae_upload without a session → 401', code == 401, (code, j))
code, _, j = Client().api('sync_request', {}, headers=bad)
check('sync_request with a wrong service token → 401', code == 401, (code, j))
# ---- private files are not reachable by URL ----
for p in ('data/health.json', 'health.json', 'plan.json', 'verses.json', 'config.php', 'fit.php', 'data/fit.sqlite', '../fit-app/data/health.json', '../fit-app/plan.json',
          '../fit-app/config.php', '.htaccess', 'error_log', 'sessions/', 'data/', 'data/sync-request.json', 'data/hae-uploads/', '../fit-app/data/hae-uploads/'):
    code, _, txt = c.req(p, raw=True)
    check('GET /fit/%s is not served' % p, code in (301, 302, 400, 403, 404) and 'pass_hash' not in txt and '"days"' not in txt and 'readiness' not in txt, (code, txt[:80]))

if PW:
    code, _, j = c.api('login', {'password': PW})
    c.csrf = j.get('csrf', '')
    check('right passphrase → signed in, fresh csrf', code == 200 and j.get('authed') is True and len(c.csrf) >= 32, (code, j))
    code, hdr, j = c.api('data')
    check('data: plan + verses + logs + today', code == 200 and isinstance(j.get('plan'), dict) and len(j['plan'].get('days', {})) >= 90 and len(j.get('verses', {}).get('verses', [])) > 30 and 'logs' in j and 'today' in j, (code, list(j)))
    check('data: health summary present with readiness + days', isinstance(j.get('health'), dict) and 'readiness' in j['health'] and len(j['health'].get('days', [])) > 100, type(j.get('health')).__name__)
    check('data response is no-store', 'no-store' in (hdr.get('Cache-Control') or ''))
    day = '2020-01-01'
    dirty = {'status': 'done', 'knee': 3, 'knee_pre': 99, 'rpe': 7, 'mobility': True, 'notes': '<script>alert(1)</script> felt good', 'evil': {'a': 1}, 'title': 'T' * 500, 'src': '2019-12-30',
             'run': {'mi': 2.11, 'sec': 1510, 'rpe': 5, 'x': 1}, 'items': {'1.0': {'sets': [[10, 35], [10, 35], ['8', None], ['x', 'y']], 'ex': 'box_squat'}, 'bad key': {'val': 1}, '2.1': {'val': 42, 'l': -5, 'r': 30, 'pick': 'Toes'}}}
    code, _, j = c.api('log_save', {'day': day, 'log': dirty})
    L = j.get('log') or {}
    check('log_save stores the whitelisted fields', code == 200 and L.get('status') == 'done' and L.get('knee') == 3 and L.get('run') == {'mi': 2.11, 'sec': 1510, 'rpe': 5} and L.get('src') == '2019-12-30', (code, j))
    check('log_save drops unknown keys and out-of-range values', 'evil' not in L and 'knee_pre' not in L and 'bad key' not in L.get('items', {}) and 'l' not in L['items']['2.1'] and len(L.get('title', '')) == 80, L)
    check('sets cleaned: numeric strings accepted, junk rows dropped', L['items']['1.0'] == {'sets': [[10, 35], [10, 35], [8, None]], 'ex': 'box_squat'}, L['items'].get('1.0'))
    check('notes kept as plain text (the client renders text nodes only)', L.get('notes') == '<script>alert(1)</script> felt good', L.get('notes'))
    code, _, j = c.api('data')
    check('the log comes back in data', j.get('logs', {}).get(day, {}).get('rpe') == 7, j.get('logs'))
    code, _, j = c.api('log_save', {'day': '2099-01-01', 'log': {'status': 'done'}})
    check('a future day is refused', code == 422, (code, j))
    code, _, j = c.api('log_save', {'day': '2020-13-45', 'log': {'status': 'done'}})
    check('a nonsense day is refused', code == 422, (code, j))
    code, _, j = c.api('log_save', {'day': day, 'log': {}})
    code2, _, j2 = c.api('data')
    check('an empty log removes the day', code == 200 and day not in j2.get('logs', {}), j2.get('logs'))
    # check-offs: last write wins per key, idempotent, and a whole-day save never undoes a newer check-off
    it = lambda done, at, key='0.1': c.api('item_set', {'day': day, 'key': key, 'done': done, 'at': at})
    code, _, j = it(True, '2026-01-01T10:00:00Z')
    check('item_set (session) checks an item off', code == 200 and j.get('applied') is True and j['log']['items']['0.1'] == {'done': True, 't': '2026-01-01T10:00:00Z'}, (code, j))
    code, _, j = it(True, '2026-01-01T10:00:00Z')
    check('item_set again with the same time is a no-op', code == 200 and j.get('applied') is False and j['log']['items']['0.1']['done'] is True, j)
    code, _, j = it(False, '2026-01-01T09:00:00Z')
    check('an older write loses (last write wins)', j.get('applied') is False and j['log']['items']['0.1']['done'] is True, j)
    code, _, j = c.api('log_save', {'day': day, 'log': {'status': 'partial', 'items': {'0.1': {'sets': [[5, 20]]}}}})
    check('log_save from a stale client keeps the newer check-off and the sets', j['log']['items']['0.1'] == {'sets': [[5, 20]], 'done': True, 't': '2026-01-01T10:00:00Z'} and j['log']['status'] == 'partial', j)
    code, _, j = it(False, '2026-01-01T11:00:00Z')
    check('a newer uncheck wins and keeps the sets', j.get('applied') is True and j['log']['items']['0.1'] == {'sets': [[5, 20]], 'done': False, 't': '2026-01-01T11:00:00Z'}, j)
    code, _, j = it(True, '2026-01-01T12:00:00Z', 'mobility')
    check('mobility is a check-off key too', j['log'].get('mobility') is True and j['log'].get('mobility_t') == '2026-01-01T12:00:00Z', j)
    # inline actuals: item_put replaces one item's actuals (u = at), optionally its check-off, newer at wins
    put = lambda item, at, done=None, key='0.2': c.api('item_put', dict({'day': day, 'key': key, 'item': item, 'at': at}, **({} if done is None else {'done': done})))
    code, _, j = put({'sets': [[10, 35]], 'ts': ['2026-01-01T13:00:00Z'], 'rest': [None]}, '2026-01-01T13:00:00Z')
    check('item_put stores a set with its time, no check-off yet', code == 200 and j.get('applied') is True and j['log']['items']['0.2'] == {'sets': [[10, 35]], 'ts': ['2026-01-01T13:00:00Z'], 'u': '2026-01-01T13:00:00Z'}, (code, j))
    code, _, j = put({'sets': [[10, 35], [8, 35]], 'ts': ['2026-01-01T13:00:00Z', '2026-01-01T13:02:05Z'], 'rest': [None, 125], 'rpe': 8, 'evil': 1}, '2026-01-01T13:02:05Z', True)
    I = j['log']['items']['0.2']
    check('second set: rest seconds, last-set RPE, done; unknown fields dropped', I == {'sets': [[10, 35], [8, 35]], 'ts': ['2026-01-01T13:00:00Z', '2026-01-01T13:02:05Z'], 'rest': [None, 125], 'rpe': 8, 'u': '2026-01-01T13:02:05Z', 'done': True, 't': '2026-01-01T13:02:05Z'}, I)
    code, _, j = put({'sets': [[1, 1]]}, '2026-01-01T13:02:05Z')
    check('item_put replayed with the same time is a no-op (offline queue safe)', j.get('applied') is False and j['log']['items']['0.2']['sets'] == [[10, 35], [8, 35]], j)
    code, _, j = put({'sets': [[1, 1]]}, '2026-01-01T12:59:00Z')
    check('an older item_put loses', j.get('applied') is False and j['log']['items']['0.2']['sets'] == [[10, 35], [8, 35]], j)
    code, _, j = put({'val': 7, 'rpe': 11, 'rest': [99999]}, '2026-01-01T13:05:00Z', None, '0.3')
    check('assessment answer via item_put; out-of-range RPE / rest dropped', j['log']['items']['0.3'] == {'val': 7, 'u': '2026-01-01T13:05:00Z'}, j['log']['items'].get('0.3'))
    code, _, j = put({'l': 30, 'r': 24}, '2026-01-01T13:06:00Z', True, '0.4')
    check('left/right answer (balance timer) via item_put', j['log']['items']['0.4'] == {'l': 30, 'r': 24, 'u': '2026-01-01T13:06:00Z', 'done': True, 't': '2026-01-01T13:06:00Z'}, j['log']['items'].get('0.4'))
    code, _, j = put({'sets': [[5, 5]]}, '2026-01-01T13:07:00Z', None, 'mobility')
    check('item_put refuses the mobility key and bad keys', code == 422, (code, j))
    code, _, j = c.api('log_save', {'day': day, 'log': {'status': 'partial', 'items': {'0.2': {'sets': [[3, 3]]}, '0.1': {'sets': [[5, 20]]}}}})
    check('a stale whole-day save (Log tab) keeps the newer inline actuals', j['log']['items']['0.2']['sets'] == [[10, 35], [8, 35]] and j['log']['items']['0.2']['rpe'] == 8 and j['log']['items'].get('0.3') == {'val': 7, 'u': '2026-01-01T13:05:00Z'} and j['log']['items']['0.1'].get('sets') == [[5, 20]], j['log'].get('items'))
    code, _, j = c.api('log_save', {'day': day, 'log': dict(j['log'], items=dict(j['log']['items'], **{'0.2': dict(j['log']['items']['0.2'], sets=[[9, 35]], u='2026-01-01T14:00:00Z')}))})
    check('a newer Log-tab edit (u bumped) wins over the inline one', j['log']['items']['0.2']['sets'] == [[9, 35]], j['log']['items'].get('0.2'))
    code, _, j = c.api('note_set', {'day': day, 'note': 'Felt strong.\nSecond line', 'at': '2026-01-01T15:00:00Z'})
    check('note_set: one line, stored with its time', code == 200 and j['log'].get('notes') == 'Felt strong. Second line' and j['log'].get('notes_t') == '2026-01-01T15:00:00Z', j)
    code, _, j = c.api('note_set', {'day': day, 'note': 'older', 'at': '2026-01-01T14:00:00Z'})
    check('an older note loses', j.get('applied') is False and j['log']['notes'] == 'Felt strong. Second line', j)
    code, _, j = c.api('log_save', {'day': day, 'log': {'status': 'done', 'notes': 'stale copy'}})
    check('a stale Log-tab save keeps the newer note', j['log'].get('notes') == 'Felt strong. Second line' and j['log']['status'] == 'done', j['log'])
    code, _, j = c.api('note_set', {'day': day, 'note': '', 'at': '2026-01-01T16:00:00Z'})
    check('an empty note clears it', 'notes' not in j['log'], j['log'])
    code, _, j = c.api('note_set', {'day': '2099-01-01', 'note': 'x'})
    check('note_set on a future day is refused', code == 422, (code, j))
    code, _, j = it(True, '2026-01-01T12:00:00Z', '../x')
    check('a bad key is refused', code == 422, (code, j))
    code, _, j = c.api('item_set', {'day': '2099-01-01', 'key': '0.0', 'done': True})
    check('item_set on a future day is refused', code == 422, (code, j))
    code, _, j = c.api('tower')
    check('tower (session): today, items with keys, readiness, streaks, prs', code == 200 and isinstance(j.get('items'), list) and any(i['key'] == 'mobility' for i in j['items']) and 'streaks' in j and 'prs' in j and 'days' not in j, (code, list(j)))
    c.api('log_save', {'day': day, 'log': {}})
    code, _, j = c.api('data')
    check('clearing the day removes the check-offs too', day not in j.get('logs', {}), j.get('logs', {}).get(day))
    other = Client()
    other.state()
    code, _, j = other.api('data')
    check('a second browser without the cookie is still locked out', code == 401, code)
    code, _, j = c.api('logout', {})
    c.csrf = j.get('csrf', '')
    code, _, j = c.api('data')
    check('after sign-out → 401 again', code == 401, code)

if SVC:
    sv = Client()
    H = {'X-Fit-Service-Token': SVC, 'Origin': None, 'X-CSRF-Token': None}
    code, hdr, j = sv.api('tower', headers=H)
    check('service token: tower → 200, no-store, no raw history', code == 200 and j.get('today') and isinstance(j.get('items'), list) and 'days' not in j and 'no-store' in (hdr.get('Cache-Control') or ''), (code, list(j)))
    check('service token: no session cookie issued', not any(k.lower() == 'set-cookie' for k in hdr.keys()), dict(hdr))
    code, _, j = sv.api('item_set', {'day': '2020-01-01', 'key': '1.2', 'done': True, 'at': '2026-02-02T02:02:02Z'}, headers=H)
    check('service token: item_set round-trip', code == 200 and j.get('applied') and j['log']['items']['1.2']['done'] is True, (code, j))
    code, _, j = sv.api('data', headers=H)
    check('service token cannot read the full data', code in (401, 404) and 'health' not in j, (code, list(j)))
    code, _, j = sv.api('log_save', {'day': '2020-01-01', 'log': {}}, headers=H)
    check('service token cannot log_save', code in (401, 404), (code, j))
    code, _, j = sv.api('item_set', {'day': '2020-01-01', 'key': '1.2', 'done': False, 'at': '2026-02-02T02:02:03Z'}, headers=H)
    check('service token: uncheck', j.get('applied') and j['log']['items']['1.2']['done'] is False, j)
    if PW:
        c2 = Client(); c2.state()
        code, _, j = c2.api('login', {'password': PW}); c2.csrf = j.get('csrf', '')
        c2.api('log_save', {'day': '2020-01-01', 'log': {}})
        code, _, j = c2.api('data')
        check('service test day removed again', '2020-01-01' not in j.get('logs', {}), j.get('logs', {}).get('2020-01-01'))
        c2.api('logout', {})

if LOCAL:
    r = Client()
    r.state()
    codes = [r.api('login', {'password': 'wrong-%d' % i})[0] for i in range(10)]
    check('rate limit: repeated wrong passphrases end in 429', codes[-1] == 429 and 401 in codes, codes)
    code, hdr, j = r.api('login', {'password': PW or 'test-fit-pass-1'})
    check('…and even the right passphrase waits it out (Retry-After set)', code == 429 and hdr.get('Retry-After'), (code, j))
    code, _, j = r.api('passkey_login_options', {})
    check('…but Face ID has its own bucket and still works', code == 200, (code, j))

print('\n%s' % ('ALL PASS' if not fails else '%d FAILED' % fails))
sys.exit(1 if fails else 0)
