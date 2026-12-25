-- The history of the files edited on the Files page (apps/server/src/core/file-history.ts): what a file held before a
-- save and what the save wrote, so a change can be read again and taken back. A volume's files are named by the
-- volume and their path in it (packages/shared/src/files.ts). `content` is the file's text, sealed with the master key
-- like a secret variable (security/secretbox.ts): config files hold passwords, and a copy of the database alone must
-- not give them away. An id is never used again (AUTOINCREMENT), so the versions of a file stay in the order they
-- were kept.
CREATE TABLE file_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  volume TEXT NOT NULL,
  path TEXT NOT NULL,
  at INTEGER NOT NULL,
  -- found: what was there before a save, written by something other than the Files page; saved: what a save wrote
  kind TEXT NOT NULL,
  -- who saved; '' for a found version
  actor TEXT NOT NULL,
  -- of the file's bytes, as hex: tells whether the file still is this version
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  content TEXT NOT NULL
) STRICT;
CREATE INDEX file_versions_file ON file_versions (volume, path, id);
