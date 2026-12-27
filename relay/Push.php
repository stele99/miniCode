<?php
declare(strict_types=1);

namespace MiniCode\Relay;

use Minishlink\WebPush\Subscription;
use Minishlink\WebPush\VAPID;
use Minishlink\WebPush\WebPush;
use Throwable;

/**
 * Benachrichtigungen (Web Push): miniCode wartet auf eine Antwort oder ist nach einem längeren Zug fertig.
 *
 * Es gibt keinen Cron: wartende Nachrichten gehen raus, wenn miniCode das nächste Mal nach Befehlen
 * fragt (Agents::poll, mehrmals je Sekunde). Bis dahin ist genug Zeit, eine Rückfrage am Terminal zu
 * beantworten. Wer die Instanz gerade ansieht, bekommt nichts. Der Text eines Befehls steht nie in der
 * Nachricht, sie erscheint auf dem Sperrbildschirm.
 */
final class Push
{
    private const QUESTION_DELAY = 6;    // Sekunden, bevor eine offene Rückfrage gemeldet wird
    private const DONE_DELAY = 2;
    private const DONE_MIN_SECS = 20;    // kürzere Züge meldet niemand
    private const WATCHED_SECS = 12;     // so lange gilt eine Instanz nach der letzten Abfrage als angesehen
    private const MAX_SUBS = 20;         // Geräte je Nutzer
    /** Nur die Push-Dienste der Browser: der Server ruft diese Adressen auf. */
    private const HOSTS = '~^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com'
        . '|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$~';

    /** @return array{publicKey: string, privateKey: string} */
    private static function keys(): array
    {
        $read = static fn (): mixed => json_decode((string) (Relay::one("SELECT value FROM kv WHERE key = 'vapid'")['value'] ?? ''), true);
        $keys = $read();
        if (!is_array($keys)) {
            Relay::exec("INSERT OR IGNORE INTO kv (key, value) VALUES ('vapid', ?)", [json_encode(VAPID::createVapidKeys())]);
            $keys = $read();
        }
        return $keys;
    }

    // ------------------------------------------------------------------ Oberfläche

    public static function key(): void
    {
        Auth::require();
        Relay::json(['key' => self::keys()['publicKey']]);
    }

    public static function subscribe(): void
    {
        $user = Auth::require(true);
        $b = Relay::body();
        $endpoint = is_string($b['endpoint'] ?? null) ? $b['endpoint'] : '';
        $keys = is_array($b['keys'] ?? null) ? $b['keys'] : [];
        $p256dh = is_string($keys['p256dh'] ?? null) ? $keys['p256dh'] : '';
        $auth = is_string($keys['auth'] ?? null) ? $keys['auth'] : '';
        $url = parse_url($endpoint);
        if (strlen($endpoint) > 1000 || !is_array($url) || ($url['scheme'] ?? '') !== 'https' || isset($url['port'])
            || isset($url['user']) || !preg_match(self::HOSTS, strtolower($url['host'] ?? ''))
            || !preg_match('/^[A-Za-z0-9_-]{80,100}=*$/', $p256dh) || !preg_match('/^[A-Za-z0-9_-]{16,40}=*$/', $auth)) {
            throw new HttpError('Dieser Browser liefert keine gültige Push-Adresse', 400);
        }
        Relay::exec('INSERT INTO push_subs (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth',
            [$user['id'], $endpoint, $p256dh, $auth, time()]);
        Relay::exec('DELETE FROM push_subs WHERE user_id = ? AND id NOT IN (
                         SELECT id FROM push_subs WHERE user_id = ? ORDER BY id DESC LIMIT ' . self::MAX_SUBS . ')',
            [$user['id'], $user['id']]);
        Relay::json(['ok' => true]);
    }

    public static function unsubscribe(): void
    {
        $user = Auth::require(true);
        Relay::exec('DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?',
            [$user['id'], Relay::text(Relay::body()['endpoint'] ?? '', 1000)]);
        Relay::json(['ok' => true]);
    }

    public static function test(): void
    {
        $user = Auth::require(true);
        Relay::limit('push-test:' . $user['id'], 10, 600, 'Zu viele Testnachrichten, bitte kurz warten.');
        $sent = self::send((int) $user['id'], 'miniCode', 'Benachrichtigungen kommen an.', '');
        if ($sent === 0) {
            throw new HttpError('Die Testnachricht ließ sich nicht zustellen', 502);
        }
        Relay::json(['ok' => true, 'sent' => $sent]);
    }

    // ------------------------------------------------------------------ Ereignisse von miniCode

    /** Ereignis einer Instanz (in der Transaktion von Agents::events). */
    public static function onEvent(array $agent, string $kind, array $data): void
    {
        $id = $agent['id'];
        if ($kind === 'answered' || $kind === 'clear' || $kind === 'switched') {
            Relay::exec('DELETE FROM push_queue WHERE agent_id = ?', [$id]);
            return;
        }
        if (Relay::one('SELECT 1 FROM push_subs WHERE user_id = ? LIMIT 1', [$agent['user_id']]) === null) {
            return;
        }
        if ($kind === 'question') {
            $qid = Relay::text($data['qid'] ?? '', 64);
            $body = match ($data['type'] ?? '') {
                'critical' => 'Ein kritischer Befehl braucht deine Bestätigung.',
                'confirm' => 'Ein Befehl wartet auf deine Freigabe.',
                default => 'Frage: ' . Relay::text($data['title'] ?? '', 140),
            };
            // dieselbe Frage neu gezeigt (z.B. nach einem Stern): nicht noch einmal melden
            if ($qid !== '' && Relay::one('SELECT 1 FROM agents WHERE id = ? AND pushed_qid = ?', [$id, $qid]) === null) {
                self::enqueue($agent, $qid, $body, self::QUESTION_DELAY);
            }
        } elseif ($kind === 'done' && (int) ($data['secs'] ?? 0) >= self::DONE_MIN_SECS) {
            self::enqueue($agent, '', ($data['ok'] ?? true) ? 'Fertig.' : 'Der Zug endete vorzeitig.', self::DONE_DELAY);
        }
    }

    private static function enqueue(array $agent, string $qid, string $body, int $delay): void
    {
        $state = json_decode((string) $agent['state'], true);
        $name = Relay::text(is_array($state) ? ($state['name'] ?? '') : '', 80) ?: basename((string) $agent['cwd']) ?: 'miniCode';
        Relay::exec('INSERT INTO push_queue (agent_id, user_id, qid, title, body, due_at) VALUES (?, ?, ?, ?, ?, ?)
                     ON CONFLICT(agent_id) DO UPDATE SET qid = excluded.qid, title = excluded.title, body = excluded.body,
                         due_at = excluded.due_at',
            [$agent['id'], $agent['user_id'], $qid, $name, $body, time() + $delay]);
    }

    /** Fällige Nachrichten des Nutzers verschicken (nach der Antwort an miniCode). */
    public static function dispatch(int $userId): void
    {
        $now = time();
        $rows = Relay::all('SELECT q.*, a.watched_at FROM push_queue q JOIN agents a ON a.id = q.agent_id
                            WHERE q.user_id = ? AND q.due_at <= ? LIMIT 10', [$userId, $now]);
        if (!$rows) {
            return;
        }
        if (function_exists('fastcgi_finish_request')) {  // gibt es auch in FrankenPHP: miniCode wartet nicht mit
            fastcgi_finish_request();
        }
        foreach ($rows as $r) {
            if ((int) $r['watched_at'] > $now - self::WATCHED_SECS) {
                // wird gerade angesehen: "fertig" entfällt, eine offene Rückfrage später noch einmal prüfen
                $r['qid'] === ''
                    ? Relay::exec('DELETE FROM push_queue WHERE agent_id = ?', [$r['agent_id']])
                    : Relay::exec('UPDATE push_queue SET due_at = ? WHERE agent_id = ? AND qid = ?', [$now + 5, $r['agent_id'], $r['qid']]);
                continue;
            }
            // nur wer die Zeile löscht, verschickt (mehrere Abfragen gleichzeitig)
            if (Relay::exec('DELETE FROM push_queue WHERE agent_id = ? AND qid = ? AND due_at = ?', [$r['agent_id'], $r['qid'], $r['due_at']]) !== 1) {
                continue;
            }
            if ($r['qid'] !== '') {
                Relay::exec('UPDATE agents SET pushed_qid = ? WHERE id = ?', [$r['qid'], $r['agent_id']]);
            }
            self::send($userId, (string) $r['title'], (string) $r['body'], (string) $r['agent_id']);
        }
    }

    /** @return int Anzahl der Geräte, deren Push-Dienst die Nachricht angenommen hat */
    private static function send(int $userId, string $title, string $body, string $agent): int
    {
        $subs = Relay::all('SELECT * FROM push_subs WHERE user_id = ?', [$userId]);
        $payload = (string) json_encode(['title' => $title, 'body' => $body, 'agent' => $agent], JSON_UNESCAPED_UNICODE);
        $log = Relay::env('PUSH_LOG');
        if ($log !== '') {  // Tests: statt zu verschicken in eine Datei schreiben
            file_put_contents($log, $payload . "\n", FILE_APPEND | LOCK_EX);
            return count($subs);
        }
        if (!$subs) {
            return 0;
        }
        $sent = 0;
        try {
            $url = Relay::baseUrl();   // Apple verlangt mailto: oder https
            $push = @new WebPush(['VAPID' => ['subject' => str_starts_with($url, 'https://') ? $url : 'mailto:admin@example.org'] + self::keys()],
                ['TTL' => 6 * 3600, 'urgency' => 'high'], 8);
            foreach ($subs as $s) {
                $push->queueNotification(Subscription::create(['endpoint' => $s['endpoint'], 'publicKey' => $s['p256dh'],
                    'authToken' => $s['auth'], 'contentEncoding' => 'aes128gcm']), $payload);
            }
            foreach ($push->flush() as $report) {
                if ($report->isSuccess()) {
                    $sent++;
                } elseif ($report->isSubscriptionExpired()) {
                    Relay::exec('DELETE FROM push_subs WHERE endpoint = ?', [$report->getEndpoint()]);
                } else {
                    error_log('miniCode-Relay: Push: ' . substr($report->getReason(), 0, 300));
                }
            }
        } catch (Throwable $e) {
            error_log('miniCode-Relay: Push: ' . $e->getMessage());
        }
        return $sent;
    }
}
