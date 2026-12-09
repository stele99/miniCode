<?php
declare(strict_types=1);

namespace MiniCode\Relay;

use PDO;
use Throwable;

/**
 * Relay für die Fernsteuerung von miniCode.
 *
 * miniCode (im LXC zu Hause) verbindet sich nur ausgehend: Es meldet sich an (hello), schickt seine
 * Ausgaben gebündelt (events) und holt Befehle per Long-Poll ab (poll). Das Handy liest die
 * Ereignisse ebenfalls per Long-Poll und legt Befehle ab (Prompt, Antwort auf Rückfrage, Abbruch).
 *
 * Anmeldung: miniCode mit REMOTE_AGENT_TOKEN (Bearer), das Handy mit REMOTE_PASSWORD (Cookie-Sitzung).
 */
final class Relay
{
    private const AGENT_KINDS = ['out', 'prompt', 'question', 'answered', 'state', 'notice'];
    private const COMMAND_KINDS = ['prompt', 'answer', 'interrupt'];
    private const POLL_SECONDS = 20;       // so lange hält ein Long-Poll höchstens offen
    private const ONLINE_SECONDS = 60;     // ohne Lebenszeichen gilt eine Instanz als getrennt
    private const KEEP_EVENTS = 20000;     // Ereignisse je Instanz, ältere fallen weg
    private const KEEP_DAYS = 7;           // getrennte Instanzen werden danach gelöscht
    private const COOKIE = 'mc_session';

    private static string $root;
    private static ?PDO $db = null;

    public static function boot(string $root): void
    {
        self::$root = $root;
        mb_internal_encoding('UTF-8');
        date_default_timezone_set('Europe/Berlin');
        ini_set('display_errors', self::debug() ? '1' : '0');
        $dir = self::dataDir();
        if (!is_dir($dir) && !@mkdir($dir, 0770, true) && !is_dir($dir)) {
            error_log('miniCode-Relay: Datenverzeichnis nicht beschreibbar: ' . $dir);
        }
    }

    // ------------------------------------------------------------------ Konfiguration

    public static function env(string $name, string $default = ''): string
    {
        $value = getenv($name);
        if ($value === false) {
            $value = $_ENV[$name] ?? $_SERVER[$name] ?? $default;
        }
        return trim((string) $value);
    }

    private static function debug(): bool
    {
        return filter_var(self::env('APP_DEBUG', '0'), FILTER_VALIDATE_BOOL);
    }

    public static function dataDir(): string
    {
        return rtrim(self::env('APP_DATA_DIR') ?: self::$root . '/storage', '/');
    }

    // ------------------------------------------------------------------ Datenbank

    public static function db(): PDO
    {
        if (self::$db === null) {
            $path = self::dataDir() . '/minicode-relay.sqlite';
            $pdo = new PDO('sqlite:' . $path, null, null, [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                PDO::ATTR_EMULATE_PREPARES => false,
            ]);
            $pdo->exec('PRAGMA foreign_keys = ON');
            $pdo->exec('PRAGMA busy_timeout = 5000');
            $pdo->exec('PRAGMA journal_mode = WAL');
            @chmod($path, 0660);
            self::$db = $pdo;
        }
        return self::$db;
    }

    /**
     * Wendet ausstehende migrations/NNN_*.sql an (bin/migrate.php und beim ersten Aufruf).
     * BEGIN IMMEDIATE sperrt die Datenbank, damit parallele Aufrufe nichts doppelt anlegen.
     * @return list<string> neu angewendete Versionen
     */
    public static function migrate(): array
    {
        $pdo = self::db();
        $pdo->exec('CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at INTEGER NOT NULL
        )');
        $files = glob(self::$root . '/migrations/*.sql') ?: [];
        sort($files, SORT_STRING);
        $done = [];
        foreach ($files as $file) {
            $version = basename($file, '.sql');
            $pdo->exec('BEGIN IMMEDIATE');
            try {
                $stmt = $pdo->prepare('SELECT 1 FROM schema_migrations WHERE version = ?');
                $stmt->execute([$version]);
                if ($stmt->fetchColumn()) {
                    $pdo->exec('COMMIT');
                    continue;
                }
                $pdo->exec((string) file_get_contents($file));
                $pdo->prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
                    ->execute([$version, time()]);
                $pdo->exec('COMMIT');
                $done[] = $version;
            } catch (Throwable $e) {
                $pdo->exec('ROLLBACK');
                throw new \RuntimeException("Migration $version fehlgeschlagen: " . $e->getMessage(), 0, $e);
            }
        }
        return $done;
    }

    private static function pendingMigrations(): bool
    {
        $files = glob(self::$root . '/migrations/*.sql') ?: [];
        $pdo = self::db();
        $exists = $pdo->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")->fetchColumn();
        if (!$exists) {
            return $files !== [];
        }
        $applied = (int) $pdo->query('SELECT COUNT(*) FROM schema_migrations')->fetchColumn();
        return $applied < count($files);
    }

    // ------------------------------------------------------------------ Routing

    public static function run(): void
    {
        $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
        $method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');

        if ($path === '/health') {
            self::health();
            return;
        }
        if (filter_var(self::env('APP_FORCE_HTTPS', '0'), FILTER_VALIDATE_BOOL) && !self::https()) {
            $host = parse_url(self::env('APP_URL'), PHP_URL_HOST) ?: 'localhost';
            header('Location: https://' . $host . ($_SERVER['REQUEST_URI'] ?? '/'), true, 301);
            return;
        }
        self::securityHeaders();

        try {
            if (self::pendingMigrations()) {
                self::migrate();
            }
            if (!str_starts_with($path, '/api/')) {
                if ($method !== 'GET' && $method !== 'HEAD') {
                    self::json(['error' => 'Methode nicht erlaubt'], 405);
                    return;
                }
                if ($path !== '/') {
                    http_response_code(404);
                    header('Content-Type: text/plain; charset=utf-8');
                    echo "Nicht gefunden\n";
                    return;
                }
                self::page();
                return;
            }
            header('Cache-Control: no-store');
            $route = $method . ' ' . substr($path, 4);
            match ($route) {
                'POST /agent/hello' => self::agentHello(),
                'POST /agent/events' => self::agentEvents(),
                'GET /agent/poll' => self::agentPoll(),
                'POST /agent/bye' => self::agentBye(),
                'GET /me' => self::json(['logged_in' => self::session() !== null]),
                'POST /login' => self::login(),
                'POST /logout' => self::logout(),
                'GET /agents' => self::agents(),
                'GET /events' => self::events(),
                'POST /command' => self::command(),
                default => self::json(['error' => 'Nicht gefunden'], 404),
            };
        } catch (HttpError $e) {
            self::json(['error' => $e->getMessage()], $e->status);
        } catch (Throwable $e) {
            error_log('miniCode-Relay: ' . $e);
            self::json(['error' => self::debug() ? $e->getMessage() : 'Interner Fehler'], 500);
        }
    }

    private static function health(): void
    {
        header('Content-Type: text/plain; charset=utf-8');
        header('Cache-Control: no-store');
        try {
            self::db()->query('SELECT 1')->fetchColumn();
            echo "ok\n";
        } catch (Throwable $e) {
            error_log('miniCode-Relay health: ' . $e);
            http_response_code(503);
            echo "database unavailable\n";
        }
    }

    private static function securityHeaders(): void
    {
        header("Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; "
            . "img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; "
            . "form-action 'self'; frame-ancestors 'none'");
        header('X-Content-Type-Options: nosniff');
        header('Referrer-Policy: no-referrer');
        header('X-Frame-Options: DENY');
    }

    private static function page(): void
    {
        $v = static fn (string $f): string => (string) (@filemtime(self::$root . '/public/' . $f) ?: 1);
        header('Content-Type: text/html; charset=utf-8');
        header('Cache-Control: no-cache');
        echo '<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="theme-color" content="#14161a">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<title>miniCode</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icon.svg">
<link rel="stylesheet" href="/app.css?v=' . $v('app.css') . '">
<script src="/app.js?v=' . $v('app.js') . '" defer></script>
</head>
<body>
<main id="login" hidden>
  <form id="login-form" class="card">
    <h1>miniCode</h1>
    <label for="password">Passwort</label>
    <input id="password" type="password" autocomplete="current-password" required>
    <button type="submit">Anmelden</button>
    <p id="login-error" class="error" hidden></p>
  </form>
</main>
<main id="app" hidden>
  <header>
    <select id="agent" aria-label="miniCode-Instanz"></select>
    <span id="badge" class="badge"></span>
    <button id="logout" type="button" class="icon">Abmelden</button>
  </header>
  <div id="status" class="status"></div>
  <div id="log" class="log" aria-live="polite"></div>
  <section id="question" class="question" hidden></section>
  <form id="send" class="send">
    <textarea id="text" rows="1" placeholder="Anweisung an miniCode …" enterkeyhint="enter"></textarea>
    <button id="stop" type="button" class="danger" hidden>Stopp</button>
    <button id="submit" type="submit">Senden</button>
  </form>
</main>
</body>
</html>
';
    }

    // ------------------------------------------------------------------ Hilfen

    /** @return array<string, mixed> */
    private static function body(): array
    {
        $raw = file_get_contents('php://input', false, null, 0, 3_000_000);
        $data = json_decode($raw === false || $raw === '' ? '{}' : $raw, true);
        if (!is_array($data)) {
            throw new HttpError('Ungültiges JSON', 400);
        }
        return $data;
    }

    private static function json(mixed $data, int $status = 200): void
    {
        http_response_code($status);
        header('Content-Type: application/json; charset=utf-8');
        echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    }

    private static function https(): bool
    {
        return strtolower($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https'
            || (($_SERVER['HTTPS'] ?? '') !== '' && ($_SERVER['HTTPS'] ?? '') !== 'off');
    }

    private static function clientIp(): string
    {
        $ip = $_SERVER['HTTP_CF_CONNECTING_IP'] ?? '';
        if ($ip === '' && !empty($_SERVER['HTTP_X_FORWARDED_FOR'])) {
            $ip = trim(explode(',', (string) $_SERVER['HTTP_X_FORWARDED_FOR'])[0]);
        }
        return substr($ip !== '' ? $ip : (string) ($_SERVER['REMOTE_ADDR'] ?? ''), 0, 64);
    }

    /** Vergleich in konstanter Zeit, auch bei unterschiedlicher Länge. */
    private static function same(string $expected, string $given): bool
    {
        return hash_equals(hash('sha256', $expected), hash('sha256', $given));
    }

    private static function text(mixed $value, int $max): string
    {
        return mb_substr(is_scalar($value) ? (string) $value : '', 0, $max);
    }

    // ------------------------------------------------------------------ miniCode (Agent)

    private static function requireAgent(): void
    {
        $token = self::env('REMOTE_AGENT_TOKEN');
        if (strlen($token) < 32) {
            error_log('miniCode-Relay: REMOTE_AGENT_TOKEN fehlt oder ist kürzer als 32 Zeichen');
            throw new HttpError('Relay nicht eingerichtet (REMOTE_AGENT_TOKEN)', 503);
        }
        $auth = (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '');
        $given = str_starts_with($auth, 'Bearer ') ? substr($auth, 7) : '';
        if ($given === '' || !self::same($token, $given)) {
            throw new HttpError('Token ungültig', 401);
        }
    }

    private static function agentId(mixed $id): string
    {
        $id = is_string($id) ? $id : '';
        if (!preg_match('/^[a-f0-9]{32}$/', $id)) {
            throw new HttpError('Ungültige Instanz-id', 400);
        }
        return $id;
    }

    private static function knownAgent(string $id): void
    {
        $stmt = self::db()->prepare('SELECT 1 FROM agents WHERE id = ?');
        $stmt->execute([$id]);
        if (!$stmt->fetchColumn()) {
            throw new HttpError('Instanz unbekannt', 404);
        }
    }

    private static function touch(string $id): void
    {
        // Nur Lebenszeichen: eine abgemeldete Instanz (bye) bleibt abgemeldet, auch wenn ihr letzter
        // Long-Poll noch läuft
        self::db()->prepare('UPDATE agents SET last_seen = ? WHERE id = ? AND online = 1')->execute([time(), $id]);
    }

    private static function agentHello(): void
    {
        self::requireAgent();
        $b = self::body();
        $id = self::agentId($b['id'] ?? null);
        $now = time();
        $db = self::db();
        $db->prepare('INSERT INTO agents (id, host, cwd, pid, provider, model, started_at, last_seen, online)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
                      ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, online = 1')
            ->execute([$id, self::text($b['host'] ?? '', 200), self::text($b['cwd'] ?? '', 500),
                is_int($b['pid'] ?? null) ? $b['pid'] : null, self::text($b['provider'] ?? '', 100),
                self::text($b['model'] ?? '', 200), $now, $now]);
        // Aufräumen: lange getrennte Instanzen, alte Sitzungen und Fehlversuche
        $db->prepare('DELETE FROM agents WHERE last_seen < ?')->execute([$now - self::KEEP_DAYS * 86400]);
        $db->prepare('DELETE FROM sessions WHERE expires_at < ?')->execute([$now]);
        $db->prepare('DELETE FROM login_failures WHERE created_at < ?')->execute([$now - 86400]);
        self::json(['ok' => true]);
    }

    private static function agentEvents(): void
    {
        self::requireAgent();
        $b = self::body();
        $id = self::agentId($b['id'] ?? null);
        self::knownAgent($id);
        $events = is_array($b['events'] ?? null) ? array_slice($b['events'], 0, 500) : [];
        $db = self::db();
        $now = time();
        $insert = $db->prepare('INSERT INTO events (agent_id, created_at, kind, data) VALUES (?, ?, ?, ?)');
        $db->exec('BEGIN IMMEDIATE');
        try {
            foreach ($events as $ev) {
                $kind = is_array($ev) ? ($ev['kind'] ?? '') : '';
                $data = is_array($ev) && is_array($ev['data'] ?? null) ? $ev['data'] : [];
                if (!in_array($kind, self::AGENT_KINDS, true)) {
                    continue;
                }
                if (isset($data['text'])) {
                    $data['text'] = self::text($data['text'], 200_000);
                }
                $json = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
                if ($json === false || strlen($json) > 500_000) {
                    continue;
                }
                $insert->execute([$id, $now, $kind, $json]);
                if ($kind === 'state') {
                    $db->prepare('UPDATE agents SET state = ? WHERE id = ?')->execute([$json, $id]);
                }
            }
            $db->prepare('UPDATE agents SET last_seen = ? WHERE id = ? AND online = 1')->execute([$now, $id]);
            $db->exec('COMMIT');
        } catch (Throwable $e) {
            $db->exec('ROLLBACK');
            throw $e;
        }
        if (random_int(1, 50) === 1) {
            $db->prepare('DELETE FROM events WHERE agent_id = ? AND id <= (
                              SELECT id FROM events WHERE agent_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)')
                ->execute([$id, $id, self::KEEP_EVENTS]);
        }
        self::json(['ok' => true]);
    }

    private static function agentPoll(): void
    {
        self::requireAgent();
        $id = self::agentId($_GET['id'] ?? null);
        $after = max(0, (int) ($_GET['after'] ?? 0));
        self::knownAgent($id);
        self::touch($id);
        $db = self::db();
        $stmt = $db->prepare('SELECT id, kind, data FROM commands WHERE agent_id = ? AND id > ? ORDER BY id LIMIT 50');
        $end = microtime(true) + self::POLL_SECONDS;
        $touched = time();
        do {
            $stmt->execute([$id, $after]);
            $rows = $stmt->fetchAll();
            if ($rows) {
                $ids = array_column($rows, 'id');
                $marks = implode(',', array_fill(0, count($ids), '?'));
                $db->prepare("UPDATE commands SET delivered_at = ? WHERE id IN ($marks)")->execute([time(), ...$ids]);
                self::json(['commands' => array_map(static fn (array $r) => [
                    'id' => (int) $r['id'], 'kind' => $r['kind'], 'data' => json_decode($r['data'], true),
                ], $rows)]);
                return;
            }
            if (time() - $touched >= 10) {
                self::touch($id);
                $touched = time();
            }
            usleep(400_000);
        } while (microtime(true) < $end && !connection_aborted());
        self::touch($id);
        self::json(['commands' => []]);
    }

    private static function agentBye(): void
    {
        self::requireAgent();
        $id = self::agentId(self::body()['id'] ?? null);
        self::db()->prepare('UPDATE agents SET online = 0, last_seen = ? WHERE id = ?')->execute([time(), $id]);
        self::json(['ok' => true]);
    }

    // ------------------------------------------------------------------ Handy

    private static function session(): ?string
    {
        $token = (string) ($_COOKIE[self::COOKIE] ?? '');
        if (!preg_match('/^[a-f0-9]{64}$/', $token)) {
            return null;
        }
        $hash = hash('sha256', $token);
        $stmt = self::db()->prepare('SELECT expires_at FROM sessions WHERE token_hash = ?');
        $stmt->execute([$hash]);
        $expires = $stmt->fetchColumn();
        return $expires !== false && (int) $expires > time() ? $hash : null;
    }

    private static function requireUser(bool $write = false): void
    {
        if (self::session() === null) {
            throw new HttpError('Nicht angemeldet', 401);
        }
        // Schreibende Aufrufe nur per fetch() von der eigenen Seite (eigener Header → kein CSRF)
        if ($write && ($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') !== 'minicode-remote') {
            throw new HttpError('Anfrage abgelehnt', 403);
        }
    }

    private static function setCookie(string $value, int $expires): void
    {
        setcookie(self::COOKIE, $value, [
            'expires' => $expires, 'path' => '/', 'secure' => self::https(),
            'httponly' => true, 'samesite' => 'Strict',
        ]);
    }

    private static function login(): void
    {
        if (($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') !== 'minicode-remote') {
            throw new HttpError('Anfrage abgelehnt', 403);
        }
        $password = self::env('REMOTE_PASSWORD');
        if (strlen($password) < 12) {
            error_log('miniCode-Relay: REMOTE_PASSWORD fehlt oder ist kürzer als 12 Zeichen');
            throw new HttpError('Relay nicht eingerichtet (REMOTE_PASSWORD)', 503);
        }
        $db = self::db();
        $ip = self::clientIp();
        $now = time();
        $count = $db->prepare('SELECT COUNT(*) FROM login_failures WHERE created_at > ? AND (? = \'\' OR ip = ?)');
        $count->execute([$now - 900, $ip, $ip]);
        $mine = (int) $count->fetchColumn();
        $count->execute([$now - 900, '', '']);
        $all = (int) $count->fetchColumn();
        if ($mine >= 5 || $all >= 30) {
            throw new HttpError('Zu viele Fehlversuche, bitte 15 Minuten warten', 429);
        }
        $given = self::text(self::body()['password'] ?? '', 500);
        if (!self::same($password, $given)) {
            $db->prepare('INSERT INTO login_failures (ip, created_at) VALUES (?, ?)')->execute([$ip, $now]);
            usleep(random_int(300_000, 700_000));
            throw new HttpError('Passwort falsch', 401);
        }
        $db->prepare('DELETE FROM login_failures WHERE ip = ?')->execute([$ip]);
        $token = bin2hex(random_bytes(32));
        $days = max(1, (int) (self::env('SESSION_DAYS', '30') ?: 30));
        $expires = $now + $days * 86400;
        $db->prepare('INSERT INTO sessions (token_hash, created_at, expires_at, ip) VALUES (?, ?, ?, ?)')
            ->execute([hash('sha256', $token), $now, $expires, $ip]);
        self::setCookie($token, $expires);
        self::json(['ok' => true]);
    }

    private static function logout(): void
    {
        $hash = self::session();
        if ($hash !== null) {
            self::db()->prepare('DELETE FROM sessions WHERE token_hash = ?')->execute([$hash]);
        }
        self::setCookie('', time() - 3600);
        self::json(['ok' => true]);
    }

    /** @return array<string, mixed> */
    private static function agentRow(array $r): array
    {
        $online = (int) $r['online'] === 1 && (int) $r['last_seen'] > time() - self::ONLINE_SECONDS;
        return [
            'id' => $r['id'], 'host' => $r['host'], 'cwd' => $r['cwd'], 'provider' => $r['provider'],
            'model' => $r['model'], 'started_at' => (int) $r['started_at'], 'last_seen' => (int) $r['last_seen'],
            'online' => $online, 'state' => json_decode($r['state'], true) ?: new \stdClass(),
        ];
    }

    private static function agents(): void
    {
        self::requireUser();
        $rows = self::db()->query('SELECT * FROM agents ORDER BY online DESC, last_seen DESC')->fetchAll();
        self::json(['agents' => array_map([self::class, 'agentRow'], $rows)]);
    }

    private static function events(): void
    {
        self::requireUser();
        $id = self::agentId($_GET['agent'] ?? null);
        $after = max(0, (int) ($_GET['after'] ?? 0));
        $wait = ($_GET['wait'] ?? '') === '1';
        $db = self::db();
        $agent = $db->prepare('SELECT * FROM agents WHERE id = ?');
        $load = static function () use ($db, $id, $after): array {
            if ($after === 0) {  // erster Aufruf: nur das Ende des Verlaufs
                $stmt = $db->prepare('SELECT * FROM (SELECT id, created_at, kind, data FROM events
                                      WHERE agent_id = ? ORDER BY id DESC LIMIT 600) ORDER BY id');
                $stmt->execute([$id]);
            } else {
                $stmt = $db->prepare('SELECT id, created_at, kind, data FROM events
                                      WHERE agent_id = ? AND id > ? ORDER BY id LIMIT 1000');
                $stmt->execute([$id, $after]);
            }
            return $stmt->fetchAll();
        };
        $end = microtime(true) + self::POLL_SECONDS;
        do {
            $rows = $load();
            if ($rows || !$wait) {
                break;
            }
            usleep(400_000);
        } while (microtime(true) < $end && !connection_aborted());
        $agent->execute([$id]);
        $row = $agent->fetch();
        if (!$row) {
            throw new HttpError('Instanz unbekannt', 404);
        }
        self::json([
            'agent' => self::agentRow($row),
            'events' => array_map(static fn (array $r) => [
                'id' => (int) $r['id'], 'at' => (int) $r['created_at'], 'kind' => $r['kind'],
                'data' => json_decode($r['data'], true),
            ], $rows),
        ]);
    }

    private static function command(): void
    {
        self::requireUser(true);
        $b = self::body();
        $id = self::agentId($b['agent'] ?? null);
        $kind = is_string($b['kind'] ?? null) ? $b['kind'] : '';
        if (!in_array($kind, self::COMMAND_KINDS, true)) {
            throw new HttpError('Unbekannter Befehl', 400);
        }
        $db = self::db();
        $stmt = $db->prepare('SELECT online, last_seen FROM agents WHERE id = ?');
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        if (!$row) {
            throw new HttpError('Instanz unbekannt', 404);
        }
        if ((int) $row['online'] !== 1 || (int) $row['last_seen'] < time() - self::ONLINE_SECONDS) {
            throw new HttpError('miniCode ist nicht verbunden', 409);
        }
        $data = ['text' => self::text($b['text'] ?? '', 100_000)];
        if ($kind === 'answer') {
            $data['qid'] = self::text($b['qid'] ?? '', 64);
        }
        if ($kind === 'prompt' && trim($data['text']) === '') {
            throw new HttpError('Leere Anweisung', 400);
        }
        $db->prepare('INSERT INTO commands (agent_id, created_at, kind, data) VALUES (?, ?, ?, ?)')
            ->execute([$id, time(), $kind, json_encode($data, JSON_UNESCAPED_UNICODE)]);
        self::json(['ok' => true, 'id' => (int) $db->lastInsertId()]);
    }
}
