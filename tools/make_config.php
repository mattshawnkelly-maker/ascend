<?php
// Usage: FIT_PASSPHRASE='five random words here' php tools/make_config.php > src/private/config.php
// Writes only hashes. Optional: FIT_SERVICE_TOKEN (for automation), FIT_USER_NAME (greeting).
$pw = getenv('FIT_PASSPHRASE') ?: exit("set FIT_PASSPHRASE\n");
$norm = preg_replace('/[\s_]+/', '-', strtolower(trim($pw)));
$svc = getenv('FIT_SERVICE_TOKEN');
printf("<?php\nreturn %s;\n", var_export([
    'pass_hash' => password_hash($norm, PASSWORD_BCRYPT, ['cost' => 11]),
    'handle_seed' => bin2hex(random_bytes(16)),
    'service_hash' => $svc ? hash('sha256', $svc) : '',
    'display_name' => getenv('FIT_USER_NAME') ?: 'Athlete',
], true));
