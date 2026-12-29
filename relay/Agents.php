<?php
declare(strict_types=1);

namespace MiniCode\Relay;

use Throwable;

/**
 * miniCode-Instanzen: Verknüpfen von Geräten, Ausgaben (events) und Befehle (commands).
 *
 * Ein Gerät ist eine verknüpfte miniCode-Installation mit eigenem Token; jeder gestartete
 * miniCode-Prozess meldet sich darüber als Instanz (agent) an. Nutzer sehen nur Instanzen ihrer
 * eigenen Geräte.
 */
final class Agents
{
    public const KEEP_DAYS = 7;            // getrennte Instanzen werden danach gelöscht
    private const AGENT_KINDS = ['out', 'prompt', 'question', 'answered', 'state', 'notice', 'activity', 'switched', 'image', 'video', 'files', 'file', 'download', 'deleted', 'uploaded', 'clear', 'done', 'restored', 'step', 'result', 'models', 'opened', 'renamed', 'closed'];
    private const COMMAND_KINDS = ['prompt', 'answer', 'interrupt', 'image', 'files', 'file', 'download', 'delete', 'upload', 'restore', 'unqueue', 'favorite', 'models', 'open', 'rename', 'close'];
    // Wie lange eine Abfrage auf Neues wartet. Jede wartende Abfrage belegt einen PHP-Thread; hat der
    // Container nur wenige (FrankenPHP: 2 je CPU), stehen alle anderen Anfragen sonst Sekunden an.
    // Standard 0: sofort antworten, die Clients fragen nach retryMs() wieder. Mit genug Threads
    // (FRANKENPHP_CONFIG=num_threads …) kann RELAY_WAIT_SECONDS z.B. 20 sein (Long-Polling).
    // Abstand der Abfragen: bei einem Nutzer RELAY_RETRY_MIN_MS (0,4 s), je weiterem Nutzer mit
    // verbundener miniCode-Instanz länger, höchstens RELAY_RETRY_MAX_MS (2 s). So bleibt es für einen
    // schnell und die Last wächst bei vielen nicht mit.
    private const RETRY_MIN_MS = 400;
    private const RETRY_MAX_MS = 2000;
    private const RETRY_STEP_MS = 500;
    private static ?int $retry = null;

    private static function retryMs(): int
    {
        if (self::$retry !== null) {
            return self::$retry;
        }
        $min = max(100, (int) (Relay::env('RELAY_RETRY_MIN_MS', '') ?: self::RETRY_MIN_MS));
        $max = max($min, (int) (Relay::env('RELAY_RETRY_MAX_MS', '') ?: self::RETRY_MAX_MS));
        try {
            $users = (int) (Relay::one('SELECT COUNT(DISTINCT user_id) AS n FROM agents WHERE online = 1 AND last_seen > ?',
                [time() - self::ONLINE_SECONDS])['n'] ?? 0);
        } catch (\Throwable) {
            $users = 1;
        }
        return self::$retry = min($max, $min + self::RETRY_STEP_MS * max(0, $users - 1));
    }

    private static ?bool $jsonPatch = null;

    /** Kann die SQLite des Servers json_patch (JSON1)? Sonst wird der Zustand überschrieben. */
    private static function jsonPatch(\PDO $db): bool
    {
        if (self::$jsonPatch === null) {
            try {
                self::$jsonPatch = $db->query("SELECT json_patch('{}', '{}')")->fetchColumn() === '{}';
            } catch (\Throwable) {
                self::$jsonPatch = false;
            }
        }
        return self::$jsonPatch;
    }

    private static function waitSeconds(): float
    {
        return max(0.0, min(25.0, (float) (Relay::env('RELAY_WAIT_SECONDS', '0') ?: 0)));
    }
    private const ONLINE_SECONDS = 60;     // ohne Lebenszeichen gilt eine Instanz als getrennt
    private const COMMAND_SECONDS = 300;   // so lange wartet ein Befehl auf eine unterbrochene Verbindung
    private const KEEP_EVENTS = 20000;     // Ereignisse je Instanz, ältere fallen weg
    private const OLDER_LIMIT = 300;       // so viele Ereignisse liefert "älter laden" je Seite
    private const MAX_AGENTS_PER_DEVICE = 60;   // jede Session zählt, auch ruhende
    private const MAX_POLLS_PER_DEVICE = 8;
    private const MAX_EVENT_POLLS_PER_USER = 2;
    private const PAIR_SECONDS = 600;      // so lange gilt ein Verknüpfungscode
    private const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

    // ------------------------------------------------------------------ Geräte-Token (miniCode)

    /** @return array<string, mixed> das Gerät zum Bearer-Token */
    private static function device(): array
    {
        $auth = (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '');
        $token = str_starts_with($auth, 'Bearer ') ? substr($auth, 7) : '';
        $device = preg_match('/^[a-f0-9]{64}$/', $token)
            ? Relay::one("SELECT d.* FROM devices d JOIN users u ON u.id = d.user_id
                          WHERE d.token_hash = ? AND u.status != 'blocked'", [Relay::hash($token)])
            : null;
        if ($device === null) {
            throw new HttpError('Gerät nicht verknüpft', 401);
        }
        if ((int) ($device['last_used'] ?? 0) < time() - 300) {
            Relay::exec('UPDATE devices SET last_used = ? WHERE id = ?', [time(), $device['id']]);
        }
        return $device;
    }

    private static function agentId(mixed $id): string
    {
        $id = is_string($id) ? $id : '';
        if (!preg_match('/^[a-f0-9]{32}$/', $id)) {
            throw new HttpError('Ungültige Instanz-id', 400);
        }
        return $id;
    }

    /** Instanz des Geräts, sonst 404 (auch bei fremden ids). */
    private static function ownAgent(array $device, string $id): array
    {
        return Relay::one('SELECT * FROM agents WHERE id = ? AND device_id = ?', [$id, $device['id']])
            ?? throw new HttpError('Instanz unbekannt', 404);
    }

    /**
     * Nicht abgeholte Befehle, die älter sind als $before, verfallen: Ein Auftrag soll nicht Stunden nach
     * einem Absturz loslaufen. Der Verlauf nennt die Anweisungen, damit nichts still verschwindet.
     */
    private static function expireCommands(string $id, int $before): void
    {
        $rows = Relay::all('SELECT id, kind, data FROM commands WHERE agent_id = ? AND delivered_at IS NULL AND created_at < ? ORDER BY id',
            [$id, $before]);
        foreach ($rows as $r) {
            if (Relay::exec('UPDATE commands SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL', [time(), $r['id']]) !== 1
                || $r['kind'] !== 'prompt') {
                continue;
            }
            $text = Relay::text(json_decode((string) $r['data'], true)['text'] ?? '', 300);
            Relay::exec('INSERT INTO events (agent_id, created_at, kind, data) VALUES (?, ?, ?, ?)', [$id, time(), 'notice',
                json_encode(['text' => 'Nicht zugestellt, miniCode war nicht erreichbar: „' . $text . '“', 'cmd' => (int) $r['id']],
                    JSON_UNESCAPED_UNICODE)]);
        }
    }

    /** Lebenszeichen; eine abgemeldete Instanz (bye) bleibt abgemeldet, auch wenn ein Poll noch läuft. */
    private static function touch(string $id): void
    {
        // bei schnellem Nachfragen nicht jedes Mal schreiben
        Relay::exec('UPDATE agents SET last_seen = ? WHERE id = ? AND online = 1 AND last_seen < ?', [time(), $id, time() - 5]);
    }

    public static function hello(): void
    {
        $device = self::device();
        $b = Relay::body();
        $id = self::agentId($b['id'] ?? null);
        $existing = Relay::one('SELECT device_id, pid FROM agents WHERE id = ?', [$id]);
        if ($existing !== null && (int) $existing['device_id'] !== (int) $device['id']) {
            throw new HttpError('Instanz gehört zu einem anderen Gerät', 403);
        }
        $now = time();
        if ($existing === null) {
            $count = (int) (Relay::one('SELECT COUNT(*) AS n FROM agents WHERE device_id = ?', [$device['id']])['n'] ?? 0);
            if ($count >= self::MAX_AGENTS_PER_DEVICE) {
                $excess = $count - self::MAX_AGENTS_PER_DEVICE + 1;
                Relay::exec(
                    'DELETE FROM agents WHERE id IN (
                         SELECT id FROM agents WHERE device_id = ? AND (online = 0 OR last_seen < ?)
                         ORDER BY last_seen ASC LIMIT ?
                     )',
                    [$device['id'], $now - self::ONLINE_SECONDS, $excess]
                );
                $count = (int) (Relay::one('SELECT COUNT(*) AS n FROM agents WHERE device_id = ?', [$device['id']])['n'] ?? 0);
                if ($count >= self::MAX_AGENTS_PER_DEVICE) {
                    throw new HttpError('Zu viele aktive Instanzen für dieses Gerät', 429);
                }
            }
        }
        Relay::exec('INSERT INTO agents (id, device_id, user_id, host, cwd, pid, provider, model, started_at, last_seen, online)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                     ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, online = 1, pid = excluded.pid,
                         provider = excluded.provider, model = excluded.model',
            [$id, $device['id'], $device['user_id'], Relay::text($b['host'] ?? '', 200), Relay::text($b['cwd'] ?? '', 500),
                is_int($b['pid'] ?? null) ? $b['pid'] : null, Relay::text($b['provider'] ?? '', 100),
                Relay::text($b['model'] ?? '', 200), $now, $now]);
        if (random_int(1, 10) === 1) {
            Relay::cleanup();
        }
        // Anderer Prozess als zuletzt (Absturz, neu gestartet): was noch wartet, galt dem alten. Beim
        // Selbst-Update bleibt die Prozessnummer gleich.
        if ($existing !== null && is_int($b['pid'] ?? null) && (int) $existing['pid'] !== $b['pid']) {
            self::expireCommands($id, $now + 1);
        }
        // Gleiche Instanz nach einem Neustart (Selbst-Update): schon zugestellte Befehle nicht erneut
        $after = Relay::one('SELECT MAX(id) AS id FROM commands WHERE agent_id = ? AND delivered_at IS NOT NULL', [$id]);
        // fresh: der Verlauf ist hier unbekannt, miniCode reicht ihn nach
        Relay::json(['ok' => true, 'after' => (int) ($after['id'] ?? 0), 'fresh' => $existing === null]);
    }

    public static function events(): void
    {
        $device = self::device();
        $b = Relay::body();
        $id = self::agentId($b['id'] ?? null);
        $agent = self::ownAgent($device, $id);
        $events = is_array($b['events'] ?? null) ? array_slice($b['events'], 0, 500) : [];
        $db = Relay::db();
        $now = time();
        $insert = $db->prepare('INSERT INTO events (agent_id, created_at, kind, data) VALUES (?, ?, ?, ?)');
        // Zustand zusammenführen: miniCode schickt z.B. die Befehlsliste nur, wenn sie sich ändert
        $state = $db->prepare(self::jsonPatch($db)
            ? "UPDATE agents SET state = json_patch(COALESCE(NULLIF(state, ''), '{}'), ?) WHERE id = ?"
            : 'UPDATE agents SET state = ? WHERE id = ?');
        $db->exec('BEGIN IMMEDIATE');
        try {
            foreach ($events as $ev) {
                $kind = is_array($ev) ? ($ev['kind'] ?? '') : '';
                $data = is_array($ev) && is_array($ev['data'] ?? null) ? $ev['data'] : [];
                if (!in_array($kind, self::AGENT_KINDS, true)) {
                    continue;
                }
                if (isset($data['text'])) {
                    $data['text'] = Relay::text($data['text'], 200_000);
                }
                $json = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
                if ($json === false || strlen($json) > 500_000) {
                    continue;
                }
                if ($kind === 'clear') {
                    // /clear: bisherigen Verlauf der Session (auch im Web-UI) entfernen; das
                    // clear-Ereignis selbst bleibt als einzige Marke stehen
                    $db->prepare('DELETE FROM events WHERE agent_id = ?')->execute([$id]);
                }
                $insert->execute([$id, $now, $kind, $json]);
                if ($kind === 'state') {
                    $state->execute([$json, $id]);
                }
                Push::onEvent($agent, $kind, $data);
            }
            $db->prepare('UPDATE agents SET last_seen = ? WHERE id = ? AND online = 1')->execute([$now, $id]);
            $db->exec('COMMIT');
        } catch (Throwable $e) {
            $db->exec('ROLLBACK');
            throw $e;
        }
        if (random_int(1, 200) === 1) {
            Uploads::cleanup();  // Bilder nach 10 Tagen, auch wenn niemand Neues hochlädt
        }
        if (random_int(1, 50) === 1) {
            Relay::exec('DELETE FROM events WHERE agent_id = ? AND id <= (
                             SELECT id FROM events WHERE agent_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)',
                [$id, $id, self::KEEP_EVENTS]);
        }
        Relay::json(['ok' => true]);
    }

    public static function poll(): void
    {
        $device = self::device();
        $id = self::agentId($_GET['id'] ?? null);
        $after = max(0, (int) ($_GET['after'] ?? 0));
        self::ownAgent($device, $id);
        self::touch($id);
        self::expireCommands($id, time() - self::COMMAND_SECONDS);
        $db = Relay::db();
        $stmt = $db->prepare('SELECT id, kind, data FROM commands WHERE agent_id = ? AND id > ?
                              AND created_at >= ? ORDER BY id LIMIT 50');
        $waitSecs = self::waitSeconds();
        $agentSlot = null;
        $deviceSlot = null;
        if ($waitSecs > 0.0) {
            $agentSlot = Relay::acquireSlot('agent-poll:' . $id, 1);
            $deviceSlot = $agentSlot !== null ? Relay::acquireSlot('device-poll:' . $device['id'], self::MAX_POLLS_PER_DEVICE) : null;
            if ($agentSlot === null || $deviceSlot === null) {
                Relay::releaseSlot($deviceSlot);
                Relay::releaseSlot($agentSlot);
                $agentSlot = $deviceSlot = null;
                $waitSecs = 0.0;  // Worker nicht blockieren, Client pollt nach retryMs() erneut
            }
        }
        try {
            $end = microtime(true) + $waitSecs;
            $touched = time();
            do {
                $stmt->execute([$id, $after, time() - self::COMMAND_SECONDS]);
                $rows = $stmt->fetchAll();
                if ($rows) {
                    $ids = array_column($rows, 'id');
                    $marks = implode(',', array_fill(0, count($ids), '?'));
                    $db->prepare("UPDATE commands SET delivered_at = ? WHERE id IN ($marks)")->execute([time(), ...$ids]);
                    Relay::json(['commands' => array_map(static fn (array $r) => [
                        'id' => (int) $r['id'], 'kind' => $r['kind'], 'data' => json_decode($r['data'], true),
                    ], $rows)]);
                    return;
                }
                if (microtime(true) >= $end) {
                    break;
                }
                if (time() - $touched >= 10) {
                    self::touch($id);
                    $touched = time();
                }
                usleep(150_000);
            } while (microtime(true) < $end && !connection_aborted());
            self::touch($id);
            Relay::json(['commands' => [], 'retry' => $waitSecs > 0.0 ? 0 : self::retryMs()]);
            Push::dispatch((int) $device['user_id']);
        } finally {
            Relay::releaseSlot($deviceSlot);
            Relay::releaseSlot($agentSlot);
        }
    }

    /** GET /api/agent/upload?id=…: Bild eines Prompts (nur Bilder des Nutzers, dem das Gerät gehört). */
    public static function upload(): void
    {
        Uploads::fetch(self::device());
    }

    public static function uploadImage(): void
    {
        Uploads::fromAgent(self::device());
    }

    public static function uploadFile(): void
    {
        Uploads::fromAgentFile(self::device());
    }

    public static function uploadVideo(): void
    {
        Uploads::fromAgentVideo(self::device());
    }

    public static function bye(): void
    {
        $device = self::device();
        $b = Relay::body();
        $id = self::agentId($b['id'] ?? null);
        // idle: ein ruhender Chat will gehen, aber nicht, wenn gerade noch etwas für ihn eingetroffen ist
        $idle = ($b['idle'] ?? false) === true;
        $n = Relay::exec('UPDATE agents SET online = 0, last_seen = ? WHERE id = ? AND device_id = ?'
            . ($idle ? " AND NOT EXISTS (SELECT 1 FROM commands c WHERE c.agent_id = agents.id AND c.delivered_at IS NULL)" : ''),
            [time(), $id, $device['id']]);
        Relay::json(['ok' => $n === 1]);
    }

    // ------------------------------------------------------------------ Verknüpfen

    private static function normalizeCode(string $code): string
    {
        return preg_replace('/[^A-Z0-9]/', '', strtoupper($code)) ?? '';
    }

    /** POST /pair/start (ohne Anmeldung): miniCode holt einen Code und ein Abfrage-Geheimnis. */
    public static function pairStart(): void
    {
        Relay::limit('pair:' . Relay::clientIp(), 20, 3600, 'Zu viele Verknüpfungsversuche, bitte später erneut.');
        $open = (int) (Relay::one('SELECT COUNT(*) AS n FROM pairings WHERE expires_at > ?', [time()])['n'] ?? 0);
        if ($open >= 200) {
            throw new HttpError('Zu viele offene Verknüpfungen, bitte später erneut.', 429);
        }
        $code = '';
        for ($i = 0; $i < 8; $i++) {
            $code .= self::CODE_CHARS[random_int(0, strlen(self::CODE_CHARS) - 1)];
        }
        $poll = Relay::secret(32);
        $name = Relay::text(Relay::body()['name'] ?? '', 100);
        Relay::exec('INSERT INTO pairings (code_hash, poll_hash, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
            [Relay::hash($code), Relay::hash($poll), $name, time(), time() + self::PAIR_SECONDS]);
        $shown = substr($code, 0, 4) . '-' . substr($code, 4);
        Relay::json([
            'code' => $shown, 'poll' => $poll, 'expires_in' => self::PAIR_SECONDS,
            'url' => Relay::baseUrl() . '/#pair=' . $shown,
        ]);
    }

    /** POST /pair/poll (ohne Anmeldung): Sobald bestätigt, bekommt miniCode einmalig sein Geräte-Token. */
    public static function pairPoll(): void
    {
        $poll = Relay::text(Relay::body()['poll'] ?? '', 100);
        $row = preg_match('/^[a-f0-9]{64}$/', $poll)
            ? Relay::one('SELECT * FROM pairings WHERE poll_hash = ?', [Relay::hash($poll)])
            : null;
        if ($row === null || (int) $row['expires_at'] < time()) {
            Relay::json(['status' => 'expired']);
            return;
        }
        if ($row['user_id'] === null) {
            Relay::json(['status' => 'pending']);
            return;
        }
        $token = Relay::secret(32);
        $db = Relay::db();
        $db->exec('BEGIN IMMEDIATE');
        try {
            if (Relay::exec('DELETE FROM pairings WHERE id = ?', [$row['id']]) !== 1) {
                $db->exec('ROLLBACK');
                Relay::json(['status' => 'expired']);
                return;
            }
            Relay::exec('INSERT INTO devices (user_id, name, token_hash, created_at, last_used) VALUES (?, ?, ?, ?, ?)',
                [$row['user_id'], $row['name'], Relay::hash($token), time(), time()]);
            $db->exec('COMMIT');
        } catch (Throwable $e) {
            $db->exec('ROLLBACK');
            throw $e;
        }
        $email = Relay::one('SELECT email FROM users WHERE id = ?', [$row['user_id']])['email'] ?? '';
        Relay::json(['status' => 'linked', 'token' => $token, 'user' => $email]);
    }

    /** POST /pair/claim: Der angemeldete Nutzer bestätigt den Code aus dem Terminal. */
    public static function pairClaim(): void
    {
        $user = Auth::require(true);
        $key = 'claim:' . $user['id'];
        Relay::limit($key, 10, 900, 'Zu viele falsche Codes, bitte 15 Minuten warten.', false);
        $code = self::normalizeCode(Relay::text(Relay::body()['code'] ?? '', 20));
        $row = strlen($code) === 8
            ? Relay::one('SELECT * FROM pairings WHERE code_hash = ? AND expires_at > ? AND user_id IS NULL',
                [Relay::hash($code), time()])
            : null;
        if ($row === null) {
            Relay::hit($key);
            throw new HttpError('Code unbekannt oder abgelaufen', 404);
        }
        $claimed = Relay::exec('UPDATE pairings SET user_id = ? WHERE id = ? AND user_id IS NULL', [$user['id'], $row['id']]);
        if ($claimed !== 1) {  // zwei gleichzeitige Claims: nur einer bekommt den Code
            throw new HttpError('Code wurde gerade verwendet', 409);
        }
        Relay::json(['ok' => true, 'name' => $row['name']]);
    }

    // ------------------------------------------------------------------ Oberfläche

    /** @return array<string, mixed> */
    private static function row(array $r, bool $full = true): array
    {
        $state = json_decode($r['state'], true) ?: [];
        if (!$full) {  // Befehle, Modell- und Sessionlisten sind groß und ändern sich selten
            unset($state['commands'], $state['image'], $state['video']);
            if ((int) $r['online'] !== 1) {
                unset($state['sessions']);
            }
        }
        $online = (int) $r['online'] === 1 && (int) $r['last_seen'] > time() - self::ONLINE_SECONDS;
        return [
            'id' => $r['id'], 'host' => $r['host'], 'cwd' => $r['cwd'], 'provider' => $r['provider'],
            'model' => $r['model'], 'device' => $r['device_name'] ?? '', 'started_at' => (int) $r['started_at'],
            'last_seen' => (int) $r['last_seen'], 'online' => $online,
            'state' => $state ?: new \stdClass(),
        ];
    }

    /** Instanz des angemeldeten Nutzers, sonst 404. @return array<string, mixed> */
    private static function userAgent(array $user, string $id): array
    {
        $row = Relay::one('SELECT a.*, d.name AS device_name FROM agents a JOIN devices d ON d.id = a.device_id
                           WHERE a.id = ? AND a.user_id = ?', [$id, $user['id']]);
        if ($row === null) {
            throw new HttpError('Instanz unbekannt', 404);
        }
        return $row;
    }

    public static function list(): void
    {
        $user = Auth::require();
        $rows = Relay::all('SELECT a.*, d.name AS device_name FROM agents a JOIN devices d ON d.id = a.device_id
                            WHERE a.user_id = ? ORDER BY a.online DESC, a.last_seen DESC', [$user['id']]);
        Relay::json(['agents' => array_map(static fn (array $r): array => self::row($r, false), $rows)]);
    }

    public static function feed(): void
    {
        $user = Auth::require();
        $id = self::agentId($_GET['agent'] ?? null);
        $after = max(0, (int) ($_GET['after'] ?? 0));
        $before = max(0, (int) ($_GET['before'] ?? 0));
        $wait = ($_GET['wait'] ?? '') === '1' && $before === 0;
        self::userAgent($user, $id);
        if ($before === 0) {  // wird gerade angesehen: keine Benachrichtigung nötig
            Relay::exec('UPDATE agents SET watched_at = ? WHERE id = ? AND watched_at < ?', [time(), $id, time() - 4]);
        }
        $load = static function () use ($id, $after, $before): array {
            if ($before > 0) {  // ältere Ereignisse vor dieser id: "älter laden"
                return Relay::all('SELECT * FROM (SELECT id, created_at, kind, data FROM events
                                   WHERE agent_id = ? AND id < ? ORDER BY id DESC LIMIT ' . self::OLDER_LIMIT . ') ORDER BY id',
                    [$id, $before]);
            }
            if ($after === 0) {  // erster Aufruf: nur das Ende des Verlaufs
                return Relay::all('SELECT * FROM (SELECT id, created_at, kind, data FROM events
                                   WHERE agent_id = ? ORDER BY id DESC LIMIT 600) ORDER BY id', [$id]);
            }
            return Relay::all('SELECT id, created_at, kind, data FROM events
                               WHERE agent_id = ? AND id > ? ORDER BY id LIMIT 1000', [$id, $after]);
        };
        $waitSecs = $wait ? self::waitSeconds() : 0.0;
        $slot = null;
        if ($waitSecs > 0.0) {
            $slot = Relay::acquireSlot('user-events:' . $user['id'], self::MAX_EVENT_POLLS_PER_USER);
            if ($slot === null) {
                $waitSecs = 0.0;  // Worker nicht blockieren, Client pollt nach retryMs() erneut
            }
        }
        try {
            $end = microtime(true) + $waitSecs;
            do {
                $rows = $load();
                if ($rows || $waitSecs <= 0.0 || microtime(true) >= $end) {
                    break;
                }
                usleep(150_000);
            } while (microtime(true) < $end && !connection_aborted());
            $first = $rows ? (int) $rows[0]['id'] : 0;
            // Gibt es ältere Ereignisse als die gelieferten? (für "älter laden" in der Oberfläche)
            $more = ($before > 0 || $after === 0) && $first > 0
                && Relay::one('SELECT 1 AS x FROM events WHERE agent_id = ? AND id < ? LIMIT 1', [$id, $first]) !== null;
            Relay::json([
                'retry' => $rows || $waitSecs > 0.0 ? 0 : self::retryMs(),
                'agent' => self::row(self::userAgent($user, $id), $after === 0 && $before === 0),
                'more' => $more,
                'events' => array_map(static fn (array $r) => [
                    'id' => (int) $r['id'], 'at' => (int) $r['created_at'], 'kind' => $r['kind'],
                    'data' => json_decode($r['data'], true),
                ], $rows),
            ]);
        } finally {
            Relay::releaseSlot($slot);
        }
    }

    /** GET /reply?agent=…&req=…: Antwort auf open, rename oder close, auch von einer nicht angezeigten Instanz. */
    public static function reply(): void
    {
        $user = Auth::require();
        $id = self::agentId($_GET['agent'] ?? null);
        self::userAgent($user, $id);
        $req = is_string($_GET['req'] ?? null) ? $_GET['req'] : '';
        if (!preg_match('/^[a-f0-9]{16,32}$/', $req)) {
            throw new HttpError('Ungültige Anfrage', 400);
        }
        $row = Relay::one("SELECT data FROM events WHERE agent_id = ? AND kind IN ('opened', 'renamed', 'closed')
                             AND data LIKE ? ORDER BY id DESC LIMIT 1", [$id, '%"req":"' . $req . '"%']);
        Relay::json(['reply' => $row === null ? null : json_decode((string) $row['data'], true)]);
    }

    /** Hochgeladene Dateien des Nutzers zu ihren ids. @return list<array{id: string, name: string, size: int}> */
    private static function files(array $user, mixed $list, int $max): array
    {
        $out = [];
        foreach (is_array($list) ? array_slice($list, 0, $max) : [] as $f) {
            $id = is_array($f) && is_string($f['id'] ?? null) ? $f['id'] : '';
            if (!preg_match('/^[a-f0-9]{32}$/', $id)) {
                throw new HttpError('Ungültige Datei', 400);
            }
            $row = Relay::one('SELECT id, name, size FROM uploads WHERE id = ? AND user_id = ?', [$id, $user['id']])
                ?? throw new HttpError('Datei nicht (mehr) vorhanden', 400);
            $out[] = ['id' => (string) $row['id'], 'name' => (string) $row['name'], 'size' => (int) $row['size']];
        }
        return $out;
    }

    /** Oberfläche geht in den Hintergrund: ab jetzt wieder benachrichtigen. */
    public static function away(): void
    {
        $user = Auth::require(true);
        Relay::exec('UPDATE agents SET watched_at = 0 WHERE user_id = ?', [$user['id']]);
        Relay::json(['ok' => true]);
    }

    public static function command(): void
    {
        $user = Auth::require(true);
        Relay::limit('cmd:' . $user['id'], 120, 60, 'Zu viele Befehle, bitte kurz warten.');
        $b = Relay::body();
        $id = self::agentId($b['agent'] ?? null);
        $kind = is_string($b['kind'] ?? null) ? $b['kind'] : '';
        if (!in_array($kind, self::COMMAND_KINDS, true)) {
            throw new HttpError('Unbekannter Befehl', 400);
        }
        $agent = self::userAgent($user, $id);
        if ((int) $agent['online'] !== 1 || (int) $agent['last_seen'] < time() - self::ONLINE_SECONDS) {
            throw new HttpError('miniCode ist nicht verbunden', 409);
        }
        $data = ['text' => Relay::text($b['text'] ?? '', 100_000)];
        if ($kind === 'answer') {
            $data['qid'] = Relay::text($b['qid'] ?? '', 64);
        }
        if ($kind === 'image') {
            // Bilddatei, die im Verlauf genannt wird: miniCode lädt sie hoch und meldet die Bild-id
            $data['text'] = Relay::text($b['text'] ?? '', 1000);
            $req = is_string($b['req'] ?? null) ? $b['req'] : '';
            if (trim($data['text']) === '' || !preg_match('/^[a-f0-9]{16,32}$/', $req)) {
                throw new HttpError('Ungültige Bildanfrage', 400);
            }
            $data['req'] = $req;
        }
        if ($kind === 'files' || $kind === 'file' || $kind === 'download' || $kind === 'delete' || $kind === 'restore' || $kind === 'models' || in_array($kind, ['open', 'rename', 'close'], true)) {
            // Dateibrowser im Web-UI: miniCode antwortet mit "files" (Ordnerliste), "file" (Text),
            // "download" (Datei ans Relay) oder "deleted" (Datei gelöscht)
            $data['text'] = Relay::text($b['text'] ?? '', 1000);
            $req = is_string($b['req'] ?? null) ? $b['req'] : '';
            if ((!in_array($kind, ['files', 'open'], true) && trim($data['text']) === '') || !preg_match('/^[a-f0-9]{16,32}$/', $req)) {
                throw new HttpError('Ungültige Dateianfrage', 400);
            }
            $data['req'] = $req;
        }
        if (in_array($kind, ['open', 'rename', 'close'], true)) {
            // Chats verwalten: text ist die Session (leer = neu anlegen), die Antwort holt GET /reply
            if ($data['text'] !== '' && !preg_match('/^[a-f0-9]{32}$/', $data['text'])) {
                throw new HttpError('Ungültige Session', 400);
            }
            $data += ['folder' => Relay::text($b['folder'] ?? '', 500), 'name' => Relay::text($b['name'] ?? '', 80),
                'temp' => ($b['temp'] ?? false) === true];
        }
        if ($kind === 'unqueue' && !preg_match('/^\d{1,18}$/', $data['text'])) {
            throw new HttpError('Ungültige Anfrage', 400);
        }
        if ($kind === 'favorite' && !preg_match('~^[^\s]{1,200}$~u', $data['text'])) {
            throw new HttpError('Ungültige Anfrage', 400);
        }
        if ($kind === 'upload') {
            // Datei(en) aus dem Web-UI in einen Ordner legen: miniCode lädt sie vom Relay und schreibt sie
            // dorthin; Antwort ist das Ereignis "uploaded"
            $data['text'] = Relay::text($b['text'] ?? '', 1000);
            $req = is_string($b['req'] ?? null) ? $b['req'] : '';
            if (!preg_match('/^[a-f0-9]{16,32}$/', $req)) {
                throw new HttpError('Ungültige Dateianfrage', 400);
            }
            $files = self::files($user, $b['files'] ?? null, 20);
            if (!$files) {
                throw new HttpError('Keine Datei erhalten', 400);
            }
            $data['req'] = $req;
            $data['files'] = $files;
        }
        if ($kind === 'prompt') {
            $images = Uploads::forPrompt($user, $b['images'] ?? null);
            if ($images) {
                $data['images'] = $images;
            }
            $files = self::files($user, $b['files'] ?? null, Uploads::MAX_PER_PROMPT);
            if ($files) {
                $data['files'] = $files;
            }
            if (trim($data['text']) === '' && !$images && !$files) {
                throw new HttpError('Leere Anweisung', 400);
            }
            $edit = $b['edit'] ?? null;
            if ($edit !== null && $images) {
                // Bild bearbeiten: Modell nur für diese Anweisung, leer = Frage ans Chat-Modell
                $model = is_array($edit) && is_string($edit['model'] ?? null) ? trim($edit['model']) : null;
                if ($model === null || !preg_match('~^([A-Za-z0-9][A-Za-z0-9._/-]{0,99})?$~', $model)
                    || ($model !== '' && trim($data['text']) === '')) {
                    throw new HttpError('Ungültige Bildanfrage', 400);
                }
                $data['edit'] = ['model' => $model];
            }
            $video = $b['video'] ?? null;
            if ($video !== null) {
                // Bild zu Video (OpenUncensored, Venice): Startbild, bei Venice optional ein Endbild,
                // Modell (Venice: venice/<id>), Länge und Format
                $model = is_array($video) && is_string($video['model'] ?? null) ? trim($video['model']) : '';
                $seconds = is_array($video) ? ($video['seconds'] ?? null) : null;
                $aspect = is_array($video) ? ($video['aspect'] ?? null) : null;
                if (!preg_match('~^(venice/)?[A-Za-z0-9][A-Za-z0-9._-]{0,79}$~', $model)
                    || !is_int($seconds) || $seconds < 1 || $seconds > 60
                    || !in_array($aspect, ['1:1', '16:9', '9:16'], true)
                    || count($images) < 1 || count($images) > 2 || trim($data['text']) === '') {
                    throw new HttpError('Ungültige Videoanfrage', 400);
                }
                $data['video'] = ['model' => $model, 'seconds' => $seconds, 'aspect' => $aspect];
            }
        }
        Relay::exec('INSERT INTO commands (agent_id, created_at, kind, data) VALUES (?, ?, ?, ?)',
            [$id, time(), $kind, json_encode($data, JSON_UNESCAPED_UNICODE)]);
        Relay::json(['ok' => true, 'id' => (int) Relay::db()->lastInsertId()]);
    }

    public static function devices(): void
    {
        $user = Auth::require();
        $rows = Relay::all('SELECT d.id, d.name, d.created_at, d.last_used,
                                   (SELECT COUNT(*) FROM agents a WHERE a.device_id = d.id AND a.online = 1
                                      AND a.last_seen > ?) AS online
                            FROM devices d WHERE d.user_id = ? ORDER BY d.created_at DESC',
            [time() - self::ONLINE_SECONDS, $user['id']]);
        Relay::json(['devices' => $rows]);
    }

    /** Verknüpfung aufheben: Token ungültig, Instanzen und ihr Verlauf werden gelöscht. */
    public static function removeDevice(): void
    {
        $user = Auth::require(true);
        $n = Relay::exec('DELETE FROM devices WHERE id = ? AND user_id = ?', [(int) (Relay::body()['id'] ?? 0), $user['id']]);
        if ($n !== 1) {
            throw new HttpError('Gerät unbekannt', 404);
        }
        Relay::json(['ok' => true]);
    }
}
