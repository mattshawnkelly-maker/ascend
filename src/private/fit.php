<?php
// Fit — a private, single-user fitness dashboard. Single user. Everything health-related (summary, plan, logs) leaves this
// server only through fit_api() with a signed-in session. Sessions, CSRF, passkeys.
declare(strict_types=1);

const FIT_BASE = '/fit/';
const FIT_SESSION_DAYS = 30;       // sliding
const FIT_WINDOW = 900;            // rate-limit window (s)
const FIT_PW_MAX_IP = 8;           // failed passphrase tries per IP per window
const FIT_PW_MAX_ALL = 60;
const FIT_PK_MAX_IP = 20;          // failed passkey tries: separate bucket, so hammering the passphrase can't lock out Face ID
const FIT_PK_MAX_ALL = 300;
const FIT_PASSKEY_MAX = 8;
const FIT_WA_TTL = 300;
const FIT_LOG_MAX = 16384;
const FIT_DUMMY_HASH = '$2y$11$9BGkOXCUJb.5T29vpFLSaOYQE7Q3N63RQsw89keCS7XmiW39Ns7DW'; // hash of a discarded random string: burns the same time when no passphrase is configured

function fit_dir(string $sub = ''): string
{
    $d = __DIR__ . ($sub !== '' ? '/' . $sub : '');
    if ($sub !== '' && !is_dir($d)) {
        mkdir($d, 0700, true);
    }
    return $d;
}

function fit_config(): array
{
    static $cfg = null;
    if ($cfg === null) {
        $cfg = is_file(__DIR__ . '/config.php') ? (array) require __DIR__ . '/config.php' : [];
    }
    return $cfg;
}

function fit_is_local(): bool
{
    return in_array($_SERVER['SERVER_NAME'] ?? '', ['127.0.0.1', 'localhost'], true);
}

function fit_is_https(): bool
{
    return (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') || (($_SERVER['SERVER_PORT'] ?? '') === '443');
}

function fit_display_name(): string
{
    $n = getenv('FIT_USER_NAME');
    return is_string($n) && $n !== '' ? $n : (string) (fit_config()['display_name'] ?? 'Athlete');
}

function fit_origin(): string
{
    $o = getenv('FIT_ORIGIN');
    return rtrim(is_string($o) && $o !== '' ? $o : 'http://localhost:8775', '/');
}

function fit_security_headers(): void
{
    header('X-Robots-Tag: noindex, nofollow, noarchive');
    header('X-Content-Type-Options: nosniff');
    header('X-Frame-Options: DENY');
    header('Referrer-Policy: no-referrer');
    header('Permissions-Policy: camera=(), microphone=(), geolocation=()');
    header_remove('X-Powered-By');
}

function fit_session(): void
{
    if (session_status() === PHP_SESSION_ACTIVE) {
        return;
    }
    $life = 86400 * FIT_SESSION_DAYS;
    ini_set('session.save_path', fit_dir('sessions'));
    ini_set('session.gc_maxlifetime', (string) $life);
    ini_set('session.gc_probability', '1');
    ini_set('session.gc_divisor', '100');
    ini_set('session.use_strict_mode', '1');
    ini_set('session.use_only_cookies', '1');
    ini_set('session.use_trans_sid', '0');
    ini_set('session.sid_length', '48');
    ini_set('session.sid_bits_per_character', '6');
    session_name('fitsid');
    $cookie = ['path' => FIT_BASE, 'secure' => fit_is_https() || !fit_is_local(), 'httponly' => true, 'samesite' => 'Strict'];
    session_set_cookie_params(['lifetime' => $life] + $cookie);
    session_cache_limiter('');
    session_start();
    if (empty($_SESSION['csrf'])) {
        $_SESSION['csrf'] = bin2hex(random_bytes(24));
    }
    // Signed-in sessions end 30 days after their last use, whatever the cookie says.
    if (!empty($_SESSION['ok']) && (int) ($_SESSION['seen'] ?? 0) < time() - $life) {
        $_SESSION = ['csrf' => $_SESSION['csrf']];
    }
    if (!empty($_SESSION['ok'])) {
        // Sliding: re-issue the cookie at most once a day while the session is in use.
        if (isset($_COOKIE['fitsid']) && $_COOKIE['fitsid'] === session_id() && (int) ($_SESSION['ck'] ?? 0) < time() - 86400 && !headers_sent()) {
            setcookie('fitsid', session_id(), ['expires' => time() + $life] + $cookie);
            $_SESSION['ck'] = time();
        }
        $_SESSION['seen'] = time();
    }
}

function fit_json(array $data, int $code = 200): never
{
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, private, max-age=0');
    header('Pragma: no-cache');
    header('Expires: 0');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function fit_fail(int $code, string $msg, array $extra = []): never
{
    fit_json(['ok' => false, 'error' => $msg] + $extra, $code);
}

function fit_db(): PDO
{
    static $db = null;
    if ($db === null) {
        $db = new PDO('sqlite:' . fit_dir('data') . '/fit.sqlite', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
        $db->exec('PRAGMA journal_mode = WAL');
        $db->exec('PRAGMA busy_timeout = 5000');
        $db->exec('CREATE TABLE IF NOT EXISTS passkeys (id INTEGER PRIMARY KEY, cred_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0,
            name TEXT NOT NULL, backed_up INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_used_at TEXT)');
        $db->exec('CREATE TABLE IF NOT EXISTS attempts (ip TEXT NOT NULL, ts INTEGER NOT NULL, ok INTEGER NOT NULL, kind TEXT NOT NULL)');
        $db->exec('CREATE INDEX IF NOT EXISTS ix_attempts ON attempts (kind, ts)');
        $db->exec('CREATE TABLE IF NOT EXISTS logs (day TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)');
    }
    return $db;
}

function fit_now(): string
{
    return gmdate('Y-m-d\TH:i:s\Z');
}

function fit_today(): string
{
    // Tests only: tests/serve.sh sets FIT_TEST_TODAY_FILE in the server's environment (never set on the host).
    $f = getenv('FIT_TEST_TODAY_FILE');
    if (is_string($f) && $f !== '' && fit_is_local() && is_file($f) && preg_match('/^\d{4}-\d\d-\d\d$/', $t = trim((string) file_get_contents($f)))) {
        return $t;
    }
    return (new DateTimeImmutable('now', new DateTimeZone('America/Chicago')))->format('Y-m-d');
}

function fit_input(): array
{
    $raw = file_get_contents('php://input', false, null, 0, 65536);
    if ($raw === false || $raw === '') {
        return [];
    }
    $data = json_decode($raw, true, 10);
    return is_array($data) ? $data : [];
}

function fit_authed(): bool
{
    return !empty($_SESSION['ok']) || fit_service_authed();
}

/**
 * Service token (an optional automation on your own machine): header X-Fit-Service-Token, compared against the sha256 in
 * config.php ('service_hash'). Only fit_api_service() honours it, and only for 'tower' (GET) and 'item_set' (POST).
 * The token itself lives in your .env (FIT_SERVICE_TOKEN); the server only has its hash.
 */
function fit_service_authed(): bool
{
    static $ok = null;
    if ($ok === null) {
        $tok = $_SERVER['HTTP_X_FIT_SERVICE_TOKEN'] ?? '';
        $hash = (string) (fit_config()['service_hash'] ?? '');
        $ok = defined('FIT_SERVICE_MODE') && is_string($tok) && strlen($tok) >= 32 && strlen($tok) <= 200
            && preg_match('/^[0-9a-f]{64}$/', $hash) === 1 && hash_equals($hash, hash('sha256', $tok));
    }
    return $ok;
}

function fit_need_auth(): void
{
    if (!fit_authed()) {
        fit_fail(401, 'Sign in first.');
    }
}

function fit_need_post_csrf(): void
{
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
        fit_fail(405, 'POST only.');
    }
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($origin !== '') {
        $host = strtolower((string) parse_url($origin, PHP_URL_HOST));
        $port = parse_url($origin, PHP_URL_PORT);
        if ($host . ($port ? ':' . $port : '') !== strtolower($_SERVER['HTTP_HOST'] ?? '')) {
            fit_fail(403, 'Bad origin.');
        }
    }
    if (($_SERVER['HTTP_SEC_FETCH_SITE'] ?? 'same-origin') === 'cross-site') {
        fit_fail(403, 'Bad origin.');
    }
    $tok = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? '';
    if (!is_string($tok) || $tok === '' || !hash_equals((string) ($_SESSION['csrf'] ?? ''), $tok)) {
        fit_fail(403, 'Session expired. Refresh and try again.', ['csrf' => true]);
    }
}

function fit_ip(): string
{
    return (string) ($_SERVER['REMOTE_ADDR'] ?? '0.0.0.0');
}

/** 429s when over the limit; otherwise returns how many tries this IP has left. */
function fit_rate_gate(string $kind, int $maxIp, int $maxAll): int
{
    $db = fit_db();
    $since = time() - FIT_WINDOW;
    $db->prepare('DELETE FROM attempts WHERE ts < ?')->execute([time() - 86400]);
    $st = $db->prepare('SELECT COUNT(*) AS n, MIN(ts) AS first FROM attempts WHERE ok = 0 AND kind = ? AND ts > ? AND ip = ?');
    $st->execute([$kind, $since, fit_ip()]);
    $mine = $st->fetch();
    $st = $db->prepare('SELECT COUNT(*) AS n, MIN(ts) AS first FROM attempts WHERE ok = 0 AND kind = ? AND ts > ?');
    $st->execute([$kind, $since]);
    $all = $st->fetch();
    if ((int) $mine['n'] >= $maxIp || (int) $all['n'] >= $maxAll) {
        $first = (int) ((int) $mine['n'] >= $maxIp ? $mine['first'] : $all['first']);
        $wait = max(30, $first + FIT_WINDOW - time());
        header('Retry-After: ' . $wait);
        fit_fail(429, 'Too many tries. Try again in ' . (int) ceil($wait / 60) . ' min.', ['retry_after' => $wait]);
    }
    return $maxIp - (int) $mine['n'];
}

function fit_rate_note(string $kind, bool $ok): void
{
    fit_db()->prepare('INSERT INTO attempts (ip, ts, ok, kind) VALUES (?,?,?,?)')->execute([fit_ip(), time(), $ok ? 1 : 0, $kind]);
}

function fit_sign_in(string $via): void
{
    session_regenerate_id(true);
    $_SESSION = ['ok' => 1, 'via' => $via, 'since' => time(), 'seen' => time(), 'ck' => time(), 'csrf' => bin2hex(random_bytes(24))];
}

function fit_state(): array
{
    $n = (int) fit_db()->query('SELECT COUNT(*) FROM passkeys')->fetchColumn();
    return ['ok' => true, 'authed' => fit_authed(), 'csrf' => $_SESSION['csrf'], 'has_passkey' => $n > 0, 'via' => fit_authed() ? ($_SESSION['via'] ?? '') : ''];
}

// ---------- passphrase ----------

function fit_norm_password(string $pw): string
{
    return (string) preg_replace('/[\s_]+/', '-', strtolower(trim($pw)));
}

function fit_login(array $in): never
{
    $left = fit_rate_gate('pw', FIT_PW_MAX_IP, FIT_PW_MAX_ALL);
    $pw = is_string($in['password'] ?? null) ? $in['password'] : '';
    $hash = (string) (fit_config()['pass_hash'] ?? '');
    $ok = $pw !== '' && strlen($pw) <= 200 && password_verify(fit_norm_password($pw), $hash !== '' ? $hash : FIT_DUMMY_HASH) && $hash !== '';
    if (!$ok) {
        fit_rate_note('pw', false);
        usleep(random_int(350000, 650000));
        fit_fail(401, 'That is not it.' . ($left - 1 <= 3 ? ' ' . max(0, $left - 1) . ' tries left.' : ''));
    }
    fit_rate_note('pw', true);
    fit_sign_in('passphrase');
    fit_json(fit_state());
}

// ---------- passkeys (WebAuthn; library: lbuchs/WebAuthn, vendored unmodified) ----------

function fit_b64u(string $bin): string
{
    return rtrim(strtr(base64_encode($bin), '+/', '-_'), '=');
}

function fit_b64u_dec(mixed $s, int $max = 16384): string
{
    if (!is_string($s) || $s === '' || strlen($s) > $max || !preg_match('/^[A-Za-z0-9_-]+$/', $s)) {
        return '';
    }
    $b = base64_decode(strtr($s, '-_', '+/') . str_repeat('=', (4 - strlen($s) % 4) % 4), true);
    return $b === false ? '' : $b;
}

function fit_rp_id(): string
{
    $h = parse_url(fit_origin(), PHP_URL_HOST);
    return is_string($h) && $h !== '' ? strtolower($h) : 'localhost';
}

function fit_webauthn(): \lbuchs\WebAuthn\WebAuthn
{
    static $wa = null;
    if ($wa === null) {
        $d = __DIR__ . '/vendor/webauthn/';
        foreach (['WebAuthnException.php', 'Binary/ByteBuffer.php', 'CBOR/CborDecoder.php', 'Attestation/AuthenticatorData.php',
            'Attestation/Format/FormatBase.php', 'Attestation/Format/None.php', 'Attestation/Format/Packed.php', 'Attestation/Format/Apple.php',
            'Attestation/Format/U2f.php', 'Attestation/Format/Tpm.php', 'Attestation/Format/AndroidKey.php', 'Attestation/Format/AndroidSafetyNet.php',
            'Attestation/AttestationObject.php', 'WebAuthn.php'] as $f) {
            require_once $d . $f;
        }
        $wa = new \lbuchs\WebAuthn\WebAuthn('Fit', fit_rp_id(), ['none'], true);
    }
    return $wa;
}

/** Opaque user handle for the one account (distinct from the family app's handles on the same RP id). */
function fit_wa_handle(): string
{
    return substr(hash('sha256', 'fit-user:' . (string) (fit_config()['handle_seed'] ?? 'fit'), true), 0, 16);
}

function fit_wa_challenge_set(string $kind, string $challenge): void
{
    $_SESSION['wa'] = ['k' => $kind, 'c' => fit_b64u($challenge), 't' => time()];
}

/** Returns the pending challenge for $kind and forgets it (single use). */
function fit_wa_challenge_take(string $kind): string
{
    $w = $_SESSION['wa'] ?? null;
    unset($_SESSION['wa']);
    if (!is_array($w) || ($w['k'] ?? '') !== $kind || (int) ($w['t'] ?? 0) < time() - FIT_WA_TTL) {
        return '';
    }
    return fit_b64u_dec($w['c'] ?? '');
}

/** The ceremony must come from exactly this site (the library only suffix-matches the host). */
function fit_wa_origin_ok(string $clientDataJSON): bool
{
    $c = json_decode($clientDataJSON, true);
    $allowed = [fit_origin()];
    if (fit_rp_id() !== 'localhost' && substr_count(fit_rp_id(), '.') === 1) {
        $allowed[] = 'https://www.' . fit_rp_id();
    }
    return is_array($c) && is_string($c['origin'] ?? null) && in_array($c['origin'], $allowed, true) && empty($c['crossOrigin']);
}

function fit_device_label(): string
{
    $ua = (string) ($_SERVER['HTTP_USER_AGENT'] ?? '');
    foreach (['iPhone' => 'iPhone', 'iPad' => 'iPad', 'Android' => 'Android', 'Macintosh' => 'Mac', 'Windows' => 'Windows PC', 'Linux' => 'Linux'] as $needle => $label) {
        if (str_contains($ua, $needle)) {
            return $label;
        }
    }
    return 'Device';
}

function fit_passkeys(): array
{
    return array_map(fn ($r) => ['id' => (int) $r['id'], 'name' => $r['name'], 'synced' => (bool) $r['backed_up'], 'created_at' => $r['created_at'], 'last_used_at' => $r['last_used_at']],
        fit_db()->query('SELECT id, name, backed_up, created_at, last_used_at FROM passkeys ORDER BY id')->fetchAll());
}

function fit_wa_log(string $what, Throwable $e): void
{
    error_log('[' . gmdate('c') . '] ' . $what . ': ' . $e->getMessage() . "\n", 3, fit_dir('logs') . '/error.log');
}

function fit_passkey_post(string $action, array $in): never
{
    $db = fit_db();
    switch ($action) {
        case 'passkey_reg_options':
            fit_need_auth();
            $have = $db->query('SELECT cred_id FROM passkeys')->fetchAll(PDO::FETCH_COLUMN);
            if (count($have) >= FIT_PASSKEY_MAX) {
                fit_fail(422, 'That is a lot of passkeys. Remove one first.');
            }
            $wa = fit_webauthn();
            $args = $wa->getCreateArgs(fit_wa_handle(), 'fit-user', fit_display_name() . ' (Fit)', 120, true, true, null, array_map('fit_b64u_dec', $have));
            unset($args->publicKey->extensions);
            fit_wa_challenge_set('reg', $wa->getChallenge()->getBinaryString());
            fit_json(['ok' => true, 'publicKey' => $args->publicKey]);
            // no break
        case 'passkey_reg_finish':
            fit_need_auth();
            $challenge = fit_wa_challenge_take('reg');
            $cdj = fit_b64u_dec($in['clientDataJSON'] ?? null);
            $att = fit_b64u_dec($in['attestationObject'] ?? null);
            if ($challenge === '' || $cdj === '' || $att === '' || !fit_wa_origin_ok($cdj)) {
                fit_fail(400, 'That did not work. Try adding the passkey again.');
            }
            try {
                $d = fit_webauthn()->processCreate($cdj, $att, $challenge, true, true, false);
            } catch (Throwable $e) {
                fit_wa_log('passkey reg', $e);
                fit_fail(400, 'That did not work. Try adding the passkey again.');
            }
            try {
                $db->prepare('INSERT INTO passkeys (cred_id, public_key, sign_count, name, backed_up, created_at) VALUES (?,?,?,?,?,?)')
                    ->execute([fit_b64u((string) $d->credentialId), (string) $d->credentialPublicKey, (int) ($d->signatureCounter ?? 0), fit_device_label(), !empty($d->isBackedUp) ? 1 : 0, fit_now()]);
            } catch (PDOException $e) {
                fit_fail(409, 'That passkey is already saved.');
            }
            fit_json(['ok' => true, 'passkeys' => fit_passkeys()]);
            // no break
        case 'passkey_delete':
            fit_need_auth();
            $st = $db->prepare('DELETE FROM passkeys WHERE id = ?');
            $st->execute([(int) ($in['id'] ?? 0)]);
            if ($st->rowCount() !== 1) {
                fit_fail(404, 'That passkey is already gone.');
            }
            fit_json(['ok' => true, 'passkeys' => fit_passkeys()]);
            // no break
        case 'passkey_login_options':
            fit_rate_gate('pk', FIT_PK_MAX_IP, FIT_PK_MAX_ALL);
            $wa = fit_webauthn();
            $args = $wa->getGetArgs([], 120, true, true, true, true, true, true);
            fit_wa_challenge_set('get', $wa->getChallenge()->getBinaryString());
            fit_json(['ok' => true, 'publicKey' => $args->publicKey]);
            // no break
        case 'passkey_login_finish':
            fit_rate_gate('pk', FIT_PK_MAX_IP, FIT_PK_MAX_ALL);
            $nope = function (): never {
                fit_rate_note('pk', false);
                usleep(random_int(250000, 500000));
                fit_fail(401, 'That passkey did not work here. Try again, or use the passphrase.');
            };
            $challenge = fit_wa_challenge_take('get');
            $cdj = fit_b64u_dec($in['clientDataJSON'] ?? null);
            $ad = fit_b64u_dec($in['authenticatorData'] ?? null);
            $sig = fit_b64u_dec($in['signature'] ?? null);
            $credId = is_string($in['id'] ?? null) && preg_match('/^[A-Za-z0-9_-]{8,1400}$/', $in['id']) ? $in['id'] : '';
            if ($challenge === '' || $cdj === '' || $ad === '' || $sig === '' || $credId === '' || !fit_wa_origin_ok($cdj)) {
                $nope();
            }
            $st = $db->prepare('SELECT * FROM passkeys WHERE cred_id = ?');
            $st->execute([$credId]);
            $pk = $st->fetch();
            if (!$pk) {
                $nope();
            }
            $uh = fit_b64u_dec($in['userHandle'] ?? null);
            if ($uh !== '' && !hash_equals(fit_wa_handle(), $uh)) {
                $nope();
            }
            $wa = fit_webauthn();
            try {
                $wa->processGet($cdj, $ad, $sig, $pk['public_key'], $challenge, (int) $pk['sign_count'], true, true);
            } catch (Throwable $e) {
                fit_wa_log('passkey login', $e);
                $nope();
            }
            $db->prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?')->execute([(int) ($wa->getSignatureCounter() ?? $pk['sign_count']), fit_now(), $pk['id']]);
            fit_rate_note('pk', true);
            fit_sign_in('passkey');
            fit_json(fit_state());
    }
    fit_fail(404, 'Unknown action.');
}

// ---------- data + logs ----------

function fit_read_json(string $path): mixed
{
    if (!is_file($path)) {
        return null;
    }
    $d = json_decode((string) file_get_contents($path), true);
    return is_array($d) ? $d : null;
}

function fit_num(mixed $v, float $lo, float $hi, int $dp = 2): ?float
{
    if (is_string($v) && is_numeric($v)) {
        $v = (float) $v;
    }
    if (!is_int($v) && !is_float($v)) {
        return null;
    }
    $v = (float) $v;
    return ($v >= $lo && $v <= $hi) ? round($v, $dp) : null;
}

function fit_text(mixed $v, int $max): string
{
    if (!is_string($v)) {
        return '';
    }
    $v = (string) preg_replace('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u', '', $v);
    return mb_substr(trim($v), 0, $max);
}

/** Whitelist a day's log: only known keys, bounded numbers and short strings survive. */
function fit_clean_log(array $in): array
{
    $out = [];
    if (in_array($in['status'] ?? null, ['done', 'partial', 'skipped'], true)) {
        $out['status'] = $in['status'];
    }
    foreach (['knee', 'knee_pre'] as $k) {
        $v = fit_num($in[$k] ?? null, 0, 10, 0);
        if ($v !== null) {
            $out[$k] = (int) $v;
        }
    }
    $v = fit_num($in['rpe'] ?? null, 1, 10, 0);
    if ($v !== null) {
        $out['rpe'] = (int) $v;
    }
    foreach (['mobility', 'swapped'] as $k) {
        if (!empty($in[$k]) && $in[$k] === true) {
            $out[$k] = true;
        }
    }
    foreach (['notes' => 1000, 'title' => 80] as $k => $max) {
        $t = fit_text($in[$k] ?? null, $max);
        if ($t !== '') {
            $out[$k] = $t;
        }
    }
    foreach (['mobility_t', 'notes_t'] as $k) {
        if (($t = fit_iso($in[$k] ?? null)) !== null) {
            $out[$k] = $t;
        }
    }
    // A make-up session: which planned day this log fulfils.
    if (is_string($in['src'] ?? null) && preg_match('/^20\d\d-\d\d-\d\d$/', $in['src'])) {
        $out['src'] = $in['src'];
    }
    if (is_array($in['run'] ?? null)) {
        $run = [];
        foreach (['mi' => [0.05, 60, 2], 'sec' => [10, 43200, 0], 'rpe' => [1, 10, 0]] as $k => [$lo, $hi, $dp]) {
            $v = fit_num($in['run'][$k] ?? null, $lo, $hi, $dp);
            if ($v !== null) {
                $run[$k] = $dp ? $v : (int) $v;
            }
        }
        if ($run) {
            $out['run'] = $run;
        }
    }
    if (is_array($in['items'] ?? null)) {
        $items = [];
        foreach ($in['items'] as $key => $it) {
            if (count($items) >= 40 || !is_string($key) || !preg_match('/^\d{1,2}\.\d{1,2}$/', $key) || !is_array($it)) {
                continue;
            }
            $o = [];
            if (is_array($it['sets'] ?? null)) {
                $sets = [];
                foreach (array_slice(array_values($it['sets']), 0, 10) as $s) {
                    if (!is_array($s)) {
                        continue;
                    }
                    $reps = fit_num($s[0] ?? null, 0, 2000, 1);
                    $wt = fit_num($s[1] ?? null, 0, 1500, 1);
                    if ($reps !== null || $wt !== null) {
                        $sets[] = [$reps, $wt];
                    }
                }
                if ($sets) {
                    $o['sets'] = $sets;
                }
            }
            foreach (['val', 'l', 'r'] as $k) {
                $v = fit_num($it[$k] ?? null, 0, 5000, 1);
                if ($v !== null) {
                    $o[$k] = $v;
                }
            }
            $p = fit_text($it['pick'] ?? null, 24);
            if ($p !== '') {
                $o['pick'] = $p;
            }
            if (!empty($it['ex']) && is_string($it['ex']) && preg_match('/^[a-z0-9_]{2,30}$/', $it['ex'])) {
                $o['ex'] = $it['ex'];
            }
            // Inline logging (Today): last-set RPE, a timestamp per logged set, rest seconds before each set, and `u` =
            // when the actuals were last written (a stale whole-day save never overwrites newer actuals, see fit_merge_checks).
            $v = fit_num($it['rpe'] ?? null, 1, 10, 1);
            if ($v !== null) {
                $o['rpe'] = $v;
            }
            foreach (['ts' => 'iso', 'rest' => 'num'] as $k => $kind) {
                if (is_array($it[$k] ?? null) && $it[$k]) {
                    $arr = [];
                    foreach (array_slice(array_values($it[$k]), 0, 10) as $x) {
                        $arr[] = $kind === 'iso' ? fit_iso($x) : (($n = fit_num($x, 0, 3600, 0)) === null ? null : (int) $n);
                    }
                    if (array_filter($arr, fn ($x) => $x !== null)) {
                        $o[$k] = $arr;
                    }
                }
            }
            if (($u = fit_iso($it['u'] ?? null)) !== null) {
                $o['u'] = $u;
            }
            if (is_bool($it['done'] ?? null) && ($t = fit_iso($it['t'] ?? null)) !== null) {
                $o['done'] = $it['done'];
                $o['t'] = $t;
            }
            if ($o) {
                $items[$key] = $o;
            }
        }
        if ($items) {
            $out['items'] = $items;
        }
    }
    return $out;
}

const FIT_KEY_RE = '/^(\d{1,2}\.\d{1,2}|mobility)$/';
/** Per-item actuals (what was really done); `done`/`t` are the check-off and merge separately. */
const FIT_ACTUALS = ['sets', 'val', 'l', 'r', 'pick', 'ex', 'rpe', 'ts', 'rest', 'u'];

function fit_iso(mixed $v): ?string
{
    return is_string($v) && preg_match('/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/', $v) ? substr($v, 0, 19) . 'Z' : null;
}

function fit_day_ok(mixed $d): string
{
    $day = is_string($d) && preg_match('/^20\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/', $d) ? $d : '';
    if ($day === '' || $day > (new DateTimeImmutable(fit_today()))->modify('+1 day')->format('Y-m-d')) {
        fit_fail(422, 'Pick a day up to today.');
    }
    return $day;
}

/**
 * Check-off state written by item_set carries a timestamp (items[k].t, mobility_t). A whole-day log_save from a
 * client with an older copy must not undo a newer check-off made elsewhere (the Tower): per key, the newer t wins.
 */
function fit_merge_checks(array $new, array $old): array
{
    foreach (($old['items'] ?? []) as $k => $o) {
        $ot = $o['t'] ?? null;
        if ($ot === null && !isset($o['u'])) {
            continue;
        }
        $ot = $ot ?? '';
        $n = $new['items'][$k] ?? [];
        if (($o['u'] ?? '') > ($n['u'] ?? '')) {
            $n = array_diff_key($n, array_flip(FIT_ACTUALS)) + array_intersect_key($o, array_flip(FIT_ACTUALS));
            $new['items'][$k] = $n;
        }
        if ($ot !== '' && ($n['t'] ?? '') < $ot) {
            $n['done'] = !empty($o['done']);
            $n['t'] = $ot;
            $new['items'][$k] = $n;
        }
    }
    $nt = $old['notes_t'] ?? null;
    if ($nt !== null && ($new['notes_t'] ?? '') < $nt) {
        unset($new['notes']);
        if (isset($old['notes'])) {
            $new['notes'] = $old['notes'];
        }
        $new['notes_t'] = $nt;
    }
    $ot = $old['mobility_t'] ?? null;
    if ($ot !== null && ($new['mobility_t'] ?? '') < $ot) {
        unset($new['mobility']);
        if (!empty($old['mobility'])) {
            $new['mobility'] = true;
        }
        $new['mobility_t'] = $ot;
    }
    return $new;
}

function fit_log_get(string $day): array
{
    $st = fit_db()->prepare('SELECT data FROM logs WHERE day = ?');
    $st->execute([$day]);
    $d = json_decode((string) ($st->fetchColumn() ?: '{}'), true);
    return is_array($d) ? $d : [];
}

function fit_log_put(string $day, array $log): array
{
    $db = fit_db();
    if (!$log) {
        $db->prepare('DELETE FROM logs WHERE day = ?')->execute([$day]);
        return [];
    }
    $json = json_encode($log, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if ($json === false || strlen($json) > FIT_LOG_MAX) {
        fit_fail(413, 'That log is too big.');
    }
    $now = fit_now();
    $db->prepare('INSERT INTO logs (day, data, updated_at) VALUES (?,?,?) ON CONFLICT(day) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')->execute([$day, $json, $now]);
    return $log + ['at' => $now];
}

/**
 * Check one item off (or back on) for a day: {day, key: "block.item" | "mobility", done: bool, at: ISO-8601 Z}.
 * Last write wins by `at`; an equal-or-older write is a no-op (idempotent). Merges into the day's log, never replaces it.
 */
function fit_item_set(array $in): never
{
    fit_need_auth();
    $day = fit_day_ok($in['day'] ?? null);
    $key = is_string($in['key'] ?? null) && preg_match(FIT_KEY_RE, $in['key']) ? $in['key'] : '';
    if ($key === '' || !is_bool($in['done'] ?? null)) {
        fit_fail(422, 'Need key and done.');
    }
    $now = fit_now();
    $at = fit_iso($in['at'] ?? null) ?? $now;
    if ($at > gmdate('Y-m-d\TH:i:s\Z', time() + 300)) {
        $at = $now; // a client clock in the future must not lock a key forever
    }
    $db = fit_db();
    $db->exec('BEGIN IMMEDIATE');
    try {
        $log = fit_log_get($day);
        $cur = $key === 'mobility' ? ($log['mobility_t'] ?? '') : ($log['items'][$key]['t'] ?? '');
        $applied = $at > $cur;
        if ($applied) {
            if ($key === 'mobility') {
                unset($log['mobility']);
                if ($in['done']) {
                    $log['mobility'] = true;
                }
                $log['mobility_t'] = $at;
            } else {
                $log['items'] = $log['items'] ?? [];
                $log['items'][$key] = ['done' => $in['done'], 't' => $at] + ($log['items'][$key] ?? []);
                $log['items'][$key]['done'] = $in['done'];
                $log['items'][$key]['t'] = $at;
            }
            $log = fit_log_put($day, fit_clean_log($log));
        } else {
            $log = $log ? $log + ['at' => $now] : [];
        }
        $db->exec('COMMIT');
    } catch (Throwable $e) {
        $db->exec('ROLLBACK');
        throw $e;
    }
    fit_json(['ok' => true, 'day' => $day, 'key' => $key, 'applied' => $applied, 'log' => $log ?: null]);
}

/**
 * Inline logging from Today: {day, key: "block.item", item: {sets|val|l|r|pick|ex|rpe|ts|rest}, done?: bool, at}.
 * Replaces that item's actuals (stamped u = at) and optionally its check-off (t = at). Newer `at` wins; equal/older is a
 * no-op, so a queued offline write can be replayed safely. Never touches other items or day fields.
 */
function fit_item_put(array $in): never
{
    fit_need_auth();
    $day = fit_day_ok($in['day'] ?? null);
    $key = is_string($in['key'] ?? null) && preg_match('/^\d{1,2}\.\d{1,2}$/', $in['key']) ? $in['key'] : '';
    if ($key === '' || !is_array($in['item'] ?? null) || (isset($in['done']) && !is_bool($in['done']))) {
        fit_fail(422, 'Need key and item.');
    }
    $now = fit_now();
    $at = fit_iso($in['at'] ?? null) ?? $now;
    if ($at > gmdate('Y-m-d\TH:i:s\Z', time() + 300)) {
        $at = $now;
    }
    $clean = fit_clean_log(['items' => [$key => array_intersect_key($in['item'], array_flip(FIT_ACTUALS))]])['items'][$key] ?? [];
    unset($clean['u']);
    $db = fit_db();
    $db->exec('BEGIN IMMEDIATE');
    try {
        $log = fit_log_get($day);
        $cur = $log['items'][$key] ?? [];
        $applied = $at > ($cur['u'] ?? '') && (!isset($in['done']) || $at > ($cur['t'] ?? ''));
        if ($applied) {
            $n = array_diff_key($cur, array_flip(FIT_ACTUALS)) + $clean + ['u' => $at];
            if (isset($in['done'])) {
                $n['done'] = $in['done'];
                $n['t'] = $at;
            }
            $log['items'] = $log['items'] ?? [];
            $log['items'][$key] = $n;
            $log = fit_log_put($day, fit_clean_log($log));
        } else {
            $log = $log ? $log + ['at' => $now] : [];
        }
        $db->exec('COMMIT');
    } catch (Throwable $e) {
        $db->exec('ROLLBACK');
        throw $e;
    }
    fit_json(['ok' => true, 'day' => $day, 'key' => $key, 'applied' => $applied, 'log' => $log ?: null]);
}

/** One-line session note for a day: {day, note, at}. Newer `at` wins (notes_t); an empty note clears it. */
function fit_note_set(array $in): never
{
    fit_need_auth();
    $day = fit_day_ok($in['day'] ?? null);
    if (!is_string($in['note'] ?? null)) {
        fit_fail(422, 'Need note.');
    }
    $now = fit_now();
    $at = fit_iso($in['at'] ?? null) ?? $now;
    if ($at > gmdate('Y-m-d\TH:i:s\Z', time() + 300)) {
        $at = $now;
    }
    $note = fit_text(str_replace(["\r", "\n"], ' ', $in['note']), 200);
    $db = fit_db();
    $db->exec('BEGIN IMMEDIATE');
    try {
        $log = fit_log_get($day);
        $applied = $at > ($log['notes_t'] ?? '');
        if ($applied) {
            unset($log['notes']);
            if ($note !== '') {
                $log['notes'] = $note;
            }
            $log['notes_t'] = $at;
            $log = fit_log_put($day, fit_clean_log($log));
        } else {
            $log = $log ? $log + ['at' => $now] : [];
        }
        $db->exec('COMMIT');
    } catch (Throwable $e) {
        $db->exec('ROLLBACK');
        throw $e;
    }
    fit_json(['ok' => true, 'day' => $day, 'applied' => $applied, 'log' => $log ?: null]);
}

/** Personal records from the logs (heaviest set per lift, most reps per bodyweight move) and the synced runs. */
function fit_prs(array $plan, array $logs, ?array $health): array
{
    $best = [];
    foreach ($logs as $day => $l) {
        $def = $plan['days'][$l['src'] ?? $day] ?? null;
        foreach (($l['items'] ?? []) as $k => $it) {
            [$bi, $ii] = array_map('intval', explode('.', $k) + [1 => 0]);
            $ex = $it['ex'] ?? ($def['blocks'][$bi]['items'][$ii]['ex'] ?? null);
            if (!$ex) {
                continue;
            }
            foreach (($it['sets'] ?? []) as [$reps, $wt]) {
                $score = $wt !== null ? [1, (float) $wt, (float) ($reps ?? 0)] : [0, (float) ($reps ?? 0), 0.0];
                if (!isset($best[$ex]) || $score > $best[$ex]['s']) {
                    $best[$ex] = ['s' => $score, 'd' => $day, 'reps' => $reps, 'lb' => $wt];
                }
            }
        }
    }
    $out = [];
    foreach ($best as $ex => $b) {
        $out[] = ['ex' => $ex, 'name' => $plan['exercises'][$ex]['name'] ?? $ex, 'd' => $b['d'], 'reps' => $b['reps'], 'lb' => $b['lb']];
    }
    usort($out, fn ($a, $b) => strcmp($b['d'], $a['d']));
    $runs = $health['runs'] ?? [];
    $long = null;
    $fast = null;
    foreach ($runs as $r) {
        if (($r['mi'] ?? 0) > ($long['mi'] ?? 0)) {
            $long = $r;
        }
        if (($r['mi'] ?? 0) >= 1 && ($r['pace'] ?? 99) < ($fast['pace'] ?? 99)) {
            $fast = $r;
        }
    }
    return ['lifts' => array_slice($out, 0, 8), 'longest_run' => $long, 'fastest_mile_pace' => $fast];
}

/** Count consecutive days (ending today, or yesterday if today is not done yet) where $hit(day) is true. */
function fit_streak(string $today, callable $hit): int
{
    $d = new DateTimeImmutable($today);
    if (!$hit($d->format('Y-m-d'))) {
        $d = $d->modify('-1 day');
    }
    $n = 0;
    while ($n < 400 && $hit($d->format('Y-m-d'))) {
        $n++;
        $d = $d->modify('-1 day');
    }
    return $n;
}

/**
 * An automation service's view of today: planned items (keys match the app's log keys), check state, readiness, streaks, PRs.
 * Read-only and small: no history, no raw health days.
 */
function fit_tower(): never
{
    fit_need_auth();
    $t = fit_today();
    $plan = fit_read_json(__DIR__ . '/plan.json') ?? ['days' => [], 'exercises' => []];
    $health = fit_read_json(fit_dir('data') . '/health.json');
    $logs = fit_logs();
    $def = $plan['days'][$t] ?? null;
    $log = $logs[$t] ?? [];
    $items = [];
    foreach (($def['blocks'] ?? []) as $bi => $b) {
        foreach ($b['items'] as $ii => $it) {
            $k = $bi . '.' . $ii;
            $name = isset($it['ask']) ? ($it['label'] ?? 'Check') : ($plan['exercises'][$it['ex'] ?? '']['name'] ?? ($it['ex'] ?? 'Item'));
            $target = isset($it['sets'], $it['reps']) ? $it['sets'] . ' × ' . $it['reps'] . (($it['unit'] ?? '') === 'sec' ? ' s' : '') : '';
            $got = $log['items'][$k] ?? [];
            $items[] = ['key' => $k, 'block' => $b['title'] ?? '', 'name' => $name, 'target' => $target, 'done' => !empty($got['done']), 't' => $got['t'] ?? null];
        }
    }
    $items[] = ['key' => 'mobility', 'block' => 'Daily', 'name' => ($plan['mobility']['title'] ?? 'Daily mobility') . ' (10 min)', 'target' => '', 'done' => !empty($log['mobility']), 't' => $log['mobility_t'] ?? null];
    $done = fn ($l) => $l && in_array($l['status'] ?? '', ['done', 'partial'], true);
    $trainDays = 0;
    $d = new DateTimeImmutable($t);
    for ($i = 0; $i < 7; $i++) {
        $x = $d->modify('-' . $i . ' day')->format('Y-m-d');
        if ($done($logs[$x] ?? null)) {
            $trainDays++;
        }
    }
    $hs = $health['streaks'] ?? [];
    fit_json([
        'ok' => true,
        'today' => $t,
        'session' => $def ? ['kind' => $def['kind'] ?? '', 'title' => $def['title'] ?? '', 'mins' => $def['mins'] ?? null, 'phase' => $def['phase'] ?? '',
            'run' => isset($def['run']) ? ['type' => $def['run']['type'] ?? 'Run', 'mi' => $def['run']['mi'] ?? null] : null] : null,
        'status' => $log['status'] ?? null,
        'items' => $items,
        'readiness' => $health['readiness'] ?? null,
        'data_through' => $health['data_through'] ?? null,
        // Readiness only steers today when it is from today's numbers. Otherwise the scheduled plan stands as written.
        'health_fresh' => ($health['readiness']['date'] ?? '') === $t,
        'sync' => fit_sync_status($health),
        'streaks' => [
            'mobility' => fit_streak($t, fn ($x) => !empty($logs[$x]['mobility'])),
            'workouts_7d' => $trainDays,
            'meditation' => $hs['mindful']['now'] ?? null,
            'meditation_best' => $hs['mindful']['best'] ?? null,
            'sleep7' => $hs['sleep7']['now'] ?? null,
            'run_weeks' => $hs['run_weeks'] ?? null,
        ],
        'stats' => ['sleep_avg7' => $health['stats']['sleep']['avg7'] ?? null, 'hrv_avg7' => $health['stats']['hrv']['avg7'] ?? null, 'rhr_avg7' => $health['stats']['rhr']['avg7'] ?? null],
        'prs' => fit_prs($plan, $logs, $health),
        'updated' => max(array_merge([''], array_map(fn ($l) => $l['at'] ?? '', $logs))),
    ]);
}

function fit_logs(): array
{
    $out = [];
    foreach (fit_db()->query('SELECT day, data, updated_at FROM logs ORDER BY day') as $r) {
        $d = json_decode($r['data'], true);
        if (is_array($d)) {
            $out[$r['day']] = $d + ['at' => $r['updated_at']];
        }
    }
    return $out;
}

function fit_data(): never
{
    fit_need_auth();
    $verses = fit_read_json(__DIR__ . '/verses.json');
    fit_json([
        'ok' => true,
        'today' => fit_today(),
        'health' => fit_read_json(fit_dir('data') . '/health.json'),
        'plan' => fit_read_json(__DIR__ . '/plan.json'),
        'verses' => $verses,
        'logs' => (object) fit_logs(),
        'passkeys' => fit_passkeys(),
        'sync' => fit_sync_status(fit_read_json(fit_dir('data') . '/health.json')),
    ]);
}

// ---------- manual health sync ----------
// The importer runs on your own machine, not here. "Sync now" leaves a request file and "Upload" parks a Health Auto Export
// file in data/hae-uploads/; the server's fit-sync-poll timer collects both (FTPS), runs the import and pushes health.json.

const FIT_HAE_RE = '/^HealthAutoExport-(\\d{4}-\\d{2}-\\d{2})\\.json$/';

function fit_sync_status(mixed $health): array
{
    $req = fit_read_json(fit_dir('data') . '/sync-request.json');
    $ups = [];
    foreach (glob(fit_dir('data/hae-uploads') . '/HealthAutoExport-*.json') ?: [] as $f) {
        $ups[] = basename($f);
    }
    return [
        'requested_at' => is_array($req) ? ($req['at'] ?? null) : null,
        'synced_at' => is_array($health) ? ($health['generated_at'] ?? null) : null,
        'pending_uploads' => $ups,
    ];
}

function fit_sync_request_write(): void
{
    $f = fit_dir('data') . '/sync-request.json';
    file_put_contents($f . '.tmp', json_encode(['at' => gmdate('Y-m-d\\TH:i:s\\Z')]));
    chmod($f . '.tmp', 0600);
    rename($f . '.tmp', $f);
}

function fit_sync_request(): never
{
    fit_need_auth();
    $old = fit_read_json(fit_dir('data') . '/sync-request.json');
    // One request a minute is plenty: the collector runs every 5 minutes.
    if (!is_array($old) || strtotime((string) ($old['at'] ?? '')) < time() - 60) {
        fit_sync_request_write();
    }
    fit_json(['ok' => true, 'sync' => fit_sync_status(fit_read_json(fit_dir('data') . '/health.json'))]);
}

/** Raw JSON body = one Health Auto Export daily file. ?name= the original file name (else the date is read from the data). */
function fit_hae_upload(): never
{
    fit_need_auth();
    $raw = file_get_contents('php://input', false, null, 0, 12 * 1024 * 1024 + 1);
    if (!is_string($raw) || $raw === '' || strlen($raw) > 12 * 1024 * 1024) {
        fit_fail(400, 'Send one Health Auto Export JSON file (12 MB max).');
    }
    $doc = json_decode($raw, true, 64);
    $metrics = is_array($doc) ? ($doc['data']['metrics'] ?? null) : null;
    if (!is_array($metrics) || !$metrics) {
        fit_fail(400, 'That is not a Health Auto Export JSON file (no data.metrics).');
    }
    $name = is_string($_GET['name'] ?? null) ? basename($_GET['name']) : '';
    $day = preg_match(FIT_HAE_RE, $name, $m) ? $m[1] : null;
    if ($day === null) {
        $last = '';
        foreach ($metrics as $mt) {
            foreach ((is_array($mt['data'] ?? null) ? $mt['data'] : []) as $row) {
                $d = substr((string) ($row['date'] ?? ''), 0, 10);
                if (preg_match('/^\\d{4}-\\d{2}-\\d{2}$/', $d) && $d > $last) {
                    $last = $d;
                }
            }
        }
        $day = $last !== '' ? $last : null;
    }
    if ($day === null || !checkdate((int) substr($day, 5, 2), (int) substr($day, 8, 2), (int) substr($day, 0, 4))) {
        fit_fail(400, 'Could not tell which day this export is for. Keep the HealthAutoExport-YYYY-MM-DD.json name.');
    }
    $dir = fit_dir('data/hae-uploads');
    $f = $dir . '/HealthAutoExport-' . $day . '.json';
    file_put_contents($f . '.tmp', $raw);
    chmod($f . '.tmp', 0600);
    rename($f . '.tmp', $f);
    fit_sync_request_write();
    fit_json(['ok' => true, 'day' => $day, 'sync' => fit_sync_status(fit_read_json(fit_dir('data') . '/health.json'))]);
}

function fit_log_save(array $in): never
{
    fit_need_auth();
    $day = fit_day_ok($in['day'] ?? null);
    $db = fit_db();
    $db->exec('BEGIN IMMEDIATE');
    try {
        $log = fit_clean_log(is_array($in['log'] ?? null) ? $in['log'] : []);
        // An empty log is an explicit "clear this day": it removes check-offs too. Anything else merges them.
        if ($log) {
            $log = fit_clean_log(fit_merge_checks($log, fit_log_get($day)));
        }
        $out = fit_log_put($day, $log);
        $db->exec('COMMIT');
    } catch (Throwable $e) {
        $db->exec('ROLLBACK');
        throw $e;
    }
    fit_json(['ok' => true, 'day' => $day, 'log' => $out ?: null]);
}

// ---------- entry points ----------

function fit_api(): never
{
    fit_security_headers();
    if (!fit_is_https() && !fit_is_local()) {
        fit_fail(400, 'HTTPS only.');
    }
    if (isset($_SERVER['HTTP_X_FIT_SERVICE_TOKEN'])) {
        fit_api_service();
    }
    fit_session();
    $action = is_string($_GET['action'] ?? null) ? $_GET['action'] : '';
    if (($_SERVER['REQUEST_METHOD'] ?? '') === 'GET') {
        match ($action) {
            'state' => fit_json(fit_state()),
            'data' => fit_data(),
            'tower' => fit_tower(),
            default => fit_fail(404, 'Unknown action.'),
        };
    }
    fit_need_post_csrf();
    if ($action === 'hae_upload') {
        fit_hae_upload();
    }
    $in = fit_input();
    switch ($action) {
        case 'sync_request':
            fit_sync_request();
            // no break
        case 'login':
            fit_login($in);
            // no break
        case 'logout':
            $_SESSION = [];
            session_regenerate_id(true);
            $_SESSION['csrf'] = bin2hex(random_bytes(24));
            fit_json(fit_state());
            // no break
        case 'log_save':
            fit_log_save($in);
            // no break
        case 'item_set':
            fit_item_set($in);
            // no break
        case 'item_put':
            fit_item_put($in);
            // no break
        case 'note_set':
            fit_note_set($in);
            // no break
        default:
            fit_passkey_post($action, $in);
    }
}

/** Requests carrying X-Fit-Service-Token: no cookies, no session, two actions only. Failed tokens are rate-limited. */
function fit_api_service(): never
{
    define('FIT_SERVICE_MODE', true);
    fit_rate_gate('svc', 10, 60);
    $ok = fit_service_authed();
    if (!$ok) {
        fit_rate_note('svc', false);
    }
    $action = is_string($_GET['action'] ?? null) ? $_GET['action'] : '';
    $method = $_SERVER['REQUEST_METHOD'] ?? '';
    if ($method === 'GET' && $action === 'tower') {
        fit_tower();
    }
    if ($method === 'POST' && $action === 'item_set') {
        fit_item_set(fit_input());
    }
    fit_need_auth();
    fit_fail(404, 'Unknown action.');
}

function fit_shell(string $publicDir): never
{
    fit_security_headers();
    if (!fit_is_https() && !fit_is_local()) {
        header('Location: https://' . ($_SERVER['HTTP_HOST'] ?? '') . ($_SERVER['REQUEST_URI'] ?? FIT_BASE), true, 301);
        exit;
    }
    $v = substr(md5(implode('|', array_map(fn ($f) => (string) @filemtime($publicDir . '/' . $f), ['app.js', 'progress.js', 'app.css', 'sw.js']))), 0, 10);
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-cache, private');
    header("Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
    $b = FIT_BASE;
    // The app's name lives in one place: manifest.webmanifest (name / short_name). <title>, the iOS home-screen title
    // and the login heading (app.js reads document.title) all follow it.
    $man = json_decode((string) @file_get_contents($publicDir . '/manifest.webmanifest'), true);
    $name = htmlspecialchars((string) (is_array($man) ? ($man['short_name'] ?? $man['name'] ?? 'Fit') : 'Fit'), ENT_QUOTES);
    $user = htmlspecialchars(fit_display_name(), ENT_QUOTES);
    // The shell carries no data at all: everything arrives from api.php after sign-in.
    echo <<<HTML
<!doctype html>
<html lang="en" data-v="{$v}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<title>{$name}</title>
<meta name="fit-user" content="{$user}">
<meta name="theme-color" content="#0f1513">
<meta name="color-scheme" content="dark">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="{$name}">
<link rel="manifest" href="{$b}manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="{$b}icons/icon-192.png">
<link rel="apple-touch-icon" sizes="180x180" href="{$b}icons/apple-touch-icon.png">
<link rel="stylesheet" href="{$b}app.css?v={$v}">
<script type="module" src="{$b}app.js?v={$v}"></script>
</head>
<body>
<div id="app" class="app"><div class="boot" aria-label="Loading"></div></div>
<div id="toasts" class="toasts" role="status" aria-live="polite"></div>
<noscript><p class="noscript">This app needs JavaScript turned on.</p></noscript>
</body>
</html>
HTML;
    exit;
}
