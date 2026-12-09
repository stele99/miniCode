# miniCode

Minimales Coding-Harness für die Kommandozeile. Das Modell hat genau vier Tools:

- **bash**: Befehle im Projektverzeichnis ausführen. Standardmäßig mit Rückfrage: Enter = ja, `n` = nein, `a` = ab jetzt immer akzeptieren (für die Sitzung), anderer Text = Ablehnung mit Begründung. `--yolo` startet ohne Rückfrage, dauerhaft geht es mit `"confirm_bash": false` in `settings.json`.
- **memory**: dauerhaftes Gedächtnis, `~/.minicode/MEMORY.md` (global) und `~/.minicode/projects/<pfad>/MEMORY.md` (je Arbeitsverzeichnis, `/` im Pfad wird zu `-`), wird bei jedem Start in den System-Prompt geladen
- **subagent**: Subagent mit frischem Kontext, genau eine Ebene (Subagenten haben nur bash und memory). Mehrere Subagenten in einem Zug laufen parallel.
- **ask_user**: Rückfrage an den Nutzer, optional mit Auswahl per Nummer. Eine eigene Antwort ist immer möglich: als letzte Nummer „Eigene Antwort eingeben" oder direkt als Text (nur der Hauptagent)

## Installation

```bash
uv tool install --editable .      # danach global als `minicode` verfügbar
```

## Sicherheitsprüfung

Jeder Shell-Befehl wird vor der Ausführung vom Azure-Deployment `decision-1` (Microsoft-Decision-1,
Antwort in ca. 0,4 s) eingestuft. Kritische Befehle (Löschen nicht temporärer Daten,
Sicherheitsrelevantes, schwer Umkehrbares wie Force-Push, Deploy oder Datenbankänderungen) muss der
Nutzer immer bestätigen, auch mit `--yolo` oder nach „immer akzeptieren". Dort gilt Enter als Nein,
und „immer" wird nicht angeboten. Ist die Prüfung nicht erreichbar oder nicht eingerichtet, wird
ebenfalls gefragt.

Einstellungen in `settings.json`: `"guard": false` schaltet die Prüfung ab, `"guard_model"` nennt
das Deployment, `"guard_threshold"` (Default 0.3) die Wahrscheinlichkeit, ab der gefragt wird. Die
Prüfung nutzt die Azure-Zugangsdaten, auch wenn ein anderer Provider aktiv ist. Sie ist ein
Sicherheitsnetz und keine Sandbox: Das Überschreiben von Dateien im Projekt gilt als normale
Bearbeitung und wird nicht nachgefragt.

## Projektanweisungen

Liegt im Arbeitsverzeichnis eine `AGENTS.md` (ersatzweise `CLAUDE.md`), wird sie beim Start und nach
`/clear` in den System-Prompt geladen, auch für Subagenten. Die Statuszeile zeigt, ob eine Datei
geladen wurde. Mehr als 20 000 Zeichen werden gekürzt.

## Verbinden

Beim ersten Start fragt miniCode Provider, Zugangsdaten und Modell direkt ab. Später ändert man sie
mit `/connect [provider]`. Alles liegt in `~/.minicode/settings.json` (Modus 600, enthält die API-Keys
im Klartext). Exports oder Dateipflege sind nicht nötig; Umgebungsvariablen greifen nur als Fallback.

| Provider | Abgefragt | Modell | Fallback-Variablen |
|---|---|---|---|
| `azure` (Default) | Endpoint (`https://<resource>.openai.azure.com`), API-Key | Deployment-Name, z.B. `gpt-6.2-sol` | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY` |
| `foundry` (Claude auf Azure) | Resource-Name oder Endpoint-URL, API-Key | z.B. `claude-opus-5-5` | `ANTHROPIC_FOUNDRY_RESOURCE`, `ANTHROPIC_FOUNDRY_API_KEY` |
| `anthropic` | API-Key | z.B. `claude-opus-5-5` | `ANTHROPIC_API_KEY` |

### Azure-Schnittstelle

Für `azure` nutzt miniCode bevorzugt die Responses-API, weil dort das Reasoning über Tool-Aufrufe
hinweg erhalten bleibt. Lehnt ein Deployment sie ab (HTTP 400/404/405/501 vor der ersten Ausgabe) und
klappt derselbe Aufruf über Chat Completions, stellt miniCode automatisch um und merkt sich das
Deployment in `azure_chat_only`. Erzwingen lässt sich das in `settings.json` mit
`"azure_api": "responses"` oder `"chat"` (Default `"auto"`). Um Responses erneut zu probieren, den
Eintrag aus `azure_chat_only` löschen.

## Nutzung

```bash
minicode                                   # interaktiv
minicode -p foundry -m claude-opus-5-5 -e high
minicode --yolo "fix die failing tests"    # einmaliger Prompt
```

Im REPL:

- `/connect [provider]`: Zugangsdaten und Modell eingeben und speichern
- `/model <name>`, `/effort low|medium|high|xhigh|max`: wechseln, der Verlauf bleibt erhalten
- `/provider <p>`: Provider wechseln (neues Gespräch)
- `/sub <modell|-> [effort]`: Modell und Effort der Subagenten
- `/yolo`, `/memory`, `/save` (Einstellungen als Default), `/clear`, `/exit`

Solange etwas läuft, zeigt die unterste Zeile mit Spinner und Sekundenzähler, was gerade passiert
(Modell denkt nach, laufender bash-Befehl, je Subagent eine Angabe).

Ctrl+C bricht den laufenden Zug ab (auch laufende Subagenten und deren Prozesse) und verwirft ihn;
der Verlauf davor bleibt erhalten. Mehrzeilig eingefügter Text wird als eine Eingabe gesendet.
Bash-Befehle laufen ohne stdin und werden nach `bash_timeout` (Default 300 s) samt Kindprozessen beendet.
# miniCode
