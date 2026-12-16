<?php
declare(strict_types=1);

namespace MiniCode\Relay;

/**
 * Diktieren über den Server: Die Oberfläche nimmt auf, hier geht die Aufnahme an einen
 * OpenAI-kompatiblen Endpunkt (/audio/transcriptions, z.B. Whisper). Nur mit TRANSCRIBE_API_KEY.
 */
final class Transcribe
{
    private const MAX_BYTES = 20 * 1024 * 1024;
    /** erlaubte Formate (Browser-Aufnahmen) → Dateiendung für den Transkriptionsdienst */
    private const TYPES = [
        'audio/webm' => 'webm', 'video/webm' => 'webm', 'audio/ogg' => 'ogg', 'audio/mp4' => 'mp4',
        'video/mp4' => 'mp4', 'audio/x-m4a' => 'm4a', 'audio/m4a' => 'm4a', 'audio/aac' => 'aac',
        'audio/mpeg' => 'mp3', 'audio/wav' => 'wav', 'audio/x-wav' => 'wav',
    ];

    public static function enabled(): bool
    {
        return Relay::env('TRANSCRIBE_API_KEY') !== '';
    }

    /** Format aus den ersten Bytes der Aufnahme – der MIME des Browsers ist nicht vertrauenswürdig. */
    private static function sniff(string $head): ?string
    {
        $b0 = $head !== '' ? ord($head[0]) : -1;
        $b1 = strlen($head) >= 2 ? ord($head[1]) : -1;
        return match (true) {
            str_starts_with($head, "\x1a\x45\xdf\xa3") => 'webm',   // EBML (WebM)
            str_starts_with($head, 'OggS') => 'ogg',
            strlen($head) >= 12 && substr($head, 4, 4) === 'ftyp' => 'mp4',   // mp4 / m4a
            strlen($head) >= 12 && substr($head, 0, 4) === 'RIFF' && substr($head, 8, 4) === 'WAVE' => 'wav',
            str_starts_with($head, 'ID3') || ($b0 === 0xff && in_array($b1, [0xfb, 0xf3, 0xf2, 0xfa], true)) => 'mp3',
            $b0 === 0xff && in_array($b1, [0xf1, 0xf9], true) => 'aac',   // ADTS (AAC)
            default => null,
        };
    }

    /** Dateiendung → Formatfamilie (m4a und mp4 teilen den Container). */
    private static function family(string $ext): string
    {
        return $ext === 'm4a' ? 'mp4' : $ext;
    }

    public static function handle(): void
    {
        $user = Auth::require(true);
        if (!self::enabled()) {
            throw new HttpError('Diktieren über den Server ist nicht eingerichtet', 503);
        }
        Relay::limit('transcribe:' . $user['id'], 120, 3600, 'Zu viele Diktate, bitte später erneut.');
        $slot = Relay::acquireSlot('transcribe:' . $user['id'], 1);
        if ($slot === null) {
            throw new HttpError('Eine Transkription läuft bereits, bitte warten.', 429);
        }
        try {
            $file = $_FILES['audio'] ?? null;
            if (!is_array($file) || ($file['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK || !is_uploaded_file((string) $file['tmp_name'])) {
                $tooBig = is_array($file) && in_array($file['error'] ?? 0, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true);
                throw new HttpError($tooBig ? 'Aufnahme zu lang' : 'Keine Aufnahme erhalten', 400);
            }
            if ((int) $file['size'] > self::MAX_BYTES) {
                throw new HttpError('Aufnahme zu lang', 400);
            }
            $type = strtolower(explode(';', (string) ($file['type'] ?? ''))[0]);
            $ext = self::TYPES[$type] ?? null;
            if ($ext === null) {
                throw new HttpError('Audioformat nicht unterstützt: ' . $type, 400);
            }
            $fh = @fopen((string) $file['tmp_name'], 'rb');
            $head = $fh ? (string) fread($fh, 12) : '';
            if ($fh) {
                fclose($fh);
            }
            if (self::sniff($head) !== self::family($ext)) {
                throw new HttpError('Aufnahme nicht lesbar oder kein unterstütztes Audioformat', 400);
            }
            $base = rtrim(Relay::env('TRANSCRIBE_BASE_URL', 'https://api.openai.com/v1') ?: 'https://api.openai.com/v1', '/');
            $fields = [
                'file' => new \CURLFile((string) $file['tmp_name'], $type, 'diktat.' . $ext),
                'model' => Relay::env('TRANSCRIBE_MODEL', 'whisper-1') ?: 'whisper-1',
                'response_format' => 'json',
            ];
            $language = Relay::env('TRANSCRIBE_LANGUAGE', 'de');
            if ($language !== '') {
                $fields['language'] = $language;
            }
            $ch = curl_init($base . '/audio/transcriptions');
            curl_setopt_array($ch, [
                CURLOPT_POST => true,
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_CONNECTTIMEOUT => 10,
                CURLOPT_TIMEOUT => 60,
                CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . Relay::env('TRANSCRIBE_API_KEY'), 'Accept: application/json'],
                CURLOPT_POSTFIELDS => $fields,
            ]);
            $raw = curl_exec($ch);
            $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            $error = curl_error($ch);
            curl_close($ch);
            $data = is_string($raw) ? json_decode($raw, true) : null;
            if ($status !== 200 || !is_array($data) || !is_string($data['text'] ?? null)) {
                error_log('miniCode-Relay: Transkription fehlgeschlagen: HTTP ' . $status . ' ' . $error . ' ' . substr((string) $raw, 0, 300));
                throw new HttpError('Transkription fehlgeschlagen', 502);
            }
            Relay::json(['text' => trim($data['text'])]);
        } finally {
            Relay::releaseSlot($slot);
        }
    }
}
