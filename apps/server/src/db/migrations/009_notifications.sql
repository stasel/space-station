-- Where Space station sends its notifications (Settings → Notifications, apps/server/src/notify/). `config` is JSON:
-- the address, ntfy's topic, a webhook's header name, and the token or the header's value, sealed with the master key.
-- `events` is a JSON array of the events the channel is told of (packages/shared/src/notifications.ts).
CREATE TABLE notification_channels (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL,
  events TEXT NOT NULL,
  -- the last message the channel took, and why the last try failed (NULL once one goes through)
  last_sent_at INTEGER,
  last_error TEXT
) STRICT;

-- What was told last, so nothing is told twice, across restarts too: a message goes out only when an event's state is
-- another than here. `key` names the thing (service:<id>, deploy:<service id>, update:<service id>, cert:<domain id>,
-- backup), `state` what was told of it, `at` when.
CREATE TABLE notified (
  key TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
