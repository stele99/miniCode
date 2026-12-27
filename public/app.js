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
  videoOn: false,      // "Video erzeugen" im Composer aktiv (Bild zu Video)
  videoSeconds: 0,     // gewählte Länge in Sekunden (muss das Modell erlauben)
  videoAspect: '16:9', // Format fürs Video: 1:1 | 16:9 | 9:16
  imageWaits: {},      // angeforderte Bilder aus dem Verlauf: req -> resolve
  fileWaits: {},       // Dateibrowser-Anfragen (files/file): req -> resolve
  events: [],          // geladene Ereignisse (für "älter laden" und Neuaufbau des Verlaufs)
  firstId: 0,          // älteste geladene Ereignis-id
  more: false,         // gibt es noch ältere Ereignisse?
  olderBusy: false,
};
const MAX_LOG_NODES = 1500;
const MAX_EVENTS = 3000;   // Ereignisse im Speicher (der Verlauf im DOM ist zusätzlich begrenzt)

class AuthError extends Error {}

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
  return data;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ Anmeldung

// Ein Verknüpfungscode aus dem Link (#pair=…) muss die Google-Anmeldung überstehen
const linkCode = (location.hash.match(/pair=([A-Za-z0-9-]+)/) || [])[1];
if (linkCode) {
  sessionStorage.setItem('mc-pair', linkCode);
  history.replaceState(null, '', location.pathname);
}

async function logout() {
  try { await api('POST', '/logout', {}); } catch (_) { /* egal */ }
  stopPolling();
  boot();
}
$('logout').addEventListener('click', () => { if (confirm('Abmelden?')) logout(); });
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
  return `${name} · ${a.host}${a.online ? '' : ' (getrennt)'}`;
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
    // oder -Resume mit neuer Instanz-ID), automatisch dorthin wechseln
    const online = state.agents.filter((a) => a.online);
    if (online.length === 1) selectAgent(online[0].id);
  }
  const sel = $('agent');
  // Pausierte Sessions (abgemeldet) erscheinen in der Session-Liste im Menü, nicht hier
  const shown = state.agents.filter((a) => a.online || a.id === state.agent);
  sel.replaceChildren(...(shown.length ? shown : state.agents.slice(0, 1)).map((a) => {
    const o = document.createElement('option');
    o.value = a.id;
    o.textContent = agentLabel(a);
    o.selected = a.id === state.agent;
    return o;
  }));
  if (!state.agents.length) {
    const o = document.createElement('option');
    o.textContent = 'keine miniCode-Instanz';
    sel.append(o);
    setBadge('', '');
    $('status').textContent = 'Verknüpfe miniCode über das Menü (☰) und starte es mit --remote.';
  }
}

$('agent').addEventListener('change', (ev) => selectAgent(ev.target.value));

function selectAgent(id) {
  if (id === state.agent && state.poll) return;
  state.agent = id;
  localStorage.setItem('mc-agent', id);
  stopPolling();
  Object.assign(state, { after: 0, info: null, question: null, outNode: null, md: null, asked: {}, online: true,
    activity: [], events: [], firstId: 0, more: false, olderBusy: false });
  $('log').replaceChildren();
  renderQuestion();
  renderActivity();
  updateSend();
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
        if (ev.kind !== 'file' && ev.kind !== 'files') state.events.push(ev);  // nur kurzlebig für den Dateibrowser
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
  $('log').replaceChildren();
  Object.assign(state, { question: null, asked: {}, activity: [], outNode: null, md: null, outTool: undefined });
  state.replaying = true;
  try {
    for (const ev of state.events) apply(ev);
  } finally {
    state.replaying = false;
  }
  renderQuestion();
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
    if (!handleError(e)) alert(e.message);
  } finally {
    state.olderBusy = false;
    $('older').disabled = false;
  }
}
$('older').addEventListener('click', loadOlder);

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
  log.append(node);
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

/** Eigene Anweisung als Blase, mit Vorschau der Bilder (vom Handy) oder ihrem Namen (/bild am Terminal). */
function promptLine(d) {
  const div = document.createElement('div');
  div.className = 'prompt';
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
  if (d.text) div.append(d.text);
  state.outNode = null;
  state.md = null;
  append(div);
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
    alert('Speichern fehlgeschlagen: ' + (e.message || e));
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
  cap.append(' · ', dl);
  fig.append(cap);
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
  if (node._raw.length > LINKIFY_MAX || !IMAGE_EXT.test(node._raw)) {
    node.append(text);
    return;
  }
  node.replaceChildren(...imageFragments(node._raw));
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
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') $('lightbox').hidden = true; });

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
      promptLine(d);
      break;
    case 'notice':
      line('notice', d.text || '');
      break;
    case 'question':
      state.asked[d.qid] = d;
      state.question = d;
      renderQuestion();
      break;
    case 'answered':
      line('answer', answerLabel(state.asked[d.qid], d));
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
      Object.assign(state, { outNode: null, md: null, outTool: undefined, asked: {}, question: null, activity: [] });
      renderQuestion();
      renderActivity();
      break;
    case 'state':
      state.info = { ...(state.info || {}), ...d };
      if (!d.busy) state.activity = [];
      state.question = d.question || null;
      renderQuestion();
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
    state.md = { node, src: '', queued: false };
    append(node);
  }
  const md = state.md;
  md.src += chunk;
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
        Markdown.render(md.src.replace(/^\n+/, ''), md.node);
        linkifyImages(md.node);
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
  const t = (d.text || '').trim();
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
}

function setBadge(text, cls) {
  const b = $('badge');
  b.textContent = text;
  b.className = 'badge ' + cls;
}

/** miniCode hat die Session gewechselt: der neuen Instanz folgen, sobald sie angemeldet ist. */
async function followSession(id) {
  for (let i = 0; i < 40; i++) {
    await loadAgents();
    const a = state.agents.find((x) => x.id === id);
    if (a && a.online) { selectAgent(id); loadAgents(); return; }
    await sleep(500);
  }
}

async function sendLine(value) {
  try {
    await api('POST', '/command', { agent: state.agent, kind: 'prompt', text: value });
    return true;
  } catch (e) {
    if (!handleError(e)) alert(e.message);
    return false;
  }
}

/** Sessions der Instanz (state.sessions): wechseln, umbenennen, aus der Liste nehmen, neu anlegen. */
// ------------------------------------------------------------------ Sessions-Leiste (links)

const wideLayout = matchMedia('(min-width: 900px)');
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
wideLayout.addEventListener('change', () => $('app').classList.remove('side-open', 'files-open'));

const ICON = {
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
  const dot = document.createElement('span');
  dot.className = 'sess-dot';
  const name = document.createElement('span');
  name.className = 'sess-name';
  name.textContent = s.name;
  const meta = document.createElement('span');
  meta.className = 'sess-meta';
  meta.textContent = [s.path, s.elsewhere ? 'andere Instanz' : s.updated].filter(Boolean).join(' · ');
  main.title = `${s.name}\n${s.path}${s.updated ? `\n${s.updated}` : ''}${s.elsewhere ? '\nIn einer anderen miniCode-Instanz geöffnet' : ''}`;
  main.append(dot, name, meta);
  li.append(main);
  if (s.elsewhere) {
    // in einer anderen Instanz geladen: dorthin springen (falls verbunden), nicht übernehmen
    const there = (state.agents || []).some((a) => a.id === s.id && a.online);
    main.disabled = !there;
    main.addEventListener('click', () => { selectAgent(s.id); closeSideOnPhone(); });
    return li;
  }
  main.addEventListener('click', async () => {
    if (s.active) { closeSideOnPhone(); return; }
    if (info.busy && !confirm('miniCode arbeitet gerade. Erst nach diesem Zug wechseln?')) return;
    main.disabled = true;
    if (await sendLine(`/sessions @${s.id}`)) closeSideOnPhone();
    main.disabled = false;
  });
  const act = document.createElement('div');
  act.className = 'sess-act';
  act.append(iconButton(ICON.edit, `${s.name} umbenennen`, 'edit', async () => {
    const n = prompt('Name der Session', s.name);
    if (n && n.trim() && n.trim() !== s.name) await sendLine(`/name @${s.id} ${n.trim()}`);
  }));
  if (!s.active) {
    act.append(iconButton(ICON.del, `${s.name} schließen`, 'del', async () => {
      if (confirm(`„${s.name}“ aus der Liste nehmen? Das Gespräch bleibt im Projektordner gespeichert.`)) {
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
  const list = Array.isArray(info.sessions) && state.online ? info.sessions : null;
  $('side-new').disabled = !list;
  if (!list) $('new-session').hidden = true;
  $('sessions-empty').textContent = !state.agent ? 'Noch keine miniCode-Instanz verbunden.'
    : !state.online ? 'miniCode ist gerade nicht verbunden.'
    : !list ? 'Diese miniCode-Version kennt noch keine Sessions (/update).' : '';
  $('sessions-root').textContent = list && info.root ? `Startordner ${info.root}` : '';
  $('sessions-root').title = $('sessions-root').textContent;
  // DOM nur bei echter Änderung neu aufbauen: die Statusabfrage kommt im Sekundentakt und ein
  // replaceChildren würde sonst das offene Ordner-Popup (datalist) bei jedem Tick zurücksetzen.
  const listEl = $('sessions');
  const rowsKey = JSON.stringify([!!info.busy, (list || []).map((s) => [
    s.id, s.name, s.path, s.active, s.updated, s.elsewhere,
    s.elsewhere ? (state.agents || []).some((a) => a.id === s.id && a.online) : null,
  ])]);
  if (listEl.dataset.key !== rowsKey) {
    listEl.dataset.key = rowsKey;
    listEl.replaceChildren(...(list || []).map((s) => sessionRow(s, info)));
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
$('side-new').addEventListener('click', () => showNewSession($('new-session').hidden));
$('new-session-cancel').addEventListener('click', () => showNewSession(false));
$('new-session').addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); showNewSession(false); } });
$('new-session').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  closeFolderList();
  const folder = $('new-session-path').value.trim() || '.';
  const name = $('new-session-name').value.trim();
  if ((state.info || {}).busy && !confirm('miniCode arbeitet gerade. Erst nach diesem Zug ausführen?')) return;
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
  return wideLayout.matches ? !$('app').classList.contains('files-hidden') : $('app').classList.contains('files-open');
}
function toggleFiles(show = !filesVisible()) {
  if (wideLayout.matches) {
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
$('files-refresh').addEventListener('click', () => filesLoad());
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
function filesSessionPath() {
  const list = state.info && Array.isArray(state.info.sessions) ? state.info.sessions : [];
  const active = list.find((s) => s.active);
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
  const list = Array.isArray(info.sessions) ? info.sessions : [];
  const active = list.find((s) => s.active);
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
  if (!state.online) { files.error = 'miniCode ist gerade nicht verbunden.'; renderFiles(); return; }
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
  if (!confirm(`„${rel}“ endgültig löschen?`)) return;
  const agent = state.agent;
  files.note = '';
  files.noteOk = false;
  files.pending = rel;
  renderFiles();
  const res = await filesRequest('delete', rel);
  if (agent !== state.agent) return;
  files.pending = '';
  if (res.error) { files.note = `${name}: ${res.error}`; renderFiles(); return; }
  filesLoad();   // Datei ist weg: Liste frisch holen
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
}

function openFileViewer(rel, res) {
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
  } else if (fileKind(rel.split('/').pop()) === 'md' && typeof Markdown !== 'undefined') {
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
    pre.className = 'code';
    pre.textContent = res.text || '';
    body.append(pre);
  }
  body.scrollTop = 0;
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

function renderState() {
  const info = state.info || {};
  if (!state.online) setBadge('getrennt', 'bad');
  else if (info.busy) setBadge('arbeitet', 'busy');
  else setBadge('bereit', 'ok');
  $('status').textContent = info.status || '';
  $('stop').hidden = !(info.busy && state.online);
  $('attach').hidden = !info.images;   // ältere miniCode-Versionen können keine Bilder
  renderImageChoice();
  renderVideoChoice();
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

async function answer(text) {
  const q = state.question;
  if (!q) return;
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
    if (!handleError(e)) alert(e.message);
    controls.forEach((el) => { el.disabled = false; });
  }
}

// ------------------------------------------------------------------ Was gerade läuft

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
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
    const frame = SPINNER[Math.floor(now / 120) % SPINNER.length];
    const parts = state.activity.map((a) => `${a.text} ${Math.max(0, Math.floor((now - a.start) / 1000))}s`);
    el.textContent = `${frame} ${parts.length ? parts.join(' · ') : 'arbeitet …'}`;
  };
  el.hidden = false;
  draw();
  if (!activityTimer) activityTimer = setInterval(draw, 120);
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
    if (!handleError(e)) alert(e.message);
  }
}

function renderQuestion() {
  const box = $('question');
  const q = state.question;
  // Dieselbe Frage neu gezeigt (z.B. nach einem Stern): Scrollstand und Eingabe behalten
  const same = q && box.dataset.qid === q.qid;
  const keep = same ? { top: box.scrollTop, text: (box.querySelector('input') || {}).value || '' } : null;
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
  if (q.type === 'confirm') {
    row.append(
      button('Ausführen', 'ok', () => answer('')),
      button('Immer', '', () => { if (confirm('Für den Rest der Sitzung ohne Rückfrage ausführen?')) answer('a'); }),
      button('Ablehnen', 'danger', () => answer(input.value.trim() || 'n')),
    );
    input.placeholder = 'Grund für die Ablehnung (optional)';
  } else if (q.type === 'critical') {
    row.append(
      button('Ja, ausführen', 'danger', () => { if (confirm('Kritischen Befehl wirklich ausführen?')) answer('j'); }),
      button('Ablehnen', 'ok', () => answer(input.value.trim() || 'n')),
    );
    input.placeholder = 'Grund für die Ablehnung (optional)';
  } else {
    row.classList.toggle('list', q.layout === 'list');
    const starred = Array.isArray(q.starred) ? q.starred : null;
    (q.options || []).forEach((o, i) => {
      const pick = button(o, 'option', () => answer(String(i + 1)));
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
    row.append(button('Senden', 'ok', () => { if (input.value.trim()) answer(input.value.trim()); }));
  }
  box.append(row, input);
  if (keep) {
    input.value = keep.text;
    box.scrollTop = keep.top;
  }
}

// ------------------------------------------------------------------ Senden

const text = $('text');
function resize() {
  text.style.height = 'auto';
  text.style.height = text.scrollHeight + 'px';
  if (typeof updateSend === 'function') updateSend();
}
function updateSend() {
  const ready = state.attachments.filter((a) => a.status === 'ready').length;
  const loading = state.attachments.some((a) => a.status === 'loading');
  const needText = ready > 0 && !text.value.trim() && !!(videoActive() || currentImageModel());
  $('submit').disabled = (!text.value.trim() && !ready) || loading || !state.agent || needText;
}
text.addEventListener('input', () => { resize(); updateSend(); slash.dismissed = false; renderSlash(); });
text.addEventListener('focus', () => renderSlash());
text.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== text) hideSlash(); }, 150));
text.addEventListener('click', () => renderSlash());
// Am PC (Maus, echte Tastatur): Enter sendet, Shift+Enter oder Strg+Enter macht eine neue Zeile.
// Am Handy bleibt Enter der Zeilenumbruch, gesendet wird mit dem Knopf (oder Strg+Enter an einer Tastatur).
const desktop = matchMedia('(hover: hover) and (pointer: fine)').matches;
if (desktop) $('hint').textContent = 'Enter senden · Shift+Enter neue Zeile';
text.addEventListener('keydown', (ev) => {
  if (slashKey(ev)) return;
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
  let images = state.attachments.filter((a) => a.status === 'ready').map((a) => a.id);
  if ((!value && !images.length) || !state.agent) return;
  if (state.attachments.some((a) => a.status === 'loading')) return;
  if (images.length && currentImageModel() && !value) return;   // Bildmodell braucht eine Anweisung
  const video = videoActive();
  if (video && !value) return;                                   // Video braucht eine Anweisung
  $('submit').disabled = true;
  try {
    let videoReq = null;
    if (video) {
      const m = videoModelData();
      if (!m) throw new Error('Kein Videomodell');
      const secs = (Array.isArray(m.seconds) ? m.seconds : []).filter((s) => Number.isInteger(s));
      if (!secs.includes(state.videoSeconds)) throw new Error('Diese Länge kann das Modell nicht');
      const att = state.attachments.find((a) => a.status === 'ready');
      images = [await croppedImageId(att, state.videoAspect)];
      videoReq = { model: m.id, seconds: state.videoSeconds, aspect: state.videoAspect };
    }
    await api('POST', '/command', { agent: state.agent, kind: 'prompt', text: value, images,
      ...(videoReq ? { video: videoReq } : {}) });
    text.value = '';
    clearAttachments();
    resize();
    hideSlash();
  } catch (e) {
    if (!handleError(e)) alert(e.message);
  } finally {
    updateSend();
  }
});

$('stop').addEventListener('click', async () => {
  if (!confirm('Laufenden Zug abbrechen (wie Ctrl+C)?')) return;
  try {
    await api('POST', '/command', { agent: state.agent, kind: 'interrupt', text: '' });
  } catch (e) {
    if (!handleError(e)) alert(e.message);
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

function currentImageModel() {
  const im = imageInfo();
  return im && typeof im.model === 'string' ? im.model : '';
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

// ------------------------------------------------------------------ Video (Bild zu Video, OpenUncensored)

const ASPECT_SIZE = { '1:1': [720, 720], '16:9': [1280, 720], '9:16': [720, 1280] };

function videoInfo() {
  const v = state.info && state.info.video;
  return v && typeof v === 'object' ? v : null;
}

function videoModels() {
  const v = videoInfo();
  return v && Array.isArray(v.models) ? v.models : [];
}

function videoModelData() {
  const models = videoModels();
  const sel = $('video-model');
  const id = (sel && sel.value) || (videoInfo() && videoInfo().model) || '';
  return models.find((m) => m.id === id) || models[0] || null;
}

/** Video-Modus gilt nur bei genau einem angehängten Bild und bekannten Modellen. */
function videoActive() {
  return state.videoOn && videoModels().length > 0
    && state.attachments.filter((a) => a.status === 'ready').length === 1;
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

/** Video-Auswahl (Modell, Länge, Format, Preis) im Composer zeichnen. */
function renderVideoChoice() {
  const box = $('video-choice');
  if (!box) return;
  const models = videoModels();
  const ready = state.attachments.filter((a) => a.status === 'ready').length;
  const show = ready === 1 && models.length > 0;
  box.hidden = !show;
  if (!show) return;
  const sel = $('video-model');
  const cur = videoInfo() && typeof videoInfo().model === 'string' ? videoInfo().model : '';
  const key = JSON.stringify([cur, models.map((m) => [m.id, m.label])]);
  if (sel.dataset.key !== key) {
    const keep = sel.value;
    sel.dataset.key = key;
    sel.replaceChildren();
    for (const m of models) {
      const o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.label || m.id;
      sel.append(o);
    }
    sel.value = [keep, cur, models[0].id].find((id) => models.some((m) => m.id === id));
  }
  syncVideoOptions();
}

function syncVideoOptions() {
  const m = videoModelData();
  const slider = $('video-seconds');
  const length = $('video-length');
  const info = $('video-info');
  const opts = $('video-opts');
  const on = state.videoOn;
  $('video-on').checked = on;
  opts.hidden = !on;
  if (!m) {
    slider.disabled = true;
    length.textContent = '–';
    info.textContent = '';
    return;
  }
  const secs = (Array.isArray(m.seconds) ? m.seconds : []).filter((s) => Number.isInteger(s));
  if (!secs.length) {
    slider.disabled = true;
    length.textContent = '–';
    info.textContent = 'Keine Längenangabe vom Anbieter';
    return;
  }
  if (!secs.includes(state.videoSeconds)) {
    state.videoSeconds = secs.includes(m.default_seconds) ? m.default_seconds : secs[0];
  }
  slider.disabled = !on;
  slider.min = '0';
  slider.max = String(secs.length - 1);
  slider.step = '1';
  slider.value = String(Math.max(0, secs.indexOf(state.videoSeconds)));
  slider.dataset.seconds = secs.join(',');
  length.textContent = state.videoSeconds + ' s';
  const bits = [];
  if (m.default_resolution) bits.push(m.default_resolution);
  const price = videoUsd(m, state.videoSeconds);
  if (price > 0) bits.push(usdText(price));
  if (m.audio) bits.push('mit Ton');
  if (Array.isArray(m.wait) && m.wait.length === 2) bits.push(`${m.wait[0]}–${m.wait[1]} s Wartezeit`);
  info.textContent = bits.join(' · ');
  for (const b of $('video-aspect').querySelectorAll('button')) {
    b.classList.toggle('active', b.dataset.aspect === state.videoAspect);
    b.disabled = !on;
  }
}

/** Startbild mittig auf das Video-Format zuschneiden und hochladen; liefert die Upload-id. */
async function croppedImageId(att, aspect) {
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
  return res.id;
}

$('video-on').addEventListener('change', (ev) => {
  state.videoOn = ev.target.checked;
  renderVideoChoice();
  updateSend();
});
$('video-model').addEventListener('change', () => {
  state.videoSeconds = 0;   // Länge auf die Vorgabe des neuen Modells
  syncVideoOptions();
  updateSend();
});
$('video-seconds').addEventListener('input', (ev) => {
  const secs = (ev.target.dataset.seconds || '').split(',').map(Number);
  const s = secs[Number(ev.target.value)];
  if (Number.isInteger(s)) {
    state.videoSeconds = s;
    syncVideoOptions();
  }
});
$('video-aspect').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-aspect]');
  if (!b) return;
  state.videoAspect = b.dataset.aspect;
  syncVideoOptions();
});

/** Auswahl "Bild bearbeiten mit": erscheint, sobald ein Bild angehängt ist und Modelle bekannt sind. */
function renderImageChoice() {
  const box = $('image-choice');
  const sel = $('image-model');
  if (!box || !sel) return;
  const models = imageModelList();
  const chat = imageChatModels();
  const info = state.info || {};
  const im = imageInfo() || {};
  const provider = typeof im.provider === 'string' ? im.provider : (info.provider || '');
  const chatModel = typeof info.model === 'string' ? info.model : '';
  const ready = state.attachments.some((a) => a.status === 'ready');
  const show = ready && (models.length > 0 || chat.length > 0);
  box.hidden = !show;
  if (show) {
    const cur = currentImageModel();
    const key = JSON.stringify([cur, chatModel, provider,
      models.map((m) => [m.id, m.label]), chat.map((m) => [m.id, m.label])]);
    if (sel.dataset.key !== key) {
      sel.dataset.key = key;
      sel.replaceChildren();
      const none = document.createElement('option');
      none.value = '';
      none.textContent = 'Chat-Modell (Bild verstehen)' + (chatModel ? ` · ${chatModel}` : '');
      sel.append(none);
      if (chat.length) {
        // Bild-verstehende Chatmodelle des aktuellen Providers (Top 20): Auswahl wechselt das Chat-Modell
        const group = document.createElement('optgroup');
        group.label = `${provider || 'Provider'} · Bild verstehen`;
        for (const m of chat) {
          const o = document.createElement('option');
          o.value = 'chat:' + m.id;
          o.textContent = m.label || m.id;
          group.append(o);
        }
        sel.append(group);
      }
      if (models.length) {
        const group = document.createElement('optgroup');
        group.label = 'OpenUncensored · Bild bearbeiten';
        for (const m of models) {
          const o = document.createElement('option');
          o.value = m.id;
          o.textContent = m.label || m.id;
          group.append(o);
        }
        sel.append(group);
      }
      sel.value = models.some((m) => m.id === cur) ? cur : '';
    }
  }
  updateSend();   // Bildmodell braucht eine Anweisung
}

function maxImages() {
  if (state.videoOn) return 1;   // Bilder zu Video: genau ein Startbild
  const n = (state.info || {}).images;
  let max = typeof n === 'number' && n > 0 ? Math.min(n, MAX_IMAGES) : MAX_IMAGES;
  const cur = currentImageModel();
  if (cur) {
    const m = imageModelList().find((x) => x.id === cur);
    if (m && Number.isInteger(m.max) && m.max > 0) max = Math.min(max, m.max);
  }
  return max;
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
    return { blob: file, name: file.name || 'bild.png' };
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
    if (png && png.size <= KEEP_BYTES) return { blob: png, name: base + '.png' };
  }
  const jpg = await toBlob(canvas, 'image/jpeg', 0.85);
  if (!jpg) throw new Error('Bild nicht umwandelbar');
  return { blob: jpg, name: base + '.jpg' };
}

function renderAttachments() {
  const box = $('attachments');
  box.replaceChildren();
  box.hidden = !state.attachments.length;
  for (const a of state.attachments) {
    const tile = document.createElement('div');
    tile.className = 'att ' + a.status;
    tile.title = a.error || a.name;
    if (a.status !== 'error') {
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
    x.setAttribute('aria-label', 'Bild entfernen');
    x.textContent = '×';
    x.addEventListener('click', () => removeAttachment(a));
    tile.append(x);
    box.append(tile);
  }
  renderImageChoice();
  renderVideoChoice();
  updateSend();
}

function removeAttachment(a) {
  state.attachments = state.attachments.filter((x) => x !== a);
  URL.revokeObjectURL(a.url);
  renderAttachments();
}

function clearAttachments() {
  for (const a of state.attachments) URL.revokeObjectURL(a.url);
  state.attachments = [];
  renderAttachments();
}

async function addImages(files) {
  const images = [...files].filter((f) => f && /^image\//.test(f.type));
  if (!images.length) return;
  const room = maxImages() - state.attachments.length;
  if (images.length > room) alert(`Höchstens ${maxImages()} Bilder je Anweisung.`);
  for (const file of images.slice(0, Math.max(0, room))) {
    const a = { file, url: URL.createObjectURL(file), status: 'loading', id: '', name: file.name || 'bild', error: '' };
    state.attachments.push(a);
    renderAttachments();
    (async () => {
      try {
        const { blob, name } = await shrinkImage(file);
        const form = new FormData();
        form.append('image', blob, name);
        const res = await api('POST', '/upload', form);
        Object.assign(a, { status: 'ready', id: res.id, name: res.name });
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
  addImages(ev.target.files);
  ev.target.value = '';
});
$('image-model').addEventListener('change', async (ev) => {
  const val = ev.target.value;
  if (val.startsWith('chat:')) {
    // Bild-verstehendes Chatmodell des Providers wählen: Bildbearbeitung aus, Chat-Modell wechseln
    const id = val.slice(5);
    if (await sendLine('/bildmodell aus')) await sendLine(`/model ${quoteArg(id)}`);
    renderImageChoice();
    return;
  }
  const ok = await sendLine(val ? `/bildmodell ${val}` : '/bildmodell aus');
  if (!ok) renderImageChoice();
});
// Einfügen (Strg+V / Screenshot aus der Zwischenablage) und Hineinziehen
text.addEventListener('paste', (ev) => {
  if ($('attach').hidden) return;
  const files = [...(ev.clipboardData ? ev.clipboardData.items : [])]
    .filter((it) => it.kind === 'file' && /^image\//.test(it.type)).map((it) => it.getAsFile());
  if (!files.length) return;
  ev.preventDefault();
  addImages(files);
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
  addImages(ev.dataTransfer.files);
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
  let finalText = '';
  rec.onresult = (ev) => {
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
      alert('Spracherkennung nicht möglich: ' + ev.error);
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
    alert('Spracherkennung nicht möglich: ' + e.message);
  }
}

async function startServerDictation() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    alert('Kein Zugriff aufs Mikrofon: ' + e.message);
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
      text.value = insertText(text.value, res.text);
      resize();
      text.focus();
    } catch (e) {
      if (!handleError(e)) alert('Diktat fehlgeschlagen: ' + e.message);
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
  if (ev.key !== 'Escape') return;
  if (!$('menu').hidden) closeMenu();
  else if (!$('fileview').hidden) $('fileview').hidden = true;
  else if ($('app').classList.contains('side-open')) toggleSide(false);
  else if ($('app').classList.contains('files-open')) toggleFiles(false);
});

// ------------------------------------------------------------------ Info-Popup

/** Details zu Modell, Kontext, Reasoning und Kosten – als Liste, je Status-Block eine Zeile. */
function renderInfo() {
  const el = $('info');
  const info = state.info || {};
  const parts = (info.status || '').split('│').map((p) => p.trim()).filter(Boolean);
  el.replaceChildren();
  if (!state.online || !parts.length) {
    const row = document.createElement('div');
    row.className = 'info-row dim';
    row.textContent = 'Keine verbundene miniCode-Instanz oder noch keine Details.';
    el.append(row);
    return;
  }
  el.append(...parts.map((p) => {
    const row = document.createElement('div');
    row.className = 'info-row';
    row.textContent = p;
    return row;
  }));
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
    $('devices').replaceChildren(...(devices.length ? devices.map((d) => item(
      d.name || 'miniCode',
      `${d.online ? `${d.online} Instanz(en) verbunden` : 'nicht verbunden'} · zuletzt ${fmtDate(d.last_used)}`,
      button('Entfernen', 'danger', async () => {
        if (!confirm(`Verknüpfung mit „${d.name}“ aufheben? Laufende Instanzen werden getrennt, ihr Verlauf gelöscht.`)) return;
        try { await api('POST', '/devices/remove', { id: d.id }); } catch (e) { if (!handleError(e)) alert(e.message); }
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
  if (status === 'blocked' && !confirm(`${u.email} sperren? Sitzungen und Geräte werden getrennt.`)) return;
  try { await api('POST', '/admin/users', { id: u.id, status }); } catch (e) { if (!handleError(e)) alert(e.message); }
  loadUsers();
}

// ------------------------------------------------------------------ Start

let agentTimer = null;

async function start() {
  show('app');
  await loadAgents();
  if (state.agent && !state.poll) pollEvents();
  clearInterval(agentTimer);
  agentTimer = setInterval(loadAgents, 10000);
}

document.addEventListener('visibilitychange', () => {
  // Im Hintergrund nicht nachfragen; beim Zurückkommen sofort alles Verpasste holen
  if (document.hidden) {
    stopPolling();
    clearInterval(agentTimer);
    agentTimer = null;
    return;
  }
  if (!$('app').hidden && state.agent) {
    clearInterval(agentTimer);
    agentTimer = setInterval(loadAgents, 10000);
    stopPolling();
    pollEvents();
    loadAgents();
  }
});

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
