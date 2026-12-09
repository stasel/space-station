import { expect, test } from '@playwright/test'
import { DEPLOY_TIMEOUT, PROJECT } from './fixtures.ts'
import { deployReviewed, openReview, openService, serviceCard } from './helpers.ts'

// continues with the project of deploy.spec.ts and rollback.spec.ts; busybox and its volume stay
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
