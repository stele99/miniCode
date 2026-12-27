<?php
declare(strict_types=1);

use PHPUnit\Framework\TestCase;

/** Relay über HTTP: startet den PHP-Entwicklungsserver mit eigener Datenbank. */
final class RelayTest extends TestCase
{
    private const URL = 'http://127.0.0.1:8124';
    private static mixed $server;
    private static string $dir;
    private static PDO $db;
    private string $agent;

    public static function setUpBeforeClass(): void
    {
        self::$dir = sys_get_temp_dir() . '/mc-test-' . bin2hex(random_bytes(6));
        mkdir(self::$dir);
        $env = ['APP_DATA_DIR' => self::$dir, 'APP_URL' => self::URL, 'ADMIN_EMAILS' => '', 'PUSH_LOG' => self::$dir . '/push.log',
            'PATH' => (string) getenv('PATH')];
        $root = dirname(__DIR__);
        self::$server = proc_open([PHP_BINARY, '-S', '127.0.0.1:8124', '-t', $root . '/public', $root . '/public/index.php'],
            [1 => ['file', '/dev/null', 'w'], 2 => ['file', self::$dir . '/server.log', 'w']], $pipes, $root, $env);
        for ($i = 0; $i < 50 && @file_get_contents(self::URL . '/') === false; $i++) {
            usleep(100_000);
        }
        self::$db = new PDO('sqlite:' . self::$dir . '/database.sqlite', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        self::$db->exec('PRAGMA busy_timeout = 5000');
        $now = time();
        foreach ([1 => 'a', 2 => 'b'] as $id => $c) {
            self::$db->exec("INSERT INTO users (id, google_sub, email, status, created_at) VALUES ($id, 's$id', 'u$id@example.com', 'active', $now)");
            self::$db->prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)')->execute([hash('sha256', str_repeat($c, 64)), $id, $now, $now + 9999, '']);
            self::$db->prepare('INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?)')->execute([$id, $id, 'pc', hash('sha256', str_repeat($c, 63) . '0'), $now, $now]);
        }
    }

    public static function tearDownAfterClass(): void
    {
        proc_terminate(self::$server);
        exec('rm -rf ' . escapeshellarg(self::$dir));
    }

    protected function setUp(): void
    {
        @unlink(self::$dir . '/push.log');
        self::$db->exec('DELETE FROM push_subs');
        self::$db->exec('DELETE FROM hits');
        $this->agent = bin2hex(random_bytes(16));
        $this->hello(100);
    }

    /** @return array{0: int, 1: array<string, mixed>} */
    private function call(string $method, string $path, ?array $body, array $headers): array
    {
        $ch = curl_init(self::URL . '/api' . $path);
        curl_setopt_array($ch, [CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER => ['Content-Type: application/json', ...$headers]]);
        if ($body !== null) {
            curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body));
        }
        $raw = (string) curl_exec($ch);
        return [(int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE), json_decode($raw, true) ?? []];
    }

    private function web(string $method, string $path, ?array $body = null, string $user = 'a'): array
    {
        return $this->call($method, $path, $body, ['Cookie: mc_session=' . str_repeat($user, 64), 'X-Requested-With: minicode-remote']);
    }

    private function cli(string $method, string $path, ?array $body = null, string $user = 'a'): array
    {
        return $this->call($method, $path, $body, ['Authorization: Bearer ' . str_repeat($user, 63) . '0']);
    }

    private function hello(int $pid): array
    {
        return $this->cli('POST', '/agent/hello', ['id' => $this->agent, 'host' => 'pc', 'cwd' => '/p/shop', 'pid' => $pid])[1];
    }

    private function event(string $kind, array $data): void
    {
        self::assertSame(200, $this->cli('POST', '/agent/events', ['id' => $this->agent, 'events' => [['kind' => $kind, 'data' => $data]]])[0]);
    }

    private function poll(int $after = 0): array
    {
        return $this->cli('GET', "/agent/poll?id={$this->agent}&after=$after")[1]['commands'];
    }

    private function prompt(string $text): int
    {
        [$status, $res] = $this->web('POST', '/command', ['agent' => $this->agent, 'kind' => 'prompt', 'text' => $text]);
        self::assertSame(200, $status);
        return $res['id'];
    }

    private function subscribe(string $endpoint = 'https://fcm.googleapis.com/fcm/send/x', string $user = 'a'): int
    {
        return $this->web('POST', '/push/subscribe', ['endpoint' => $endpoint . $user,
            'keys' => ['p256dh' => str_repeat('A', 87), 'auth' => str_repeat('B', 22)]], $user)[0];
    }

    /** Verschickte Nachrichten, nachdem alles Wartende fällig gemacht wurde. */
    private function pushed(): array
    {
        self::$db->exec('UPDATE push_queue SET due_at = 0');
        $this->poll();
        $lines = @file(self::$dir . '/push.log', FILE_IGNORE_NEW_LINES) ?: [];
        return array_map(static fn (string $l): array => json_decode($l, true), $lines);
    }

    private function notices(): string
    {
        $rows = $this->web('GET', "/events?agent={$this->agent}&after=0")[1]['events'];
        return implode("\n", array_map(static fn (array $e): string => $e['kind'] === 'notice' ? $e['data']['text'] : '', $rows));
    }

    public function testBefehlKommtAn(): void
    {
        $id = $this->prompt('Tests laufen lassen');
        self::assertSame([$id], array_column($this->poll(), 'id'));
    }

    public function testNachAbsturzLaeuftKeinAlterAuftragLos(): void
    {
        $this->prompt('alter Auftrag');
        $after = $this->hello(200)['after'];   // anderer Prozess
        self::assertSame([], $this->poll($after));
        self::assertStringContainsString('alter Auftrag', $this->notices());
    }

    public function testSelbstUpdateBehaeltWartendes(): void
    {
        $id = $this->prompt('gleich danach');
        self::assertSame([$id], array_column($this->poll($this->hello(100)['after']), 'id'));   // Prozessnummer bleibt
    }

    public function testBefehlVerfaelltNachLangerUnterbrechung(): void
    {
        $id = $this->prompt('zu spät');
        self::$db->exec('UPDATE commands SET created_at = created_at - 400 WHERE id = ' . $id);
        self::assertSame([], $this->poll());
        self::assertStringContainsString('zu spät', $this->notices());
    }

    public function testZuruecknehmenBrauchtEineNummer(): void
    {
        $send = fn (string $text): int => $this->web('POST', '/command', ['agent' => $this->agent, 'kind' => 'unqueue', 'text' => $text])[0];
        self::assertSame(400, $send('alles'));
        self::assertSame(200, $send('12'));
    }

    public function testBildmodellGiltJeAnweisung(): void
    {
        $id = str_repeat('e', 31) . random_int(0, 9);
        self::$db->prepare('INSERT OR IGNORE INTO uploads VALUES (?, 1, ?, ?, ?, 1, 1, 1, ?)')->execute([$id, 'a.png', 'image.png', 'image/png', time()]);
        $send = fn (mixed $edit, string $text = 'Himmel rot'): int => $this->web('POST', '/command',
            ['agent' => $this->agent, 'kind' => 'prompt', 'text' => $text, 'images' => [$id], 'edit' => $edit])[0];
        self::assertSame(200, $send(['model' => 'qwen-image-3-edit']));
        self::assertSame(200, $send(['model' => ''], ''));   // nur Bild, Frage ans Chat-Modell
        self::assertSame(400, $send(['model' => 'qwen; rm']));
        self::assertSame(400, $send(['model' => 'qwen'], ''));
        self::assertSame(['qwen-image-3-edit', ''], array_map(static fn (array $c): string => $c['data']['edit']['model'], $this->poll()));
    }

    public function testRuhenderChatGehtNichtWennNochEtwasWartet(): void
    {
        $id = $this->prompt('gerade noch');
        $leave = fn (): bool => $this->cli('POST', '/agent/bye', ['id' => $this->agent, 'idle' => true])[1]['ok'];
        self::assertFalse($leave());
        self::assertSame([$id], array_column($this->poll(), 'id'));   // weiterhin verbunden
        self::assertTrue($leave());
        self::assertSame(409, $this->web('POST', '/command', ['agent' => $this->agent, 'kind' => 'prompt', 'text' => 'x'])[0]);
    }

    public function testChatOeffnenUndAntwortHolen(): void
    {
        $req = str_repeat('d', 32);
        $open = fn (array $more): int => $this->web('POST', '/command', ['agent' => $this->agent, 'kind' => 'open', 'req' => $req, ...$more])[0];
        self::assertSame(400, $open(['text' => '../x']));
        self::assertSame(200, $open(['text' => '', 'folder' => 'api', 'temp' => false]));
        self::assertSame('api', $this->poll()[0]['data']['folder']);
        $reply = fn (string $user = 'a'): array => $this->web('GET', "/reply?agent={$this->agent}&req=$req", null, $user);
        self::assertNull($reply()[1]['reply']);
        $this->event('opened', ['req' => $req, 'id' => $this->agent]);
        self::assertSame($this->agent, $reply()[1]['reply']['id']);
        self::assertSame(404, $reply('b')[0]);
    }

    public function testListeOhneGrosseAngaben(): void
    {
        $this->event('state', ['name' => 'shop', 'commands' => [['name' => '/model']], 'busy' => true]);
        $row = array_values(array_filter($this->web('GET', '/agents')[1]['agents'], fn (array $a): bool => $a['id'] === $this->agent))[0];
        self::assertSame(['name' => 'shop', 'busy' => true], $row['state']);
        self::assertArrayHasKey('commands', $this->web('GET', "/events?agent={$this->agent}&after=0")[1]['agent']['state']);
    }

    public function testFremdeInstanzBleibtVerschlossen(): void
    {
        self::assertSame(404, $this->web('POST', '/command', ['agent' => $this->agent, 'kind' => 'prompt', 'text' => 'x'], 'b')[0]);
        self::assertSame(404, $this->web('GET', "/events?agent={$this->agent}&after=0", null, 'b')[0]);
    }

    public function testRueckfrageMeldetSichEinmalUndOhneBefehlstext(): void
    {
        self::assertSame(200, $this->subscribe());
        $this->event('state', ['name' => 'webshop', 'busy' => true]);
        $q = ['qid' => 'q1', 'type' => 'critical', 'title' => 'bash', 'command' => 'rm -rf geheim'];
        $this->event('question', $q);
        $sent = $this->pushed();
        self::assertCount(1, $sent);
        self::assertSame(['webshop', $this->agent], [$sent[0]['title'], $sent[0]['agent']]);
        self::assertStringNotContainsString('geheim', json_encode($sent));
        $this->event('question', $q);   // dieselbe Frage neu gezeigt
        self::assertCount(1, $this->pushed());
    }

    public function testBeantworteteRueckfrageMeldetSichNicht(): void
    {
        $this->subscribe();
        $this->event('question', ['qid' => 'q2', 'type' => 'confirm']);
        $this->event('answered', ['qid' => 'q2']);
        self::assertSame([], $this->pushed());
    }

    public function testWerZusiehtBekommtNichtsBisErGeht(): void
    {
        $this->subscribe();
        $this->web('GET', "/events?agent={$this->agent}&after=0&wait=1");
        $this->event('question', ['qid' => 'q3', 'type' => 'confirm']);
        self::assertSame([], $this->pushed());
        self::assertSame(200, $this->web('POST', '/away', [])[0]);
        self::assertCount(1, $this->pushed());
    }

    public function testFertigNurNachLaengerenZuegen(): void
    {
        $this->subscribe();
        $this->event('done', ['secs' => 5, 'ok' => true]);
        self::assertSame([], $this->pushed());
        $this->event('done', ['secs' => 90, 'ok' => true]);
        self::assertSame('Fertig.', $this->pushed()[0]['body']);
    }

    public function testNachrichtenGehenNurAnDenBesitzer(): void
    {
        $this->subscribe(user: 'b');
        $this->event('question', ['qid' => 'q4', 'type' => 'confirm']);
        self::assertSame([], $this->pushed());
    }

    public function testNurEchtePushDienste(): void
    {
        foreach (['https://example.com/', 'http://fcm.googleapis.com/', 'https://fcm.googleapis.com.example.com/',
            'https://127.0.0.1/', 'https://fcm.googleapis.com:8443/'] as $bad) {
            self::assertSame(400, $this->subscribe($bad), $bad);
        }
        self::assertSame(200, $this->subscribe('https://web.push.apple.com/'));
        self::assertSame(200, $this->subscribe('https://updates.push.services.mozilla.com/wpush/'));
    }

    public function testSchluesselBleibtGleich(): void
    {
        $key = $this->web('GET', '/push/key')[1]['key'];
        self::assertSame(87, strlen($key));
        self::assertSame($key, $this->web('GET', '/push/key')[1]['key']);
    }
}
