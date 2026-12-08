/** Page helpers shared by the specs. They find things the way a user does: by role, label and visible text. */
import { type Browser, expect, type Locator, type Page } from '@playwright/test'
import { AUTH_FILE, BASE_URL, DEPLOY_TIMEOUT, PULL_TIMEOUT } from './fixtures.ts'
import { type InstanceState, readState } from './instance.ts'

export interface ProjectRef {
  name: string
  slug: string
}

/**
 * Calls a tRPC mutation from the page, with its session, the way the panel's own client does. Only for test data
 * that would take long to make through the UI.
 */
export async function call<T>(page: Page, path: string, input: unknown): Promise<T> {
  const res = await page.evaluate(
    async ([path, input]) => {
      const r = await fetch(`/api/trpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      })
      return { ok: r.ok, body: await r.text() }
    },
    [path, input] as const,
  )
  if (!res.ok) throw new Error(`${path} failed: ${res.body}`)
  return (JSON.parse(res.body) as { result: { data: T } }).result.data
}

/** Runs a tRPC query from the page, with its session; like `call`, only for test setup and cleanup. */
export async function query<T>(page: Page, path: string, input?: unknown): Promise<T> {
  const url = `/api/trpc/${path}${input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`}`
  const res = await page.evaluate(async (url) => {
    const r = await fetch(url)
    return { ok: r.ok, body: await r.text() }
  }, url)
  if (!res.ok) throw new Error(`${path} failed: ${res.body}`)
  return (JSON.parse(res.body) as { result: { data: T } }).result.data
}

/** Where the e2e panel's managed Caddy publishes HTTP and HTTPS: the free ports e2e/server.ts picked. */
export function caddyPorts(): InstanceState['caddyPorts'] {
  const ports = readState()?.caddyPorts
  if (!ports) throw new Error('The e2e panel recorded no Caddy ports: is e2e/server.ts running?')
  return ports
}

/** Creates a project through the New project dialog and ends on its page. */
export async function createProject(page: Page, project: ProjectRef): Promise<void> {
  await page.goto('/projects')
  // the page header has the button, and so does the empty state while there are no projects
  await page.getByRole('button', { name: 'New project' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New project' })
  await dialog.getByLabel('Name', { exact: true }).fill(project.name)
  // the slug follows the name
  await expect(dialog.getByLabel('Slug', { exact: true })).toHaveValue(project.slug)
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: project.name })).toBeVisible()
}

export async function openProject(page: Page, project: ProjectRef): Promise<void> {
  await page.goto(`/projects/${project.slug}`)
  await expect(page.getByRole('heading', { level: 1, name: project.name })).toBeVisible()
}

/** A service's card on the project canvas. */
export function serviceCard(page: Page, name: string): Locator {
  return page.getByRole('button').filter({ has: page.getByText(name, { exact: true }) })
}

/**
 * Waits for the first deployment of a service to finish and expects its card to say Online. A failed deployment
 * ends the wait at once instead of after the whole timeout.
 */
export async function expectOnline(page: Page, name: string): Promise<void> {
  const card = serviceCard(page, name)
  await expect(card).toContainText(/Online|Deploy failed/, { timeout: DEPLOY_TIMEOUT })
  await expect(card).toContainText('Online', { timeout: 1_000 })
}

/** The side sheet of a service; its title is the service's name followed by its status. */
export function serviceSheet(page: Page, name: string): Locator {
  return page.getByRole('dialog', { name: new RegExp(`^${name}\\b`) })
}

/** Opens a project and the sheet of one of its services. */
export async function openService(page: Page, project: ProjectRef, name: string): Promise<Locator> {
  await openProject(page, project)
  await serviceCard(page, name).click()
  const sheet = serviceSheet(page, name)
  await expect(sheet).toBeVisible()
  return sheet
}

/**
 * Stages a service from a Docker image through the New service dialog of a project. Continue inspects the image
 * (pulling it when Docker doesn't have it yet); `configure` fills in the settings step. Returns the new service's
 * sheet, which opens by itself on the Variables tab.
 */
export async function stageImageService(
  page: Page,
  project: ProjectRef,
  image: string,
  name: string,
  configure?: (dialog: Locator) => Promise<void>,
): Promise<Locator> {
  await openProject(page, project)
  await page.getByRole('button', { name: 'New service' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New service' })
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill(image)
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(name, { timeout: PULL_TIMEOUT })
  await configure?.(dialog)
  await dialog.getByRole('button', { name: 'Stage service' }).click()
  await expect(dialog).toBeHidden()
  const sheet = serviceSheet(page, name)
  await expect(sheet).toBeVisible()
  await expect(sheet.getByRole('tab', { name: 'Variables', selected: true })).toBeVisible()
  await expect(sheet.getByText('Not deployed yet', { exact: true })).toBeVisible()
  return sheet
}

/** Opens the review of the staged changes with one of the Review buttons and returns the dialog. */
export async function openReview(button: Locator): Promise<Locator> {
  await button.click()
  const review = button.page().getByRole('dialog', { name: 'Review staged changes' })
  await expect(review).toBeVisible()
  return review
}

/** Deploys from the review; the button's label counts the changes, e.g. "Deploy 2 changes". */
export async function deployReviewed(review: Locator, label: string): Promise<void> {
  await review.getByRole('button', { name: label, exact: true }).click()
  await expect(review).toBeHidden()
}

/** A row of a service's deployment list, by its number. */
export function deploymentRow(sheet: Locator, seq: number): Locator {
  return sheet.getByRole('listitem').filter({ has: sheet.page().getByText(`#${seq}`, { exact: true }) })
}

/**
 * Runs `run` with a page of its own, signed in like the tests' pages and on the panel's origin (so `call` and
 * `query` work): for setup and cleanup in beforeAll and afterAll, which have no page.
 */
export async function withSignedInPage(browser: Browser, run: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ baseURL: BASE_URL, storageState: AUTH_FILE })
  try {
    const page = await context.newPage()
    await page.goto('/projects')
    await run(page)
  } finally {
    await context.close()
  }
}

/** The prompt for the server LAN IP above every page while none is set (apps/web/src/components/lan-ip-banner.tsx). */
export function lanIpBanner(page: Page): Locator {
  return page.getByRole('region', { name: 'Host ports and the proxy listen on every interface' })
}
