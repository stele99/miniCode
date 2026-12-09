<?php
declare(strict_types=1);

namespace MiniCode\Relay;

/** Fehler mit HTTP-Status, der als JSON {"error": ...} an den Aufrufer geht. */
final class HttpError extends \RuntimeException
{
    public function __construct(string $message, public readonly int $status)
    {
        parent::__construct($message);
    }
}
