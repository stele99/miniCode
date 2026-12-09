<?php
declare(strict_types=1);

// Führt ausstehende Datenbank-Migrationen aus (nicht interaktiv, z. B. beim Deployment):
//   php bin/migrate.php
// Exit-Code 0 = Datenbank aktuell, 1 = Fehler.
if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit;
}
$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

use MiniCode\Relay\Relay;

Relay::boot($root);
try {
    $done = Relay::migrate();
} catch (Throwable $e) {
    error_log((string) $e);
    fwrite(STDERR, 'FEHLER: ' . $e->getMessage() . PHP_EOL);
    exit(1);
}
$versions = Relay::db()->query('SELECT version FROM schema_migrations ORDER BY version')->fetchAll(PDO::FETCH_COLUMN);
echo ($done ? 'Angewendet: ' . implode(', ', $done) . PHP_EOL : '')
    . 'OK – Datenbank aktuell. Migrationen: ' . implode(', ', $versions) . PHP_EOL;
