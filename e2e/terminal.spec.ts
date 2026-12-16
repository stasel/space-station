import { expect, type Locator, type Page, test } from '@playwright/test'
import { DEPLOY_TIMEOUT, RUN } from './fixtures.ts'
import {
  call,
  expectOnline,
  openProject,
  openService,
  serviceCard,
  serviceSheet,
  withSignedInPage,
} from './helpers.ts'

// The service sheet's Terminal tab (features/service-terminal.tsx, the server's http/terminal.ts): a shell in a
// running busybox of a project of its own, as the container's user (1000) and as root; its output kept across a look
// at another tab; Escape for the shell rather than the sheet; the key back to the tabs; and the card menu's Terminal
// item. That a shell ends with its socket is the Docker tests' (apps/server/test/docker/terminal.test.ts).

const PROJECT = { name: `Terminal ${RUN}`, slug: `terminal-${RUN}` } as const
const made = { project: '' }

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    made.project = (await call<{ id: string }>(page, 'projects.create', PROJECT)).id
    const { id } = await call<{ id: string }>(page, 'services.create', {
      projectId: made.project,
      name: 'box',
      source: { type: 'image', image: 'busybox:1.37' },
    })
    // busybox's own command is a shell that exits at once; a user of its own, so root is a choice
    await call(page, 'services.update', {
      id,
      change: { section: 'deploy', value: { command: ['sleep', '1d'], user: '1000' } },
    })
    await call(page, 'changes.deploy', { projectId: made.project })
  })
})

test.afterAll(async ({ browser }) => {
  if (!made.project) return
  await withSignedInPage(browser, async (page) => {
    // a deployment still running refuses the delete: try until it is done
    await expect(async () => {
      await call(page, 'projects.delete', { id: made.project, deleteServices: true, confirm: PROJECT.slug })
    }).toPass({ timeout: DEPLOY_TIMEOUT })
  })
})

/** The terminal's screen: xterm.js draws its rows as text. */
const screen = (sheet: Locator) => sheet.locator('[data-terminal] .xterm-rows')

/** Opens box's sheet on the Terminal tab, once the shell is ready as `user`. */
async function openTerminal(page: Page, user = '1000'): Promise<Locator> {
  await openProject(page, PROJECT)
  await expectOnline(page, 'box')
  const sheet = await openService(page, PROJECT, 'box')
  await sheet.getByRole('tab', { name: 'Terminal' }).click()
  await expect(sheet.getByText(`User ${user}`, { exact: true })).toBeVisible()
  return sheet
}

/** Types a command into the terminal and runs it. */
async function run(page: Page, sheet: Locator, command: string): Promise<void> {
  await sheet.locator('[data-terminal]').click()
  await page.keyboard.type(command)
  await page.keyboard.press('Enter')
}

test("opens a shell as the container's user and runs a command", async ({ page }) => {
  const sheet = await openTerminal(page)
  // the typed line has the arithmetic, only the output has its answer
  await run(page, sheet, 'echo "uid=$(id -u),answer=$((6*7))"')
  await expect(screen(sheet)).toContainText('uid=1000,answer=42')
  await test.info().attach('terminal', { body: await sheet.screenshot(), contentType: 'image/png' })
})

test('keeps Escape for the shell and its output across a look at another tab; a key leads back', async ({
  page,
}) => {
  const sheet = await openTerminal(page)
  await run(page, sheet, 'echo "kept-$((40+2))"')
  await expect(screen(sheet)).toContainText('kept-42')
  await page.keyboard.press('Escape')
  await expect(sheet).toBeVisible()

  await sheet.getByRole('tab', { name: 'Logs' }).click()
  await expect(sheet.getByRole('tab', { name: 'Logs', selected: true })).toBeVisible()
  await sheet.getByRole('tab', { name: 'Terminal' }).click()
  await expect(screen(sheet)).toContainText('kept-42')

  // Tab belongs to the shell too: this key takes the focus back to the tabs
  await sheet.locator('[data-terminal]').click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Control+Shift+M' : 'Control+M')
  await expect(sheet.getByRole('tab', { name: 'Terminal' })).toBeFocused()
})

test('opens as root on request, and back as the container’s user', async ({ page }) => {
  const sheet = await openTerminal(page)
  await sheet.getByRole('button', { name: 'Open as root' }).click()
  await expect(sheet.getByText('User root', { exact: true })).toBeVisible()
  await run(page, sheet, 'echo "uid=$(id -u),"')
  await expect(screen(sheet)).toContainText('uid=0,')

  await sheet.getByRole('button', { name: 'Open as the container’s user' }).click()
  await expect(sheet.getByText('User 1000', { exact: true })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Open as root' })).toBeVisible()
})

test("the card menu's Terminal item opens the tab", async ({ page }) => {
  await openProject(page, PROJECT)
  await serviceCard(page, 'box').click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'box actions' })
  await menu.getByRole('menuitem', { name: 'Terminal', exact: true }).click()
  await expect(page).toHaveURL(/[?&]tab=terminal\b/)
  const sheet = serviceSheet(page, 'box')
  await expect(sheet.getByRole('tab', { name: 'Terminal', selected: true })).toBeVisible()
  await expect(sheet.getByText('User 1000', { exact: true })).toBeVisible()
})
