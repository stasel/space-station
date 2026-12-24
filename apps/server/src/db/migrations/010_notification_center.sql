-- The notification center (the bell and the Notifications page, apps/server/src/notify/inbox.ts): every message, with
-- or without a channel that takes it. An id is never used again (AUTOINCREMENT), so "everything up to the newest one
-- shown" never takes one that came in since. `path` is the page of the web app it is about, `at` when it happened.
CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  -- slugs, NULL when it is about no service or about several
  project TEXT,
  service TEXT,
  path TEXT,
  -- NULL until the Notifications page showed it
  read_at INTEGER
) STRICT;
CREATE INDEX notifications_unread ON notifications (severity) WHERE read_at IS NULL;
