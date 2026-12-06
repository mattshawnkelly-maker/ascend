<?php
// Local dev router: php -S 127.0.0.1:8775 -t src tests/router.php   → http://localhost:8775/fit/
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if (!str_starts_with($path, '/fit/')) {
    http_response_code(404);
    echo 'not here';
    return true;
}
$rel = substr($path, 5);
if ($rel === '') {
    $rel = 'index.php';
}
$file = realpath(__DIR__ . '/../src/public/' . $rel);
$root = realpath(__DIR__ . '/../src/public');
if ($file === false || !str_starts_with($file, $root . '/') || !is_file($file) || basename($file)[0] === '.') {
    http_response_code(404);
    echo 'not found';
    return true;
}
if (str_ends_with($file, '.php')) {
    chdir(dirname($file));
    require $file;
    return true;
}
$types = ['js' => 'text/javascript', 'css' => 'text/css', 'png' => 'image/png', 'webmanifest' => 'application/manifest+json'];
header('Content-Type: ' . ($types[pathinfo($file, PATHINFO_EXTENSION)] ?? 'application/octet-stream'));
readfile($file);
return true;
