"""Umgebung der Browsertests: echte CLI und echtes Relay, Sprach-, Bild- und Videomodelle nachgebaut.

Braucht playwright (CHROME=<pfad> für einen eigenen Browser) und die Pakete aus cli/pyproject.toml;
MC_PYTHON nennt den Python dafür, wenn sie woanders installiert sind.
"""
import asyncio
import base64
import hashlib
import http.server
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from contextlib import contextmanager
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
WEB, MODEL = "http://127.0.0.1:8125", 8126
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else None
failed = []

IMAGES = [
    {"id": "qwen-image-3-edit", "name": "Qwen Image 3 Edit", "operations": ["edit"], "price_per_image_usd": 0.04,
     "price_per_input_image_usd": 0.01, "max_input_images": 3},
    {"id": "klein-edit", "name": "Klein Edit", "operations": ["edit"], "price_per_image_usd": 0.02, "max_input_images": 1}]
VIDEOS = [
    {"id": "minimax-i2v", "name": "MiniMax", "operations": ["image-to-video"], "seconds": [4, 6, 10], "default_seconds": 6,
     "resolutions": ["768p"], "default_resolution": "768p", "price_per_clip_usd": 0.3, "audio": True, "typical_wait_s": [35, 70],
     "prices": [{"seconds": s, "resolution": "768p", "usd": u} for s, u in ((4, .2), (6, .3), (10, .5))]},
    {"id": "wan-i2v", "name": "Wan", "operations": ["image-to-video"], "seconds": [5, 8], "default_seconds": 5,
     "price_per_clip_usd": 0.13, "prices": [{"seconds": 5, "usd": .13}, {"seconds": 8, "usd": .2}], "typical_wait_s": [40, 60]}]


def check(what, ok, extra=""):
    print(("ok      " if ok else "FEHLER  ") + what, extra if not ok else "")
    if not ok:
        failed.append(what)


def picture(w=400, h=600, color="#3a7") -> bytes:
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (w, h), color)
    ImageDraw.Draw(im).ellipse((w * .3, h * .05, w * .7, h * .05 + w * .4), fill="#fc9")   # Kopf oben
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


RICH = """## Ursache

Der Rabatt wird in `src/Cart.php:2` **und** in `apply()` abgezogen.

```php
// doppelt abgezogen
public function apply(int $n = 42): void {
    $this->summe -= $this->rabatt;
    return "fertig";
}
```

```diff
-    $summe -= $rabatt;
+    $summe = $brutto - $rabatt;
```

1. Erster Punkt

2. Zweiter Punkt

| Stelle | Folge |
|---|---|
| `total()` | richtig |

Mehr dazu auf https://example.com."""


class Model(http.server.BaseHTTPRequestHandler):
    """OpenAI-kompatibel: "bash: <befehl>" wird ein Tool-Aufruf, alles andere eine kurze Antwort.
    Dazu Bild- und Videomodelle wie bei OpenUncensored; jobs merkt sich, was bestellt wurde."""
    jobs: list = []
    fail_status = 0      # so viele Statusabfragen scheitern
    fail_edit = False
    video_polls = 1      # Abfragen, bis das Video fertig ist

    def log_message(self, *a):
        pass

    def answer(self, data, status=200, kind="application/json"):
        raw = data if isinstance(data, bytes) else json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = self.path.split("?")[0].removeprefix("/v1")
        if path == "/images/models":
            return self.answer({"data": IMAGES})
        if path == "/videos/models":
            return self.answer({"data": VIDEOS})
        if path == "/models":
            return self.answer({"object": "list", "data": [
                {"id": i, "object": "model", "created": 1, "owned_by": "x", "available": True, "modality": "text",
                 "input_modalities": mods} for i, mods in (("m", ["text"]), ("sieht-gut", ["text", "image"]))]})
        if path.endswith("/content"):
            return self.answer(b"\0\0\0\x18ftypmp42" + b"\0" * 5000, kind="video/mp4")
        if path.startswith("/videos/"):
            if Model.fail_status > 0:
                Model.fail_status -= 1
                return self.answer({"error": {"message": "kurz weg"}}, 502)
            Model.video_polls -= 1
            return self.answer({"id": "v1", "status": "completed" if Model.video_polls <= 0 else "in_progress",
                                "ou": {"price_usd": 0.3}})
        self.answer({}, 404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        path = self.path.removeprefix("/v1")
        if path == "/images/edits":
            Model.jobs.append(("edit", body))
            if Model.fail_edit:
                return self.answer({"error": {"message": "Guthaben leer"}}, 402)
            return self.answer({"data": [{"b64_json": base64.b64encode(picture(color="#a37")).decode()}]})
        if path == "/videos":
            Model.jobs.append(("video", body))
            return self.answer({"id": "v1", "status": "queued"})
        msgs = body["messages"]
        last = msgs[-1]
        text = last.get("content") or ""
        if isinstance(text, list):
            pics = sum(1 for part in text if part.get("type") == "image_url")
            Model.jobs.append(("chat", body))
            text = f"{pics} Bild(er), " + text[-1].get("text", "")
        delta = {"content": f"Antwort auf: {text}"}
        if last["role"] == "tool":
            delta = {"content": f"Ergebnis: {text}"}
        elif text.startswith("bash: "):
            delta = {"tool_calls": [{"index": 0, "id": f"c{len(msgs)}", "type": "function",
                                     "function": {"name": "bash", "arguments": json.dumps({"command": text[6:]})}}]}
        elif text == "weiter":
            delta = {"content": "Kenne den Abbruch" if any("endete vorzeitig" in str(m.get("content")) for m in msgs)
                     else "Weiß von nichts"}
        elif text == "zeig alles":
            delta = {"content": RICH}
        elif text == "lang":
            delta = {"content": "\n\n".join(f"Absatz {i} mit etwas Text, damit der Verlauf lang wird." for i in range(60))}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for d, fin in ((delta, None), ({}, "tool_calls" if "tool_calls" in delta else "stop")):
            chunk = {"id": "x", "object": "chat.completion.chunk", "created": 1, "model": "m",
                     "choices": [{"index": 0, "delta": d, "finish_reason": fin}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


class Env:
    def __init__(self, tmp: Path, provider: str, media: bool, settings: dict):
        self.tmp, self.data, self.home = tmp, tmp / "data", tmp / "home"
        self.project = self.home / "projekte" / "webshop"
        self.project.mkdir(parents=True)
        self.data.mkdir()
        (self.home / ".minicode").mkdir()
        creds = {"test": {"base_url": f"http://127.0.0.1:{MODEL}/v1", "api_key": "x"},
                 "openuncensored": {"base_url": f"http://127.0.0.1:{MODEL}/v1", **({"api_key": "x"} if media else {})}}
        (self.home / ".minicode" / "settings.json").write_text(json.dumps({
            "provider": provider, "model": "m", "guard": False, "sandbox": False, "auto_update": False,
            "browser_install_declined": True, **settings, "credentials": creds, "remote_url": WEB, "remote_token": "c" * 64}))
        self.now, self.cli = int(time.time()), None

    def sql(self, q, a=()):
        with sqlite3.connect(self.data / "database.sqlite", timeout=5) as c:
            return c.execute(q, a).fetchall()

    def link(self):
        self.sql("INSERT OR IGNORE INTO devices VALUES(1,1,'pc',?,?,?)", (hashlib.sha256(b"c" * 64).hexdigest(), self.now, self.now))

    def start_cli(self):
        env = {**{k: v for k, v in os.environ.items() if k in ("PATH", "LANG")}, "HOME": str(self.home), "PYTHONDONTWRITEBYTECODE": "1"}
        out = open(self.tmp / "cli.log", "a")
        self.cli = subprocess.Popen([os.environ.get("MC_PYTHON", sys.executable), str(REPO / "cli" / "minicode.py"), "--remote"],
                                    cwd=self.project, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=out)

    def log(self):
        return (self.tmp / "cli.log").read_text()[-3000:]

    async def page(self, browser, w=390, h=844, mobile=True, **more):
        ctx = await browser.new_context(viewport={"width": w, "height": h}, is_mobile=mobile, has_touch=mobile,
                                        device_scale_factor=2 if mobile else 1, **more)
        await ctx.add_cookies([{"name": "mc_session", "value": "a" * 64, "url": WEB}])
        p = await ctx.new_page()
        p.on("pageerror", lambda e: check("keine Skriptfehler", False, str(e)))
        p.on("dialog", lambda d: check("keine Browser-Dialoge", False, d.message))
        await p.goto(WEB)
        return p


async def until(p, fn, secs=12):
    end = time.monotonic() + secs
    while time.monotonic() < end:
        r = fn()
        if await r if asyncio.iscoroutine(r) else r:
            return True
        await p.wait_for_timeout(100)
    return False


async def shot(p, name):
    if OUT:
        await p.screenshot(path=str(OUT / f"{name}.png"))


@contextmanager
def environment(provider="test", media=False, **settings):
    with tempfile.TemporaryDirectory() as t:
        e = Env(Path(t), provider, media, settings)
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", MODEL), Model)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        env = {"PATH": os.environ["PATH"], "APP_DATA_DIR": str(e.data), "APP_URL": WEB, "ADMIN_EMAILS": "",
               "GOOGLE_CLIENT_ID": "x", "GOOGLE_CLIENT_SECRET": "x", "PHP_CLI_SERVER_WORKERS": "4"}
        php = subprocess.Popen(["php", "-S", WEB[7:], "-t", "public", "public/index.php"], cwd=REPO, env=env,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            for _ in range(50):
                try:
                    urllib.request.urlopen(WEB + "/").read()
                    break
                except OSError:
                    time.sleep(.1)
            e.sql("INSERT INTO users(id,google_sub,email,name,status,created_at) VALUES(1,'s','test@example.com','Test','active',?)", (e.now,))
            e.sql("INSERT INTO sessions VALUES(?,1,?,?,'')", (hashlib.sha256(b"a" * 64).hexdigest(), e.now, e.now + 9999))
            yield e
        finally:
            if e.cli:
                e.cli.terminate()
                e.cli.wait(10)
            for f in (e.home / ".minicode" / "workers").glob("*.json"):   # Chats im Hintergrund
                try:
                    os.kill(json.loads(f.read_text())["pid"], 9)
                except (OSError, ValueError):
                    pass
            try:   # Ordner temporärer Chats liegen außerhalb von tmp
                for s in json.loads((e.home / ".minicode" / "sessions.json").read_text())["sessions"]:
                    if s["cwd"].startswith("/tmp/minicode-chat-"):
                        shutil.rmtree(s["cwd"], ignore_errors=True)
            except (OSError, ValueError, KeyError):
                pass
            os.killpg(php.pid, 15)
            srv.shutdown()
            srv.server_close()
            if failed:
                print(e.log())


def finish():
    print(f"{len(failed)} Fehler" if failed else "alles in Ordnung")
    sys.exit(bool(failed))
