// miniCode-Fernsteuerung: Handy-Oberfläche (ohne Build, ohne Abhängigkeiten)
'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  me: null,            // {user, google, transcribe}
  agent: localStorage.getItem('mc-agent') || '',
  agents: [],
  after: 0,
  info: null,          // zuletzt gemeldeter Zustand der Instanz
  online: true,
  question: null,      // offene Rückfrage
  asked: {},           // Rückfragen nach qid (für die Anzeige der Antwort)
  poll: null,          // AbortController des laufenden Long-Polls
  outNode: null,       // letzter Textblock, an den weitere Ausgabe angehängt wird
  md: null,            // laufender Markdown-Block des Modells: {node, src}
  activity: [],        // was in miniCode gerade läuft: [{text, start (ms)}]
  attachments: [],     // Bilder für die nächste Anweisung: {file, url, status, id, name, error}
  mode: 'chat',        // was mit angehängten Bildern passiert: chat | edit | video, gilt für eine Anweisung
  aspectFor: null,     // Bild, zu dem videoAspect passt (neues Bild: Format neu vorschlagen)
  videoSeconds: 0,     // gewählte Länge in Sekunden (muss das Modell erlauben)
  videoAspect: '16:9', // Format fürs Video: 1:1 | 16:9 | 9:16
  imageWaits: {},      // angeforderte Bilder aus dem Verlauf: req -> resolve
  fileWaits: {},       // Dateibrowser-Anfragen (files/file): req -> resolve
  events: [],          // geladene Ereignisse (für "älter laden" und Neuaufbau des Verlaufs)
  firstId: 0,          // älteste geladene Ereignis-id
  more: false,         // gibt es noch ältere Ereignisse?
  olderBusy: false,
  sent: [],            // geschickt, aber noch nicht im Verlauf: {id, text, images, at}
  stash: {},           // Anhänge der anderen Instanzen: id -> attachments
  steps: {},           // Arbeitsschritte (Tool-Aufrufe): id -> Zeile im Verlauf
  group: null,         // Block, in den weitere Schritte kommen
  day: '',             // Tag der letzten Anweisung (für die Trenner)
  modelWaits: {},      // Modellsuche: req -> resolve
  devices: null,       // Zahl der verknüpften Geräte (für die Startanleitung)
};
const MAX_LOG_NODES = 1500;
const MAX_EVENTS = 3000;   // Ereignisse im Speicher (der Verlauf im DOM ist zusätzlich begrenzt)

class AuthError extends Error {}

// ------------------------------------------------------------------ Meldungen und Dialoge

/** Kurze Meldung oben; mit action {label, run} auch ein Knopf dazu. */
function toast(message, { ok = false, action = null, ms = 6000 } = {}) {
  const el = document.createElement('div');
  el.className = 'toast' + (ok ? ' ok' : '');
  const span = document.createElement('span');
  span.textContent = message;
  el.append(span);
  const close = () => el.remove();
  if (action) el.append(button(action.label, '', () => { close(); action.run(); }));
  el.append(iconButton(ICON.del, 'Meldung schließen', '', close));
  $('toasts').append(el);
  while ($('toasts').children.length > 3) $('toasts').firstChild.remove();
  setTimeout(close, ms);
}

let dialogDone = null;
/** Rückfrage im eigenen Dialog. Liefert true/false, mit value (Eingabefeld) den Text oder null. */
function dialog({ title, message = '', ok = 'OK', cancel = 'Abbrechen', danger = false, value }) {
  if (dialogDone) dialogDone(false);
  const box = $('dialog');
  const input = $('dialog-input');
  const asks = value !== undefined;
  $('dialog-title').textContent = title;
  $('dialog-text').textContent = message;
  $('dialog-text').hidden = !message;
  input.hidden = !asks;
  input.value = asks ? value : '';
  $('dialog-ok').textContent = ok;
  $('dialog-cancel').textContent = cancel;
  $('dialog-ok').className = danger ? 'danger' : 'ok';
  return new Promise((resolve) => {
    dialogDone = (yes) => {
      dialogDone = null;
      if (box.open) box.close();
      resolve(asks ? (yes ? input.value : null) : yes);
    };
    box.showModal();
    if (asks) input.select();
    else if (danger) $('dialog-cancel').focus();   // Enter löst nichts Gefährliches aus
    else $('dialog-ok').focus();
  });
}
const dialogOpen = () => $('dialog').open;
$('dialog-form').addEventListener('submit', (ev) => { ev.preventDefault(); if (dialogDone) dialogDone(true); });
$('dialog-cancel').addEventListener('click', () => { if (dialogDone) dialogDone(false); });
$('dialog').addEventListener('cancel', (ev) => { ev.preventDefault(); if (dialogDone) dialogDone(false); });
$('dialog').addEventListener('click', (ev) => { if (ev.target === $('dialog') && dialogDone) dialogDone(false); });

async function api(method, path, body, signal) {
  const isForm = body instanceof FormData;
  const res = await fetch('/api' + path, {
    method,
    signal,
    credentials: 'same-origin',
    headers: isForm ? { 'X-Requested-With': 'minicode-remote' }
      : { 'Content-Type': 'application/json', 'X-Requested-With': 'minicode-remote' },
    body: body === undefined ? undefined : (isForm ? body : JSON.stringify(body)),
  });
  let data = {};
  try { data = await res.json(); } catch (_) { /* leer */ }
  if (res.status === 401 || (res.status === 403 && /freigegeben|gesperrt/.test(data.error || ''))) {
    throw new AuthError(data.error || 'Nicht angemeldet');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  if (data.evicted && data.evicted.files > 0) toast(evictedText(data.evicted), { ms: 10000 });
  return data;
}

/** Meldung, wenn das Relay für einen Upload alte Dateien gelöscht hat (Speicher voll). */
function evictedText(ev) {
  const mb = (n) => Math.max(1, Math.round((Number(n) || 0) / 1048576));
  const n = Number(ev.files) || 0;
  return `Upload-Speicher voll (${mb(ev.quota)} MB): ${n === 1 ? 'die älteste Datei' : `die ${n} ältesten Dateien`} `
    + `(${mb(ev.bytes)} MB) ${n === 1 ? 'wurde' : 'wurden'} gelöscht.`;
}

function show(view) {
  for (const id of ['login', 'pending', 'app']) $(id).hidden = id !== view;
  if (view !== 'app') $('menu').hidden = true;
}

function handleError(e) {
  if (e instanceof AuthError) {
    stopPolling();
    boot();
    return true;
  }
  return false;
}

const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ Anmeldung

// Ein Verknüpfungscode aus dem Link (#pair=…) muss die Google-Anmeldung überstehen
const linkCode = (location.hash.match(/pair=([A-Za-z0-9-]+)/) || [])[1];
if (linkCode) {
  sessionStorage.setItem('mc-pair', linkCode);
  history.replaceState(null, '', location.pathname);
}

// Antippen einer Benachrichtigung öffnet die Session, um die es geht
const linkAgent = (location.hash.match(/agent=([a-f0-9]{32})/) || [])[1];
if (linkAgent) {
  state.agent = linkAgent;
  history.replaceState(null, '', location.pathname);
}

async function logout() {
  await pushOff().catch(() => { /* Abmelden geht trotzdem */ });
  try { await api('POST', '/logout', {}); } catch (_) { /* egal */ }
  stopPolling();
  boot();
}
$('logout').addEventListener('click', async () => {
  if (await dialog({ title: 'Abmelden?', message: 'miniCode läuft auf deinem Rechner weiter.', ok: 'Abmelden' })) logout();
});
$('pending-logout').addEventListener('click', logout);

let bootRetry = null;
let pendingRetry = null;
window.addEventListener('online', () => { if (!state.me) boot(); });

async function boot() {
  let me;
  try {
    me = await api('GET', '/me');
  } catch (e) {
    // Kein Netz oder Relay weg (z.B. App offline gestartet): Hinweis zeigen, von selbst neu versuchen
    show('login');
    $('google').hidden = true;
    $('login-error').textContent = navigator.onLine === false
      ? 'Keine Internetverbindung. miniCode verbindet sich wieder, sobald das Netz da ist.'
      : 'Relay nicht erreichbar. Neuer Versuch läuft …';
    $('login-error').hidden = false;
    clearTimeout(bootRetry);
    bootRetry = setTimeout(boot, 5000);
    return;
  }
  clearTimeout(bootRetry);
  state.me = me;
  const u = me.user;
  if (!u) {
    show('login');
    $('google').hidden = !me.google;
    $('login-error').hidden = me.google;
    $('login-error').textContent = 'Google-Anmeldung ist auf dem Server nicht eingerichtet.';
    return;
  }
  if (u.status !== 'active') {
    show('pending');
    $('pending-email').textContent = u.email;
    $('pending-text').textContent = u.status === 'blocked'
      ? 'Dieser Zugang ist gesperrt.'
      : 'Dein Zugang wartet auf die Freigabe durch einen Admin.';
    // Alle 10 s selbst nachfragen: die Freigabe wird dann ohne Neuladen bemerkt
    clearTimeout(pendingRetry);
    pendingRetry = setTimeout(boot, 10000);
    return;
  }
  clearTimeout(pendingRetry);
  pendingRetry = null;
  $('me').textContent = u.name || u.email;
  $('me').title = u.email;
  $('avatar').textContent = (u.name || u.email || '?').trim().charAt(0).toUpperCase();
  $('menu-dot').hidden = !(u.is_admin && u.pending_users > 0);
  $('admin').hidden = !u.is_admin;
  setupDictation();
  setupPush();
  start();
  const code = sessionStorage.getItem('mc-pair');
  if (code) {
    sessionStorage.removeItem('mc-pair');
    openMenu();
    $('pair-code').value = code;
    $('pair-code').focus();
  }
}

// ------------------------------------------------------------------ Instanzen

function agentLabel(a) {
  const dir = a.cwd.split('/').filter(Boolean).pop() || a.cwd || '/';
  const name = (a.state && a.state.name) || dir;
  // Rechnername nur, wenn es mehrere gibt: am Handy ist der Platz knapp
  const hosts = new Set(state.agents.map((x) => x.host));
  return `${name}${hosts.size > 1 ? ` · ${a.host}` : ''}${a.online || parallel(a) ? '' : ' (getrennt)'}`;
}

async function loadAgents() {
  try {
    state.agents = (await api('GET', '/agents')).agents;
  } catch (e) {
    if (!handleError(e)) setBadge('Relay nicht erreichbar', 'bad');
    return;
  }
  const current = state.agents.find((a) => a.id === state.agent);
  if (!current) {
    const first = state.agents.find((a) => a.online) || state.agents[0];
    selectAgent(first ? first.id : '');
  } else if (!current.online) {
    // Abgemeldete Sitzung nicht festhalten: ist genau eine Instanz online (z.B. nach CLI-Neustart
    // oder -Resume mit neuer Instanz-ID), automatisch dorthin wechseln. Nie, solange hier etwas
    // Angefangenes steht: es ginge sonst an ein anderes Projekt.
    // Ruhende Chats bleiben stehen: sie wachen auf, sobald man etwas schickt.
    const online = state.agents.filter((a) => a.online);
    if (online.length === 1 && !parallel(current) && !unfinished()) selectAgent(online[0].id);
  } else if (!state.online && state.poll) {   // gerade aufgewacht: nicht auf die nächste langsame Abfrage warten
    state.online = true;
    stopPolling();
    pollEvents();
  }
  noticeOthers();
  if (state.info) renderSessions();
  const sel = $('agent');
  // Pausierte Sessions (abgemeldet) erscheinen in der Session-Liste im Menü, nicht hier
  const shown = state.agents.filter((a) => a.online || a.id === state.agent);
  const rows = shown.length ? shown : state.agents.slice(0, 1);
  renderWelcome();
  const key = JSON.stringify([state.agent, rows.map((a) => [a.id, agentLabel(a)])]);
  if (sel.dataset.key === key) return;   // eine offene Auswahl nicht alle 10 s neu aufbauen
  sel.dataset.key = key;
  sel.replaceChildren(...rows.map((a) => {
    const o = document.createElement('option');
    o.value = a.id;
    o.textContent = agentLabel(a);
    o.selected = a.id === state.agent;
    return o;
  }));
  if (!state.agents.length) {
    const o = document.createElement('option');
    o.textContent = 'nicht verbunden';
    sel.append(o);
    setBadge('', '');
    $('status').textContent = '';
  }
}

// ------------------------------------------------------------------ Parallele Chats

// Jeder Chat ist beim Relay eine eigene Instanz. Läuft er gerade nicht („ruht“), startet ihn eine andere
// laufende Instanz desselben Rechners und Startordners (gleiches „home“) als eigenen Prozess.
const parallel = (a) => !!(a && a.state && a.state.parallel);
const thisAgent = () => state.agents.find((a) => a.id === state.agent);
const homeOf = (id) => {
  const a = state.agents.find((x) => x.id === id);
  return (a && a.state && a.state.home) || (state.info || {}).home || '';
};

/** Laufende Instanz, die einen Chat öffnen oder schließen kann; not: diese nicht. */
function helper(not = '') {
  const home = homeOf(state.agent);
  const able = state.agents.filter((a) => a.online && parallel(a) && a.id !== not && (!home || a.state.home === home));
  return able.find((a) => a.id === state.agent) || able.find((a) => !a.state.worker) || able[0] || null;
}
const sleeping = () => !state.online && !!helper(state.agent);

/** open, rename oder close an eine Instanz; wartet auf ihre Antwort. */
async function chatCommand(kind, data, to = helper()) {
  if (!to) throw new Error('Auf deinem Rechner läuft gerade kein miniCode, das den Chat starten kann.');
  const req = randomHex(16);
  await api('POST', '/command', { agent: to.id, kind, req, ...data });
  for (let i = 0; i < 100; i++) {
    await sleep(300);
    const { reply } = await api('GET', `/reply?agent=${to.id}&req=${req}`);
    if (reply && reply.error) throw new Error(reply.error);
    if (reply) return reply;
  }
  throw new Error('miniCode antwortet nicht.');
}

async function untilOnline(id) {
  for (let i = 0; i < 80; i++) {
    await loadAgents();
    const a = state.agents.find((x) => x.id === id);
    if (a && a.online) return true;
    await sleep(250);
  }
  throw new Error('Der Chat meldet sich nicht.');
}

const waking = {};   // id -> Promise: zwei Klicks starten nur einmal
/** Ruhenden Chat starten. Wirft, wenn es nicht geht. */
function wake(id = state.agent) {
  if (!waking[id]) {
    waking[id] = (async () => {
      try {
        await chatCommand('open', { text: id }, helper(id));
        await untilOnline(id);
      } finally {
        delete waking[id];
        renderState();
      }
    })();
    renderState();
  }
  return waking[id];
}

/** Zu einem Chat wechseln: der Verlauf ist sofort da, der Prozess startet nebenbei. */
async function goTo(id) {
  closeSideOnPhone();
  const a = state.agents.find((x) => x.id === id);
  try {
    if (a) selectAgent(id);
    if (!a || !a.online) await wake(id);
    if (!a) selectAgent(id);
  } catch (e) {
    if (!handleError(e)) toast(e.message);
  }
  loadAgents();
}

async function newChat(data) {
  const buttons = [$('new-chat'), $('temp-chat')];
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const { id } = await chatCommand('open', { text: '', ...data });
    await untilOnline(id);
    selectAgent(id);
    loadAgents();
    closeSideOnPhone();
    return true;
  } catch (e) {
    if (!handleError(e)) toast(e.message);
    return false;
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

/** Neueste Session-Liste aller Instanzen dieses Startordners: jede kennt nur den Stand ihrer letzten Meldung. */
function sessionList() {
  const info = state.info || {};
  if (!info.parallel) return Array.isArray(info.sessions) && state.online ? info.sessions : null;
  let best = info;
  for (const a of state.agents) {
    if (a.online && a.state && a.state.home === info.home && Array.isArray(a.state.sessions)
      && (a.state.sessions_at || 0) > (best.sessions_at || 0)) best = a.state;
  }
  if (!Array.isArray(best.sessions)) return null;
  // Ein laufender Chat, der noch keinen Zug beendet hat, steht nur in seiner eigenen Liste
  const all = [...best.sessions];
  for (const a of state.agents) {
    if (!a.online || !a.state || a.state.home !== info.home || all.some((s) => s.id === a.id)) continue;
    const own = (a.state.sessions || []).find((s) => s.id === a.id);
    if (own) all.push(own);
  }
  return all.map((s) => ({ ...s, active: s.id === state.agent,
    name: s.id === state.agent && info.name ? info.name : s.name }))
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}

const others = {};   // letzter bekannter Zustand der anderen Chats
/** Hinweis, wenn ein anderer Chat fertig ist oder etwas wissen will (sonst übernimmt das die Benachrichtigung). */
function noticeOthers() {
  for (const a of state.agents) {
    const s = a.state || {};
    const now = !a.online ? 'aus' : s.question ? 'fragt' : s.busy ? 'arbeitet' : 'ruhig';
    const before = others[a.id];
    others[a.id] = now;
    if (a.id === state.agent || !before || before === now || pushIsOn || !parallel(a)) continue;
    if (now === 'fragt' || (now === 'ruhig' && before === 'arbeitet')) {
      toast(`„${s.name || 'Chat'}“ ${now === 'fragt' ? 'wartet auf deine Antwort.' : 'ist fertig.'}`,
        { ok: true, ms: 10000, action: { label: 'Öffnen', run: () => goTo(a.id) } });
    }
  }
}

let folderHint = '';
/** Zwei arbeitende Chats im selben Ordner können sich Dateien überschreiben: einmal je Chat darauf hinweisen. */
function warnSameFolder() {
  const list = sessionList() || [];
  const me = list.find((s) => s.active);
  if (!me || me.temp || folderHint === me.id) return;
  const other = list.find((s) => !s.active && !s.temp && s.path === me.path && agentMark(s.id));
  if (!other) return;
  folderHint = me.id;
  toast(`„${other.name}“ arbeitet gerade im selben Ordner. Beide können dieselben Dateien ändern.`, { ms: 9000 });
}

$('agent').addEventListener('change', (ev) => selectAgent(ev.target.value));

/** Ohne Instanz: Anleitung statt eines leeren Verlaufs mit Eingabefeld. */
async function renderWelcome() {
  const none = !state.agents.length;
  $('welcome').hidden = !none;
  $('log').hidden = none;
  $('empty').classList.toggle('off', none);
  $('send').hidden = none;
  if (!none) return;
  if (state.devices === null) {
    try { state.devices = (await api('GET', '/devices')).devices.length; } catch (e) { handleError(e); return; }
  }
  const linked = state.devices > 0;
  $('welcome-title').textContent = linked ? 'miniCode starten' : 'miniCode verbinden';
  $('welcome-install').hidden = $('welcome-setup').hidden = linked;
  $('welcome-start').hidden = !linked;
  $('welcome-pair').textContent = linked ? 'Weiteres Gerät verknüpfen' : 'Code eingeben';
}
$('welcome-pair').addEventListener('click', () => { openMenu(); $('pair-code').focus(); });

// ------------------------------------------------------------------ Entwürfe

// Angefangener Text gehört zu seiner Session: beim Wechsel bleibt er dort liegen
const drafts = (() => {
  try { return JSON.parse(localStorage.getItem('mc-drafts')) || {}; } catch (_) { return {}; }
})();
function saveDraft(id, value) {
  if (!id || (drafts[id] || '') === value) return;
  delete drafts[id];
  if (value) drafts[id] = value;
  const ids = Object.keys(drafts);
  if (ids.length > 30) delete drafts[ids[0]];
  try { localStorage.setItem('mc-drafts', JSON.stringify(drafts)); } catch (_) { /* voll: nur im Speicher */ }
}
function unfinished() {
  return !!(text.value.trim() || state.attachments.length || dict.active || state.sent.length);
}

function selectAgent(id) {
  if (id === state.agent && state.poll) return;
  if (id !== state.agent) {
    if (dict.active) dict.active.stop();
    state.stash[state.agent] = state.attachments;
    state.attachments = state.stash[id] || [];
    delete state.stash[id];
    text.value = drafts[id] || (state.agent ? '' : text.value);
    state.sent = [];
    state.mode = 'chat';
  }
  state.agent = id;
  localStorage.setItem('mc-agent', id);
  stopPolling();
  Object.assign(state, { after: 0, info: null, question: null, outNode: null, md: null, asked: {}, online: true,
    activity: [], steps: {}, group: null, day: '', events: [], firstId: 0, more: false, olderBusy: false });
  $('log').replaceChildren();
  renderQuestion(true);
  renderActivity();
  renderQueue();
  renderAttachments();
  resize();
  renderOlder();
  filesForget();
  if (id) pollEvents();
}

// ------------------------------------------------------------------ Ereignisse

function stopPolling() {
  if (state.poll) state.poll.abort();
  state.poll = null;
}

async function pollEvents() {
  const ctrl = new AbortController();
  state.poll = ctrl;
  const agent = state.agent;
  let delay = 1000;
  let idle = 0;
  while (!ctrl.signal.aborted && agent === state.agent) {
    try {
      const initial = state.after === 0;
      const data = await api('GET', `/events?agent=${agent}&after=${state.after}&wait=${initial ? 0 : 1}`, undefined, ctrl.signal);
      if (ctrl.signal.aborted) return;
      state.replaying = initial;   // Verlauf nachladen: einem alten Session-Wechsel nicht folgen
      if (initial) {
        state.events = [];
        state.firstId = 0;
        state.more = false;
      }
      for (const ev of data.events) {
        state.after = Math.max(state.after, ev.id);
        if (ev.kind === 'clear') {
          state.events = [];
          state.firstId = 0;
          state.more = false;
        }
        if (!['file', 'files', 'models'].includes(ev.kind)) state.events.push(ev);  // nur kurzlebig für den Dateibrowser
        apply(ev);
      }
      if (state.events.length > MAX_EVENTS) {
        state.events.splice(0, state.events.length - MAX_EVENTS);
        state.firstId = state.events[0].id;
        state.more = true;   // die abgeschnittenen gibt es weiterhin im Relay
      }
      if (!state.firstId && state.events.length) state.firstId = state.events[0].id;
      if (initial) {
        state.more = !!data.more;
        // maßgeblich ist der Zustand der Instanz, nicht das letzte Ereignis im geladenen Ausschnitt
        state.question = (data.agent.state && data.agent.state.question) || null;
      }
      updateAgent(data.agent);
      if (initial && data.events.length) scrollDown(true);
      renderOlder();
      delay = 1000;
      if (data.events.length) {
        idle = 0;
      } else if (data.agent && data.agent.online === false) {
        // Getrennte Instanz: selten nachfragen statt dauerhaft alle 0,4 s (Akku und Last)
        await sleep(Math.max(8000, data.retry || 0));
      } else if (data.retry) {
        // Das Relay antwortet sofort und nennt den Mindestabstand; im Leerlauf langsamer werden
        idle = Math.min(idle + 1, 4);
        await sleep(Math.min(data.retry * 2 ** idle, 2000));
      }
    } catch (e) {
      if (ctrl.signal.aborted) return;
      if (handleError(e)) return;
      setBadge('getrennt', 'bad');
      await sleep(delay);
      delay = Math.min(delay * 2, 15000);
    }
  }
}

// ------------------------------------------------------------------ Verlauf: ältere Ereignisse nachladen

function renderOlder() {
  $('older').hidden = !(state.more && state.firstId > 0);
}

/** Baut den Verlauf aus state.events neu auf (nachdem ältere Ereignisse dazugekommen sind). */
function rebuildLog() {
  const current = state.question;
  $('log').replaceChildren();
  Object.assign(state, { question: null, asked: {}, activity: [], outNode: null, md: null, outTool: undefined, steps: {}, group: null, day: '' });
  state.replaying = true;
  try {
    for (const ev of state.events) apply(ev);
  } finally {
    state.replaying = false;
  }
  if (current) state.question = current;
  renderQuestion(true);
  renderActivity();
}

async function loadOlder() {
  if (state.olderBusy || !state.firstId || !state.agent) return;
  state.olderBusy = true;
  $('older').disabled = true;
  try {
    const agent = state.agent;
    const data = await api('GET', `/events?agent=${agent}&before=${state.firstId}&wait=0`);
    if (agent !== state.agent) return;
    const log = $('log');
    const fromBottom = log.scrollHeight - log.scrollTop;   // Abstand zum Ende bleibt beim Einfügen oben
    if (data.events.length) {
      state.events = data.events.concat(state.events);
      state.firstId = data.events[0].id;
      rebuildLog();
      log.scrollTop = Math.max(0, log.scrollHeight - fromBottom);
    }
    state.more = !!data.more;
    renderOlder();
  } catch (e) {
    if (!handleError(e)) toast(e.message);
  } finally {
    state.olderBusy = false;
    $('older').disabled = false;
  }
}
$('older').addEventListener('click', loadOlder);

// Bilder und Videos bekommen ihre Höhe erst beim Laden: am Ende bleiben, wenn man dort war
let atEnd = true;
$('log').addEventListener('scroll', () => {
  atEnd = nearBottom();
  $('to-end').hidden = atEnd;
  if (atEnd) $('to-end').classList.remove('new');
}, { passive: true });
$('to-end').addEventListener('click', () => $('log').scrollTo({ top: $('log').scrollHeight, behavior: calm ? 'auto' : 'smooth' }));
for (const type of ['load', 'loadedmetadata']) $('log').addEventListener(type, () => { if (atEnd) scrollDown(true); }, true);

function nearBottom() {
  const log = $('log');
  return log.scrollHeight - log.scrollTop - log.clientHeight < 80;
}

function scrollDown(force) {
  const log = $('log');
  if (force || nearBottom()) log.scrollTop = log.scrollHeight;
}

function append(node) {
  const log = $('log');
  const stick = nearBottom();
  if (!node.classList.contains('steps')) closeSteps();
  log.append(node);
  if (!stick) $('to-end').classList.add('new');
  while (log.childNodes.length > MAX_LOG_NODES) log.firstChild.remove();
  if (stick) log.scrollTop = log.scrollHeight;
}

function line(cls, text) {
  const div = document.createElement('div');
  div.className = cls;
  div.textContent = text;
  state.outNode = null;
  state.md = null;
  append(div);
}

const clock = (at) => new Date(at * 1000).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

/** Trenner, wenn seit der letzten Anweisung ein neuer Tag begonnen hat. */
function dayLine(at) {
  if (!at) return;
  const d = new Date(at * 1000);
  const key = d.toDateString();
  if (key === state.day) return;
  state.day = key;
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  line('day', days === 0 ? 'Heute' : days === 1 ? 'Gestern'
    : d.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' }));
}

/** Knopf, der Text in die Zwischenablage legt und das kurz anzeigt. */
function copyButton(get, label = 'Kopieren') {
  const b = iconButton(ICON.copy, label, 'copy', async () => {
    try {
      await navigator.clipboard.writeText(get());
      b.innerHTML = ICON.check;   // festes SVG
      setTimeout(() => { b.innerHTML = ICON.copy; }, 1500);
    } catch (_) { toast('Kopieren erlaubt der Browser hier nicht.'); }
  });
  return b;
}

/** Ende eines Zugs: Antwort kopieren, Dauer und Uhrzeit; nach einem Abbruch „Weiter“. */
function turnFoot(d, at) {
  for (const s of Object.values(state.steps)) endStep(s, null);
  closeSteps();
  const answers = [...$('log').children];
  const last = answers.reverse().find((n) => n.classList.contains('md') || n.classList.contains('prompt'));
  const foot = document.createElement('div');
  foot.className = 'msg-foot';
  if (last && last._src) foot.append(copyButton(() => last._src.trim(), 'Antwort kopieren'));
  const info = document.createElement('span');
  info.textContent = [d.secs ? duration(d.secs) : '', at ? clock(at) : ''].filter(Boolean).join(' · ');
  foot.append(info);
  if (d.ok === false) foot.append(button('Weiter', '', async (ev) => { ev.target.disabled = true; await sendLine('weiter'); }));
  state.outNode = null;
  state.md = null;
  append(foot);
}

const duration = (s) => (s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min`);

// ------------------------------------------------------------------ Arbeitsschritte (Tool-Aufrufe)

const TOOLS = { bash: 'Befehl', view_image: 'Bild ansehen', web_search: 'Websuche', web_fetch: 'Seite laden', bild: 'Bild bearbeiten', video: 'Video' };

/** Ein Aufruf wird eine Zeile, die Befehl und Ausgabe aufklappt; aufeinanderfolgende bilden einen Block. */
function startStep(d, at) {
  if (state.steps[d.id]) return;
  if (!state.group) {
    const box = document.createElement('div');
    box.className = 'steps';
    const head = button('', 'steps-head', () => box.classList.toggle('folded'));
    head.hidden = true;
    const rows = document.createElement('div');
    rows.className = 'steps-rows';
    box.append(head, rows);
    state.group = { box, head, rows, count: 0, bad: 0 };
    state.outNode = null;
    state.md = null;
    append(box);
  }
  const g = state.group;
  const stick = nearBottom();
  const row = document.createElement('div');
  row.className = 'step run' + (d.sub ? ' sub' : '');
  const head = button('', 'step-head', () => {
    if (getSelection && String(getSelection())) return;
    const open = row.classList.toggle('open');
    head.setAttribute('aria-expanded', String(open));
    if (open) fillStep(s);
  });
  head.setAttribute('aria-expanded', 'false');
  const icon = document.createElement('span');
  icon.className = 'step-icon';
  const name = document.createElement('b');
  const tool = String(d.tool || '');
  name.textContent = (d.sub ? `${d.sub} · ` : '') + (TOOLS[tool] || tool.replace(/^bash/, 'Befehl').replace(/^subagent/, 'Subagent').replace(/^memory/, 'Gedächtnis'));
  const cmd = document.createElement('code');
  cmd.textContent = String(d.text || '').split('\n').find((l) => l.trim()) || '';
  const time = document.createElement('span');
  time.className = 'step-time';
  head.append(icon, name, cmd, time);
  const body = document.createElement('div');
  body.className = 'step-body';
  row.append(head, body);
  g.rows.append(row);
  g.count++;
  const s = { row, body, time, icon, group: g, at, text: String(d.text || ''), out: '', note: '', done: false };
  state.steps[d.id] = s;
  if (d.done) endStep(s, {});
  stepsHead(g);
  if (stick) scrollDown(true);
}

/** d: Ergebnis; null = Zug zu Ende, ohne dass eines kam. */
function endStep(s, d, at) {
  if (!s || s.done) return;
  s.done = true;
  const bad = !!(d && d.bad);
  s.out = d ? String(d.text || '') : '';
  s.note = d ? String(d.note || '') : '';
  s.row.classList.remove('run');
  s.row.classList.add(bad ? 'bad' : 'ok');
  s.icon.innerHTML = bad ? ICON.del : ICON.check;   // feste SVGs
  const secs = d && at && s.at ? at - s.at : 0;
  s.time.textContent = [s.note, secs >= 2 ? duration(secs) : ''].filter(Boolean).join(' · ');
  if (bad) s.group.bad++;
  if (s.row.classList.contains('open')) fillStep(s);
  stepsHead(s.group);
}

function fillStep(s) {
  const part = (label, value) => {
    const box = document.createElement('div');
    box.className = 'step-part';
    const pre = document.createElement('pre');
    pre.append(...(value.length <= LINKIFY_MAX ? imageFragments(value) : [value]));
    const bar = document.createElement('div');
    bar.className = 'step-label';
    bar.append(label, copyButton(() => value));
    box.append(bar, pre);
    return box;
  };
  const parts = [part('Eingabe', s.text)];
  if (s.out) parts.push(part('Ausgabe', s.out));
  else if (s.done) {
    const none = document.createElement('div');
    none.className = 'step-none';
    none.textContent = s.note === 'abgelehnt' ? 'Nicht ausgeführt.' : 'Keine Ausgabe.';
    parts.push(none);
  }
  s.body.replaceChildren(...parts);
}

function stepsHead(g) {
  g.head.hidden = g.count < 3;
  g.head.textContent = `${g.count} Schritte${g.bad ? ` · ${g.bad} mit Fehler` : ''}`;
}

/** Danach kommt etwas anderes: lange Blöcke einklappen, die Antwort ist wichtiger. */
function closeSteps() {
  const g = state.group;
  if (!g) return;
  state.group = null;
  if (g.count >= 3) g.box.classList.add('folded');
}

/** Eigene Anweisung als Blase, mit Vorschau der Bilder (vom Handy) oder ihrem Namen (/bild am Terminal). */
function promptLine(d, at) {
  dayLine(at);
  if (/^\/[a-z]/.test(d.text || '')) { line('cmd', d.text); return; }   // Befehl an miniCode, keine Nachricht
  const div = document.createElement('div');
  div.className = 'prompt';
  if (at) div.title = clock(at);
  const images = Array.isArray(d.images) ? d.images : [];
  if (images.length) {
    const thumbs = document.createElement('div');
    thumbs.className = 'thumbs';
    for (const im of images) {
      if (typeof im.id === 'string' && /^[a-f0-9]{32}$/.test(im.id)) {
        const img = document.createElement('img');
        img.src = '/api/upload?id=' + im.id;
        img.alt = im.name || 'Bild';
        img.loading = 'lazy';
        img.addEventListener('click', () => openLightbox(img.src));
        img.addEventListener('error', () => {
          const chip = document.createElement('span');
          chip.className = 'chip';
          chip.textContent = '📎 ' + (im.name || 'Bild') + ' (gelöscht)';
          img.replaceWith(chip);
        }, { once: true });
        thumbs.append(img);
      } else {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = '📎 ' + (im.name || 'Bild');
        thumbs.append(chip);
      }
    }
    div.append(thumbs);
  }
  for (const f of Array.isArray(d.files) ? d.files : []) {
    const chip = document.createElement('span');
    chip.className = 'chip file';
    chip.textContent = `${f.name} · ${fileSize(f.size)}`;
    div.append(chip);
  }
  if (d.text) div.append(d.text);
  const job = d.video ? `Video · ${d.video.seconds} s · ${d.video.aspect}` : d.edit ? `Bearbeiten · ${d.edit}` : '';
  const usable = images.filter((im) => /^[a-f0-9]{32}$/.test(im.id || ''));
  if (job) {
    const tag = document.createElement('div');
    tag.className = 'prompt-job';
    tag.textContent = job;
    div.append(tag);
  }
  state.outNode = null;
  state.md = null;
  append(div);
  const foot = document.createElement('div');
  foot.className = 'msg-foot right';
  foot.append(iconButton(ICON.again, 'Noch einmal ins Eingabefeld', '', () => {
    if (usable.length) useImages(usable, d.video ? 'video' : d.edit ? 'edit' : 'chat', d);
    else { text.value = d.text || ''; resize(); text.focus(); }
  }), copyButton(() => d.text || ''));
  append(foot);
}

/** Auf iPhone/iPad (auch als App) und Android: nativer Teilen-Dialog statt eines Downloads,
 *  der in einer installierten Web-App als schwarzes Vollbild ohne Zurück hängen bleibt. */
function sharePreferred() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod|Android/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** Datei aus dem Relay speichern: auf dem Handy per Teilen-Dialog (Fotos, Dateien, iMovie …),
 *  sonst als Blob-Download. Die Seite wird nie verlassen; Abbrechen führt einfach zurück. */
async function saveUpload(id, name) {
  const filename = String(name || 'datei').split('/').pop() || 'datei';
  try {
    const res = await fetch(`/api/upload?id=${id}&dl=1`, { credentials: 'same-origin' });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (_) { /* kein JSON */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const type = blob.type || 'application/octet-stream';
    let file = null;
    try { file = new File([blob], filename, { type }); } catch (_) { file = null; }
    if (file && sharePreferred() && navigator.canShare && navigator.share && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;   // abgebrochen: Oberfläche bleibt, wie sie war
        // sonst (z. B. zu groß oder kein Teilen möglich) normal herunterladen
      }
    }
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    a.rel = 'noopener';
    a.hidden = true;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  } catch (e) {
    if (handleError(e)) return;
    toast('Speichern fehlgeschlagen: ' + (e.message || e));
  }
}

/** Ergebnisvideo (Bild zu Video): Player mit Download-Link. */
function appendResultVideo(d) {
  const fig = document.createElement('figure');
  fig.className = 'result video';
  const v = document.createElement('video');
  v.src = '/api/upload?id=' + d.id;
  v.controls = true;
  v.playsInline = true;
  v.preload = 'metadata';
  fig.append(v);
  const cap = document.createElement('figcaption');
  const bits = [d.path || d.name || 'Video'];
  if (Number.isInteger(d.seconds)) bits.push(d.seconds + ' s');
  if (d.aspect) bits.push(d.aspect);
  cap.textContent = bits.join(' · ');
  const dl = document.createElement('a');
  dl.href = '/api/upload?id=' + d.id + '&dl=1';
  dl.download = d.name || 'video.mp4';
  dl.textContent = 'Herunterladen';
  dl.addEventListener('click', (ev) => { ev.preventDefault(); saveUpload(d.id, d.name || 'video.mp4'); });
  cap.append(' · ', dl);
  fig.append(cap);
  append(fig);
}

/** Ergebnisbild (z.B. mit einem Bildmodell bearbeitet): groß, mit Download-Link. */
function appendResultImage(d) {
  const fig = document.createElement('figure');
  fig.className = 'result';
  const img = document.createElement('img');
  img.src = '/api/upload?id=' + d.id;
  img.alt = d.name || 'Bild';
  img.loading = 'lazy';
  img.addEventListener('click', () => openLightbox(img.src, img.alt));
  fig.append(img);
  const cap = document.createElement('figcaption');
  cap.textContent = d.path || d.name || 'Bild';
  const dl = document.createElement('a');
  dl.href = '/api/upload?id=' + d.id + '&dl=1';
  dl.download = d.name || 'bild';
  dl.textContent = 'Herunterladen';
  dl.addEventListener('click', (ev) => { ev.preventDefault(); saveUpload(d.id, d.name || 'bild'); });
  const actions = document.createElement('div');
  actions.className = 'result-actions';
  actions.append(button('Weiter bearbeiten', '', () => useImages([d], 'edit')), button('Als Video', '', () => useImages([d], 'video')),
    button('Dazu fragen', '', () => useImages([d], 'chat')));
  img.addEventListener('error', () => { actions.remove(); dl.remove(); img.replaceWith('Bild nicht mehr im Relay, die Datei liegt im Projektordner.'); }, { once: true });
  cap.append(' · ', dl);
  fig.append(cap, actions);
  append(fig);
}

function openLightbox(src, alt) {
  const box = $('lightbox');
  const img = box.querySelector('img');
  img.hidden = false;
  img.alt = alt || '';
  img.src = src;
  box.querySelector('.lightbox-status').hidden = true;
  box.hidden = false;
}

function lightboxStatus(text) {
  const box = $('lightbox');
  const img = box.querySelector('img');
  img.hidden = true;
  img.removeAttribute('src');
  const p = box.querySelector('.lightbox-status');
  p.textContent = text;
  p.hidden = false;
  box.hidden = false;
}

// ------------------------------------------------------------------ Bilder aus dem Verlauf

// Bilddateien, die miniCode oder das Modell nennen (z.B. ein Screenshot in $TMPDIR): anklickbar.
// Erst der Klick lässt miniCode die Datei hochladen; das Relay hält sie wie andere Bilder 10 Tage.
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp)\b/i;
const IMAGE_PATH = /(?<![\w.\-\/~:])((?:~\/|\.{1,2}\/|\/)?(?:[\w.\-]+\/)*[\w\-][\w.\-]*\.(?:png|jpe?g|gif|webp))(?![\w\/]|\.\w)/gi;
const LINKIFY_MAX = 60000;

function imageLink(path) {
  const a = document.createElement('span');
  a.className = 'imglink';
  a.textContent = path;
  a.title = 'Bild anzeigen';
  a.setAttribute('role', 'button');
  a.tabIndex = 0;
  const open = (ev) => {
    ev.preventDefault();
    ev.stopPropagation();   // Befehlsausgabe nicht auf- oder zuklappen
    showAgentImage(path);
  };
  a.addEventListener('click', open);
  a.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') open(ev); });
  return a;
}

/** Text in Text- und Link-Knoten zerlegen. */
function imageFragments(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(IMAGE_PATH)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(imageLink(m[1]));
    last = m.index + m[1].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Bildpfade in einem gerenderten Block (Markdown) verlinken; Links und Knöpfe bleiben unberührt. */
function linkifyImages(root) {
  if (!IMAGE_EXT.test(root.textContent || '')) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement && n.parentElement.closest('a, button, .imglink, .md-code-head')
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    if (!IMAGE_EXT.test(n.data)) continue;
    const parts = imageFragments(n.data);
    if (parts.length > 1 || typeof parts[0] !== 'string') n.replaceWith(...parts);
  }
}

/** Ausgabe an einen Textblock hängen; enthält er Bildpfade, wird er mit Links neu aufgebaut
 *  (ein Pfad kann über zwei Ausgabestücke verteilt ankommen). */
function appendOutText(node, text) {
  node._raw = (node._raw || '') + text;
  if (node._raw.length > LINKIFY_MAX) { node.append(text); return; }
  const shown = node._raw.replace(/^\s*\n/, '').trimEnd().replace(/\n{3,}/g, '\n\n');   // Leerzeilen sind für das Terminal
  node.hidden = !shown;
  node.replaceChildren(...imageFragments(shown));
}

const CODE_FILE = /^(?:\.\/)?((?:[\w.@-]+\/)*[\w.@-]+\.(?:php|jsx?|tsx?|mjs|cjs|py|css|scss|html?|md|json|ya?ml|toml|sql|sh|go|rs|java|kt|cs?|cpp|h|rb|swift|vue|svelte|txt|xml|csv|ini|conf|env|lock|twig))(?::(\d+)(?::\d+)?)?$/;

/** Dateinamen in `Code` öffnen die Datei im Vorschaufenster, mit :Zeile an der Stelle. */
function linkifyFiles(root) {
  for (const c of root.querySelectorAll('code')) {
    const m = c.closest('pre, a') || c.firstElementChild ? null : CODE_FILE.exec(c.textContent);
    if (!m) continue;
    c.classList.add('filelink');
    c.title = 'Datei ansehen';
    c.tabIndex = 0;
    c.setAttribute('role', 'button');
    const open = (ev) => { ev.preventDefault(); openProjectFile(m[1], Number(m[2]) || 0); };
    c.addEventListener('click', open);
    c.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') open(ev); });
  }
}

async function openProjectFile(path, lineNo) {
  const base = filesSessionPath();
  const rel = base ? `${base}/${path}` : path;
  const agent = state.agent;
  const res = await filesRequest('file', rel);
  if (agent !== state.agent) return;
  if (res.error && !res.binary) { toast(`${path}: ${res.error}`); return; }
  openFileViewer(res.path || rel, res, lineNo);
}

const randomHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');

async function showAgentImage(path) {
  if (!state.agent || !state.online) {
    lightboxStatus('miniCode ist nicht verbunden – das Bild liegt auf dem Rechner von miniCode.');
    return;
  }
  const req = randomHex(16);
  lightboxStatus(`Lade ${path} …`);
  const answer = new Promise((resolve) => {
    state.imageWaits[req] = resolve;
    setTimeout(() => resolve({ error: 'miniCode antwortet nicht' }), 30000);
  });
  try {
    await api('POST', '/command', { agent: state.agent, kind: 'image', text: path, req });
  } catch (e) {
    delete state.imageWaits[req];
    if (handleError(e)) {
      $('lightbox').hidden = true;
      return;
    }
    lightboxStatus(`✗ ${e.message}`);
    return;
  }
  const d = await answer;
  delete state.imageWaits[req];
  if ($('lightbox').hidden) return;   // inzwischen geschlossen
  if (d.error || !/^[a-f0-9]{32}$/.test(d.id || '')) {
    lightboxStatus(`✗ ${d.path || path}: ${d.error || 'kein Bild'}`);
    return;
  }
  openLightbox('/api/upload?id=' + d.id, d.path || path);
}
$('lightbox').addEventListener('click', () => { $('lightbox').hidden = true; });
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || dialogOpen() || $('lightbox').hidden) return;
  $('lightbox').hidden = true;
  ev.stopImmediatePropagation();   // nur das Oberste schließen
});

function apply(ev) {
  const d = ev.data || {};
  switch (ev.kind) {
    case 'out': {
      if (d.md && typeof Markdown !== 'undefined') {
        appendMarkdown(d.text || '');
        break;
      }
      state.md = null;
      const tool = !!d.tool;
      if (!state.outNode || state.outTool !== tool) {
        state.outNode = document.createElement('div');
        state.outNode.className = tool ? 'out tool' : 'out';
        state.outTool = tool;
        if (tool) state.outNode.addEventListener('click', toggleTool);
        append(state.outNode);
      }
      const stick = nearBottom();
      appendOutText(state.outNode, d.text || '');
      if (tool) markClamped(state.outNode);
      if (stick) scrollDown(true);
      break;
    }
    case 'prompt':
      arrived(d.cmd, d.text);
      promptLine(d, d.old ? 0 : ev.at);
      break;
    case 'notice':
      if (d.cmd) arrived(d.cmd);
      line('notice', d.text || '');
      break;
    case 'question':
      state.asked[d.qid] = d;
      state.question = d;
      renderQuestion(true);
      break;
    case 'step':
      startStep(d, ev.at);
      break;
    case 'result':
      endStep(state.steps[d.id], d, ev.at);
      break;
    case 'done':
      turnFoot(d, ev.at);
      break;
    case 'models': {
      const wait = state.modelWaits[d.req];
      if (wait) wait(d);
      break;
    }
    case 'answered':
      // bei Befehlen steht das Ergebnis schon an ihrer Zeile
      if (!(['confirm', 'critical'].includes((state.asked[d.qid] || {}).type) && Object.values(state.steps).some((s) => !s.done))) {
        line('answer', answerLabel(state.asked[d.qid], d));
      }
      if (state.question && state.question.qid === d.qid) {
        state.question = null;
        renderQuestion();
      }
      break;
    case 'activity': {
      // Startzeit aus der Serverzeit des Ereignisses, damit die Sekunden auch nach dem Neuladen stimmen
      const at = ev.at ? Math.min(ev.at * 1000, Date.now()) : Date.now();
      state.activity = (d.items || []).map((it) => ({ text: it.text || '', start: at - (it.secs || 0) * 1000 }));
      renderActivity();
      break;
    }
    case 'image': {
      const wait = state.imageWaits[d.req];
      if (wait) wait(d);
      const fw = state.fileWaits[d.req];
      if (fw) fw({ ...d, image: true });   // Bild aus dem Dateibrowser
      if (!d.req && typeof d.id === 'string' && /^[a-f0-9]{32}$/.test(d.id)) appendResultImage(d);
      break;
    }
    case 'video':
      if (!d.req && typeof d.id === 'string' && /^[a-f0-9]{32}$/.test(d.id)) appendResultVideo(d);
      break;
    case 'files':
    case 'file':
    case 'download':
    case 'deleted':
    case 'restored':
    case 'uploaded': {
      const fw = state.fileWaits[d.req];
      if (fw) fw(d);
      break;
    }
    case 'switched':
      line('notice', `⇄ Session gewechselt: ${d.name || ''}`);
      if (!state.replaying && d.to) followSession(d.to);
      break;
    case 'clear':
      // /clear: Gespräch im Web-UI leeren
      $('log').replaceChildren();
      Object.assign(state, { outNode: null, md: null, outTool: undefined, asked: {}, question: null, activity: [], steps: {}, group: null, day: '' });
      renderQuestion();
      renderActivity();
      break;
    case 'state':
      state.info = { ...(state.info || {}), ...d };
      // Ein Ereignis kann nur einen Teil des Zustands tragen: Fehlendes heißt „unverändert“
      if ('busy' in d && !d.busy) state.activity = [];
      if ('question' in d) state.question = d.question || null;
      renderQuestion();
      renderQueue();
      renderState();
      break;
    default:
      break;
  }
}

/** Ausgabe eines Befehls: auf 3 Zeilen gekürzt, Antippen klappt auf und zu. */
function markClamped(node) {
  if (!node.classList.contains('open')) {
    node.classList.toggle('clamped', node.scrollHeight > node.clientHeight + 2);
  }
}
function toggleTool(ev) {
  const node = ev.currentTarget;
  if (!node.classList.contains('clamped') && !node.classList.contains('open')) return;
  if (getSelection && String(getSelection())) return;   // Text markieren klappt nicht zu
  node.classList.toggle('open');
}

/** Text des Modells: als Markdown sammeln und höchstens einmal je Frame neu zeichnen. */
const MD_MAX = 200000;
function appendMarkdown(chunk) {
  state.outNode = null;
  if (!state.md) {
    const node = document.createElement('div');
    node.className = 'md';
    state.md = { node, src: '', queued: false, fixed: 0 };
    append(node);
  }
  const md = state.md;
  md.src += chunk;
  md.node._src = md.src;
  if (md.queued) return;
  md.queued = true;
  requestAnimationFrame(() => {
    md.queued = false;
    const stick = nearBottom();
    if (md.src.length > MD_MAX) {
      md.node.className = 'out';
      md.node.textContent = md.src;
    } else {
      try {
        // Fertige Absätze bleiben stehen, nur der wachsende Rest wird neu gezeichnet: schneller bei
        // langen Antworten, und markierter Text bleibt markiert
        const cut = md.fixed + Markdown.settled(md.src.slice(md.fixed));
        const draw = (src, part) => {
          Markdown.render(src.replace(/^\n+/, ''), part);
          linkifyImages(part);
          linkifyFiles(part);
        };
        if (!md.tail) { md.tail = document.createElement('div'); md.tail.className = 'md-part'; md.node.append(md.tail); }
        if (cut > md.fixed) {
          draw(md.src.slice(md.fixed, cut), md.tail);
          md.fixed = cut;
          md.tail = document.createElement('div');
          md.tail.className = 'md-part';
          md.node.append(md.tail);
        }
        draw(md.src.slice(md.fixed), md.tail);
      } catch (_) {
        md.node.className = 'out';
        md.node.textContent = md.src;
      }
    }
    if (stick) scrollDown(true);
  });
}

/** Kurze Beschreibung einer beantworteten Rückfrage für den Verlauf. */
function answerLabel(q, d) {
  const raw = (d.text || '').trim();
  const t = raw.replace(/^nein:\s*/i, '');   // Ablehnung mit Grund
  if (t !== raw) return `→ abgelehnt: ${t}`;
  const who = d.by === 'terminal' ? ' (Terminal)' : '';
  if (d.by === 'abbruch') return '→ abgebrochen';
  const type = q ? q.type : '';
  let what;
  if (type === 'confirm') {
    what = t === '' || /^(j|ja|y|yes)$/i.test(t) ? 'ausgeführt'
      : /^(a|immer|always)$/i.test(t) ? 'ausgeführt, ab jetzt ohne Rückfrage'
      : /^(n|nein|no)$/i.test(t) ? 'abgelehnt' : `abgelehnt: ${t}`;
  } else if (type === 'critical') {
    what = /^(j|ja|y|yes)$/i.test(t) ? 'ausgeführt' : /^(|n|nein|no)$/i.test(t) ? 'abgelehnt' : `abgelehnt: ${t}`;
  } else {
    const opts = (q && q.options) || [];
    const n = /^\d+$/.test(t) ? Number(t) : 0;
    what = n >= 1 && n <= opts.length ? opts[n - 1] : t || '(leer)';
  }
  return `→ ${what}${who}`;
}

function updateAgent(agent) {
  const i = state.agents.findIndex((a) => a.id === agent.id);
  if (i >= 0) state.agents[i] = agent;
  // Instanz-Zustand mit dem ergänzen, was schon per Ereignis kam (ein einzelnes state-Ereignis
  // kann unvollständig sein, z. B. beim Nachladen des Verlaufs)
  if (agent.state) state.info = { ...agent.state, ...(state.info || {}) };
  state.online = agent.online;
  renderState();
  renderQuestion();
}

function setBadge(text, cls) {
  const b = $('badge');
  b.textContent = text;
  b.className = 'badge ' + cls;
}

/** miniCode hat die Session gewechselt: der neuen Instanz folgen, sobald sie angemeldet ist. */
async function followSession(id) {
  try { await untilOnline(id); } catch (_) { return; }
  selectAgent(id);
  loadAgents();
}

// ------------------------------------------------------------------ Wartende Anweisungen

/** Eine geschickte Anweisung ist im Verlauf angekommen (oder verfallen). */
function arrived(cmd, value) {
  const i = state.sent.findIndex((s) => (cmd ? s.id === cmd : s.text === value));
  if (i >= 0) state.sent.splice(i, 1);
  renderQueue();
}

function queueRow(label, value, remove) {
  const li = document.createElement('li');
  const b = document.createElement('b');
  b.textContent = label;
  const span = document.createElement('span');
  span.textContent = value;
  span.title = value;
  li.append(b, span);
  if (remove) li.append(iconButton(ICON.del, 'Zurücknehmen', '', remove));
  return li;
}

/** Was geschickt ist, aber noch nicht läuft: unterwegs oder in der Warteschlange von miniCode. */
function renderQueue() {
  const waiting = state.online && state.info && Array.isArray(state.info.queue) ? state.info.queue : [];
  const now = Date.now();
  // ältere miniCode-Versionen melden keine Warteschlange: nach einer Minute nicht mehr anzeigen
  state.sent = state.sent.filter((s) => waiting.some((w) => w.id === s.id) || now - s.at < 60000);
  const rows = waiting.map((w) => ['Wartet', w.text || (w.images ? 'Anhang' : ''), w.id]);
  for (const s of state.sent) if (!waiting.some((w) => w.id === s.id)) rows.push(['Gesendet', s.text || 'Anhang', 0]);
  const el = $('queue');
  const key = JSON.stringify(rows);
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.hidden = !rows.length;
  el.replaceChildren(...rows.map(([label, value, id]) => queueRow(label, value, id ? () => unqueue(id) : null)));
}

async function unqueue(id) {
  const own = state.sent.find((s) => s.id === id);
  try {
    await api('POST', '/command', { agent: state.agent, kind: 'unqueue', text: String(id) });
  } catch (e) {
    if (!handleError(e)) toast(e.message);
    return;
  }
  state.sent = state.sent.filter((s) => s.id !== id);
  if (own && own.text && !text.value.trim()) { text.value = own.text; resize(); }   // zum Ändern zurück ins Feld
}

async function sendLine(value) {
  const agent = state.agent;
  try {
    if (sleeping()) await wake(agent);
    await api('POST', '/command', { agent, kind: 'prompt', text: value });
    return true;
  } catch (e) {
    if (!handleError(e)) toast(e.message);
    return false;
  }
}

/** Sessions der Instanz (state.sessions): wechseln, umbenennen, aus der Liste nehmen, neu anlegen. */
// ------------------------------------------------------------------ Sessions-Leiste (links)

const wideLayout = matchMedia('(min-width: 900px)');
const wideFiles = matchMedia('(min-width: 1200px)');   // beide Leisten nur, wenn daneben genug Platz bleibt
function sideShown() {
  return wideLayout.matches ? !$('app').classList.contains('side-hidden') : $('app').classList.contains('side-open');
}
function toggleSide(show = !sideShown()) {
  if (wideLayout.matches) {
    $('app').classList.toggle('side-hidden', !show);
    localStorage.setItem('mc-side', show ? '1' : '0');
  } else {
    if (show) $('app').classList.remove('files-open');   // am Handy nur eine Schublade
    $('app').classList.toggle('side-open', show);
  }
}
/** Am Handy schließt die Schublade nach einer Auswahl; am PC bleibt die Leiste stehen. */
function closeSideOnPhone() { if (!wideLayout.matches) toggleSide(false); }
if (localStorage.getItem('mc-side') === '0') $('app').classList.add('side-hidden');
$('side-open').addEventListener('click', () => toggleSide());
$('side-close').addEventListener('click', () => toggleSide(false));
$('side-scrim').addEventListener('click', () => toggleSide(false));
for (const m of [wideLayout, wideFiles]) m.addEventListener('change', () => $('app').classList.remove('side-open', 'files-open'));

const ICON = {
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V7a2.5 2.5 0 0 0-2.5-2.5H7A2.5 2.5 0 0 0 4.5 7v6A2.5 2.5 0 0 0 7 15.5h1.5"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  again: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v5h5"/></svg>',
  star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 4 2.5 5.1 5.6.8-4 3.9.9 5.6-5-2.6-5 2.6.9-5.6-4-3.9 5.6-.8z"/></svg>',
  edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z"/><path d="m13.5 6.5 4 4"/></svg>',
  del: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};
function iconButton(svg, label, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `icon ${cls}`;
  b.innerHTML = svg;   // feste SVGs von oben, kein Nutzertext
  b.setAttribute('aria-label', label);
  b.title = label;
  b.addEventListener('click', (ev) => { ev.stopPropagation(); onClick(); });
  return b;
}
/** Zustand einer anderen Instanz aus der Übersicht: wartet sie auf eine Antwort oder arbeitet sie? */
function agentMark(id) {
  const a = (state.agents || []).find((x) => x.id === id && x.online && x.id !== state.agent);
  return !a || !a.state ? '' : a.state.question ? 'asks' : a.state.busy ? 'works' : '';
}

/** Umbenennen und Schließen bei parallelen Chats: geht auch, während sie arbeiten bzw. ruhen. */
function sessionActions(s, live, inTerminal) {
  const act = document.createElement('div');
  act.className = 'sess-act';
  const run = async (kind, data, to) => {
    try { await chatCommand(kind, { text: s.id, ...data }, to); } catch (e) { if (!handleError(e)) toast(e.message); return false; }
    await loadAgents();
    return true;
  };
  act.append(iconButton(ICON.edit, `${s.name} umbenennen`, 'edit', async () => {
    const n = await dialog({ title: 'Name des Chats', value: s.name, ok: 'Umbenennen' });
    if (n && n.trim() && n.trim() !== s.name) await run('rename', { name: n.trim() }, live || helper());
  }));
  if (!inTerminal) {
    act.append(iconButton(ICON.del, `${s.name} schließen`, 'del', async () => {
      if (!await dialog(s.temp
        ? { title: `„${s.name}“ löschen?`, message: 'Der temporäre Chat und seine Dateien werden gelöscht.', ok: 'Löschen', danger: true }
        : { title: `„${s.name}“ aus der Liste nehmen?`, message: 'Das Gespräch bleibt im Projektordner gespeichert.', ok: 'Aus der Liste nehmen' })) return;
      if (await run('close', {}, helper(s.id)) && s.id === state.agent) {
        const next = helper(s.id);
        if (next) selectAgent(next.id);
      }
    }));
  }
  return act;
}

function sessionRow(s, info) {
  const li = document.createElement('li');
  li.className = 'sess';
  li.dataset.id = s.id;
  li.classList.toggle('active', !!s.active);
  li.classList.toggle('busy', !!(s.active && info.busy));
  li.classList.toggle('elsewhere', !!s.elsewhere);
  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'sess-main';
  const mark = s.active ? '' : agentMark(s.id);
  if (mark) li.classList.add(mark);
  const dot = document.createElement('span');
  dot.className = 'sess-dot';
  const name = document.createElement('span');
  name.className = 'sess-name';
  name.textContent = s.name;
  const meta = document.createElement('span');
  meta.className = 'sess-meta';
  const many = !!info.parallel;
  const live = (state.agents || []).find((a) => a.id === s.id && a.online);
  const inTerminal = many && !!live && !live.state.worker;
  li.classList.toggle('live', many && !!live);
  meta.textContent = [mark === 'asks' ? 'wartet auf dich' : mark === 'works' ? 'arbeitet' : '', s.path === './' ? '' : s.path,
    s.elsewhere && !many ? 'andere Instanz' : s.updated, inTerminal ? 'Terminal' : ''].filter(Boolean).join(' · ');
  main.title = `${s.name}\n${s.path}${s.updated ? `\n${s.updated}` : ''}${inTerminal ? '\nIm Terminal geöffnet' : s.elsewhere && !many ? '\nIn einer anderen miniCode-Instanz geöffnet' : ''}`;
  main.append(dot, name, meta);
  li.append(main);
  if (many) {
    main.addEventListener('click', () => { if (s.active) closeSideOnPhone(); else goTo(s.id); });
    li.append(sessionActions(s, live, inTerminal));
    return li;
  }
  if (s.elsewhere) {
    // in einer anderen Instanz geladen: dorthin springen (falls verbunden), nicht übernehmen
    const there = (state.agents || []).some((a) => a.id === s.id && a.online);
    main.disabled = !there;
    main.addEventListener('click', () => { selectAgent(s.id); closeSideOnPhone(); });
    return li;
  }
  main.addEventListener('click', async () => {
    if (s.active) { closeSideOnPhone(); return; }
    if (info.busy && !await dialog({ title: 'Nach diesem Zug wechseln?', message: 'miniCode arbeitet gerade und wechselt erst danach.', ok: 'Wechseln' })) return;
    main.disabled = true;
    if (await sendLine(`/sessions @${s.id}`)) closeSideOnPhone();
    main.disabled = false;
  });
  const act = document.createElement('div');
  act.className = 'sess-act';
  act.append(iconButton(ICON.edit, `${s.name} umbenennen`, 'edit', async () => {
    const n = await dialog({ title: 'Name der Session', value: s.name, ok: 'Umbenennen' });
    if (n && n.trim() && n.trim() !== s.name) await sendLine(`/name @${s.id} ${n.trim()}`);
  }));
  if (!s.active) {
    act.append(iconButton(ICON.del, `${s.name} schließen`, 'del', async () => {
      if (await dialog(s.temp
        ? { title: `„${s.name}“ löschen?`, message: 'Der temporäre Chat und seine Dateien werden gelöscht.', ok: 'Löschen', danger: true }
        : { title: `„${s.name}“ aus der Liste nehmen?`, message: 'Das Gespräch bleibt im Projektordner gespeichert.', ok: 'Aus der Liste nehmen' })) {
        await sendLine(`/schliessen @${s.id}`);
      }
    }));
  }
  li.append(act);
  return li;
}

let sessionFolders = ['.'];      // Ordner-Vorschläge für /neu (eine Ebene unter dem Startordner)
let sessionFoldersKey = '';
let folderActive = -1;           // per Pfeiltasten hervorgehobener Eintrag in der Ordnerliste

function renderSessions() {
  const info = state.info || {};
  const list = sessionList();
  $('side-new').disabled = !list;
  if (!list) $('new-session').hidden = true;
  $('sessions-empty').textContent = !state.agent ? 'Noch keine miniCode-Instanz verbunden.'
    : !list && !state.online ? 'miniCode ist gerade nicht verbunden.'
    : !list ? 'Diese miniCode-Version kennt noch keine Sessions (/update).' : '';
  $('sessions-root').textContent = list && info.root ? `Startordner ${info.root}` : '';
  $('sessions-root').title = $('sessions-root').textContent;
  // DOM nur bei echter Änderung neu aufbauen: die Statusabfrage kommt im Sekundentakt und ein
  // replaceChildren würde sonst das offene Ordner-Popup (datalist) bei jedem Tick zurücksetzen.
  const listEl = $('sessions');
  $('new-chat').disabled = $('temp-chat').disabled = !list;
  $('temp-chat').hidden = !(Array.isArray(info.commands) && info.commands.some((c) => c.name === '/temp'));
  $('session-filter').hidden = (list || []).length < 8;
  const find = $('session-filter').hidden ? '' : $('session-filter').value.trim().toLowerCase();
  const rows = (list || []).filter((s) => !find || `${s.name} ${s.path}`.toLowerCase().includes(find));
  $('side-dot').hidden = !(state.agents || []).some((a) => agentMark(a.id) === 'asks');
  const rowsKey = JSON.stringify([!!info.busy, rows.map((s) => [
    (state.agents || []).filter((a) => a.id === s.id && a.online).map((a) => !!a.state.worker),
    agentMark(s.id),
    s.id, s.name, s.path, s.active, s.updated, s.elsewhere,
    s.elsewhere ? (state.agents || []).some((a) => a.id === s.id && a.online) : null,
  ])]);
  if (listEl.dataset.key !== rowsKey) {
    listEl.dataset.key = rowsKey;
    listEl.replaceChildren(...rows.map((s) => sessionRow(s, info)));
  }
  const cmd = (Array.isArray(info.commands) ? info.commands : []).find((c) => c.name === '/neu');
  const folders = cmd && cmd.options && Array.isArray(cmd.options[0]) ? cmd.options[0] : ['.'];
  const foldersKey = JSON.stringify(folders);
  if (foldersKey !== sessionFoldersKey) {
    sessionFoldersKey = foldersKey;
    sessionFolders = folders.slice();
    if (folderListOpen()) renderFolderList();   // offene Liste sofort auf den neuen Stand bringen
  }
}

const quoteArg = (v) => (/^[^\s"'\\]+$/.test(v) ? v : `"${v.replace(/(["\\])/g, '\\$1')}"`);

// Eigene Ordnerliste statt <datalist>: das native Popup setzte unter iOS/Android und beim
// ständigen Status-Update aus (sprang an den Anfang oder verschwand ganz).
function folderListOpen() {
  return !$('new-session-folders').hidden;
}
function folderLabel(f) {
  return f === '.' ? '. (Startordner)' : f;
}
function renderFolderList() {
  const input = $('new-session-path');
  const list = $('new-session-folders');
  const cur = input.value.trim();
  const raw = cur.toLowerCase();
  const all = !raw || sessionFolders.includes(cur);   // getippt wird gefiltert, sonst alles zeigen
  const items = sessionFolders.filter((f) => all
    || f.toLowerCase().includes(raw) || folderLabel(f).toLowerCase().includes(raw));
  list.replaceChildren();
  folderActive = -1;
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'folder-empty';
    li.textContent = 'Kein Ordner gefunden';
    list.append(li);
    return;
  }
  items.forEach((f) => {
    const li = document.createElement('li');
    li.className = 'folder-item';
    li.setAttribute('role', 'option');
    li.dataset.value = f;
    li.textContent = folderLabel(f);
    li.addEventListener('pointerdown', (ev) => ev.preventDefault());   // Fokus bleibt im Feld (Handy)
    li.addEventListener('click', () => pickFolder(f));
    list.append(li);
  });
}
function placeFolderList() {
  const input = $('new-session-path');
  const list = $('new-session-folders');
  const r = input.getBoundingClientRect();
  list.style.left = Math.max(8, r.left) + 'px';
  list.style.top = (r.bottom + 4) + 'px';
  list.style.width = Math.max(180, r.width) + 'px';
  const room = Math.max(120, window.innerHeight - r.bottom - 16);
  list.style.maxHeight = Math.min(260, room) + 'px';
}
function openFolderList() {
  const list = $('new-session-folders');
  if ($('new-session').hidden) return;
  if (list.hidden) {
    list.hidden = false;
    $('new-session-path').setAttribute('aria-expanded', 'true');
  }
  placeFolderList();
  renderFolderList();
}
function closeFolderList() {
  const list = $('new-session-folders');
  if (!list || list.hidden) return;
  list.hidden = true;
  $('new-session-path').setAttribute('aria-expanded', 'false');
  folderActive = -1;
}
function pickFolder(f) {
  $('new-session-path').value = f;
  closeFolderList();
}

function showNewSession(show) {
  $('new-session').hidden = !show;
  if (show) $('new-session-path').focus();
  else { closeFolderList(); $('new-session-path').value = ''; $('new-session-name').value = ''; }
}
$('new-session-path').addEventListener('focus', openFolderList);
$('new-session-path').addEventListener('click', openFolderList);
$('new-session-path').addEventListener('input', () => {
  if (folderListOpen()) renderFolderList(); else openFolderList();
});
$('new-session-path').addEventListener('keydown', (ev) => {
  const list = $('new-session-folders');
  if (ev.key === 'Escape') {
    if (folderListOpen()) { ev.stopPropagation(); closeFolderList(); }
    return;
  }
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault();
    if (!folderListOpen()) { openFolderList(); return; }
    const items = [...list.querySelectorAll('.folder-item')];
    if (!items.length) return;
    folderActive = ev.key === 'ArrowDown'
      ? (folderActive + 1) % items.length
      : (folderActive <= 0 ? items.length - 1 : folderActive - 1);
    items.forEach((el, i) => el.classList.toggle('active', i === folderActive));
    items[folderActive].scrollIntoView({ block: 'nearest' });
    return;
  }
  if (ev.key === 'Enter' && folderListOpen()) {
    const items = [...list.querySelectorAll('.folder-item')];
    if (folderActive >= 0 && items[folderActive]) {   // Auswahl statt Formular absenden
      ev.preventDefault();
      pickFolder(items[folderActive].dataset.value);
    }
  }
});
document.addEventListener('pointerdown', (ev) => {
  if (!folderListOpen()) return;
  if (ev.target === $('new-session-path') || $('new-session-folders').contains(ev.target)) return;
  closeFolderList();
});
window.addEventListener('resize', closeFolderList);
window.addEventListener('scroll', (ev) => {
  if (folderListOpen() && !(ev.target instanceof Node && $('new-session-folders').contains(ev.target))) {
    closeFolderList();
  }
}, true);
$('session-filter').addEventListener('input', () => renderSessions());
async function startChat(command) {
  if ((state.info || {}).parallel) { await newChat(command === '/temp' ? { temp: true } : { folder: currentFolder() }); return; }
  if ((state.info || {}).busy && !await dialog({ title: 'Nach diesem Zug beginnen?', message: 'miniCode arbeitet gerade und wechselt erst danach.', ok: 'Neuer Chat' })) return;
  if (await sendLine(command)) closeSideOnPhone();
}
$('new-chat').addEventListener('click', () => startChat(`/neu ${quoteArg(filesSessionPath() || '.')}`));
$('temp-chat').addEventListener('click', () => startChat('/temp'));
$('side-new').addEventListener('click', () => showNewSession($('new-session').hidden));
$('new-session-cancel').addEventListener('click', () => showNewSession(false));
$('new-session').addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); showNewSession(false); } });
$('new-session').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  closeFolderList();
  const folder = $('new-session-path').value.trim() || '.';
  const name = $('new-session-name').value.trim();
  if ((state.info || {}).parallel) {
    if (await newChat({ folder, name })) showNewSession(false);
    return;
  }
  if ((state.info || {}).busy && !await dialog({ title: 'Nach diesem Zug anlegen?', message: 'miniCode arbeitet gerade und legt die Session erst danach an.', ok: 'Anlegen' })) return;
  if (await sendLine(`/neu ${quoteArg(folder)}${name ? ' ' + name : ''}`)) {
    showNewSession(false);
    closeSideOnPhone();
  }
});
renderSessions();

// ------------------------------------------------------------------ Dateibrowser (rechte Leiste)

const files = {
  path: null,        // aktueller Ordner, relativ zum Startordner (null = noch nicht geladen)
  parent: null,      // übergeordneter Ordner (null = Startordner)
  root: '',          // Name des Startordners
  entries: [],
  truncated: false,
  sessionId: null,   // aktive Session, zu der die Liste gehört (wechselt → neu laden)
  online: true,
  loading: false,
  error: '',         // Fehler beim Laden der Liste
  note: '',          // kurze Meldung (z. B. Datei nicht lesbar)
  viewing: '',       // Datei im Vorschau-Fenster (für Herunterladen)
  viewId: '',        // Upload-id der Vorschau (Video): Herunterladen direkt von dort
  pending: '',       // Datei, deren Anfrage gerade läuft (Spinner in der Zeile)
  uploading: false,  // Dateien werden gerade in den Ordner hochgeladen
  undo: '',          // Eintrag im Papierkorb von miniCode zu files.note (Rückgängig)
  noteOk: false,     // files.note ist eine Erfolgsmeldung (grün statt rot)
};

const FILES_ICON = {
  dir: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 6.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>',
  file: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.5h7l4 4v13h-11z"/><path d="M13.5 3.5v4h4"/></svg>',
  down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-5-5 5 5 5-5M5 19h14"/></svg>',
  del: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10 11v4.5M14 11v4.5"/></svg>',
};

function fileSize(n) {
  n = Math.max(0, Number(n) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0).replace('.', ',')} KB`;
  return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

function filesVisible() {
  return wideFiles.matches ? !$('app').classList.contains('files-hidden') : $('app').classList.contains('files-open');
}
function toggleFiles(show = !filesVisible()) {
  if (wideFiles.matches) {
    $('app').classList.toggle('files-hidden', !show);
    localStorage.setItem('mc-files', show ? '1' : '0');
  } else {
    if (show) $('app').classList.remove('side-open');   // am Handy nur eine Schublade
    $('app').classList.toggle('files-open', show);
  }
  if (show) filesLoad();
}
if (localStorage.getItem('mc-files') === '0') $('app').classList.add('files-hidden');
$('files-open').addEventListener('click', () => toggleFiles());
$('files-close').addEventListener('click', () => toggleFiles(false));
$('files-scrim').addEventListener('click', () => toggleFiles(false));
$('files-refresh').addEventListener('click', async () => {
  if (sleeping()) { try { await wake(); } catch (e) { if (!handleError(e)) toast(e.message); return; } }
  filesLoad();
});
$('files-up').addEventListener('click', () => {
  if (files.parent !== null && files.parent !== undefined) filesLoad(files.parent);
});
$('files-upload').addEventListener('click', () => $('files-upload-input').click());
$('files-upload-input').addEventListener('change', (ev) => {
  const picked = [...ev.target.files];
  ev.target.value = '';
  filesUpload(picked);
});

/** Ordner der aktiven Session (state.sessions), relativ zum Startordner. */
function currentSession() {
  const list = sessionList() || (state.info || {}).sessions || [];
  return list.find((s) => s.active);
}
const currentFolder = () => filesSessionPath() || '.';
function filesSessionPath() {
  const active = currentSession();
  if (active && active.temp) return '';   // eigener Ordner, dort die oberste Ebene
  const p = active && typeof active.path === 'string' ? active.path : '';
  return p === './' ? '' : p;
}

/** Anfrage an miniCode (Befehl files/file); die Antwort kommt als Ereignis mit derselben req. */
function filesRequest(kind, path, timeoutMs = 20000, extra = null) {
  const req = randomHex(16);
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      delete state.fileWaits[req];
      resolve(res);
    };
    const timer = setTimeout(() => finish({ error: 'miniCode antwortet nicht.' }), timeoutMs);
    state.fileWaits[req] = finish;
    if (!state.agent || !state.online) { finish({ error: 'miniCode ist nicht verbunden.' }); return; }
    api('POST', '/command', { agent: state.agent, kind, text: path, req, ...(extra || {}) }).catch((e) => {
      finish({ error: handleError(e) ? 'Nicht angemeldet.' : (e.message || 'Fehler') });
    });
  });
}

/** Beim Instanzwechsel: Liste verwerfen, die nächste Zustandsmeldung lädt sie neu. */
function filesForget() {
  files.path = null;
  files.parent = null;
  files.entries = [];
  files.truncated = false;
  files.error = '';
  files.note = '';
  files.noteOk = false;
  files.loading = false;
  files.sessionId = null;
  files.viewing = '';
  files.viewId = '';
  files.pending = '';
  files.uploading = false;
  renderFiles();
}

/** Session- oder Verbindungswechsel: beim Ordner der aktiven Session neu beginnen. */
function filesStateSync() {
  const info = state.info || {};
  if (info.root) files.root = info.root;
  const active = currentSession();
  const sid = active ? active.id : '';
  if (sid === files.sessionId && state.online === files.online) return;
  files.sessionId = sid;
  files.online = state.online;
  files.path = null;
  files.parent = null;
  files.entries = [];
  files.truncated = false;
  files.error = '';
  files.note = '';
  files.noteOk = false;
  files.loading = false;
  if (filesVisible()) filesLoad(); else renderFiles();
}

async function filesLoad(path) {
  if (path !== undefined) files.path = path;
  if (!filesVisible()) { renderFiles(); return; }
  files.error = '';
  files.note = '';
  files.noteOk = false;
  if (!state.agent) { files.error = 'Noch keine miniCode-Instanz verbunden.'; renderFiles(); return; }
  if (!state.online) {
    files.error = sleeping() ? 'Der Chat ruht. Neu laden weckt ihn auf.' : 'miniCode ist gerade nicht verbunden.';
    renderFiles();
    return;
  }
  if (files.path === null) files.path = filesSessionPath();
  const agent = state.agent;
  const want = files.path;
  files.loading = true;
  renderFiles();
  const res = await filesRequest('files', want);
  if (agent !== state.agent || want !== files.path) return;
  files.loading = false;
  if (res.error) { files.error = res.error; renderFiles(); return; }
  files.path = res.path || '';
  files.parent = res.parent === undefined ? null : res.parent;
  if (res.root) files.root = res.root;
  files.entries = Array.isArray(res.entries) ? res.entries : [];
  files.truncated = !!res.truncated;
  renderFiles();
}

/** Klick auf eine Datei: Text zeigt die Vorschau, Bilder öffnen die Lightbox (wie Bildlinks im Verlauf). */
const VIDEO_FILE = /\.(mp4|m4v|mov|webm)$/i;

/** Dateityp fürs Vorschaufenster: 'md' gerendert, 'html' als Seite (iframe), sonst Code. */
function fileKind(name) {
  const n = String(name || '').toLowerCase();
  if (/\.(md|markdown)$/.test(n)) return 'md';
  if (/\.(html?|xhtml)$/.test(n)) return 'html';
  return '';
}

async function filesPreview(rel, name) {
  const agent = state.agent;
  const kind = fileKind(name);
  files.note = '';
  files.noteOk = false;
  files.pending = rel;   // kleiner Spinner an der Zeile, bis die Antwort da ist
  renderFiles();
  // HTML als Vorschau: Datei wie beim Download ans Relay (dort als Dokument mit eigener CSP ausgeliefert);
  // Videos lädt miniCode vorher hoch – das kann bei großen Dateien länger als 20 s dauern
  const res = await filesRequest(kind === 'html' ? 'download' : 'file', rel, VIDEO_FILE.test(name) ? 180000 : 20000);
  if (agent !== state.agent) return;
  files.pending = '';
  if (kind === 'html') {
    if (res.error || !/^[a-f0-9]{32}$/.test(res.id || '')) {
      files.note = `${name}: ${res.error || 'Keine Vorschau möglich.'}`;
      renderFiles();
      return;
    }
    renderFiles();
    openFileViewer(res.path || rel, { size: res.size, html: `/api/upload?id=${res.id}&html=1` });
    return;
  }
  renderFiles();
  if (res.error && res.binary) { openFileViewer(res.path || rel, res); return; }  // kein Text: Fenster mit Download
  if (res.error) { files.note = `${name}: ${res.error}`; renderFiles(); return; }
  if (res.image) {
    if (!/^[a-f0-9]{32}$/.test(res.id || '')) { files.note = `${name}: Bild konnte nicht geladen werden.`; renderFiles(); return; }
    openLightbox('/api/upload?id=' + res.id, res.path || rel);
    return;
  }
  openFileViewer(res.path || rel, res);
}

function fileRow(e) {
  const li = document.createElement('li');
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'file-row' + (e.dir ? ' is-dir' : '');
  b.title = e.name;
  const ico = document.createElement('span');
  ico.className = 'file-ico';
  ico.innerHTML = e.dir ? FILES_ICON.dir : FILES_ICON.file;   // feste SVGs, kein Nutzertext
  const name = document.createElement('span');
  name.className = 'file-name';
  name.textContent = e.name;
  const size = document.createElement('span');
  size.className = 'file-size dim';
  size.textContent = e.dir ? '' : fileSize(e.size);
  b.append(ico, name, size);
  b.addEventListener('click', () => {
    const rel = files.path ? `${files.path}/${e.name}` : e.name;
    if (e.dir) filesLoad(rel); else filesPreview(rel, e.name);
  });
  const rel = files.path ? `${files.path}/${e.name}` : e.name;
  const busy = files.pending === rel;
  li.className = 'file-item' + (busy ? ' is-busy' : '');
  li.append(b);
  if (busy) {
    const sp = document.createElement('span');
    sp.className = 'file-spin';
    sp.title = 'Lädt …';
    sp.setAttribute('role', 'status');
    sp.setAttribute('aria-label', 'Lädt …');
    li.append(sp);
  } else if (!e.dir) {
    const dl = document.createElement('button');
    dl.type = 'button';
    dl.className = 'icon file-dl';
    dl.innerHTML = FILES_ICON.down;   // festes SVG, kein Nutzertext
    dl.title = `${e.name} herunterladen`;
    dl.setAttribute('aria-label', `${e.name} herunterladen`);
    dl.addEventListener('click', () => filesDownload(rel, e.name, dl));
    li.append(dl);
    if (filesDeletable()) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon file-del';
      del.innerHTML = FILES_ICON.del;   // festes SVG, kein Nutzertext
      del.title = `${e.name} löschen`;
      del.setAttribute('aria-label', `${e.name} löschen`);
      del.addEventListener('click', () => filesDelete(rel, e.name));
      li.append(del);
    }
  }
  return li;
}

/** Löschen nur im Ordner der aktiven Session anbieten (miniCode prüft es zusätzlich). */
function filesDeletable() {
  const s = filesSessionPath();
  if (s === '') return true;
  return files.path === s || String(files.path || '').startsWith(s + '/');
}

/** Datei nach Rückfrage löschen und die Liste neu laden. */
async function filesDelete(rel, name) {
  const agent = state.agent;
  // mit Papierkorb genügt „Rückgängig“; ältere miniCode-Versionen löschen endgültig
  if (!(state.info || {}).trash
    && !await dialog({ title: 'Endgültig löschen?', message: rel, ok: 'Löschen', danger: true })) return;
  if (agent !== state.agent) return;
  files.note = '';
  files.noteOk = false;
  files.pending = rel;
  renderFiles();
  const res = await filesRequest('delete', rel);
  if (agent !== state.agent) return;
  files.pending = '';
  if (res.error) { files.note = `${name}: ${res.error}`; renderFiles(); return; }
  await filesLoad();   // Datei ist weg: Liste frisch holen
  if (agent !== state.agent) return;
  files.note = `${name} gelöscht.`;
  files.noteOk = true;
  files.undo = res.undo || '';
  renderFiles();
}

async function filesRestore() {
  const agent = state.agent;
  const token = files.undo;
  files.undo = '';
  const res = await filesRequest('restore', token);
  if (agent !== state.agent) return;
  await filesLoad();
  files.note = res.error || `${res.name} wiederhergestellt.`;
  files.noteOk = !res.error;
  renderFiles();
}

/** Datei herunterladen: miniCode lädt sie ans Relay, der Browser holt sie von dort (wie ein Upload). */
async function filesDownload(rel, name, btn) {
  const agent = state.agent;
  if (btn) btn.disabled = true;
  files.noteOk = false;
  files.pending = rel;
  renderFiles();   // Spinner an der Zeile, solange miniCode die Datei hochlädt
  const res = await filesRequest('download', rel);
  if (btn) btn.disabled = false;
  if (agent !== state.agent) return;
  files.pending = '';
  if (res.error || !/^[a-f0-9]{32}$/.test(res.id || '')) {
    files.note = `${name}: ${res.error || 'Download fehlgeschlagen.'}`;
    renderFiles();
    return;
  }
  files.note = '';
  files.noteOk = false;
  renderFiles();
  await saveUpload(res.id, res.name || name);
}

/** Dateien in den gerade angezeigten Ordner hochladen: erst ans Relay, dann miniCode beauftragen. */
async function filesUpload(picked) {
  const list = [...picked];
  if (!list.length || !state.agent || files.uploading) return;
  const agent = state.agent;
  const folder = files.path === null ? filesSessionPath() : files.path;
  files.note = '';
  files.noteOk = false;
  files.uploading = true;
  renderFiles();
  try {
    const uploaded = [];
    for (const f of list) {
      const form = new FormData();
      form.append('file', f, f.name || 'datei');
      const up = await api('POST', '/upload/file', form);
      if (agent !== state.agent) return;
      uploaded.push({ id: up.id, name: up.name || f.name || 'datei' });
    }
    const res = await filesRequest('upload', folder, 180000, { files: uploaded });
    if (agent !== state.agent) return;
    files.uploading = false;
    if (res.error) {
      if (Array.isArray(res.files) && res.files.length) await filesLoad();   // Teilerfolg: Liste zeigen
      files.note = res.error;
      files.noteOk = false;
      renderFiles();
      return;
    }
    const names = (Array.isArray(res.files) ? res.files : []).map((x) => x && x.name).filter(Boolean);
    const msg = names.length === 1 ? `Hochgeladen: ${names[0]}`
      : `${names.length || uploaded.length} Dateien hochgeladen` + (names.length ? `: ${names.join(', ')}` : '');
    await filesLoad();
    files.note = msg;
    files.noteOk = true;
    renderFiles();
  } catch (e) {
    if (agent !== state.agent) return;
    if (handleError(e)) return;
    files.note = 'Hochladen fehlgeschlagen: ' + (e.message || e);
    files.noteOk = false;
  } finally {
    if (agent === state.agent) {
      files.uploading = false;
      renderFiles();
    }
  }
}

function renderFiles() {
  const list = $('files-list');
  const status = $('files-status');
  const pathEl = $('files-path');
  pathEl.replaceChildren();
  const crumb = (label, path) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'crumb';
    b.textContent = label;
    if (path === files.path) {
      b.classList.add('current');
      b.disabled = true;
      b.setAttribute('aria-current', 'true');
    } else {
      b.addEventListener('click', () => filesLoad(path));
    }
    return b;
  };
  pathEl.append(crumb(files.root || 'Projekt', ''));
  let acc = '';
  for (const seg of String(files.path || '').split('/').filter(Boolean)) {
    acc = acc ? `${acc}/${seg}` : seg;
    const sep = document.createElement('span');
    sep.className = 'crumb-sep';
    sep.textContent = '/';
    pathEl.append(sep, crumb(seg, acc));
  }
  $('files-up').disabled = files.loading || !!files.error || files.parent === null || files.parent === undefined;
  $('files-upload').disabled = files.uploading || files.loading || !!files.error || files.path === null
    || !state.agent || !state.online;
  list.replaceChildren();
  if (files.loading) {
    status.className = 'files-status dim';
    status.textContent = 'Lädt …';
    return;
  }
  if (files.error) {
    status.className = 'files-status error';
    status.textContent = files.error;
    return;
  }
  for (const e of files.entries) list.append(fileRow(e));
  status.className = 'files-status' + (files.note ? (files.noteOk ? ' ok' : ' error') : ' dim');
  status.textContent = files.uploading ? 'Lade hoch …' : files.note || (files.path === null ? ''
    : files.entries.length === 0 ? 'Ordner ist leer.'
    : files.truncated ? `… nur die ersten ${files.entries.length} Einträge`
    : `${files.entries.length} ${files.entries.length === 1 ? 'Eintrag' : 'Einträge'}`);
  if (files.undo && files.note) status.append(' ', button('Rückgängig', 'link', filesRestore));
  else files.undo = '';
}

function openFileViewer(rel, res, lineNo = 0) {
  files.viewing = rel;
  $('fileview-title').textContent = rel;
  const size = fileSize(res.size);
  $('fileview-meta').textContent = res.truncated ? `${size} · gekürzt` : size;
  const body = $('fileview-body');
  body.replaceChildren();
  body.className = 'fileview-body';
  $('fileview-box').classList.toggle('html', !!res.html);
  $('fileview-box').classList.toggle('video', !!res.video);
  files.viewId = '';
  if (res.video && /^[a-f0-9]{32}$/.test(res.id || '')) {   // Video: Player (Bereichsanfragen, spulbar)
    files.viewId = res.id;
    body.classList.add('video');
    const v = document.createElement('video');
    v.src = '/api/upload?id=' + res.id;
    v.controls = true;
    v.playsInline = true;
    v.preload = 'metadata';
    body.append(v);
  } else if (res.error) {   // Binärdatei o. ä.: nur Hinweis, herunterladen über den Knopf oben
    body.classList.add('msg');
    body.textContent = res.error;
  } else if (res.html) {   // HTML als Seite: sandbox-iframe ohne Skripte und ohne Zugriff auf die Oberfläche
    body.classList.add('html');
    const frame = document.createElement('iframe');
    frame.src = res.html;
    frame.title = `Vorschau: ${rel}`;
    frame.setAttribute('sandbox', '');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    body.append(frame);
  } else if (!lineNo && fileKind(rel.split('/').pop()) === 'md' && typeof Markdown !== 'undefined') {
    const md = document.createElement('div');
    md.className = 'md';
    try {
      Markdown.render(res.text || '', md);
      body.append(md);
    } catch (_) {
      const pre = document.createElement('pre');
      pre.className = 'code';
      pre.textContent = res.text || '';
      body.append(pre);
    }
  } else {   // Textdateien: klassische Code-Ansicht
    const pre = document.createElement('pre');
    pre.className = 'code lines';
    pre.append(...String(res.text || '').replace(/\n$/, '').split('\n').map((l) => {
      const row = document.createElement('span');
      row.className = 'ln';
      Markdown.highlight(l + '\n', rel.split('.').pop(), row);
      return row;
    }));
    body.append(pre);
  }
  body.scrollTop = 0;
  setTimeout(() => {   // erst sichtbar, dann hinscrollen
    const row = lineNo ? body.querySelectorAll('.ln')[lineNo - 1] : null;
    if (row) { row.classList.add('mark'); row.scrollIntoView({ block: 'center' }); }
  });
  $('fileview-note').hidden = !res.truncated;
  $('fileview-note').textContent = res.truncated ? `Die Datei ist größer (${size}) – angezeigt wird nur der Anfang.` : '';
  $('fileview').hidden = false;
}
$('fileview-close').addEventListener('click', () => { $('fileview').hidden = true; files.viewId = ''; });
$('fileview').addEventListener('click', (ev) => {
  if (ev.target === $('fileview')) { $('fileview').hidden = true; files.viewId = ''; }
});
$('fileview-download').addEventListener('click', () => {
  if (files.viewId) {   // bereits im Relay (Video-Vorschau): direkt von dort speichern
    saveUpload(files.viewId, (files.viewing || 'video').split('/').pop());
    return;
  }
  if (files.viewing) filesDownload(files.viewing, files.viewing.split('/').pop(), $('fileview-download'));
});
renderFiles();

/** Kopfzeile: erst was vom Normalfall abweicht, dann Belegung und Kosten, dann das Modell. */
function statusLine(info) {
  const parts = (info.status || '').split('│').map((p) => p.trim()).filter(Boolean);
  const warn = parts.filter((p) => /^(ohne Rückfrage|Sandbox|Prüfung AUS)/.test(p));
  const context = parts.find((p) => /Tokens/.test(p)) || '';
  const short = context.split(' · ').slice(1).join(' · ');   // ohne „42k / 200k Tokens“
  const model = parts.find((p) => info.model && p.startsWith(info.model)) || info.model || '';
  return [...warn, wideLayout.matches ? context : short, wideLayout.matches ? model : String(info.model || '').split('/').pop()]
    .filter(Boolean).join(' · ');
}

function renderTitle() {
  const wait = state.online && state.question;
  document.title = `${wait ? '❗ Rückfrage · ' : state.online && (state.info || {}).busy ? '… ' : ''}miniCode`;
}

function renderState() {
  renderTitle();
  const info = state.info || {};
  if (!state.online) setBadge(waking[state.agent] ? 'startet …' : sleeping() ? 'ruht' : 'getrennt', waking[state.agent] ? 'busy' : sleeping() ? '' : 'bad');
  else if (info.busy) setBadge('arbeitet', 'busy');
  else setBadge('bereit', 'ok');
  $('status').textContent = statusLine(info);
  $('status').title = info.status || '';
  $('stop').hidden = !(info.busy && state.online);
  $('attach').hidden = !info.images;   // ältere miniCode-Versionen können keine Bilder
  renderMedia();
  renderModel();
  renderEmpty();
  renderSessions();
  filesStateSync();
  renderActivity();
  const opt = [...$('agent').options].find((o) => o.value === state.agent);
  const a = state.agents.find((x) => x.id === state.agent);
  if (opt && a) opt.textContent = agentLabel({ ...a, online: state.online, state: info });
}

// ------------------------------------------------------------------ Rückfragen

function button(text, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  if (cls) b.className = cls;
  b.addEventListener('click', onClick);
  return b;
}

/** Antwort auf die Frage q; ist sie inzwischen (z.B. am Terminal) erledigt, passiert nichts. */
async function answer(q, text) {
  if (!state.question || state.question.qid !== q.qid) { toast('Diese Rückfrage ist schon beantwortet.'); return; }
  const box = $('question');
  const controls = box.querySelectorAll('button, input');
  controls.forEach((el) => { el.disabled = true; });
  const note = document.createElement('div');
  note.className = 'q-sent';
  note.textContent = 'Wird gesendet …';
  box.append(note);
  try {
    await api('POST', '/command', { agent: state.agent, kind: 'answer', qid: q.qid, text });
    note.textContent = `${answerLabel(q, { text, by: 'handy' })} · gesendet, wartet auf miniCode …`;
  } catch (e) {
    note.remove();
    if (!handleError(e)) toast(e.message);
    controls.forEach((el) => { el.disabled = false; });
  }
}

// ------------------------------------------------------------------ Was gerade läuft

let activityTimer = null;

/** Zeile über der Eingabe, wie die Statuszeile im Terminal: Spinner, Arbeitsschritte, Sekunden. */
function renderActivity() {
  const el = $('activity');
  const busy = !!(state.info && state.info.busy) && state.online;
  if (!busy) {
    el.hidden = true;
    clearInterval(activityTimer);
    activityTimer = null;
    return;
  }
  const draw = () => {
    const now = Date.now();
    const secs = (from) => Math.max(0, Math.floor((now - from) / 1000));
    let shown = 0;
    for (const s of Object.values(state.steps)) {   // laufende Schritte zählen an ihrer Zeile
      if (s.done) continue;
      shown++;
      if (s.at) s.time.textContent = duration(secs(s.at * 1000));
    }
    const parts = state.activity.filter((a) => !(shown && /^(.+: )?(bash|Bild|Video)\b/.test(a.text)))
      .map((a) => `${a.text.charAt(0).toUpperCase()}${a.text.slice(1)} · ${duration(secs(a.start))}`);
    el.textContent = state.question ? 'Wartet auf deine Antwort' : parts.length ? parts.join('  ·  ') : shown ? '' : 'Arbeitet …';
    el.classList.toggle('still', !!state.question);
    el.hidden = !el.textContent;
  };
  draw();
  clearInterval(activityTimer);
  activityTimer = setInterval(draw, 1000);
}

/** Stern neben einer Option: setzt/entfernt den Favoriten, die Karte bleibt offen. */
async function toggleStar(q, i, star) {
  const on = !star.classList.contains('on');
  star.classList.toggle('on', on);
  star.textContent = on ? '★' : '☆';
  star.classList.add('pending');
  try {
    await api('POST', '/command', { agent: state.agent, kind: 'answer', qid: q.qid, text: `*${i + 1}` });
  } catch (e) {
    star.classList.toggle('on', !on);
    star.textContent = on ? '☆' : '★';
    star.classList.remove('pending');
    if (!handleError(e)) toast(e.message);
  }
}

/** force: auch zeichnen, wenn sich nichts geändert hat (die Karte war nach einer Antwort gesperrt). */
function renderQuestion(force = false) {
  renderTitle();
  const box = $('question');
  const q = state.online ? state.question : null;
  const key = q ? JSON.stringify(q) : '';
  if (!force && box.dataset.key === key) return;   // sonst verlöre das Eingabefeld beim Tippen den Fokus
  box.dataset.key = key;
  // Dieselbe Frage neu gezeigt (z.B. nach einem Stern): Scrollstand und Eingabe behalten
  const same = q && box.dataset.qid === q.qid;
  const old = box.querySelector('input');
  const keep = same && old ? { top: box.scrollTop, text: old.value, focus: document.activeElement === old } : null;
  box.dataset.qid = q ? q.qid : '';
  box.replaceChildren();
  box.hidden = !q;
  if (!q) return;
  const title = document.createElement('div');
  title.className = 'q-title';
  const head = { confirm: 'Befehl ausführen?', critical: '⚠ Kritischer Befehl', ask: 'Frage' }[q.type] || 'Rückfrage';
  title.textContent = q.type === 'ask' ? q.title : `${head} · ${q.title || ''}`;
  box.append(title);
  if (q.reason) {
    const r = document.createElement('div');
    r.className = 'q-reason';
    r.textContent = q.reason;
    box.append(r);
  }
  if (q.command) {
    const pre = document.createElement('pre');
    pre.className = 'q-command';
    pre.textContent = q.command;
    box.append(pre);
  }
  const row = document.createElement('div');
  row.className = 'q-buttons';
  const input = document.createElement('input');
  input.type = 'text';
  // „nein:“ davor, damit ein Grund wie „ja“ oder „a“ nie als Zustimmung ankommt
  const reject = () => answer(q, input.value.trim() ? `nein: ${input.value.trim()}` : 'n');
  if (q.type === 'confirm') {
    row.append(
      button('Ausführen', 'ok', () => answer(q, '')),
      button('Immer', '', async () => {
        if (await dialog({ title: 'Ab jetzt ohne Rückfrage?', message: 'miniCode führt Befehle bis zum Ende der Sitzung ohne Rückfrage aus. Kritische Befehle fragen weiterhin.', ok: 'Immer ausführen' })) answer(q, 'a');
      }),
      button('Ablehnen', 'danger', reject),
    );
    input.placeholder = 'Grund für die Ablehnung (optional)';
  } else if (q.type === 'critical') {
    row.append(
      button('Ja, ausführen', 'danger', async () => {
        if (await dialog({ title: 'Kritischen Befehl ausführen?', message: q.command || '', ok: 'Ja, ausführen', danger: true })) answer(q, 'j');
      }),
      button('Ablehnen', 'ok', reject),
    );
    input.placeholder = 'Grund für die Ablehnung (optional)';
  } else {
    row.classList.toggle('list', q.layout === 'list');
    const starred = Array.isArray(q.starred) ? q.starred : null;
    (q.options || []).forEach((o, i) => {
      const pick = button(o, 'option', () => answer(q, String(i + 1)));
      if (!starred) { row.append(pick); return; }
      const wrap = document.createElement('div');
      wrap.className = 'option-row';
      const star = button(starred[i] ? '★' : '☆', 'star' + (starred[i] ? ' on' : ''), () => toggleStar(q, i, star));
      star.title = 'Favorit: steht dann immer oben';
      star.setAttribute('aria-label', `${o} als Favorit ${starred[i] ? 'entfernen' : 'markieren'}`);
      wrap.append(pick, star);
      row.append(wrap);
    });
    input.placeholder = q.placeholder || (q.options && q.options.length ? 'Eigene Antwort …' : 'Antwort …');
    row.append(button('Senden', 'ok', () => { if (input.value.trim()) answer(q, input.value.trim()); }));
  }
  box.append(row, input);
  if (keep) {
    input.value = keep.text;
    box.scrollTop = keep.top;
    if (keep.focus) input.focus();
  }
}

// ------------------------------------------------------------------ Senden

const text = $('text');
text.value = drafts[state.agent] || '';
function resize() {
  text.style.height = 'auto';
  text.style.height = text.scrollHeight + 'px';
  saveDraft(state.agent, text.value);
  if (typeof updateSend === 'function') updateSend();
}
function updateSend() {
  const ready = state.attachments.filter((a) => a.status === 'ready').length;
  const pics = readyImages().length;
  const loading = state.attachments.some((a) => a.status === 'loading');
  const needText = pics > 0 && !text.value.trim() && mediaMode() !== 'chat';
  // Arbeitet miniCode und ist nichts getippt, steht dort nur Stopp
  $('submit').hidden = !$('stop').hidden && !text.value.trim() && !state.attachments.length;
  $('submit').disabled = (!text.value.trim() && !ready) || loading || !state.agent || needText || !!mediaProblem();
}
text.addEventListener('input', () => { resize(); updateSend(); slash.dismissed = false; renderSlash(); });
text.addEventListener('focus', () => renderSlash());
text.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== text) hideSlash(); }, 150));
text.addEventListener('click', () => renderSlash());
// Am PC (Maus, echte Tastatur): Enter sendet, Shift+Enter oder Strg+Enter macht eine neue Zeile.
// Am Handy bleibt Enter der Zeilenumbruch, gesendet wird mit dem Knopf (oder Strg+Enter an einer Tastatur).
const desktop = matchMedia('(hover: hover) and (pointer: fine)').matches;
$('keys-section').hidden = !desktop;
text.addEventListener('keydown', (ev) => {
  if (slashKey(ev)) return;
  if (ev.key === 'ArrowUp' && !text.value && !ev.isComposing) {   // letzte Anweisung zurückholen
    const last = state.events.filter((e) => e.kind === 'prompt' && e.data && e.data.text).pop();
    if (last) { ev.preventDefault(); text.value = last.data.text; resize(); }
    return;
  }
  if (ev.key !== 'Enter' || ev.isComposing || ev.keyCode === 229) return;
  const mod = ev.ctrlKey || ev.metaKey;
  if (!desktop) {
    if (mod) {
      ev.preventDefault();
      $('send').requestSubmit();
    }
    return;
  }
  if (ev.shiftKey || ev.altKey) return;     // Standard: neue Zeile
  ev.preventDefault();
  if (mod) {                                 // Strg+Enter fügt selbst keinen Umbruch ein
    text.setRangeText('\n', text.selectionStart, text.selectionEnd, 'end');
    resize();
  } else {
    $('send').requestSubmit();
  }
});

$('send').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  stopDictation();
  const value = text.value.trim();
  let images = readyImages().map((a) => a.id);
  const files = state.attachments.filter((a) => a.status === 'ready' && a.kind === 'file').map((a) => ({ id: a.id }));
  const agent = state.agent;   // gilt auch, wenn während des Zuschneidens gewechselt wird
  if ((!value && !images.length && !files.length) || !agent) return;
  if (state.attachments.some((a) => a.status === 'loading')) return;
  const mode = images.length ? mediaMode() : 'chat';
  if ((mode !== 'chat' && !value) || mediaProblem()) return;   // Bearbeiten und Video brauchen eine Anweisung
  const video = mode === 'video';
  const editModel = mode === 'edit' ? editModelData().id : '';
  const direct = !!(imageInfo() || {}).direct;
  $('submit').disabled = true;
  try {
    if (sleeping()) await wake(agent);
    warnSameFolder();
    let videoReq = null;
    if (video) {
      const m = videoModelData();
      if (!m) throw new Error('Kein Videomodell');
      const secs = (Array.isArray(m.seconds) ? m.seconds : []).filter((s) => Number.isInteger(s));
      if (!secs.includes(state.videoSeconds)) throw new Error('Diese Länge kann das Modell nicht');
      // Startbild, bei Venice-Modellen mit Endbild auch das zweite Bild, beide im gleichen Format
      const atts = readyImages().slice(0, m.end_frame ? 2 : 1);
      images = [];
      for (const att of atts) images.push(await croppedImageId(att, state.videoAspect));
      videoReq = { model: m.id, seconds: state.videoSeconds, aspect: state.videoAspect };
    }
    const line = (t) => api('POST', '/command', { agent, kind: 'prompt', text: t });
    if (editModel && !direct) await line(`/bildmodell ${editModel}`);   // ältere miniCode-Versionen
    const res = await api('POST', '/command', { agent, kind: 'prompt', text: value, images, ...(files.length ? { files } : {}),
      ...(videoReq ? { video: videoReq } : images.length && direct ? { edit: { model: editModel } } : {}) });
    if (editModel && !direct) await line('/bildmodell aus');
    if (agent !== state.agent) {
      saveDraft(agent, '');
      delete state.stash[agent];
      return;
    }
    state.sent.push({ id: res.id, text: value, images: images.length + files.length, at: Date.now() });
    scrollDown(true);
    renderQueue();
    if (text.value.trim() === value) text.value = '';
    clearAttachments();
    resize();
    hideSlash();
    offerPush();
  } catch (e) {
    if (!handleError(e)) toast(e.message);
  } finally {
    updateSend();
  }
});

$('stop').addEventListener('click', async () => {
  const agent = state.agent;
  const paid = state.activity.some((a) => /^(Bild|Video) /.test(a.text));
  if (!await dialog({ title: 'Laufenden Zug stoppen?', message: paid ? 'Der Auftrag läuft beim Anbieter weiter und kann trotzdem abgerechnet werden.' : 'Was miniCode schon geändert hat, bleibt. Mit „weiter“ setzt du später fort.', ok: 'Stoppen', cancel: 'Weiterlaufen lassen', danger: true })) return;
  try {
    await api('POST', '/command', { agent, kind: 'interrupt', text: '' });
  } catch (e) {
    if (!handleError(e)) toast(e.message);
  }
});

// ------------------------------------------------------------------ Bilder anhängen

const MAX_IMAGES = 10;
const IMAGE_EDGE = 1568;          // längste Seite (größere verkleinert Claude ohnehin)
const KEEP_BYTES = 1500000;       // kleine PNG/WebP/GIF unverändert hochladen (Text bleibt scharf)

function imageInfo() {
  const im = state.info && state.info.image;
  return im && typeof im === 'object' ? im : null;
}

function imageModelList() {
  const im = imageInfo();
  return im && Array.isArray(im.models) ? im.models : [];
}

/** Bild-verstehende Chatmodelle des aktuellen Providers (Top 20, vom CLI gefiltert). */
function imageChatModels() {
  const im = imageInfo();
  return im && Array.isArray(im.chat) ? im.chat : [];
}

// ------------------------------------------------------------------ Video (Bild zu Video, OpenUncensored und Venice)

const ASPECT_SIZE = { '1:1': [720, 720], '16:9': [1280, 720], '9:16': [720, 1280] };

function videoInfo() {
  const v = state.info && state.info.video;
  return v && typeof v === 'object' ? v : null;
}

function videoModels() {
  const v = videoInfo();
  return v && Array.isArray(v.models) ? v.models : [];
}

/** Videomodelle, die zu den angehängten Bildern passen: zwei Bilder = nur Modelle mit Endbild,
 *  ein Bild = keine, die zwingend ein Endbild brauchen (Übergangsmodelle). */
function videoChoices() {
  const models = videoModels();
  return readyImages().length >= 2 ? models.filter((m) => m.end_frame) : models.filter((m) => m.end_frame !== 'required');
}

function videoModelData() {
  const models = videoChoices();
  const id = localStorage.getItem('mc-video-model') || (videoInfo() || {}).model;
  return models.find((m) => m.id === id) || models[0] || null;
}

function videoUsd(m, seconds) {
  const prices = Array.isArray(m.prices) ? m.prices : [];
  const res = m.default_resolution || null;
  const hit = prices.find((p) => p.seconds === seconds && (p.resolution || null) === res)
    || prices.find((p) => p.seconds === seconds);
  return hit ? Number(hit.usd) || 0 : 0;
}

function usdText(v) {
  return (Number(v) || 0).toFixed(2).replace('.', ',') + ' $';
}

// ------------------------------------------------------------------ Was mit den Bildern passiert

const readyImages = () => state.attachments.filter((a) => a.status === 'ready' && a.kind !== 'file');

/** Gewählter Modus, soweit miniCode ihn gerade anbietet. */
function mediaMode() {
  if (state.mode === 'edit' && imageModelList().length) return 'edit';
  if (state.mode === 'video' && videoModels().length) return 'video';
  return 'chat';
}

function editModelData() {
  const models = imageModelList();
  const id = localStorage.getItem('mc-edit-model');
  return models.find((m) => m.id === id) || models[0] || null;
}

/** Warum sich so nicht senden lässt, sonst ''. */
function mediaProblem() {
  const n = readyImages().length;
  if (!n) return '';
  const mode = mediaMode();
  if (mode === 'video') {
    if (n > 2) return 'Höchstens zwei Bilder: Startbild und Endbild. Bitte die anderen entfernen.';
    if (!videoModelData()) {
      return n === 2
        ? 'Kein Videomodell hier nimmt ein Endbild. Das geht mit Venice-Modellen (z. B. MiniMax H3 Chili, Kling 4): '
          + 'Venice-Key einrichten (/connect venice) und miniCode aktualisieren. Sonst ein Bild entfernen.'
        : 'Kein Videomodell für ein einzelnes Bild verfügbar.';
    }
  }
  if (mode === 'edit') {
    const m = editModelData();
    const max = Number.isInteger(m.max) && m.max > 0 ? m.max : MAX_IMAGES;
    if (n > max) return `${m.name || m.id} nimmt ${max === 1 ? 'nur ein Bild' : `höchstens ${max} Bilder`}.`;
  }
  return '';
}

/** Modellliste je Modus; nur neu aufbauen, wenn sie sich geändert hat (offene Auswahl). */
function fillModels(mode) {
  const sel = $('image-model');
  const chat = state.info && typeof state.info.model === 'string' ? state.info.model : '';
  const lists = {
    chat: [['', chat ? `${chat} (aktuell)` : 'Chat-Modell'], ...imageChatModels().filter((m) => m.id !== chat).map((m) => [m.id, m.label || m.id])],
    edit: imageModelList().map((m) => [m.id, m.name || m.id]),
    video: videoChoices().map((m) => [m.id, (m.name || m.id) + (m.end_frame ? ' · Endbild' : '')]),
  };
  const key = JSON.stringify([mode, lists[mode]]);
  if (sel.dataset.key !== key) {
    sel.dataset.key = key;
    sel.replaceChildren(...lists[mode].map(([id, label]) => {
      const o = document.createElement('option');
      o.value = id;
      o.textContent = label;
      return o;
    }));
  }
  if (mode === 'chat') sel.value = '';
  else sel.value = ((mode === 'edit' ? editModelData() : videoModelData()) || {}).id || '';
  sel.hidden = lists[mode].length < 2;
}

const PLACEHOLDER = { chat: 'Anweisung an miniCode …', edit: 'Was soll am Bild anders werden?', video: 'Was soll im Video passieren?' };

/** Auswahl unter den angehängten Bildern: Fragen (Chat), Bearbeiten oder Video, mit Modell und Preis. */
function renderMedia() {
  const ready = readyImages();
  const mode = ready.length ? mediaMode() : 'chat';
  const can = { chat: true, edit: imageModelList().length > 0, video: videoModels().length > 0 };
  text.placeholder = PLACEHOLDER[mode];
  $('media').hidden = !ready.length || !(can.edit || can.video || imageChatModels().length > 1);
  if ($('media').hidden) { updateSend(); return; }
  $('media-mode').hidden = !(can.edit || can.video);
  for (const b of $('media-mode').children) {
    b.hidden = !can[b.dataset.mode];
    b.classList.toggle('active', b.dataset.mode === mode);
    b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  }
  fillModels(mode);
  $('video-opts').hidden = mode !== 'video';
  const bits = [];
  if (mode === 'edit') {
    const m = editModelData();
    const usd = (Number(m.price) || 0) + (Number(m.price_input) || 0) * ready.length;
    bits.push(usd > 0 ? `etwa ${usdText(usd)}` : 'kostenpflichtig', 'das Ergebnis liegt danach im Projektordner');
  } else if (mode === 'video') {
    bits.push(...renderVideoOptions(ready[0]));
  } else if ((imageInfo() || {}).blind) {
    bits.push(`${state.info.model} versteht keine Bilder. Ein anderes Modell gilt ab dann für die ganze Session.`);
  } else if (!$('image-model').hidden) {
    bits.push('Ein anderes Modell gilt ab dann für die ganze Session');
  }
  const problem = mediaProblem();
  $('media-info').textContent = problem || bits.join(' · ');
  $('media-info').classList.toggle('error', !!problem);
  updateSend();
}

/** Format, Länge und Ausschnitt; liefert Preis und Angaben für die Infozeile. */
function renderVideoOptions(att) {
  const m = videoModelData();
  if (!m) return [];
  if (att && state.aspectFor !== att) {   // Format vorschlagen, das am wenigsten abschneidet
    state.aspectFor = att;
    const ratio = Math.log((att.w || 16) / (att.h || 9));
    const off = ([, [w, h]]) => Math.abs(Math.log(w / h) - ratio);
    state.videoAspect = Object.entries(ASPECT_SIZE).reduce((a, b) => (off(b) < off(a) ? b : a))[0];
  }
  const crop = $('video-crop');
  crop.style.aspectRatio = state.videoAspect.replace(':', ' / ');
  const img = crop.querySelector('img');
  if (att && img.getAttribute('src') !== att.url) img.src = att.url;
  for (const b of $('video-aspect').children) {
    b.classList.toggle('active', b.dataset.aspect === state.videoAspect);
    b.setAttribute('aria-pressed', String(b.dataset.aspect === state.videoAspect));
  }
  const secs = (Array.isArray(m.seconds) ? m.seconds : []).filter((s) => Number.isInteger(s));
  if (!secs.includes(state.videoSeconds)) state.videoSeconds = secs.includes(m.default_seconds) ? m.default_seconds : secs[0];
  const slider = $('video-seconds');
  slider.max = String(secs.length - 1);
  slider.value = String(secs.indexOf(state.videoSeconds));
  slider.disabled = secs.length < 2;
  slider.setAttribute('aria-valuetext', `${state.videoSeconds} Sekunden`);
  $('video-length').textContent = `${state.videoSeconds} s`;
  const price = videoUsd(m, state.videoSeconds) || Number(m.price) || 0;
  const end = m.end_frame === 'required' ? 'Bild 1 = Start, Bild 2 = Ende'
    : m.end_frame && readyImages().length === 2 ? 'Bild 2 = Endbild' : m.end_frame ? 'zweites Bild = Endbild (optional)' : '';
  return [price > 0 ? usdText(price) : 'kostenpflichtig', m.audio ? 'mit Ton' : 'ohne Ton', m.default_resolution, end,
    Array.isArray(m.wait) && m.wait.length === 2 ? `dauert meist ${m.wait[0]}–${m.wait[1]} s` : ''].filter(Boolean);
}

/** Bilder, die schon im Relay liegen (Ergebnis, frühere Anweisung), wieder anhängen. */
function useImages(list, mode, prompt) {
  clearAttachments();
  state.attachments = list.map((im) => ({ file: null, url: '/api/upload?id=' + im.id, status: 'ready', id: im.id,
    name: im.name || 'bild', error: '', w: im.width || 0, h: im.height || 0 }));
  state.mode = mode;
  if (prompt) {
    if (prompt.edit) localStorage.setItem('mc-edit-model', prompt.edit);
    if (prompt.video) {
      localStorage.setItem('mc-video-model', prompt.video.model);
      Object.assign(state, { videoSeconds: prompt.video.seconds, videoAspect: prompt.video.aspect, aspectFor: state.attachments[0] });
    }
    if (!text.value.trim()) text.value = prompt.text || '';
  }
  renderAttachments();
  resize();
  if (mediaMode() !== mode) toast(mode === 'edit' ? 'Bildmodelle sind gerade nicht verfügbar.' : 'Videomodelle sind gerade nicht verfügbar.');
  text.focus();
}

/** Startbild mittig auf das Video-Format zuschneiden und hochladen; liefert die Upload-id. */
async function croppedImageId(att, aspect) {
  // je Bild und Format nur einmal hochladen: ein zweiter Versuch zählt nicht noch einmal gegen das Upload-Limit
  att.cropped = att.cropped || {};
  if (att.cropped[aspect]) return att.cropped[aspect];
  const [tw, th] = ASPECT_SIZE[aspect] || ASPECT_SIZE['16:9'];
  const file = att.file || await (await fetch(att.url)).blob();
  const bmp = await decodeImage(file);
  const w = bmp.width, h = bmp.height;
  if (!w || !h) throw new Error('Bild nicht lesbar');
  const ratio = tw / th;
  let sw = w, sh = h;
  if (w / h > ratio) sw = Math.round(h * ratio);
  else sh = Math.round(w / ratio);
  const sx = Math.max(0, Math.round((w - sw) / 2));
  const sy = Math.max(0, Math.round((h - sh) / 2));
  const canvas = document.createElement('canvas');
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, tw, th);
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, tw, th);
  if (bmp.close) bmp.close();
  const blob = await toBlob(canvas, 'image/jpeg', 0.9);
  if (!blob) throw new Error('Bild nicht umwandelbar');
  const base = (att.name || 'bild').replace(/\.[^.]*$/, '') || 'bild';
  const form = new FormData();
  form.append('image', blob, `${base}-${aspect.replace(':', 'x')}.jpg`);
  const res = await api('POST', '/upload', form);
  att.cropped[aspect] = res.id;
  return res.id;
}

$('media-mode').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-mode]');
  if (!b) return;
  state.mode = b.dataset.mode;
  renderMedia();
});
$('video-seconds').addEventListener('input', (ev) => {
  const m = videoModelData();
  if (m) state.videoSeconds = m.seconds[Number(ev.target.value)];
  renderMedia();
});
$('video-aspect').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-aspect]');
  if (!b) return;
  state.videoAspect = b.dataset.aspect;
  renderMedia();
});

function maxImages() {
  const n = (state.info || {}).images;
  return typeof n === 'number' && n > 0 ? Math.min(n, MAX_IMAGES) : MAX_IMAGES;
}

async function decodeImage(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch (_) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/** Verkleinert ein Bild im Browser und speichert es neu (ohne EXIF/GPS). Kleine Screenshots bleiben, wie sie sind. */
async function shrinkImage(file) {
  let bmp;
  try {
    bmp = await decodeImage(file);
  } catch (_) {
    throw new Error('Kein lesbares Bild');
  }
  const w = bmp.width, h = bmp.height;
  if (!w || !h) throw new Error('Bild nicht lesbar');
  const scale = Math.min(1, IMAGE_EDGE / Math.max(w, h));
  if (scale === 1 && file.size <= KEEP_BYTES && /^image\/(png|webp|gif)$/.test(file.type)) {
    if (bmp.close) bmp.close();
    return { blob: file, name: file.name || 'bild.png', w, h };
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';                  // Transparenz auf Weiß (JPEG kennt keine)
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  if (bmp.close) bmp.close();
  const base = (file.name || 'bild').replace(/\.[^.]*$/, '') || 'bild';
  if (file.type === 'image/png') {
    const png = await toBlob(canvas, 'image/png');
    if (png && png.size <= KEEP_BYTES) return { blob: png, name: base + '.png', w, h };
  }
  const jpg = await toBlob(canvas, 'image/jpeg', 0.85);
  if (!jpg) throw new Error('Bild nicht umwandelbar');
  return { blob: jpg, name: base + '.jpg', w, h };
}

function renderAttachments() {
  const box = $('attachments');
  box.replaceChildren();
  box.hidden = !state.attachments.length;
  for (const a of state.attachments) {
    const tile = document.createElement('div');
    tile.className = 'att ' + a.status;
    tile.title = a.error || a.name;
    if (a.kind === 'file' && a.status !== 'error') {
      tile.classList.add('doc');
      const name = document.createElement('b');
      name.textContent = a.name;
      const size = document.createElement('small');
      size.textContent = fileSize(a.file ? a.file.size : 0);
      tile.append(name, size);
    } else if (a.status !== 'error') {
      const img = document.createElement('img');
      img.src = a.url;
      img.alt = a.name;
      tile.append(img);
    } else {
      const msg = document.createElement('span');
      msg.className = 'att-msg';
      msg.textContent = a.error;
      tile.append(msg);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'x';
    x.setAttribute('aria-label', `${a.name} entfernen`);
    x.textContent = '×';
    x.addEventListener('click', () => removeAttachment(a));
    tile.append(x);
    box.append(tile);
  }
  renderMedia();
  updateSend();
}

function removeAttachment(a) {
  state.attachments = state.attachments.filter((x) => x !== a);
  if (!state.attachments.length) state.mode = 'chat';
  URL.revokeObjectURL(a.url);
  renderAttachments();
}

function clearAttachments() {
  for (const a of state.attachments) URL.revokeObjectURL(a.url);
  state.attachments = [];
  state.mode = 'chat';   // Kostenpflichtiges jedes Mal neu wählen
  renderAttachments();
}

/** Bilder gehen verkleinert als Bild mit, alles andere legt miniCode als Datei für das Modell bereit. */
async function addFiles(list) {
  const all = [...list].filter(Boolean);
  addImages(all);
  const docs = all.filter((f) => !/^image\/(png|jpe?g|webp|gif|heic|heif|avif|bmp)$/.test(f.type));
  if (!docs.length) return;
  if (!(state.info || {}).files) { toast('Andere Dateien als Bilder nimmt erst eine neuere miniCode-Version an (/update).'); return; }
  const room = MAX_IMAGES - state.attachments.filter((a) => a.kind === 'file').length;
  if (docs.length > room) toast(`Höchstens ${MAX_IMAGES} Dateien je Anweisung.`);
  for (const file of docs.slice(0, Math.max(0, room))) {
    const a = { kind: 'file', file, url: '', status: 'loading', id: '', name: file.name || 'datei', error: '' };
    state.attachments.push(a);
    renderAttachments();
    (async () => {
      try {
        if (file.size > 64 * 1024 * 1024) throw new Error('Höchstens 64 MB');
        const form = new FormData();
        form.append('file', file, a.name);
        const res = await api('POST', '/upload/file', form);
        Object.assign(a, { status: 'ready', id: res.id, name: res.name });
      } catch (e) {
        if (handleError(e)) return;
        Object.assign(a, { status: 'error', error: e.message || 'Fehler' });
      }
      if (state.attachments.includes(a)) renderAttachments();
    })();
  }
}

async function addImages(files) {
  const images = [...files].filter((f) => f && /^image\/(png|jpe?g|webp|gif|heic|heif|avif|bmp)$/.test(f.type));
  if (!images.length) return;
  const room = maxImages() - state.attachments.filter((a) => a.kind !== 'file').length;
  if (images.length > room) toast(`Höchstens ${maxImages()} Bilder je Anweisung.`);
  for (const file of images.slice(0, Math.max(0, room))) {
    const a = { file, url: URL.createObjectURL(file), status: 'loading', id: '', name: file.name || 'bild', error: '' };
    state.attachments.push(a);
    renderAttachments();
    (async () => {
      try {
        const { blob, name, w, h } = await shrinkImage(file);
        const form = new FormData();
        form.append('image', blob, name);
        const res = await api('POST', '/upload', form);
        Object.assign(a, { status: 'ready', id: res.id, name: res.name, w, h });
      } catch (e) {
        if (handleError(e)) return;
        Object.assign(a, { status: 'error', error: e.message || 'Fehler' });
      }
      if (state.attachments.includes(a)) renderAttachments();
    })();
  }
}

$('attach').addEventListener('click', () => $('attach-file').click());
$('attach-file').addEventListener('change', (ev) => {
  addFiles(ev.target.files);
  ev.target.value = '';
});
$('image-model').addEventListener('change', async (ev) => {
  const id = ev.target.value;
  const mode = mediaMode();
  if (mode === 'chat') {
    if (id) await sendLine(`/model ${quoteArg(id)}`);   // die Liste zeigt es, sobald miniCode gewechselt hat
  } else {
    localStorage.setItem(mode === 'edit' ? 'mc-edit-model' : 'mc-video-model', id);
    renderMedia();
  }
});
// Einfügen (Strg+V / Screenshot aus der Zwischenablage) und Hineinziehen
text.addEventListener('paste', (ev) => {
  if ($('attach').hidden) return;
  const files = [...(ev.clipboardData ? ev.clipboardData.items : [])]
    .filter((it) => it.kind === 'file').map((it) => it.getAsFile());
  if (!files.length) return;
  ev.preventDefault();
  addFiles(files);
});
const hasFiles = (ev) => ev.dataTransfer && [...ev.dataTransfer.types].includes('Files');
$('app').addEventListener('dragover', (ev) => {
  if ($('attach').hidden || !hasFiles(ev)) return;
  ev.preventDefault();
  $('send').classList.add('dropping');
});
$('app').addEventListener('dragleave', (ev) => {
  if (!ev.relatedTarget || !$('app').contains(ev.relatedTarget)) $('send').classList.remove('dropping');
});
$('app').addEventListener('drop', (ev) => {
  $('send').classList.remove('dropping');
  if ($('attach').hidden || !hasFiles(ev)) return;
  ev.preventDefault();
  addFiles(ev.dataTransfer.files);
});

// ------------------------------------------------------------------ Slash-Menü

// Ersatzliste, solange miniCode die eigene noch nicht schickt (ältere Version)
const SLASH_FALLBACK = [
  ['/model', '[name]', 'Modell wechseln, Verlauf bleibt; ohne Name: Liste des Anbieters'],
  ['/effort', '<level>', 'Denkaufwand: low, medium, high, xhigh, max', [['low', 'medium', 'high', 'xhigh', 'max']]],
  ['/provider', '<name>', 'Anbieter wechseln (neues Gespräch)'],
  ['/sub', '<modell|-> [level]', 'Modell und Denkaufwand der Subagenten'],
  ['/context', '[tokens]', 'Kontextfenster zeigen oder festlegen (200k, 1m)'],
  ['/compact', '', 'Verlauf jetzt zusammenfassen'],
  ['/clear', '', 'neues Gespräch beginnen'],
  ['/resume', '[nr]', 'gespeicherte Sitzung dieses Verzeichnisses fortsetzen'],
  ['/timeout', '<sek>', 'Zeitlimit je bash-Befehl'],
  ['/yolo', '', 'Rückfrage vor bash-Befehlen an/aus'],
  ['/guard', '[an|aus|decision|anbieter] [modell]', 'Sicherheitsprüfung'],
  ['/update', '[an|aus]', 'nach neuer Version suchen und aktualisieren', [['an', 'aus']]],
  ['/memory', '', 'Memory anzeigen'],
  ['/save', '', 'aktuelle Einstellungen als Default speichern'],
  ['/status', '', 'alle Einstellungen zeigen'],
  ['/help', '', 'Übersicht der Befehle'],
].map(([name, args, desc, options]) => ({ name, args, desc, options }));

const slash = { items: [], index: 0, dismissed: false };

function slashCatalog() {
  const c = state.info && state.info.commands;
  return Array.isArray(c) && c.length ? c : SLASH_FALLBACK;
}

/** Vorschläge für den Text im Eingabefeld (nur einzeilig, nur am Ende getippt). */
function slashSuggestions() {
  const value = text.value;
  if (!value.startsWith('/') || value.includes('\n') || text.selectionStart !== value.length) return [];
  const space = value.indexOf(' ');
  const catalog = slashCatalog();
  if (space < 0) {
    const head = value.toLowerCase();
    return catalog.filter((c) => c.name.startsWith(head)).map((c) => ({
      label: c.name, args: c.args, meta: c.desc,
      insert: c.name + (c.args ? ' ' : ''),
      final: !c.args,
      optional: !c.args.startsWith('<'),   // Argument optional: fertig getippt sendet Enter
    }));
  }
  const cmd = catalog.find((c) => c.name === value.slice(0, space));
  if (!cmd || !cmd.options) return [];
  if (cmd.name === '/model') return [];   // Modellwahl über die Fragekarte: Liste + Suche + Preise
  const words = value.slice(space + 1).split(' ');
  const opts = cmd.options[words.length - 1];
  if (!opts) return [];
  const word = words[words.length - 1];
  const before = value.slice(0, value.length - word.length);
  const more = words.length < cmd.options.length;
  return opts.filter((o) => o.startsWith(word) && o !== word).slice(0, 200).map((o) => ({
    label: o, args: '', meta: '', insert: before + o + (more ? ' ' : ''), final: !more,
  }));
}

function hideSlash() {
  $('slash').hidden = true;
  slash.items = [];
}

function renderSlash() {
  const box = $('slash');
  slash.items = slash.dismissed || document.activeElement !== text ? [] : slashSuggestions();
  if (!slash.items.length) { hideSlash(); return; }
  slash.index = Math.min(slash.index, slash.items.length - 1);
  box.replaceChildren(...slash.items.map((it, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'slash-item' + (i === slash.index ? ' active' : '');
    b.setAttribute('role', 'option');
    const name = document.createElement('span');
    name.className = 'slash-name';
    name.textContent = it.label;
    b.append(name);
    if (it.args) {
      const a = document.createElement('span');
      a.className = 'slash-args';
      a.textContent = it.args;
      b.append(a);
    }
    if (it.meta) {
      const m = document.createElement('span');
      m.className = 'slash-meta';
      m.textContent = it.meta;
      b.append(m);
    }
    b.addEventListener('pointerdown', (ev) => ev.preventDefault());   // Fokus (Tastatur) bleibt im Feld
    b.addEventListener('click', () => pickSlash(i));
    return b;
  }));
  box.hidden = false;
  const active = box.children[slash.index];
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function pickSlash(i) {
  const it = slash.items[i];
  if (!it) return;
  text.value = it.insert;
  text.focus();
  text.setSelectionRange(text.value.length, text.value.length);
  resize();
  slash.index = 0;
  slash.dismissed = it.final;
  renderSlash();
}

/** Tasten im offenen Menü (am PC): Pfeile wählen, Tab/Enter übernimmt, Esc schließt. */
function slashKey(ev) {
  if ($('slash').hidden || !slash.items.length || ev.isComposing) return false;
  const n = slash.items.length;
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    slash.index = (slash.index + (ev.key === 'ArrowDown' ? 1 : n - 1)) % n;
  } else if (ev.key === 'Escape') {
    slash.dismissed = true;
    hideSlash();
  } else if (ev.key === 'Tab' || (ev.key === 'Enter' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey)) {
    const it = slash.items[slash.index];
    // Enter auf einem fertig getippten Befehl (Argument optional) oder Wert: nicht abfangen, senden
    if (ev.key === 'Enter' && it && (it.optional || it.final) && text.value.trim() === it.label) return false;
    pickSlash(slash.index);
  } else {
    return false;
  }
  ev.preventDefault();
  if (!$('slash').hidden) renderSlash();
  return true;
}

// ------------------------------------------------------------------ Diktieren

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const dict = { mode: '', active: null };   // active: {stop()} der laufenden Aufnahme

function serverRecording() {
  return !!(state.me && state.me.transcribe && navigator.mediaDevices && window.MediaRecorder);
}

function setupDictation() {
  const browser = !!Recognition;
  const server = serverRecording();
  $('mic').hidden = !browser && !server;
  if (!dict.active) micState(false);
  $('dictation-section').hidden = !(browser && server);
  const saved = localStorage.getItem('mc-dictation');
  dict.mode = browser && server ? (saved === 'server' ? 'server' : 'browser') : (browser ? 'browser' : 'server');
  document.querySelectorAll('input[name=dictation]').forEach((r) => {
    r.checked = r.value === dict.mode;
    r.onchange = () => { dict.mode = r.value; localStorage.setItem('mc-dictation', r.value); };
  });
}

const ICON_MIC = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';

function micState(on, label) {
  const mic = $('mic');
  mic.classList.toggle('recording', on);
  if (on) mic.textContent = label || '■';
  else mic.innerHTML = ICON_MIC;
}

/** Text an der Cursorposition einfügen (mit Leerzeichen dazwischen). */
function insertText(base, addition) {
  const sep = base && !/\s$/.test(base) && addition ? ' ' : '';
  return base + sep + addition;
}

function stopDictation() {
  if (dict.active) dict.active.stop();
}

$('mic').addEventListener('click', () => {
  if (dict.active) {
    stopDictation();
  } else if (dict.mode === 'server') {
    startServerDictation();
  } else {
    startBrowserDictation();
  }
});

function startBrowserDictation() {
  const rec = new Recognition();
  rec.lang = 'de-DE';
  rec.continuous = true;
  rec.interimResults = true;
  const base = text.value;
  const agent = state.agent;
  let finalText = '';
  rec.onresult = (ev) => {
    if (agent !== state.agent) return;   // Session gewechselt: nicht in deren Eingabe schreiben
    let interim = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      if (r.isFinal) finalText += r[0].transcript;
      else interim += r[0].transcript;
    }
    text.value = insertText(base, (finalText + interim).trim());
    resize();
  };
  rec.onerror = (ev) => {
    dict.active = null;
    micState(false);
    // Browser darf nicht (z.B. iPhone-App vom Homescreen): auf Aufnahme über den Server ausweichen
    if (['not-allowed', 'service-not-allowed', 'network', 'audio-capture'].includes(ev.error) && serverRecording()) {
      dict.mode = 'server';
      startServerDictation();
    } else if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
      toast('Spracherkennung nicht möglich: ' + ev.error);
    }
  };
  rec.onend = () => {
    if (dict.active && dict.active.rec === rec) {
      dict.active = null;
      micState(false);
    }
  };
  dict.active = { rec, stop: () => rec.stop() };
  micState(true);
  try {
    rec.start();
  } catch (e) {
    dict.active = null;
    micState(false);
    toast('Spracherkennung nicht möglich: ' + e.message);
  }
}

async function startServerDictation() {
  const agent = state.agent;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast('Kein Zugriff aufs Mikrofon: ' + e.message);
    return;
  }
  const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  const chunks = [];
  const started = Date.now();
  const timer = setInterval(() => {
    const s = Math.floor((Date.now() - started) / 1000);
    micState(true, `■ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
    if (s >= 300) recorder.stop();   // höchstens 5 Minuten
  }, 500);
  recorder.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
  recorder.onstop = async () => {
    clearInterval(timer);
    stream.getTracks().forEach((t) => t.stop());
    dict.active = null;
    micState(true, '…');
    $('mic').disabled = true;
    try {
      const blob = new Blob(chunks, { type: (recorder.mimeType || type || 'audio/webm').split(';')[0] });
      const form = new FormData();
      form.append('audio', blob, 'diktat');
      const res = await api('POST', '/transcribe', form);
      if (agent !== state.agent) { saveDraft(agent, insertText(drafts[agent] || '', res.text)); return; }
      text.value = insertText(text.value, res.text);
      resize();
      text.focus();
    } catch (e) {
      if (!handleError(e)) toast('Diktat fehlgeschlagen: ' + e.message);
    } finally {
      $('mic').disabled = false;
      micState(false);
    }
  };
  dict.active = { stop: () => { if (recorder.state !== 'inactive') recorder.stop(); } };
  micState(true, '■ 0:00');
  recorder.start();
}

// ------------------------------------------------------------------ Menü: Geräte, Nutzer

function openMenu() {
  $('menu').hidden = false;
  $('pair-result').hidden = true;
  loadDevices();
  if (state.me.user.is_admin) loadUsers();
}
$('menu-open').addEventListener('click', openMenu);
function closeMenu() { $('menu').hidden = true; }
$('menu-close').addEventListener('click', closeMenu);
$('menu').addEventListener('click', (ev) => { if (ev.target === $('menu')) closeMenu(); });
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || dialogOpen()) return;
  if (!$('menu').hidden) closeMenu();
  else if (!$('fileview').hidden) { $('fileview').hidden = true; files.viewId = ''; }
  else if ($('app').classList.contains('side-open')) toggleSide(false);
  else if ($('app').classList.contains('files-open')) toggleFiles(false);
});

document.addEventListener('keydown', (ev) => {
  if ($('app').hidden || dialogOpen() || $('model-dialog').open || !$('menu').hidden || !$('fileview').hidden) return;
  const mod = (ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey;
  const key = ev.key.toLowerCase();
  if (mod && key === 'k' && !$('model-open').hidden) { ev.preventDefault(); openModels(); return; }
  if (mod && key === 'b') { ev.preventDefault(); toggleSide(); return; }
  // Losschreiben, ohne erst ins Feld zu klicken
  const typing = ev.target instanceof Element && ev.target.closest('input, textarea, select, button, [role=button], a, video');
  if (typing || ev.ctrlKey || ev.metaKey || ev.altKey || ev.key.length !== 1 || ev.key === ' ' || $('send').hidden) return;
  text.focus();
});

// ------------------------------------------------------------------ Modell, Denkaufwand, Rückfragen

function modelCatalog() {
  const cmd = (Array.isArray((state.info || {}).commands) ? state.info.commands : []).find((c) => c.name === '/model');
  const names = cmd && cmd.options && Array.isArray(cmd.options[0]) ? cmd.options[0] : [];
  const prices = (cmd && cmd.prices) || [];
  return names.map((id, i) => [id, prices[i] || '']);
}

function renderModel() {
  const info = state.info || {};
  const btn = $('model-open');
  btn.hidden = !info.model || (!state.online && !sleeping());
  const label = `${String(info.model || '').split('/').pop()}${info.effort ? ` · ${info.effort}` : ''}`;
  $('model-label').textContent = label;
  btn.setAttribute('aria-label', `Modell: ${label}. Ändern`);
  btn.classList.toggle('warn', info.confirm === false);
  if ($('model-dialog').open) fillModelDialog();
}

let modelHits = null;   // Treffer der Suche beim Anbieter: {query, items}
let modelTimer = null;

function fillModelDialog() {
  const info = state.info || {};
  const query = $('model-search').value.trim().toLowerCase();
  const words = query.split(/\s+/).filter(Boolean);
  const favs = Array.isArray(info.favorites) ? info.favorites : [];
  const seen = new Map(modelCatalog());
  if (info.model && !seen.has(info.model)) seen.set(info.model, '');
  if (modelHits && modelHits.query === query) for (const [id, price] of modelHits.items) if (!seen.has(id)) seen.set(id, price);
  const items = [...seen].filter(([id]) => words.every((w) => id.toLowerCase().includes(w))
    || (modelHits && modelHits.query === query && modelHits.items.some((h) => h[0] === id)));
  const rank = ([id]) => (id === info.model ? 0 : favs.includes(id) ? 1 : 2);
  items.sort((a, b) => rank(a) - rank(b));
  const list = $('model-list');
  const key = JSON.stringify([items, favs, info.model, query, !!modelTimer]);
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.replaceChildren(...items.slice(0, 200).map(([id, price]) => {
      const li = document.createElement('li');
      li.classList.toggle('current', id === info.model);
      const pick = button('', 'model-pick', () => pickModel(id));
      const name = document.createElement('span');
      name.textContent = id;
      const cost = document.createElement('small');
      cost.textContent = id === info.model ? ['aktuell', price].filter(Boolean).join(' · ') : price;
      pick.append(name, cost);
      const on = favs.includes(id);
      const star = iconButton(ICON.star, on ? `${id}: Favorit entfernen` : `${id}: als Favorit oben halten`, `star${on ? ' on' : ''}`, async () => {
        star.disabled = true;
        try { await api('POST', '/command', { agent: state.agent, kind: 'favorite', text: id }); } catch (e) { star.disabled = false; if (!handleError(e)) toast(e.message); }
      });
      li.append(pick, star);
      return li;
    }));
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'model-none';
      if (modelTimer) li.textContent = 'Suche …';
      else if (query) li.append(button(`„${$('model-search').value.trim()}“ verwenden`, '', () => pickModel($('model-search').value.trim())));
      else li.textContent = 'Der Anbieter liefert keine Liste. Du kannst den Namen eingeben.';
      list.append(li);
    }
  }
  const eff = $('effort');
  const levels = Array.isArray(info.efforts) ? info.efforts : ['low', 'medium', 'high', 'xhigh', 'max'];
  if (eff.children.length !== levels.length) eff.replaceChildren(...levels.map((l) => button(l, '', () => quick(`/effort ${l}`, { effort: l }))));
  for (const b of eff.children) b.classList.toggle('active', b.textContent === info.effort);
  $('confirm-on').checked = info.confirm !== false;
  const prov = $('provider');
  const cmd = (Array.isArray(info.commands) ? info.commands : []).find((c) => c.name === '/provider');
  const names = (cmd && cmd.options && cmd.options[0]) || [info.provider || ''];
  if (prov.dataset.key !== JSON.stringify(names)) {
    prov.dataset.key = JSON.stringify(names);
    prov.replaceChildren(...names.map((n) => { const o = document.createElement('option'); o.value = o.textContent = n; return o; }));
  }
  prov.value = info.provider || '';
}

/** Einstellung ändern: sofort anzeigen, miniCode bestätigt sie mit dem nächsten Zustand. */
async function quick(command, change) {
  const busy = (state.info || {}).busy;
  if (!await sendLine(command)) return false;
  if (busy) toast('miniCode arbeitet noch: Das gilt nach diesem Zug.', { ok: true });
  else { Object.assign(state.info, change); renderModel(); }
  return true;
}

async function pickModel(id) {
  if (!id) return;
  $('model-dialog').close();
  if (id !== (state.info || {}).model) await quick(`/model ${quoteArg(id)}`, { model: id });
}

function openModels() {
  $('model-search').value = '';
  modelHits = null;
  $('model-dialog').showModal();
  fillModelDialog();
  if (desktop) $('model-search').focus(); else $('model-title').focus();
}
$('model-open').addEventListener('click', openModels);
$('model-close').addEventListener('click', () => $('model-dialog').close());
$('model-dialog').addEventListener('click', (ev) => { if (ev.target === $('model-dialog')) $('model-dialog').close(); });
$('confirm-on').addEventListener('change', (ev) => quick(`/yolo ${ev.target.checked ? 'aus' : 'an'}`, { confirm: ev.target.checked }));
$('provider').addEventListener('change', async (ev) => {
  const to = ev.target.value;
  $('model-dialog').close();
  if (await dialog({ title: `Zu ${to} wechseln?`, message: 'Das beginnt ein neues Gespräch, denn der Verlauf passt nicht zu jedem Anbieter.', ok: 'Wechseln' })) await sendLine(`/provider ${to}`);
});
$('model-search').addEventListener('input', () => {
  clearTimeout(modelTimer);
  modelTimer = null;
  const query = $('model-search').value.trim().toLowerCase();
  if ((state.info || {}).search && query.length >= 2) {   // der Anbieter hat mehr, als die Liste zeigt
    modelTimer = setTimeout(async () => {
      const req = randomHex(16);
      const res = await new Promise((resolve) => {
        state.modelWaits[req] = resolve;
        setTimeout(() => resolve({ items: [] }), 12000);
        api('POST', '/command', { agent: state.agent, kind: 'models', text: query, req }).catch(() => resolve({ items: [] }));
      });
      delete state.modelWaits[req];
      if ($('model-search').value.trim().toLowerCase() !== query) return;
      modelTimer = null;
      modelHits = { query, items: Array.isArray(res.items) ? res.items : [] };
      fillModelDialog();
    }, 350);
  }
  fillModelDialog();
});
$('model-search').addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter' || ev.isComposing) return;
  ev.preventDefault();
  const first = $('model-list').querySelector('.model-pick, .model-none button');
  if (first && $('model-search').value.trim()) first.click();
});

// ------------------------------------------------------------------ Leerer Verlauf

const IDEAS = [
  ['Projekt erklären', 'Sieh dir das Projekt an und erkläre mir kurz Aufbau, wichtige Dateien und wie man es startet.'],
  ['Tests laufen lassen', 'Lass die Tests laufen und behebe, was fehlschlägt.'],
  ['Letzte Änderungen prüfen', 'Prüfe die letzten Änderungen im Repository auf Fehler und Risiken. Ändere noch nichts.'],
  ['Aufräumen', 'Suche nach totem Code und doppelten Stellen und schlage vor, was sich zu vereinfachen lohnt. Ändere noch nichts.'],
];
const TEMP_IDEAS = [
  ['Etwas erklären', 'Erkläre mir verständlich: '],
  ['Text verbessern', 'Verbessere diesen Text, ohne den Sinn zu ändern:\n\n'],
  ['Datei auswerten', 'Werte die angehängte Datei aus und fasse das Wichtigste zusammen.'],
  ['Skript schreiben', 'Schreibe ein kleines Skript, das '],
];
function renderEmpty() {
  const info = state.info || {};
  const active = currentSession();
  const temp = !!(active && active.temp);
  $('empty-title').textContent = temp ? 'Worum geht es?' : info.name ? `Was soll ich in ${info.name} tun?` : 'Was soll miniCode tun?';
  $('empty-note').hidden = !temp;
  const box = $('empty-ideas');
  if (box.dataset.key === String(temp)) return;
  box.dataset.key = String(temp);
  box.replaceChildren(...(temp ? TEMP_IDEAS : IDEAS).map(([label, prompt]) => button(label, '', () => {
    text.value = prompt;
    resize();
    text.focus();
    text.setSelectionRange(prompt.length, prompt.length);
  })));
}

// ------------------------------------------------------------------ Info-Popup

/** Kontext mit Balken, Kosten und den Einstellungen, die vom Normalfall abweichen. */
function renderInfo() {
  const el = $('info');
  const info = state.info || {};
  const row = (label, value) => {
    const div = document.createElement('div');
    div.className = 'info-row';
    const s = document.createElement('span');
    s.textContent = label;
    const b = document.createElement('b');
    b.textContent = value;
    div.append(s, b);
    return div;
  };
  el.replaceChildren();
  if (!state.online || !info.model) {
    el.textContent = 'Keine verbundene miniCode-Instanz.';
    return;
  }
  const n = (v) => (v >= 1e6 ? `${(v / 1e6).toLocaleString('de-DE', { maximumFractionDigits: 1 })} Mio.` : v >= 1000 ? `${Math.round(v / 1000)} Tsd.` : String(v));
  if (info.ctx && info.ctx.window) {
    const share = Math.min(1, info.ctx.used / info.ctx.window);
    el.append(row('Kontext', `${Math.round(share * 100)} %`));
    const bar = document.createElement('div');
    bar.className = 'bar' + (share >= .7 ? ' high' : '');
    const fill = document.createElement('i');
    fill.style.width = `${Math.max(1, share * 100)}%`;
    bar.append(fill);
    const small = document.createElement('small');
    small.className = 'dim';
    small.textContent = `${info.ctx.exact ? '' : 'etwa '}${n(info.ctx.used)} von ${n(info.ctx.window)} Tokens. Wird es voll, fasst miniCode den Verlauf von selbst zusammen.`;
    el.append(bar, small);
    if (info.ctx.cost > 0) el.append(row('Kosten dieser Sitzung', usdText(info.ctx.cost)));
  }
  el.append(row('Modell', info.model), row('Anbieter', info.provider || ''));
  if (info.effort) el.append(row('Denkaufwand', info.effort));
  const rest = (info.status || '').split('│').map((p) => p.trim()).filter((p) => p && !p.startsWith(info.model) && p !== info.name && !/Tokens|^📱/.test(p));
  if (rest.length) el.append(row('Außerdem', rest.join(', ')));
  const actions = document.createElement('div');
  actions.className = 'info-actions';
  const close = () => { el.hidden = true; };
  actions.append(
    button('Zusammenfassen', '', () => { close(); sendLine('/compact'); }),
    button('Verlauf leeren', '', async () => {
      close();
      if (await dialog({ title: 'Verlauf leeren?', message: 'Das Gespräch beginnt in dieser Session von vorn. Ein neuer Chat (links) lässt das alte stehen.', ok: 'Leeren', danger: true })) sendLine('/clear');
    }));
  el.append(actions);
}

$('info-open').addEventListener('click', (ev) => {
  ev.stopPropagation();
  const el = $('info');
  if (el.hidden) { renderInfo(); el.hidden = false; }
  else el.hidden = true;
});
$('info').addEventListener('click', (ev) => ev.stopPropagation());
document.addEventListener('click', () => { $('info').hidden = true; });
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') $('info').hidden = true; });

// ------------------------------------------------------------------ Darstellung: Schriftgröße, Design

const FONT_MIN = 12, FONT_MAX = 26, FONT_DEFAULT = 16;
function fontSize() {
  const f = Number(localStorage.getItem('mc-font'));
  return f >= FONT_MIN && f <= FONT_MAX ? f : FONT_DEFAULT;
}
function setFont(px) {
  const f = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(px)));
  const stick = nearBottom();
  localStorage.setItem('mc-font', String(f));
  document.documentElement.style.setProperty('--fs', f + 'px');
  $('font-value').textContent = f;
  $('font-range').value = f;
  $('font-down').disabled = f <= FONT_MIN;
  $('font-up').disabled = f >= FONT_MAX;
  resize();
  document.querySelectorAll('.out.tool').forEach(markClamped);
  if (stick) scrollDown(true);
}
$('font-down').addEventListener('click', () => setFont(fontSize() - 1));
$('font-up').addEventListener('click', () => setFont(fontSize() + 1));
$('font-range').addEventListener('input', (ev) => setFont(Number(ev.target.value)));
// Am PC: Strg/Cmd + Plus/Minus/0 ändert nur die Schrift der Oberfläche
document.addEventListener('keydown', (ev) => {
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
  if (ev.key === '+' || ev.key === '=') { ev.preventDefault(); setFont(fontSize() + 1); }
  else if (ev.key === '-') { ev.preventDefault(); setFont(fontSize() - 1); }
  else if (ev.key === '0') { ev.preventDefault(); setFont(FONT_DEFAULT); }
});

function setTheme(t) {
  const theme = t === 'light' || t === 'dark' ? t : 'system';
  localStorage.setItem('mc-theme', theme);
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  document.querySelectorAll('#theme button').forEach((b) => b.classList.toggle('active', b.dataset.theme === theme));
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  document.querySelectorAll('meta[name=theme-color]').forEach((m) => { m.content = bg; m.removeAttribute('media'); });
}
document.querySelectorAll('#theme button').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.theme)));
setFont(fontSize());
setTheme(localStorage.getItem('mc-theme'));
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => setTheme(localStorage.getItem('mc-theme')));

function fmtDate(ts) {
  return ts ? new Date(ts * 1000).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '–';
}

function item(main, sub, ...buttons) {
  const li = document.createElement('li');
  const info = document.createElement('div');
  const b = document.createElement('div');
  b.textContent = main;
  const s = document.createElement('div');
  s.className = 'dim small';
  s.textContent = sub;
  info.append(b, s);
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(...buttons);
  li.append(info, actions);
  return li;
}

async function loadDevices() {
  try {
    const { devices } = await api('GET', '/devices');
    state.devices = devices.length;
    $('devices').replaceChildren(...(devices.length ? devices.map((d) => item(
      d.name || 'miniCode',
      `${d.online ? `${d.online} Instanz(en) verbunden` : 'nicht verbunden'} · zuletzt ${fmtDate(d.last_used)}`,
      button('Entfernen', 'danger', async () => {
        if (!await dialog({ title: `Verknüpfung mit „${d.name}“ aufheben?`, message: 'Laufende Instanzen werden getrennt, ihr Verlauf hier wird gelöscht.', ok: 'Entfernen', danger: true })) return;
        try { await api('POST', '/devices/remove', { id: d.id }); } catch (e) { if (!handleError(e)) toast(e.message); }
        loadDevices();
        loadAgents();
      }),
    )) : [item('Noch kein Gerät verknüpft', 'In miniCode: /remote setup')]));
  } catch (e) {
    handleError(e);
  }
}

$('pair').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const out = $('pair-result');
  out.hidden = false;
  out.className = 'dim';
  try {
    const res = await api('POST', '/pair/claim', { code: $('pair-code').value });
    out.textContent = `„${res.name || 'miniCode'}“ ist verknüpft. miniCode verbindet sich gleich.`;
    $('pair-code').value = '';
    setTimeout(() => { loadDevices(); loadAgents(); }, 3000);
  } catch (e) {
    if (handleError(e)) return;
    out.className = 'error';
    out.textContent = e.message;
  }
});

async function loadUsers() {
  try {
    const { users } = await api('GET', '/admin/users');
    const label = { active: 'freigegeben', pending: 'wartet', blocked: 'gesperrt' };
    $('users').replaceChildren(...users.map((u) => {
      const buttons = [];
      if (!u.is_admin) {
        if (u.status !== 'active') buttons.push(button('Freigeben', 'ok', () => setUser(u, 'active')));
        if (u.status !== 'blocked') buttons.push(button('Sperren', 'danger', () => setUser(u, 'blocked')));
      }
      return item(u.name ? `${u.name} · ${u.email}` : u.email,
        `${u.is_admin ? 'Admin' : label[u.status]} · ${u.devices} Gerät(e) · zuletzt ${fmtDate(u.last_login)}`, ...buttons);
    }));
    const pending = users.filter((u) => u.status === 'pending').length;
    $('menu-dot').hidden = pending === 0;
  } catch (e) {
    handleError(e);
  }
}

async function setUser(u, status) {
  if (status === 'blocked' && !await dialog({ title: `${u.email} sperren?`, message: 'Sitzungen und Geräte werden getrennt.', ok: 'Sperren', danger: true })) return;
  try { await api('POST', '/admin/users', { id: u.id, status }); } catch (e) { if (!handleError(e)) toast(e.message); }
  loadUsers();
}

// ------------------------------------------------------------------ Start

let agentTimer = null;

async function start() {
  show('app');
  await loadAgents();
  if (state.agent && !state.poll) pollEvents();
  clearInterval(agentTimer);
  agentTimer = setInterval(loadAgents, 5000);
}

document.addEventListener('visibilitychange', () => {
  // Im Hintergrund nicht nachfragen; beim Zurückkommen sofort alles Verpasste holen
  if (document.hidden) {
    stopPolling();
    clearInterval(agentTimer);
    agentTimer = null;
    if (!$('app').hidden) {   // ab jetzt wieder benachrichtigen
      fetch('/api/away', { method: 'POST', keepalive: true, body: '{}',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'minicode-remote' } }).catch(() => { /* egal */ });
    }
    return;
  }
  clearNotifications();
  if (!$('app').hidden && state.agent) {
    clearInterval(agentTimer);
    agentTimer = setInterval(loadAgents, 5000);
    stopPolling();
    pollEvents();
    loadAgents();
  }
});

// ------------------------------------------------------------------ Benachrichtigungen (Web Push)

const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  && window.isSecureContext;

async function pushSubscription() {
  if (!pushSupported) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

async function pushOff() {
  const sub = await pushSubscription();
  if (!sub) return;
  await api('POST', '/push/unsubscribe', { endpoint: sub.endpoint });
  await sub.unsubscribe();
}

async function pushOn() {
  if (await Notification.requestPermission() !== 'granted') {
    throw new Error('Der Browser erlaubt keine Benachrichtigungen. Ändern lässt sich das in seinen Einstellungen für diese Seite.');
  }
  const { key } = await api('GET', '/push/key');
  const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const reg = await navigator.serviceWorker.ready;
  const old = await reg.pushManager.getSubscription();
  if (old) await old.unsubscribe();   // könnte zu einem früheren Schlüssel gehören
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
  await api('POST', '/push/subscribe', sub.toJSON());
}

let pushIsOn = false;
async function renderPush() {
  const on = !!(await pushSubscription().catch(() => null));
  pushIsOn = on;
  $('push-toggle').hidden = !pushSupported;
  $('push-toggle').textContent = on ? 'Ausschalten' : 'Einschalten';
  $('push-toggle').className = on ? '' : 'ok';
  $('push-test').hidden = !on;
  $('push-text').textContent = pushSupported
    ? 'Meldet sich, wenn miniCode eine Antwort braucht oder nach einem längeren Zug fertig ist, solange du es nicht gerade ansiehst.'
    : ios && !standalone ? 'Auf iPhone und iPad gibt es Benachrichtigungen, sobald miniCode auf dem Home-Bildschirm liegt (siehe App).'
      : 'Dieser Browser kann keine Benachrichtigungen.';
}

async function togglePush() {
  const btn = $('push-toggle');
  btn.disabled = true;
  try {
    if (await pushSubscription()) await pushOff();
    else { await pushOn(); toast('Benachrichtigungen sind an.', { ok: true }); }
  } catch (e) {
    if (!handleError(e)) toast(e.message);
  } finally {
    btn.disabled = false;
    renderPush();
  }
}
$('push-toggle').addEventListener('click', togglePush);
$('push-test').addEventListener('click', async () => {
  try { await api('POST', '/push/test', {}); } catch (e) { if (!handleError(e)) toast(e.message); }
});

/** Beim Start: bestehendes Abo dem angemeldeten Nutzer zuordnen. */
async function setupPush() {
  renderPush();
  try {
    const sub = await pushSubscription();
    if (sub) await api('POST', '/push/subscribe', sub.toJSON());
  } catch (_) { /* beim nächsten Start wieder */ }
  clearNotifications();
}

/** Einmal nach der ersten Anweisung anbieten, wenn klar ist, wofür. */
function offerPush() {
  if (!pushSupported || Notification.permission !== 'default' || localStorage.getItem('mc-push-offer')) return;
  localStorage.setItem('mc-push-offer', '1');
  toast('Benachrichtigen, wenn miniCode dich braucht oder fertig ist?', { ok: true, ms: 15000, action: { label: 'Einschalten', run: togglePush } });
}

async function clearNotifications() {
  if (!pushSupported) return;
  const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
  if (reg && reg.getNotifications) for (const n of await reg.getNotifications()) n.close();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', async (ev) => {   // Benachrichtigung angetippt
    const id = (ev.data || {}).agent;
    if (!/^[a-f0-9]{32}$/.test(id || '') || $('app').hidden) return;
    await loadAgents();
    if (state.agents.some((a) => a.id === id)) goTo(id);
  });
}

boot();

// ------------------------------------------------------------------ Als App (PWA)

const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installPrompt = null;

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* ohne SW läuft alles wie im Browser */ });
}

function renderInstall() {
  const section = $('install-section');
  if (standalone) { section.hidden = true; return; }
  if (installPrompt) {
    section.hidden = false;
    $('install').hidden = false;
    $('install-text').textContent = 'miniCode als App auf dem Startbildschirm: eigenes Fenster, ohne Browserleiste.';
  } else if (ios) {
    section.hidden = false;
    $('install').hidden = true;
    $('install-text').textContent = 'In Safari unten auf „Teilen“ (□↑) tippen, dann „Zum Home-Bildschirm“.';
  } else {
    section.hidden = true;
  }
}

window.addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault();
  installPrompt = ev;
  renderInstall();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  $('install-section').hidden = true;
});
$('install').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => null);
  installPrompt = null;
  renderInstall();
});
renderInstall();
