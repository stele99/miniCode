-- Bilder, die im Web-UI an einen Prompt gehängt werden. Die Datei liegt auf dem Dateisystem unter
-- <APP_DATA_DIR>/uploads/<id>/<file>; die Tabelle verknüpft sie mit dem Nutzer. Nach 10 Tagen
-- löscht das Relay Zeile und Ordner (Uploads::cleanup).

CREATE TABLE uploads (
    id TEXT PRIMARY KEY,                       -- UID (32 hex), zugleich Ordnername
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,                        -- ursprünglicher Dateiname (nur zur Anzeige)
    file TEXT NOT NULL,                        -- Dateiname im Ordner, z.B. image.jpg
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX uploads_user ON uploads(user_id, created_at);
CREATE INDEX uploads_created ON uploads(created_at);
