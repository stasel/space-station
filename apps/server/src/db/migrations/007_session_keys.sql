-- A session signed in over plain HTTP (the direct port) is bound to a key, kept here as its SHA-256 like the token:
-- the browser holds the key in localStorage, which is per origin, port included, and sends it with every request
-- (packages/shared/src/session.ts). A browser sends a host's cookies to every port of that host, so without the key a
-- service published on another port could replay the session cookie. NULL: a session signed in over HTTPS, whose
-- __Host- cookie never reaches a plain-HTTP port. Sessions from before have no key and may have been signed in over
-- plain HTTP, so everyone signs in once more.
ALTER TABLE sessions ADD COLUMN key_hash TEXT;

-- The addresses each account signed in from or used Space station from, for the sign-in limits: once an account is
-- tried from many addresses, it takes sign-ins only from these (trpc/routers/auth.ts). Kept 30 days after the last
-- use, apart from sessions, so signing out or a session that ended doesn't make the admin's own device a stranger.
-- `address` is the address as the limits count it (auth/guards.ts addressKey: an IPv6 address by its /64); the rows
-- filled in below hold plain addresses, which compare the same way.
CREATE TABLE known_addresses (
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, address)
) STRICT;

-- Before the sessions go: where they were signed in from, and the sign-ins of the last 30 days, so the first sign-in
-- after this upgrade is from a known address.
INSERT OR IGNORE INTO known_addresses (user_id, address, last_seen_at)
SELECT user_id, ip, MAX(last_seen_at) FROM sessions
WHERE ip <> '' AND expires_at >= CAST(strftime('%s', 'now') AS INTEGER) * 1000
GROUP BY user_id, ip;

INSERT OR IGNORE INTO known_addresses (user_id, address, last_seen_at)
SELECT u.id, a.ip, MAX(a.at) FROM audit_log a JOIN users u ON u.username = a.actor COLLATE NOCASE
WHERE a.action IN ('auth.login', 'auth.setup') AND a.ip <> ''
  AND a.at >= CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 30 * 86400000
GROUP BY u.id, a.ip;

DELETE FROM sessions;
