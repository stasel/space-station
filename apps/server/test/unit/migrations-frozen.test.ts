import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// A migration that is in the repository never changes again: migrate() applies each file once per database, so an
// edit would reach new installs only, and a running install would keep the old schema with no error until a query
// fails. Each schema change is a new file with the next number, added here with its hash.
//
//   shasum -a 256 apps/server/src/db/migrations/NNN_name.sql

const FROZEN: Record<string, string> = {
  '001_init.sql': '385fa61e3bf3fedb9b94280f64bf76652cd0b13fc80c8f7a78c3201c83020026',
  '002_service_icon_color.sql': '3f199c6f2c03b1625c38fdc92870983f4b37f5919fe7b4f214d862a412104f30',
  '003_tracked_images.sql': '1d9837be37220a370f3a92676c7fd11a483287f3994c41ebe15d9b80b8c93133',
  '004_service_canvas_position.sql': 'ee11de089dc0613104f83313711469241615910782cc8cd3da37adc2ebdb7ef3',
  '005_service_updates.sql': '23e0509b6e3868669e3dcd99d6bf3c2cc33af4c2835b967f190db7a11e50a751',
  '006_deployment_mounts.sql': 'ef632622017c4c296dbae7836fc8e7e7c62a9dddc061d187251cb4f8d68241ff',
  '007_session_keys.sql': 'c01d3652921bd3bdbdb6ca328d212fe49c3f0cb4de40c40dd9ec68f51326c124',
  '008_tracked_image_names.sql': '499e2193f4da234ea8077c6e7ef1c6a1e0a2c32f23e39c7bc8ec1e5763d7269c',
  '009_notifications.sql': '6eee5ed4eab9b7f75dbd3458e97d1fd63803e726924874a8c5451e3fef06ca5f',
  '010_notification_center.sql': 'bc0800ead2d46a1972e265efd815eb505ddaf5bb8a92e74b08f84ae3819837e3',
  '011_file_versions.sql': '21716265b2400e129cd10b8ad158677d74d115f7eda9a0f09ef0252789acbc0b',
  '012_host_metrics.sql': '518fa85ededec09f6291a99e7664bafd6d04e18ad34fdaf05423f86ca93c0a43',
}

const dir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url))
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort()

describe('database migrations', () => {
  it.each(Object.entries(FROZEN))('%s is as it was when added', (name, hash) => {
    const found = createHash('sha256')
      .update(readFileSync(`${dir}${name}`))
      .digest('hex')
    expect(found, `${name} was edited: undo that and put the change in a new migration file`).toBe(hash)
  })

  it('lists every migration file, numbered without gaps', () => {
    expect(files, 'add the new migration and its hash to FROZEN').toEqual(Object.keys(FROZEN).sort())
    expect(files.map((f) => f.slice(0, 3))).toEqual(files.map((_, i) => String(i + 1).padStart(3, '0')))
    for (const f of files) expect(f).toMatch(/^\d{3}_[a-z0-9_]+\.sql$/)
  })
})
