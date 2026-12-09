-- Fernsteuerung: laufende miniCode-Instanzen, ihre Ausgaben (events) und Befehle vom Handy (commands)
CREATE TABLE agents (
    id TEXT PRIMARY KEY,                -- zufällige id je miniCode-Prozess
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

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT NOT NULL DEFAULT ''
);

CREATE TABLE login_failures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX login_failures_ip ON login_failures(ip, created_at);
