<?php
declare(strict_types=1);

namespace MiniCode\Relay;

/**
 * Anmeldung mit Google (OpenID Connect, Authorization Code mit PKCE) und Freigabe durch Admins.
 *
 * Admins stehen in ADMIN_EMAILS und sind immer freigeschaltet. Alle anderen landen nach der ersten
 * Anmeldung als "pending" in der Nutzerliste, bis ein Admin sie freigibt (oder sperrt).
 * Das id_token kommt direkt vom Token-Endpunkt (TLS), deshalb genügt die Prüfung der Claims.
 */
final class Auth
{
    public const COOKIE = 'mc_session';
    private const OAUTH_COOKIE = 'mc_oauth';
    private const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
    private const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
    private const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

    private static ?array $user = null;
    private static bool $loaded = false;

    private static function clientId(): string
    {
        return Relay::env('GOOGLE_CLIENT_ID');
    }

    private static function configured(): bool
    {
        return self::clientId() !== '' && Relay::env('GOOGLE_CLIENT_SECRET') !== '';
    }

    /** @return list<string> */
    private static function adminEmails(): array
    {
        $list = array_map(static fn (string $e) => strtolower(trim($e)), explode(',', Relay::env('ADMIN_EMAILS')));
        return array_values(array_filter($list));
    }

    private static function isAdminEmail(string $email): bool
    {
        return in_array(strtolower($email), self::adminEmails(), true);
    }

    private static function redirectUri(): string
    {
        return Relay::baseUrl() . '/auth/callback';
    }

    private static function cookie(string $name, string $value, int $expires): void
    {
        setcookie($name, $value, [
            'expires' => $expires, 'path' => '/', 'secure' => Relay::https(),
            // Lax: das Cookie muss den Rücksprung von Google überstehen; CSRF verhindert der eigene Header
            'httponly' => true, 'samesite' => 'Lax',
        ]);
    }

    private static function b64url(string $raw): string
    {
        return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
    }

    // ------------------------------------------------------------------ Google

    /** GET /auth/google: weiter zu Google. */
    public static function start(): void
    {
        if (!self::configured()) {
            throw new HttpError('Google-Anmeldung ist nicht eingerichtet (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET).', 503);
        }
        Relay::limit('oauth:' . Relay::clientIp(), 30, 900, 'Zu viele Anmeldeversuche, bitte später erneut.');
        $state = Relay::secret(16);
        $nonce = Relay::secret(16);
        $verifier = Relay::secret(32);
        Relay::exec('INSERT INTO oauth_states (state_hash, nonce, verifier, created_at) VALUES (?, ?, ?, ?)',
            [Relay::hash($state), $nonce, $verifier, time()]);
        self::cookie(self::OAUTH_COOKIE, $state, time() + 600);
        $query = http_build_query([
            'client_id' => self::clientId(),
            'redirect_uri' => self::redirectUri(),
            'response_type' => 'code',
            'scope' => 'openid email profile',
            'state' => $state,
            'nonce' => $nonce,
            'code_challenge' => self::b64url(hash('sha256', $verifier, true)),
            'code_challenge_method' => 'S256',
            'prompt' => 'select_account',
        ], '', '&', PHP_QUERY_RFC3986);
        $endpoint = Relay::env('GOOGLE_AUTH_ENDPOINT') ?: self::AUTH_ENDPOINT;
        header('Location: ' . $endpoint . '?' . $query, true, 302);
    }

    /** GET /auth/callback: Code gegen id_token tauschen, Nutzer anlegen, Sitzung starten. */
    public static function callback(): void
    {
        if (isset($_GET['error'])) {
            throw new HttpError('Anmeldung abgebrochen.', 400);
        }
        $state = is_string($_GET['state'] ?? null) ? $_GET['state'] : '';
        $code = is_string($_GET['code'] ?? null) ? $_GET['code'] : '';
        $cookie = (string) ($_COOKIE[self::OAUTH_COOKIE] ?? '');
        self::cookie(self::OAUTH_COOKIE, '', time() - 3600);
        if ($state === '' || $code === '' || !hash_equals($cookie, $state)) {
            throw new HttpError('Anmeldung ungültig oder abgelaufen. Bitte erneut versuchen.', 400);
        }
        $row = Relay::one('SELECT nonce, verifier, created_at FROM oauth_states WHERE state_hash = ?', [Relay::hash($state)]);
        Relay::exec('DELETE FROM oauth_states WHERE state_hash = ?', [Relay::hash($state)]);
        if (!$row || (int) $row['created_at'] < time() - 600) {
            throw new HttpError('Anmeldung abgelaufen. Bitte erneut versuchen.', 400);
        }
        $claims = self::exchange($code, (string) $row['verifier']);
        if (!hash_equals((string) $row['nonce'], (string) ($claims['nonce'] ?? ''))) {
            throw new HttpError('Anmeldung ungültig (nonce).', 400);
        }
        $user = self::upsert($claims);
        if ($user['status'] === 'blocked') {
            throw new HttpError('Dieser Zugang ist gesperrt.', 403);
        }
        $token = Relay::secret(32);
        $days = max(1, (int) (Relay::env('SESSION_DAYS', '30') ?: 30));
        $expires = time() + $days * 86400;
        Relay::exec('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, ip) VALUES (?, ?, ?, ?, ?)',
            [Relay::hash($token), $user['id'], time(), $expires, Relay::clientIp()]);
        self::cookie(self::COOKIE, $token, $expires);
        Relay::cleanup();
        header('Location: /', true, 302);
    }

    /** @return array<string, mixed> geprüfte Claims des id_token */
    private static function exchange(string $code, string $verifier): array
    {
        $endpoint = Relay::env('GOOGLE_TOKEN_ENDPOINT') ?: self::TOKEN_ENDPOINT;
        $ch = curl_init($endpoint);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 15,
            CURLOPT_HTTPHEADER => ['Accept: application/json'],
            CURLOPT_POSTFIELDS => http_build_query([
                'code' => $code,
                'client_id' => self::clientId(),
                'client_secret' => Relay::env('GOOGLE_CLIENT_SECRET'),
                'redirect_uri' => self::redirectUri(),
                'grant_type' => 'authorization_code',
                'code_verifier' => $verifier,
            ]),
        ]);
        $raw = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $error = curl_error($ch);
        curl_close($ch);
        $data = is_string($raw) ? json_decode($raw, true) : null;
        if ($status !== 200 || !is_array($data) || !is_string($data['id_token'] ?? null)) {
            error_log('miniCode-Relay: Google-Token-Tausch fehlgeschlagen: HTTP ' . $status . ' ' . $error . ' ' . substr((string) $raw, 0, 300));
            throw new HttpError('Anmeldung bei Google fehlgeschlagen.', 502);
        }
        $parts = explode('.', $data['id_token']);
        $claims = count($parts) === 3 ? json_decode((string) base64_decode(strtr($parts[1], '-_', '+/')), true) : null;
        if (!is_array($claims)) {
            throw new HttpError('Antwort von Google unverständlich.', 502);
        }
        $aud = $claims['aud'] ?? '';
        $audOk = is_array($aud) ? in_array(self::clientId(), $aud, true) : $aud === self::clientId();
        if (!$audOk || !in_array($claims['iss'] ?? '', self::ISSUERS, true) || (int) ($claims['exp'] ?? 0) < time()
            || empty($claims['sub']) || empty($claims['email']) || ($claims['email_verified'] ?? false) !== true) {
            throw new HttpError('Anmeldung ungültig (Token).', 400);
        }
        return $claims;
    }

    /** @return array<string, mixed> */
    private static function upsert(array $claims): array
    {
        $sub = (string) $claims['sub'];
        $email = strtolower(Relay::text($claims['email'], 254));
        $name = Relay::text($claims['name'] ?? '', 200);
        $now = time();
        $user = Relay::one('SELECT * FROM users WHERE google_sub = ?', [$sub]);
        if ($user === null) {
            $status = self::isAdminEmail($email) ? 'active' : 'pending';
            Relay::exec('INSERT INTO users (google_sub, email, name, status, created_at, last_login) VALUES (?, ?, ?, ?, ?, ?)',
                [$sub, $email, $name, $status, $now, $now]);
            return Relay::one('SELECT * FROM users WHERE google_sub = ?', [$sub]) ?? [];
        }
        $status = self::isAdminEmail($email) ? 'active' : (string) $user['status'];
        Relay::exec('UPDATE users SET email = ?, name = ?, status = ?, last_login = ? WHERE id = ?',
            [$email, $name, $status, $now, $user['id']]);
        return ['status' => $status] + $user;
    }

    // ------------------------------------------------------------------ Sitzung

    /** Angemeldeter Nutzer (auch wenn noch nicht freigegeben) oder null. */
    public static function user(): ?array
    {
        if (self::$loaded) {
            return self::$user;
        }
        self::$loaded = true;
        $token = (string) ($_COOKIE[self::COOKIE] ?? '');
        if (!preg_match('/^[a-f0-9]{64}$/', $token)) {
            return null;
        }
        $row = Relay::one('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                           WHERE s.token_hash = ? AND s.expires_at > ?', [Relay::hash($token), time()]);
        if ($row === null) {
            return null;
        }
        $row['is_admin'] = self::isAdminEmail((string) $row['email']);
        if ($row['is_admin']) {
            $row['status'] = 'active';
        }
        return self::$user = $row;
    }

    /**
     * Freigeschalteter Nutzer, sonst 401/403. Schreibende Aufrufe nur per fetch() von der eigenen
     * Seite: der eigene Header erzwingt bei fremden Seiten eine CORS-Vorabfrage (kein CSRF).
     * @return array<string, mixed>
     */
    public static function require(bool $write = false, bool $admin = false): array
    {
        $user = self::user();
        if ($user === null) {
            throw new HttpError('Nicht angemeldet', 401);
        }
        if ($user['status'] !== 'active') {
            throw new HttpError($user['status'] === 'blocked' ? 'Zugang gesperrt' : 'Zugang noch nicht freigegeben', 403);
        }
        if ($admin && !$user['is_admin']) {
            throw new HttpError('Nur für Admins', 403);
        }
        if ($write && ($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') !== 'minicode-remote') {
            throw new HttpError('Anfrage abgelehnt', 403);
        }
        return $user;
    }

    public static function me(): void
    {
        $u = self::user();
        $pending = 0;
        if ($u !== null && $u['is_admin']) {
            $pending = (int) (Relay::one("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'")['n'] ?? 0);
        }
        Relay::json([
            'user' => $u === null ? null : [
                'email' => $u['email'], 'name' => $u['name'], 'status' => $u['status'],
                'is_admin' => $u['is_admin'], 'pending_users' => $pending,
            ],
            'google' => self::configured(),
            'transcribe' => Transcribe::enabled(),
        ]);
    }

    public static function logout(): void
    {
        if (($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') !== 'minicode-remote') {
            throw new HttpError('Anfrage abgelehnt', 403);
        }
        $token = (string) ($_COOKIE[self::COOKIE] ?? '');
        if ($token !== '') {
            Relay::exec('DELETE FROM sessions WHERE token_hash = ?', [Relay::hash($token)]);
        }
        self::cookie(self::COOKIE, '', time() - 3600);
        Relay::json(['ok' => true]);
    }

    // ------------------------------------------------------------------ Admin

    public static function users(): void
    {
        self::require(false, true);
        $rows = Relay::all('SELECT u.id, u.email, u.name, u.status, u.created_at, u.last_login,
                                   (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS devices
                            FROM users u ORDER BY u.status = \'pending\' DESC, u.email');
        foreach ($rows as &$r) {
            $r['is_admin'] = self::isAdminEmail((string) $r['email']);
            if ($r['is_admin']) {
                $r['status'] = 'active';
            }
        }
        Relay::json(['users' => $rows]);
    }

    public static function setStatus(): void
    {
        $me = self::require(true, true);
        $b = Relay::body();
        $status = is_string($b['status'] ?? null) ? $b['status'] : '';
        if (!in_array($status, ['active', 'blocked', 'pending'], true)) {
            throw new HttpError('Unbekannter Status', 400);
        }
        $user = Relay::one('SELECT * FROM users WHERE id = ?', [(int) ($b['id'] ?? 0)]);
        if ($user === null) {
            throw new HttpError('Nutzer unbekannt', 404);
        }
        if (self::isAdminEmail((string) $user['email']) || (int) $user['id'] === (int) $me['id']) {
            throw new HttpError('Admins (ADMIN_EMAILS) lassen sich hier nicht ändern', 400);
        }
        Relay::exec('UPDATE users SET status = ? WHERE id = ?', [$status, $user['id']]);
        if ($status === 'blocked') {  // gesperrt: sofort abmelden, Geräte und Instanzen trennen
            Relay::exec('DELETE FROM sessions WHERE user_id = ?', [$user['id']]);
            Relay::exec('DELETE FROM devices WHERE user_id = ?', [$user['id']]);
            Relay::exec('DELETE FROM push_subs WHERE user_id = ?', [$user['id']]);
        }
        Relay::json(['ok' => true]);
    }
}
