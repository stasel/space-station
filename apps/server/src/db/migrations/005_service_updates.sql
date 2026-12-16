-- What the update checks (engine/updates.ts) last found for each service, and whether it updates automatically.
--   auto_update     the service's "Update automatically" switch: Space station's own behaviour, not the container's,
--                   so it is no part of the spec and changes at once, without a deployment
--   deployment_id   the active deployment the last check compared with: its facts count only while it is active
--   source          what was checked: the image reference, or repo@branch for a service built from GitHub
--   checked_at      when the last check ended; NULL before the first
--   remote          the digest the tag names now, or the branch's newest commit
--   installable     1 when the deployment does not run `remote` yet: an update within the tag
--   detail          JSON: the version `remote` is, the running one, newer versions beyond the tag, a commit's message
--   error           why the last check failed (what it found before is kept); NULL when it did not fail
--   auto_attempted  the `remote` an update was last started for, so an automatic one tries each version once
CREATE TABLE service_updates (
  service_id TEXT PRIMARY KEY NOT NULL REFERENCES services (id) ON DELETE CASCADE,
  auto_update INTEGER NOT NULL DEFAULT 0,
  deployment_id TEXT,
  source TEXT NOT NULL DEFAULT '',
  checked_at INTEGER,
  remote TEXT,
  installable INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  auto_attempted TEXT
) STRICT;
