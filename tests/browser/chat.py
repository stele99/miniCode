"""Der Chat selbst: Schritte, Antworten, Aktionen, Modellwahl, Anhänge, Tastatur.

    python tests/browser/chat.py [ordner-für-bilder]
"""
import asyncio
import os

from playwright.async_api import async_playwright
from umgebung import check, environment, finish, shot, until


async def main():
    with environment("openuncensored", True) as e:
        (e.project / "src").mkdir()
        (e.project / "src" / "Cart.php").write_text("<?php\n$summe -= $rabatt;\n")
        e.link()
        e.start_cli()
        async with async_playwright() as pw:
            b = await pw.chromium.launch(executable_path=os.environ.get("CHROME"))
            p = await e.page(b, permissions=["clipboard-read", "clipboard-write"])
            idle = lambda: until(p, lambda: p.evaluate("!state.info.busy && !state.sent.length"), 20)

            async def send(text):
                await p.fill("#text", text)
                await p.click("#submit")
                await p.wait_for_timeout(300)

            await until(p, lambda: p.is_visible("#model-open"), 20)
            await p.wait_for_timeout(1500)
            check("leerer Chat nennt das Projekt", "webshop" in await p.inner_text("#empty"))
            check("kein Terminaltext zum Start", await p.evaluate("document.querySelector('#log').children.length === 0"), await p.inner_text("#log"))
            await shot(p, "c1-leer")
            await p.click('#empty-ideas button:has-text("Tests")')
            check("Vorschlag landet im Feld", "Tests" in await p.input_value("#text"))

            # Antwort: Farben, Dateilink, Listennummern, Kopieren
            await send("zeig alles")
            await idle()
            check("Antwort steht da", await until(p, lambda: p.locator(".md h4").count()))
            check("Code ist farbig", await p.locator(".md .c-key").count() > 1 and await p.locator(".md .c-com").count() and await p.locator(".md .c-str").count())
            check("Diff ist farbig", await p.locator(".md .c-add").count() == 1 and await p.locator(".md .c-del").count() == 1)
            check("eine Liste mit zwei Punkten", await p.evaluate("[...document.querySelectorAll('.md ol')].map((o) => o.children.length).join() === '2'"))
            await p.wait_for_timeout(300)
            await shot(p, "c2-antwort")
            await p.click('.msg-foot [aria-label="Antwort kopieren"]')
            check("Antwort kopiert", (await p.evaluate("navigator.clipboard.readText()")).startswith("## Ursache"))
            await p.click('code.filelink:has-text("src/Cart.php:2")')
            check("Datei öffnet an der Zeile", await until(p, lambda: p.locator(".ln.mark").count()) and "$rabatt" in await p.inner_text(".ln.mark"))
            await p.wait_for_timeout(200)
            await shot(p, "c3-datei")
            await p.click("#fileview-close")

            # Schritte
            await p.click("#model-open")
            await p.wait_for_timeout(300)
            await shot(p, "c4-modell")
            check("Modelle zur Wahl", await p.locator(".model-pick").count() == 2)
            await p.click("#confirm-on")
            await p.click("#model-close")
            await until(p, lambda: p.evaluate("state.info.confirm === false && !state.info.busy && !state.sent.length"))
            check("Rückfragen aus, eindeutig benannt", await until(p, lambda: p.locator('.cmd:has-text("/yolo an")').count()))
            await send("bash: echo eins; echo zwei; printf '%s\\n' $(seq 1 40)")
            await idle()
            check("Schritt als Zeile", await p.locator(".step.ok").count() == 1)
            check("Ausgabe erst nach dem Aufklappen", await p.locator(".step-part").count() == 0)
            await p.click(".step-head")
            check("ganze Ausgabe, nicht nur vier Zeilen", "\n40" in await p.inner_text(".step-body"))
            await shot(p, "c5-schritt")
            await send("bash: ls /gibtsnicht")
            await idle()
            check("Fehler ist markiert", await p.locator(".step.bad").count() == 1 and "exit 2" in await p.inner_text(".step.bad"))
            await p.evaluate("""() => { const t = Math.floor(Date.now() / 1000);
                for (let i = 0; i < 4; i++) { apply({ id: 0, at: t, kind: 'step', data: { id: 'x' + i, tool: i === 2 ? 'subagent suche' : 'bash', text: 'grep -rn rabatt src/' + i } });
                  if (i < 3) apply({ id: 0, at: t + 3, kind: 'result', data: { id: 'x' + i, text: 'ok', note: '' } }); }
                scrollDown(true); }""")
            check("laufender Schritt dreht sich", await p.locator(".step.run").count() == 1)
            await shot(p, "c6-schritte")
            await p.evaluate("apply({ id: 0, at: 1, kind: 'result', data: { id: 'x3', text: '', note: '' } }); apply({ id: 0, kind: 'out', data: { md: true, text: 'Fertig.' } })")
            check("langer Block klappt ein", await p.locator(".steps.folded").count() == 1 and "4 Schritte" in await p.inner_text(".steps.folded"))

            # Modell und Favorit
            await p.click("#model-open")
            await p.fill("#model-search", "gut")
            check("Suche filtert", await p.locator(".model-pick").count() == 1)
            await p.click(".model-list .star")
            check("Favorit gesetzt", await until(p, lambda: p.locator(".model-list .star.on").count()))
            await p.click(".model-pick")
            check("Modell gewechselt", await until(p, lambda: p.evaluate("state.info.model === 'sieht-gut' && !state.info.busy")))
            check("Befehl nur als kleine Zeile", await until(p, lambda: p.locator('.cmd:has-text("/model")').count()) and "Sandbox" not in await p.inner_text("#log"))
            await p.click("#model-open")
            await p.click('#effort button:has-text("high") >> nth=0')
            check("Denkaufwand gewechselt", await until(p, lambda: p.evaluate("state.info.effort === 'high' && !state.info.busy")))
            await p.click("#model-close")

            # Dateien anhängen
            await p.set_input_files("#attach-file", [{"name": "daten.csv", "mimeType": "text/csv", "buffer": b"a;b\n1;2\n"}])
            await until(p, lambda: p.evaluate("state.attachments.length === 1 && state.attachments[0].status === 'ready'"))
            check("keine Bildauswahl bei Dateien", await p.is_hidden("#media"))
            await shot(p, "c7-datei-anhang")
            await send("bash: cat $TMPDIR/anhang/daten.csv #")
            await idle()
            check("Datei liegt für das Modell bereit", await until(p, lambda: p.evaluate("Object.values(state.steps).pop().out.includes('1;2')")),
                  await p.evaluate("JSON.stringify(Object.values(state.steps).pop().out)"))
            check("Blase zeigt die Datei", await p.locator('.prompt .chip:has-text("daten.csv")').count() == 1)

            # Ende, Kontext, Tastatur
            await send("lang")
            await idle()
            check("am Ende: kein Knopf", await p.is_hidden("#to-end"))
            await p.evaluate("document.querySelector('#log').scrollTop = 0")
            check("oben: Knopf zum Ende", await until(p, lambda: p.is_visible("#to-end")))
            await p.wait_for_timeout(200)
            await shot(p, "c8-zum-ende")
            await p.click("#to-end")
            check("springt ans Ende", await until(p, lambda: p.evaluate("nearBottom()")))
            await p.click("#info-open")
            check("Kontext mit Anteil", "%" in await p.inner_text("#info") and await p.is_visible("#info .bar"))
            await shot(p, "c9-kontext")
            await p.keyboard.press("Escape")

            # Neuer Chat heißt wie seine erste Anweisung
            await p.click("#side-open")
            await p.click("#new-chat")
            check("neuer Chat ist leer", await until(p, lambda: p.is_visible("#empty"), 20))
            await p.wait_for_timeout(800)
            await send("Warenkorb umbauen und testen")
            await idle()
            check("Titel aus der Anweisung", await until(p, lambda: p.evaluate("state.info.name === 'Warenkorb umbauen und testen'")), await p.evaluate("state.info.name"))
            await p.click("#side-open")
            await p.wait_for_timeout(400)
            await shot(p, "c10-sessions")

            # Temporärer Chat ohne Projektordner
            await p.click("#temp-chat")
            check("temporärer Chat sagt, was er ist", await until(p, lambda: p.is_visible("#empty-note"), 20))
            await p.wait_for_timeout(800)
            await shot(p, "c11-temporaer")
            await send("bash: pwd; echo hallo > notiz.txt #")
            await idle()
            folder = (await p.evaluate("Object.values(state.steps).pop().out")).splitlines()[0]
            check("eigener Ordner unter /tmp", folder.startswith("/tmp/minicode-chat-") and os.path.exists(folder + "/notiz.txt"), folder)
            await p.click("#files-open")
            check("seine Dateien sind zu sehen", await until(p, lambda: p.is_visible('.file-row:has-text("notiz.txt")')), await p.inner_text("#files"))
            await shot(p, "c12-temp-dateien")
            await p.click("#files-close")
            await p.wait_for_timeout(400)
            await p.click("#side-open")
            await p.click('.sess-main:has-text("Warenkorb")')
            check("zurück im Projekt", await until(p, lambda: p.evaluate("state.info && state.info.name === 'Warenkorb umbauen und testen'"), 20))
            await p.wait_for_timeout(800)
            await p.click("#side-open")
            await p.click('.sess:has-text("temporär") .del')
            check("Schließen kündigt das Löschen an", "gelöscht" in await p.inner_text("#dialog-text"))
            await p.click("#dialog-ok")
            check("Ordner ist weg", await until(p, lambda: not os.path.exists(folder)))
            await p.wait_for_timeout(500)

            for name, scheme in (("hell", "light"), ("dunkel", "dark")):
                q = await e.page(b, 1440, 860, False, color_scheme=scheme)
                await until(q, lambda: q.evaluate("document.querySelectorAll('.sess-main').length > 1"), 10)
                await q.click('.sess-main:has-text("webshop")')
                await until(q, lambda: q.evaluate("state.info && state.info.name === 'webshop'"), 15)
                await q.wait_for_timeout(1200)
                await q.evaluate("document.querySelector('.md h4').scrollIntoView()")
                await shot(q, f"pc-{name}")
                await q.keyboard.press("Control+k")
                check(f"{name}: Strg+K öffnet die Modelle", await q.evaluate("document.querySelector('#model-dialog').open"))
                await q.wait_for_timeout(200)
                await shot(q, f"pc-{name}-modell")
                await q.keyboard.press("Escape")
                await q.evaluate("document.activeElement.blur()")
                await q.keyboard.type("los")
                check(f"{name}: Losschreiben landet im Feld", await q.input_value("#text") == "los")
                await q.fill("#text", "")
                await q.press("#text", "ArrowUp")
                check(f"{name}: Pfeil hoch holt die letzte Anweisung", await q.input_value("#text") != "")
                await q.fill("#text", "")
                await q.click('.sess-main:has-text("Warenkorb")')
                await q.wait_for_timeout(1500)
                await q.context.close()
            await b.close()


asyncio.run(main())
finish()
