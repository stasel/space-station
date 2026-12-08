import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { DATA_FILE, DATA_VOLUME, PROJECT } from './fixtures.ts'

// continues with the project of deploy.spec.ts, where busybox wrote DATA_FILE into its volume
test('downloads a backup of the busybox volume as a .tar.gz', async ({ page }, testInfo) => {
  await page.goto('/volumes')
  const row = page.getByRole('row').filter({ has: page.getByText(DATA_VOLUME, { exact: true }) })
  await expect(row).toContainText(`${PROJECT.slug}/busybox`)
  await row.getByRole('button', { name: 'Download backup' }).click()

  const confirm = page.getByRole('alertdialog', { name: `Download a backup of ${DATA_VOLUME}?` })
  await expect(confirm).toContainText('It is read while the services keep running')
  await expect(confirm).toContainText('The download is recorded in the audit log.')
  const downloading = page.waitForEvent('download')
  await confirm.getByRole('button', { name: 'Download', exact: true }).click()
  const download = await downloading
  await expect(confirm).toBeHidden()

  // <volume>-YYYYMMDD-HHMMSS.tar.gz
  const filename = download.suggestedFilename()
  expect(filename).toMatch(new RegExp(`^${DATA_VOLUME}-\\d{8}-\\d{6}\\.tar\\.gz$`))
  const file = testInfo.outputPath(filename)
  await download.saveAs(file)
  expect(await download.failure()).toBeNull()

  // gzip magic bytes, then a tar whose entries are relative to the volume's root
  expect([...readFileSync(file).subarray(0, 2)]).toEqual([0x1f, 0x8b])
  const entries = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean)
  expect(entries).toContain(`./${DATA_FILE.name}`)
  const content = execFileSync('tar', ['-xzOf', file, `./${DATA_FILE.name}`], { encoding: 'utf8' })
  expect(content.trim()).toBe(DATA_FILE.content)
})
