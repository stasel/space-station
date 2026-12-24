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
      // the session key of a plain-HTTP session goes along, as the panel's own client sends it (lib/session-key.ts)
      const key = localStorage.getItem('space-station.session-key')
      const r = await fetch(`/api/trpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { 'x-space-station-key': key } : {}) },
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
    const key = localStorage.getItem('space-station.session-key')
    const r = await fetch(url, { headers: key ? { 'x-space-station-key': key } : {} })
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

/** Closes the service sheet by its Close button, as a mouse user does. */
export async function closeSheet(sheet: Locator): Promise<void> {
  await sheet.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(sheet).toBeHidden()
}

/**
 * A toast, by its text. Their region is called "Notifications" and the key that opens it ("Notifications alt+T"), which
 * tells it from the Settings section named Notifications.
 */
export function toast(page: Page, text: string | RegExp): Locator {
  return page
    .getByRole('region', { name: /^Notifications \S/ })
    .getByRole('listitem')
    .filter({ hasText: text })
}

/**
 * Stages a service from a Docker image through the New service dialog of a project. Continue really pulls the image
 * (a registry that fails leaves the copy Docker has, with a warning), so the wait is PULL_TIMEOUT; specs that only
 * test the dialog answer the pull in the browser instead (`stubImagePull`). `configure` fills in the settings step.
 * Returns the new service's sheet, which opens by itself on the Environment tab.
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
  await expect(sheet.getByRole('tab', { name: 'Environment', selected: true })).toBeVisible()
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
 * Expects the text behind an info button (InfoTip, named "About …"): reaching the button with Tab shows it in a
 * tooltip, and Enter hides it again, so the tooltip covers nothing the test goes on to click. Only Tab opens it on
 * focus (useTapTooltip): the button is focused, left with Shift+Tab and reached again with Tab.
 */
export async function expectInfo(button: Locator, text: string | RegExp): Promise<void> {
  // by its text: the tooltip of what Shift+Tab passed through may still be fading out
  const tip = button.page().getByRole('tooltip').filter({ hasText: text })
  await button.focus()
  await button.press('Shift+Tab')
  await button.page().keyboard.press('Tab')
  await expect(button).toBeFocused()
  await expect(tip).toContainText(text)
  await button.press('Enter')
  await expect(tip).toBeHidden()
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
  return page.getByRole('region', { name: 'Host ports and the proxy listen on every interface, past ufw' })
}

/**
 * Answers a tRPC query in this page with `data` instead of the server's answer, for as long as the page lives
 * (refetches included) or until `endStubs`: for a state the e2e panel cannot reach, such as a saved DNS key, which
 * only a provider that accepts the token gives. `data` is read for every answer, so a test can change it (push to an
 * array) and the next refetch shows that; a function gives it instead, and may wait first, to hold the answer back.
 * A function is given the query's input, to answer each input its own way. A request with nothing but stubbed
 * queries never reaches the server, so a stubbed `github.*` query asks GitHub nothing.
 */
export async function stubQuery(page: Page, path: string, data: unknown): Promise<void> {
  await answerQuery(page, path, async (input) => ({
    result: { data: typeof data === 'function' ? await data(input) : data },
  }))
}

/**
 * Answers a tRPC mutation in this page with what `answer` gives for its input, like `stubQuery` (the same route), so
 * the server never runs it: for a mutation a test must not let the e2e panel carry out, such as a cleanup, which
 * would reach the machine's own Docker.
 */
export async function stubMutation(
  page: Page,
  path: string,
  answer: (input: unknown) => unknown,
): Promise<void> {
  await answerQuery(page, path, async (input) => ({ result: { data: await answer(input) } }))
}

/** tRPC's JSON-RPC code and HTTP status of the refusals `failQuery` gives. */
const REFUSALS = {
  BAD_REQUEST: { code: -32600, httpStatus: 400 },
  NOT_FOUND: { code: -32004, httpStatus: 404 },
}

/**
 * Answers a tRPC query in this page with a refusal saying `message`: BAD_REQUEST unless `code` says otherwise (both
 * are not retried).
 */
export async function failQuery(
  page: Page,
  path: string,
  message: string,
  code: keyof typeof REFUSALS = 'BAD_REQUEST',
): Promise<void> {
  const { code: rpcCode, httpStatus } = REFUSALS[code]
  await answerQuery(page, path, async () => ({
    error: { message, code: rpcCode, data: { code, httpStatus, path } },
  }))
}

/**
 * Ends this page's stubbed answers, and its other routes with them: the server answers again, as `query` and `call`
 * need to see its own data (they fetch in the page). Use this rather than page.unrouteAll, which would leave the page
 * unable to take new stubs.
 */
export async function endStubs(page: Page): Promise<void> {
  stubs.delete(page)
  await page.unrouteAll({ behavior: 'ignoreErrors' })
}

/** Answers one query, given its input (undefined for none). */
type Answer = (input: unknown) => Promise<unknown>

/**
 * Each page's stubbed answers, by procedure. One route per page gives them all: queries are usually batched, and only
 * one route can answer a request, so a route per procedure would lose all but one of the answers in a batch.
 */
const stubs = new WeakMap<Page, Map<string, Answer>>()

async function answerQuery(page: Page, path: string, answer: Answer): Promise<void> {
  const known = stubs.get(page)
  if (known) {
    known.set(path, answer)
    return
  }
  const answers = new Map([[path, answer]])
  stubs.set(page, answers)
  await page.route(/\/api\/trpc\//, async (route) => {
    const url = new URL(route.request().url())
    const paths = decodeURIComponent(url.pathname.replace('/api/trpc/', '')).split(',')
    // nothing stubbed in this request: on to the page's other routes, or the server
    if (!paths.some((p) => answers.has(p))) return route.fallback()
    // mutations batched with a stubbed one: sending the batch on would run the stubbed one on the server too
    if (route.request().method() === 'POST' && !paths.every((p) => answers.has(p))) return route.abort()
    const batched = url.searchParams.has('batch')
    // a GET's inputs are JSON in `input`, a mutation's (POST) are its body: one object by index when batched
    const raw =
      route.request().method() === 'POST' ? route.request().postData() : url.searchParams.get('input')
    const inputs: unknown = raw ? JSON.parse(raw) : undefined
    const inputOf = (i: number) => (batched ? (inputs as Record<string, unknown> | undefined)?.[i] : inputs)
    const answered = async (results: unknown[]) => {
      // only the stubbed answers change; the rest are the server's
      for (const [i, p] of paths.entries()) {
        const stubbed = answers.get(p)
        if (stubbed) results[i] = await stubbed(inputOf(i))
      }
      return batched ? results : results[0]
    }
    // all stubbed: the server is not asked (it might ask GitHub or a DNS provider)
    if (paths.every((p) => answers.has(p))) {
      const json = await answered(paths.map(() => null))
      const failed = (batched ? (json as unknown[]) : [json]).some((r) => (r as { error?: unknown }).error)
      return route.fulfill({ status: failed ? (batched ? 207 : 400) : 200, json })
    }
    const response = await route.fetch()
    const results = batched ? await response.json() : [await response.json()]
    await route.fulfill({ response, json: await answered(results) })
  })
}

/** A layer of a pull as `images.pull` reports it (PullLayer in apps/server/src/engine/images.ts). */
export interface PullLayer {
  id: string
  status: string
  current: number | null
  total: number | null
}

/** How `stubImagePull` answers the pulls of one image. */
export interface StubbedPull {
  /** What the image declares (the dialog fills in from it); nothing by default, like an image without EXPOSE. */
  image?: Partial<{
    id: string
    exposedPorts: { port: number; protocol: 'tcp' | 'udp' }[]
    volumes: string[]
    hasHealthcheck: boolean
    user: string
  }>
  /** The registry's message: the pull "failed" and the copy on the server is used, with a warning. */
  fallback?: string
  /** The pull fails with this message (the server says "Cannot pull <ref>: <reason>"). */
  error?: string
  /** Progress snapshots sent first, in order. */
  progress?: PullLayer[][]
  /** When given, the answer waits for it (after the progress): a test then sees the pull running. */
  until?: Promise<unknown>
}

/** What the page did with the stubbed pulls of an image. */
export interface PullLog {
  /** Pulls the page started, and those it stopped before the answer (Cancel pull, the dialog closed, a tab). */
  started: number
  stopped: number
}

/** "nginx" → "nginx:latest", as the server names what it pulled. */
function withTag(ref: string): string {
  const r = ref.trim()
  return r.includes('@') || r.lastIndexOf(':') > r.lastIndexOf('/') ? r : `${r}:latest`
}

/** The stubbed pulls of each page, by image (with its tag). */
const pullStubs = new WeakMap<Page, Map<string, StubbedPull & { log: PullLog }>>()

/**
 * Answers the `images.pull` subscription for `image` in this page, as `pull` says, so a spec of the New service
 * dialog never depends on a registry (nor counts against its pull limits). The page's WebSocket still goes to the
 * server: every other message, both ways, passes through. Call it before the page loads (the app opens its WebSocket
 * at once), once per image. Returns what the page did with those pulls.
 */
export async function stubImagePull(page: Page, image: string, pull: StubbedPull = {}): Promise<PullLog> {
  const log: PullLog = { started: 0, stopped: 0 }
  const known = pullStubs.get(page)
  if (known) {
    known.set(withTag(image), { ...pull, log })
    return log
  }
  const pulls = new Map([[withTag(image), { ...pull, log }]])
  pullStubs.set(page, pulls)
  await page.routeWebSocket(
    (url) => url.pathname === '/api/trpc',
    (ws) => {
      const server = ws.connectToServer()
      server.onMessage((m) => ws.send(m))
      /** The stubbed subscriptions of this socket still running, by tRPC id; each ends with its own stop. */
      const running = new Map<string | number, () => void>()
      const send = (message: unknown) => ws.send(JSON.stringify(message))
      /** tRPC's messages are JSON, one or an array of them; true if this one is answered here. */
      const answered = (m: {
        id?: string | number
        method?: string
        params?: { path?: string; input?: unknown }
      }) => {
        if (m.id === undefined) return false
        const id = m.id
        if (m.method === 'subscription.stop') {
          const stop = running.get(id)
          stop?.()
          return stop !== undefined
        }
        if (m.method !== 'subscription' || m.params?.path !== 'images.pull') return false
        const ref = withTag(String((m.params.input as { ref?: unknown } | undefined)?.ref ?? ''))
        const stub = pulls.get(ref)
        if (!stub) return false
        stub.log.started++
        let stopped = false
        running.set(id, () => {
          stopped = true
          running.delete(id)
          stub.log.stopped++
        })
        void (async () => {
          send({ id, result: { type: 'started' } })
          for (const layers of stub.progress ?? [])
            send({ id, result: { type: 'data', data: { type: 'progress', layers } } })
          await stub.until
          if (stopped) return
          running.delete(id)
          if (stub.error !== undefined) {
            send({
              id,
              error: {
                message: stub.error,
                code: -32600,
                data: { code: 'BAD_REQUEST', httpStatus: 400, path: 'images.pull', issues: null },
              },
            })
            return
          }
          const done = {
            type: 'done',
            image: {
              ref,
              id: `sha256:${'0'.repeat(64)}`,
              exposedPorts: [],
              volumes: [],
              hasHealthcheck: false,
              user: '',
              ...stub.image,
            },
            fallback: stub.fallback ?? null,
          }
          send({ id, result: { type: 'data', data: done } })
          send({ id, result: { type: 'stopped' } })
        })()
        return true
      }
      ws.onMessage((raw) => {
        if (typeof raw !== 'string' || raw === 'PING' || raw === 'PONG') return server.send(raw)
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          return server.send(raw)
        }
        const all = (Array.isArray(parsed) ? parsed : [parsed]) as Parameters<typeof answered>[0][]
        const rest = all.filter((m) => !answered(m))
        if (rest.length === all.length) return server.send(raw)
        if (rest.length > 0) server.send(JSON.stringify(rest.length === 1 ? rest[0] : rest))
      })
    },
  )
  return log
}
