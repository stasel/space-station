import { expect, type Page, test } from '@playwright/test'
import { ADMIN, PROJECT, RUN } from './fixtures.ts'
import { call, openProject, openService, query, serviceSheet, stubQuery } from './helpers.ts'

// continues with the project of deploy.spec.ts, where busybox runs (nginx may be gone: delete.spec.ts removes it)

function palette(page: Page) {
  return page.getByRole('dialog', { name: 'Command palette' })
}

const SEARCH = 'Search projects, services, pages and actions'

async function signIn(page: Page): Promise<void> {
  await page.getByLabel('Username').fill(ADMIN.username)
  await page.getByLabel('Password').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

test('Cmd+K (Ctrl+K) opens the palette, and choosing a service opens its sheet', async ({ page }) => {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+K')
  const dialog = palette(page)
  await expect(dialog).toBeVisible()
  const search = dialog.getByRole('combobox', { name: SEARCH })
  await expect(search).toBeFocused()

  await search.fill('busybox')
  // outside its project, a service is listed with the project's name and its status
  const busybox = dialog.getByRole('option', { name: new RegExp(`^busybox ${PROJECT.name}\\b.*\\bOnline$`) })
  await expect(busybox).toBeVisible()
  await expect(dialog.getByRole('option')).toHaveCount(1)
  // the first match is selected, so Enter chooses it
  await expect(busybox).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')

  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}\\?service=busybox$`))
  await expect(serviceSheet(page, 'busybox')).toBeVisible()
})

test('the top bar button opens the palette too, and Escape closes it', async ({ page }) => {
  await openProject(page, PROJECT)
  const trigger = page.getByRole('button', { name: 'Search and run commands' })
  await trigger.click()
  const dialog = palette(page)
  await expect(dialog).toBeVisible()
  // on a project page, the project's actions come first and its services show their status
  await expect(
    dialog.getByRole('option', { name: `New service in ${PROJECT.name}`, exact: true }),
  ).toBeVisible()
  await expect(dialog.getByRole('option', { name: /^busybox\b.*\bOnline$/ })).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  // the focus goes back to the button
  await expect(trigger).toBeFocused()
})

/**
 * Chooses the entry the words select first, by Enter, and waits for the palette to go: out of the page, not only out
 * of sight. A dialog the entry opens hides the palette from the accessibility tree at once (aria-hidden), while the
 * palette still animates out for a few frames, and Radix gives an Escape pressed in those first frames to the palette
 * rather than to the dialog that opened over it. No person presses Escape that fast; a test does.
 */
async function choose(page: Page, words: string, entry: string | RegExp): Promise<void> {
  const dialog = palette(page)
  await dialog.getByRole('combobox', { name: SEARCH }).fill(words)
  const option =
    typeof entry === 'string'
      ? dialog.getByRole('option', { name: entry, exact: true })
      : dialog.getByRole('option', { name: entry })
  await expect(option).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Command palette', includeHidden: true })).toHaveCount(0)
}

test('after an entry is chosen from a page, the focus goes back where it was, or to the heading of the page it opened', async ({
  page,
}) => {
  await openProject(page, PROJECT)
  const trigger = page.getByRole('button', { name: 'Search and run commands' })

  // an action that opens a dialog: once it is closed, the focus is back on what had it before the palette
  await trigger.click()
  await choose(page, 'new project', 'New project')
  const newProject = page.getByRole('dialog', { name: 'New project' })
  await expect(newProject).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(newProject).toBeHidden()
  await expect(trigger).toBeFocused()

  // a service of the open project, whose sheet opens over the page: the same once the sheet is closed
  await trigger.click()
  await choose(page, 'busybox', /^busybox\b/)
  const sheet = serviceSheet(page, 'busybox')
  await expect(sheet).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(trigger).toBeFocused()

  // a page: its heading, so that the next Tab goes on from the top of that page rather than from the sidebar
  await trigger.click()
  await choose(page, 'net', 'Networks')
  await expect(page).toHaveURL(/\/networks$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Networks' })).toBeFocused()
  // a project, from there
  await page.keyboard.press('ControlOrMeta+K')
  await choose(page, PROJECT.name, PROJECT.name)
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}$`))
  await expect(page.getByRole('heading', { level: 1, name: PROJECT.name })).toBeFocused()
})

test('after an entry is chosen from a service sheet, the focus goes back into it, or to the page it opened', async ({
  page,
}) => {
  const sheet = await openService(page, PROJECT, 'busybox')
  const tab = sheet.getByRole('tab', { name: 'Logs' })
  await tab.click()
  await expect(tab).toBeFocused()

  // an action that opens a dialog over the sheet: once it is closed, the focus is back on the tab
  await page.keyboard.press('ControlOrMeta+K')
  await choose(page, 'new service', `New service in ${PROJECT.name}`)
  const newService = page.getByRole('dialog', { name: 'New service' })
  await expect(newService).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(newService).toBeHidden()
  await expect(sheet).toBeVisible()
  await expect(tab).toBeFocused()

  // a page elsewhere: the sheet goes with the project page, and the focus goes to the new page's heading
  await page.keyboard.press('ControlOrMeta+K')
  await choose(page, 'dom', 'Domains')
  await expect(page).toHaveURL(/\/domains$/)
  await expect(sheet).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeFocused()
})

test('the staged-changes review chosen from the palette gives the focus back to where it was, or to the heading', async ({
  page,
}) => {
  // a change to review: a new service, staged and never deployed, so nothing of it reaches Docker
  await page.goto('/projects')
  const project = await query<{ id: string }>(page, 'projects.get', { slug: PROJECT.slug })
  const source = { type: 'image', image: 'busybox:1.37' }
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: project.id,
    name: 'palette-review',
    source,
  })
  try {
    await openProject(page, PROJECT)
    const review = page.getByRole('dialog', { name: 'Review staged changes' })
    const entry = `Review staged changes in ${PROJECT.name}`

    // on the project page: the review opens over it as the palette goes, and closing it gives the focus back to the
    // palette's button, not to <body> (the review's own opener was the palette's field)
    const trigger = page.getByRole('button', { name: 'Search and run commands' })
    await trigger.click()
    await choose(page, 'review', entry)
    await expect(review).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(review).toBeHidden()
    await expect(trigger).toBeFocused()

    // from the project's settings page, which it leaves: the button is gone with that page, so the project's heading
    await page.goto(`/projects/${PROJECT.slug}/settings`)
    await expect(page.getByRole('heading', { level: 1, name: 'Project settings' })).toBeVisible()
    await page.getByRole('button', { name: 'Search and run commands' }).click()
    await choose(page, 'review', entry)
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}\\?review=true$`))
    await expect(review).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(review).toBeHidden()
    await expect(page.getByRole('heading', { level: 1, name: PROJECT.name })).toBeFocused()
  } finally {
    await call(page, 'services.discard', { id })
  }
})

test('Enter picks the page or service named, not an action that merely has its letters', async ({ page }) => {
  await openProject(page, PROJECT)
  await page.keyboard.press('ControlOrMeta+K')
  const dialog = palette(page)
  const search = dialog.getByRole('combobox', { name: SEARCH })
  const option = (name: string) => dialog.getByRole('option', { name, exact: true })

  // "net" is in "NEw projecT" and "NEw servicE in …", and the actions come first in the list: Networks all the same
  await search.fill('net')
  await expect(option('Networks')).toHaveAttribute('aria-selected', 'true')
  await expect(dialog.getByRole('option').first()).toHaveAccessibleName('Networks')
  // "dom" is in "shareD variables envirOnMent": Domains
  await search.fill('dom')
  await expect(option('Domains')).toHaveAttribute('aria-selected', 'true')
  // stray letters of Sign out ("LOG ouT lOgout") and nothing else: nothing to run, rather than signing out
  await search.fill('logto')
  await expect(option('Sign out')).toHaveCount(0)
  await expect(dialog.getByText('No results found.')).toBeVisible()
  // its words still find it
  await search.fill('sign')
  await expect(option('Sign out')).toHaveAttribute('aria-selected', 'true')

  await search.fill('net')
  await expect(option('Networks')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(/\/networks$/)
})

test("Project settings opens the open project's settings page", async ({ page }) => {
  await openProject(page, PROJECT)
  await page.keyboard.press('ControlOrMeta+K')
  const dialog = palette(page)
  const search = dialog.getByRole('combobox', { name: SEARCH })
  const option = dialog.getByRole('option', { name: `Project settings in ${PROJECT.name}`, exact: true })
  // by its name, and by what the page holds
  for (const words of ['project settings', 'rename', 'export']) {
    await search.fill(words)
    await expect(option).toHaveAttribute('aria-selected', 'true')
  }
  // the Settings page still comes first for its own name
  await search.fill('settings')
  await expect(dialog.getByRole('option').first()).toHaveAccessibleName('Settings')
  await expect(option).toBeVisible()

  await search.fill('project settings')
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}/settings$`))
  await expect(page.getByRole('heading', { level: 1, name: 'Project settings' })).toBeVisible()
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue(PROJECT.name)
})

test("finds Space station's address, a section of the Domains page, by its words, and goes there", async ({
  page,
}) => {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  // Domains of its own, HTTP only, removed again: their cards and the proxy's sit above the section, so that on a
  // short window it is below the fold. With no domain, one line of hint is all there is above it.
  const domains: string[] = []
  try {
    for (const name of [`palette-${RUN}.localhost`, `palette2-${RUN}.localhost`]) {
      const { id } = await call<{ id: string }>(page, 'domains.create', {
        name,
        certMode: 'http',
        credentialId: null,
      })
      domains.push(id)
    }

    await page.keyboard.press('ControlOrMeta+K')
    const dialog = palette(page)
    const search = dialog.getByRole('combobox', { name: SEARCH })
    const option = dialog.getByRole('option', { name: 'Space station address', exact: true })
    // its own name, and the words people look for it by
    for (const words of ['address', 'hostname', 'own name', 'dns name', 'subdomain']) {
      await search.fill(words)
      await expect(option).toHaveAttribute('aria-selected', 'true')
    }
    // the Domains page itself still comes first for its name
    await search.fill('domain')
    await expect(dialog.getByRole('option').first()).toHaveAccessibleName('Domains')
    await expect(option).toBeVisible()

    // short, so the section is below the fold until something scrolls to it
    await page.setViewportSize({ width: 1280, height: 360 })
    await search.fill('address')
    await page.keyboard.press('Enter')
    await expect(dialog).toBeHidden()
    await expect(page).toHaveURL(/\/domains#space-station-address$/)
    const heading = page.getByRole('heading', { level: 2, name: 'Space station address' })
    await expect(heading).toBeInViewport()
    // the focus lands there, as it does for a link to it
    await expect(heading).toBeFocused()

    // chosen again at that same URL, which the router leaves alone: it shows the section all the same, focus and all
    // (the document scrolls, not the app's main; at its top the domains above the section are on screen, and nothing
    // has the focus)
    await page.locator('html').evaluate((html) => {
      html.scrollTop = 0
    })
    await heading.blur()
    await expect(heading).not.toBeInViewport()
    await expect(heading).not.toBeFocused()
    await page.keyboard.press('ControlOrMeta+K')
    await expect(dialog).toBeVisible()
    await search.fill('address')
    await expect(option).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')
    await expect(dialog).toBeHidden()
    await expect(heading).toBeInViewport()
    await expect(heading).toBeFocused()
  } finally {
    for (const id of domains) await call(page, 'domains.delete', { id })
  }
})

test('finds every service of every project, not only the first few of each', async ({ page }) => {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  // A project of its own with seven staged services, never deployed: nothing of it reaches Docker. The project
  // cards and the projects list carry only the first six services of a project.
  const other = { name: `E2E ${RUN} more`, slug: `e2e-${RUN}-more` }
  const { id } = await call<{ id: string }>(page, 'projects.create', other)
  const staged: string[] = []
  try {
    for (const name of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf']) {
      const source = { type: 'image', image: 'busybox:1.37' }
      staged.push((await call<{ id: string }>(page, 'services.create', { projectId: id, name, source })).id)
    }

    await page.keyboard.press('ControlOrMeta+K')
    const dialog = palette(page)
    await dialog.getByRole('combobox', { name: SEARCH }).fill('golf')
    // the seventh
    const golf = dialog.getByRole('option', { name: new RegExp(`^golf ${other.name} Not deployed$`) })
    await expect(golf).toBeVisible()
    await golf.click()

    await expect(dialog).toBeHidden()
    await expect(page).toHaveURL(new RegExp(`/projects/${other.slug}\\?service=golf$`))
    await expect(serviceSheet(page, 'golf')).toBeVisible()
  } finally {
    for (const service of staged) await call(page, 'services.discard', { id: service })
    await call(page, 'projects.delete', { id, confirm: other.slug })
  }
})

test('the highlight follows the first entry as the services arrive, until it is moved', async ({ page }) => {
  await page.goto('/projects')
  // Two projects of their own whose names have "golf" in them, and in one a staged service called golf, never
  // deployed: until the services arrive the projects are all "golf" finds, then the service ranks first
  const mini = { name: `E2E ${RUN} mini golf`, slug: `e2e-${RUN}-mini-golf` }
  const crazy = { name: `E2E ${RUN} crazy golf`, slug: `e2e-${RUN}-crazy-golf` }
  // the first has a service staged, which its entry says
  const entryOf = (p: typeof mini) => (p === mini ? `${p.name} (staged changes)` : p.name)
  const GOLF_PROJECT = new RegExp(`^E2E ${RUN} (mini golf \\(staged changes\\)|crazy golf)$`)
  const ids: string[] = []
  let service = ''
  try {
    for (const p of [mini, crazy]) ids.push((await call<{ id: string }>(page, 'projects.create', p)).id)
    const source = { type: 'image', image: 'busybox:1.37' }
    service = (
      await call<{ id: string }>(page, 'services.create', { projectId: ids[0], name: 'golf', source })
    ).id
    const services = await query<unknown>(page, 'projects.allServices')
    // the palette's list of every service, held back until released (and every refetch after it answered at once)
    let release = () => {}
    let held = Promise.resolve()
    const hold = () => {
      held = new Promise<void>((resolve) => {
        release = resolve
      })
    }
    await stubQuery(page, 'projects.allServices', async () => {
      await held
      return services
    })

    /** Opens the palette on a fresh projects page (nothing cached), searches "golf", and returns what it found. */
    const search = async () => {
      hold()
      await page.goto('/projects')
      // the projects are there (the sidebar's query), so only the services are missing
      await expect(page.getByRole('link', { name: crazy.name }).first()).toBeVisible()
      await page.keyboard.press('ControlOrMeta+K')
      const dialog = palette(page)
      await dialog.getByRole('combobox', { name: SEARCH }).fill('golf')
      const options = dialog.getByRole('option')
      const golf = dialog.getByRole('option', { name: new RegExp(`^golf ${mini.name}\\b`) })
      // the two projects first (stray letters of other entries score lower), the first highlighted
      for (const i of [0, 1]) await expect(options.nth(i)).toHaveAccessibleName(GOLF_PROJECT)
      await expect(options.first()).toHaveAttribute('aria-selected', 'true')
      await expect(golf).toHaveCount(0)
      return { options, golf }
    }

    // untouched: once the service is there and ranks first, it is highlighted, and Enter opens it
    let found = await search()
    release()
    await expect(found.options.first()).toHaveAccessibleName(new RegExp(`^golf ${mini.name}\\b`))
    await expect(found.golf).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(new RegExp(`/projects/${mini.slug}\\?service=golf$`))
    await expect(serviceSheet(page, 'golf')).toBeVisible()

    // moved by the user: the highlight stays where it was put when the list changes under it
    found = await search()
    await page.keyboard.press('ArrowDown')
    const second = found.options.nth(1)
    await expect(second).toHaveAttribute('aria-selected', 'true')
    const name = (await second.textContent()) ?? ''
    const chosen = name.includes(crazy.name) ? crazy : mini
    release()
    await expect(found.options.first()).toHaveAccessibleName(new RegExp(`^golf ${mini.name}\\b`))
    await expect(found.golf).toHaveAttribute('aria-selected', 'false')
    await expect(palette(page).getByRole('option', { selected: true })).toHaveAccessibleName(entryOf(chosen))
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(new RegExp(`/projects/${chosen.slug}$`))
  } finally {
    if (service) await call(page, 'services.discard', { id: service })
    for (const [i, id] of ids.entries())
      await call(page, 'projects.delete', { id, confirm: [mini, crazy][i]?.slug })
  }
})

test('signing out in one tab sends the other tabs to sign in, and back after', async ({ browser }) => {
  // a session of its own: signing out ends it, and the other specs go on with theirs
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } })
  try {
    const first = await context.newPage()
    await first.goto('/login')
    await signIn(first)
    await expect(first).toHaveURL(/\/projects$/)

    const second = await context.newPage()
    await openProject(second, PROJECT)
    // its live updates run on that session
    await expect(second.getByRole('link', { name: 'Space station Live' })).toBeVisible()

    await first.keyboard.press('ControlOrMeta+K')
    const dialog = palette(first)
    await dialog.getByRole('combobox', { name: SEARCH }).fill('sign out')
    await dialog.getByRole('option', { name: 'Sign out', exact: true }).click()
    await expect(first).toHaveURL(/\/login$/)

    // the other tab finds out by itself: no click, no reload
    await expect(second).toHaveURL(/\/login\?redirect=/)
    await signIn(second)
    await expect(second).toHaveURL(new RegExp(`/projects/${PROJECT.slug}$`))
    await expect(second.getByRole('heading', { level: 1, name: PROJECT.name })).toBeVisible()
  } finally {
    await context.close()
  }
})
