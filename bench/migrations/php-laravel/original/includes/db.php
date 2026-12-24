<?php
// Old style on purpose: one global connection, included by every page.
$db = mysqli_connect(getenv('DEMO_DB_HOST'), getenv('DEMO_DB_USER'), getenv('DEMO_DB_PASSWORD'), getenv('DEMO_DB_NAME'), (int) getenv('DEMO_DB_PORT'));
mysqli_set_charset($db, 'utf8mb4');

function h($text) {
    return htmlspecialchars($text, ENT_QUOTES, 'UTF-8');
}

function price($value) {
    return number_format((float) $value, 2, ',', '.') . ' €';
}
