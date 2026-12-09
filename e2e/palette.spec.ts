import { expect, type Page, test } from '@playwright/test'
import { ADMIN, PROJECT, RUN } from './fixtures.ts'
import { call, openProject, serviceSheet } from './helpers.ts'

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

test("finds Space station's address, a section of the Domains page, by its words, and goes there", async ({
  page,
}) => {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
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
  // (the domains above it are on screen now, and nothing has the focus)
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
    await call(page, 'projects.delete', { id })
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
