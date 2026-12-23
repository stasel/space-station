import type { App } from '#/app.ts'
import { secretImageName } from '#/core/env.ts'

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
 *
 * `written`: the image's name as the deployed settings have it, when that reaches a secret. It stays with the image
 * from then on, also when another deployment names it without one: its tags may still hold the secret's value.
 */
export function markImageUsed(app: App, imageId: string, written: string | null = null): void {
  app.db.run(
    'UPDATE tracked_images SET unused_since = NULL, written = COALESCE(:written, written) WHERE image_id = :id',
    { id: imageId, written },
  )
}

/**
 * The tracked images whose name, as the settings of a deployment have it, reaches a secret now, and that name. Only
 * those whose row does not say so (`written`): an image last deployed before rows said it (migration 008), or whose
 * variable was made secret since.
 */
export function unrecordedSecretNames(app: App): Map<string, string> {
  const named = app.db.all<{ image_id: string; project_id: string; slug: string; image: string }>(
    `SELECT DISTINCT d.image_id, s.project_id, s.slug, json_extract(d.spec, '$.source.image') AS image
     FROM tracked_images t JOIN deployments d ON d.image_id = t.image_id JOIN services s ON s.id = d.service_id
     WHERE t.written IS NULL AND json_valid(d.spec) AND json_extract(d.spec, '$.source.type') = 'image'
       AND instr(json_extract(d.spec, '$.source.image'), '\${{') > 0`,
  )
  const names = new Map<string, string>()
  const read: Parameters<typeof secretImageName>[4] = new Map()
  for (const d of named) {
    if (names.has(d.image_id)) continue
    const written = secretImageName(app, d.project_id, d.slug, { type: 'image', image: d.image }, read)
    if (written !== null) names.set(d.image_id, written)
  }
  return names
}

/**
 * Writes those names to their rows, while they can still be told: right before anything that can take away a variable
 * they reach (an apply, a rollback, a save of the server-wide variables) or their deployments (the delete of a
 * service). A reference whose variable is gone reaches nothing.
 */
export function recordSecretNames(app: App): void {
  for (const [id, written] of unrecordedSecretNames(app))
    app.db.run('UPDATE tracked_images SET written = :written WHERE image_id = :id', { id, written })
}
