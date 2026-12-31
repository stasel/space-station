import { expect, type Locator, type Page, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import {
  call,
  openProject,
  openReview,
  query,
  serviceCard,
  serviceSheet,
  withSignedInPage,
} from './helpers.ts'

// The top bar of a project page (project switcher, staged-changes pill), the review of staged new services, how
// the page keeps its place around its sheets and dialogs (history, scroll position, focus, a project switch), the
// service sheet's tabs, the icon colour General saves, and the environment editor's suggestions (names from another
// project, `${{…}}` references, never a secret's value). Two projects of its own, with staged services that are
// never deployed: nothing of it reaches Docker.

test.describe.configure({ mode: 'serial' })

const ONE = { name: `E2E ${RUN} shell`, slug: `e2e-${RUN}-shell` }
const TWO = { name: `E2E ${RUN} shell two`, slug: `e2e-${RUN}-shell-two` }
/** Never bound: the services are only staged. */
const HOST_PORT = 39187
const SECRET = `e2e-${RUN}-never-shown`

const made: { projects: string[]; services: string[] } = { projects: [], services: [] }

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    for (const p of [ONE, TWO])
      made.projects.push((await call<{ id: string }>(page, 'projects.create', p)).id)
    const [one] = made.projects
    const db = await call<{ id: string }>(page, 'services.create', {
      projectId: one,
      name: 'db',
      source: { type: 'image', image: 'postgres:18-alpine' },
      ports: [{ containerPort: 9187, protocol: 'tcp', hostPort: HOST_PORT, hostIp: '127.0.0.1' }],
      mounts: [
        { type: 'volume', volume: 'pgdata', target: '/var/lib/postgresql' },
        { type: 'bind', source: '/srv/initdb', target: '/docker-entrypoint-initdb.d', readOnly: true },
      ],
      variables: [
        { key: 'POSTGRES_USER', value: 'shop' },
        { key: 'POSTGRES_PASSWORD', value: SECRET, secret: true },
      ],
    })
    made.services.push(db.id)
    await call(page, 'services.update', {
      id: db.id,
      change: {
        section: 'resources',
        value: {
          cpus: null,
          memoryMb: 512,
          memoryReservationMb: null,
          allowSwap: false,
          pidsLimit: null,
          shmSizeMb: null,
        },
      },
    })
    const cache = await call<{ id: string }>(page, 'services.create', {
      projectId: one,
      name: 'cache',
      source: { type: 'image', image: 'redis:8-alpine' },
    })
    made.services.push(cache.id)
  })
})

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    for (const id of made.services) await call(page, 'services.discard', { id })
    for (const [i, id] of made.projects.entries())
      await call(page, 'projects.delete', { id, confirm: [ONE, TWO][i]?.slug })
  })
})

/** The sidebar's link to ONE, which says that changes are staged there, as the project switcher does. */
const sidebarLink = (page: Page) =>
  page.getByRole('link', { name: `${ONE.name} (staged changes)`, exact: true })

test('on a phone, a link in the sidebar closes it, on the page already open too', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 })
  await openProject(page, TWO)
  const sidebar = page.getByRole('dialog', { name: 'Sidebar', exact: true })
  const follow = async (link: Locator) => {
    await page.getByRole('button', { name: 'Toggle Sidebar' }).click()
    await expect(sidebar).toBeVisible()
    await link.click()
    await expect(sidebar).toBeHidden()
  }
  await follow(sidebar.getByRole('link', { name: 'Domains', exact: true }))
  await expect(page).toHaveURL(/\/domains$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await follow(sidebar.getByRole('link', { name: 'Domains', exact: true }))
  await expect(page).toHaveURL(/\/domains$/)
  await follow(sidebarLink(page))
  await expect(page.getByRole('heading', { level: 1, name: ONE.name })).toBeVisible()
})

test('the project switcher lists every project with its staged mark and switches by keyboard', async ({
  page,
}) => {
  await openProject(page, ONE)
  const trigger = page.getByRole('button', { name: `${ONE.name}, switch project`, exact: true })
  await trigger.focus()
  await page.keyboard.press('Enter')
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  // the open project is the checked one; only it has staged changes
  await expect(
    menu.getByRole('menuitemradio', { name: `${ONE.name} (staged changes)`, exact: true }),
  ).toHaveAttribute('aria-checked', 'true')
  const two = menu.getByRole('menuitemradio', { name: TWO.name, exact: true })
  await expect(two).toHaveAttribute('aria-checked', 'false')

  // the arrow keys move through the menu, Enter chooses. Radix moves the focus a moment after the key (a timeout), so
  // each press waits for it to land: a check before it lands would press once more, and Enter would choose the next
  const focused = () =>
    page.evaluate(
      () =>
        (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } })
          .document.activeElement?.textContent ?? '',
    )
  for (let i = 0; i < 30 && !(await two.evaluate((el) => el.matches(':focus'))); i++) {
    const before = await focused()
    await page.keyboard.press('ArrowDown')
    await expect.poll(focused).not.toBe(before)
  }
  await expect(two).toBeFocused()
  await page.keyboard.press('Enter')

  await expect(menu).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/projects/${TWO.slug}$`))
  await expect(page.getByRole('heading', { level: 1, name: TWO.name })).toBeVisible()
  await expect(page.getByRole('button', { name: `${TWO.name}, switch project`, exact: true })).toBeFocused()
  // nothing staged there: no pill
  await expect(page.getByRole('button', { name: /^Review \d+ staged changes?/ })).toHaveCount(0)
})

test('the pill counts what the bottom bar counts and opens the review, which starts on the dialog', async ({
  page,
}) => {
  await openProject(page, ONE)
  // two new services: one change each, however much they list
  const pill = page.getByRole('button', { name: 'Review 2 staged changes', exact: true })
  await expect(pill).toHaveText('2 staged')
  await expect(page.getByText('2 staged changes', { exact: true })).toBeVisible()

  const review = await openReview(pill)
  await expect(page).toHaveURL(/[?&]review=true/)
  await expect(review.getByRole('button', { name: 'Deploy 2 changes', exact: true })).toBeEnabled()
  // the dialog itself has the focus, not the first item's Discard: Enter does nothing, Cmd+Enter would deploy
  await expect(review).toBeFocused()
  const calls: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/trpc/') && r.method() === 'POST') calls.push(new URL(r.url()).pathname)
  })
  await page.keyboard.press('Enter')
  // a click would have sent its request at once
  await page.waitForTimeout(500)
  expect(calls).toEqual([])
  await expect(review).toBeVisible()
  await expect(review.getByRole('button', { name: 'Discard' })).toHaveCount(2)

  // what the new database is created with
  const row = (label: string) =>
    review.getByRole('listitem').filter({ has: page.getByText(label, { exact: true }) })
  await expect(row('Source').filter({ hasText: 'postgres:18-alpine' })).toBeVisible()
  await expect(row(`Host port 127.0.0.1:${HOST_PORT}/tcp`)).toContainText('container port 9187')
  await expect(row('Mount /var/lib/postgresql')).toContainText('volume pgdata → /var/lib/postgresql')
  await expect(row('Mount /docker-entrypoint-initdb.d')).toContainText(
    '/srv/initdb → /docker-entrypoint-initdb.d (read-only)',
  )
  await expect(row('Variables')).toContainText('2 (1 secret)')
  await expect(row('Memory limit')).toContainText('512 MB')
  await expect(review).not.toContainText(SECRET)
  // a new service has no old container: no strategy, and no live/restart tag on its settings
  await expect(review.getByText('Recreate', { exact: true })).toHaveCount(0)
  await expect(review.getByText('restart', { exact: true })).toHaveCount(0)

  await page.keyboard.press('Escape')
  await expect(review).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}$`))
  // the dialog has no trigger of its own: the focus goes back to the pill that opened it
  await expect(pill).toBeFocused()
})

test('on a phone, the staged changes bar with a problem fits the screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await openProject(page, ONE)
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: made.projects[0],
    name: 'broken',
    source: { type: 'image', image: 'busybox:1.37' },
    // no such service: one problem
    variables: [{ key: 'GONE', value: '${{nowhere.KEY}}' }],
  })
  try {
    const deploy = page.getByRole('button', { name: 'Review & deploy', exact: true })
    // the innermost element with the counts and the buttons
    const bar = page.locator('div').filter({ has: deploy }).filter({ hasText: '1 problem' }).last()
    await expect(bar).toContainText('3 staged changes')
    await expect(bar).toBeInViewport({ ratio: 1 })
    await expect(deploy).toBeInViewport({ ratio: 1 })
  } finally {
    await call(page, 'services.discard', { id })
  }
})

const PALETTE_SEARCH = 'Search projects, services, pages and actions'

/** Stages a busybox service in one of the spec's projects, as another tab would; returns its id. */
async function stageService(page: Page, projectId: string | undefined, name: string): Promise<string> {
  const source = { type: 'image', image: 'busybox:1.37' }
  return (await call<{ id: string }>(page, 'services.create', { projectId, name, source })).id
}

test('a service that goes away closes its sheet in place, so Back goes on to the pages before', async ({
  page,
}) => {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  // a navigation inside the app, with history entries of its own
  await sidebarLink(page).click()
  await expect(page.getByRole('heading', { level: 1, name: ONE.name })).toBeVisible()
  const id = await stageService(page, made.projects[0], 'gone')
  let discarded = false
  try {
    await serviceCard(page, 'gone').click()
    await expect(serviceSheet(page, 'gone')).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}\\?service=gone$`))

    // discarded elsewhere (the review, another tab): the sheet closes and the URL forgets the service
    await call(page, 'services.discard', { id })
    discarded = true
    await expect(serviceSheet(page, 'gone')).toBeHidden()
    await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}$`))

    // the entry that named it was replaced, not followed by a new one Back would keep returning from
    await page.goBack()
    await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}$`))
    await page.goBack()
    await expect(page).toHaveURL(/\/projects$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  } finally {
    if (!discarded) await call(page, 'services.discard', { id })
  }
})

test('the palette opens the sheet of a service another tab just added to a project seen before', async ({
  page,
}) => {
  await openProject(page, TWO)
  // on to ONE inside the app: TWO's page stays cached
  await sidebarLink(page).click()
  await expect(page.getByRole('heading', { level: 1, name: ONE.name })).toBeVisible()
  const id = await stageService(page, made.projects[1], 'late')
  try {
    // the live update has come in: TWO is marked as staged, and its cached page (without "late") as outdated
    await page.getByRole('button', { name: `${ONE.name}, switch project`, exact: true }).click()
    await expect(
      page.getByRole('menuitemradio', { name: `${TWO.name} (staged changes)`, exact: true }),
    ).toBeVisible()
    await page.keyboard.press('Escape')

    await page.keyboard.press('ControlOrMeta+K')
    const dialog = page.getByRole('dialog', { name: 'Command palette' })
    await dialog.getByRole('combobox', { name: PALETTE_SEARCH }).fill('late')
    const late = dialog.getByRole('option', { name: new RegExp(`^late ${TWO.name} Not deployed$`) })
    await expect(late).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')

    // the page waits for TWO's list rather than closing the sheet of a service the cached one doesn't have
    await expect(serviceSheet(page, 'late')).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`/projects/${TWO.slug}\\?service=late$`))
  } finally {
    await call(page, 'services.discard', { id })
  }
})

test('opening and closing the sheets and the review keeps the page where it was scrolled to, and the focus', async ({
  page,
}) => {
  // short: the page scrolls
  await page.setViewportSize({ width: 1100, height: 300 })
  await openProject(page, ONE)
  // the page's scroller: the window, whose scroll position the root element carries
  const html = page.locator('html')
  const scrollY = () => html.evaluate((el) => el.scrollTop)
  const card = serviceCard(page, 'cache')
  // the keyboard, which doesn't scroll anything into view by itself
  await card.focus()
  // halfway down, clear of both ends
  await html.evaluate((el) => {
    el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2)
  })
  const y = await scrollY()
  expect(y).toBeGreaterThan(0)

  await page.keyboard.press('Enter')
  const sheet = serviceSheet(page, 'cache')
  await expect(sheet).toBeVisible()
  await expect(page).toHaveURL(/[?&]service=cache\b/)
  expect(await scrollY()).toBe(y)
  await sheet.getByRole('tab', { name: 'Environment' }).click()
  await expect(page).toHaveURL(/[?&]tab=environment\b/)
  expect(await scrollY()).toBe(y)
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}$`))
  // the sheet has no trigger of its own: the focus goes back to the card that opened it
  await expect(card).toBeFocused()
  expect(await scrollY()).toBe(y)

  // by its start: the sheet's "About Shared variables" is a button too
  const shared = page.getByRole('button', { name: /^Shared variables/ })
  await shared.focus()
  await page.keyboard.press('Enter')
  const sharedSheet = page.getByRole('dialog', { name: 'Shared variables' })
  await expect(sharedSheet).toBeVisible()
  expect(await scrollY()).toBe(y)
  await page.keyboard.press('Escape')
  await expect(sharedSheet).toBeHidden()
  await expect(shared).toBeFocused()
  expect(await scrollY()).toBe(y)

  const review = await openReview(page.getByRole('button', { name: 'Review 2 staged changes', exact: true }))
  expect(await scrollY()).toBe(y)
  await page.keyboard.press('Escape')
  await expect(review).toBeHidden()
  expect(await scrollY()).toBe(y)
})

test('a project switch closes the New service dialog instead of staging in the other project', async ({
  page,
}) => {
  // Docker Hub, answered in the browser: nothing to suggest, no tags
  await page.route(/\/api\/trpc\/images\.search\?/, (route) =>
    route.fulfill({ json: { result: { data: [] } } }),
  )
  await page.route(/\/api\/trpc\/images\.tags\?/, (route) =>
    route.fulfill({ json: { result: { data: { tags: [] } } } }),
  )
  await openProject(page, TWO)
  await sidebarLink(page).click()
  await expect(page.getByRole('heading', { level: 1, name: ONE.name })).toBeVisible()
  await page.getByRole('button', { name: 'New service' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New service' })
  const image = dialog.getByRole('combobox', { name: 'Docker image' })
  await image.fill('busybox:1.37')

  // Back (a mouse button, a swipe) gets past the modal; TWO's page comes from the cache at once
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/projects/${TWO.slug}$`))
  await expect(page.getByRole('heading', { level: 1, name: TWO.name })).toBeVisible()
  await expect(dialog).toBeHidden()
  // TWO's own dialog starts empty
  await page.getByRole('button', { name: 'New service' }).first().click()
  await expect(image).toHaveValue('')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('in the tag picker, Enter takes the tag the search narrows to, and the typed text only when none matches', async ({
  page,
}) => {
  const day = 86_400_000
  const tags = ['18-alpine', '18', '17-alpine'].map((name) => ({ name, updatedAt: Date.now() - 2 * day }))
  await page.route(/\/api\/trpc\/images\.search\?/, (route) =>
    route.fulfill({ json: { result: { data: [] } } }),
  )
  await page.route(/\/api\/trpc\/images\.tags\?/, (route) =>
    route.fulfill({ json: { result: { data: { tags } } } }),
  )
  await openProject(page, ONE)
  await page.getByRole('button', { name: 'New service' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New service' })
  const image = dialog.getByRole('combobox', { name: 'Docker image' })
  await image.fill('postgres')
  const tag = dialog.getByRole('combobox', { name: 'Tag' })
  const search = page.getByPlaceholder('Search, or type a tag')

  // a partial tag that is valid by itself too: the list's match comes first, not "Use 18-al"
  await tag.click()
  await search.fill('18-al')
  await expect(page.getByRole('option', { name: 'Use 18-al' })).toBeVisible()
  await expect(page.getByRole('option', { name: /^18-alpine\b/ })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(image).toHaveValue('postgres:18-alpine')

  // nothing in the list matches: the typed tag
  await tag.click()
  await search.fill('15.10')
  await expect(page.getByRole('option', { name: 'Use 15.10' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(image).toHaveValue('postgres:15.10')

  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('a New service form of the palette, once closed, stops asking for its project on live updates', async ({
  page,
}) => {
  // Docker Hub, answered in the browser: nothing to suggest, no tags
  await page.route(/\/api\/trpc\/images\.search\?/, (route) =>
    route.fulfill({ json: { result: { data: [] } } }),
  )
  await page.route(/\/api\/trpc\/images\.tags\?/, (route) =>
    route.fulfill({ json: { result: { data: { tags: [] } } } }),
  )
  await openProject(page, ONE)
  await page.keyboard.press('ControlOrMeta+K')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: PALETTE_SEARCH }).fill('new serv')
  const action = palette.getByRole('option', { name: `New service in ${ONE.name}`, exact: true })
  await expect(action).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'New service' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  // on to TWO inside the app: the closed form stays mounted (it animates out), and nothing shown is ONE's
  await page.getByRole('link', { name: TWO.name, exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: TWO.name })).toBeVisible()

  // the projects.get requests from here on, by the project they ask for (in a batch's input, quoted)
  const asked: string[] = []
  page.on('request', (r) => {
    const url = decodeURIComponent(r.url())
    if (/\/api\/trpc\/[^?]*\bprojects\.get\b/.test(url)) asked.push(url)
  })
  const askedFor = (slug: string) => asked.some((url) => url.includes(`"${slug}"`))
  const id = await stageService(page, made.projects[1], 'ping')
  try {
    // the live update refetched what is shown: TWO's page
    await expect(serviceCard(page, 'ping')).toBeVisible()
    expect(askedFor(TWO.slug)).toBe(true)
    // and not ONE, which only the closed form had asked for
    expect(askedFor(ONE.slug)).toBe(false)
  } finally {
    await call(page, 'services.discard', { id })
  }
})

test('a card opens its sheet on General, and a link opens the tab it names, or General for one it does not know', async ({
  page,
}) => {
  await openProject(page, ONE)
  await serviceCard(page, 'cache').click()
  const sheet = serviceSheet(page, 'cache')
  await expect(sheet.getByRole('tab', { name: 'General', selected: true })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}\\?service=cache$`))
  // the name, the source and the Danger zone; nothing has run yet to show metrics or logs of, or to open a terminal in
  await expect(sheet.getByLabel('Name', { exact: true })).toHaveValue('cache')
  await expect(sheet.getByLabel('Image', { exact: true })).toHaveValue('redis:8-alpine')
  await expect(sheet.getByRole('button', { name: 'Delete…' })).toBeVisible()
  await expect(sheet.getByRole('tab', { name: 'Metrics' })).toBeDisabled()
  await expect(sheet.getByRole('tab', { name: 'Logs' })).toBeDisabled()
  await expect(sheet.getByRole('tab', { name: 'Terminal' })).toBeDisabled()
  await sheet.getByRole('tab', { name: 'Volumes' }).click()
  await expect(page).toHaveURL(/[?&]tab=volumes\b/)
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  // whichever tab was open last, a card starts on General
  await serviceCard(page, 'cache').click()
  await expect(sheet.getByRole('tab', { name: 'General', selected: true })).toBeVisible()
  await sheet.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(sheet).toBeHidden()

  const db = serviceSheet(page, 'db')
  for (const [param, tab] of [
    ['nonsense', 'General'],
    ['networking', 'Networking'],
    ['environment', 'Environment'],
  ] as const) {
    await page.goto(`/projects/${ONE.slug}?service=db&tab=${param}`)
    await expect(db.getByRole('tab', { name: tab, selected: true })).toBeVisible()
  }
  await expect(db.getByRole('row').filter({ hasText: 'POSTGRES_USER' })).toBeVisible()
})

test("General saves the icon's colour with the name, Reset puts it back, and the card keeps it after a reload", async ({
  page,
}) => {
  await openProject(page, ONE)
  await serviceCard(page, 'db').click()
  const sheet = serviceSheet(page, 'db')
  const trigger = sheet.getByRole('button', { name: 'Change icon' })
  const picker = page.getByRole('dialog', { name: 'Icon' })
  const teal = picker.getByRole('radio', { name: 'Teal' })
  const pickTeal = async () => {
    await trigger.click()
    await teal.click()
    await expect(teal).toBeChecked()
    // a colour leaves the popover open; Escape closes it, and only it
    await page.keyboard.press('Escape')
    await expect(picker).toBeHidden()
    await expect(sheet).toBeVisible()
  }

  await pickTeal()
  const save = sheet.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeVisible()
  await sheet.getByRole('button', { name: 'Reset' }).click()
  await expect(save).toHaveCount(0)
  await trigger.click()
  await expect(picker.getByRole('radio', { name: 'Auto' })).toBeChecked()
  await page.keyboard.press('Escape')

  await pickTeal()
  await save.click()
  await expect(save).toHaveCount(0)
  // the card, once the sheet (which hides the page from the accessibility tree) is closed
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  const card = serviceCard(page, 'db')
  await expect(card.locator('.text-icon-teal')).toHaveCount(1)
  await page.reload()
  await expect(card.locator('.text-icon-teal')).toHaveCount(1)
  await card.click()
  await trigger.click()
  await expect(teal).toBeChecked()
})

test('an edit not staged yet marks its tab, survives a look at another tab, and is asked about before it is thrown away', async ({
  page,
}) => {
  await openProject(page, ONE)
  await serviceCard(page, 'cache').click()
  const sheet = serviceSheet(page, 'cache')
  const advanced = sheet.getByRole('tab', { name: 'Advanced' })
  await expect(advanced).not.toHaveAccessibleName(/unsaved changes/)
  await advanced.click()
  await sheet.getByLabel('Start command', { exact: true }).fill('redis-server --appendonly yes')
  await expect(advanced).toHaveAccessibleName('Advanced, unsaved changes')
  await expect(sheet.getByRole('tab', { name: 'General' })).toHaveAccessibleName('General')

  await sheet.getByRole('tab', { name: 'Environment' }).click()
  await expect(sheet.getByRole('button', { name: 'New variable' })).toBeVisible()
  await expect(advanced).toHaveAccessibleName('Advanced, unsaved changes')
  await advanced.click()
  await expect(sheet.getByLabel('Start command', { exact: true })).toHaveValue(
    'redis-server --appendonly yes',
  )

  // closing would throw the edit away: the sheet asks, naming the section and the tab it is on
  await page.keyboard.press('Escape')
  const confirm = page.getByRole('alertdialog', { name: 'Discard unstaged changes?' })
  await expect(confirm).toContainText('Deploy (Advanced) has edits that are not staged yet.')
  await confirm.getByRole('button', { name: 'Discard' }).click()
  await expect(sheet).toBeHidden()
  // nothing was staged
  await serviceCard(page, 'cache').click()
  await sheet.getByRole('tab', { name: 'Advanced' }).click()
  await expect(sheet.getByLabel('Start command', { exact: true })).toHaveValue('')
})

test('a pasted .env file not staged yet marks the Environment tab and is asked about too', async ({
  page,
}) => {
  await openProject(page, ONE)
  await serviceCard(page, 'cache').click()
  const sheet = serviceSheet(page, 'cache')
  const environment = sheet.getByRole('tab', { name: 'Environment' })
  await environment.click()
  await sheet.getByRole('button', { name: 'Raw editor' }).click()
  const raw = sheet.getByPlaceholder('# paste a .env file')
  await raw.fill('MAXMEMORY=64mb')
  await expect(environment).toHaveAccessibleName('Environment, unsaved changes')
  // the table does not take the text's place and drop it: Cancel does that
  const table = sheet.getByRole('button', { name: 'Table', exact: true })
  await expect(table).toHaveAttribute('aria-disabled', 'true')
  await expect(table).toHaveAccessibleDescription('Stage or cancel your edits first.')
  await sheet.getByRole('tab', { name: 'General' }).click()
  await environment.click()
  await expect(raw).toHaveValue('MAXMEMORY=64mb')

  await page.keyboard.press('Escape')
  const confirm = page.getByRole('alertdialog', { name: 'Discard unstaged changes?' })
  await expect(confirm).toContainText('Raw editor (Environment) has edits that are not staged yet.')
  await confirm.getByRole('button', { name: 'Discard' }).click()
  await expect(sheet).toBeHidden()
  // nothing was staged
  await serviceCard(page, 'cache').click()
  await environment.click()
  await expect(sheet.getByText('No variables yet.', { exact: false })).toBeVisible()
  await expect(environment).toHaveAccessibleName('Environment')
})

test('each settings tab keeps its own scroll position, and a tab not visited yet opens at the top', async ({
  page,
}) => {
  // short enough that General scrolls too
  await page.setViewportSize({ width: 1280, height: 480 })
  await page.goto(`/projects/${ONE.slug}?service=db&tab=advanced`)
  const sheet = serviceSheet(page, 'db')
  // the tabs share one scroller, the open panel's parent
  const scrollTop = () => sheet.getByRole('tabpanel').evaluate((el) => el.parentElement?.scrollTop ?? -1)
  const scrollRange = () =>
    sheet
      .getByRole('tabpanel')
      .evaluate((el) =>
        el.parentElement ? el.parentElement.scrollHeight - el.parentElement.clientHeight : 0,
      )
  await expect(sheet.getByLabel('Start command', { exact: true })).toBeVisible()
  const advancedAt = 600
  await sheet.getByRole('tabpanel').evaluate((el, top) => {
    if (el.parentElement) el.parentElement.scrollTop = top
  }, advancedAt)
  await expect.poll(scrollTop).toBe(advancedAt)

  await sheet.getByRole('tab', { name: 'General' }).click()
  await expect(sheet.getByLabel('Name', { exact: true })).toBeInViewport()
  // General could keep some of Advanced's place, but opens at the top
  expect(await scrollRange()).toBeGreaterThan(100)
  expect(await scrollTop()).toBe(0)
  await sheet.getByRole('tab', { name: 'Advanced' }).click()
  await expect.poll(scrollTop).toBe(advancedAt)
})

test('a risky setting shows on the tab it belongs to, whose name says so', async ({ page }) => {
  await openProject(page, ONE)
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: made.projects[0],
    name: 'risky',
    source: { type: 'image', image: 'busybox:1.37' },
    mounts: [{ type: 'bind', source: '/etc/e2e-risky', target: '/config' }],
  })
  try {
    await serviceCard(page, 'risky').click()
    const sheet = serviceSheet(page, 'risky')
    const volumes = sheet.getByRole('tab', { name: 'Volumes' })
    await expect(volumes).toHaveAccessibleName('Volumes, risky settings')
    await expect(sheet.getByRole('tab', { name: 'General', selected: true })).toHaveAccessibleName('General')
    const risky = sheet.getByRole('alert').filter({ hasText: 'Risky settings' })
    await expect(risky).toHaveCount(0)
    await volumes.click()
    await expect(risky).toContainText('/etc/e2e-risky is a sensitive host path')
  } finally {
    await call(page, 'services.discard', { id })
  }
})

test('on a narrow screen the tabs scroll sideways in one row, with the open one in view', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 })
  await page.goto(`/projects/${ONE.slug}?service=db&tab=advanced`)
  const sheet = serviceSheet(page, 'db')
  const advanced = sheet.getByRole('tab', { name: 'Advanced', selected: true })
  const general = sheet.getByRole('tab', { name: 'General' })
  await expect(advanced).toBeInViewport()
  // the tabs' contents do not: the hints of the limits, for screen readers only, are as wide as their text otherwise
  await expect(sheet.getByRole('textbox', { name: 'Memory reservation (MB)' })).toBeAttached()
  const scroller = sheet.getByRole('tabpanel', { name: 'Advanced' }).locator('..')
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  // the first tab is scrolled out of view, not wrapped onto a row of its own
  await expect(general).not.toBeInViewport()
  expect((await general.boundingBox())?.y).toBe((await advanced.boundingBox())?.y)
  await general.click()
  await expect(general).toBeInViewport()
  await expect(sheet.getByLabel('Name', { exact: true })).toHaveValue('db')
})

/** Every answer of variables.suggestions the page gets from now on, to check that none holds a value. */
function suggestionResponses(page: Page): Promise<string>[] {
  const bodies: Promise<string>[] = []
  page.on('response', (r) => {
    if (r.url().includes('variables.suggestions')) bodies.push(r.text().catch(() => ''))
  })
  return bodies
}

test('the name field of a variable suggests the names other projects use, and never a value', async ({
  page,
}) => {
  const answers = suggestionResponses(page)
  await openProject(page, TWO)
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: made.projects[1],
    name: 'web',
    source: { type: 'image', image: 'busybox:1.37' },
  })
  try {
    await page.goto(`/projects/${TWO.slug}?service=web&tab=environment`)
    const sheet = serviceSheet(page, 'web')
    await sheet.getByRole('button', { name: 'New variable' }).click()
    const dialog = page.getByRole('dialog', { name: 'New variable' })
    const name = dialog.getByRole('combobox', { name: 'Name' })
    await expect(name).toBeFocused()
    await name.pressSequentially('postgres_u')
    // the first project's database has it (and maybe services that other specs left); this project has no variable
    const list = page.getByRole('listbox', { name: 'Variables in use on this server' })
    const user = list.getByRole('option').filter({ hasText: 'POSTGRES_USER' })
    await expect(user).toContainText(/\d+ services?/)
    await user.click()
    await expect(name).toHaveValue('POSTGRES_USER')
    await expect(list).toBeHidden()

    // the secret's name is offered like any other, its value nowhere
    await name.fill('')
    await name.pressSequentially('POSTGRES_P')
    await expect(list.getByRole('option').filter({ hasText: 'POSTGRES_PASSWORD' })).toBeVisible()
    await expect(list).not.toContainText(SECRET)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect(name).toHaveValue('POSTGRES_PASSWORD')
    // Enter picked: the dialog is still open
    await expect(dialog).toBeVisible()
    expect(await page.content()).not.toContain(SECRET)
    const bodies = await Promise.all(answers)
    expect(bodies.length).toBeGreaterThan(0)
    for (const body of bodies) expect(body).not.toContain(SECRET)
  } finally {
    await call(page, 'services.discard', { id })
  }
})

test('typing ${{ in a value completes a shared variable, then a service and one of its variables', async ({
  page,
}) => {
  const answers = suggestionResponses(page)
  const [one] = made.projects
  const [, cache] = made.services
  await openProject(page, ONE)
  const shared = { kind: 'shared', projectId: one }
  await call(page, 'variables.upsert', { target: shared, key: 'REGION', value: 'eu-west' })
  await call(page, 'variables.upsert', { target: shared, key: 'API_TOKEN', value: SECRET, secret: true })
  // the dialog's first suggestions are held back until `${{` is typed: the list opens once they are there. The route
  // stays (unrouting it would race the held answer) and lets every later call through
  const loaded = Promise.withResolvers<void>()
  let held = false
  await page.route(/\/api\/trpc\/[^?]*variables\.suggestions/, async (route) => {
    if (!held) {
      held = true
      await loaded.promise
    }
    await route.continue()
  })
  try {
    await page.goto(`/projects/${ONE.slug}?service=cache&tab=environment`)
    const sheet = serviceSheet(page, 'cache')
    await sheet.getByRole('button', { name: 'New variable' }).click()
    const dialog = page.getByRole('dialog', { name: 'New variable' })
    await dialog.getByRole('combobox', { name: 'Name' }).fill('DATABASE_URL')
    const value = dialog.getByLabel('Value', { exact: true })
    await value.pressSequentially('postgres://${{')
    const refs = page.getByRole('listbox', { name: 'References' })
    const options = refs.getByRole('option')
    await expect.poll(() => held).toBe(true)
    await expect(refs).toBeHidden()
    loaded.resolve()
    // the shared variables, then the other services: cache's own variables need no `cache.`
    await expect(options.first()).toContainText('shared.')
    await expect(options.first()).toContainText('2 shared variables')
    await expect(options.nth(1)).toContainText('db.')
    await expect(options.nth(1)).toContainText('2 variables')
    await expect(options.filter({ hasText: 'cache.' })).toHaveCount(0)

    // Enter takes the first that matches, and a scope goes on to its names
    await value.pressSequentially('sh')
    await page.keyboard.press('Enter')
    await expect(value).toHaveValue('postgres://${{shared.')
    await expect(options).toHaveText(['API_TOKEN', 'REGION'])
    await options.filter({ hasText: 'REGION' }).click()
    await expect(value).toHaveValue('postgres://${{shared.REGION}}')
    await expect(value).toBeFocused()
    await expect(refs).toBeHidden()

    await value.pressSequentially('@${{db.')
    await expect(options.first()).toHaveText('POSTGRES_PASSWORD')
    await value.pressSequentially('user')
    await expect(options).toHaveText(['POSTGRES_USER'])
    await page.keyboard.press('Enter')
    await expect(value).toHaveValue('postgres://${{shared.REGION}}@${{db.POSTGRES_USER}}')
    await expect(refs).toBeHidden()

    // a reference typed out closes the list as well, and Escape closes it without closing the dialog
    await value.pressSequentially('/${{shared.REG')
    await expect(options).toHaveText(['REGION'])
    await value.pressSequentially('ION}}')
    await expect(refs).toBeHidden()
    await value.pressSequentially('?${{')
    await expect(refs).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(refs).toBeHidden()
    await expect(dialog).toBeVisible()
    await value.press('Backspace')
    await value.press('Backspace')
    await value.press('Backspace')
    await value.press('Backspace')

    const url = 'postgres://${{shared.REGION}}@${{db.POSTGRES_USER}}/${{shared.REGION}}'
    await expect(value).toHaveValue(url)
    await dialog.getByRole('button', { name: 'Add variable' }).click()
    await expect(dialog).toBeHidden()
    // the row shows it resolved; the text as written is the edit dialog's
    await expect(sheet.getByRole('row').filter({ hasText: 'DATABASE_URL' })).toContainText(
      'postgres://eu-west@shop/eu-west',
    )

    // the raw editor completes references the same way
    await sheet.getByRole('button', { name: 'Raw editor' }).click()
    const raw = sheet.getByRole('textbox', { name: 'Raw .env text' })
    await raw.click()
    await raw.press('ControlOrMeta+End')
    await raw.pressSequentially('\nUSER=${{')
    // a variable of the text is offered, but not the one whose value this is: it would name itself
    await expect(options.filter({ hasText: 'DATABASE_URL' })).toHaveCount(1)
    await expect(options.filter({ hasText: /^USER$/ })).toHaveCount(0)
    await raw.pressSequentially('db.POS')
    await expect(options).toHaveText(['POSTGRES_PASSWORD', 'POSTGRES_USER'])
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect(raw).toHaveValue(/\nUSER=\$\{\{db\.POSTGRES_USER\}\}$/)
    await sheet.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(raw).toBeHidden()

    // the names of the secrets went to the browser, their values never did
    const suggestions = await query<{ shared: string[]; services: { slug: string; variables: string[] }[] }>(
      page,
      'variables.suggestions',
      { projectId: one },
    )
    expect(suggestions.shared).toEqual(['API_TOKEN', 'REGION'])
    expect(suggestions.services.find((s) => s.slug === 'db')?.variables).toEqual([
      'POSTGRES_PASSWORD',
      'POSTGRES_USER',
    ])
    expect(JSON.stringify(suggestions)).not.toContain(SECRET)
    expect(await page.content()).not.toContain(SECRET)
    for (const body of await Promise.all(answers)) expect(body).not.toContain(SECRET)
  } finally {
    loaded.resolve()
    await call(page, 'variables.remove', {
      target: { kind: 'service', serviceId: cache },
      key: 'DATABASE_URL',
    })
    await call(page, 'changes.discardShared', { projectId: one })
  }
})

test('a secret copies and edits without showing its value, a reference shows its value and itself on hover, and the image name takes references', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const [one] = made.projects
  const [db] = made.services
  await openProject(page, ONE)
  const shared = { kind: 'shared', projectId: one }
  const dbVars = { kind: 'service', serviceId: db }
  await call(page, 'variables.upsert', { target: shared, key: 'REGION', value: 'eu-west' })
  await call(page, 'variables.upsert', { target: shared, key: 'API_TOKEN', value: SECRET, secret: true })
  await call(page, 'variables.upsert', {
    target: dbVars,
    key: 'GREETING',
    value: 'hi from ${{shared.REGION}}',
  })
  await call(page, 'variables.upsert', { target: dbVars, key: 'AUTH', value: 'Bearer ${{shared.API_TOKEN}}' })
  try {
    await page.goto(`/projects/${ONE.slug}?service=db&tab=environment`)
    const sheet = serviceSheet(page, 'db')
    const tooltip = (text: string) => page.getByRole('tooltip').filter({ hasText: text })

    // a row shows a value as it resolves with everything staged, and a reference as written on hover; one that
    // reaches a secret shows as one, with no value
    const row = (key: string) => sheet.getByRole('row').filter({ hasText: key })
    await expect(row('GREETING')).toContainText('hi from eu-west')
    await expect(row('GREETING')).not.toContainText('${{')
    await expect(row('AUTH')).toContainText('Bearer secret')
    // through the row's name: a tooltip stays open while the pointer could be on its way to it (Radix's grace
    // area) and takes no other one meanwhile, which a move after leaving it ends. hover() waits for the layout to
    // settle, as the sheet's parts load around the table.
    const hover = async (key: string, text: string) => {
      const name = row(key).getByText(key, { exact: true })
      await name.hover()
      await name.hover({ position: { x: 1, y: 1 } })
      await row(key).getByText(text, { exact: true }).hover()
    }
    // top row first: a tooltip opens above its reference, over the row before it
    await hover('AUTH', 'secret')
    await expect(tooltip('From ${{shared.API_TOKEN}}')).toContainText('Secret')
    await hover('GREETING', 'eu-west')
    await expect(tooltip('From ${{shared.REGION}}')).toBeVisible()
    await expect(tooltip('API_TOKEN')).toHaveCount(0)

    // a secret copies without being shown: on the clipboard, nowhere on the page
    const password = sheet.getByRole('row').filter({ hasText: 'POSTGRES_PASSWORD' })
    await password.hover()
    await password.getByRole('button', { name: 'Copy the value of POSTGRES_PASSWORD' }).click()
    const clipboard = () =>
      page.evaluate(() =>
        (
          globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }
        ).navigator.clipboard.readText(),
      )
    await expect.poll(clipboard).toBe(SECRET)
    expect(await page.content()).not.toContain(SECRET)

    // editing a secret starts from its value, masked, with an eye to show it
    await password.getByRole('button', { name: 'Edit POSTGRES_PASSWORD' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit POSTGRES_PASSWORD' })
    const value = dialog.getByLabel('Value', { exact: true })
    await expect(value).toHaveValue(SECRET)
    const security = () =>
      value.evaluate((el) =>
        (
          globalThis as unknown as {
            getComputedStyle(e: unknown): { getPropertyValue(p: string): string }
          }
        )
          .getComputedStyle(el)
          .getPropertyValue('-webkit-text-security'),
      )
    expect(await security()).toBe('disc')
    await dialog.getByRole('button', { name: 'Show the value' }).click()
    await expect(dialog.getByRole('button', { name: 'Hide the value' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(await security()).toBe('none')
    // saved untouched, the value stays what it was
    await dialog.getByRole('button', { name: 'Stage change' }).click()
    await expect(dialog).toBeHidden()
    const revealed = await call<{ value: string }>(page, 'variables.reveal', {
      target: dbVars,
      key: 'POSTGRES_PASSWORD',
    })
    expect(revealed.value).toBe(SECRET)

    // the image name completes references, and says what it resolves to under the field
    await page.goto(`/projects/${ONE.slug}?service=cache&tab=general`)
    const cache = serviceSheet(page, 'cache')
    const image = cache.getByRole('combobox', { name: 'Image' })
    await image.fill('redis:')
    await image.pressSequentially('${{sh')
    const refs = page.getByRole('listbox', { name: 'References' })
    await expect(refs.getByRole('option').first()).toContainText('shared.')
    await page.keyboard.press('Enter')
    await expect(image).toHaveValue('redis:${{shared.')
    await refs.getByRole('option').filter({ hasText: 'REGION' }).click()
    await expect(image).toHaveValue('redis:${{shared.REGION}}')
    await expect(image).toBeFocused()
    await expect(cache.getByText('Resolves to redis:eu-west')).toBeVisible()
    // staged, the sheet's header and the card show the name resolved; the field alone shows it as written
    await cache.getByRole('button', { name: 'Stage changes' }).click()
    // under the name: the field's own line says the same
    const header = cache.locator('[data-slot=sheet-description]').getByText('redis:eu-west', { exact: true })
    await expect(header).toBeVisible()
    await header.hover()
    await expect(tooltip('Written as redis:${{shared.REGION}}')).toBeVisible()
    await expect(image).toHaveValue('redis:${{shared.REGION}}')
    // the first Escape closes the tooltip, the second the sheet
    await page.keyboard.press('Escape')
    await expect(tooltip('Written as')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(cache).toBeHidden()
    await expect(serviceCard(page, 'cache').getByText('redis:eu-west', { exact: true })).toBeVisible()
  } finally {
    const [, cacheId] = made.services
    await call(page, 'services.update', {
      id: cacheId,
      change: { section: 'source', value: { type: 'image', image: 'redis:8-alpine' } },
    })
    for (const key of ['GREETING', 'AUTH']) await call(page, 'variables.remove', { target: dbVars, key })
    await call(page, 'changes.discardShared', { projectId: one })
  }
})
