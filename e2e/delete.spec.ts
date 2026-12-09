import { expect, test } from '@playwright/test'
import { DATA_VOLUME, DEPLOY_TIMEOUT, PROJECT } from './fixtures.ts'
import {
  deployReviewed,
  expectOnline,
  openReview,
  openService,
  serviceCard,
  stageImageService,
} from './helpers.ts'

// continues with the project of deploy.spec.ts and rollback.spec.ts; busybox and its volume stay
test.describe.configure({ mode: 'serial' })

test('a staged deletion removes the service once deployed', async ({ page }) => {
  // the sheet opens on General, which ends with the Danger zone
  const sheet = await openService(page, PROJECT, 'nginx')
  await expect(sheet.getByRole('tab', { name: 'General', selected: true })).toBeVisible()
  await sheet.getByRole('button', { name: 'Delete…' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Delete nginx?' })
  await confirm.getByLabel('Type nginx to confirm').fill('nginx')
  await confirm.getByRole('button', { name: 'Stage deletion' }).click()
  await expect(confirm).toBeHidden()
  await expect(sheet.getByText('Deletion staged', { exact: true })).toBeVisible()
  // General, whose Danger zone takes the deletion back, is marked as holding a staged change
  await expect(sheet.getByRole('tab', { name: 'General' })).toHaveAccessibleName('General, staged changes')

  // nothing is removed until the deletion is deployed
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(serviceCard(page, 'nginx')).toContainText('Delete staged')
  await expect(serviceCard(page, 'nginx')).toContainText('Online')

  const review = await openReview(page.getByRole('button', { name: 'Review & deploy' }))
  await expect(review).toContainText('Delete service (volumes are kept)')
  await deployReviewed(review, 'Deploy 1 change')

  await expect(serviceCard(page, 'nginx')).toHaveCount(0, { timeout: DEPLOY_TIMEOUT })
  await expect(serviceCard(page, 'busybox')).toContainText('Online')
})

// Volumes are the server's: a delete with volumes keeps one that another service still mounts, and says so. A new
// nginx (the first one is gone) mounts busybox's volume, then goes with its volumes ticked.
test('a deletion with volumes keeps a volume another service mounts, and says which and why', async ({
  page,
}) => {
  const sheet = await stageImageService(page, PROJECT, 'nginx:alpine', 'nginx', async (dialog) => {
    await dialog.getByRole('button', { name: 'Volume', exact: true }).click()
    await dialog.getByLabel('Volume name').fill(DATA_VOLUME.name)
    await dialog.getByLabel('Path in the container').fill('/data')
    await expect(
      dialog.getByText('Already used by busybox: both read and write the same files'),
    ).toBeVisible()
  })
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  let review = await openReview(page.getByRole('button', { name: 'Review & deploy' }))
  await expect(review).toContainText(
    `Volume ${DATA_VOLUME.name} is also mounted by busybox: they read and write the same files`,
  )
  await deployReviewed(review, 'Deploy 1 change')
  await expectOnline(page, 'nginx')

  const deleting = await openService(page, PROJECT, 'nginx')
  await deleting.getByRole('button', { name: 'Delete…' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Delete nginx?' })
  // the volumes by the name its mount gives them, and what deleting them means
  const volumes = confirm.locator('label').filter({ hasText: 'Also delete its volumes' })
  await expect(volumes).toContainText(DATA_VOLUME.name)
  await expect(volumes).toContainText('Their folders are deleted')
  await expect(volumes).toContainText('A volume another service mounts, of this project or another, is kept.')
  await volumes.getByRole('checkbox').check()
  await confirm.getByLabel('Type nginx to confirm').fill('nginx')
  await confirm.getByRole('button', { name: 'Stage deletion' }).click()
  await expect(confirm).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(deleting).toBeHidden()

  review = await openReview(page.getByRole('button', { name: 'Review & deploy' }))
  await expect(review).toContainText('Delete service and its volumes')
  await expect(review).toContainText('except any that another service still mounts')
  await deployReviewed(review, 'Deploy 1 change')
  await expect(
    page.getByText(`Deleted nginx and kept its volume ${DATA_VOLUME.name} (used by ${PROJECT.slug}/busybox)`),
  ).toBeVisible({ timeout: DEPLOY_TIMEOUT })
  await expect(serviceCard(page, 'nginx')).toHaveCount(0, { timeout: DEPLOY_TIMEOUT })
  await expect(serviceCard(page, 'busybox')).toContainText('Online')

  // still there for busybox, with its files
  await page.goto('/volumes')
  const row = page.getByRole('row').filter({ has: page.getByText(DATA_VOLUME.name, { exact: true }) })
  await expect(row).toContainText(`${PROJECT.slug}/busybox`)
  await expect(row).not.toContainText(`${PROJECT.slug}/nginx`)
})
