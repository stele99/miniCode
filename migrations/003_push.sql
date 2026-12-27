-- Benachrichtigungen (Web Push): "miniCode wartet auf dich" und "fertig". Der Schlüssel (VAPID) wird
-- beim ersten Gebrauch erzeugt und bleibt in kv; beim Umzug die Datenbank mitnehmen.

CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE push_subs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX push_subs_user ON push_subs(user_id);

-- je Instanz höchstens eine wartende Nachricht; verschickt wird sie bei der nächsten Abfrage von
-- miniCode nach due_at, wenn der Nutzer die Instanz dann nicht gerade ansieht
CREATE TABLE push_queue (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    qid TEXT NOT NULL DEFAULT '',             -- offene Rückfrage, leer bei "fertig"
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    due_at INTEGER NOT NULL
);
CREATE INDEX push_queue_due ON push_queue(user_id, due_at);

ALTER TABLE agents ADD COLUMN watched_at INTEGER NOT NULL DEFAULT 0;   -- Oberfläche zuletzt offen
ALTER TABLE agents ADD COLUMN pushed_qid TEXT NOT NULL DEFAULT '';     -- dafür ging schon eine Nachricht raus
