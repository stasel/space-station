import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { DATA_FILE, DATA_VOLUME, DOCKER_PREFIX, PROJECT } from './fixtures.ts'
import { expectInfo, openService, serviceSheet } from './helpers.ts'
import { readState } from './instance.ts'

// continues with the project of deploy.spec.ts, where busybox wrote DATA_FILE into its volume
test.describe.configure({ mode: 'serial' })

/** The throwaway panel's volumes folder, as this process (and Docker on this machine) sees it. */
function volumesFolder(): string {
  const state = readState()
  if (!state) throw new Error('The e2e panel is not running')
  return join(realpathSync(state.dataDir), 'volumes')
}

/** A volume's row, by the name its mounts give it. */
const volumeRow = (page: Page, volume: string) =>
  page.getByRole('row').filter({ has: page.getByText(volume, { exact: true }) })

test("lists busybox's volume: ready, its folder, its size and a link to who uses it", async ({ page }) => {
  await page.goto('/volumes')
  const root = volumesFolder()
  // the data folder's volumes, as Docker sees them
  await expect(page.getByText('Stored in')).toContainText(root)

  const row = volumeRow(page, DATA_VOLUME.name)
  await expect(row).toContainText('ready')
  // its Docker volume, for those who look in Docker: behind the volume's info button
  await expectInfo(
    row.getByRole('button', { name: `About ${DATA_VOLUME.name}`, exact: true }),
    `Its Docker volume is ${DATA_VOLUME.docker}.`,
  )
  await expect(row).toContainText(join(root, DATA_VOLUME.name))
  // measured in Space station's process, exactly: Docker's own disk usage leaves out volumes bound to a folder
  await expect(row.getByRole('cell').nth(3)).toHaveText(/^\d+(\.\d)? (B|KB|MB)$/)
  // only an exact size adds up to a total
  await expect(page.getByText(/in total$/)).toBeVisible()

  // in use: no delete, and the reason in words; the row's buttons are named after the volume
  const del = row.getByRole('button', { name: `Delete volume ${DATA_VOLUME.name}` })
  await expect(del).toBeDisabled()
  await expect(del).toHaveAccessibleDescription(
    `Used by ${PROJECT.slug}/busybox: remove the mount on its Volumes tab and deploy first`,
  )

  // the user links to its service's Volumes tab
  await row.getByRole('link', { name: `${PROJECT.slug}/busybox` }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}\\?.*tab=volumes`))
  const sheet = serviceSheet(page, 'busybox')
  await expect(sheet.getByRole('tab', { name: 'Volumes', selected: true })).toBeVisible()
})

test('downloads a backup of the busybox volume as a .tar.gz named after the volume', async ({
  page,
}, testInfo) => {
  await page.goto('/volumes')
  const row = volumeRow(page, DATA_VOLUME.name)
  await expect(row).toContainText(`${PROJECT.slug}/busybox`)
  await row.getByRole('button', { name: `Download a backup of ${DATA_VOLUME.name}` }).click()

  const confirm = page.getByRole('alertdialog', { name: `Download a backup of ${DATA_VOLUME.name}?` })
  await expect(confirm).toContainText('It is read while the services keep running')
  await expect(confirm).toContainText('The file holds every secret stored in the volume')
  const downloading = page.waitForEvent('download')
  await confirm.getByRole('button', { name: 'Download', exact: true }).click()
  const download = await downloading
  await expect(confirm).toBeHidden()

  // <volume>-YYYYMMDD-HHMMSS.tar.gz: the volume's name as mounts give it, not its Docker volume's
  const filename = download.suggestedFilename()
  expect(filename).toMatch(new RegExp(`^${DATA_VOLUME.name}-\\d{8}-\\d{6}\\.tar\\.gz$`))
  const file = testInfo.outputPath(filename)
  await download.saveAs(file)
  expect(await download.failure()).toBeNull()

  // gzip magic bytes, then a tar whose entries are relative to the volume's folder
  expect([...readFileSync(file).subarray(0, 2)]).toEqual([0x1f, 0x8b])
  const entries = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean)
  expect(entries).toContain(`./${DATA_FILE.name}`)
  const content = execFileSync('tar', ['-xzOf', file, `./${DATA_FILE.name}`], { encoding: 'utf8' })
  expect(content.trim()).toBe(DATA_FILE.content)
})

test('deletes a volume nothing uses, folder and all', async ({ page }) => {
  // a folder put in the volumes folder by hand: a volume without a Docker volume yet
  const folder = join(volumesFolder(), 'loose')
  mkdirSync(join(folder, 'sub'), { recursive: true })
  writeFileSync(join(folder, 'sub', 'notes.txt'), 'put here by hand')
  await page.goto('/volumes')
  const row = volumeRow(page, 'loose')
  await expect(row).toContainText('folder only')
  // no Docker volume yet: the info button names the one the next deploy that mounts it creates
  await expectInfo(
    row.getByRole('button', { name: 'About loose', exact: true }),
    `Its Docker volume will be ${DOCKER_PREFIX}_loose.`,
  )
  await expect(row).toContainText('unused')

  await row.getByRole('button', { name: 'Delete' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Delete volume loose?' })
  await expect(confirm).toContainText(`Its folder, ${folder}, is deleted with all data in it`)
  await confirm.getByLabel('Type loose to confirm').fill('loose')
  await confirm.getByRole('button', { name: 'Delete volume' }).click()
  await expect(confirm).toBeHidden()
  await expect(page.getByText('Deleted volume loose')).toBeVisible()
  await expect(row).toHaveCount(0)
  expect(existsSync(folder)).toBe(false)
  // busybox's volume is untouched
  await expect(volumeRow(page, DATA_VOLUME.name)).toContainText('ready')
  // the deleted row's Delete button is gone: the focus is on the Delete of the row now in its place, not on <body>
  await expect(page.locator(':focus')).toHaveAccessibleName(/^Delete volume /)
})

// The volume field of the service sheet reads the server's volumes: a service's own volume is not "used by" itself,
// and another service picks it from the list, which names who uses it. Nothing is staged: the edit is reset.
test("the sheet's volume field: a service's own volume is no one else's, and another service picks it", async ({
  page,
}) => {
  const busybox = await openService(page, PROJECT, 'busybox')
  await busybox.getByRole('tab', { name: 'Volumes' }).click()
  const own = busybox.getByRole('combobox', { name: 'Volume name' })
  await expect(own).toHaveValue(DATA_VOLUME.name)
  // known as a volume that is there: its row has the way to its files, and no line calls it new or shared
  await expect(busybox.getByRole('link', { name: `Files of ${DATA_VOLUME.name}`, exact: true })).toBeVisible()
  await expect(busybox.getByText(/^New volume/)).toHaveCount(0)
  await expect(busybox.getByText(/^Already used by/)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(busybox).toBeHidden()

  const nginx = await openService(page, PROJECT, 'nginx')
  await nginx.getByRole('tab', { name: 'Volumes' }).click()
  await nginx.getByRole('button', { name: 'Volume', exact: true }).click()
  const field = nginx.getByRole('combobox', { name: 'Volume name' })
  await field.focus()
  const option = page
    .getByRole('listbox', { name: 'Volumes on this server' })
    .getByRole('option', { name: new RegExp(`^${DATA_VOLUME.name}\\b`) })
  await expect(option).toContainText('used by busybox')
  // its size, measured once the list opened
  await expect(option).toContainText(/\d+(\.\d)? (B|KB|MB)/)
  await option.click()
  await expect(field).toHaveValue(DATA_VOLUME.name)
  await expect(field).toBeFocused()
  await expect(nginx.getByText('Already used by busybox: both read and write the same files')).toBeVisible()

  // a host folder the server does not have, looked up through a helper container: said while the field still has
  // the focus, so the click on Reset that leaves the field moves nothing and lands
  await nginx.getByRole('button', { name: 'Host folder', exact: true }).click()
  const folder = nginx.getByRole('combobox', { name: 'Host folder' })
  await folder.fill(`/space-station-e2e-missing-${DOCKER_PREFIX}`)
  await expect(
    nginx.getByText('Missing: Docker creates it when the service starts, owned by root'),
  ).toBeVisible()
  await expect(folder).toBeFocused()

  await nginx.getByRole('button', { name: 'Reset' }).click()
  await expect(nginx.getByRole('combobox', { name: 'Volume name' })).toHaveCount(0)
  await expect(folder).toHaveCount(0)
})
