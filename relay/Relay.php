<?php
declare(strict_types=1);

namespace MiniCode\Relay;

use PDO;
use Throwable;

/**
 * Relay für die Fernsteuerung von miniCode: Bootstrap, Datenbank, Routing und Hilfen.
 *
 * miniCode (im LXC zu Hause) verbindet sich nur ausgehend, mit dem Token seines verknüpften Geräts
 * (Agents). Nutzer melden sich im Browser mit Google an; Admins (ADMIN_EMAILS) schalten sie frei
 * (Auth). Jeder Nutzer sieht und steuert nur die Instanzen seiner eigenen Geräte.
 */
final class Relay
{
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

    public static function debug(): bool
    {
        return filter_var(self::env('APP_DEBUG', '0'), FILTER_VALIDATE_BOOL);
    }

    /** Datenverzeichnis: APP_DATA_DIR, sonst /data (Container der Plattform), lokal storage/. */
    public static function dataDir(): string
    {
        $dir = self::env('APP_DATA_DIR');
        if ($dir === '') {
            $dir = is_dir('/data') && is_writable('/data') ? '/data' : self::$root . '/storage';
        }
        return rtrim($dir, '/');
    }

    /** Öffentliche Adresse ohne Slash am Ende (APP_URL, sonst aus der Anfrage). */
    public static function baseUrl(): string
    {
        $url = rtrim(self::env('APP_URL'), '/');
        if ($url !== '') {
            return $url;
        }
        $host = preg_replace('/[^A-Za-z0-9.:\-\[\]]/', '', (string) ($_SERVER['HTTP_HOST'] ?? 'localhost'));
        return (self::https() ? 'https://' : 'http://') . $host;
    }

    // ------------------------------------------------------------------ Datenbank

    public static function db(): PDO
    {
        if (self::$db === null) {
            $path = self::dataDir() . '/database.sqlite';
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

    /** @return list<array<string, mixed>> */
    public static function all(string $sql, array $params = []): array
    {
        $stmt = self::db()->prepare($sql);
        $stmt->execute($params);
        return $stmt->fetchAll();
    }

    /** @return array<string, mixed>|null */
    public static function one(string $sql, array $params = []): ?array
    {
        $stmt = self::db()->prepare($sql);
        $stmt->execute($params);
        $row = $stmt->fetch();
        return $row === false ? null : $row;
    }

    public static function exec(string $sql, array $params = []): int
    {
        $stmt = self::db()->prepare($sql);
        $stmt->execute($params);
        return $stmt->rowCount();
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
        return (int) $pdo->query('SELECT COUNT(*) FROM schema_migrations')->fetchColumn() < count($files);
    }

    // ------------------------------------------------------------------ Routing

    public static function run(): void
    {
        $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
        $method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');

        self::securityHeaders();
        if ($path === '/health') {
            self::health();
            return;
        }
        if (filter_var(self::env('APP_FORCE_HTTPS', '0'), FILTER_VALIDATE_BOOL) && !self::https()) {
            $host = parse_url(self::env('APP_URL'), PHP_URL_HOST) ?: 'localhost';
            header('Location: https://' . $host . ($_SERVER['REQUEST_URI'] ?? '/'), true, 301);
            return;
        }

        try {
            if (self::pendingMigrations()) {
                self::migrate();
            }
            if (str_starts_with($path, '/api/')) {
                header('Cache-Control: no-store');
                self::api($method, substr($path, 4));
                return;
            }
            if ($method !== 'GET' && $method !== 'HEAD') {
                throw new HttpError('Methode nicht erlaubt', 405);
            }
            match ($path) {
                '/' => self::page(),
                '/auth/google' => Auth::start(),
                '/auth/callback' => Auth::callback(),
                default => self::notFound(),
            };
        } catch (HttpError $e) {
            if (str_starts_with($path, '/api/')) {
                self::json(['error' => $e->getMessage()], $e->status);
            } else {
                self::message($e->status, $e->getMessage());
            }
        } catch (Throwable $e) {
            error_log('miniCode-Relay: ' . $e);
            $text = self::debug() ? $e->getMessage() : 'Interner Fehler';
            str_starts_with($path, '/api/') ? self::json(['error' => $text], 500) : self::message(500, $text);
        }
    }

    private static function api(string $method, string $route): void
    {
        match ($method . ' ' . $route) {
            // miniCode (Geräte-Token)
            'POST /agent/hello' => Agents::hello(),
            'POST /agent/events' => Agents::events(),
            'GET /agent/poll' => Agents::poll(),
            'POST /agent/bye' => Agents::bye(),
            'GET /agent/upload' => Agents::upload(),
            'POST /agent/upload' => Agents::uploadImage(),
            'POST /agent/file' => Agents::uploadFile(),
            'POST /agent/video' => Agents::uploadVideo(),
            // Benachrichtigungen
            'GET /push/key' => Push::key(),
            'POST /push/subscribe' => Push::subscribe(),
            'POST /push/unsubscribe' => Push::unsubscribe(),
            'POST /push/test' => Push::test(),
            'POST /away' => Agents::away(),
            // Verknüpfen: miniCode startet und fragt ab, der Nutzer bestätigt den Code
            'POST /pair/start' => Agents::pairStart(),
            'POST /pair/poll' => Agents::pairPoll(),
            'POST /pair/claim' => Agents::pairClaim(),
            // Oberfläche
            'GET /me' => Auth::me(),
            'POST /logout' => Auth::logout(),
            'GET /agents' => Agents::list(),
            'GET /events' => Agents::feed(),
            'POST /command' => Agents::command(),
            'GET /reply' => Agents::reply(),
            'GET /devices' => Agents::devices(),
            'POST /devices/remove' => Agents::removeDevice(),
            'POST /transcribe' => Transcribe::handle(),
            'POST /upload' => Uploads::upload(),
            'POST /upload/file' => Uploads::uploadFile(),
            'GET /upload' => Uploads::view(),
            // Admin
            'GET /admin/users' => Auth::users(),
            'POST /admin/users' => Auth::setStatus(),
            default => throw new HttpError('Nicht gefunden', 404),
        };
    }

    private static function health(): void
    {
        header('Content-Type: text/plain; charset=utf-8');
        header('Cache-Control: no-store');
        try {
            self::db()->query('SELECT 1')->fetchColumn();
            echo "ok\n";
        } catch (Throwable $e) {
            error_log('miniCode-Relay health: Datenbank ' . self::dataDir() . '/database.sqlite nicht nutzbar'
                . ' (APP_DATA_DIR gesetzt und beschreibbar? sonst: app fix-perms): ' . $e);
            http_response_code(503);
            echo "database unavailable\n";
        }
    }

    private static function securityHeaders(): void
    {
        header("Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; "
            . "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; "
            . "frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
        header('X-Content-Type-Options: nosniff');
        header('Referrer-Policy: no-referrer');
        header('X-Frame-Options: DENY');
        // Diktieren braucht das Mikrofon (nur für die eigene Seite)
        header('Permissions-Policy: microphone=(self), camera=(), geolocation=()');
        header('Cross-Origin-Opener-Policy: same-origin');
        header('Cross-Origin-Resource-Policy: same-origin');
        if (self::https()) {  // HSTS nur über HTTPS (nicht im lokalen http-Test)
            header('Strict-Transport-Security: max-age=15552000');
        }
    }

    private static function notFound(): void
    {
        self::message(404, 'Nicht gefunden');
    }

    private static function message(int $status, string $text): void
    {
        http_response_code($status);
        header('Content-Type: text/html; charset=utf-8');
        $t = htmlspecialchars($text, ENT_QUOTES);
        echo "<!doctype html><html lang=\"de\"><head><meta charset=\"utf-8\">"
            . "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
            . "<link rel=\"stylesheet\" href=\"/app.css\"><title>miniCode</title></head>"
            . "<body><main class=\"center\"><div class=\"card\"><h1>miniCode</h1><p>$t</p>"
            . "<a class=\"button\" href=\"/\">Zur Startseite</a></div></main></body></html>";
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
<meta name="theme-color" content="#faf9f5" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#262624" media="(prefers-color-scheme: dark)">
<script src="/boot.js?v=' . $v('boot.js') . '"></script>
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="miniCode">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="application-name" content="miniCode">
<meta name="description" content="Fernsteuerung für deine miniCode-Instanzen">
<title>miniCode</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/app.css?v=' . $v('app.css') . '">
<script src="/markdown.js?v=' . $v('markdown.js') . '" defer></script>
<script src="/app.js?v=' . $v('app.js') . '" defer></script>
</head>
<body>
<main id="login" class="center" hidden>
  <div class="card">
    <h1>miniCode</h1>
    <p class="dim">Fernsteuerung für deine miniCode-Instanzen.</p>
    <a id="google" class="button google" href="/auth/google">Mit Google anmelden</a>
    <p id="login-error" class="error" hidden></p>
  </div>
</main>
<main id="pending" class="center" hidden>
  <div class="card">
    <h1>miniCode</h1>
    <p>Angemeldet als <b id="pending-email"></b>.</p>
    <p id="pending-text" class="dim">Dein Zugang wartet auf die Freigabe durch einen Admin.</p>
    <button id="pending-logout" type="button">Abmelden</button>
  </div>
</main>
<main id="app" hidden>
  <aside id="side" class="side" aria-label="Sessions">
    <div class="side-head">
      <h2>Sessions</h2>
      <button id="side-new" type="button" class="icon" aria-label="Neue Session in einem anderen Ordner" title="Neue Session in einem anderen Ordner"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
      <button id="side-close" type="button" class="icon side-close" aria-label="Sessions schließen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    </div>
    <div class="new-row">
    <button id="new-chat" type="button" class="new-chat"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z"/></svg>Neuer Chat</button>
    <button id="temp-chat" type="button" class="new-chat" title="Temporärer Chat ohne Projektordner. Wird beim Schließen oder nach 10 Tagen gelöscht." hidden><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>Temporär</button>
    </div>
    <form id="new-session" class="new-session" hidden>
      <input id="new-session-path" placeholder="Ordner (. = Startordner)" autocomplete="off" autocapitalize="none" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="new-session-folders">
      <ul id="new-session-folders" class="folder-list" role="listbox" aria-label="Ordner" hidden></ul>
      <input id="new-session-name" placeholder="Name (optional)" autocomplete="off">
      <div class="new-session-buttons">
        <button id="new-session-cancel" type="button">Abbrechen</button>
        <button type="submit" class="ok">Anlegen</button>
      </div>
    </form>
    <input id="session-filter" class="session-filter" type="search" placeholder="Sessions suchen" aria-label="Sessions suchen" autocomplete="off" hidden>
    <ul id="sessions" class="sess-list"></ul>
    <p id="sessions-empty" class="side-empty dim"></p>
    <p id="sessions-root" class="side-foot dim"></p>
  </aside>
  <div id="side-scrim" class="scrim"></div>
  <div class="main-col">
  <header class="top">
    <button id="side-open" type="button" class="icon" aria-label="Sessions" title="Sessions ein-/ausblenden"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15"/></svg><span id="side-dot" class="dot" hidden></span></button>
    <div class="title">
      <label class="agent-pick"><select id="agent" aria-label="miniCode-Instanz"></select><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg></label>
      <button id="info-open" type="button" class="sub" aria-label="Kontext und Details" title="Kontext, Kosten und Details"><span id="badge" class="badge"></span><span id="status" class="status"></span></button>
    </div>
    <button id="files-open" type="button" class="icon" aria-label="Dateien" title="Dateien und Ordner"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 6.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg></button>
    <button id="menu-open" type="button" class="icon" aria-label="Einstellungen" title="Einstellungen"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg><span id="menu-dot" class="dot" hidden></span></button>
    <div id="info" class="info" hidden></div>
  </header>
  <button id="older" type="button" class="older" hidden>↑ Älter laden</button>
  <div id="log" class="log" role="log"></div>
  <div id="empty" class="empty">
    <h2 id="empty-title">Was soll miniCode tun?</h2>
    <p id="empty-note" class="dim" hidden>Temporärer Chat ohne Projektordner. Er verschwindet mit seinen Dateien, wenn du ihn schließt, spätestens nach 10 Tagen ohne Nutzung.</p>
    <div id="empty-ideas" class="ideas"></div>
  </div>
  <section id="welcome" class="welcome" hidden>
    <h2 id="welcome-title">miniCode verbinden</h2>
    <ol>
      <li id="welcome-install">miniCode auf deinem Rechner installieren und im Projektordner starten: <code>minicode</code></li>
      <li id="welcome-setup">Dort <code>/remote setup</code> eingeben. miniCode zeigt einen Code.</li>
      <li id="welcome-start" hidden>miniCode im Projektordner starten: <code>minicode --remote</code></li>
    </ol>
    <button id="welcome-pair" type="button" class="ok">Code eingeben</button>
    <p class="dim small">Sobald miniCode verbunden ist, geht es hier von selbst weiter.</p>
  </section>
  <div class="dock">
    <button id="to-end" type="button" class="to-end" aria-label="Zum Ende" title="Zum Ende" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14m6-6-6 6-6-6"/></svg></button>
    <ul id="queue" class="queue" aria-label="Wartende Anweisungen" hidden></ul>
    <div id="activity" class="activity" hidden></div>
    <section id="question" class="question" hidden></section>
    <div id="slash" class="slash" role="listbox" aria-label="Slash-Befehle" hidden></div>
    <form id="send" class="composer">
      <div id="attachments" class="attachments" hidden></div>
      <div id="media" class="media" hidden>
        <div class="segmented" id="media-mode" role="group" aria-label="Was soll mit dem Bild passieren?">
          <button type="button" data-mode="chat">Fragen</button>
          <button type="button" data-mode="edit">Bearbeiten</button>
          <button type="button" data-mode="video">Video</button>
        </div>
        <select id="image-model" aria-label="Modell"></select>
        <div id="video-opts" class="video-opts" hidden>
          <div id="video-crop" class="video-crop"><img alt="Bildausschnitt für das Video"></div>
          <div class="video-side">
            <div class="segmented" id="video-aspect" role="group" aria-label="Format">
              <button type="button" data-aspect="9:16">9:16</button>
              <button type="button" data-aspect="1:1">1:1</button>
              <button type="button" data-aspect="16:9">16:9</button>
            </div>
            <div class="video-row">
              <label for="video-seconds">Länge</label>
              <input type="range" id="video-seconds" min="0" max="0" step="1" value="0">
              <output id="video-length" for="video-seconds">–</output>
            </div>
          </div>
        </div>
        <p id="media-info" class="media-info" role="status"></p>
      </div>
      <textarea id="text" rows="1" placeholder="Anweisung an miniCode …" enterkeyhint="enter"></textarea>
      <div class="composer-row">
        <button id="attach" type="button" class="icon attach" aria-label="Bilder oder Dateien anhängen" title="Bilder oder Dateien anhängen (auch einfügen oder hierher ziehen)" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 11.5 12 20a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.6a1.8 1.8 0 0 1-2.6-2.6L15 7"/></svg></button>
        <input id="attach-file" type="file" multiple hidden>
        <button id="model-open" type="button" class="model-chip" title="Modell, Denkaufwand und Rückfragen" hidden><span id="model-label"></span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg></button>
        <span class="grow"></span>
        <button id="mic" type="button" class="icon mic" aria-label="Diktieren" hidden></button>
        <button id="stop" type="button" class="round stop" aria-label="Stopp" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg></button>
        <button id="submit" type="submit" class="round send" aria-label="Senden" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button>
      </div>
    </form>
  </div>
  </div>
  <div id="files-scrim" class="scrim"></div>
  <aside id="files" class="fside" aria-label="Dateien">
    <div class="fside-head">
      <h2>Dateien</h2>
      <button id="files-up" type="button" class="icon" aria-label="Übergeordneter Ordner" title="Übergeordneter Ordner"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button>
      <button id="files-upload" type="button" class="icon" aria-label="Dateien hochladen" title="Dateien in diesen Ordner hochladen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4m-4.5 4.5L12 4l4.5 4.5M5 19h14"/></svg></button>
      <input id="files-upload-input" type="file" multiple hidden>
      <button id="files-refresh" type="button" class="icon" aria-label="Neu laden" title="Neu laden"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg></button>
      <button id="files-close" type="button" class="icon" aria-label="Dateien einklappen" title="Dateien einklappen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></button>
    </div>
    <div id="files-path" class="files-path" aria-label="Ordner"></div>
    <ul id="files-list" class="files-list"></ul>
    <p id="files-status" class="files-status dim" role="status"></p>
  </aside>
</main>
<div id="fileview" class="fileview" hidden>
  <div id="fileview-box" class="fileview-box" role="dialog" aria-modal="true" aria-labelledby="fileview-title">
    <div class="fileview-head">
      <b id="fileview-title"></b>
      <span id="fileview-meta" class="fileview-meta dim"></span>
      <button id="fileview-download" type="button" class="icon" aria-label="Herunterladen" title="Herunterladen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-5-5 5 5 5-5M5 19h14"/></svg></button>
      <button id="fileview-close" type="button" class="icon" aria-label="Schließen" title="Schließen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    </div>
    <div id="fileview-body" class="fileview-body"></div>
    <p id="fileview-note" class="fileview-note dim" hidden></p>
  </div>
</div>
<dialog id="dialog" class="dialog" aria-labelledby="dialog-title">
  <form id="dialog-form">
    <h2 id="dialog-title"></h2>
    <p id="dialog-text"></p>
    <input id="dialog-input" autocomplete="off" aria-labelledby="dialog-title">
    <div class="dialog-buttons">
      <button id="dialog-cancel" type="button">Abbrechen</button>
      <button id="dialog-ok" type="submit" class="ok"></button>
    </div>
  </form>
</dialog>
<dialog id="model-dialog" class="dialog sheet" aria-labelledby="model-title">
  <div class="sheet-head">
    <h2 id="model-title">Modell</h2>
    <button id="model-close" type="button" class="icon" aria-label="Schließen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
  </div>
  <input id="model-search" type="search" placeholder="Modell suchen" aria-label="Modell suchen" autocomplete="off" autocapitalize="none" spellcheck="false">
  <ul id="model-list" class="model-list"></ul>
  <div class="effort-row"><span>Denkaufwand</span><div class="segmented" id="effort" role="group" aria-label="Denkaufwand"></div></div>
  <label class="setting"><span>Befehle vorher bestätigen<br><small class="dim">Kritische Befehle fragen immer.</small></span><input id="confirm-on" type="checkbox" class="switch" role="switch"></label>
  <label class="setting"><span>Anbieter<br><small class="dim">Ein Wechsel beginnt ein neues Gespräch.</small></span><select id="provider"></select></label>
</dialog>
<div id="toasts" class="toasts" role="status"></div>
<div id="lightbox" class="lightbox" hidden><img alt=""><p class="lightbox-status" hidden></p></div>
<aside id="menu" class="menu" hidden>
  <div class="drawer">
  <div class="menu-head">
    <div class="me"><span class="avatar" id="avatar"></span><b id="me"></b></div>
    <button id="menu-close" type="button" class="icon" aria-label="Schließen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
  </div>
  <section>
    <h2>Darstellung</h2>
    <div class="setting">
      <span>Schriftgröße</span>
      <div class="stepper">
        <button id="font-down" type="button" aria-label="Kleiner">A−</button>
        <output id="font-value">16</output>
        <button id="font-up" type="button" aria-label="Größer">A+</button>
      </div>
    </div>
    <input id="font-range" type="range" min="12" max="26" step="1" aria-label="Schriftgröße">
    <div class="setting">
      <span>Design</span>
      <div class="segmented" id="theme">
        <button type="button" data-theme="system">System</button>
        <button type="button" data-theme="light">Hell</button>
        <button type="button" data-theme="dark">Dunkel</button>
      </div>
    </div>
  </section>
  <section id="keys-section">
    <h2>Tastatur</h2>
    <dl class="keys">
      <dt><kbd>Enter</kbd></dt><dd>senden, mit <kbd>Shift</kbd> neue Zeile</dd>
      <dt><kbd>↑</kbd></dt><dd>letzte Anweisung zurückholen (leeres Feld)</dd>
      <dt><kbd>/</kbd></dt><dd>Befehle</dd>
      <dt><kbd>Strg</kbd> <kbd>K</kbd></dt><dd>Modell wählen</dd>
      <dt><kbd>Strg</kbd> <kbd>B</kbd></dt><dd>Sessions ein- und ausblenden</dd>
      <dt><kbd>Esc</kbd></dt><dd>Fenster schließen</dd>
    </dl>
  </section>
  <section id="push-section">
    <h2>Benachrichtigungen</h2>
    <p id="push-text" class="dim"></p>
    <div class="row">
      <button id="push-toggle" type="button" class="ok" hidden>Einschalten</button>
      <button id="push-test" type="button" hidden>Testen</button>
    </div>
  </section>
  <section id="install-section" hidden>
    <h2>App</h2>
    <p id="install-text" class="dim">miniCode als App auf dem Startbildschirm: eigenes Fenster, ohne Browserleiste.</p>
    <button id="install" type="button" class="ok" hidden>Als App installieren</button>
  </section>
  <section>
    <h2>Gerät verknüpfen</h2>
    <p class="dim">In miniCode <code>/remote setup</code> ausführen und den angezeigten Code hier eingeben.
      Nur Codes bestätigen, die du gerade selbst im Terminal siehst.</p>
    <form id="pair" class="row">
      <input id="pair-code" placeholder="ABCD-2345" autocomplete="off" autocapitalize="characters" spellcheck="false">
      <button type="submit" class="ok">Verknüpfen</button>
    </form>
    <p id="pair-result" class="dim" hidden></p>
  </section>
  <section>
    <h2>Meine Geräte</h2>
    <ul id="devices" class="list"></ul>
  </section>
  <section id="dictation-section" hidden>
    <h2>Diktieren</h2>
    <label class="row"><input type="radio" name="dictation" value="browser"> Browser (live)</label>
    <label class="row"><input type="radio" name="dictation" value="server"> Server (Aufnahme, genauer)</label>
  </section>
  <section id="admin" hidden>
    <h2>Nutzer</h2>
    <ul id="users" class="list"></ul>
  </section>
  <section>
    <button id="logout" type="button">Abmelden</button>
  </section>
  </div>
</aside>
</body>
</html>
';
    }

    // ------------------------------------------------------------------ Hilfen

    /** @return array<string, mixed> */
    public static function body(): array
    {
        $raw = file_get_contents('php://input', false, null, 0, 3_000_000);
        $data = json_decode($raw === false || $raw === '' ? '{}' : $raw, true);
        if (!is_array($data)) {
            throw new HttpError('Ungültiges JSON', 400);
        }
        return $data;
    }

    public static function json(mixed $data, int $status = 200): void
    {
        http_response_code($status);
        header('Content-Type: application/json; charset=utf-8');
        echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    }

    /** Loopback, private Netze (Docker), Link-Local. */
    private const PRIVATE_NETS = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16',
        '100.64.0.0/10', '::1/128', 'fc00::/7', 'fe80::/10'];

    /** https://www.cloudflare.com/ips/ */
    private const CLOUDFLARE_NETS = [
        '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
        '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
        '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
        '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
        '2a06:98c0::/29', '2c0f:f248::/32',
    ];

    /** Wahr, wenn die Anfrage von einem eigenen Proxy (privates Netz) oder Cloudflare kommt. */
    public static function fromTrustedProxy(): bool
    {
        return self::ipInNets((string) ($_SERVER['REMOTE_ADDR'] ?? ''), [...self::PRIVATE_NETS, ...self::CLOUDFLARE_NETS]);
    }

    private static function ipInNets(string $ip, array $cidrs): bool
    {
        foreach ($cidrs as $cidr) {
            if (self::ipInNet($ip, $cidr)) {
                return true;
            }
        }
        return false;
    }

    private static function ipInNet(string $ip, string $cidr): bool
    {
        [$net, $bits] = explode('/', $cidr, 2);
        $a = @inet_pton($ip);
        $b = @inet_pton($net);
        if ($a === false || $b === false || strlen($a) !== strlen($b)) {
            return false;
        }
        $bits = (int) $bits;
        $bytes = intdiv($bits, 8);
        if (substr($a, 0, $bytes) !== substr($b, 0, $bytes)) {
            return false;
        }
        $rest = $bits % 8;
        if ($rest === 0) {
            return true;
        }
        $mask = (0xff << (8 - $rest)) & 0xff;
        return (ord($a[$bytes]) & $mask) === (ord($b[$bytes]) & $mask);
    }

    public static function https(): bool
    {
        if (($_SERVER['HTTPS'] ?? '') !== '' && ($_SERVER['HTTPS'] ?? '') !== 'off') {
            return true;
        }
        // X-Forwarded-Proto nur vom eigenen Proxy/Cloudflare glauben.
        $proto = strtolower(trim(explode(',', (string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? ''))[0]));
        return $proto === 'https' && self::fromTrustedProxy();
    }

    public static function clientIp(): string
    {
        $ip = (string) ($_SERVER['REMOTE_ADDR'] ?? '');
        if (!self::fromTrustedProxy()) {
            return substr($ip, 0, 64);
        }
        $cf = (string) ($_SERVER['HTTP_CF_CONNECTING_IP'] ?? '');
        if ($cf !== '' && filter_var($cf, FILTER_VALIDATE_IP)) {
            return substr($cf, 0, 64);
        }
        foreach (array_reverse(array_map('trim', explode(',', (string) ($_SERVER['HTTP_X_FORWARDED_FOR'] ?? '')))) as $fwd) {
            if ($fwd !== '' && filter_var($fwd, FILTER_VALIDATE_IP) && !self::ipInNets($fwd, self::PRIVATE_NETS)) {
                return substr($fwd, 0, 64);
            }
        }
        return substr($ip, 0, 64);
    }

    public static function text(mixed $value, int $max): string
    {
        return mb_substr(is_scalar($value) ? (string) $value : '', 0, $max);
    }

    /** Zufälliges Geheimnis (hex) und sein Hash für die Datenbank. */
    public static function secret(int $bytes = 32): string
    {
        return bin2hex(random_bytes($bytes));
    }

    public static function hash(string $secret): string
    {
        return hash('sha256', $secret);
    }

    /**
     * Ratenbegrenzung: höchstens $max Ereignisse je $key in $seconds. Zählt dieses Ereignis mit,
     * wenn $count gesetzt ist.
     */
    public static function limit(string $key, int $max, int $seconds, string $message, bool $count = true): void
    {
        $now = time();
        $row = self::one('SELECT COUNT(*) AS n, MIN(created_at) AS first FROM hits WHERE key = ? AND created_at > ?',
            [$key, $now - $seconds]);
        if ((int) ($row['n'] ?? 0) >= $max) {
            // Wann der älteste Treffer aus dem Fenster fällt: dann geht es wieder
            $wait = max(1, (int) ($row['first'] ?? $now) + $seconds - $now);
            $hint = $wait < 90 ? 'in etwa einer Minute' : 'in etwa ' . (int) ceil($wait / 60) . ' Minuten';
            throw new HttpError(rtrim($message) . ' Wieder möglich ' . $hint . '.', 429);
        }
        if ($count) {
            self::hit($key);
        }
    }

    public static function hit(string $key): void
    {
        self::exec('INSERT INTO hits (key, created_at) VALUES (?, ?)', [$key, time()]);
    }

    /**
     * Begrenzt gleichzeitige langlaufende Anfragen je Schlüssel (Long-Polling, Transkription).
     * Gibt ein Lock-Handle für releaseSlot() zurück oder null, wenn alle $max Slots belegt sind.
     */
    public static function acquireSlot(string $key, int $max): mixed
    {
        $dir = self::dataDir() . '/locks';
        if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) {
            return null;
        }
        $prefix = $dir . '/' . self::hash($key) . '-';
        for ($i = 0; $i < $max; $i++) {
            $fp = @fopen($prefix . $i . '.lock', 'c');
            if ($fp === false) {
                continue;
            }
            if (@flock($fp, LOCK_EX | LOCK_NB)) {
                return $fp;
            }
            @fclose($fp);
        }
        return null;
    }

    public static function releaseSlot(mixed $handle): void
    {
        if (is_resource($handle)) {
            @flock($handle, LOCK_UN);
            @fclose($handle);
        }
    }

    /** Aufräumen, gelegentlich bei Anmeldung und Verknüpfung. */
    public static function cleanup(): void
    {
        $now = time();
        self::exec('DELETE FROM sessions WHERE expires_at < ?', [$now]);
        self::exec('DELETE FROM oauth_states WHERE created_at < ?', [$now - 600]);
        self::exec('DELETE FROM pairings WHERE expires_at < ?', [$now - 600]);
        self::exec('DELETE FROM hits WHERE created_at < ?', [$now - 86400]);
        self::exec('DELETE FROM commands WHERE (delivered_at IS NOT NULL AND delivered_at < ?) OR created_at < ?',
            [$now - 86400, $now - 86400]);
        self::exec('DELETE FROM agents WHERE last_seen < ?', [$now - Agents::KEEP_DAYS * 86400]);
        Uploads::cleanup();
    }
}
