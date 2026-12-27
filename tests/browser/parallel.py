"""Mehrere Chats gleichzeitig: öffnen, arbeiten lassen, wechseln, schlafen, aufwachen, Grenzen.

    python tests/browser/parallel.py [ordner-für-bilder]
"""
import asyncio
import json
import os
import time

from playwright.async_api import async_playwright
from umgebung import check, environment, finish, shot, until


async def main():
    with environment(max_chats=3, chat_idle_minutes=0.2, confirm_bash=False) as e:
        (e.project / "api").mkdir()
        e.link()
        e.start_cli()
        workers = lambda: [json.loads(f.read_text()) for f in (e.home / ".minicode" / "workers").glob("*.json")]
        async with async_playwright() as pw:
            b = await pw.chromium.launch(executable_path=os.environ.get("CHROME"))
            p = await e.page(b, 1300, 800, False)
            await until(p, lambda: p.is_visible("#send"), 20)
            await p.wait_for_timeout(1500)
            name = lambda: p.evaluate("(state.info || {}).name")
            agent = lambda: p.evaluate("state.agent")
            idle = lambda: until(p, lambda: p.evaluate("state.info && state.info.busy === false && !state.sent.length"), 20)

            async def send(text):
                await p.fill("#text", text)
                await p.click("#submit")

            main_id = await agent()
            await send("bash: sleep 8; echo haupt fertig")
            await until(p, lambda: p.evaluate("state.info.busy"))
            t0 = time.monotonic()
            await p.click("#new-chat")
            check("neuer Chat öffnet, während der erste arbeitet", await until(p, lambda: p.evaluate(f"state.agent !== '{main_id}' && state.online && !!state.info"), 15),
                  await p.inner_text("#toasts"))
            took = time.monotonic() - t0
            print(f"        nach {took:.1f} s")
            check("eigener Prozess", len(workers()) == 1)
            mem = lambda pid: next(int(line.split()[1]) for line in open(f"/proc/{pid}/status") if line.startswith("RssAnon")) // 1024
            print(f"        {mem(workers()[0]['pid'])} MB eigener Speicher")
            check("beide Chats in der Liste", await until(p, lambda: p.evaluate("document.querySelectorAll('.sess').length === 2"), 8))
            check("erster Chat steht als arbeitend in der Liste", await until(p, lambda: p.locator(".sess.works").count(), 8))
            second = await agent()
            await send("Zweite Aufgabe")
            check("zweiter antwortet sofort", await until(p, lambda: p.evaluate("document.querySelector('#log').innerText.includes('Antwort auf: Zweite Aufgabe')"), 6))
            check("Hinweis auf denselben Ordner", "selben Ordner" in await p.inner_text("#toasts"))
            await shot(p, "p1-parallel")
            check("Titel aus der Anweisung", await until(p, lambda: p.evaluate("state.info.name === 'Zweite Aufgabe'"), 8))
            check("Meldung, wenn der erste fertig ist", await until(p, lambda: p.evaluate("document.querySelector('#toasts').innerText.includes('ist fertig')"), 15))
            await shot(p, "p2-fertig")
            await p.click('#toasts button:has-text("Öffnen")')
            check("Öffnen springt hin", await until(p, lambda: p.evaluate("document.querySelector('#log').innerText.includes('haupt fertig')"), 8) and await agent() == main_id)

            # Temporär dazu, dann ist mit drei Chats Schluss
            await p.click("#temp-chat")
            check("temporärer Chat parallel", await until(p, lambda: p.is_visible("#empty-note"), 15))
            third = await agent()
            await send("bash: sleep 9")
            await until(p, lambda: p.evaluate("state.info.busy"))
            await p.click(f'.sess[data-id="{second}"] .sess-main')
            await until(p, lambda: p.evaluate(f"state.agent === '{second}' && state.online"), 15)
            await send("bash: sleep 9")
            await until(p, lambda: p.evaluate("state.info.busy"))
            await p.evaluate("document.querySelector('#toasts').replaceChildren()")
            await p.click("#new-chat")
            check("Grenze wird erklärt", await until(p, lambda: p.evaluate("document.querySelector('#toasts').innerText.includes('Es arbeiten schon 3')"), 15),
                  await p.inner_text("#toasts"))
            check("kein leerer Rest in der Liste", await p.locator(".sess").count() == 3, str(await p.locator(".sess").count()))
            await p.click("#stop")
            await p.click("#dialog-ok")
            await idle()
            check("Stopp trifft nur diesen Chat", await p.evaluate(f"state.agents.find((a) => a.id === '{third}').state.busy"))

            # Platz machen: der ruhende weicht
            await p.click("#new-chat")
            check("ruhender Chat macht Platz", await until(p, lambda: p.evaluate(f"![..., ''].includes(state.agent)".replace("..., ''", f"'{main_id}','{second}','{third}'")), 15),
                  await p.inner_text("#toasts"))
            check("höchstens zwei Prozesse neben dem Terminal", len(workers()) <= 2, str(len(workers())))
            fourth = await agent()

            # Schlafen und aufwachen
            await p.click(f'.sess[data-id="{second}"] .sess-main')
            check("Verlauf des ruhenden ist sofort da", await until(p, lambda: p.evaluate("document.querySelector('#log').innerText.includes('Zweite Aufgabe')"), 3))
            await until(p, lambda: p.evaluate("state.online && !waking[state.agent]"), 15)
            check("nach der Ruhezeit schläft er ein", await until(p, lambda: p.evaluate("!state.online"), 40))
            check("Anzeige sagt ruht", await until(p, lambda: p.evaluate("document.querySelector('#badge').textContent === 'ruht'"), 8), await p.inner_text("#badge"))
            await shot(p, "p3-ruht")
            await send("weiter")
            check("Senden weckt ihn, mit Gedächtnis", await until(p, lambda: p.evaluate("document.querySelector('#log').innerText.includes('Kenne den Abbruch')"), 20),
                  (await p.inner_text("#log"))[-300:] + await p.inner_text("#toasts"))
            check("ungenutzter Chat ist verschwunden", await until(p, lambda: p.evaluate(f"!(sessionList() || []).some((s) => s.id === '{fourth}')"), 40))

            # Umbenennen, während er arbeitet; schließen
            await send("bash: sleep 5")
            await until(p, lambda: p.evaluate("state.info.busy"))
            await p.hover(f'.sess[data-id="{second}"]')
            await p.click(f'.sess[data-id="{second}"] .edit')
            await p.fill("#dialog-input", "Umbenannt")
            await p.click("#dialog-ok")
            check("umbenannt, während er arbeitet", await until(p, lambda: p.evaluate("state.info.name === 'Umbenannt' && state.info.busy"), 5), await name())
            await idle()
            await p.hover(f'.sess[data-id="{second}"]')
            await p.click(f'.sess[data-id="{second}"] .del')
            await p.click("#dialog-ok")
            check("aktiven Chat schließen", await until(p, lambda: p.evaluate(f"state.agent !== '{second}' && !(sessionList() || []).some((s) => s.id === '{second}')"), 15),
                  await p.inner_text("#toasts"))
            check("Terminal-Chat lässt sich nicht schließen", await p.locator(f'.sess[data-id="{main_id}"] .del').count() == 0)

            # Relay hat den Verlauf vergessen
            await until(p, lambda: p.evaluate(f"state.agents.some((a) => a.id === '{third}' && !a.online)"), 40)
            e.sql("PRAGMA foreign_keys = ON")
            e.sql("DELETE FROM events WHERE agent_id = ?", (third,))
            e.sql("DELETE FROM commands WHERE agent_id = ?", (third,))
            e.sql("DELETE FROM agents WHERE id = ?", (third,))
            await p.wait_for_timeout(6000)
            await p.click(f'.sess[data-id="{third}"] .sess-main')
            check("Verlauf wird aus der Datei nachgereicht", await until(p, lambda: p.evaluate("document.querySelector('#log').innerText.includes('sleep 9')"), 20),
                  await p.inner_text("#toasts"))

            # Haupt-Instanz weg: die anderen gehen auch
            e.cli.terminate()
            e.cli.wait(10)
            check("ohne Haupt-Instanz enden alle", await until(p, lambda: not workers(), 15), str(workers()))
            check("Oberfläche sagt getrennt", await until(p, lambda: p.evaluate("document.querySelector('#badge').textContent === 'getrennt'"), 15), await p.inner_text("#badge"))
            await b.close()


asyncio.run(main())
finish()
