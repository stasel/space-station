import { expect, test } from '@playwright/test'
import { DEPLOY_TIMEOUT, PROJECT } from './fixtures.ts'
import { deploymentRow, deployReviewed, openReview, openService } from './helpers.ts'

// continues with the project of deploy.spec.ts, where nginx runs deployment #1 with GREETING=hello
test.describe.configure({ mode: 'serial' })

test('editing a variable and deploying adds a deployment', async ({ page }) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  await sheet.getByRole('tab', { name: 'Environment' }).click()
  const row = sheet.getByRole('row').filter({ hasText: 'GREETING' })
  await row.getByRole('button', { name: 'Edit GREETING', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit GREETING' })
  await dialog.getByLabel('Value', { exact: true }).fill('bonjour')
  await dialog.getByRole('button', { name: 'Stage change' }).click()
  await expect(dialog).toBeHidden()
  await expect(row).toContainText('bonjour')
  // the tab that holds the staged change says so
  const environment = sheet.getByRole('tab', { name: 'Environment' })
  await expect(environment).toHaveAccessibleName('Environment, staged changes')

  const review = await openReview(sheet.getByRole('button', { name: 'Review & deploy' }))
  await expect(review).toContainText('GREETING')
  await expect(review).toContainText('bonjour')
  await deployReviewed(review, 'Deploy 1 change')

  await sheet.getByRole('tab', { name: 'Deployments' }).click()
  await expect(deploymentRow(sheet, 2)).toContainText('Active', { timeout: DEPLOY_TIMEOUT })
  await expect(deploymentRow(sheet, 1)).toContainText('Superseded')
  // deployed: nothing is staged any more
  await expect(environment).toHaveAccessibleName('Environment')
})

test('rolling back to the previous deployment makes it active again', async ({ page }) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  await sheet.getByRole('tab', { name: 'Deployments' }).click()
  await deploymentRow(sheet, 1).getByText('#1', { exact: true }).click()
  await expect(sheet.getByRole('button', { name: 'Roll back to this' })).toBeVisible()
  // links to a deployment made when Deployments was the default tab carry no tab: they still show the deployment
  const link = new URL(page.url())
  expect(link.searchParams.get('tab')).toBe('deployments')
  link.searchParams.delete('tab')
  await page.goto(link.toString())
  await expect(sheet.getByRole('tab', { name: 'Deployments', selected: true })).toBeVisible()
  await sheet.getByRole('button', { name: 'Roll back to this' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Roll back to deployment #1?' })
  await confirm.getByRole('button', { name: 'Roll back' }).click()
  await expect(confirm).toBeHidden()

  // a rollback is a new deployment that runs #1's image and settings
  const rollback = deploymentRow(sheet, 3)
  await expect(rollback).toContainText('Rollback')
  await expect(rollback).toContainText('Active', { timeout: DEPLOY_TIMEOUT })
  await expect(deploymentRow(sheet, 2)).toContainText('Superseded')

  // and #1's settings are the service's settings again
  await sheet.getByRole('tab', { name: 'Environment' }).click()
  await expect(sheet.getByRole('row').filter({ hasText: 'GREETING' })).toContainText('hello')
})
