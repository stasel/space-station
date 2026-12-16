import { rmSync, writeFileSync } from 'node:fs'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { DEPLOY_TIMEOUT, type FakeRegistry, REGISTRY_FILE, RUN } from './fixtures.ts'
import {
  call,
  deploymentRow,
  expectOnline,
  openProject,
  openService,
  serviceCard,
  withSignedInPage,
} from './helpers.ts'

// Image updates (engine/updates.ts): the e2e panel's Docker Hub answers from REGISTRY_FILE (e2e/server.ts), so this
// spec says when the tag `1.37` names a newer image (1.37.1) and that 1.38 is out beyond it. Update is a real deploy:
// Docker pulls busybox:1.37 itself, and the check after it finds the service up to date.

const PROJECT = { name: `Updates ${RUN}`, slug: `updates-${RUN}` } as const
const NEWER = `sha256:${'e'.repeat(64)}`
const TAGS = { 'library/busybox': ['1.36', '1.36.1', '1.37', '1.37.0', '1.37.1', '1.38', '1.38.0', 'latest'] }
const made = { project: '' }

function registry(digests: FakeRegistry['digests']): void {
  writeFileSync(REGISTRY_FILE, JSON.stringify({ digests, tags: TAGS } satisfies FakeRegistry))
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    made.project = (await call<{ id: string }>(page, 'projects.create', PROJECT)).id
    const { id } = await call<{ id: string }>(page, 'services.create', {
      projectId: made.project,
      name: 'box',
      source: { type: 'image', image: 'busybox:1.37' },
    })
    // busybox's own command is a shell that exits at once
    await call(page, 'services.update', {
      id,
      change: { section: 'deploy', value: { command: ['sleep', '1d'] } },
    })
    await call(page, 'changes.deploy', { projectId: made.project })
  })
})

test.afterAll(async ({ browser }) => {
  rmSync(REGISTRY_FILE, { force: true })
  if (!made.project) return
  await withSignedInPage(browser, async (page) => {
    // a test that failed may leave a deployment running, and the delete refuses a busy service: try until it is done
    await expect(async () => {
      await call(page, 'projects.delete', { id: made.project, deleteServices: true, confirm: PROJECT.slug })
    }).toPass({ timeout: DEPLOY_TIMEOUT })
  })
})

/** An arrow's colour, and the accent colour (`--primary`) it has for an update within the tag. */
function colours(arrow: Locator): Promise<{ arrow: string; accent: string }> {
  return arrow.evaluate((el) => {
    const view = el.ownerDocument.defaultView
    // the variable reads as it is written; a colour that uses it reads as the arrow's does
    const probe = el.ownerDocument.createElement('span')
    probe.style.color = 'var(--primary)'
    el.append(probe)
    const accent = view?.getComputedStyle(probe).color ?? ''
    probe.remove()
    return { arrow: view?.getComputedStyle(el).color ?? '', accent }
  })
}

/** The project's card on the Projects page; the sidebar's link has its name too, not its slug. */
function projectCard(page: Page) {
  return page.getByRole('link').filter({ hasText: PROJECT.slug })
}

async function openBox(page: Page) {
  const sheet = await openService(page, PROJECT, 'box')
  await sheet.getByRole('tab', { name: 'General' }).click()
  return { sheet, updates: sheet.getByRole('region', { name: 'Updates' }) }
}

test('a check finds the newer image the tag names: an arrow of each colour on the card and the sheet', async ({
  page,
}) => {
  registry({ 'library/busybox:1.37': NEWER, 'library/busybox:1.37.1': NEWER })
  // the first deployment, which beforeAll started, is what a check compares with
  await openProject(page, PROJECT)
  await expectOnline(page, 'box')
  const { sheet, updates } = await openBox(page)
  await expect(updates).toContainText('Not checked yet')
  await updates.getByRole('button', { name: 'Check now' }).click()
  // a label for each, one below the other, its arrow in its own colour beside plain text
  const labels = updates.getByRole('listitem')
  await expect(labels).toHaveText(['Update available: 1.37.1', '1.38 is out: change the tag to move to it'])
  const first = await labels.nth(0).boundingBox()
  const second = await labels.nth(1).boundingBox()
  expect(first && second && second.y >= first.y + first.height).toBe(true)
  await expect(updates.getByRole('button', { name: 'Update', exact: true })).toBeEnabled()
  const available = await colours(labels.nth(0).locator('[data-tone="available"]'))
  expect(available.arrow).toBe(available.accent)
  const newer = await colours(labels.nth(1).locator('[data-tone="newer"]'))
  expect(newer.arrow).not.toBe(newer.accent)
  // the sheet's header has both arrows, whatever tab is open
  await sheet.getByRole('tab', { name: 'Logs' }).click()
  await expect(sheet.locator('[data-update="available"]')).toHaveText('Update available: 1.37.1')
  await expect(sheet.locator('[data-update="newer"]')).toHaveText('1.38 is out: change the tag to move to it')

  await page.keyboard.press('Escape')
  const card = serviceCard(page, 'box')
  await expect(card.locator('[data-update="available"]')).toHaveText('Update available: 1.37.1')
  await expect(card.locator('[data-update="newer"]')).toHaveText('1.38 is out: change the tag to move to it')
  // the card's menu has it too, next to the redeploy
  await serviceCard(page, 'box').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: /^Update to 1\.37\.1/ })).toBeVisible()
  await page.keyboard.press('Escape')

  // and the project's card on the Projects page counts it
  await page.goto('/projects')
  await expect(projectCard(page)).toContainText('1 update')
})

test('Update deploys it, after which only the version beyond the tag shows', async ({ page }) => {
  // from now on the registry names what the update's pull brings
  registry({ 'library/busybox:1.37': 'local:1.37', 'library/busybox:1.37.1': 'local:1.37' })
  const { sheet, updates } = await openBox(page)
  await updates.getByRole('button', { name: 'Update', exact: true }).click()

  // Update opens the new deployment, as a redeploy does
  await expect(sheet.getByRole('tab', { name: 'Deployments', selected: true })).toBeVisible()
  await sheet.getByRole('button', { name: 'All deployments' }).click()
  const update = deploymentRow(sheet, 2)
  await expect(update).toContainText('Update')
  await expect(update).toContainText('Active', { timeout: DEPLOY_TIMEOUT })

  // the check that follows a deploy: up to date, and named
  await sheet.getByRole('tab', { name: 'General' }).click()
  await expect(updates).toContainText('Up to date')
  await expect(updates).toContainText('Runs 1.37.1')
  await expect(updates.getByRole('button', { name: 'Update', exact: true })).toHaveCount(0)
  await expect(updates.getByRole('listitem')).toHaveText(['1.38 is out: change the tag to move to it'])
  await expect(sheet.locator('[data-update="available"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  const card = serviceCard(page, 'box')
  await expect(card.locator('[data-update="available"]')).toHaveCount(0)
  await expect(card.locator('[data-update="newer"]')).toHaveText('1.38 is out: change the tag to move to it')

  await page.goto('/projects')
  await expect(projectCard(page)).not.toContainText('1 update')
})

test('the switch turns automatic updates on and off', async ({ page }) => {
  const { updates } = await openBox(page)
  const auto = updates.getByRole('switch', { name: 'Update automatically' })
  await expect(auto).not.toBeChecked()
  // the e2e panel schedules nothing, and says so
  await expect(auto).toHaveAccessibleDescription('This start runs no automatic updates')
  await auto.click()
  await expect(auto).toBeChecked()
  await page.reload()
  await expect(auto).toBeChecked()
  await auto.click()
  await expect(auto).not.toBeChecked()
})

test('Settings sets how often the checks run', async ({ page }) => {
  await page.goto('/settings')
  const interval = page.getByRole('combobox', { name: 'Check for updates' })
  await expect(interval).toHaveText('Every 6 hours')
  await expect(page.getByText(/This start checks only when asked\./)).toBeVisible()
  await interval.click()
  await page.getByRole('option', { name: 'Every 12 hours' }).click()
  await expect(interval).toHaveText('Every 12 hours')
  await page.reload()
  await expect(interval).toHaveText('Every 12 hours')
  // back to the default, for the specs after this one
  await interval.click()
  await page.getByRole('option', { name: 'Every 6 hours' }).click()
  await expect(interval).toHaveText('Every 6 hours')
})
