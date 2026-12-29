<?php
declare(strict_types=1);

namespace MiniCode\Relay;

/**
 * Bilder für Prompts (Screenshots, Fotos). Das Web-UI verkleinert sie vor dem Hochladen; das Relay
 * prüft Format und Größe, legt die Datei in einen eigenen Ordner je Bild (UID) und verknüpft sie in
 * der Tabelle uploads mit dem Nutzer. miniCode holt sie mit seinem Geräte-Token ab. Nach KEEP_DAYS
 * Tagen werden Zeile und Ordner gelöscht; reicht das Kontingent vorher nicht, weichen die ältesten
 * Uploads des Nutzers.
 */
final class Uploads
{
    public const KEEP_DAYS = 10;
    public const MAX_PER_PROMPT = 10;
    private const MAX_BYTES = 8 * 1024 * 1024;     // je Bild (das Web-UI schickt meist < 1 MB)
    private const MAX_FILE_BYTES = 20 * 1024 * 1024; // je Datei aus dem Dateibrowser (Download im Web-UI)
    private const MAX_UPLOAD_BYTES = 64 * 1024 * 1024; // je Datei aus dem Web-UI in den Dateibrowser
    private const MAX_VIDEO_BYTES = 64 * 1024 * 1024; // je Video von miniCode (Bild zu Video, OpenUncensored)
    private const MAX_PIXELS = 10000;               // je Seite
    private const QUOTA_MB = 1000;                  // Upload-Speicher je Nutzer (UPLOAD_QUOTA_MB in der .env)
    /** Erkennung am Dateianfang, nicht an der Angabe des Browsers */
    private const TYPES = ['image/png' => 'png', 'image/jpeg' => 'jpg', 'image/gif' => 'gif', 'image/webp' => 'webp'];

    public static function dir(): string
    {
        return Relay::dataDir() . '/uploads';
    }

    private static function uploadId(mixed $id): string
    {
        $id = is_string($id) ? $id : '';
        if (!preg_match('/^[a-f0-9]{32}$/', $id)) {
            throw new HttpError('Ungültige Bild-id', 400);
        }
        return $id;
    }

    /** MIME-Typ anhand der ersten Bytes, sonst null. */
    public static function sniff(string $head): ?string
    {
        return match (true) {
            str_starts_with($head, "\x89PNG\r\n\x1a\n") => 'image/png',
            str_starts_with($head, "\xff\xd8\xff") => 'image/jpeg',
            str_starts_with($head, 'GIF87a'), str_starts_with($head, 'GIF89a') => 'image/gif',
            strlen($head) >= 12 && substr($head, 0, 4) === 'RIFF' && substr($head, 8, 4) === 'WEBP' => 'image/webp',
            default => null,
        };
    }

    /** MP4 (ftyp-Box) oder WebM (EBML) anhand der ersten Bytes, sonst null. */
    public static function sniffVideo(string $head): ?string
    {
        if (strlen($head) >= 12 && substr($head, 4, 4) === 'ftyp') {
            return 'video/mp4';
        }
        if (strlen($head) >= 4 && substr($head, 0, 4) === "\x1a\x45\xdf\xa3") {
            return 'video/webm';
        }
        return null;
    }

    /** Anzeigename: nur der Dateiname, ohne Steuerzeichen, höchstens 80 Zeichen. */
    private static function displayName(string $name, string $ext, string $fallback = 'bild'): string
    {
        $name = basename(str_replace('\\', '/', $name));
        $name = trim((string) preg_replace('/[\x00-\x1f\x7f<>:"|?*]+/u', '', $name));
        $name = mb_substr($name, 0, 80);
        return $name !== '' && $name !== '.' && $name !== '..' ? $name : $fallback . '.' . $ext;
    }

    /** POST /api/upload (Web-UI): Feld "image". */
    public static function upload(): void
    {
        $user = Auth::require(true);
        // Video: jedes Bild geht ein zweites Mal zugeschnitten hoch, Start- und Endbild also vier Uploads
        $file = $_FILES['image'] ?? null;
        if (!is_array($file) || ($file['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK || !is_uploaded_file((string) $file['tmp_name'])) {
            $tooBig = is_array($file) && in_array($file['error'] ?? 0, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true);
            throw new HttpError($tooBig ? 'Bild zu groß' : 'Kein Bild erhalten', 400);
        }
        $row = self::store((int) $user['id'], (string) $file['tmp_name'], (int) $file['size'],
            (string) ($file['name'] ?? ''), true);
        Relay::json($row);
    }

    /** POST /api/upload/file (Web-UI): beliebige Datei für den Dateibrowser (Feld "file"), bis 64 MB. */
    public static function uploadFile(): void
    {
        $user = Auth::require(true);
        $file = $_FILES['file'] ?? null;
        if (!is_array($file) || ($file['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK
            || !is_uploaded_file((string) $file['tmp_name'])) {
            $tooBig = is_array($file) && in_array($file['error'] ?? 0, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true);
            throw new HttpError($tooBig ? 'Datei zu groß' : 'Keine Datei erhalten', 400);
        }
        $tmp = (string) $file['tmp_name'];
        $size = (int) @filesize($tmp);
        $limit = self::MAX_UPLOAD_BYTES;
        if ($size <= 0 || $size > $limit) {
            throw new HttpError('Datei zu groß (höchstens ' . (int) ($limit / 1024 / 1024) . ' MB)', 400);
        }
        $name = (string) ($file['name'] ?? '');
        $row = self::place((int) $user['id'], $tmp, $size, $name, 'file.' . self::safeExt($name),
            'application/octet-stream', 0, 0, true);
        Relay::json($row);
    }

    /**
     * POST /api/agent/upload?name=… (miniCode): Bild aus dem Projekt fürs Handy, z.B. ein Screenshot,
     * den das Modell erzeugt hat. Rohdaten im Body; gleiche Prüfungen und Grenzen wie beim Web-UI.
     */
    public static function fromAgent(array $device): void
    {
        $length = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
        if ($length <= 0 || $length > self::MAX_BYTES) {
            throw new HttpError('Bild zu groß (höchstens 8 MB)', 400);
        }
        $data = (string) file_get_contents('php://input', false, null, 0, self::MAX_BYTES + 1);
        $tmp = tempnam(sys_get_temp_dir(), 'mcimg');
        if ($tmp === false || file_put_contents($tmp, $data) !== strlen($data)) {
            throw new HttpError('Bild konnte nicht gespeichert werden', 500);
        }
        try {
            $row = self::store((int) $device['user_id'], $tmp, strlen($data), (string) ($_GET['name'] ?? ''), false);
        } finally {
            @unlink($tmp);
        }
        Relay::json($row);
    }

    /**
     * POST /api/agent/file?name=… (miniCode): Datei aus dem Dateibrowser zum Herunterladen ans Relay.
     * Rohdaten im Body; beliebiges Format, höchstens 20 MB. Wird wie Bilder nach KEEP_DAYS aufgeräumt.
     */
    public static function fromAgentFile(array $device): void
    {
        $length = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
        if ($length < 0 || $length > self::MAX_FILE_BYTES) {
            throw new HttpError('Datei zu groß (höchstens 20 MB)', 400);
        }
        $data = $length > 0 ? (string) file_get_contents('php://input', false, null, 0, self::MAX_FILE_BYTES + 1) : '';
        if (strlen($data) !== $length) {
            throw new HttpError('Datei konnte nicht gelesen werden', 400);
        }
        $tmp = tempnam(sys_get_temp_dir(), 'mcfile');
        if ($tmp === false || file_put_contents($tmp, $data) !== strlen($data)) {
            throw new HttpError('Datei konnte nicht gespeichert werden', 500);
        }
        try {
            $name = (string) ($_GET['name'] ?? '');
            $row = self::place((int) $device['user_id'], $tmp, strlen($data), $name, 'file.' . self::safeExt($name),
                'application/octet-stream', 0, 0, false);
        } finally {
            @unlink($tmp);
        }
        Relay::json($row);
    }

    /**
     * POST /api/agent/video?name=… (miniCode): erzeugtes MP4 fürs Web-UI. Rohdaten im Body;
     * größer als Bilder (höchstens 64 MB), gleiche Quota und Aufräumung wie Bilder.
     */
    public static function fromAgentVideo(array $device): void
    {
        $length = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
        if ($length <= 0 || $length > self::MAX_VIDEO_BYTES) {
            throw new HttpError('Video zu groß (höchstens 64 MB)', 400);
        }
        $in = fopen('php://input', 'rb');
        $tmp = tempnam(sys_get_temp_dir(), 'mcvide');
        $out = $tmp === false ? false : fopen($tmp, 'wb');
        if ($in === false || $out === false) {
            if ($in !== false) {
                fclose($in);
            }
            if ($out !== false) {
                fclose($out);
            }
            if (is_string($tmp)) {
                @unlink($tmp);
            }
            throw new HttpError('Video konnte nicht gespeichert werden', 500);
        }
        $written = stream_copy_to_stream($in, $out, self::MAX_VIDEO_BYTES + 1);
        fclose($in);
        fclose($out);
        if ($written === false || $written !== $length || $written > self::MAX_VIDEO_BYTES) {
            @unlink($tmp);
            throw new HttpError($written !== false && $written > self::MAX_VIDEO_BYTES
                ? 'Video zu groß (höchstens 64 MB)' : 'Video konnte nicht gelesen werden', 400);
        }
        try {
            $mime = self::sniffVideo((string) file_get_contents($tmp, false, null, 0, 16));
            if ($mime === null) {
                throw new HttpError('Nur MP4- oder WebM-Videos', 400);
            }
            $row = self::place((int) $device['user_id'], $tmp, $length, (string) ($_GET['name'] ?? ''),
                $mime === 'video/webm' ? 'video.webm' : 'video.mp4', $mime, 0, 0, false);
        } finally {
            @unlink($tmp);
        }
        Relay::json($row);
    }

    /** Endung fuer die Ablage (Angabe des Absenders): nur Buchstaben/Ziffern, höchstens 12 Zeichen. */
    private static function safeExt(string $name): string
    {
        $ext = (string) preg_replace('/[^a-z0-9]+/', '', strtolower((string) pathinfo($name, PATHINFO_EXTENSION)));
        return $ext !== '' ? substr($ext, 0, 12) : 'bin';
    }

    /** Prüfen, ablegen (eigener Ordner je Bild) und in uploads eintragen. */
    private static function store(int $userId, string $tmp, int $size, string $original, bool $uploaded): array
    {
        if ($size <= 0 || $size > self::MAX_BYTES) {
            throw new HttpError('Bild zu groß (höchstens 8 MB)', 400);
        }
        $mime = self::sniff((string) file_get_contents($tmp, false, null, 0, 16));
        if ($mime === null) {
            throw new HttpError('Nur PNG, JPEG, WebP oder GIF', 400);
        }
        $info = @getimagesize($tmp);
        $w = is_array($info) ? (int) $info[0] : 0;
        $h = is_array($info) ? (int) $info[1] : 0;
        if ($w <= 0 || $h <= 0 || ($info['mime'] ?? '') !== $mime) {
            throw new HttpError('Bild ist beschädigt oder kein ' . $mime, 400);
        }
        if ($w > self::MAX_PIXELS || $h > self::MAX_PIXELS) {
            throw new HttpError('Bild zu groß oder beschädigt (höchstens 10000 Pixel je Seite)', 400);
        }
        return self::place($userId, $tmp, $size, $original, 'image.' . self::TYPES[$mime], $mime, $w, $h, $uploaded);
    }

    /** Upload-Speicher je Nutzer in Bytes (UPLOAD_QUOTA_MB, mindestens 50 MB). */
    public static function quotaBytes(): int
    {
        $mb = (int) Relay::env('UPLOAD_QUOTA_MB', (string) self::QUOTA_MB);
        return max(50, $mb > 0 ? $mb : self::QUOTA_MB) * 1024 * 1024;
    }

    /**
     * Platz schaffen: die ältesten Uploads des Nutzers löschen, bis die neue Datei passt.
     * Liefert, wie viele Dateien und Bytes dafür gelöscht wurden (für die Meldung).
     */
    private static function makeRoom(int $userId, int $size, int &$bytes): array
    {
        $quota = self::quotaBytes();
        $gone = ['files' => 0, 'bytes' => 0];
        while ($bytes + $size > $quota) {
            $old = Relay::all('SELECT id, size FROM uploads WHERE user_id = ? ORDER BY created_at ASC, id ASC LIMIT 50',
                [$userId]);
            if (!$old) {
                break;
            }
            foreach ($old as $row) {
                if ($bytes + $size <= $quota) {
                    break 2;
                }
                self::removeFolder((string) $row['id']);
                Relay::exec('DELETE FROM uploads WHERE id = ?', [$row['id']]);
                $bytes -= (int) $row['size'];
                $gone['files']++;
                $gone['bytes'] += (int) $row['size'];
            }
        }
        return $gone;
    }

    /** Datei ablegen (eigener Ordner je Upload), Kontingent prüfen und in uploads eintragen. */
    private static function place(int $userId, string $tmp, int $size, string $original, string $stored, string $mime,
                                  int $w, int $h, bool $uploaded): array
    {
        self::cleanup();
        $quota = self::quotaBytes();
        if ($size > $quota) {
            throw new HttpError('Datei größer als der Upload-Speicher (' . (int) ($quota / 1024 / 1024) . ' MB)', 400);
        }
        $used = Relay::one('SELECT COALESCE(SUM(size), 0) AS bytes FROM uploads WHERE user_id = ?', [$userId]);
        $bytes = (int) ($used['bytes'] ?? 0);
        // Speicher voll: Älteste löschen statt ablehnen; das Ergebnis sagt, was dafür weg ist
        $gone = $bytes + $size > $quota ? self::makeRoom($userId, $size, $bytes) : ['files' => 0, 'bytes' => 0];
        if ($bytes + $size > $quota) {
            throw new HttpError('Upload-Speicher voll', 507);
        }
        $id = bin2hex(random_bytes(16));
        $folder = self::dir() . '/' . $id;
        if (!@mkdir($folder, 0700, true) && !is_dir($folder)) {
            error_log('miniCode-Relay: Upload-Ordner nicht anlegbar: ' . $folder);
            throw new HttpError('Datei konnte nicht gespeichert werden', 500);
        }
        $moved = $uploaded ? @move_uploaded_file($tmp, $folder . '/' . $stored) : @copy($tmp, $folder . '/' . $stored);
        if (!$moved) {
            @rmdir($folder);
            throw new HttpError('Datei konnte nicht gespeichert werden', 500);
        }
        @chmod($folder . '/' . $stored, 0600);
        $ext = (string) pathinfo($stored, PATHINFO_EXTENSION);
        $fallback = $mime === 'application/octet-stream' ? 'datei' : (str_starts_with($mime, 'video/') ? 'video' : 'bild');
        $name = self::displayName($original, $ext, $fallback);
        try {
            Relay::exec('INSERT INTO uploads (id, user_id, name, file, mime, size, width, height, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [$id, $userId, $name, $stored, $mime, $size, $w, $h, time()]);
        } catch (\Throwable $e) {
            self::removeFolder($id);
            throw $e;
        }
        $row = ['id' => $id, 'name' => $name, 'mime' => $mime, 'size' => $size, 'width' => $w, 'height' => $h];
        if ($gone['files'] > 0) {
            $row['evicted'] = $gone + ['quota' => $quota];
        }
        return $row;
    }

    /**
     * GET /api/upload?id=… (Web-UI): eigenes Bild anzeigen, Datei herunterladen (&dl=1) oder als
     * HTML-Vorschau im Dateibrowser zeigen (&html=1, eigene CSP ohne Skripte, nur in sandbox-iframe).
     */
    public static function view(): void
    {
        $user = Auth::require();
        $row = Relay::one('SELECT * FROM uploads WHERE id = ? AND user_id = ?', [self::uploadId($_GET['id'] ?? null), $user['id']]);
        self::send($row, ($_GET['dl'] ?? '') === '1', ($_GET['html'] ?? '') === '1');
    }

    /** GET /api/agent/upload?id=… (miniCode): Bild eines Prompts abholen, nur vom selben Nutzer. */
    public static function fetch(array $device): void
    {
        $row = Relay::one('SELECT * FROM uploads WHERE id = ? AND user_id = ?', [self::uploadId($_GET['id'] ?? null), $device['user_id']]);
        self::send($row);
    }

    private static function send(?array $row, bool $download = false, bool $html = false): void
    {
        $path = $row !== null ? self::dir() . '/' . $row['id'] . '/' . basename((string) $row['file']) : '';
        if ($row === null || !is_file($path)) {
            throw new HttpError('Datei nicht (mehr) vorhanden', 404);
        }
        $mime = (string) $row['mime'];
        $video = str_starts_with($mime, 'video/');
        if ($html) {
            // HTML-Vorschau: eigenes Dokument, Skripte und Netzwerk aus; die Oberfläche bettet es nur
            // in einer sandbox-iframe (ohne allow-scripts/allow-same-origin) ein.
            header('Content-Type: text/html; charset=utf-8');
            header("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; "
                . "font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
            header('X-Frame-Options: SAMEORIGIN');
            header('Content-Disposition: inline; filename="vorschau"; filename*=UTF-8\'\'' . rawurlencode((string) $row['name']));
        } else {
            header('Content-Type: ' . $mime);
            header('Accept-Ranges: bytes');
            header('Content-Disposition: ' . ($download ? 'attachment; filename="datei"'
                    : 'inline; filename="' . ($video ? 'video' : 'image') . '"')
                . "; filename*=UTF-8''" . rawurlencode((string) $row['name']));
        }
        $size = (int) filesize($path);
        $start = 0;
        $end = $size - 1;
        // Videos beantworten Bereichsanfragen (Spulen im <video>); Bilder gehen immer ganz raus
        $range = !$html && $video && isset($_SERVER['HTTP_RANGE']) ? trim((string) $_SERVER['HTTP_RANGE']) : '';
        if ($range !== '' && preg_match('/^bytes=(\d*)-(\d*)$/', $range, $m) && ($m[1] !== '' || $m[2] !== '')) {
            if ($m[1] === '') {          // bytes=-500: die letzten 500 Bytes
                $start = max(0, $size - (int) $m[2]);
            } elseif ($m[2] === '') {    // bytes=500-: ab 500 bis zum Ende
                $start = (int) $m[1];
            } else {                     // bytes=500-999
                $start = (int) $m[1];
                $end = min($size - 1, (int) $m[2]);
            }
            if ($start >= $size || $start > $end) {
                http_response_code(416);
                header('Content-Range: bytes */' . $size);
                return;
            }
            http_response_code(206);
            header('Content-Range: bytes ' . $start . '-' . $end . '/' . $size);
        }
        header('Content-Length: ' . (string) ($end - $start + 1));
        header('Cache-Control: private, max-age=86400, immutable');
        if ($start === 0 && $end === $size - 1) {
            readfile($path);
            return;
        }
        $fh = fopen($path, 'rb');
        if ($fh === false) {
            throw new HttpError('Datei nicht (mehr) vorhanden', 404);
        }
        fseek($fh, $start);
        $left = $end - $start + 1;
        while ($left > 0 && !feof($fh)) {
            $chunk = fread($fh, min(65536, $left));
            if ($chunk === false) {
                break;
            }
            echo $chunk;
            $left -= strlen($chunk);
        }
        fclose($fh);
    }

    /**
     * Bilder des Nutzers zu einem Prompt (höchstens MAX_PER_PROMPT) mit den Angaben, die miniCode
     * und das Web-UI brauchen. Unbekannte oder fremde ids sind ein Fehler.
     *
     * @return list<array<string, mixed>>
     */
    public static function forPrompt(array $user, mixed $ids): array
    {
        if ($ids === null || $ids === []) {
            return [];
        }
        if (!is_array($ids) || !array_is_list($ids) || count($ids) > self::MAX_PER_PROMPT) {
            throw new HttpError('Höchstens ' . self::MAX_PER_PROMPT . ' Bilder je Anweisung', 400);
        }
        $out = [];
        foreach (array_unique(array_map(self::uploadId(...), $ids)) as $id) {
            $row = Relay::one('SELECT id, name, mime, size, width, height FROM uploads WHERE id = ? AND user_id = ?', [$id, $user['id']]);
            if ($row === null) {
                throw new HttpError('Bild nicht (mehr) vorhanden', 400);
            }
            $out[] = ['id' => $row['id'], 'name' => $row['name'], 'mime' => $row['mime'], 'size' => (int) $row['size'],
                'width' => (int) $row['width'], 'height' => (int) $row['height']];
        }
        return $out;
    }

    /** Nach KEEP_DAYS: Zeilen und Ordner löschen, dazu Ordner ohne Zeile (z.B. gelöschte Nutzer). */
    public static function cleanup(): void
    {
        $limit = time() - self::KEEP_DAYS * 86400;
        foreach (Relay::all('SELECT id FROM uploads WHERE created_at < ? LIMIT 500', [$limit]) as $row) {
            self::removeFolder((string) $row['id']);
            Relay::exec('DELETE FROM uploads WHERE id = ?', [$row['id']]);
        }
        // Waisen nur gelegentlich suchen (liest das ganze Verzeichnis)
        if (random_int(1, 20) !== 1 || !is_dir(self::dir())) {
            return;
        }
        foreach (scandir(self::dir()) ?: [] as $name) {
            if (!preg_match('/^[a-f0-9]{32}$/', $name) || @filemtime(self::dir() . '/' . $name) > time() - 3600) {
                continue;
            }
            if (Relay::one('SELECT 1 FROM uploads WHERE id = ?', [$name]) === null) {
                self::removeFolder($name);
            }
        }
    }

    private static function removeFolder(string $id): void
    {
        if (!preg_match('/^[a-f0-9]{32}$/', $id)) {
            return;
        }
        $folder = self::dir() . '/' . $id;
        foreach (glob($folder . '/*') ?: [] as $f) {
            @unlink($f);
        }
        @rmdir($folder);
    }
}
