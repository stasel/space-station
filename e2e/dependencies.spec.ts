import { expect, type Locator, type Page, test } from '@playwright/test'
import { CONTAINER_TIMEOUT, DEPLOY_TIMEOUT, RUN } from './fixtures.ts'
import { call, expectOnline, openProject, openService, serviceCard, withSignedInPage } from './helpers.ts'

// Depends on (features/depends-on-picker.tsx, the Start and Stop dialogs in features/service-actions.tsx): web is made
// to depend on db in its General tab, which stages it and draws a dashed arrow that turns solid once deployed; Stop on
// db asks first, naming web, and stops both; Start on web asks first, naming db, and starts both. A project of its own
// with two busybox services, removed again. The order and the health waits are the Docker tests'
// (apps/server/test/docker/dependencies.test.ts).

const PROJECT = { name: `Deps ${RUN}`, slug: `deps-${RUN}` } as const
const made = { project: '', db: '', web: '' }

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    made.project = (await call<{ id: string }>(page, 'projects.create', PROJECT)).id
    for (const name of ['db', 'web'] as const) {
      const { id } = await call<{ id: string }>(page, 'services.create', {
        projectId: made.project,
        name,
        source: { type: 'image', image: 'busybox:1.37' },
      })
      // busybox's own command exits at once; a shell that stops at once on SIGTERM, healthy after a second
      await call(page, 'services.update', {
        id,
        change: {
          section: 'deploy',
          value: {
            command: ['sh', '-c', 'trap "exit 0" TERM; while true; do sleep 1; done'],
            healthcheck: { type: 'uptime', seconds: 1 },
            watchSeconds: 0,
          },
        },
      })
      made[name] = id
    }
    await call(page, 'changes.deploy', { projectId: made.project })
  })
})

test.afterAll(async ({ browser }) => {
  if (!made.project) return
  await withSignedInPage(browser, async (page) => {
    await expect(async () => {
      await call(page, 'projects.delete', { id: made.project, deleteServices: true, confirm: PROJECT.slug })
    }).toPass({ timeout: DEPLOY_TIMEOUT })
  })
})

/** The sheet's controls, in its header. */
const controls = (sheet: Locator) => sheet.getByRole('group', { name: 'Controls' })

async function closeSheet(sheet: Locator) {
  await sheet.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(sheet).toBeHidden()
}

/** The canvas's one arrow, by its title. */
const arrow = (page: Page) => page.locator('.react-flow__edge')

test('stages a dependency from the General tab, drawn dashed, then solid once deployed', async ({ page }) => {
  await openProject(page, PROJECT)
  await expectOnline(page, 'db')
  await expectOnline(page, 'web')
  const sheet = await openService(page, PROJECT, 'web')
  const card = sheet.locator('section').filter({ has: page.getByRole('heading', { name: 'Depends on' }) })
  await expect(card).toContainText('This service depends on no other service')
  await card.getByRole('button', { name: 'Add service' }).click()
  const db = page.getByRole('option', { name: /^db/ })
  await db.click()
  await page.keyboard.press('Escape')
  // one line per service, under the section's heading, which is the only title
  await expect(card.getByRole('list', { name: 'Depends on' }).getByRole('listitem')).toHaveText(['db'])
  await expect(card.getByText('Depends on', { exact: true })).toHaveCount(1)
  await card.getByRole('button', { name: 'Stage changes' }).click()
  await expect(card).toContainText('Staged')
  await closeSheet(sheet)

  await expect(arrow(page)).toHaveCount(1)
  await expect(arrow(page).locator('title')).toHaveText('web depends on db (staged)')
  await expect(arrow(page).locator('.react-flow__edge-path')).toHaveCSS('stroke-dasharray', /6/)

  // db's General tab says which services need it
  const dbSheet = await openService(page, PROJECT, 'db')
  await expect(dbSheet.getByText('Needed by web')).toBeVisible()
  await closeSheet(dbSheet)

  await call(page, 'changes.deploy', { projectId: made.project })
  await expect(arrow(page).locator('title')).toHaveText('web depends on db', { timeout: DEPLOY_TIMEOUT })
  await expect(arrow(page).locator('.react-flow__edge-path')).not.toHaveCSS('stroke-dasharray', /6/)
})

test('Stop on db asks first and stops web too; Start on web asks first and starts db too', async ({
  page,
}) => {
  await openProject(page, PROJECT)
  await expect(serviceCard(page, 'web')).toContainText('Online', { timeout: DEPLOY_TIMEOUT })
  const db = await openService(page, PROJECT, 'db')
  const stop = controls(db).getByRole('button', { name: 'Stop', exact: true })
  await expect(stop).toHaveAccessibleDescription(/The services that depend on it stop first\.$/)
  await stop.click()
  let dialog = page.getByRole('alertdialog', { name: 'Stop db?' })
  await expect(dialog).toContainText('This service depends on db and stops first:')
  await expect(dialog.getByRole('listitem')).toHaveText(['web'])
  await dialog.getByRole('button', { name: 'Stop 2 services' }).click()
  await expect(dialog).toBeHidden()
  await closeSheet(db)
  await expect(serviceCard(page, 'db')).toContainText('Stopped', { timeout: CONTAINER_TIMEOUT })
  await expect(serviceCard(page, 'web')).toContainText('Stopped', { timeout: CONTAINER_TIMEOUT })

  const web = await openService(page, PROJECT, 'web')
  await controls(web).getByRole('button', { name: 'Start', exact: true }).click()
  dialog = page.getByRole('alertdialog', { name: 'Start web?' })
  await expect(dialog).toContainText('web depends on this service, which is stopped and starts first:')
  await expect(dialog.getByRole('listitem')).toHaveText(['db'])
  await dialog.getByRole('button', { name: 'Start 2 services' }).click()
  await expect(dialog).toBeHidden()
  await closeSheet(web)
  await expect(serviceCard(page, 'db')).toContainText('Online', { timeout: CONTAINER_TIMEOUT })
  await expect(serviceCard(page, 'web')).toContainText('Online', { timeout: CONTAINER_TIMEOUT })
})
