"""Bilder fragen, bearbeiten und animieren, mit nachgebautem Anbieter (kostet nichts).

    python tests/browser/bilder.py [ordner-für-bilder]
"""
import asyncio
import os

from playwright.async_api import async_playwright
from umgebung import Model, check, environment, finish, picture, shot, until


async def start(pw, e):
    e.link()
    e.start_cli()
    b = await pw.chromium.launch(executable_path=os.environ.get("CHROME"))
    p = await e.page(b)
    await until(p, lambda: p.is_visible("#send"), 20)
    await p.wait_for_timeout(2000)   # Modelllisten laden im Hintergrund
    return p


async def attach(p, *pics):
    await p.set_input_files("#attach-file", [{"name": f"foto{i}.png", "mimeType": "image/png", "buffer": b} for i, b in enumerate(pics)])
    await until(p, lambda: p.evaluate("state.attachments.length > 0 && state.attachments.every((a) => a.status === 'ready')"))


async def send(p, text):
    """Schickt ab und liefert, was beim Anbieter bestellt wurde."""
    n = len(Model.jobs)
    await p.fill("#text", text)
    await p.click("#submit")
    await until(p, lambda: len(Model.jobs) > n)
    await until(p, lambda: p.evaluate("!state.info.busy && !state.sent.length"), 40)
    await p.wait_for_timeout(500)
    return Model.jobs[n:]


mode = lambda p: p.evaluate("mediaMode()")
info = lambda p: p.inner_text("#media-info")


async def without_key(pw):
    with environment() as e:
        p = await start(pw, e)
        await attach(p, picture())
        check("ohne Zugang: weder Bearbeiten noch Video", await p.is_hidden("#media-mode"))


async def with_key(pw):
    with environment("openuncensored", True) as e:
        p = await start(pw, e)
        log = lambda: p.inner_text("#log")
        await attach(p, picture())
        check("Vorgabe ist Fragen", await mode(p) == "chat")
        check("warnt, wenn das Modell keine Bilder versteht", "versteht keine Bilder" in await info(p), await info(p))
        await shot(p, "m1-fragen")
        await p.select_option("#image-model", "sieht-gut")
        check("Chat-Modell gewechselt", await until(p, lambda: p.evaluate("state.info.model === 'sieht-gut' && !state.info.busy")))
        check("danach keine Warnung", await until(p, lambda: p.evaluate("!document.querySelector('#media-info').textContent.includes('versteht keine')")))

        # Bearbeiten: Modell, Preis, Grenzen
        await p.click('[data-mode="edit"]')
        check("Preis steht da", "0,05 $" in await info(p), await info(p))
        check("ohne Anweisung kein Senden", await p.is_disabled("#submit"))
        await shot(p, "m2-bearbeiten")
        await p.select_option("#image-model", "klein-edit")
        await attach(p, picture())
        await p.fill("#text", "x")
        check("zu viele Bilder: gesperrt mit Grund", await p.is_disabled("#submit") and "nur ein Bild" in await info(p), await info(p))
        await p.select_option("#image-model", "qwen-image-3-edit")
        jobs = await send(p, "Himmel rot")
        check("bearbeitet mit dem gewählten Modell", [(k, j["model"], len(j["images"])) for k, j in jobs] == [("edit", "qwen-image-3-edit", 2)], jobs and jobs[0][0])
        check("Ergebnis im Verlauf", await until(p, lambda: p.locator(".result img").count()))
        check("keine Hilfsbefehle im Verlauf", "/bildmodell" not in await log())
        check("Datei im Projektordner", any(e.project.glob("*-bearbeitet-*.png")))
        await p.wait_for_timeout(600)
        check("Verlauf bleibt am Ende", await p.evaluate("nearBottom()"))
        await shot(p, "m3-ergebnis")

        # Die nächste Frage zu einem Bild ist wieder eine Frage
        await attach(p, picture())
        jobs = await send(p, "Was ist auf dem Screenshot falsch?")
        check("danach geht ein Bild wieder an den Chat", [k for k, _ in jobs] == ["chat"], [k for k, _ in jobs])

        # Vom Ergebnis weiter zum Video
        await p.click('.result button:has-text("Als Video")')
        check("Ergebnis angehängt, Modus Video", await mode(p) == "video" and await p.locator(".att").count() == 1)
        check("Hochformat vorgeschlagen", await p.evaluate("state.videoAspect") == "9:16", await p.evaluate("state.videoAspect"))
        check("Preis und Dauer stehen da", "0,30 $" in await info(p) and "35–70 s" in await info(p), await info(p))
        await p.evaluate("(() => { const s = document.querySelector('#video-seconds'); s.value = 2; s.dispatchEvent(new Event('input')); })()")
        check("Länge ändert den Preis", "0,50 $" in await info(p), await info(p))
        await p.wait_for_timeout(400)
        await shot(p, "m4-video")
        Model.fail_status, Model.video_polls = 1, 1
        jobs = await send(p, "winkt")
        check("Video bestellt", [(k, j["model"], j["seconds"]) for k, j in jobs] == [("video", "minimax-i2v", 10)])
        check("Aussetzer beim Status kostet das Video nicht", await until(p, lambda: p.locator(".result.video").count(), 20), (await log())[-300:])
        check("Blase nennt den Auftrag", "Video · 10 s · 9:16" in await log())
        await shot(p, "m5-fertig")

        # Mehrere Fotos nach einem Video
        await attach(p, picture(), picture(800, 400))
        check("zwei Fotos lassen sich anhängen", await p.locator(".att").count() == 2 and await mode(p) == "chat")
        await p.click('[data-mode="video"]')
        await p.fill("#text", "x")
        check("Video mit zwei Bildern: gesperrt mit Grund", await p.is_disabled("#submit") and "genau einem Bild" in await info(p))
        await p.click(".att .x")
        check("Querformat vorgeschlagen", await p.evaluate("state.videoAspect") == "16:9")
        await p.evaluate("clearAttachments()")
        await p.fill("#text", "")

        # Fehler des Anbieters: alles mit einem Griff wieder da
        await attach(p, picture())
        await p.click('[data-mode="edit"]')
        Model.fail_edit = True
        await send(p, "geht schief")
        check("Fehler wird genannt", "Guthaben leer" in await log())
        await p.locator('[aria-label="Noch einmal ins Eingabefeld"]').last.click()
        check("Noch einmal: Bild, Text und Modus zurück", await mode(p) == "edit" and await p.input_value("#text") == "geht schief"
              and await p.locator(".att").count() == 1)
        Model.fail_edit = False
        await p.evaluate("clearAttachments()")

        # Abgebrochenes Video später abholen
        await attach(p, picture())
        await p.click('[data-mode="video"]')
        Model.video_polls = 99
        await p.fill("#text", "dauert")
        await p.click("#submit")
        await until(p, lambda: p.is_visible("#stop"))
        await p.wait_for_timeout(1500)
        await p.click("#stop")
        check("Stopp warnt vor Kosten", "abgerechnet" in await p.inner_text("#dialog-text"))
        await p.click("#dialog-ok")
        check("nennt den Weg zum Abholen", await until(p, lambda: p.evaluate("document.querySelector('#log').innerText.includes('/video holen v1')")))
        Model.video_polls = 1
        n = await p.locator(".result.video").count()
        await p.fill("#text", "/video holen v1")
        await p.press("#text", "Control+Enter")
        check("Video abgeholt", await until(p, lambda: p.evaluate(f"document.querySelectorAll('.result.video').length === {n + 1}"), 20), (await log())[-300:])


async def main():
    async with async_playwright() as pw:
        await without_key(pw)
        await with_key(pw)


asyncio.run(main())
finish()
