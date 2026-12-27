"""Logik der Kommandozeile ohne Netz und Modell: python -m unittest discover tests"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "cli"))
import minicode as mc  # noqa: E402


def agent(backend):
    a = mc.Agent.__new__(mc.Agent)
    a.backend, a.turn_start, a.results, a.is_sub, a.label, a.cfg = backend, 0, {}, False, "main", {}
    return a


def openai_backend():
    b = mc.AzureOpenAIBackend.__new__(mc.AzureOpenAIBackend)
    b.messages = []
    return b


def claude_backend():
    b = mc.AnthropicBackend.__new__(mc.AnthropicBackend)
    b.messages = []
    return b


class Abbruch(unittest.TestCase):
    def test_openai_behaelt_schritte_und_schliesst_offene_aufrufe(self):
        a = agent(openai_backend())
        a.backend.add_user("Rabatt beheben")
        for i in ("c1", "c2"):
            a.backend.messages.append({"type": "function_call", "call_id": i, "name": "bash", "arguments": "{}"})
        a.results = {"c1": "geändert"}
        self.assertTrue(a.settle(KeyboardInterrupt()))
        self.assertEqual(mc.open_calls(a.backend.messages), [])
        out = {m["call_id"]: m["output"] for m in a.backend.messages if m.get("type") == "function_call_output"}
        self.assertEqual(out["c1"], "geändert")
        self.assertIn("abgebrochen", out["c2"])
        self.assertEqual(mc.session_prompts({"messages": a.backend.messages}), ["Rabatt beheben"])

    def test_claude_mit_sdk_objekten(self):
        a = agent(claude_backend())
        a.backend.add_user("los")
        a.backend.messages.append({"role": "assistant", "content": [
            SimpleNamespace(type="text", text="ok"), SimpleNamespace(type="tool_use", id="t1", name="bash", input={})]})
        self.assertTrue(a.settle(RuntimeError("Verbindung weg")))
        self.assertEqual(a.backend.messages[2]["content"][0]["tool_use_id"], "t1")
        self.assertIn("Verbindung weg", a.backend.messages[-1]["content"])

    def test_ohne_schritt_wird_verworfen(self):
        a = agent(openai_backend())
        a.backend.messages.append({"role": "user", "content": "früher"})
        a.turn_start = 1
        a.backend.add_user("neu")
        self.assertFalse(a.settle(RuntimeError("500")))
        self.assertEqual(len(a.backend.messages), 1)

    def test_ablehnung_des_modells_wird_verworfen(self):
        a = agent(openai_backend())
        a.backend.add_user("x")
        a.backend.messages.append({"type": "message", "role": "assistant", "content": "a"})
        self.assertFalse(a.settle(mc.Refused("nein")))
        self.assertEqual(a.backend.messages, [])

    def test_execute_merkt_sich_fertige_ergebnisse(self):
        a = agent(openai_backend())
        real = mc.run_bash

        def fake(args, cfg, label, turn):
            if args["command"] == "zwei":
                raise KeyboardInterrupt
            return "fertig"
        mc.run_bash = fake
        try:
            with self.assertRaises(KeyboardInterrupt):
                a.execute([("1", "bash", {"command": "eins"}), ("2", "bash", {"command": "zwei"})], mc.Turn())
        finally:
            mc.run_bash = real
        self.assertEqual(a.results, {"1": "fertig"})


class Rueckfrage(unittest.TestCase):
    """Ein Grund wie "ja" darf nie als Zustimmung zählen."""

    def ask(self, fn, reply):
        real = mc.ask_line
        mc.ask_line = lambda *a, **k: reply
        cfg = {"confirm_bash": True}
        try:
            return fn(cfg), cfg
        finally:
            mc.ask_line = real

    def test_grund_ja(self):
        res, _ = self.ask(lambda c: mc.confirm_critical(mc.Turn(), "main", "bash", "rm x", "löscht"), "nein: ja")
        self.assertTrue(res.endswith("abgelehnt: ja"), res)

    def test_grund_a_schaltet_nichts_ab(self):
        res, cfg = self.ask(lambda c: mc.confirm(mc.Turn(), "main", "ls", c), "nein: a")
        self.assertTrue(res.endswith("abgelehnt: a"), res)
        self.assertTrue(cfg["confirm_bash"])

    def test_zustimmung(self):
        self.assertIsNone(self.ask(lambda c: mc.confirm_critical(mc.Turn(), "main", "bash", "rm x", "löscht"), "j")[0])


class MitOrdner(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.old = (mc.ROOT, mc.TRASH_DIR, mc.CONFIG_PATH, os.getcwd())
        mc.ROOT, mc.TRASH_DIR = self.root, self.root / ".minicode" / "trash"
        mc.CONFIG_PATH = self.root / ".minicode" / "settings.json"
        os.chdir(self.root)
        (self.root / ".minicode").mkdir()
        (self.root / ".ssh").mkdir()
        (self.root / ".ssh" / "id").write_text("geheim")
        mc.CONFIG_PATH.write_text("{}")
        (self.root / "a.txt").write_text("eins")
        self.cfg = {"remote_url": "https://example.com", "remote_token": "x", "sandbox_hide": [str(self.root / ".ssh")]}
        self.remote = mc.Remote(self.cfg)
        self.sent = []
        self.remote.emit = lambda kind, **d: self.sent.append((kind, d))
        self.remote.real_stdout = open(os.devnull, "w")

    def tearDown(self):
        self.remote.real_stdout.close()
        mc.ROOT, mc.TRASH_DIR, mc.CONFIG_PATH = self.old[:3]
        os.chdir(self.old[3])
        self.tmp.cleanup()


class Dateien(MitOrdner):
    def test_zugangsdaten_ausgeblendet(self):
        self.remote.send_files("", "f" * 32)
        self.assertEqual([e["name"] for e in self.sent[-1][1]["entries"]], ["a.txt"])
        (self.root / "link").symlink_to(self.root / ".ssh")
        for path in (".ssh/id", ".minicode/settings.json", "link/id", ".ssh"):
            for fn in (self.remote.send_file, self.remote.send_download, self.remote.send_delete, self.remote.send_files):
                fn(path, "f" * 32)
                self.assertIn("Zugangsdaten", self.sent[-1][1]["error"], path)
        self.remote.receive_files(".ssh", "f" * 32, [{"id": "a" * 32, "name": "authorized_keys"}])
        self.assertIn("Zugangsdaten", self.sent[-1][1]["error"])

    def test_papierkorb(self):
        self.remote.send_delete("a.txt", "a" * 32)
        self.assertFalse((self.root / "a.txt").exists())
        (self.root / "a.txt").write_text("neu")
        self.remote.send_restore(self.sent[-1][1]["undo"], "b" * 32)
        self.assertEqual(self.sent[-1][1]["name"], "a-1.txt")
        self.assertEqual((self.root / "a-1.txt").read_text(), "eins")
        self.assertEqual((self.root / "a.txt").read_text(), "neu")
        self.remote.send_restore("a" * 32, "c" * 32)
        self.assertIn("error", self.sent[-1][1])


class TemporaererChat(MitOrdner):
    def setUp(self):
        super().setUp()
        self.sid = "ab" * 16
        self.dir = Path(f"/tmp/minicode-chat-{self.sid}")
        self.dir.mkdir(mode=0o700)
        self.index = mc.SESSION_INDEX
        mc.SESSION_INDEX = self.root / ".minicode" / "sessions.json"

    def tearDown(self):
        mc.SESSION_INDEX = self.index
        os.chdir(self.root)
        mc.shutil.rmtree(self.dir, ignore_errors=True)
        super().tearDown()

    def test_nur_eigene_echte_ordner(self):
        self.assertEqual(mc.temp_chat(self.dir), self.sid)
        for other in ("/tmp", "/tmp/minicode-chat-xyz", str(self.dir) + "/..", str(self.root), "/tmp/minicode-chat-" + "0" * 32):
            self.assertEqual(mc.temp_chat(other), "", other)

    def test_dateibrowser_bleibt_im_chat(self):
        os.chdir(self.dir)
        (self.dir / "x.txt").write_text("hi")
        self.remote.send_files("", "f" * 32)
        self.assertEqual([e["name"] for e in self.sent[-1][1]["entries"]], ["x.txt"])
        self.remote.send_file("../../etc/hostname", "f" * 32)
        self.assertIn("nur Dateien", self.sent[-1][1]["error"])

    def test_loeschen_trifft_nur_temporaere(self):
        mc.drop_temp_chat(self.root)
        self.assertTrue(self.root.exists())
        mc.drop_temp_chat(self.dir)
        self.assertFalse(self.dir.exists())

    def test_aufraeumen(self):
        mc.index_change(lambda es: [{"id": self.sid, "name": "", "cwd": str(self.dir), "file": ""}])
        mc.prune_session_tmp(0)
        self.assertTrue(self.dir.exists())
        os.utime(self.dir, (1000, 1000))
        mc.prune_session_tmp(2000)
        self.assertFalse(self.dir.exists())
        self.assertEqual(mc.index_read(), [])


class HintergrundChats(MitOrdner):
    def setUp(self):
        super().setUp()
        self.saved = (mc.WORKER_DIR, mc.LOCK_DIR, mc.SESSION_INDEX, mc.open_elsewhere, mc.stop_worker, mc.subprocess.Popen)
        mc.WORKER_DIR, mc.LOCK_DIR = self.root / ".minicode/workers", self.root / ".minicode/locks"
        mc.SESSION_INDEX = self.root / ".minicode/sessions.json"
        mc.WORKER_DIR.mkdir()
        self.open, self.stopped, self.started = set(), [], []
        mc.open_elsewhere = lambda sid: sid in self.open
        mc.stop_worker = lambda w, wait=8: (self.stopped.append(w["id"]), self.open.discard(w["id"]))[0] is None

        def popen(argv, env, **k):
            self.started.append((argv, env))
            self.run_chat(env["MINICODE_SESSION"], False)
            return type("P", (), {"wait": lambda s: 0, "poll": lambda s: None})()
        mc.subprocess.Popen = popen
        self.cfg.update(provider="test", model="m", effort="low", bash_timeout=5, confirm_bash=True, max_chats=3)

    def tearDown(self):
        (mc.WORKER_DIR, mc.LOCK_DIR, mc.SESSION_INDEX, mc.open_elsewhere, mc.stop_worker, mc.subprocess.Popen) = self.saved
        super().tearDown()

    def run_chat(self, sid, busy, since=0):
        self.open.add(sid)
        (mc.WORKER_DIR / f"{sid}.json").write_text(mc.json.dumps({"pid": 1, "busy": busy, "since": since}))

    def test_ruhender_weicht_arbeitender_nicht(self):
        self.run_chat("a" * 32, True, 1)
        self.run_chat("b" * 32, False, 5)
        mc.open_chat(self.cfg, mc.new_entry())
        self.assertEqual(self.stopped, ["b" * 32])

    def test_grenze_wenn_alle_arbeiten(self):
        self.run_chat("a" * 32, True)
        self.run_chat("b" * 32, True)
        with self.assertRaisesRegex(mc.HarnessError, "schon 3 Chats"):
            mc.open_chat(self.cfg, mc.new_entry())
        self.assertEqual(self.started, [])

    def test_ohne_rueckfrage_gilt_je_chat(self):
        entry = {**mc.new_entry(), "yolo": False}
        mc.open_chat({**self.cfg, "confirm_bash": False}, entry)   # die startende Instanz fragt nicht nach
        self.assertNotIn("--yolo", self.started[0][0])

    def test_nur_ordner_unter_dem_startordner(self):
        with self.assertRaises(mc.HarnessError):
            mc.new_entry("..")
        with self.assertRaises(mc.HarnessError):
            mc.open_chat(self.cfg, {"id": "c" * 32, "cwd": "/etc"})

    def test_update_wartet_auf_arbeitende(self):
        u = mc.Updater()
        u.ready = True
        self.run_chat("a" * 32, True)
        self.assertFalse(u.due())
        self.run_chat("a" * 32, False)
        self.assertFalse(u.due())   # erst nach der Wartezeit wieder schauen
        u.hold = 0
        self.assertTrue(u.due())

    def test_abgestuerzte_zaehlen_nicht(self):
        self.run_chat("a" * 32, True)
        self.open.clear()
        self.assertEqual(mc.workers(), [])
        self.assertEqual(list(mc.WORKER_DIR.glob("*.json")), [])


class Schritte(MitOrdner):
    def run_bash(self, command, reply=None, **cfg):
        old = (mc.REMOTE, mc.ask_line)
        mc.REMOTE, mc.ask_line = self.remote, lambda *a, **k: reply
        try:
            return mc.run_bash({"command": command}, {"guard": False, "sandbox": False, "bash_timeout": 20,
                                                      "confirm_bash": reply is not None, **cfg}, "main", mc.Turn())
        finally:
            mc.REMOTE, mc.ask_line = old

    def test_aufruf_und_ergebnis_gehoeren_zusammen(self):
        self.run_bash("seq 1 50; exit 3")
        (k1, call), (k2, result) = [s for s in self.sent if s[0] in ("step", "result")]
        self.assertEqual((k1, k2, call["id"]), ("step", "result", result["id"]))
        self.assertIn("\n50", result["text"])   # mehr als die vier Zeilen im Terminal
        self.assertEqual((result["note"], result["bad"]), ("exit 3", True))

    def test_abgelehnt(self):
        self.run_bash("touch x", "nein: ja")
        self.assertEqual(self.sent[-1][1]["note"], "abgelehnt")
        self.assertFalse((self.root / "x").exists())

    def test_lange_ausgabe_gekuerzt(self):
        mc.REMOTE, old = self.remote, mc.REMOTE
        try:
            mc.end_step("1", "x" * 100_000 + "ENDE")
        finally:
            mc.REMOTE = old
        self.assertLess(len(self.sent[-1][1]["text"]), mc.STEP_TEXT + 100)
        self.assertTrue(self.sent[-1][1]["text"].endswith("ENDE"))


class Warteschlange(MitOrdner):
    def test_reihenfolge_und_zuruecknehmen(self):
        self.remote.busy = True
        for i, t in enumerate(("eins", "zwei", "drei"), 1):
            self.remote.handle("prompt", {"text": t}, i)
        self.assertEqual([q["id"] for q in self.sent[-1][1]["queue"]], [1, 2, 3])
        self.assertTrue(self.sent[-1][1]["busy"])
        self.remote.handle("unqueue", {"text": "2"}, 9)
        self.assertEqual([self.remote.take()["text"], self.remote.take()["text"], self.remote.take()], ["eins", "drei", None])

    def test_teilzustand_nennt_die_offene_frage(self):
        self.remote.open_question = {"qid": "q"}
        self.remote.partial(commands=[])
        self.assertEqual(self.sent[-1][1]["question"], {"qid": "q"})


if __name__ == "__main__":
    unittest.main()
