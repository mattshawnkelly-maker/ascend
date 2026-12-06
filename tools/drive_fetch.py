#!/usr/bin/env python3
"""Download new/changed Health Auto Export JSON and HealthFit .fit files from Drive into their inbox directories.

Usage: python3 tools/drive_fetch.py <hae-inbox-dir> <fit-inbox-dir> <state.json>
Prints the paths that were downloaded, one per line, prefixed HAE or FIT.

Drive file names are untrusted: a file is only written when its name matches the strict pattern for its kind, and always
inside the inbox directory. The inboxes hold nothing but these downloads (no scripts): run Python against them with -I.
"""
import json, os, re, subprocess, sys
from datetime import date, timedelta

ACCOUNT = os.environ.get('FIT_DRIVE_ACCOUNT', '')     # Google account the gog CLI is signed in as
HAE_FOLDER = os.environ.get('FIT_DRIVE_HAE_FOLDER', '')   # Drive folder id for Health Auto Export output
FIT_FOLDER = os.environ.get('FIT_DRIVE_FIT_FOLDER', '')   # Drive folder id for HealthFit .fit files (optional)
HAE_RE = re.compile(r'^HealthAutoExport-\d{4}-\d{2}-\d{2}\.json$')
FIT_RE = re.compile("^\\d{4}-\\d{2}-\\d{2}-\\d{6}-[A-Za-z0-9 \u00a0’'._()-]{1,80}\\.fit$")
ID_RE = re.compile(r'^[A-Za-z0-9_-]{10,80}$')


def ls(parent, query=None):
    out, page = [], None
    while True:
        cmd = ['gog', 'drive', 'ls', '--account=' + ACCOUNT, '--parent', parent, '--json', '--max', '200', '--no-input']
        if query:
            cmd += ['--query', query]
        if page:
            cmd += ['--page', page]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            raise RuntimeError('gog drive ls failed: ' + r.stderr.strip()[:300])
        d = json.loads(r.stdout)
        out += [f for f in d.get('files', []) if isinstance(f, dict) and ID_RE.match(str(f.get('id', '')))]
        page = d.get('nextPageToken')
        if not page:
            return out


def download(fid, dest):
    tmp = dest + '.part'
    r = subprocess.run(['gog', 'drive', 'download', fid, '--account=' + ACCOUNT, '--out', tmp, '--no-input'], capture_output=True, text=True, timeout=300)
    if r.returncode != 0 or not os.path.isfile(tmp):
        raise RuntimeError('download failed for %s: %s' % (fid, r.stderr.strip()[:200]))
    os.replace(tmp, dest)


def main(argv):
    if len(argv) != 4:
        print(__doc__)
        return 2
    if not ACCOUNT or not HAE_FOLDER:
        print('set FIT_DRIVE_ACCOUNT and FIT_DRIVE_HAE_FOLDER (see .env.example)', file=sys.stderr)
        return 2
    hae_dir, fit_dir, state_path = (os.path.abspath(a) for a in argv[1:4])
    for d in (hae_dir, fit_dir):
        os.makedirs(d, mode=0o700, exist_ok=True)
    state = json.load(open(state_path)) if os.path.exists(state_path) else {}
    got = []
    # Health Auto Export: the folder itself plus one level of subfolders
    folders = [HAE_FOLDER] + [f['id'] for f in ls(HAE_FOLDER) if f.get('mimeType') == 'application/vnd.google-apps.folder']
    for folder in folders:
        for f in ls(folder):
            name = str(f.get('name', ''))
            if not HAE_RE.match(name):
                continue
            stamp = '%s|%s' % (f.get('modifiedTime'), f.get('size'))
            if state.get('hae:' + name) == stamp and os.path.exists(os.path.join(hae_dir, name)):
                continue
            download(f['id'], os.path.join(hae_dir, name))
            state['hae:' + name] = stamp
            got.append('HAE ' + os.path.join(hae_dir, name))
    # HealthFit: this month and last month only (the folder holds years of history)
    today = date.today()
    months = {today.strftime('%Y-%m'), (today.replace(day=1) - timedelta(days=1)).strftime('%Y-%m')}
    for m in (sorted(months) if FIT_FOLDER else []):
        for f in ls(FIT_FOLDER, "name contains '%s'" % m):
            name = str(f.get('name', ''))
            if not FIT_RE.match(name) or not name.startswith(m):
                continue
            dest = os.path.join(fit_dir, name)
            if state.get('fit:' + name) == f.get('modifiedTime') and os.path.exists(dest):
                continue
            download(f['id'], dest)
            state['fit:' + name] = f.get('modifiedTime')
            got.append('FIT ' + dest)
    tmp = state_path + '.tmp'
    json.dump(state, open(tmp, 'w'), indent=1, sort_keys=True)
    os.replace(tmp, state_path)
    print('\n'.join(got) if got else 'nothing new on Drive')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
