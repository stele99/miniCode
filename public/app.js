// miniCode-Fernsteuerung: Handy-Oberfläche (ohne Build, ohne Abhängigkeiten)
'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  agent: localStorage.getItem('mc-agent') || '',
  agents: [],
  after: 0,
  info: null,          // zuletzt gemeldeter Zustand der Instanz
  question: null,      // offene Rückfrage
  poll: null,          // AbortController des laufenden Long-Polls
  outNode: null,       // letzter Textblock, an den weitere Ausgabe angehängt wird
  asked: {},           // Rückfragen nach qid (für die Anzeige der Antwort)
};
const MAX_LOG_NODES = 1500;

class AuthError extends Error {}

async function api(method, path, body, signal) {
  const res = await fetch('/api' + path, {
    method,
    signal,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'minicode-remote' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch (_) { /* leer */ }
  if (res.status === 401 && path !== '/login') throw new AuthError(data.error || 'Nicht angemeldet');
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function show(view) {
  $('login').hidden = view !== 'login';
  $('app').hidden = view !== 'app';
}

function handleError(e) {
  if (e instanceof AuthError) {
    stopPolling();
    show('login');
    return true;
  }
  return false;
}

// ------------------------------------------------------------------ Anmeldung

$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('login-error');
  err.hidden = true;
  try {
    await api('POST', '/login', { password: $('password').value });
    $('password').value = '';
    start();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
});

$('logout').addEventListener('click', async () => {
  if (!confirm('Abmelden?')) return;
  try { await api('POST', '/logout', {}); } catch (_) { /* egal */ }
  stopPolling();
  show('login');
});

// ------------------------------------------------------------------ Instanzen

function agentLabel(a) {
  const dir = a.cwd.split('/').filter(Boolean).pop() || a.cwd || '/';
  const mark = !a.online ? '○' : (a.state && a.state.busy ? '◐' : '●');
  return `${mark} ${dir} · ${a.host}`;
}

async function loadAgents() {
  try {
    const data = await api('GET', '/agents');
    state.agents = data.agents;
  } catch (e) {
    if (!handleError(e)) setBadge('Relay nicht erreichbar', 'bad');
    return;
  }
  const sel = $('agent');
  const known = state.agents.some((a) => a.id === state.agent);
  if (!known) {
    const first = state.agents.find((a) => a.online) || state.agents[0];
    selectAgent(first ? first.id : '');
  }
  sel.replaceChildren(...state.agents.map((a) => {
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
    $('status').textContent = 'Starte miniCode mit --remote oder /remote an.';
  }
}

$('agent').addEventListener('change', (ev) => selectAgent(ev.target.value));

function selectAgent(id) {
  if (id === state.agent && state.poll) return;
  state.agent = id;
  localStorage.setItem('mc-agent', id);
  stopPolling();
  state.after = 0;
  state.info = null;
  state.question = null;
  state.outNode = null;
  state.asked = {};
  $('log').replaceChildren();
  renderQuestion();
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
  while (!ctrl.signal.aborted && agent === state.agent) {
    try {
      const wait = state.after ? '1' : '0';
      const data = await api('GET', `/events?agent=${agent}&after=${state.after}&wait=${wait}`, undefined, ctrl.signal);
      if (ctrl.signal.aborted) return;
      const initial = state.after === 0;
      for (const ev of data.events) {
        state.after = Math.max(state.after, ev.id);
        apply(ev, initial);
      }
      if (initial && !data.events.length) state.after = 0;
      updateAgent(data.agent);
      if (initial) scrollDown(true);
      delay = 1000;
      if (!data.events.length && initial) await sleep(1500);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      if (handleError(e)) return;
      setBadge('getrennt', 'bad');
      await sleep(delay);
      delay = Math.min(delay * 2, 15000);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  append(div);
  return div;
}

function apply(ev, initial) {
  const d = ev.data || {};
  switch (ev.kind) {
    case 'out': {
      if (!state.outNode) {
        state.outNode = document.createElement('div');
        state.outNode.className = 'out';
        append(state.outNode);
      }
      const stick = nearBottom();
      state.outNode.append(d.text || '');
      if (stick) scrollDown(true);
      break;
    }
    case 'prompt':
      line('prompt', d.text || '');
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
    case 'state':
      state.info = { ...(state.info || {}), ...d };
      state.question = d.question || null;
      renderQuestion();
      renderState();
      break;
    default:
      break;
  }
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
  if (!state.info && agent.state) state.info = agent.state;
  state.online = agent.online;
  renderState();
}

function setBadge(text, cls) {
  const b = $('badge');
  b.textContent = text;
  b.className = 'badge ' + cls;
}

function renderState() {
  const info = state.info || {};
  if (state.online === false) setBadge('getrennt', 'bad');
  else if (info.busy) setBadge('arbeitet', 'busy');
  else setBadge('bereit', 'ok');
  $('status').textContent = info.status || '';
  $('stop').hidden = !(info.busy && state.online !== false);
  const opt = [...$('agent').options].find((o) => o.value === state.agent);
  const a = state.agents.find((x) => x.id === state.agent);
  if (opt && a) opt.textContent = agentLabel({ ...a, online: state.online !== false, state: info });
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
  box.querySelectorAll('button, input, textarea').forEach((el) => { el.disabled = true; });
  try {
    await api('POST', '/command', { agent: state.agent, kind: 'answer', qid: q.qid, text });
  } catch (e) {
    if (!handleError(e)) alert(e.message);
    box.querySelectorAll('button, input, textarea').forEach((el) => { el.disabled = false; });
  }
}

function renderQuestion() {
  const box = $('question');
  const q = state.question;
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
  const reasonInput = document.createElement('input');
  reasonInput.type = 'text';
  if (q.type === 'confirm') {
    row.append(
      button('Ausführen', 'ok', () => answer('')),
      button('Immer', '', () => { if (confirm('Für den Rest der Sitzung ohne Rückfrage ausführen?')) answer('a'); }),
      button('Ablehnen', 'danger', () => answer(reasonInput.value.trim() || 'n')),
    );
    reasonInput.placeholder = 'Grund für die Ablehnung (optional)';
  } else if (q.type === 'critical') {
    row.append(
      button('Ja, ausführen', 'danger', () => { if (confirm('Kritischen Befehl wirklich ausführen?')) answer('j'); }),
      button('Ablehnen', 'ok', () => answer(reasonInput.value.trim() || 'n')),
    );
    reasonInput.placeholder = 'Grund für die Ablehnung (optional)';
  } else {
    (q.options || []).forEach((o, i) => row.append(button(o, 'option', () => answer(String(i + 1)))));
    reasonInput.placeholder = q.options && q.options.length ? 'Eigene Antwort …' : 'Antwort …';
    row.append(button('Senden', 'ok', () => { if (reasonInput.value.trim()) answer(reasonInput.value.trim()); }));
  }
  box.append(row, reasonInput);
}

// ------------------------------------------------------------------ Senden

const text = $('text');
text.addEventListener('input', () => {
  text.style.height = 'auto';
  text.style.height = Math.min(text.scrollHeight, 200) + 'px';
});
text.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault();
    $('send').requestSubmit();
  }
});

$('send').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const value = text.value.trim();
  if (!value || !state.agent) return;
  $('submit').disabled = true;
  try {
    await api('POST', '/command', { agent: state.agent, kind: 'prompt', text: value });
    text.value = '';
    text.dispatchEvent(new Event('input'));
  } catch (e) {
    if (!handleError(e)) alert(e.message);
  } finally {
    $('submit').disabled = false;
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
  // Nach dem Aufwachen des Handys sofort neu verbinden statt auf den Timeout zu warten
  if (!document.hidden && !$('app').hidden && state.agent) {
    stopPolling();
    pollEvents();
    loadAgents();
  }
});

(async () => {
  try {
    const me = await api('GET', '/me');
    if (me.logged_in) start();
    else show('login');
  } catch (_) {
    show('login');
  }
})();
