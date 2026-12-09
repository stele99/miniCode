-- Fernsteuerung für miniCode: Nutzer (Google-Anmeldung, Freigabe durch Admins), verknüpfte Geräte
-- (je miniCode-Installation ein Token), laufende Instanzen mit Ausgaben (events) und Befehlen (commands)

CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    google_sub TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | active | blocked
    created_at INTEGER NOT NULL,
    last_login INTEGER
);

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT NOT NULL DEFAULT ''
);

-- laufende Google-Anmeldungen (state, nonce, PKCE), nach 10 Minuten verfallen
CREATE TABLE oauth_states (
    state_hash TEXT PRIMARY KEY,
    nonce TEXT NOT NULL,
    verifier TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

-- verknüpfte miniCode-Installationen
CREATE TABLE devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used INTEGER
);
CREATE INDEX devices_user ON devices(user_id);

-- offene Verknüpfungen: miniCode zeigt den Code, der Nutzer gibt ihn in der Oberfläche ein
CREATE TABLE pairings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code_hash TEXT NOT NULL UNIQUE,
    poll_hash TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE agents (
    id TEXT PRIMARY KEY,                -- zufällige id je miniCode-Prozess
    device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    host TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    pid INTEGER,
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT '{}',   -- zuletzt gemeldeter Zustand (busy, status, question)
    started_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    online INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX agents_user ON agents(user_id);

CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    kind TEXT NOT NULL,                 -- out | prompt | question | answered | state | notice
    data TEXT NOT NULL
);
CREATE INDEX events_agent ON events(agent_id, id);

CREATE TABLE commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    kind TEXT NOT NULL,                 -- prompt | answer | interrupt
    data TEXT NOT NULL,
    delivered_at INTEGER
);
CREATE INDEX commands_agent ON commands(agent_id, id);

-- Zähler für Ratenbegrenzung (Verknüpfen, Codes raten, Transkription)
CREATE TABLE hits (
    key TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX hits_key ON hits(key, created_at);
