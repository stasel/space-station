-- Images Space station pulled itself, which the automatic cleanup (engine/cleanup.ts) may remove once nothing has
-- used them for a week. A row is written only after a real pull: a local image a deploy fell back to is never one.
--   kind 'pulled'   pulled by this install (a deploy's source step, or images.pull)
--   kind 'backfill' deployed before this table existed: pulled or a local image, which cannot be told apart, so
--                   only the manual clean-up (which lists it first) removes one
--   unused_since    when the cleanup first saw it unused and unprotected; NULL while protected or used
CREATE TABLE tracked_images (
  image_id TEXT PRIMARY KEY NOT NULL,
  ref TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  unused_since INTEGER
) STRICT;

-- every image a deployment pulled by reference (it has a repo digest; a GitHub build has a commit instead)
INSERT INTO tracked_images (image_id, ref, kind, first_seen_at)
SELECT image_id, COALESCE(MAX(image_ref), ''), 'backfill', MIN(created_at)
FROM deployments
WHERE image_id IS NOT NULL AND repo_digest IS NOT NULL AND git_sha IS NULL
GROUP BY image_id;
