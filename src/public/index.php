<?php
declare(strict_types=1);
$fit = getenv('FIT_PRIVATE_DIR') ?: __DIR__ . '/../private';
require $fit . '/fit.php';
fit_shell(__DIR__);
