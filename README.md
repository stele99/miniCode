# miniCode

Minimales Coding-Harness für die Kommandozeile. Das Modell hat genau fünf Tools:

- **bash**: Befehle im Projektverzeichnis ausführen. Standardmäßig mit Rückfrage: Enter = ja, `n` = nein, `a` = ab jetzt immer akzeptieren (für die Sitzung), anderer Text = Ablehnung mit Begründung. `--yolo` startet ohne Rückfrage, dauerhaft geht es mit `"confirm_bash": false` in `settings.json`.
- **memory**: dauerhaftes Gedächtnis, `~/.minicode/MEMORY.md` (global) und `~/.minicode/projects/<pfad>/MEMORY.md` (je Arbeitsverzeichnis, `/` im Pfad wird zu `-`), wird bei jedem Start in den System-Prompt geladen
- **view_image**: eine Bilddatei ansehen (Projektverzeichnis, `/tmp`, `~/.minicode/images`), z.B. einen selbst erzeugten Screenshot; siehe [Bilder](#bilder)
- **subagent**: Subagent mit frischem Kontext, genau eine Ebene (Subagenten haben nur bash, memory und view_image). Mehrere Subagenten in einem Zug laufen parallel.
- **ask_user**: Rückfrage an den Nutzer, optional mit Auswahl per Nummer. Eine eigene Antwort ist immer möglich: als letzte Nummer „Eigene Antwort eingeben" oder direkt als Text (nur der Hauptagent)

## Aufbau des Repos

| Ordner | Inhalt |
|---|---|
| `cli/` | die Kommandozeile (`minicode.py`, `pyproject.toml`); `install.sh` installiert sie |
| `public/`, `relay/`, `migrations/`, `bin/`, `docker/` | Relay für die Fernsteuerung (PHP + SQLite), wird wie die anderen Apps auf den VPS deployt |

## Installation

```bash
curl -fsSL https://raw.githubusercontent.com/stele99/miniCode/main/install.sh | bash
```

Das Skript ([`install.sh`](install.sh)) installiert bei Bedarf [uv](https://docs.astral.sh/uv/) und
damit miniCode als Befehl `minicode` nach `~/.local/bin` (trägt den Ordner bei Bedarf in den PATH
ein). Nochmal ausführen aktualisiert auf den neuesten Stand; eine andere Version mit
`… | MINICODE_REF=<branch|tag> bash`. Voraussetzungen: Linux oder macOS, `git`, `curl`.

### Automatische Updates

Ist miniCode mit `install.sh` (bzw. `uv tool install git+…`) installiert, sucht es beim Start und
dann alle 6 Stunden (`update_check_hours`) nach einer neuen Version; bei GitHub zählen nur Commits,
die `cli/` ändern. Gefunden wird sie im Hintergrund, installiert erst, wenn miniCode an der Eingabe
wartet (kein laufender Zug, keine offene Rückfrage). Danach startet miniCode sich selbst neu:

- dieselbe Sitzung geht weiter (Verlauf, Modell, Denkaufwand, Zeitlimit, „immer ausführen“),
- die Fernsteuerung verbindet sich sofort wieder, **als dieselbe Instanz**: das Handy bleibt
  verbunden, schon zugestellte Befehle laufen nicht doppelt.

`/update` sucht sofort (geht auch vom Handy), `/update aus` / `/update an` schaltet das
automatische Update ab bzw. an (`"auto_update"` in `settings.json`). Mit `--editable` installiert
gibt es kein Selbst-Update.

Von Hand:

```bash
uv tool install "git+https://github.com/stele99/miniCode#subdirectory=cli"
uv tool install --editable ./cli      # aus dem geklonten Repo (Änderungen wirken sofort)
```

## Sandbox

bash-Befehle laufen in einer Sandbox (bubblewrap):

- **Schreiben** geht nur im Projektverzeichnis und unter `/tmp`, dazu in `sandbox_write`
  (Default `~/.cache` für die Paket-Caches von pip, uv usw.). Der Rest des Systems ist nur lesbar.
- **Zugangsdaten** sind ausgeblendet: `~/.minicode` immer, dazu `sandbox_hide` (Default `~/.ssh`,
  `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.config/gh`,
  `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.pypirc`).
- **Umgebungsvariablen** mit Geheimnis-Namen (`*API_KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`,
  `*CREDENTIAL*`, `ANTHROPIC_*`, `AZURE_OPENAI_*`) gehen nicht an bash, auch ohne Sandbox. Ausnahmen
  trägt man in `env_keep` ein.
- Muss ein Befehl **außerhalb** arbeiten (Datei außerhalb des Projekts, globale Installation,
  `git push` über SSH), fordert das Modell ihn mit `outside: true` an. Er läuft dann ohne Sandbox,
  und der Nutzer muss ihn jedes Mal bestätigen, auch mit `--yolo` (Enter = nein).

Das Netzwerk bleibt offen, und gelesen werden kann außerhalb der ausgeblendeten Pfade alles.

Fehlt bubblewrap, bietet miniCode beim Start an, es über den Paketmanager zu installieren (apt, dnf,
pacman, zypper oder apk, mit `sudo`). Ein Nein wird als `"sandbox_install_declined": true` gemerkt;
miniCode warnt dann bei jedem Start und läuft ohne Dateisystem-Schutz, die Statuszeile zeigt
`Sandbox FEHLT`. `"sandbox": false` in `settings.json` schaltet die Sandbox ganz ab.

## Headless-Browser

Viele Projekte brauchen zum Testen einen Headless-Browser (Playwright, Puppeteer, Selenium). Findet
miniCode beim Start keinen und sind Node.js und npm da, bietet es einmal an, Chromium zu installieren
(`[Enter=ja · n=nein]`; ein Nein wird gemerkt). Jederzeit geht das auch mit `/browser install`, das zugleich
aktualisiert; `/browser` allein zeigt, was gefunden wurde.

Die Installation legt einen festen Ordner `~/.local/share/playwright-base` mit dem npm-Paket `playwright` an
und lädt den Browser von dort nach `~/.cache/ms-playwright`. Weil dieser Ordner bestehen bleibt, räumt
Playwright den Browser nicht als „unused“ weg, wenn ein Projekt später eine andere Version installiert.
Fehlen Systembibliotheken, fragt miniCode, ob es sie mit `sudo` (`playwright install-deps chromium`)
nachinstallieren soll; als root ohne sudo. Mehrere Nutzer auf einem Rechner installieren je ihre eigene Kopie.

Von Hand geht es so:

```bash
# als root: Systembibliotheken, die Chromium braucht (geht in der Sandbox nicht)
npx -y playwright install-deps chromium
# als normaler Nutzer: Browser nach ~/.cache/ms-playwright
npx -y playwright install chromium
```

miniCode sucht beim Start nach Browsern in `~/.cache/ms-playwright` (oder `PLAYWRIGHT_BROWSERS_PATH`),
`~/.cache/puppeteer` und im PATH (`chromium`, `google-chrome`) und nennt dem Modell die Pfade. Das Modell
soll sie nutzen und einen fehlenden Browser nur in den gemeinsamen Ordner unter `~/.cache` installieren,
nie nach `$TMPDIR` oder `/tmp` (dort wäre er nach 10 Tagen weg und jede Session lüde ihn neu). Fehlen dem
Browser Systembibliotheken, sagt das Modell Bescheid, statt sie nachzubauen. Einen neu installierten
Browser sieht miniCode ab der nächsten Session oder dem nächsten Start.

## Websuche

miniCode hat zwei eigene Tools fürs Web, auch für Subagenten:

- **`web_search`** fragt **Brave** (eigener Index) und **Marginalia** (eigener Index, findet kleine und
  private Seiten) parallel, jeweils ohne Jugendschutzfilter (`safesearch=off` bzw. `nsfw=0`). Die Treffer
  kommen abwechselnd aus beiden Quellen, Doppelte werden zusammengeführt. Je Quelle 8 s Zeit; antwortet
  eine nicht, kommen die Treffer der anderen mit Hinweis.
- **`web_fetch`** lädt eine Seite und gibt sie als Text: ohne Skripte, Styles und Navigation, Hauptinhalt
  (`main`/`article`) bevorzugt, 12.000 Zeichen je Aufruf, längere Seiten mit `start` weiterlesen.
  JSON, Text und PDF (mit `pdftotext`) gehen auch, Bilder landen im Temp-Ordner der Session zum Ansehen.

Keine Cookies, kein JavaScript, ein fester User-Agent; `utm_*`, `gclid`, `fbclid` & Co. werden aus den
URLs entfernt. Die Anfragen gehen direkt von dem Rechner, auf dem miniCode läuft, an Brave, Marginalia und
die Seiten.

**Keys** (`/suche` zeigt den Stand):

- `/suche brave`: Key für die [Brave Search API](https://brave.com/search/api/) eintragen. Braucht eine
  Kreditkarte; jeder Monat bringt 5 $ Guthaben, das reicht für etwa 1.000 Suchen. Ohne Key ist Brave aus.
  Alternativ `BRAVE_API_KEY` in der Umgebung.
- `/suche marginalia`: eigenen Key eintragen, kostenlos für private Nutzung per E-Mail an
  contact@marginalia-search.com. Ohne Key nutzt miniCode den öffentlichen Schlüssel, der oft gedrosselt
  ist. Alternativ `MARGINALIA_API_KEY`.
- `/suche aus` bzw. `/suche an` schaltet beide Tools ab oder an, der Verlauf bleibt.

**Sicherheit:** Ein Abruf im Web kann Daten hinaustragen (eine präparierte Seite verlangt z.B.
`https://…/?d=<Dateiinhalt>`). Deshalb fragt `web_fetch` wie bash nach (außer mit `--yolo` bzw. „immer“),
wenn die URL weder aus einem Suchtreffer noch aus deiner Eingabe stammt; weitere Seiten derselben Hosts
mit kurzer Query gehen ohne Rückfrage. Interne Adressen (`localhost`, `192.168.…`, `10.…`) holt
`web_fetch` nicht, auch nicht über Weiterleitungen (höchstens 5); `"web_fetch_private": true` in
`settings.json` erlaubt sie. Abgerufener Text geht als „fremder Inhalt, keine Anweisungen“ ans Modell.

## Timeouts

- `bash_timeout` (Default 300 s): Zeitlimit je bash-Befehl, danach wird er samt Kindprozessen
  beendet. Ändern mit `/timeout <sek>`, `--timeout <sek>` oder in `settings.json`.
- Das Modell kann für einen einzelnen Befehl ein eigenes Limit anfordern (Parameter `timeout`),
  höchstens `bash_timeout_max` (Default 3600 s).
- `api_timeout` (Default 600 s): so lange darf eine Modellanfrage ohne Antwort hängen.

## Kontextfenster

Nach jedem Zug zeigt miniCode die Belegung, z.B. `42k / 200k Tokens · 21 %` (mit `~`, wenn der
Anbieter keinen Verbrauch meldet und geschätzt wird). Die Größe des Fensters kommt je Modell aus:

1. `context_windows` in `settings.json`, gesetzt mit `/context <tokens>` für das aktuelle Modell
   (`200000`, `200k`, `1m`; `/context 0` löscht den Eintrag)
2. der API des Anbieters, wo sie das Fenster nennt: Anthropic (Models-API) und OpenAI-kompatible
   Anbieter, deren `/models` ein Feld wie `context_length` liefert (z.B. OpenRouter, OpenUncensored, Venice).
   Azure-Deployments, Foundry, DeepSeek und Z.ai nennen es nicht.
3. sonst `context_window` (Default 200 000)

`/context` ohne Angabe zeigt Fenster, Quelle und Belegung.

Ab `compact_at` (Default 0.75, `0` schaltet ab) lässt miniCode das Modell den Verlauf zusammenfassen
und arbeitet mit der Zusammenfassung weiter, auch mitten in einem Zug und in Subagenten. `/compact`
löst das von Hand aus. Die Zusammenfassung wird ohne Tools und mit begrenzter Ausgabe angefordert
(höchstens ein Viertel des Restfensters), damit sie sicher hineinpasst; der Verlauf davor wird
ersetzt, sodass danach nur die (kleine) Zusammenfassung im Kontext steht. Lehnt ein Anbieter eine
Anfrage als zu lang ab (Fenster kleiner als angenommen), kürzt miniCode alte Tool-Ausgaben, fasst
zusammen und wiederholt den Schritt einmal. `/context` zeigt zusätzlich, wie viele Eingabe-Tokens
der letzten Anfrage aus dem Anbieter-Cache kamen (z.B. `davon 12k aus dem Cache`). Bei Modellen mit
sehr großem Fenster lohnt ein kleinerer Wert über `/context`, weil jeder Schritt den ganzen Verlauf
als Eingabe kostet.

## Sitzung fortsetzen

Sobald ein Prompt fertig gelaufen ist, legt miniCode das Gespräch im Projektverzeichnis unter
`.minicode/sessions/` ab: eine Datei je Gespräch, nur für dich lesbar, eine `.gitignore` im selben
Ordner hält sie aus dem Repository. Es bleiben die letzten 5 Gespräche (`"session_keep"`), das
älteste fällt weg. Beim nächsten Start zeigt eine Zeile die letzte Sitzung:

- `minicode -c` (oder `--continue`) macht mit der letzten weiter, auch mit einmaligem Prompt:
  `minicode -c "weiter"`
- `/resume` zeigt bei mehreren eine Liste zur Auswahl (Enter = die letzte), `/resume 2` nimmt direkt
  die zweitletzte
- `"session_resume": true` in `settings.json` setzt beim interaktiven Start immer die letzte fort
- `"session_save": false` schaltet das Speichern ab

Endet ein Zug vorzeitig (Stopp, Fehler beim Anbieter), bleiben seine fertigen Schritte im Verlauf und
werden gespeichert, siehe „Nutzung“. `/clear` beginnt ein neues
Gespräch in einer neuen Datei. Zwei Terminals im selben Verzeichnis schreiben in getrennte Dateien.
Fortgesetzt wird mit Anbieter, Modell und Denkaufwand der Sitzung; `-p`/`-m`/`-e` legen etwas anderes
fest, solange das Verlaufsformat passt (Claude-Anbieter untereinander, Azure und OpenAI-kompatible
untereinander). Bei
Claude gelten die Denk-Blöcke nur für den unveränderten System-Prompt; hat er sich seit dem Speichern
geändert (Memory, Datum, Einstellungen), setzt miniCode ohne sie fort, Text und Tool-Aufrufe bleiben.

### Mehrere Sessions

Eine Session ist ein Gespräch mit Namen und eigenem Projektordner. Ein miniCode-Prozess hat immer genau eine
geladen; ein Wechsel speichert die aktuelle, wechselt in den Ordner der anderen und lädt deren
Verlauf, Anbieter und Modell. Projekt-Memory, `AGENTS.md`/`CLAUDE.md`, bash und Sandbox gelten dann
für den neuen Ordner. Mehrere
gleichzeitig gibt es über die Fernsteuerung, siehe „Parallele Chats“.

Der Ordner, in dem miniCode gestartet wird, ist der **Startordner**. Neue Sessions laufen dort oder in
einem Unterordner davon, nie darüber; so kann z.B. in `~/projects` eine Haupt-Session laufen und je
Projekt eine Session in `~/projects/<projekt>`.

- `/sessions` zeigt die Sessions unter dem Startordner (● = aktiv) und fragt, wohin; `/sessions 2`
  oder `/sessions api` wechselt direkt (Nummer oder Name)
- `/neu [ordner] [name]`: neue Session, Ordner relativ zum Startordner (`.` = der Startordner selbst,
  ohne Angabe ebenso); ohne Name heißt sie nach der ersten Anweisung
- `/name <text>`: aktuelle Session benennen; der Name steht vorne in der Fußzeile
- `/stopp <nr|name|alle>`: Hintergrund-Chat beenden, auch mitten im Zug (siehe „Parallele Chats“)
- `/schliessen <nr|name>`: Session aus der Liste nehmen, das Gespräch bleibt im Projektordner liegen

Gewechselt wird nur zwischen zwei Zügen (Befehle vom Handy warten, bis der laufende Zug fertig ist).
Angehängte, noch nicht gesendete Bilder bleiben bei ihrer Session. Das Verzeichnis der Sessions liegt
in `~/.minicode/sessions.json`, die Gespräche wie bisher unter `<ordner>/.minicode/sessions/`.
Ältere Gespräche (vor den Sessions) erscheinen nicht in der Liste; `/resume` lädt sie weiterhin in die
aktuelle Session.

In der Web-Oberfläche stehen die Sessions in einer Leiste links: am PC (ab 900 px Breite) fest
eingeblendet (die Dateileiste rechts ab 1200 px) und über das Leisten-Symbol oben links ausblendbar, am Handy als Schublade über dasselbe
Symbol. Antippen einer Session wechselt, der Stift benennt um, ✕ nimmt sie aus der Liste, **+** legt
eine neue an (Ordner aus der Vorschlagsliste, Name optional).

**Mehrere miniCode gleichzeitig** (z.B. zwei tmux-Fenster im selben Startordner) vertragen sich:

- Eine Session ist immer nur in einer Instanz geladen (Sperre unter `~/.minicode/locks/`, die das
  System beim Beenden oder Absturz freigibt). Andere Instanzen zeigen sie in `/sessions` und am Handy
  als „in anderer Instanz offen" und öffnen, benennen oder schließen sie nicht; `-c` und `/resume`
  überspringen sie.
- Jede Session hat ein eigenes Temp-Verzeichnis `/tmp/minicode-<id>`, das bash als `$TMPDIR` (auch
  `TMP`/`TEMP`) bekommt; das Modell wird angewiesen, dort statt mit festen Namen unter `/tmp` zu
  arbeiten. Unbenutzte Temp-Verzeichnisse werden nach 10 Tagen gelöscht.
- `settings.json` und Memory werden unter einer Sperre und atomar geschrieben. `/save` und
  `/connect` übernehmen nur, was diese Instanz geändert hat; Änderungen einer anderen Instanz
  (Favoriten, `/remote setup`, ...) bleiben erhalten.

### Parallele Chats (Handy und Web)

Über die Fernsteuerung laufen mehrere Chats gleichzeitig. Die Instanz im Terminal (**Haupt-Instanz**)
startet für jeden weiteren Chat einen eigenen miniCode-Prozess im Hintergrund:

- **Neuer Chat**, **Temporär** und der Wechsel in der Leiste gehen sofort, auch während ein anderer Chat
  arbeitet. Die Liste zeigt „arbeitet“ und „wartet auf dich“; ist ein anderer Chat fertig oder fragt er
  etwas, erscheint ein Hinweis mit **Öffnen** (oder die Benachrichtigung, wenn eingeschaltet).
- Ein Chat ohne Arbeit beendet sich nach `chat_idle_minutes` (Default 15) und steht dann als „ruht“ da. Der
  Verlauf bleibt lesbar, die nächste Anweisung weckt ihn.
- Höchstens `max_chats` (Default 4, mit dem im Terminal) laufen zugleich, je etwa 60 MB. Der am längsten
  ruhende macht einem neuen Platz; arbeiten alle, sagt die Oberfläche das. `"max_chats": 1` schaltet
  parallele Chats ab.
- Arbeiten zwei Chats im selben Ordner, weist die Oberfläche darauf hin: Sie können sich Dateien
  überschreiben.
- Modell, Denkaufwand und „ohne Rückfrage“ gelten je Chat.
- Endet die Haupt-Instanz, beenden sich die anderen nach ihrem laufenden Zug. Hängt ein Zug (z.B. an einer
  unbeantworteten Rückfrage), läuft der Chat weiter und steht als „arbeitet“ da: dann im Web-UI **Stopp**
  drücken oder in miniCode `/stopp <nr|name>` bzw. `/stopp alle` eingeben (Terminal oder Handy). `/stopp`
  bittet den Chat erst, sich zu beenden, schickt nach 3 s SIGTERM und nach weiteren 5 s SIGKILL; der
  Verlauf bleibt bis zum letzten fertigen Zug. Updates warten, bis kein Chat arbeitet; `/update` geht
  aus jedem Chat.
- Im Terminal wechselt `/sessions` wie bisher die geladene Session. Einen ruhenden Hintergrund-Chat
  übernimmt es dabei, einen arbeitenden nicht.

Technik: `~/.minicode/workers/<session>.json` nennt Prozess und Zustand, die Sperre unter
`~/.minicode/locks/` sagt, ob er noch lebt. `SIGUSR1` beendet einen Hintergrund-Chat, sobald er ruht,
`SIGTERM` sofort. Von Hand: `cat ~/.minicode/workers/*.json` zeigt die Prozess-IDs, `kill <pid>` beendet.

### Temporäre Chats

`/temp [name]` (Web: **Temporär** in der Sessions-Leiste) beginnt einen Chat ohne Projekt, zum Beispiel für
eine schnelle Frage oder eine angehängte Datei. Er bekommt einen eigenen Ordner
`/tmp/minicode-chat-<id>`; dort laufen Befehle, dort liegen seine Dateien und sein Verlauf. Der
Dateibrowser zeigt nur diesen Ordner. Schließen löscht alles, sonst geschieht das nach 10 Tagen ohne
Nutzung. Räumt das System `/tmp` früher auf, etwa beim Neustart des Rechners, ist der Chat ebenfalls weg.

### Plan je Sitzung

Bei umfangreichen Aufgaben (mehrere Dateien, viele abhängige Schritte) legt der Agent zuerst eine
Aufgabenliste an, hakt Schritte ab und passt sie an, wenn sich unterwegs etwas ändert; bei einfachen
Aufgaben nicht. Die Liste liegt neben der Sitzungsdatei (`.minicode/sessions/<sitzung>.plan.md`) und
gehört zu genau diesem Gespräch: `/clear` und ein zweites Terminal bekommen eine eigene, `-c` und
`/resume` arbeiten mit der Liste der fortgesetzten Sitzung weiter. Sie übersteht auch das
Zusammenfassen des Verlaufs. Ist alles erledigt, löscht der Agent sie; fällt eine Sitzung aus den
letzten 5, wird ihr Plan mit entfernt. Das ist eine Anweisung im System-Prompt und kein eigenes Tool,
die Datei schreibt der Agent per bash.

## Sicherheitsprüfung

Jeder Shell-Befehl wird vor der Ausführung eingestuft. Wer prüft, ist wählbar (`/guard`, gespeichert
in `settings.json`):

- `/guard decision [deployment]`: Microsoft-Decision-1 auf dem Azure-Endpunkt (Default, Deployment
  `decision-1`, Antwort in ca. 0,4 s). Braucht die Azure-Zugangsdaten, auch wenn ein anderer Provider
  aktiv ist.
- `/guard <anbieter> [modell]`: ein Sprachmodell eines eingerichteten Anbieters, z.B.
  `/guard anthropic claude-haiku-5-5` oder `/guard deepseek deepseek-flash`. Ohne Modellangabe gilt
  das laufende Modell, wenn es zum selben Anbieter gehört. Ein kleines, schnelles Modell genügt; die
  Prüfung läuft vor jedem neuen Befehl.
- `/guard aus` und `/guard an` schalten die Prüfung ab und wieder ein, `/guard` zeigt den Stand.

Fehlt der Key für die gewählte Prüfung (z.B. kein Azure-Zugang für Decision-1), fragt miniCode beim
Start einmal: mit dem aktuellen Modell prüfen, abschalten oder so lassen. Die Antwort wird
gespeichert; „so lassen" merkt sich `"guard_setup_skipped": true`.

Das Sprachmodell bekommt dieselben Kriterien wie Decision-1 und antwortet mit ja/nein und Kategorie;
`guard_threshold` gilt nur für Decision-1. Kritische Befehle (Löschen nicht temporärer Daten,
Sicherheitsrelevantes, schwer Umkehrbares wie Force-Push, Deploy oder Datenbankänderungen) muss der
Nutzer immer bestätigen, auch mit `--yolo` oder nach „immer akzeptieren". Dort gilt Enter als Nein,
und „immer" wird nicht angeboten. Ist die Prüfung nicht erreichbar oder nicht eingerichtet, wird
ebenfalls gefragt.

Einstellungen in `settings.json`: `"guard"` (an/aus), `"guard_provider"` (`"decision"` oder ein
Anbietername), `"guard_model"` (Deployment bzw. Modell) und `"guard_threshold"` (Default 0.3, die
Wahrscheinlichkeit, ab der bei Decision-1 gefragt wird). Die Prüfung ergänzt die
Sandbox um das, was diese nicht abdeckt (Löschen im Projekt, Netzwerk, Push, Deploy). Das
Überschreiben von Dateien im Projekt gilt als normale Bearbeitung und wird nicht nachgefragt.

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
| `deepseek` | Base-URL (vorbelegt: `https://api.deepseek.com`), API-Key | z.B. `deepseek-v4-pro`, `deepseek-flash` | `DEEPSEEK_API_KEY` |
| `zai` (Z.ai / GLM) | Base-URL (vorbelegt: `https://api.z.ai/api/paas/v4/`), API-Key | z.B. `glm-5.4` | `ZAI_API_KEY` |
| `gemini` (Google) | Base-URL (vorbelegt: `https://generativelanguage.googleapis.com/v1beta/openai/`), API-Key aus Google AI Studio | z.B. `gemini-3.1-pro-preview`, `gemini-3.8-flash` | `GEMINI_API_KEY` |
| `openrouter` | Base-URL (vorbelegt: `https://openrouter.ai/api/v1`), API-Key | `anbieter/modell`, Auswahl: Top 20 nach Beliebtheit | `OPENROUTER_API_KEY` |
| `openuncensored` | Base-URL (vorbelegt: `https://api.openuncensored.com/v1`), API-Key | z.B. `deepseek-v4.1-flash-1214-uncensored`, Auswahl: alle erreichbaren Textmodelle | `OPENUNCENSORED_API_KEY` |
| `venice` (Venice.ai) | Base-URL (vorbelegt: `https://api.venice.ai/api/v1`), API-Key | z.B. `z-ai-glm-5-4`, `venice-uncensored-1-2`, Auswahl: alle Online-Textmodelle mit Tool-Aufrufen | `VENICE_API_KEY` |
| eigener Name | Base-URL, API-Key | Modellname des Anbieters | `<NAME>_API_KEY` |

### Weitere Anbieter (OpenAI-kompatibel)

Jeder Anbieter mit OpenAI-kompatibler Chat-Completions-Schnittstelle lässt sich per API-Key
einbinden. `deepseek`, `zai`, `gemini`, `openuncensored` und `venice` sind vorbelegt: `/connect deepseek` fragt nur noch den Key
(Base-URL und Modell mit Enter übernehmen). Für alle anderen legt `/connect <name>` einen neuen Provider an und
fragt Base-URL (bis vor `/chat/completions`), API-Key und Modell, z.B. `/connect openrouter` mit
`https://openrouter.ai/api/v1`. Danach wechselt man mit `/provider <name>` oder `-p <name>`.

- Die Modelle fragt miniCode beim Anbieter ab (`<Base-URL>/models`, bei DeepSeek also
  `https://api.deepseek.com/models`) und bietet sie zur Auswahl an: bei `/model` ohne Name, in
  `/connect`, im Menü hinter `/model ` als Vorschläge, und nach `/provider <name>`, wenn es das
  bisherige Modell dort nicht gibt. Dasselbe gilt für `anthropic` (Models-API). Azure und Foundry
  liefern keine brauchbare Liste; dort tippt man den Namen. Ein Name lässt sich immer auch direkt
  eingeben.
- **Auswahlliste im Terminal:** ↑/↓ wählen, Enter übernimmt, Tippen filtert die Liste (bei
  OpenRouter: sucht in allen Modellen), Esc lässt das Modell unverändert.
- **Favoriten:** In der Auswahl setzt oder entfernt die **Leertaste** den Favoriten (★) für das
  markierte Modell; am Handy der Stern neben dem Modell. Favoriten stehen bei diesem Anbieter immer
  oben, auch in den Vorschlägen hinter `/model ` und `/sub `, und auch dann, wenn sie nicht in der
  Liste des Anbieters stehen (z.B. ein über die Suche gefundenes OpenRouter-Modell). Gespeichert
  werden sie je Anbieter in `~/.minicode/settings.json` (`favorite_models`). Ohne Auswahlliste
  (keine Terminal-Eingabe) gilt die nummerierte Liste: `*3` schaltet den Favoriten für Nr. 3 um.
- Z.ai dokumentiert keinen Endpunkt für die Modellliste. miniCode versucht die Abfrage trotzdem und
  nimmt sonst die Modelle aus der Z.ai-Doku (`glm-5.4`, `glm-5.3`, `glm-5.3-flash`, ... Stand
  12/2026). Für `glm-5.4` ist das Kontextfenster laut Doku (1M) hinterlegt.
- Das Reasoning dieser Modelle (`reasoning_content`) wird im Verlauf unverändert zurückgegeben,
  damit sie zwischen Tool-Aufrufen weiterdenken können.
- `/effort` geht bei `deepseek`, `zai`, `gemini`, `openuncensored` und `venice` als `reasoning_effort` mit. Bei
  eigenen Anbietern wird es nicht gesendet; `"effort": true` im Eintrag unter `credentials` in
  `settings.json` schaltet es ein.
- Den Token-Verbrauch fragt miniCode bei `deepseek`, `gemini`, `openuncensored` und `venice` ab
  (`stream_options.include_usage`), bei `zai` und eigenen Anbietern wird er geschätzt; `"usage": true`
  im `credentials`-Eintrag schaltet die Abfrage ein, wenn der Anbieter sie unterstützt.
- Z.ai: Der GLM Coding Plan hat eine eigene Base-URL (`https://api.z.ai/api/coding/paas/v4`) und
  eigene Keys; laut Z.ai ist er auf offiziell unterstützte Tools beschränkt.
- Die Sicherheitsprüfung nutzt als Default Microsoft Decision auf Azure. Ohne Azure-Zugang stellt
  man sie mit `/guard <anbieter> <modell>` auf ein Modell des eigenen Anbieters um.

### Gemini

`/connect gemini` fragt nur den API-Key (aus Google AI Studio); Base-URL und Modell mit Enter
übernehmen. Gemini läuft über Googles OpenAI-kompatible Schnittstelle, mit diesen Besonderheiten:

- **Thought Signatures:** Gemini 3 hängt an Tool-Aufrufe eine Signatur (`extra_content.google`) und
  lehnt den nächsten Schritt mit HTTP 400 ab, wenn sie im Verlauf fehlt. miniCode speichert sie und
  schickt sie unverändert zurück, auch in fortgesetzten Sitzungen. Tool-Aufrufe aus einer Sitzung
  eines anderen Anbieters (`/resume` mit `-p gemini`) bekommen den von Google dafür vorgesehenen
  Platzhalter.
- **Modelle:** Die Liste kommt von `<Base-URL>/models`, ohne das Präfix `models/` und nur mit
  Chat-Modellen (ohne Embedding-, Bild-, Audio- und TTS-Modelle).
- **Kontextfenster:** miniCode liest `inputTokenLimit` aus der nativen API
  (`.../v1beta/models/<modell>`).
- **Effort:** Gemini kennt nur `low`, `medium` und `high`. `xhigh` und `max` gehen als `high` mit.
  Wie Google das auf Thinking-Level oder -Budget abbildet, hängt vom Modell ab.
- Das Reasoning bleibt bei Gemini über die Signaturen erhalten. Ein `reasoning_content` wird nicht
  geschickt.

### OpenRouter

`/connect openrouter` fragt nur den API-Key (openrouter.ai → Keys); Base-URL und Modell mit Enter
übernehmen. Alternativ `OPENROUTER_API_KEY` setzen. Modell-IDs haben die Form `anbieter/modell`
(z.B. `anthropic/…`, `google/…`, `openai/…`).

- **Modelle:** `/model` zeigt die **20 beliebtesten** Textmodelle mit Tool-Aufrufen
  (`/models?sort=most-popular&output_modalities=text&supported_parameters=tools`), in dieser
  Reihenfolge, deine Favoriten darüber. Tippt man in der Auswahl, sucht miniCode in allen Modellen
  (Treffer erscheinen unter den passenden der Liste). Jedes andere Modell geht weiterhin mit
  `/model <id>`.
- **Kontextfenster:** aus `context_length` der Modellliste.
- **Denkaufwand:** geht als `reasoning: {"effort": …}` mit; OpenRouter reicht ihn an das Modell
  weiter, Modelle ohne Reasoning ignorieren ihn.
- **Reasoning über Tool-Aufrufe:** Die `reasoning_details` der Antwort (z.B. signierte Gedanken von
  Claude, verschlüsselte von Gemini) setzt miniCode aus den gestreamten Stücken zusammen und schickt
  sie im nächsten Schritt unverändert und in derselben Reihenfolge zurück, auch in fortgesetzten
  Sitzungen.
- **Verbrauch:** kommt mit `usage: {"include": true}` am Ende jeder Antwort (Tokens im Status).
- Als App-Name geht `X-Title: miniCode` mit, sonst nichts über Nutzer oder Projekt.

### OpenUncensored

`/connect openuncensored` fragt Base-URL und API-Key (von openuncensored.com; Schlüssel beginnen mit
`ou-`, Guthaben ist prepaid); Base-URL und Modell mit Enter übernehmen. Alternativ
`OPENUNCENSORED_API_KEY` setzen. Die API ist OpenAI-kompatibel (Chat Completions) und bündelt
Dutzende unzensierte Modelle hinter einem Schlüssel.

- **Modelle:** `/model` zeigt die Textmodelle aus `GET /v1/models`, alphabetisch, deine Favoriten
  darüber. Modelle, die gerade kein Anbieter bedienen kann (`available: false`), fehlen in der
  Auswahl; mit `/model <id>` gehen sie trotzdem. Jedes Modell steht mit seinem Preis je 1M Tokens
  (Eingabe · Ausgabe) in der Auswahl. Tool-Aufrufe reicht die API an die Modelle weiter; manche
  unzensierte Modelle schleifen dabei, die Rangliste auf openuncensored.com nennt dafür Werte.
- **Kontextfenster:** aus `context_length` der Modellliste (bis 1M Tokens).
- **Denkaufwand:** `/effort` geht als `reasoning_effort` mit; die `-thinking`-Varianten sind die
  Denk-Modelle der Liste. Das Reasoning (`reasoning_content`) gibt miniCode wie bei DeepSeek im
  Verlauf zurück.
- **Verbrauch:** Tokens und Kosten je Antwort kommen am Ende mit (`usage.cost` in USD, erscheint im
  Status). Der Preis in der Auswahl ist der des günstigsten Anbieters; weicht die API auf einen
  anderen aus, kann die Abrechnung abweichen.
- **Routing:** die API wählt standardmäßig den günstigsten Anbieter mit mindestens 100 Tokens/s;
  fixes Routing (z.B. `cheapest`, `fastest`) lässt sich im Kontobereich von openuncensored.com je
  Schlüssel einstellen.
- **Bildbearbeitung:** `/bildmodell` wählt ein Editmodell für angehängte Bilder (z.B.
  `qwen-image-3-edit`, `qwen-edit-uncensored`, `seedream-v5-5-edit`; die Auswahl nennt Preis und
  wie viele Referenzbilder das Modell nimmt, die Liste kommt aus `GET /v1/images/models`).
  Angehängte Bilder (bis zu 10, je nach Modell weniger) gehen dann mit der Anweisung an
  `POST /v1/images/edits` statt an das Chat-Modell; `/bildmodell aus` schaltet zurück. Das Ergebnis
  wird im Ordner der Session als `<name>-bearbeitet-<zeit>.<ext>` gespeichert, im Web-UI als Bild
  mit Download-Link angezeigt (im Dateibrowser steht es ebenfalls) und kostet je Bild Guthaben;
  der Chat-Verlauf bleibt unverändert. Ein OpenUncensored-Key muss eingerichtet sein
  (`/connect openuncensored` oder `OPENUNCENSORED_API_KEY`).
- **Bild zu Video:** ein angehängtes Bild wird mit einem Videomodell aus `GET /v1/videos/models`
  animiert (`minimax-h3-chili-image-to-video` 4–15 s mit Ton, `wan-2.2-enhanced-image-to-video`
  5 oder 8 s ohne Ton, `ovi-image-to-video` 5 s mit Ton; Preise 0,13–0,69 $ je Clip). Die API
  animiert genau ein Bild als ersten Frame, ein Endbild gibt es nicht. `/videomodell [name|aus]`
  wählt das Modell, `/video <sek> [1:1|16:9|9:16]` macht die nächste Eingabe mit genau einem
  angehängten Bild (`/bild <pfad>`) zu einem Videoauftrag; im Web-UI geht es unter einem
  angehängten Bild über **Video**. Das Format hat die API
  nicht als Parameter: das Web-UI schneidet das Startbild vor dem Hochladen mittig auf
  720×720, 1280×720 oder 720×1280 zu, im Terminal erledigt das ffmpeg; liefert das Modell ein
  anderes Seitenverhältnis, schneidet miniCode die Ausgabe mit ffmpeg passend zu. Die Auflösung
  ist die Vorgabe des Modells (720p bzw. 768p). `POST /v1/videos` startet den Auftrag, miniCode
  fragt alle 5 s den Status ab (35–70 s, bei Ovi 2–4 min; einzelne Aussetzer
  werden überbrückt; nach einem Abbruch läuft der Auftrag beim Anbieter weiter, `/video holen <id>`
  lädt den Clip später), lädt das MP4 als `<name>-video-<zeit>.mp4` in den Session-Ordner und
  zeigt es im Web-UI als Player mit Download-Link (dort höchstens 64 MB). Abgerechnet wird erst
  bei Fertigstellung; Clips bleiben beim Anbieter 7 Tage.

### Venice

`/connect venice` fragt Base-URL und API-Key (von venice.ai); Base-URL und Modell mit Enter
übernehmen. Alternativ `VENICE_API_KEY` setzen. Die API ist OpenAI-kompatibel (Chat Completions)
und bietet viele unzensierte Modelle, dazu Bildbearbeitung und Bild zu Video.

- **Modelle:** `/model` zeigt die Online-Textmodelle aus `GET /api/v1/models` mit Tool-Aufrufen
  (`supportsFunctionCalling`), alphabetisch, deine Favoriten darüber, jeweils mit Preis je
  1M Tokens. Vorgabe ist `z-ai-glm-5-4` (bei Venice als Code-Modell markiert); `venice-uncensored-1-2`
  ist das am wenigsten eingeschränkte. Jedes andere Modell geht mit `/model <id>`.
- **Venice-Systemprompt:** Venice stellt sonst jeder Anfrage einen eigenen Systemprompt voran;
  miniCode schaltet ihn ab (`venice_parameters.include_venice_system_prompt: false`).
- **Kontextfenster:** aus `availableContextTokens` bzw. `context_length` der Modellliste.
- **Denkaufwand:** `/effort` geht als `reasoning_effort` mit, aber nur bei Modellen, die ihn
  annehmen, und auf die nächste Stufe gebracht, die das Modell kennt (z.B. GLM 5.4: low, high, max).
  Das Reasoning (`reasoning_content`) gibt miniCode im Verlauf zurück.
- **Verbrauch:** Tokens und Kosten (`cost.usd` im letzten Stream-Teil) erscheinen im Status.
- **Bildbearbeitung:** Mit Venice-Key stehen die Venice-Editmodelle (`GET /models?type=inpaint`,
  z.B. FireRed, Qwen Edit Uncensored, Seedream, Nano Banana) in `/bildmodell` und im Web-UI unter
  **Bearbeiten**, als `venice/<id>` und mit „(Venice)" im Namen, neben denen von OpenUncensored.
  Ein Bild geht an `POST /image/edit`, mehrere an `POST /image/multi-edit` (bis zu 10, je nach
  Modell weniger). miniCode schickt `safe_mode: false`, damit Venice nichts weichzeichnet; tut es
  das doch, steht es in der Ergebniszeile. Preis je Bild steht in der Auswahl.
- **Bild zu Video:** Die Venice-Videomodelle für Bild zu Video (`GET /models?type=video`, ohne
  Referenz- und Mehrwinkel-Modelle, z.B. Wan, Kling, Seedance, MiniMax H3, Pixverse) stehen als
  `venice/<id>` in `/videomodell` und im Web-UI unter **Video**. Längen und Auflösungen kommen aus
  der Modellliste (Vorgabe 720p bzw. 768p, sonst die erste), Clips bis 60 s.
  - **Endbild:** Modelle, deren Beschreibung ein Endbild nennt (z.B. MiniMax H3 Chili, Kling 4,
    Seedance 2.6, Wan 2.7), nehmen ein zweites angehängtes Bild als letzten Frame
    (`end_image_url`); Übergangsmodelle (`pixverse-…-transition`, `flux-3-first-last-frame-to-video`)
    brauchen beide Bilder. Im Web-UI hängt man zwei Bilder an (das erste ist der Start) und wählt
    **Video**: die Liste zeigt dann nur Modelle mit Endbild (Zusatz „· Endbild“) und wählt eines
    davon aus; mit einem Bild fehlen die Übergangsmodelle. Im Terminal hängt man zwei Bilder an
    (`/bild start.png ende.png`). Beide werden auf das gewählte Format zugeschnitten. Welche Modelle
    ein optionales Endbild nehmen, nennt Venice nur in der Modellbeschreibung (die Übergangsmodelle
    führt der Modellkatalog der Doku als `endImage`); miniCode liest es dort heraus.
  - **Ablauf:** miniCode fragt zuerst den Preis ab (`POST /video/quote`, erscheint nach dem Clip in der
    Ergebniszeile), reiht den Auftrag ein (`POST /video/queue`), fragt alle 5 s nach
    (`POST /video/retrieve`), speichert das MP4 wie bei OpenUncensored und gibt den Clip danach bei
    Venice frei (`POST /video/complete`). Nach einem Abbruch lädt `/video holen venice/<id>` den Clip
    später. Das Format geht als `aspect_ratio` nur an Modelle, die es kennen; sonst bestimmt es das
    zugeschnittene Startbild.

### Azure-Schnittstelle

Für `azure` nutzt miniCode bevorzugt die Responses-API, weil dort das Reasoning über Tool-Aufrufe
hinweg erhalten bleibt. Lehnt ein Deployment sie ab (HTTP 400/404/405/501 vor der ersten Ausgabe) und
klappt derselbe Aufruf über Chat Completions, stellt miniCode automatisch um und merkt sich das
Deployment in `azure_chat_only`. Erzwingen lässt sich das in `settings.json` mit
`"azure_api": "responses"` oder `"chat"` (Default `"auto"`). Um Responses erneut zu probieren, den
Eintrag aus `azure_chat_only` löschen.

## Fernsteuerung (Handy)

miniCode lässt sich vom Handy aus bedienen, ohne am Home-Server eine Firewall zu öffnen. Dazwischen
sitzt ein kleines Relay (PHP + SQLite) auf dem eigenen Webserver; miniCode baut nur **ausgehende**
HTTPS-Verbindungen dorthin auf.

```
Handy (Browser) ──HTTPS──> Relay (VPS, /data/database.sqlite) <──HTTPS, nur ausgehend── miniCode (LXC)
```

- Was im Terminal erscheint, erscheint auch auf dem Handy (Text des Modells, Tool-Aufrufe, Ergebnisse).
- Vom Handy kommen Anweisungen, Antworten auf Rückfragen (bash bestätigen/ablehnen, „immer“,
  kritische Befehle, `ask_user`) und **Stopp** (wie Ctrl+C).
- Rückfragen lassen sich am Terminal **oder** auf dem Handy beantworten, was zuerst kommt, gilt.
  Ein Prompt vom Handy unterbricht die Eingabezeile, angefangener Text bleibt erhalten.
- Laufen mehrere miniCode-Instanzen, wählt man sie oben in der Oberfläche aus (Verzeichnis · Host).
- Slash-Befehle gehen auch vom Handy (`/model`, `/effort high`, `/clear`, `/compact`, `/resume` …);
  Auswahllisten wie bei `/model` oder `/resume` erscheinen dort als Knöpfe. Nur am Terminal gehen
  `/connect` (Zugangsdaten), `/remote` und `/exit`. Am Terminal getippte Slash-Befehle erscheinen
  auch auf dem Handy.
- Tippt man in der Oberfläche `/`, öffnet sich wie im Terminal ein Menü mit den Slash-Befehlen und
  danach mit den möglichen Werten (Modelle, Denkaufwand, Anbieter, an/aus …). Antippen übernimmt;
  am PC wählen die Pfeiltasten, Tab oder Enter übernimmt, Esc schließt. miniCode schickt die Liste
  mit seinem Zustand mit, sie passt also immer zur laufenden Version und zum aktuellen Anbieter.
- Über der Eingabe zeigt eine Zeile wie im Terminal, was gerade läuft (z.B. `⠼ bash sleep 30 3s`).
- Die Oberfläche ist wie eine Chat-App aufgebaut: eigene Anweisungen als Blasen rechts, Antworten
  darunter, Rückfragen als Karte über dem Eingabefeld. An jeder Anweisung stehen **Kopieren** und **Noch
  einmal** (holt sie samt Bildern zurück ins Feld), unter jeder Antwort Kopieren, Dauer und Uhrzeit, nach
  einem Abbruch auch **Weiter**. In den Einstellungen (Zahnrad oben rechts) unter **Darstellung** lassen
  sich **Schriftgröße** (12–26 px, am PC auch Strg/Cmd + Plus/Minus/0) und **Design** (System, Hell,
  Dunkel) einstellen; beides merkt sich der Browser.
- **Modell** unter dem Eingabefeld öffnet die Auswahl: Modell (Suche, Favoriten mit Stern, Preise),
  Denkaufwand, „Befehle vorher bestätigen“ und Anbieter. Orange heißt: Befehle laufen ohne Rückfrage.
  Die Zeile unter dem Session-Namen zeigt Kontext und Kosten; Antippen nennt Details und bietet
  **Zusammenfassen** und **Verlauf leeren**.
- **Tastatur am PC:** Strg+K Modell, Strg+B Sessions, ↑ im leeren Feld holt die letzte Anweisung,
  Losschreiben landet immer im Eingabefeld.
- **Markdown:** Text des Modells zeigt das Handy formatiert an (Überschriften, fett/kursiv, Listen
  mit Aufgaben-Häkchen, Tabellen, Zitate, Links, Codeblöcke mit „Kopieren“), auch schon beim
  Streamen. Tool-Aufrufe und Befehlsausgaben bleiben Terminaltext. miniCode markiert dazu Text des
  Modells (`md: true`); der Renderer (`public/markdown.js`) baut DOM-Knoten statt HTML, eingebettetes
  HTML erscheint als Text, Links nur mit `http`/`https`.
- **Arbeitsschritte:** Jeder Tool-Aufruf ist eine Zeile mit Zustand und Dauer. Antippen zeigt den ganzen
  Befehl und die Ausgabe (bis 8 000 Zeichen, mehr als im Terminal). Blöcke ab drei Schritten klappen ein,
  sobald die Antwort kommt. miniCode meldet dafür die Ereignisse `step` und `result`.
- **Dateinamen in Antworten** (`src/Cart.php:41`) öffnen die Datei an der genannten Zeile.
- **Dateien anhängen:** 📎 nimmt neben Bildern jede Datei bis 64 MB (höchstens 10 je Anweisung). miniCode
  legt sie im Temp-Ordner der Session ab und nennt dem Modell den Pfad.
- **Dateien:** Rechts im Bild zeigt ein kleiner Dateibrowser den Ordner der aktiven Session (nur
  unterhalb des Startordners): Ordner antippen zum Hineinwechseln, über die Pfadleiste oder ↑ wieder
  heraus; › im Kopf der Leiste klappt sie ein, der Ordnerknopf in der Kopfzeile wieder aus (am
  Handy ist sie eine Schublade von rechts), ↻ lädt neu, ⬆ lädt eine oder mehrere Dateien (je bis
  64 MB) in den gerade offenen Ordner. Vorhandene Namen werden nicht überschrieben, sondern als
  `name-1.ext` abgelegt; die Dateien gehen zuerst ans Relay (wie Bilder nach 10 Tagen gelöscht) und
  werden dann von miniCode in den Ordner geschrieben (Befehl `upload`). Ein Tipp auf eine Datei
  zeigt einen kleinen Spinner, bis die Antwort da ist, dann: Textdateien in Code-Ansicht (höchstens
  60 000 Zeichen, größere gekürzt), `.md`-Dateien gerendert, `.html`-Dateien als Seitenvorschau
  (in einer
  sandbox-iframe: Skripte aus, kein Zugriff auf die Oberfläche), Bilder in der Lightbox,
  Videos (`.mp4`, `.m4v`, `.mov`, `.webm`, bis 64 MB) in einem Player mit Steuerung, Binärdateien
  nur mit Hinweis und Download. Herunterladen: ⤓ in der Liste oder im Vorschaufenster (miniCode
  lädt die Datei dafür ans Relay, höchstens 20 MB; Videos aus der Vorschau gehen direkt vom Relay
  aus, bis 64 MB; alles dort wie Bilder nach 10 Tagen gelöscht). Auf iPhone/iPad (auch als
  installierte App) und Android öffnet **Herunterladen** bzw. ⤓ den Teilen-Dialog (In Fotos sichern,
  In Dateien sichern, iMovie …), statt die Oberfläche zu verlassen; Abbrechen führt zurück. Löschen:
  Papierkorb in der Liste, mit **Rückgängig** – nur Dateien im Ordner der aktiven Session und nicht in
  `.minicode`. Gelöschte Dateien liegen 10 Tage in `~/.minicode/trash`. Was die Sandbox ausblendet
  (`~/.minicode`, `sandbox_hide`), zeigt auch der Dateibrowser nicht. miniCode liest, schreibt und löscht die Dateien selbst (Befehle
  `files`/`file`/`download`/`delete`/`restore`/`upload` über das Relay).
- **Als App (PWA):** Die Oberfläche lässt sich auf den Startbildschirm legen und läuft dann in einem
  eigenen Fenster ohne Browserleiste. Android/Chrome und PC (Chrome, Edge): Menü → **App** →
  „Als App installieren“ (oder das Installieren-Symbol in der Adressleiste). iPhone/iPad: in Safari
  „Teilen“ → „Zum Home-Bildschirm“; das Menü zeigt den Hinweis. Ein Service Worker (`public/sw.js`)
  hält nur die Oberfläche vor, nie `/api` oder `/auth`; ohne Netz startet die App mit Hinweis und
  verbindet sich wieder, sobald das Netz da ist. Die Anmeldung bleibt über den dauerhaften Cookie
  erhalten. In der iPhone-App geht die Spracherkennung des Browsers nicht; das Diktieren nimmt dort
  automatisch den Server-Weg, wenn `TRANSCRIBE_API_KEY` gesetzt ist.
- Am PC sendet **Enter**, **Shift+Enter** oder **Strg+Enter** macht eine neue Zeile. Am Handy ist
  Enter der Zeilenumbruch, gesendet wird mit dem Knopf.
- Ausgaben und Eingaben kommen nach Bruchteilen einer Sekunde an. Das Relay antwortet auf jede
  Abfrage sofort, Browser und miniCode fragen nach kurzer Pause wieder nach: 0,4 s, solange nur ein
  Nutzer eine miniCode-Instanz verbunden hat, je weiterem Nutzer 0,5 s mehr, höchstens 2 s
  (`RELAY_RETRY_MIN_MS`, `RELAY_RETRY_MAX_MS`). So belegt keine Anfrage länger als
  ein paar Millisekunden einen PHP-Thread; mit Long-Polling (eine Anfrage wartet bis zu 20 s auf
  Neues) standen bei wenigen Threads alle anderen Anfragen sekundenlang an. Wer dem Container
  genug Threads gibt (`FRANKENPHP_CONFIG=num_threads 32`), kann mit `RELAY_WAIT_SECONDS=20` wieder
  Long-Polling einschalten. Tabs im Hintergrund fragen nicht nach. Ist die gewählte Instanz getrennt,
  fragt die Oberfläche nur noch alle 8 s; im Leerlauf wächst der Abstand bis auf 2 s.
- Der Verlauf zeigt zuerst die letzten 600 Ereignisse. Gibt es ältere, steht über dem Verlauf
  **↑ Älter laden** (je 300 weitere); die Scrollposition bleibt dabei erhalten.
- miniCode hält dauerhafte Verbindungen zum Relay offen (DNS und TLS nur einmal) und probiert beim
  Verbinden IPv6 und IPv4 mit kurzem Zeitlimit durch. `/remote` zeigt, wie lange eine Anfrage ans
  Relay im Mittel dauert.
- Prompts, die während eines Zugs kommen, laufen danach der Reihe nach. Sie stehen über dem
  Eingabefeld als „Wartet“ und lassen sich mit ✕ zurücknehmen; der Text kommt dann zurück ins Feld.
- **Benachrichtigungen** (Einstellungen → Benachrichtigungen): Web Push, wenn eine Rückfrage länger als
  ein paar Sekunden offen ist oder ein Zug von mindestens 20 s endet. Wer die Session gerade ansieht,
  bekommt nichts. In der Nachricht stehen der Name der Session und bei `ask_user` die Frage, nie der
  Text eines Befehls. Auf iPhone/iPad geht es nur als App auf dem Home-Bildschirm. Der Schlüssel
  (VAPID) entsteht beim ersten Gebrauch und liegt in der Datenbank; einzurichten ist nichts.
- **Entwürfe:** Angefangener Text gehört zu seiner Session, bleibt beim Wechsel dort liegen und übersteht
  das Neuladen. Solange etwas angefangen ist, wechselt die Oberfläche nicht von selbst zu einer anderen
  Instanz.
- Befehle verfallen, wenn miniCode sie nicht innerhalb von 5 Minuten abholt oder nach einem Absturz neu
  gestartet wurde; der Verlauf nennt sie dann als „nicht zugestellt“.
- **Mehrere Nutzer:** Anmeldung mit Google. Jeder sieht und steuert nur die miniCode-Instanzen der
  Geräte, die er selbst verknüpft hat.
- **Diktieren:** Mikrofon-Knopf neben dem Eingabefeld (siehe unten).
- **Bilder:** Büroklammer 📎 im Eingabefeld, am PC auch Einfügen (Strg+V) oder Hineinziehen
  (siehe unten). Ist ein Bild angehängt, wählt man darunter, was damit geschieht:
  - **Fragen** (Vorgabe): geht an das Chat-Modell. Die Liste zeigt die Bild-verstehenden Chatmodelle des
    Anbieters (bis zu 20); ein anderes gilt ab dann für die ganze Session.
  - **Bearbeiten** und **Video** (nur mit OpenUncensored- oder Venice-Zugang): Modell, bei Video auch Länge, Format mit
    Vorschau des Ausschnitts, dazu der Preis. Vorgeschlagen wird das Format, das am wenigsten abschneidet.

  Die Wahl gilt für genau eine Anweisung, danach steht wieder **Fragen**: Ein Bild geht nie unbemerkt an
  ein kostenpflichtiges Modell. Das zuletzt benutzte Modell merkt sich der Browser. Unter einem
  bearbeiteten Bild geht es mit **Weiter bearbeiten**, **Als Video** oder **Dazu fragen** direkt weiter;
  **Noch einmal** an einer Anweisung holt Bilder, Text und Einstellungen zurück ins Eingabefeld.

### Nutzer und Freigabe

- Angemeldet wird mit Google. Wer in `ADMIN_EMAILS` steht, ist sofort freigeschaltet.
- Alle anderen landen nach der ersten Anmeldung auf einer Warteseite. Ein Admin sieht sie in den
  Einstellungen (Zahnrad oben rechts, Punkt bei Wartenden) unter **Nutzer** und kann sie **freigeben** oder **sperren**.
  Die Warteseite fragt selbst alle 10 s nach und wechselt nach der Freigabe ohne Neuladen in die Oberfläche.
- Sperren beendet die Sitzungen des Nutzers und hebt alle seine Geräte-Verknüpfungen auf.
  Admins aus `ADMIN_EMAILS` lassen sich in der Oberfläche nicht ändern.

### Relay einrichten (VPS, wie officeManager)

Das Repo ist zugleich die App für die Plattform auf dem VPS, aufgebaut wie officeManager:
Document-Root `public/`, Code in `relay/`, Migrationen in `migrations/` (`NNN_name.sql`, Tabelle
`schema_migrations`, `php bin/migrate.php`), Daten nur in `APP_DATA_DIR` (`/data/database.sqlite`),
Health-Check `GET /health` (200, wenn die Datenbank antwortet), Deploy über
`.github/workflows/deploy.yml` bei jedem Push auf `main` (derselbe Workflow wie bei officeManager).
Die Kommandozeile liegt getrennt in `cli/` und landet zwar im Container, wird dort aber nie
ausgeführt oder ausgeliefert.

1. Auf dem VPS: `sudo app new` (z.B. App `minicode`, Domain `code.<domain>`), die ausgegebenen
   Secrets `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS`, `DEPLOY_SSH_KEY` im GitHub-Repo eintragen und den
   Lese-Schlüssel unter *Deploy keys* hinterlegen.
2. Google-Anmeldung anlegen: [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
   → *Anmeldedaten* → *OAuth-Client-ID* (Typ *Webanwendung*), autorisierte Weiterleitungs-URI
   `https://code.<domain>/auth/callback`. Beim ersten Mal fragt Google nach dem
   OAuth-Zustimmungsbildschirm (Typ *Extern*, Bereiche `openid`, `email`, `profile` genügen).
3. `.env` der App nach [`docker/env.example`](docker/env.example) füllen:
   - `APP_DATA_DIR=/data`, `APP_URL=https://code.<domain>`, `PHP_INI_SCAN_DIR=:/app/docker/php`
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` aus Schritt 2
   - `ADMIN_EMAILS`: die eigene Google-Adresse (mehrere kommagetrennt)
   - optional `TRANSCRIBE_API_KEY` (und `TRANSCRIBE_MODEL`, `TRANSCRIBE_BASE_URL`,
     `TRANSCRIBE_LANGUAGE`) fürs Diktieren über den Server
4. Push auf `main` (oder `sudo app deploy minicode`). Die Tabellen legt `php bin/migrate.php` an;
   fehlen sie, legt das Relay sie beim ersten Aufruf selbst an.

Ohne die Deploy-Secrets schlägt der Deploy-Schritt des Workflows bei jedem Push fehl; die Prüfungen
laufen trotzdem. Deshalb Schritt 1 erledigen, **bevor** das erste Mal auf `main` gepusht wird.

Das Relay antwortet auf Abfragen sofort (Kurz-Polling, alle 0,4 s); keine Anfrage hält einen
PHP-Thread fest. Long-Polling lässt sich mit `RELAY_WAIT_SECONDS` einschalten, braucht dann aber
deutlich mehr Threads (`FRANKENPHP_CONFIG`, siehe `docker/env.example`), sonst stauen sich Anfragen.
Danach prüfen, ob der Container sauber startet (`sudo app errors minicode`).

Lokal testen wie auf dem Server:

```bash
composer install --no-dev
docker run --rm -p 8080:8080 -e SERVER_NAME=:8080 -e APP_DATA_DIR=/data -e APP_URL=http://localhost:8080 \
  -e PHP_INI_SCAN_DIR=:/app/docker/php -e ADMIN_EMAILS=ich@gmail.com \
  -e GOOGLE_CLIENT_ID=… -e GOOGLE_CLIENT_SECRET=… \
  -v "$PWD":/app:ro -v "$PWD/.localdata":/data dunglas/frankenphp:1-php8.4
# Migrationen im laufenden Container: docker exec <container> php /app/bin/migrate.php
```

Ohne Docker (Google braucht in beiden Fällen einen OAuth-Client mit `http://localhost:8080/auth/callback`):

```bash
composer install
APP_DATA_DIR=$PWD/storage APP_URL=http://localhost:8080 ADMIN_EMAILS=ich@gmail.com \
  GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… php -S localhost:8080 -t public public/index.php
```

Tests (laufen auch vor jedem Deploy, bis auf den Browsertest):

```bash
composer install && vendor/bin/phpunit      # Relay über HTTP
python -m unittest discover tests           # Kommandozeile, braucht die Pakete aus cli/pyproject.toml
python tests/browser/ablauf.py              # CLI, Relay und Browser zusammen, braucht playwright;
                                            # ebenso chat.py, bilder.py und parallel.py
```

Für automatische Tests lassen sich die Google-Endpunkte mit `GOOGLE_AUTH_ENDPOINT` und
`GOOGLE_TOKEN_ENDPOINT` auf einen Mock umbiegen.

### miniCode verknüpfen

```bash
minicode            # dann: /remote setup
minicode --remote   # beim Start verbinden
```

`/remote setup` fragt nach der Relay-URL (muss `https://` sein, `http://` nur für localhost) und
zeigt dann einen Code (z.B. `K7PX-3MQA`, 10 Minuten gültig) und einen Link. Den Link auf dem Handy öffnen oder den Code im Menü unter **Gerät verknüpfen**
eingeben; danach bekommt miniCode sein eigenes Geräte-Token, speichert es und verbindet sich.

- `/remote` zeigt den Zustand, `/remote an` / `/remote aus` schalten um, `/remote setup` verknüpft neu.
- `"remote": true` in `settings.json` verbindet bei jedem interaktiven Start.
- Die Fußzeile zeigt 📱 (verbunden) bzw. „📱 getrennt“. Bricht die Verbindung ab, puffert miniCode
  die Ausgaben und verbindet sich selbst neu.
- Im Menü unter **Meine Geräte** sieht man alle Verknüpfungen und kann sie **entfernen**: Das Token
  wird ungültig, laufende Instanzen werden getrennt und melden „nicht (mehr) verknüpft“.
- Ein Gerät gehört immer zu genau einem Nutzer. Mehrere Instanzen auf demselben Gerät (z.B. in
  verschiedenen Projekten) teilen sich das Token und erscheinen einzeln in der Auswahl.

Im LXC am besten in `tmux` starten (`tmux new -s code`, dann `minicode --remote`): Man kann am
Terminal und am Handy arbeiten. Ohne Terminal geht es auch, z.B. als systemd-Dienst
(`StandardInput=null`, `WorkingDirectory=` auf das Projekt, `ExecStart=… minicode --remote`): Dann
kommen Prompts und Antworten nur vom Handy; `systemctl stop` meldet die Instanz sauber ab.

### Diktieren

Der Mikrofon-Knopf 🎤 neben dem Eingabefeld fügt Gesprochenes an der Stelle des Textes ein; man kann
es vor dem Senden noch korrigieren. Zwei Wege, im Menü unter **Diktieren** wählbar (nur wenn beide
verfügbar sind):

- **Browser (live):** Spracherkennung des Browsers (Chrome, Safari), Text erscheint beim Sprechen.
  Kostet nichts, die Sprache verarbeiten aber Google bzw. Apple. Klappt sie nicht (z.B. als
  Homescreen-App auf dem iPhone), schaltet die Oberfläche auf den Server-Weg um.
- **Server (Aufnahme):** nimmt bis zu 5 Minuten auf, das Relay schickt die Aufnahme an einen
  OpenAI-kompatiblen Transkriptionsdienst (`/audio/transcriptions`, Standard `whisper-1`, Sprache
  `de`). Nur verfügbar, wenn `TRANSCRIBE_API_KEY` gesetzt ist; kostet je Minute beim Anbieter.

Das Mikrofon braucht HTTPS (auf `localhost` geht es auch so).

### Bilder

Screenshots und Fotos gehen mit der Anweisung ans Modell, bis zu 10 je Anweisung. Das Modell muss
Bilder verstehen (Claude, GPT, Gemini, viele OpenRouter-Modelle). Lehnt der Anbieter sie ab,
ersetzt miniCode sie durch einen Hinweis, meldet das und schickt die Anweisung ohne Bilder noch
einmal.

- **Handy/Browser:** 📎 im Eingabefeld (Galerie oder Kamera), am PC auch Einfügen aus der
  Zwischenablage (Strg+V) oder Hineinziehen. Die Oberfläche verkleinert Bilder vorher auf höchstens
  1568 px an der längsten Seite und speichert sie neu (ohne EXIF/GPS); kleine Screenshots bleiben
  unverändert PNG. Vorschau mit × zum Entfernen; in der Blase der Anweisung erscheinen die Bilder
  klein, Antippen zeigt sie groß. Senden geht auch nur mit Bild, ohne Text (mit gewähltem
  Bildmodell ist eine Anweisung nötig). Unter den Anhängen
  wählt man **Fragen**, **Bearbeiten** oder **Video**, siehe oben; das Startbild eines Videos schneidet
  der Browser passend zu.
- **Terminal:** `/bild <pfad> [pfad …]` hängt Bilder an die nächste Eingabe (Pfade mit Leerzeichen in
  Anführungszeichen; eine Datei ins Terminal ziehen fügt ihren Pfad ein), `/bild` zeigt sie,
  `/bild weg` entfernt sie. Die Fußzeile zeigt `📎 2`. Ohne Pillow werden große Bilder nicht
  verkleinert, sondern abgelehnt.
- **Das Modell selbst:** Tool `view_image <pfad>` für Bilder im Projektverzeichnis, in `/tmp` und in
  `~/.minicode/images`, z.B. einen Screenshot, den es mit Playwright erzeugt hat. Andere Orte
  erreicht es nur, indem es die Datei mit bash dorthin kopiert (mit den üblichen Rückfragen).
- **Nur für einen Zug:** Nach dem Zug ersetzt miniCode jedes Bild im Verlauf durch einen Platzhalter
  mit dem Pfad seiner Kopie (`[Bild nicht mehr im Verlauf – erneut ansehen: view_image
  ~/.minicode/images/….png]`). Folgende Anfragen schicken die Bilddaten also nicht immer wieder mit,
  gespeicherte Sitzungen enthalten keine Bilder, und das Modell kann ein Bild bei Bedarf erneut
  ansehen.
- **Bilder von miniCode am Handy ansehen:** Nennt der Verlauf eine Bilddatei (`shots/home.png`,
  `/tmp/minicode-…/screenshot.png`, auch in `Code` oder in einer Befehlsausgabe), ist der Pfad im
  Web-UI anklickbar (🖼). Erst der Klick lässt miniCode die Datei hochladen (verkleinert auf höchstens
  2560 px), dann zeigt die Großansicht sie. Relative Pfade gelten im Ordner der aktiven Session;
  erlaubt sind wie bei `view_image` nur Projektverzeichnis, `/tmp` und `~/.minicode/images`. Jeder Klick
  lädt die Datei neu, ein neu erzeugter Screenshot unter gleichem Namen erscheint also aktuell. Das
  geht nur, solange miniCode verbunden ist.

Wo die Bilder liegen und wann sie gelöscht werden:

| Ort | Inhalt | gelöscht |
|---|---|---|
| Relay: `/data/uploads/<uid>/image.<png\|jpg\|webp\|gif>`, Tabelle `uploads` | hochgeladene Bilder (vom Handy und von miniCode fürs Handy), Videos und Dateien aus dem Dateibrowser; die Tabelle verknüpft Ordner und Nutzer | nach 10 Tagen (Zeile und Ordner) |
| miniCode: `~/.minicode/images/` | verkleinerte Kopien (vom Handy, `/bild`) | nach 10 Tagen, beim Start und danach stündlich |

- Das Relay prüft das Format am Dateianfang (PNG, JPEG, WebP, GIF), höchstens 8 MB und 10000 px je
  Seite. Eine Zählbremse für Uploads gibt es nicht, nur einen Upload-Speicher je Nutzer
  (`UPLOAD_QUOTA_MB` in der `.env`, Vorgabe 1000 MB, für Bilder, Videos und Dateien zusammen). Ist er
  voll, löscht das Relay die ältesten Uploads des Nutzers, bis die neue Datei passt, und meldet es:
  im Web-UI als Hinweis (wie viele Dateien und MB), bei Uploads von miniCode im Terminal und im
  Verlauf am Handy. Unabhängig davon verschwindet jeder Upload nach 10 Tagen. Ein Bild sehen nur sein
  Nutzer (`GET /api/upload?id=…`) und dessen verknüpfte miniCode-Geräte
  (`GET /api/agent/upload?id=…`); Anweisungen nehmen nur eigene Bild-ids an. miniCode lädt Bilder
  fürs Handy mit `POST /api/agent/upload` hoch, mit denselben Prüfungen und Grenzen.
- `~/.minicode/images` ist für bash in der Sandbox ausgeblendet (wie der ganze Ordner `~/.minicode`);
  nur miniCode selbst liest dort.
- Ältere miniCode-Versionen kennen keine Bilder; die Oberfläche zeigt 📎 erst, wenn die verbundene
  Instanz sie unterstützt.

### Sicherheit

- Handy: Google-Anmeldung (Authorization Code mit PKCE, `state` und `nonce` geprüft, nur bestätigte
  E-Mail-Adressen), danach ein Sitzungs-Cookie (`HttpOnly`, `Secure`, 30 Tage, `SESSION_DAYS`).
  Schreibende Aufrufe brauchen zusätzlich einen eigenen Header (kein CSRF).
- miniCode: eigenes Geräte-Token je Verknüpfung (Bearer, auf dem Server nur als Hash gespeichert).
  Der Verknüpfungs-Code gilt 10 Minuten und nur einmal; nach 10 falschen Codes je Nutzer ist 15
  Minuten Pause. Nur Codes bestätigen, die man gerade selbst im eigenen Terminal sieht.
- Wer freigegeben ist, kann über **seine** verknüpften miniCode-Instanzen Befehle auf dem jeweiligen
  Rechner ausführen lassen, nicht über fremde. Die Rückfragen vor bash-Befehlen und die
  Sicherheitsprüfung gelten weiter; „Immer“ auf dem Handy schaltet die Rückfragen wie `a` am
  Terminal für die Sitzung ab.
- Der Token liegt im Klartext in `~/.minicode/settings.json` (Modus 600, in der Sandbox ausgeblendet).
- Cloudflare sieht den Verkehr im Klartext (wie bei allen Apps hinter dem Tunnel).

## Nutzung

```bash
minicode                                   # interaktiv
minicode -p foundry -m claude-opus-5-5 -e high
minicode --yolo "fix die failing tests"    # einmaliger Prompt
```

Im REPL öffnet `/` ein Auswahlmenü mit allen Befehlen: weitertippen filtert, Pfeiltasten oder Tab
wählen, Enter übernimmt. Bei `/effort`, `/provider`, `/connect`, `/model` und `/sub` schlägt das Menü
auch die Argumente vor, und ein eindeutiger Anfang genügt (`/eff high`). Die Fußzeile der Eingabe
zeigt Modell, Belegung des Kontextfensters und alles, was vom Normalfall abweicht (z.B. „ohne
Rückfrage"); `/status` zeigt alle Einstellungen. Alt+Enter fügt einen Zeilenumbruch ein, die
Eingaben stehen als Verlauf in `~/.minicode/history`.

Befehle:

- `/connect [provider]`: Zugangsdaten und Modell eingeben und speichern
- `/model <name>`, `/effort low|medium|high|xhigh|max`: wechseln, der Verlauf bleibt erhalten
- `/provider <p>`: Provider wechseln (neues Gespräch); `/connect <neuer-name>` legt einen an
- `/sub <modell|-> [effort]`: Modell und Effort der Subagenten
- `/suche [brave|marginalia|an|aus]`: Websuche, Keys eintragen (siehe „Websuche“)
- `/timeout <sek>`: Zeitlimit je bash-Befehl
- `/context [tokens]`, `/compact`: Kontextfenster zeigen oder je Modell festlegen, Verlauf zusammenfassen
- `/resume [nr]`: gespeicherte Sitzung dieses Verzeichnisses fortsetzen
- `/sessions [nr|name]`, `/neu [ordner] [name]`, `/name <text>`, `/schliessen <nr>`: mehrere
  Sessions (siehe „Mehrere Sessions")
- `/bild <pfad …>`, `/bild weg`: Bilder an die nächste Eingabe hängen bzw. wieder entfernen
- `/bildmodell [name|aus]`: Bildmodell (OpenUncensored oder Venice, `venice/<id>`) wählen, mit dem angehängte Bilder bearbeitet
  werden (`/bildmodell` ohne Name zeigt die Auswahl); `aus` schickt Bilder wieder ans Chat-Modell. Gilt fürs
  Terminal; am Handy wählt man je Anweisung
- `/videomodell [name|aus]`: Videomodell für Bild zu Video wählen (OpenUncensored oder Venice,
  `venice/<id>`); `/video <sek> [1:1|16:9|9:16]` macht die nächste Eingabe mit einem angehängten Bild
  (Venice: ein zweites als Endbild) zum Videoauftrag, `/video aus` nimmt ihn zurück
- `/remote [an|aus|setup]`: Fernsteuerung übers Handy (siehe oben)
- `/yolo [an|aus]` (an = ohne Rückfrage), `/memory`, `/save` (Einstellungen als Default), `/clear`, `/exit`

Jeder Tool-Aufruf erscheint als eine Zeile (`● bash  befehl`), darunter die ersten Zeilen der
Ausgabe. Vor einer Rückfrage steht der ganze Befehl. Subagenten zeigen nur ihre Befehle.

Solange etwas läuft, zeigt die unterste Zeile mit Spinner und Sekundenzähler, was gerade passiert
(Modell denkt nach, laufender bash-Befehl, je Subagent eine Angabe).

Ctrl+C bricht den laufenden Zug ab (auch laufende Subagenten und deren Prozesse). Was der Zug schon
getan hat, bleibt im Verlauf, dazu ein Hinweis auf den Abbruch: Das Modell kennt so seine
Dateiänderungen, und „weiter“ setzt fort. Dasselbe gilt bei Fehlern des Anbieters. Ganz verworfen wird
der Zug nur, wenn noch nichts passiert war, das Modell die Anfrage ablehnt oder der Verlauf nicht mehr
ins Kontextfenster passt. Mehrzeilig eingefügter Text wird als eine Eingabe gesendet.
Bash-Befehle laufen ohne stdin.
