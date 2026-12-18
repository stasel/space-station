import { expect, type Locator, type Page, type Route, test } from '@playwright/test'
import { CONTAINER_TIMEOUT, DATA_VOLUME, DEPLOY_TIMEOUT, PROJECT, RUN } from './fixtures.ts'
import { call, openProject, query, serviceCard, serviceSheet, stubQuery } from './helpers.ts'

// The context menus of the project page (features/service-card-menu.tsx, features/project-canvas-menu.tsx): a service
// card's, by a right click and by the keyboard (Shift+F10, the context-menu key; not on the card's link, which keeps
// the browser's menu), which opens the sheet's tabs, runs its controls (the card shows one while it runs, and the
// others wait, the sheet's and its drift banner's too), copies the private hostname (with the async clipboard and
// without it, as over http:// on a LAN address), opens the service's addresses, stages a copy (Duplicate…, which a
// staged copy's General tab offers too), in this project or another one, and asks before discarding or deleting, as
// the sheet does; an item that cannot run says why, in full. A click that closes a menu does nothing else. The
// canvas's, on empty space: a new service from either source, the project's settings. Where the focus goes after
// each, a removed card's included.
// Pull and redeploy is not run: it pulls busybox from its registry again, and its rule is the sheet's (unit tests,
// service-card.test.ts). Continues with the project of deploy.spec.ts and its busybox, which it leaves running with
// nothing staged, also when a test fails (delete.spec.ts expects that).

test.describe.configure({ mode: 'serial' })
// Copy private hostname writes the clipboard, which the test reads back
test.use({ permissions: ['clipboard-read', 'clipboard-write'] })

type ProjectView = {
  id: string
  services: { id: string; slug: string; privateDomain: string; urls: string[] }[]
}

async function busybox(page: Page) {
  const project = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug })
  const s = project.services.find((x) => x.slug === 'busybox')
  if (!s) throw new Error(`busybox is not in ${PROJECT.slug}`)
  return s
}

/** A service card's menu, named after the service. */
const cardMenu = (page: Page, name: string) => page.getByRole('menu', { name: `${name} actions` })
/** The canvas's menu, named after the project. */
const canvasMenu = (page: Page) => page.getByRole('menu', { name: `${PROJECT.name} actions` })
const item = (menu: Locator, name: string) => menu.getByRole('menuitem', { name, exact: true })

/** A toast, by its text. */
const toast = (page: Page, text: string | RegExp) =>
  page
    .getByRole('region', { name: /^Notifications/ })
    .getByRole('listitem')
    .filter({ hasText: text })

/** Closes the service sheet by its Close button, as a mouse user does. */
async function closeSheet(sheet: Locator) {
  await sheet.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(sheet).toBeHidden()
}

/** Right-clicks a card and returns its menu. */
async function openCardMenu(page: Page, name: string): Promise<Locator> {
  await serviceCard(page, name).click({ button: 'right' })
  const menu = cardMenu(page, name)
  await expect(menu).toBeVisible()
  return menu
}

/** Right-clicks the canvas's empty space (its top left corner, left of the page's content) and returns its menu. */
async function openCanvasMenu(page: Page): Promise<Locator> {
  await page.getByTestId('project-canvas').click({ button: 'right', position: { x: 12, y: 12 } })
  const menu = canvasMenu(page)
  await expect(menu).toBeVisible()
  return menu
}

/**
 * Notes, for each contextmenu event from now on, whether the page took it for a menu of its own (prevented) or left
 * it to the browser. Headless Chrome shows no menu of its own, so this is how a test sees which one a right click got.
 */
async function watchMenuEvents(page: Page): Promise<() => Promise<boolean | undefined>> {
  await page.evaluate(() => {
    // the page's window (the specs have Node's types, not the DOM's)
    const w = globalThis as unknown as Probe
    w.menuEvents = []
    // read once every handler has run
    w.addEventListener('contextmenu', (e) => setTimeout(() => w.menuEvents.push(e.defaultPrevented)), true)
  })
  return () => page.evaluate(() => (globalThis as unknown as Probe).menuEvents.at(-1))
}

/**
 * Adds a drift to the server's answers to services.get in this page, so the service sheet shows its drift banner,
 * which otherwise only a container changed behind Space station brings (ui-coverage.spec.ts changes one with docker).
 * The rest of each answer stays the server's. Returns what takes it away again.
 */
async function answerWithDrift(page: Page, drift: { items: { field: string; message: string }[] }) {
  const pattern = /\/api\/trpc\/[^?]*\bservices\.get\b/
  const handler = async (route: Route) => {
    const url = new URL(route.request().url())
    const paths = decodeURIComponent(url.pathname.replace('/api/trpc/', '')).split(',')
    const batched = url.searchParams.has('batch')
    const response = await route.fetch()
    const json = await response.json()
    const results = (batched ? json : [json]) as { result?: { data: Record<string, unknown> } }[]
    for (const [i, path] of paths.entries()) {
      const data = results[i]?.result?.data
      if (path === 'services.get' && data)
        data.drift = { deploymentId: 'e2e', checkedAt: Date.now(), ...drift }
    }
    await route.fulfill({ response, json: batched ? results : results[0] })
  }
  await page.route(pattern, handler)
  return () => page.unroute(pattern, handler)
}

/** What watchMenuEvents uses of the page's window. */
interface Probe {
  menuEvents: boolean[]
  addEventListener(
    type: 'contextmenu',
    listener: (e: { defaultPrevented: boolean }) => void,
    capture: boolean,
  ): void
}

test.beforeEach(async ({ page }) => {
  // a deploy still watching its container holds the service, and Stop would wait for it: start from a settled one
  await page.goto('/projects')
  const { id } = await busybox(page)
  await expect
    .poll(
      async () =>
        (await query<{ latestDeployment: { status: string } }>(page, 'services.get', { id })).latestDeployment
          .status,
      { timeout: DEPLOY_TIMEOUT },
    )
    .toBe('active')
})

test("a card's menu opens the sheet's tabs, and the focus goes back to the card", async ({ page }) => {
  await openProject(page, PROJECT)
  const card = serviceCard(page, 'busybox')
  await expect(card).toContainText('Online')

  let menu = await openCardMenu(page, 'busybox')
  // only one menu: the canvas's stays closed under a card
  await expect(page.getByRole('menu')).toHaveCount(1)
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Open',
    'Logs',
    'Terminal',
    'Deployments',
    'Stop',
    'Restart',
    'Pull and redeploy',
    'Copy private hostname',
    'Duplicate…',
    'Delete…',
  ])
  await item(menu, 'Logs').click()
  await expect(menu).toBeHidden()
  const sheet = serviceSheet(page, 'busybox')
  await expect(sheet.getByRole('tab', { name: 'Logs', selected: true })).toBeVisible()
  await expect(page).toHaveURL(/[?&]tab=logs\b/)
  await expect(sheet.getByText(/e2e heartbeat \d+/).first()).toBeVisible()
  await closeSheet(sheet)
  await expect(card).toBeFocused()

  menu = await openCardMenu(page, 'busybox')
  await item(menu, 'Deployments').click()
  await expect(sheet.getByRole('tab', { name: 'Deployments', selected: true })).toBeVisible()
  await closeSheet(sheet)

  menu = await openCardMenu(page, 'busybox')
  await item(menu, 'Open').click()
  await expect(sheet.getByRole('tab', { name: 'General', selected: true })).toBeVisible()
  await closeSheet(sheet)
  await expect(card).toBeFocused()

  // the sheet of a service already loaded starts on its open tab, not on the header's Copy private hostname button,
  // whose tooltip would open on that focus and take the first Escape
  await card.click()
  await expect(sheet.getByRole('tab', { name: 'General', selected: true })).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(card).toBeFocused()
})

test("a click that closes a card's menu does nothing else", async ({ page }) => {
  await openProject(page, PROJECT)
  const card = serviceCard(page, 'busybox')
  const box = await card.boundingBox()
  if (!box) throw new Error('the busybox card is not on screen')
  // opened at the card's middle
  const menu = await openCardMenu(page, 'busybox')
  // on the card, away from the menu (the mouse, as the card takes no pointer events while the menu is open)
  await page.mouse.click(box.x + 12, box.y + 12)
  await expect(menu).toBeHidden()
  // the focus is back on the card once the menu has gone, by when the click would have opened the sheet
  await expect(card).toBeFocused()
  await expect(serviceSheet(page, 'busybox')).toHaveCount(0)
  await expect(page).not.toHaveURL(/[?&]service=/)
})

test("Shift+F10 and the context-menu key open a focused card's menu on its first item", async ({ page }) => {
  await openProject(page, PROJECT)
  const card = serviceCard(page, 'busybox')
  const menu = cardMenu(page, 'busybox')
  await card.focus()
  await page.keyboard.press('Shift+F10')
  await expect(menu).toBeVisible()
  await expect(item(menu, 'Open')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(item(menu, 'Logs')).toBeFocused()
  // Escape closes it, back on the card
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(card).toBeFocused()

  const lastMenuEvent = await watchMenuEvents(page)
  await page.keyboard.press('ContextMenu')
  await expect(menu).toBeVisible()
  await expect(item(menu, 'Open')).toBeFocused()
  // Windows fires the key's own contextmenu event as it comes up, at the item that has the focus by then: no browser
  // menu over this one
  await item(menu, 'Open').dispatchEvent('contextmenu')
  await expect.poll(lastMenuEvent).toBe(true)
  await expect(menu).toBeVisible()
  // Deployments, by the keyboard: its tab opens, and closing the sheet gives the focus back to the card
  // one at a time: Radix moves the focus in a timeout after each key, so a second key read at once starts over
  await page.keyboard.press('ArrowDown')
  await expect(item(menu, 'Logs')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(item(menu, 'Terminal')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(item(menu, 'Deployments')).toBeFocused()
  await page.keyboard.press('Enter')
  const sheet = serviceSheet(page, 'busybox')
  await expect(sheet.getByRole('tab', { name: 'Deployments', selected: true })).toBeVisible()
  await closeSheet(sheet)
  await expect(card).toBeFocused()
})

test('Stop, Start and Restart from the menu act on the container, as the sheet does', async ({ page }) => {
  await openProject(page, PROJECT)
  const { id } = await busybox(page)
  const card = serviceCard(page, 'busybox')
  await expect(card).toContainText('Online')

  // the stop's answer is held back, to see it run: the card says so, and the menu's controls wait for it, and so do
  // the sheet's and its drift banner's, which send their own
  const stopCall = /\/api\/trpc\/services\.stop\b/
  const answer = Promise.withResolvers<void>()
  // the stop once it is let through, settled when the server has answered it: the cleanup below waits for that, as a
  // services.get sent before it would still read busybox as running
  let forwarded: Promise<void> | undefined
  await page.route(stopCall, (route) => {
    forwarded = answer.promise.then(async () => {
      const response = await route.fetch({ timeout: CONTAINER_TIMEOUT })
      await route.fulfill({ response })
    })
    return forwarded
  })
  const endDrift = await answerWithDrift(page, {
    items: [{ field: 'restart-policy', message: 'Restart policy is no; the deployment says unless-stopped' }],
  })
  try {
    let menu = await openCardMenu(page, 'busybox')
    await item(menu, 'Stop').click()
    await expect(menu).toBeHidden()
    await expect(card).toContainText('Stopping…')
    menu = await openCardMenu(page, 'busybox')
    for (const name of ['Stop', 'Restart', 'Pull and redeploy']) {
      await expect(item(menu, name)).toHaveAttribute('aria-disabled', 'true')
      await expect(item(menu, name)).toHaveAccessibleDescription('Stopping…')
    }
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    // the sheet's controls see the menu's stop: none sends another while it runs, and each says why, as the menu's do
    await card.click()
    const sheet = serviceSheet(page, 'busybox')
    const controls = sheet.getByRole('group', { name: 'Controls' })
    await expect(controls).toContainText('Stopping…')
    for (const button of [
      controls.getByRole('button', { name: /Stop$/ }),
      controls.getByRole('button', { name: 'Restart', exact: true }),
      controls.getByRole('button', { name: 'Pull and redeploy', exact: true }),
    ]) {
      await expect(button).toHaveAttribute('aria-disabled', 'true')
      await expect(button).toHaveAccessibleDescription(/Stopping…$/)
    }
    // and so does the drift banner's fix, above every tab
    const fix = sheet
      .getByRole('alert')
      .filter({ hasText: 'The running container differs from its deployment' })
      .getByRole('button', { name: 'Redeploy to fix' })
    await expect(fix).toHaveAttribute('aria-disabled', 'true')
    await expect(fix).toHaveAccessibleDescription('Stopping…')
    await closeSheet(sheet)
    await endDrift()
    await expect(card).toBeFocused()
    answer.resolve()
    await expect(toast(page, 'Stopped')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
    await expect(card).toContainText('Stopped')
    await expect(card).not.toContainText('Stopping…')
    await expect(card).toBeFocused()

    // stopped: Start in Stop's place; Restart still runs it, as on the sheet's General tab; the redeploy would start it
    menu = await openCardMenu(page, 'busybox')
    await expect(item(menu, 'Stop')).toHaveCount(0)
    await expect(item(menu, 'Restart')).not.toHaveAttribute('aria-disabled')
    await expect(item(menu, 'Pull and redeploy')).toHaveAccessibleDescription('Starts the service too')
    await item(menu, 'Start').click()
    await expect(toast(page, 'Started')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
    await expect(card).toContainText('Online')

    menu = await openCardMenu(page, 'busybox')
    await expect(item(menu, 'Pull and redeploy')).not.toHaveAttribute('aria-describedby')
    await item(menu, 'Restart').click()
    await expect(toast(page, 'Restarted')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
    await expect(card).toContainText('Online')
    await expect(card).toBeFocused()
  } finally {
    // whatever failed above, busybox runs again, as the specs after this one expect: a stop sent is let through and
    // answered first, so what is read here is what it left
    answer.resolve()
    await forwarded?.catch(() => {})
    await page.unroute(stopCall)
    await endDrift()
    const left = await query<{ desiredState: string }>(page, 'services.get', { id })
    if (left.desiredState === 'stopped') await call(page, 'services.start', { id })
  }
})

test('Copy private hostname writes it to the clipboard', async ({ page }) => {
  await openProject(page, PROJECT)
  const { privateDomain } = await busybox(page)
  const menu = await openCardMenu(page, 'busybox')
  await item(menu, 'Copy private hostname').click()
  await expect(toast(page, 'Copied')).toBeVisible()
  // in the page (the specs have Node's types, not the DOM's)
  const copied = await page.evaluate(() =>
    (
      globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }
    ).navigator.clipboard.readText(),
  )
  expect(copied).toBe(privateDomain)
  await expect(serviceCard(page, 'busybox')).toBeFocused()
})

test('Copy private hostname copies without the async clipboard too (http:// on a LAN address)', async ({
  page,
}) => {
  // Over http:// on a LAN address the page is no secure context, and the browser has no navigator.clipboard: the copy
  // goes through the copy command, with its helper inside the open menu. The clipboard itself stays readable to the
  // test, which first puts something else there (the test before copied the same name).
  await page.addInitScript(() => {
    // the page's window (the specs have Node's types, not the DOM's)
    const w = globalThis as unknown as { navigator: { clipboard?: unknown }; realClipboard?: unknown }
    w.realClipboard = w.navigator.clipboard
    Object.defineProperty(w.navigator, 'clipboard', { value: undefined, configurable: true })
  })
  await openProject(page, PROJECT)
  const missing = await page.evaluate(
    () => (globalThis as unknown as { navigator: { clipboard?: unknown } }).navigator.clipboard === undefined,
  )
  expect(missing).toBe(true)
  await page.evaluate(() =>
    (
      globalThis as unknown as { realClipboard: { writeText(text: string): Promise<void> } }
    ).realClipboard.writeText('nothing copied yet'),
  )
  const { privateDomain } = await busybox(page)
  const menu = await openCardMenu(page, 'busybox')
  await item(menu, 'Copy private hostname').click()
  await expect(toast(page, 'Copied')).toBeVisible()
  await expect(toast(page, 'Copy failed')).toHaveCount(0)
  const copied = await page.evaluate(() =>
    (globalThis as unknown as { realClipboard: { readText(): Promise<string> } }).realClipboard.readText(),
  )
  expect(copied).toBe(privateDomain)
  await expect(serviceCard(page, 'busybox')).toBeFocused()
})

test("Delete… opens the Danger zone's dialog, and Cancel gives the focus back to the card", async ({
  page,
}) => {
  await openProject(page, PROJECT)
  const card = serviceCard(page, 'busybox')
  const menu = await openCardMenu(page, 'busybox')
  await item(menu, 'Delete…').click()
  const confirm = page.getByRole('alertdialog', { name: 'Delete busybox?' })
  await expect(confirm).toBeVisible()
  // the same dialog: typed to confirm, and busybox's volume offered too
  await expect(confirm.getByLabel('Type busybox to confirm')).toBeFocused()
  await expect(confirm.locator('label').filter({ hasText: 'Also delete its volumes' })).toBeVisible()
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirm).toBeHidden()
  await expect(card).toBeFocused()
  await expect(card).not.toContainText('Delete staged')
})

test('a service never deployed: nothing to control, and Delete… removes it at once, the focus to the heading', async ({
  page,
}) => {
  // staged only, never deployed or pulled: nothing of it reaches Docker
  await page.goto('/projects')
  const project = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug })
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: project.id,
    name: 'menu-new',
    source: { type: 'image', image: 'busybox:1.37' },
  })
  try {
    await openProject(page, PROJECT)
    const card = serviceCard(page, 'menu-new')
    await expect(card).toContainText('New · staged')
    const menu = await openCardMenu(page, 'menu-new')
    const why = 'Not deployed yet: deploy the staged changes first'
    for (const name of ['Logs', 'Terminal', 'Start', 'Restart', 'Pull and redeploy']) {
      await expect(item(menu, name)).toHaveAttribute('aria-disabled', 'true')
      await expect(item(menu, name)).toHaveAccessibleDescription(why)
      // not printed: a mouse gets it on hover, a screen reader as the description
      await expect(item(menu, name)).toHaveAttribute('title', why)
    }
    await expect(menu.getByText(why)).toHaveCount(5)
    for (const reason of await menu.getByText(why).all()) await expect(reason).toHaveClass(/sr-only/)
    // dimmed as a whole, one line
    await expect(item(menu, 'Logs')).toHaveCSS('opacity', '0.5')
    // Delete… removes it, typed to confirm; Discard would too, without asking
    await expect(item(menu, 'Discard staged changes…')).toHaveCount(0)

    await item(menu, 'Delete…').click()
    const confirm = page.getByRole('alertdialog', { name: 'Delete menu-new?' })
    await expect(confirm).toContainText('it is removed right away')
    await confirm.getByLabel('Type menu-new to confirm').fill('menu-new')
    await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(toast(page, 'Service removed')).toBeVisible()
    await expect(card).toHaveCount(0)
    // the card went with the dialog it opened: the focus goes to the project's heading, not to <body>
    await expect(page.getByRole('heading', { level: 1, name: PROJECT.name })).toBeFocused()
  } finally {
    const left = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug })
    if (left.services.some((s) => s.id === id)) await call(page, 'services.discard', { id })
  }
})

test('an item that cannot run says why; Keep service takes back a staged deletion', async ({ page }) => {
  await openProject(page, PROJECT)
  const { id } = await busybox(page)
  const card = serviceCard(page, 'busybox')
  try {
    await call(page, 'services.stageDelete', { id, withVolumes: false, confirm: 'busybox' })
    await expect(card).toContainText('Delete staged')
    const menu = await openCardMenu(page, 'busybox')
    const redeploy = item(menu, 'Pull and redeploy')
    await expect(redeploy).toHaveAttribute('aria-disabled', 'true')
    await expect(redeploy).toHaveAccessibleDescription('Deletion staged: keep the service first')
    await expect(item(menu, 'Delete…')).toHaveCount(0)
    // the keyboard reaches it, so a screen reader says why; choosing it does nothing and the menu stays
    await redeploy.focus()
    await page.keyboard.press('Enter')
    await expect(menu).toBeVisible()
    await expect(redeploy).toBeFocused()

    await item(menu, 'Keep service').click()
    await expect(toast(page, 'Deletion no longer staged')).toBeVisible()
    await expect(card).not.toContainText('Delete staged')
    await expect(card).toBeFocused()
  } finally {
    await call(page, 'services.unstageDelete', { id })
  }
})

test('Discard staged changes… asks first, then throws the staged change away', async ({ page }) => {
  await openProject(page, PROJECT)
  const { id } = await busybox(page)
  const card = serviceCard(page, 'busybox')
  try {
    // only staged, never deployed or pulled
    await call(page, 'services.update', {
      id,
      change: { section: 'source', value: { type: 'image', image: 'busybox:1.36' } },
    })
    await expect(card).toContainText('Changes staged')
    const menu = await openCardMenu(page, 'busybox')
    await item(menu, 'Discard staged changes…').click()
    const confirm = page.getByRole('alertdialog', { name: 'Discard the staged changes of busybox?' })
    await expect(confirm).toContainText('Its settings go back to what runs now.')
    // Cancel keeps them
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(confirm).toBeHidden()
    await expect(card).toBeFocused()
    await expect(card).toContainText('Changes staged')

    await item(await openCardMenu(page, 'busybox'), 'Discard staged changes…').click()
    await confirm.getByRole('button', { name: 'Discard', exact: true }).click()
    await expect(toast(page, 'Staged changes discarded')).toBeVisible()
    await expect(confirm).toBeHidden()
    await expect(card).not.toContainText('Changes staged')
    await expect(card).toBeFocused()
  } finally {
    await call(page, 'services.discard', { id })
  }
})

test('Duplicate… stages a copy and opens it; a staged copy duplicates from its General tab', async ({
  page,
}) => {
  await openProject(page, PROJECT)
  const { id } = await busybox(page)
  try {
    const menu = await openCardMenu(page, 'busybox')
    await item(menu, 'Duplicate…').click()
    let dialog = page.getByRole('dialog', { name: 'Duplicate busybox' })
    await expect(dialog).toBeVisible()
    // the name and the slug are suggested, the name has the focus
    await expect(dialog.getByLabel('Name')).toHaveValue('busybox copy')
    await expect(dialog.getByLabel('Name')).toBeFocused()
    await expect(dialog.getByLabel('Slug', { exact: true })).toHaveValue('busybox-copy')
    // busybox mounts a volume: the copy gets a new empty one, named after it, without being asked
    await expect(dialog).toContainText(`It gets new empty volumes: busybox-copy-${DATA_VOLUME.name}.`)
    await expect(dialog.getByRole('radio')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Stage duplicate' }).click()
    await expect(toast(page, 'Duplicate staged')).toBeVisible()
    await expect(dialog).toBeHidden()

    // the copy is a new service, next to busybox, and its sheet opens on General
    await expect(page).toHaveURL(/[?&]service=busybox-copy\b/)
    let sheet = serviceSheet(page, 'busybox copy')
    await expect(sheet.getByRole('tab', { name: 'General', selected: true })).toBeVisible()
    await expect(sheet).toContainText('Not deployed')
    type Detail = { effective: { source: unknown; mounts: { volume?: string }[]; deploy: unknown } }
    const project = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug })
    const slugs = project.services.map((s) => s.slug)
    expect(slugs.indexOf('busybox-copy')).toBe(slugs.indexOf('busybox') + 1)
    const copyId = project.services.find((s) => s.slug === 'busybox-copy')?.id
    const original = await query<Detail>(page, 'services.get', { id })
    const copy = await query<Detail>(page, 'services.get', { id: copyId })
    expect(copy.effective.source).toEqual(original.effective.source)
    expect(copy.effective.deploy).toEqual(original.effective.deploy)
    expect(copy.effective.mounts.map((m) => m.volume)).toEqual([`busybox-copy-${DATA_VOLUME.name}`])

    // a copy never deployed duplicates too, from the General tab's Duplicate section above the Danger zone: the next
    // number, and new volumes of its own again
    const section = sheet
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Duplicate service' }) })
    const danger = sheet
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Danger zone' }) })
    const [above, below] = [await section.boundingBox(), await danger.boundingBox()]
    expect(above && below && above.y < below.y).toBe(true)
    await section.getByRole('button', { name: 'Duplicate…' }).click()
    dialog = page.getByRole('dialog', { name: 'Duplicate busybox copy' })
    await expect(dialog.getByLabel('Name')).toHaveValue('busybox copy 2')
    await expect(dialog.getByLabel('Slug', { exact: true })).toHaveValue('busybox-copy-2')
    await expect(dialog).toContainText(`It gets new empty volumes: busybox-copy-2-${DATA_VOLUME.name}.`)
    // a slug the project has is refused before it is sent
    await dialog.getByLabel('Slug', { exact: true }).fill('busybox')
    await expect(dialog).toContainText('This project already has a service called busybox.')
    await expect(dialog.getByRole('button', { name: 'Stage duplicate' })).toBeDisabled()
    await dialog.getByLabel('Slug', { exact: true }).fill('busybox-copy-2')
    await dialog.getByRole('button', { name: 'Stage duplicate' }).click()
    await expect(dialog).toBeHidden()
    sheet = serviceSheet(page, 'busybox copy 2')
    await expect(sheet.getByRole('tab', { name: 'General', selected: true })).toBeVisible()
    // the cards are behind the sheet (hidden from the accessibility tree while it is open)
    await closeSheet(sheet)
    await expect(serviceCard(page, 'busybox copy')).toContainText('New · staged')
    await expect(serviceCard(page, 'busybox copy 2')).toContainText('New · staged')
    const second = (await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug })).services.find(
      (s) => s.slug === 'busybox-copy-2',
    )
    const secondDetail = await query<Detail>(page, 'services.get', { id: second?.id })
    expect(secondDetail.effective.mounts.map((m) => m.volume)).toEqual([`busybox-copy-2-${DATA_VOLUME.name}`])
  } finally {
    const left = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug })
    for (const s of left.services)
      if (s.slug.startsWith('busybox-copy')) await call(page, 'services.discard', { id: s.id })
  }
})

test('Duplicate… copies a service to another project, whose page opens on the copy', async ({ page }) => {
  // a project of its own, which only ever has staged services: nothing of it reaches Docker
  const other = { name: `E2E ${RUN} copies`, slug: `e2e-${RUN}-copies` }
  await page.goto('/projects')
  const { id: otherId } = await call<{ id: string }>(page, 'projects.create', other)
  const { id } = await busybox(page)
  try {
    await openProject(page, PROJECT)
    const menu = await openCardMenu(page, 'busybox')
    await item(menu, 'Duplicate…').click()
    const dialog = page.getByRole('dialog', { name: 'Duplicate busybox' })
    await expect(dialog.getByLabel('Name')).toHaveValue('busybox copy')
    await dialog.getByRole('combobox', { name: 'Project' }).click()
    await page.getByRole('option', { name: other.name, exact: true }).click()
    // in another project the original's name and slug are free, and the copy still gets volumes of its own
    await expect(dialog.getByLabel('Name')).toHaveValue('busybox')
    await expect(dialog.getByLabel('Slug', { exact: true })).toHaveValue('busybox')
    await expect(dialog).toContainText(`It gets new empty volumes: busybox-${DATA_VOLUME.name}.`)
    await dialog.getByRole('button', { name: 'Stage duplicate' }).click()
    await expect(toast(page, 'Duplicate staged')).toBeVisible()

    // the other project's page opens on the copy
    await expect(page).toHaveURL(new RegExp(`/projects/${other.slug}\\?service=busybox$`))
    await expect(serviceSheet(page, 'busybox')).toContainText('Not deployed')
    type Detail = { effective: { mounts: { volume?: string }[] } }
    const copied = await query<ProjectView>(page, 'projects.get', { slug: other.slug })
    const copyId = copied.services.find((s) => s.slug === 'busybox')?.id
    const copy = await query<Detail>(page, 'services.get', { id: copyId })
    expect(copy.effective.mounts.map((m) => m.volume)).toEqual([`busybox-${DATA_VOLUME.name}`])

    // and busybox is left as it is
    const original = await query<{ pendingDelete: number }>(page, 'services.get', { id })
    expect(original.pendingDelete).toBe(0)
  } finally {
    const left = await query<ProjectView>(page, 'projects.get', { slug: other.slug })
    for (const s of left.services) await call(page, 'services.discard', { id: s.id })
    await call(page, 'projects.delete', { id: otherId, confirm: other.slug })
  }
})

test("a link in a card keeps the browser's menu, and the card's Open URL opens the addresses", async ({
  page,
}) => {
  // busybox has no HTTP address: one is answered in the browser, for its card's link, and later two
  await page.goto('/projects')
  const real = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug })
  const url = 'http://busybox.example.test'
  const withUrls = (urls: string[]) => real.services.map((s) => (s.slug === 'busybox' ? { ...s, urls } : s))
  const view = { ...real, services: withUrls([url]) }
  await stubQuery(page, 'projects.get', view)
  await openProject(page, PROJECT)
  let lastMenuEvent = await watchMenuEvents(page)
  const card = serviceCard(page, 'busybox')
  // a link inside a button is no link to the accessibility tree (a button's content is presentational)
  const link = card.locator('a', { hasText: 'busybox.example.test' })

  await link.click({ button: 'right' })
  await expect.poll(lastMenuEvent).toBe(false)
  await expect(page.getByRole('menu')).toHaveCount(0)
  // and from the keyboard: Shift+F10 and the context-menu key on the focused link are the browser's, for the link
  await link.focus()
  await page.keyboard.press('Shift+F10')
  await page.keyboard.press('ContextMenu')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(link).toBeFocused()

  // the rest of the card has its menu
  let menu = await openCardMenu(page, 'busybox')
  await expect.poll(lastMenuEvent).toBe(true)
  const open = item(menu, 'Open URL')
  await expect(open).toHaveAttribute('href', url)
  await expect(open).toHaveAttribute('target', '_blank')
  await expect(open).toHaveAccessibleDescription('busybox.example.test')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()

  // two addresses: a submenu lists them, each a link of its own, which keeps the browser's menu too
  const urls = [url, 'https://busybox.example.test:8443']
  view.services = withUrls(urls)
  await openProject(page, PROJECT)
  lastMenuEvent = await watchMenuEvents(page)
  menu = await openCardMenu(page, 'busybox')
  const sub = item(menu, 'Open URL')
  await expect(sub).toHaveAttribute('aria-haspopup', 'menu')
  await sub.click()
  const addresses = page.getByRole('menu', { name: 'Open URL' })
  await expect(addresses.getByRole('menuitem')).toHaveText([
    'busybox.example.test',
    'busybox.example.test:8443',
  ])
  for (const u of urls) {
    const link = addresses.getByRole('menuitem', { name: u.replace(/^https?:\/\//, ''), exact: true })
    await expect(link).toHaveAttribute('href', u)
    await expect(link).toHaveAttribute('target', '_blank')
  }
  await addresses.getByRole('menuitem').first().click({ button: 'right' })
  await expect.poll(lastMenuEvent).toBe(false)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
})

test("the canvas's empty space offers a new service from either source and the project's settings", async ({
  page,
}) => {
  await openProject(page, PROJECT)
  const lastMenuEvent = await watchMenuEvents(page)
  const heading = page.getByRole('heading', { level: 1, name: PROJECT.name })

  // the project's name is text, not empty space: the browser's menu stays there
  await heading.click({ button: 'right' })
  await expect.poll(lastMenuEvent).toBe(false)
  await expect(page.getByRole('menu')).toHaveCount(0)

  let menu = await openCanvasMenu(page)
  await expect(menu.getByRole('menuitem')).toHaveText([
    'New service from Docker image',
    'New service from GitHub repository',
    'Import Compose file or docker run',
    'Project settings',
  ])
  await item(menu, 'New service from GitHub repository').click()
  const dialog = page.getByRole('dialog', { name: 'New service' })
  await expect(dialog.getByRole('tab', { name: 'GitHub repository', selected: true })).toBeVisible()
  await expect(dialog.getByLabel('Repository', { exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  // the right click left nothing focused: the project's heading has it, so Tab goes on from the top of the page
  await expect(heading).toBeFocused()

  // the next time, on the tab it is asked for
  menu = await openCanvasMenu(page)
  await item(menu, 'New service from Docker image').click()
  await expect(dialog.getByRole('tab', { name: 'Docker image', selected: true })).toBeVisible()
  await expect(dialog.getByRole('combobox', { name: 'Docker image' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  // the header's New service still opens on the image
  await page.getByRole('button', { name: 'New service' }).first().click()
  await expect(dialog.getByRole('tab', { name: 'Docker image', selected: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  menu = await openCanvasMenu(page)
  await item(menu, 'Project settings').click()
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}/settings$`))
})
