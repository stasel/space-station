-- Key/value settings: instance id, server LAN IP, ACME email, panel hostname, GitHub token (sealed), …
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- Opaque session tokens; only their SHA-256 is stored.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT ''
) STRICT;
CREATE INDEX sessions_user ON sessions (user_id);

-- shared_vars / shared_vars_draft: JSON maps of sealed variables.
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  shared_vars TEXT NOT NULL DEFAULT '{}',
  shared_vars_draft TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- spec = last applied ServiceSpec (variables sealed), draft = staged changes, NULL when none.
-- A service with spec NULL has never been applied.
CREATE TABLE services (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '',
  desired_state TEXT NOT NULL DEFAULT 'running' CHECK (desired_state IN ('running', 'stopped')),
  spec TEXT,
  draft TEXT,
  pending_delete INTEGER NOT NULL DEFAULT 0,
  active_deployment_id TEXT,
  next_seq INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, slug)
) STRICT;

-- An immutable snapshot of what was deployed: the spec, the resolved env (sealed) and the exact image.
CREATE TABLE deployments (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES services (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  strategy TEXT,
  spec TEXT NOT NULL,
  env TEXT,
  image_ref TEXT,
  image_id TEXT,
  repo_digest TEXT,
  git_sha TEXT,
  git_message TEXT,
  git_author TEXT,
  container_id TEXT,
  container_name TEXT,
  rollback_of TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (service_id, seq)
) STRICT;
CREATE INDEX deployments_service ON deployments (service_id, seq DESC);
CREATE INDEX deployments_status ON deployments (status);

-- Durable progress of each deployment, so a deploy interrupted by a crash can be detected and reverted.
CREATE TABLE deployment_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deployment_id TEXT NOT NULL REFERENCES deployments (id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
) STRICT;
CREATE INDEX deployment_steps_deployment ON deployment_steps (deployment_id);

-- Shared networks (project networks are implicit).
CREATE TABLE networks (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE dns_credentials (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  token TEXT NOT NULL,
  last_test_at INTEGER,
  last_test_ok INTEGER,
  last_test_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE domains (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  credential_id TEXT REFERENCES dns_credentials (id) ON DELETE RESTRICT,
  cert_mode TEXT NOT NULL CHECK (cert_mode IN ('dns01', 'internal', 'http')),
  cert_status TEXT NOT NULL DEFAULT 'pending',
  cert_expires_at INTEGER,
  cert_error TEXT,
  dns_check_at INTEGER,
  dns_check_ok INTEGER,
  dns_check_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT ''
) STRICT;
CREATE INDEX audit_log_at ON audit_log (at DESC);

-- One-minute averages per service, kept for 7 days.
CREATE TABLE metrics_1m (
  service_id TEXT NOT NULL,
  minute INTEGER NOT NULL,
  cpu_pct REAL NOT NULL,
  mem_bytes INTEGER NOT NULL,
  mem_limit INTEGER NOT NULL,
  net_rx INTEGER NOT NULL,
  net_tx INTEGER NOT NULL,
  PRIMARY KEY (service_id, minute)
) STRICT, WITHOUT ROWID;
