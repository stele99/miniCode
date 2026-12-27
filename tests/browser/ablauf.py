"""Ganzer Ablauf: verknüpfen, fragen, ablehnen, abbrechen, Warteschlange, Dateien, Sessions.

    python tests/browser/ablauf.py [ordner-für-bilder]
"""
import asyncio
import os

from playwright.async_api import async_playwright
from umgebung import check, environment, finish, shot, until


async def main():
    with environment() as e:
        project = e.project
        (project / "notiz.txt").write_text("wichtig")
        async with async_playwright() as pw:
            b = await pw.chromium.launch(executable_path=os.environ.get("CHROME"))
            p = await e.page(b)
            log = lambda: p.inner_text("#log")

            async def has(text):
                return text in await log()

            async def send(text):
                await p.fill("#text", text)
                await p.click("#submit")

            check("ohne Gerät: Anleitung", await until(p, lambda: p.is_visible("#welcome")) and "/remote setup" in await p.inner_text("#welcome"))
            check("ohne Gerät: kein Eingabefeld", not await p.is_visible("#send"))
            await shot(p, "1-start")

            e.link()
            e.start_cli()
            check("miniCode erscheint von selbst", await until(p, lambda: p.is_visible("#send"), 20), e.log())

            await send("hallo")
            check("Antwort kommt an", await until(p, lambda: has("Antwort auf: hallo")))

            # Rückfrage: ein Grund wie „ja“ ist keine Zustimmung
            await send("bash: touch ausgefuehrt")
            check("Rückfrage erscheint", await until(p, lambda: p.is_visible("#question")))
            check("Seitentitel nennt die Rückfrage", "Rückfrage" in await p.title())
            await p.fill("#question input", "ja")
            await p.wait_for_timeout(2500)
            check("Fokus bleibt beim Tippen", await p.evaluate("document.activeElement.closest('#question') !== null"))
            await shot(p, "2-frage")
            await p.click('#question button:has-text("Ablehnen")')
            check("Ablehnung mit Grund kommt an", await until(p, lambda: has("Der Nutzer hat den Befehl abgelehnt: ja")))
            check("Befehl wurde nicht ausgeführt", not (project / "ausgefuehrt").exists())

            # Rückfrage übersteht Neuladen
            await send("bash: echo schritt > schritt.txt; sleep 30")
            await until(p, lambda: p.is_visible("#question"))
            await p.reload()
            check("Rückfrage nach Neuladen noch da", await until(p, lambda: p.is_visible("#question")))
            await p.click('#question button:has-text("Ausführen")')
            check("Befehl läuft", await until(p, lambda: (project / "schritt.txt").exists()))

            # Warteschlange
            await send("erster Auftrag")
            await send("zweiter Auftrag")
            check("beide warten sichtbar", await until(p, lambda: p.evaluate("[...document.querySelectorAll('#queue b')].filter((b) => b.textContent === 'Wartet').length === 2")),
                  await p.inner_text("#queue"))
            await shot(p, "3-warteschlange")
            await p.click("#queue li:first-child button")
            check("zurückgenommen, Text wieder im Feld", await until(p, lambda: p.evaluate("document.querySelectorAll('#queue li').length === 1"))
                  and await p.input_value("#text") == "erster Auftrag")
            await p.fill("#text", "")

            # Abbrechen: das Modell weiß danach vom angefangenen Zug
            await p.click("#stop")
            await p.wait_for_timeout(300)
            await shot(p, "4-dialog")
            await p.click("#dialog-ok")
            check("Abbruch behält die Schritte", await until(p, lambda: has("bisherige Schritte bleiben")))
            check("Wartendes läuft danach", await until(p, lambda: has("Antwort auf: zweiter Auftrag")))
            check("Warteschlange ist leer", await until(p, lambda: p.is_hidden("#queue")))
            await send("weiter")
            check("Modell kennt den Abbruch", await until(p, lambda: has("Kenne den Abbruch")))

            # Dateien: löschen und zurückholen
            await p.click("#files-open")
            await until(p, lambda: p.is_visible("text=notiz.txt"))
            await p.click('[aria-label="notiz.txt löschen"]')
            check("gelöscht, mit Rückgängig", await until(p, lambda: p.is_visible('button:has-text("Rückgängig")')) and not (project / "notiz.txt").exists())
            await shot(p, "5-papierkorb")
            await p.click('button:has-text("Rückgängig")')
            check("wiederhergestellt", await until(p, lambda: (project / "notiz.txt").exists()))
            await p.click("#files-close")
            await p.wait_for_timeout(400)

            # Entwurf gehört zur Session
            await p.fill("#text", "nur für webshop")
            await p.click("#side-open")
            await p.click("#side-new")
            await p.fill("#new-session-name", "zweite")
            await p.click('#new-session button[type="submit"]')
            check("Wechsel in die neue Session", await until(p, lambda: p.evaluate("document.querySelector('#agent').selectedOptions[0].textContent.startsWith('zweite')"), 20))
            check("Entwurf ist nicht mitgewandert", await p.input_value("#text") == "")
            await p.click("#side-open")
            await p.click('.sess-main:has-text("webshop")')
            check("Entwurf ist in seiner Session noch da", await until(p, lambda: p.evaluate("document.querySelector('#text').value === 'nur für webshop'"), 20))
            await p.wait_for_timeout(500)
            await shot(p, "6-entwurf")
            await p.click("#menu-open")
            await p.wait_for_timeout(500)
            await shot(p, "7-menue")

            for w in (900, 1000, 1200, 1366):
                q = await e.page(b, w, 700, False, color_scheme="dark" if w == 1200 else "light")
                await q.wait_for_timeout(1800)
                right, col, width = await q.evaluate("[document.querySelector('#send').getBoundingClientRect().right, "
                                                     "document.querySelector('.main-col').getBoundingClientRect().right, document.querySelector('.main-col').clientWidth]")
                check(f"{w} px: Eingabefeld ganz sichtbar", right <= col and width >= 560, f"{right} {col} {width}")
                await shot(q, f"pc-{w}")
                await q.context.close()
            await b.close()


asyncio.run(main())
finish()
