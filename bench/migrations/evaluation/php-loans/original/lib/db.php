<?php
function db(): PDO
{
    static $pdo;
    if ($pdo) {
        return $pdo;
    }
    $file = getenv('LOANS_DB') ?: __DIR__ . '/../loans.sqlite';
    $new = !file_exists($file);
    $pdo = new PDO('sqlite:' . $file, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    if ($new) {
        $pdo->exec(file_get_contents(__DIR__ . '/../schema.sql'));
    }
    return $pdo;
}
function h($v): string
{
    return htmlspecialchars((string) $v, ENT_QUOTES);
}
