import { expect, test } from '@playwright/test'
import { DATA_FILE, DATA_VOLUME, PROJECT } from './fixtures.ts'
import {
  createProject,
  deployReviewed,
  expectOnline,
  openProject,
  openReview,
  openService,
  stageImageService,
} from './helpers.ts'

// each test builds on the one before; rollback.spec.ts, delete.spec.ts, palette.spec.ts, volumes.spec.ts and
// context-menus.spec.ts continue with this project (context-menus reads busybox's heartbeat logs, its data volume and
// its menu, which has no Open URL while busybox has no HTTP address)
test.describe.configure({ mode: 'serial' })

/**
 * Writes DATA_FILE into the volume (volumes.spec.ts downloads a backup of it), then prints numbered lines and stays
 * up. sh is PID 1 and ignores SIGTERM by default, so it traps it.
 */
const COMMAND = `sh -c 'trap "exit 0" TERM; echo "${DATA_FILE.content}" > /data/${DATA_FILE.name}; i=0; while true; do i=$((i+1)); echo "e2e heartbeat $i"; sleep 1; done'`

test('creates a project', async ({ page }) => {
  await createProject(page, PROJECT)
  await expect(page.getByText('Add the first service')).toBeVisible()
})

test('stages nginx from its image, with a variable', async ({ page }) => {
  const sheet = await stageImageService(page, PROJECT, 'nginx:alpine', 'nginx')

  await sheet.getByRole('button', { name: 'New variable' }).click()
  const dialog = page.getByRole('dialog', { name: 'New variable' })
  await dialog.getByLabel('Name').fill('GREETING')
  await dialog.getByLabel('Value', { exact: true }).fill('hello')
  await dialog.getByRole('button', { name: 'Add variable' }).click()
  await expect(dialog).toBeHidden()
  await expect(sheet.getByRole('row').filter({ hasText: 'GREETING' })).toContainText('hello')
})

test('stages busybox with a volume and a start command', async ({ page }) => {
  const sheet = await stageImageService(page, PROJECT, 'busybox:1.37', 'busybox', async (dialog) => {
    await dialog.getByRole('button', { name: 'Volume', exact: true }).click()
    await dialog.getByLabel('Volume name').fill(DATA_VOLUME.name)
    await dialog.getByLabel('Path in the container').fill('/data')
    // a new volume: a folder of the server's data folder, not of the project
    await expect(
      dialog.getByText(
        `New volume · folder volumes/${DATA_VOLUME.name} in Space station's data folder, created on deploy`,
      ),
    ).toBeVisible()
  })

  await sheet.getByRole('tab', { name: 'Advanced' }).click()
  await sheet.getByLabel('Start command', { exact: true }).fill(COMMAND)
  await sheet.getByRole('button', { name: 'Stage changes' }).click()
  await expect(sheet.getByRole('button', { name: 'Stage changes' })).toBeHidden()
  await expect(sheet.getByLabel('Start command', { exact: true })).toHaveValue(/e2e heartbeat/)
})

// The two first deployments run side by side, and both need the project's network.
test('reviews both staged services and deploys them together', async ({ page }) => {
  await openProject(page, PROJECT)
  await expect(page.getByText('2 staged changes', { exact: true })).toBeVisible()
  const review = await openReview(page.getByRole('button', { name: 'Review & deploy' }))
  await expect(review).toContainText('nginx:alpine')
  await expect(review).toContainText('busybox:1.37')
  await deployReviewed(review, 'Deploy 2 changes')

  await expectOnline(page, 'nginx')
  await expectOnline(page, 'busybox')
  await expect(page.getByText('2 staged changes', { exact: true })).toBeHidden()
})

test('the logs show the output of busybox', async ({ page }) => {
  const sheet = await openService(page, PROJECT, 'busybox')
  await sheet.getByRole('tab', { name: 'Logs' }).click()
  await expect(sheet.getByText(/e2e heartbeat \d+/).first()).toBeVisible()
})
