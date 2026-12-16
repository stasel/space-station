import type { App } from '#/app.ts'

/**
 * Which images Space station pulled itself (`tracked_images`, migration 003), and whether an image is being fetched
 * right now. The cleanup (engine/cleanup.ts) removes a pulled image once nothing has used it for a week (Clean up now
 * once nothing uses it), and only images this table names: a local image a deploy fell back to, or one the admin
 * pulled by hand, is never one of them.
 */

/** Deploys' source steps and dialog pulls running in this process. */
let imageWork = 0

/**
 * Marks a deploy's source step or a New service dialog pull as running until the function it returns is called (a
 * second call does nothing). Meanwhile the cleanup removes no image: the pull may be about to tag, or a deploy to use,
 * an image the cleanup saw as unused, and the deployment records its image only once the step is done.
 */
export function beginImageWork(): () => void {
  imageWork++
  let done = false
  return () => {
    if (done) return
    done = true
    imageWork--
  }
}

/** A deploy's source step or a dialog pull is running: no image may be removed now. */
export function imageWorkRunning(): boolean {
  return imageWork > 0
}

/**
 * Records an image a pull fetched (`pullOrLocal` answered `fetched`, or a rollback pulled it again by digest) under the
 * reference it was pulled by. A pull that found the image up to date is not one: the image may be one the admin pulled
 * for other work (markImageUsed then). An image the table knows from before this table existed ('backfill') becomes
 * 'pulled' and keeps when it was first seen; either way it counts as used now, so its week starts again.
 */
export function trackPulledImage(app: App, imageId: string, ref: string): void {
  app.db.run(
    `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at, unused_since)
     VALUES (:id, :ref, 'pulled', :t, NULL)
     ON CONFLICT (image_id) DO UPDATE SET ref = excluded.ref, kind = 'pulled', unused_since = NULL`,
    { id: imageId, ref, t: Date.now() },
  )
}

/**
 * An image was just used (a deployment recorded it, or a pull found it up to date): if the table names it, its week
 * starts again, whatever its kind. A pass sees an image in use only once a day, so without this a rollback to an image
 * that was about to reach its week could have it removed hours after it last ran.
 */
export function markImageUsed(app: App, imageId: string): void {
  app.db.run('UPDATE tracked_images SET unused_since = NULL WHERE image_id = :id', { id: imageId })
}
