import { expect, type Locator, type Page, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import {
  call,
  failQuery,
  openProject,
  query,
  serviceSheet,
  stubImagePull,
  stubMutation,
  stubQuery,
} from './helpers.ts'

/**
 * The forms of the New project and New service dialogs: the dialog's size and tabs, the image combobox (suggestions,
 * keyboard, Escape), the tag picker, the pull behind Continue (progress, Cancel pull, the local copy, a refusal), the
 * GitHub repository suggestions and build fields, the port mappings and HTTP addresses (accessible names, focus,
 * what blocks staging, the Add a domain dialog they open), the variable rows and the icon picker.
 * Nothing here needs the network: Docker Hub's search and tag lists, GitHub's answers and the image pulls are given
 * in the browser, and a registry image's tags are refused by the panel before it asks anyone. Domains are listed and
 * added in the browser too, so the proxy never starts.
 */
const PROJECT = { name: `Forms ${RUN}`, slug: `forms-${RUN}` }

test.describe.configure({ mode: 'serial' })
// the size the suggestions were clipped at
test.use({ viewport: { width: 1280, height: 800 } })

/**
 * Twelve search results, the most the panel asks Docker Hub for. The last has no pull count, as when the daemon's
 * search answered, so it shows its stars.
 */
const RESULTS = Array.from({ length: 12 }, (_, i) => ({
  name: i === 0 ? 'postgres' : `someone/postgres-${i}`,
  description: `PostgreSQL image number ${i}`,
  stars: 1000 - i,
  pulls: i === 11 ? null : i === 0 ? 13_286_955_153 : 1234 * i,
  official: i === 0,
}))
const DAY = 86_400_000
const TAGS = [
  { name: '18-alpine', updatedAt: Date.now() - 2 * DAY },
  { name: '18', updatedAt: Date.now() - 2 * DAY },
  { name: '17-alpine', updatedAt: Date.now() - 9 * DAY },
]
/**
 * nginx's 50 newest tags (the most the panel asks Docker Hub for), newest first: the plain `alpine` comes late, so
 * filtering for it sorts it from far down the list to the top.
 */
const LONG_TAGS = [
  'stable-alpine3.24-perl',
  'stable-alpine-perl',
  'mainline-alpine3.24-perl',
  'mainline-alpine-perl',
  'alpine3.24-perl',
  'alpine-perl',
  '1.31.10-alpine3.24-perl',
  '1.31.10-alpine-perl',
  '1.31-alpine3.24-perl',
  '1.31-alpine-perl',
  '1.30.8-alpine3.24-perl',
  '1.30.8-alpine-perl',
  '1.30-alpine3.24-perl',
  '1.30-alpine-perl',
  '1-alpine3.24-perl',
  '1-alpine-perl',
  'stable-trixie-perl',
  'stable-perl',
  '1.30.8-trixie-perl',
  '1.30.8-perl',
  '1.30-trixie-perl',
  '1.30-perl',
  'stable-alpine3.24',
  'stable-alpine',
  'mainline-alpine3.24',
  'mainline-alpine',
  'alpine3.24',
  'alpine',
  '1.31.10-alpine3.24',
  '1.31.10-alpine',
  '1.31-alpine3.24',
  '1.31-alpine',
  '1.30.8-alpine3.24',
  '1.30.8-alpine',
  '1.30-alpine3.24',
  '1.30-alpine',
  '1-alpine3.24',
  '1-alpine',
  'stable-trixie',
  'stable',
  '1.30.8-trixie',
  '1.30.8',
  '1.30-trixie',
  '1.30',
  'trixie-perl',
  'perl',
  'mainline-trixie-perl',
  'mainline-perl',
  '1.31.10-trixie-perl',
  '1.31.10-perl',
].map((name, i) => ({ name, updatedAt: Date.now() - (10 + i / 100) * DAY }))
const UNREACHABLE = 'Docker Hub is unreachable: type the tag yourself'
const DOMAIN = 'forms.localhost'

/** The JSON body of a tRPC error, as the panel sends it. */
const trpcError = (path: string, message: string) => ({
  error: { message, code: -32600, data: { code: 'BAD_REQUEST', httpStatus: 400, path, issues: null } },
})

/**
 * Answers Docker Hub's lookups in the browser: images.search with RESULTS; images.tags of postgres with TAGS, of
 * nginx with LONG_TAGS, of offline/app with the "unreachable" error and of other Docker Hub images with no tags.
 * Images of other registries go to the panel, which refuses them itself. Both procedures are sent unbatched.
 */
async function stubDockerHub(page: Page): Promise<void> {
  await page.route(/\/api\/trpc\/images\.search\?/, (route) =>
    route.fulfill({ json: { result: { data: RESULTS } } }),
  )
  await page.route(/\/api\/trpc\/images\.tags\?/, (route) => {
    const { image } = JSON.parse(new URL(route.request().url()).searchParams.get('input') ?? '{}') as {
      image?: string
    }
    if (image === 'postgres') return route.fulfill({ json: { result: { data: { tags: TAGS } } } })
    if (image === 'nginx') return route.fulfill({ json: { result: { data: { tags: LONG_TAGS } } } })
    if (image === 'offline/app')
      return route.fulfill({ status: 400, json: trpcError('images.tags', UNREACHABLE) })
    if (image?.startsWith('ghcr.io/')) return route.continue()
    return route.fulfill({ json: { result: { data: { tags: [] } } } })
  })
}

/** A domain as domains.list lists it, on plain HTTP. */
const domainRow = (id: string, name: string) => ({
  id,
  name,
  certMode: 'http',
  credentialId: null,
  credentialLabel: null,
  provider: null,
  certStatus: 'pending',
  certExpiresAt: null,
  certError: null,
  dnsCheckAt: null,
  dnsCheckOk: null,
  dnsCheckMessage: null,
  createdAt: Date.now(),
  scheme: 'http',
  routes: [],
  panel: null,
})

/**
 * Lists one domain (none with `none`), so HTTP addresses can be added, and adds the domain of the Add a domain dialog
 * to the list in the browser too: adding a real domain would start Caddy. Returns the ids the dialog added.
 */
async function stubDomains(page: Page, opts: { none?: boolean } = {}): Promise<string[]> {
  const listed = opts.none ? [] : [domainRow('formsdomain', DOMAIN)]
  const added: string[] = []
  await stubQuery(page, 'domains.list', listed)
  await stubQuery(page, 'domains.create', () => {
    const id = `formsadded${added.length + 1}`
    added.push(id)
    listed.push(domainRow(id, NEW_DOMAIN))
    return { id }
  })
  return added
}

/** The domain the Add a domain dialog adds in these tests. */
const NEW_DOMAIN = 'added.forms.localhost'

/** Adds NEW_DOMAIN in the Add a domain dialog, on the local certificate authority (no DNS key to give). */
async function addDomainInDialog(page: Page): Promise<void> {
  const dialog = page.getByRole('dialog', { name: 'Add a domain' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('radio', { name: /^Local certificate authority/ }).click()
  await dialog.getByRole('textbox', { name: 'Domain', exact: true }).fill(NEW_DOMAIN)
  await dialog.getByRole('button', { name: 'Add domain', exact: true }).click()
  await expect(dialog).toBeHidden()
}

const GH_OWNER = 'octo-e2e'
/** The owner's repositories, as github.ownerRepos answers: most recently pushed first. */
const OWNER_REPOS = (
  [
    ['website', 1],
    ['another', 2],
    ['data-api', 3],
    ['zeta', 5],
    ['alpha', 10],
    ['awesome-repo', 20],
  ] as const
).map(([name, days]) => ({
  fullName: `${GH_OWNER}/${name}`,
  private: false,
  defaultBranch: 'main',
  description: null,
  pushedAt: Date.now() - days * DAY,
}))
const RATE_LIMITED = "GitHub's rate limit is used up for about 12 more minutes."

/**
 * Answers GitHub's lookups in the browser: an owner's repositories with OWNER_REPOS, any repository as a public one
 * whose default branch is main, its branches with main alone. Stubbed requests never reach the server, so none asks
 * GitHub. Returns the GitHub procedures the page asks for, in order.
 */
async function stubGithub(page: Page): Promise<string[]> {
  const asked: string[] = []
  page.on('request', (r) => {
    const m = /\/api\/trpc\/([^?]+)/.exec(r.url())
    for (const p of decodeURIComponent(m?.[1] ?? '').split(',')) if (p.startsWith('github.')) asked.push(p)
  })
  await stubQuery(page, 'github.ownerRepos', OWNER_REPOS)
  await stubQuery(page, 'github.repo', {
    fullName: `${GH_OWNER}/awesome-repo`,
    private: false,
    defaultBranch: 'main',
    description: 'Answered in the browser',
    pushedAt: Date.now() - DAY,
  })
  await stubQuery(page, 'github.branches', [{ name: 'main', sha: 'a'.repeat(40) }])
  return asked
}

/**
 * The line a field with suggestions shows in place of them (a hint, an error): in the list's popover, which is
 * outside the dialog, and in the field's status region, which a screen reader reads out (the list only has options).
 */
async function expectSaid(page: Page, dialog: Locator, text: string): Promise<void> {
  await expect(page.locator('[data-slot=popover-content]')).toContainText(text)
  await expect(dialog.getByRole('status').filter({ hasText: text })).toHaveCount(1)
}

async function openNewService(page: Page): Promise<Locator> {
  await openProject(page, PROJECT)
  await page.getByRole('button', { name: 'New service' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New service' })
  await expect(dialog).toBeVisible()
  return dialog
}

/** Whether the element painted at each point (inset from the element's own top and bottom edge) is inside it. */
function paintedOnTop(el: Locator): Promise<boolean[]> {
  return el.evaluate((node) => {
    const r = node.getBoundingClientRect()
    return [r.top + 4, r.bottom - 4].map((y) =>
      node.contains(node.ownerDocument.elementFromPoint(r.left + r.width / 2, y)),
    )
  })
}

test('the New project dialog labels and describes its fields', async ({ page }) => {
  await page.goto('/projects')
  await page.getByRole('button', { name: 'New project' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New project' })
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(PROJECT.name)
  const slug = dialog.getByRole('textbox', { name: 'Slug', exact: true })
  await expect(slug).toHaveValue(PROJECT.slug)
  await expect(slug).toHaveAccessibleDescription(/^Used in container, network and DNS names/)
  await expect(dialog.getByRole('textbox', { name: 'Description' })).toBeVisible()
  await slug.fill('Not a slug')
  await expect(slug).toHaveAttribute('aria-invalid', 'true')
  // the rule shows only while the slug breaks it, an empty one included: a disabled Create always has its reason
  const rule = '1–32 lowercase letters, digits or dashes; no dash at the start or end.'
  await expect(dialog.getByRole('alert')).toHaveText(rule)
  await slug.fill('')
  await expect(slug).toHaveAttribute('aria-invalid', 'true')
  await expect(dialog.getByRole('alert')).toHaveText(rule)
  await expect(dialog.getByRole('button', { name: 'Create project' })).toBeDisabled()
  await slug.fill(PROJECT.slug)
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await expect(slug).toHaveAttribute('aria-invalid', 'false')
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { level: 1, name: PROJECT.name })).toBeVisible()
})

test('why a new project was refused is gone once its fields are edited', async ({ page }) => {
  await page.goto('/projects')
  await page.getByRole('button', { name: 'New project' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New project' })
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(PROJECT.name)
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(dialog.getByRole('alert')).toHaveText(
    `A project with the slug "${PROJECT.slug}" already exists`,
  )
  await dialog.getByRole('textbox', { name: 'Slug', exact: true }).fill(`${PROJECT.slug}-2`)
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
})

test('the image suggestions are not clipped and are picked with the keyboard', async ({ page }) => {
  await stubDockerHub(page)
  const dialog = await openNewService(page)
  const input = dialog.getByRole('combobox', { name: 'Docker image' })
  await expect(input).toBeFocused()
  await input.fill('postgres')

  // a popover above the dialog: in a portal, so not inside the dialog's scrolling body
  const list = page.getByRole('listbox', { name: 'Docker Hub images' })
  await expect(list).toBeVisible()
  await expect(list.getByRole('option')).toHaveCount(RESULTS.length)
  await expect(input).toHaveAttribute('aria-expanded', 'true')
  await expect(input).toHaveAttribute('aria-controls', (await list.getAttribute('id')) ?? 'none')
  const scroller = list.locator('..')
  await expect(scroller).toBeInViewport({ ratio: 1 })
  expect(await paintedOnTop(scroller)).toEqual([true, true])

  // the input keeps the focus; the arrows move the highlight, which wraps around
  const options = list.getByRole('option')
  await input.press('ArrowDown')
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await expect(input).toHaveAttribute(
    'aria-activedescendant',
    (await options.first().getAttribute('id')) ?? '',
  )
  await expect(options.first()).toHaveAccessibleName(
    /^postgres\s*, official image\s+PostgreSQL image number 0\s+13B pulls$/,
  )
  // the count is compact; a result without one shows its stars
  await expect(options.first()).toContainText('13B')
  await expect(options.nth(1)).toHaveAccessibleName(/\s1\.2K pulls$/)
  await input.press('ArrowUp')
  const last = options.last()
  await expect(last).toHaveAccessibleName(/\s989 stars$/)
  await expect(last).toHaveAttribute('aria-selected', 'true')
  await expect(options.first()).toHaveAttribute('aria-selected', 'false')
  // the highlighted option scrolls into the list's view
  await expect(last).toBeInViewport({ ratio: 1 })
  expect(await paintedOnTop(last)).toEqual([true, true])
  await expect(input).toBeFocused()

  // Enter picks it instead of submitting the form
  await input.press('Enter')
  await expect(input).toHaveValue(RESULTS[11]?.name ?? '')
  await expect(list).toBeHidden()
  await expect(input).toHaveAttribute('aria-expanded', 'false')
  await expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled()
  // still the first step
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveCount(0)

  // a click picks too, and the list scrolls with the wheel
  await input.fill('postgres')
  await expect(list).toBeVisible()
  await scroller.hover()
  await page.mouse.wheel(0, 400)
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await list.getByRole('option', { name: /^someone\/postgres-5\b/ }).click()
  await expect(input).toHaveValue('someone/postgres-5')
  await expect(list).toBeHidden()
})

test('the first Escape closes only the suggestions, the next one the dialog', async ({ page }) => {
  await stubDockerHub(page)
  const dialog = await openNewService(page)
  const input = dialog.getByRole('combobox', { name: 'Docker image' })
  await input.fill('postgres')
  const list = page.getByRole('listbox', { name: 'Docker Hub images' })
  await expect(list).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expect(dialog).toBeVisible()
  await expect(input).toHaveValue('postgres')
  await expect(input).toBeFocused()

  // the arrows bring the list back
  await input.press('ArrowDown')
  await expect(list).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('the tag picker lists the newest tags, explains why it has none, and takes a typed tag', async ({
  page,
}) => {
  await stubDockerHub(page)
  const dialog = await openNewService(page)
  const input = dialog.getByRole('combobox', { name: 'Docker image' })
  const tag = dialog.getByRole('combobox', { name: 'Tag' })
  const suggestions = page.getByRole('listbox', { name: 'Docker Hub images' })
  await expect(tag).toBeDisabled()

  await input.fill('postgres')
  await expect(suggestions).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(tag).toHaveText('latest')
  await tag.click()
  const tags = page.getByRole('listbox')
  await expect(tags.getByRole('option')).toHaveText([
    '18-alpine, pushed 2 days ago',
    '18, pushed 2 days ago',
    '17-alpine, pushed 9 days ago',
  ])
  await tags.getByRole('option', { name: /^18-alpine/ }).click()
  await expect(input).toHaveValue('postgres:18-alpine')
  await expect(tag).toHaveText('18-alpine')

  // typing image:tag by hand still works, and the picker follows
  await input.fill('postgres:16.4-bookworm')
  await expect(tag).toHaveText('16.4-bookworm')

  // a typed tag the list doesn't have
  await tag.click()
  await page.getByPlaceholder('Search, or type a tag').fill('15.10')
  await page.getByRole('option', { name: 'Use 15.10' }).click()
  await expect(input).toHaveValue('postgres:15.10')

  // Docker Hub unreachable: the reason, and a typed tag still works
  await input.fill('offline/app')
  await expect(suggestions).toBeVisible()
  // opening the picker closes the suggestions
  await tag.click()
  await expect(suggestions).toBeHidden()
  await expect(page.getByText(UNREACHABLE)).toBeVisible()
  await page.getByPlaceholder('Search, or type a tag').fill('v2')
  await page.keyboard.press('Enter')
  await expect(input).toHaveValue('offline/app:v2')

  // another registry: the panel refuses it without asking anyone
  await input.fill('ghcr.io/owner/app:1.0')
  await expect(tag).toHaveText('1.0')
  await tag.click()
  await expect(
    page.getByText('Tags are listed for Docker Hub images only, not ghcr.io: type the tag yourself'),
  ).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await expect(input).toHaveValue('ghcr.io/owner/app:1.0')
})

test('filtering a long tag list keeps the highlighted tag, the one Enter picks, in sight', async ({
  page,
}) => {
  await stubDockerHub(page)
  const dialog = await openNewService(page)
  const input = dialog.getByRole('combobox', { name: 'Docker image' })
  await input.fill('nginx')
  await expect(page.getByRole('listbox', { name: 'Docker Hub images' })).toBeVisible()
  await page.keyboard.press('Escape')
  await dialog.getByRole('combobox', { name: 'Tag' }).click()
  const tags = page.getByRole('listbox')
  await expect(tags.getByRole('option')).toHaveCount(LONG_TAGS.length)
  // at once, like a paste: the list filters and sorts in one go
  await page.getByPlaceholder('Search, or type a tag').fill('alpine')
  const highlighted = tags.getByRole('option', { selected: true })
  await expect(highlighted).toHaveText(/^alpine, pushed/)
  await expect(highlighted).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Enter')
  await expect(input).toHaveValue('nginx:alpine')
})

test('Continue pulls the image with its progress, and Cancel pull stops it with the text and the focus kept', async ({
  page,
}) => {
  let release = () => {}
  const held = new Promise<void>((done) => {
    release = done
  })
  const nginx = await stubImagePull(page, 'nginx:alpine', {
    progress: [
      [
        { id: 'a1', status: 'Downloading', current: 6_000_000, total: 10_000_000 },
        { id: 'b2', status: 'Pull complete', current: null, total: 2_000_000 },
      ],
    ],
    until: held,
    image: { exposedPorts: [{ port: 80, protocol: 'tcp' }] },
  })
  // a pull that never ends
  const redis = await stubImagePull(page, 'redis:7', { until: new Promise(() => {}) })
  const dialog = await openNewService(page)
  const input = dialog.getByRole('combobox', { name: 'Docker image' })
  await expect(input).toHaveAccessibleDescription(
    /^Continue pulls the image\. Space station pulls without signing in, so pulls from Docker Hub fall under its limit for anonymous pulls, which is low\./,
  )
  await input.fill('nginx:alpine')

  // from the keyboard: Continue turns into Cancel pull and back, and the focus stays on it
  const button = dialog.getByRole('button', { name: 'Continue' })
  await button.focus()
  await page.keyboard.press('Enter')
  const cancel = dialog.getByRole('button', { name: 'Cancel pull' })
  await expect(cancel).toBeFocused()
  // 8 of 12 MB: the layer already pulled counts as downloaded
  const bar = dialog.getByRole('progressbar', { name: 'Pulling nginx:alpine · 1 of 2 layers' })
  await expect(bar).toHaveAttribute('aria-valuenow', '66')
  await expect(dialog.getByText('66%', { exact: true })).toBeVisible()
  // a screen reader hears the quarters, not every tick
  const said = dialog.getByRole('status').filter({ hasText: /Pull/ })
  await expect(said).toHaveText('Pulling nginx:alpine, 50% downloaded')
  // the text stays as it is while the pull runs
  await expect(input).toHaveAttribute('readonly', '')
  await page.keyboard.press('Enter')
  await expect(button).toBeFocused()
  await expect(bar).toBeHidden()
  await expect(said).toHaveText('Pull cancelled')
  await expect(input).toHaveValue('nginx:alpine')
  await expect(input).not.toHaveAttribute('readonly')
  await expect.poll(() => nginx.stopped).toBe(1)
  // still the first step
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveCount(0)

  // before Docker has said how big the layers are, the bar has no value
  await input.fill('redis:7')
  await button.click()
  const waiting = dialog.getByRole('progressbar', { name: 'Pulling redis:7' })
  await expect(waiting).toBeVisible()
  await expect(waiting).not.toHaveAttribute('aria-valuenow')
  // and it does not look full (finished): a segment sweeps across, or with reduced motion a striped bar fades
  const sweep = waiting.locator('[data-state=indeterminate]')
  const look = () =>
    sweep.evaluate((el) => {
      const s = el.ownerDocument.defaultView?.getComputedStyle(el)
      return {
        share: Math.round((el.getBoundingClientRect().width / (el.parentElement?.clientWidth ?? 1)) * 100),
        animation: s?.animationName,
        stripes: s?.backgroundImage.includes('repeating-linear-gradient'),
      }
    })
  expect(await look()).toEqual({ share: 33, animation: 'progress-sweep', stripes: false })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  expect(await look()).toEqual({ share: 100, animation: 'pulse', stripes: true })
  await page.emulateMedia({ reducedMotion: null })
  // the GitHub tab stops the pull, and so does closing the dialog
  await dialog.getByRole('tab', { name: 'GitHub repository' }).click()
  await expect.poll(() => redis.stopped).toBe(1)
  await dialog.getByRole('tab', { name: 'Docker image' }).click()
  await expect(waiting).toBeHidden()
  await expect(input).toHaveValue('redis:7')
  await button.click()
  await expect(waiting).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(() => redis.stopped).toBe(2)
  expect(redis.started).toBe(2)

  // a pull that ends: the next step, filled in from the image
  await page.getByRole('button', { name: 'New service' }).first().click()
  await input.fill('nginx:alpine')
  await button.click()
  await expect(bar).toBeVisible()
  release()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('nginx')
  // the image's ports are listed for reference, not made into mappings
  await expect(dialog.getByRole('list', { name: 'Exposed ports' })).toContainText('80/tcp')
  await expect(dialog.getByRole('group', { name: /^Port mapping/ })).toHaveCount(0)
  await expect(dialog.getByText("Using this server's copy", { exact: false })).toHaveCount(0)
  expect(nginx).toEqual({ started: 2, stopped: 1 })
})

test('a double-click on Continue does what its first click does, and no more', async ({ page }) => {
  const nginx = await stubImagePull(page, 'nginx:alpine', { until: new Promise(() => {}) })
  await stubGithub(page)
  const creates: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('services.create')) creates.push(r.url())
  })
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  const bar = dialog.getByRole('progressbar', { name: 'Pulling nginx:alpine' })

  // its second click lands on Cancel pull, which the first click made of it: the pull goes on
  await dialog.getByRole('button', { name: 'Continue' }).dblclick()
  const cancel = dialog.getByRole('button', { name: 'Cancel pull' })
  await expect(cancel).toBeVisible()
  await expect(bar).toBeVisible()
  await expect.poll(() => nginx.started).toBe(1)
  // and a double-click on Cancel pull does not start the pull again
  await cancel.dblclick()
  await expect(bar).toBeHidden()
  await expect(dialog.getByRole('button', { name: 'Continue' })).toBeVisible()
  await expect.poll(() => nginx.stopped).toBe(1)

  // the GitHub tab's Continue turns into Stage service at once: its second click stages nothing
  await dialog.getByRole('tab', { name: 'GitHub repository' }).click()
  const repo = dialog.getByRole('combobox', { name: 'Repository' })
  await repo.fill(`${GH_OWNER}/awesome-repo`)
  await repo.press('Enter')
  await expect(dialog.getByRole('combobox', { name: 'Branch' })).toHaveText(/main/)
  await dialog.getByRole('button', { name: 'Continue' }).dblclick()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('awesome-repo')
  // a staging would have disabled it at once, then closed the dialog
  await expect(dialog.getByRole('button', { name: 'Stage service' })).toBeEnabled()
  expect(creates).toEqual([])
  expect(nginx).toEqual({ started: 1, stopped: 1 })
})

test('Cancel pull held down as the pull answers does nothing when let go: the answer stands', async ({
  page,
}) => {
  let answerNope = () => {}
  const nopeAnswers = new Promise<void>((done) => {
    answerNope = done
  })
  let answerNginx = () => {}
  const nginxAnswers = new Promise<void>((done) => {
    answerNginx = done
  })
  const REFUSED = 'Cannot pull nope:latest: pull access denied for nope, repository does not exist'
  const nope = await stubImagePull(page, 'nope', { error: REFUSED, until: nopeAnswers })
  const nginx = await stubImagePull(page, 'nginx:alpine', { until: nginxAnswers })
  let answerMissing = () => {}
  const missingAnswers = new Promise<void>((done) => {
    answerMissing = done
  })
  const MISSING = 'Cannot pull missing:1: manifest for missing:1 not found'
  const missing = await stubImagePull(page, 'missing:1', { error: MISSING, until: missingAnswers })
  const creates: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('services.create')) creates.push(r.url())
  })
  const dialog = await openNewService(page)
  const input = dialog.getByRole('combobox', { name: 'Docker image' })
  const button = dialog.getByRole('button', { name: 'Continue' })
  const cancel = dialog.getByRole('button', { name: 'Cancel pull' })
  /** Presses the mouse button down on `target`, without letting go. */
  const pressOn = async (target: Locator) => {
    const box = await target.boundingBox()
    if (!box) throw new Error('not on screen')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
  }

  // the pull fails while Cancel pull is held: the button is Continue again under the pointer, and letting go does
  // not start the pull again
  await input.fill('nope')
  await button.click()
  await pressOn(cancel)
  answerNope()
  await expect(dialog.getByRole('alert')).toHaveText(REFUSED)
  await expect(button).toBeEnabled()
  await page.mouse.up()
  await expect(dialog.getByRole('progressbar')).toHaveCount(0)
  await expect(dialog.getByRole('alert')).toHaveText(REFUSED)
  expect(nope).toEqual({ started: 1, stopped: 0 })
  // a click of its own does
  await button.click()
  await expect.poll(() => nope.started).toBe(2)
  await expect(dialog.getByRole('alert')).toHaveText(REFUSED)

  // the same from the keyboard: Space clicks as it comes up, and the pull failed while it was down. The button that
  // has the focus is Continue by then, and the key coming up does not start the pull again
  await input.fill('missing:1')
  await button.click()
  await cancel.focus()
  await page.keyboard.down('Space')
  answerMissing()
  await expect(dialog.getByRole('alert')).toHaveText(MISSING)
  await expect(button).toBeFocused()
  await page.keyboard.up('Space')
  await expect(dialog.getByRole('progressbar')).toHaveCount(0)
  await expect(dialog.getByRole('alert')).toHaveText(MISSING)
  expect(missing).toEqual({ started: 1, stopped: 0 })
  // a press of its own does
  await page.keyboard.press('Space')
  await expect.poll(() => missing.started).toBe(2)
  await expect(dialog.getByRole('alert')).toHaveText(MISSING)

  // the pull ends while Cancel pull is held: Stage service takes its place under the pointer, and letting go stages
  // nothing (a staging would disable it at once, then close the dialog)
  await input.fill('nginx:alpine')
  await button.click()
  await pressOn(cancel)
  answerNginx()
  const stage = dialog.getByRole('button', { name: 'Stage service' })
  await expect(stage).toBeEnabled()
  await page.mouse.up()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('nginx')
  await expect(stage).toBeEnabled()
  expect(creates).toEqual([])
  expect(nginx).toEqual({ started: 1, stopped: 0 })
  // nor did it say the pull was cancelled
  await expect(dialog.getByRole('status').filter({ hasText: 'Pull cancelled' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
})

test("a failed pull goes on with the server's copy and a warning, or says why on the first step", async ({
  page,
}) => {
  const RATE_LIMIT = 'toomanyrequests: You have reached your pull rate limit'
  const REFUSED = 'Cannot pull nope:latest: pull access denied for nope, repository does not exist'
  await stubImagePull(page, 'nginx:alpine', { fallback: RATE_LIMIT })
  await stubImagePull(page, 'nope', { error: REFUSED })
  const typo = await stubImagePull(page, 'postgres 17', { error: 'asked the server' })
  const dialog = await openNewService(page)
  const input = dialog.getByRole('combobox', { name: 'Docker image' })
  const button = dialog.getByRole('button', { name: 'Continue' })

  // no reference Docker could pull: said at the field, and never sent (checked once the next pull has answered,
  // which goes over the same WebSocket)
  await input.fill('postgres 17')
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(input).toHaveAccessibleDescription(/^Not a valid image reference: write it like postgres:17/)
  await expect(button).toBeDisabled()
  await input.press('Enter')
  await expect(dialog.getByRole('progressbar')).toHaveCount(0)

  // neither the registry nor the server has it: the reason, on the first step
  await input.fill('nope')
  await button.click()
  await expect(dialog.getByRole('alert')).toHaveText(REFUSED)
  expect(typo.started).toBe(0)
  await expect(input).not.toHaveAttribute('aria-invalid', 'true')
  await expect(input).toHaveValue('nope')
  await expect(button).toBeEnabled()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveCount(0)

  // the registry fails, the server has a copy: the next step, with the registry's reason
  await input.fill('nginx:alpine')
  await button.click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('nginx')
  const warning = dialog.getByRole('alert').filter({ hasText: "Using this server's copy of nginx:alpine" })
  await expect(warning).toContainText(`The pull failed: ${RATE_LIMIT}`)
  // the earlier refusal is gone
  await expect(dialog.getByText(REFUSED)).toHaveCount(0)
})

test('the port mappings name their controls and flag a host port used twice', async ({ page }) => {
  await stubImagePull(page, 'nginx:alpine')
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('nginx')
  await expect(
    dialog.getByText(
      'The image exposes no ports: map the port your app listens on below, or give it an HTTP address.',
      { exact: true },
    ),
  ).toBeVisible()
  const stage = dialog.getByRole('button', { name: 'Stage service' })

  // one line per mapping; the host port follows the container port while they are the same
  await dialog.getByRole('button', { name: 'Add port mapping' }).click()
  await dialog
    .getByRole('group', { name: 'New port mapping' })
    .getByRole('textbox', { name: 'Container port' })
    .fill('8080')
  const first = dialog.getByRole('group', { name: 'Port mapping 8080 to 8080/tcp' })
  await expect(first.getByRole('textbox', { name: 'Host port' })).toHaveValue('8080')
  await expect(first.getByRole('combobox', { name: 'Protocol' })).toHaveText('TCP')
  await expect(first.getByRole('combobox', { name: 'Host IP', exact: true })).toBeVisible()
  await expect(first.getByRole('button', { name: 'Remove port mapping' })).toBeVisible()
  // no label and no private line: a line is a mapping
  await expect(first.getByRole('textbox', { name: 'Label' })).toHaveCount(0)
  await expect(stage).toBeEnabled()

  // the fields are named above the lines too, for the eye
  await expect(dialog.getByText('Container port', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Host port', { exact: true })).toBeVisible()

  // the same container port again, typed at once: a blank line takes the focus on its container port, the first
  // field; its host port follows, and is taken by the first line
  await dialog.getByRole('button', { name: 'Add port mapping' }).click()
  const second = dialog.getByRole('group', { name: 'New port mapping' })
  await expect(second.getByRole('textbox', { name: 'Container port' })).toBeFocused()
  await page.keyboard.type('8080')
  const twice = dialog.getByRole('group', { name: 'Port mapping 8080 to 8080/tcp' }).last()
  const hostPort = twice.getByRole('textbox', { name: 'Host port' })
  await expect(hostPort).toHaveAttribute('aria-invalid', 'true')
  await expect(hostPort).toHaveAccessibleDescription('Host port 8080/tcp is used twice')
  await expect(stage).toBeDisabled()
  // a second host port for one container port is fine
  await hostPort.fill('18080')
  const moved = dialog.getByRole('group', { name: 'Port mapping 8080 to 18080/tcp' })
  await expect(moved.getByRole('textbox', { name: 'Host port' })).toHaveAttribute('aria-invalid', 'false')
  await expect(stage).toBeEnabled()

  await moved.getByRole('combobox', { name: 'Host IP', exact: true }).click()
  await page.getByRole('option', { name: 'Specific address…' }).click()
  const ip = moved.getByRole('textbox', { name: 'Host IP address' })
  await expect(ip).toHaveValue('127.0.0.1')
  await expect(ip).toHaveAttribute('aria-invalid', 'false')
  await ip.fill('not-an-ip')
  await expect(ip).toHaveAttribute('aria-invalid', 'true')
  await expect(ip).toHaveAccessibleDescription('Enter an IPv4 or IPv6 address')
  await expect(stage).toBeDisabled()
  await ip.fill('127.0.0.1')
  await expect(stage).toBeEnabled()
  // every interface: why that is open wider than ufw says is written out, and the address select says it too
  const hostIp = moved.getByRole('combobox', { name: 'Host IP', exact: true })
  await hostIp.click()
  await page.getByRole('option', { name: 'All interfaces (0.0.0.0)' }).click()
  await expect(hostIp).toHaveAccessibleDescription(
    'Open on every network the server is on, past ufw: Docker writes its own firewall rules.',
  )
  await expect(moved.getByText(/^Open on every network the server is on/)).toBeVisible()

  // a removed line hands the focus to the line that takes its place, or the one before it
  await moved.getByRole('button', { name: 'Remove port mapping' }).click()
  await expect(dialog.getByRole('group', { name: /^Port mapping/ })).toHaveCount(1)
  await expect(first.getByRole('textbox', { name: 'Container port' })).toBeFocused()
  await first.getByRole('button', { name: 'Remove port mapping' }).click()
  await expect(dialog.getByRole('button', { name: 'Add port mapping' })).toBeFocused()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('the HTTP addresses name their controls and flag an empty subdomain only once it was left', async ({
  page,
}) => {
  await stubDomains(page)
  await stubImagePull(page, 'nginx:alpine', { image: { exposedPorts: [{ port: 8080, protocol: 'tcp' }] } })
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('nginx')
  const stage = dialog.getByRole('button', { name: 'Stage service' })

  // a new address takes the focus, points at the image's port, and says nothing until it is left empty
  await dialog.getByRole('button', { name: 'Add HTTP address' }).click()
  const address = dialog.getByRole('group', { name: 'New HTTP address' })
  const sub = address.getByRole('textbox', { name: 'Subdomain' })
  await expect(sub).toBeFocused()
  await expect(sub).toHaveAttribute('aria-invalid', 'false')
  await expect(address.getByText('Enter a subdomain')).toHaveCount(0)
  await expect(address.getByRole('combobox', { name: 'Domain' })).toHaveText(DOMAIN)
  await expect(address.getByRole('textbox', { name: 'Container port' })).toHaveValue('8080')
  await expect(address.getByRole('button', { name: 'Remove HTTP address' })).toBeVisible()
  await expect(stage).toBeDisabled()
  await sub.press('Tab')
  await expect(sub).toHaveAttribute('aria-invalid', 'true')
  await expect(sub).toHaveAccessibleDescription('Enter a subdomain, or @ for the domain itself')

  await sub.fill('Bad_Name')
  await expect(sub).toHaveValue('bad_name')
  await expect(sub).toHaveAccessibleDescription(
    'One DNS label (letters, digits, dashes), or @ for the domain itself',
  )
  await sub.fill('app')
  const app = dialog.getByRole('group', { name: `HTTP address app.${DOMAIN}` })
  const appSub = app.getByRole('textbox', { name: 'Subdomain' })
  await expect(appSub).toHaveAttribute('aria-invalid', 'false')
  await expect(appSub).toHaveAccessibleDescription(`http://app.${DOMAIN} → :8080`)
  await expect(stage).toBeEnabled()

  // the Domain list also adds a domain
  await app.getByRole('combobox', { name: 'Domain' }).click()
  await expect(page.getByRole('option', { name: 'Add a domain…' })).toBeVisible()
  await page.keyboard.press('Escape')

  // the proxy sends a hostname to one port only; an empty port says it is missing once it was left
  await dialog.getByRole('button', { name: 'Add HTTP address' }).click()
  const again = dialog.getByRole('group', { name: 'New HTTP address' })
  const againPort = again.getByRole('textbox', { name: 'Container port' })
  await againPort.fill('')
  await againPort.press('Tab')
  await expect(againPort).toHaveAttribute('aria-invalid', 'true')
  await expect(againPort).toHaveAccessibleDescription('Enter the container port')
  await againPort.fill('9000')
  await expect(againPort).toHaveAttribute('aria-invalid', 'false')
  await again.getByRole('textbox', { name: 'Subdomain' }).fill('app')
  const clash = dialog.getByRole('group', { name: `HTTP address app.${DOMAIN}` }).last()
  await expect(clash.getByRole('textbox', { name: 'Subdomain' })).toHaveAccessibleDescription(
    'This hostname already goes to port 8080',
  )
  await expect(stage).toBeDisabled()
  await clash.getByRole('button', { name: 'Remove HTTP address' }).click()
  await expect(stage).toBeEnabled()

  // the last one removed: the focus goes to the button under the list, not back to the top of the dialog
  await app.getByRole('button', { name: 'Remove HTTP address' }).click()
  await expect(dialog.getByRole('group', { name: /HTTP address/ })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Add HTTP address' })).toBeFocused()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('with no domain, adding an HTTP address asks for a domain first, and the address goes on it', async ({
  page,
}) => {
  await stubDomains(page, { none: true })
  await stubImagePull(page, 'nginx:alpine', { image: { exposedPorts: [{ port: 80, protocol: 'tcp' }] } })
  let dialog = await configureImage(page, 'nginx:alpine', 'nginx')
  const addresses = () => dialog.getByRole('group', { name: /HTTP address/ })
  const add = page.getByRole('dialog', { name: 'Add a domain' })
  const forPort = dialog
    .getByRole('list', { name: 'Exposed ports' })
    .getByRole('button', { name: 'Add an HTTP address for 80/tcp' })

  // the image's port: the Add a domain dialog first. Cancelled, no address, and the focus back on the button
  await forPort.click()
  await expect(add).toBeVisible()
  await add.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(add).toBeHidden()
  await expect(addresses()).toHaveCount(0)
  await expect(forPort).toBeFocused()

  // a domain added: the address goes on it, on port 80, with its subdomain to fill in
  await forPort.click()
  await addDomainInDialog(page)
  const address = dialog.getByRole('group', { name: 'New HTTP address' })
  await expect(addresses()).toHaveCount(1)
  const domain = address.getByRole('combobox', { name: 'Domain' })
  await expect(domain).toHaveText(NEW_DOMAIN)
  await expect(domain).toHaveAttribute('aria-invalid', 'false')
  await expect(address.getByRole('textbox', { name: 'Container port' })).toHaveValue('80')
  const sub = address.getByRole('textbox', { name: 'Subdomain' })
  await expect(sub).toBeFocused()
  await sub.fill('web')
  await expect(dialog.getByRole('group', { name: `HTTP address web.${NEW_DOMAIN}` })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Stage service' })).toBeEnabled()
  // there is a domain now: the button under the list adds an address at once
  await expect(dialog.getByRole('button', { name: 'Add HTTP address' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()

  // the button under the list, with no domain either: the same, on the likeliest HTTP port
  await stubDomains(page, { none: true })
  dialog = await configureImage(page, 'nginx:alpine', 'nginx')
  await dialog.getByRole('button', { name: 'Add a domain', exact: true }).click()
  await addDomainInDialog(page)
  const added = dialog.getByRole('group', { name: 'New HTTP address' })
  await expect(addresses()).toHaveCount(1)
  await expect(added.getByRole('combobox', { name: 'Domain' })).toHaveText(NEW_DOMAIN)
  await expect(added.getByRole('textbox', { name: 'Container port' })).toHaveValue('80')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test("an HTTP address added while the domains load, when there are none, gets the domain the list's Add a domain adds", async ({
  page,
}) => {
  // the list is held back until the address is added, and then there is none
  let answer = () => {}
  const loaded = new Promise<void>((done) => {
    answer = done
  })
  const listed: ReturnType<typeof domainRow>[] = []
  await stubQuery(page, 'domains.list', async () => {
    await loaded
    return listed
  })
  await stubQuery(page, 'domains.create', () => {
    listed.push(domainRow('formsadded', NEW_DOMAIN))
    return { id: 'formsadded' }
  })
  await stubImagePull(page, 'nginx:alpine', { image: { exposedPorts: [{ port: 80, protocol: 'tcp' }] } })
  const dialog = await configureImage(page, 'nginx:alpine', 'nginx')
  const stage = dialog.getByRole('button', { name: 'Stage service' })

  // while they load, the button under the list adds an address at once: on no domain yet
  await dialog.getByRole('button', { name: 'Add HTTP address' }).click()
  const address = dialog.getByRole('group', { name: 'New HTTP address' })
  await address.getByRole('textbox', { name: 'Subdomain' }).fill('web')
  const domain = address.getByRole('combobox', { name: 'Domain' })
  await expect(domain).toHaveAttribute('aria-invalid', 'true')
  await expect(domain).toHaveAccessibleDescription('Choose a domain')
  await expect(stage).toBeDisabled()

  // none, it turns out: the address says how to get one, and the button under the list asks for one
  answer()
  await expect(domain).toHaveAccessibleDescription(
    'Add a domain first: choose "Add a domain…" in the Domain list',
  )
  await expect(stage).toBeDisabled()
  await dialog.getByRole('button', { name: 'Add a domain', exact: true }).click()
  await addDomainInDialog(page)
  // the address that had none gets it, rather than a second address
  const web = dialog.getByRole('group', { name: `HTTP address web.${NEW_DOMAIN}` })
  await expect(web.getByRole('combobox', { name: 'Domain' })).toHaveAttribute('aria-invalid', 'false')
  await expect(dialog.getByRole('group', { name: /HTTP address/ })).toHaveCount(1)
  await expect(stage).toBeEnabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('an HTTP address whose domain was removed meanwhile says so, and Stage service waits for another', async ({
  page,
}) => {
  const OTHER = 'other.forms.localhost'
  const listed = [domainRow('formsdomain', DOMAIN), domainRow('formsother', OTHER)]
  await stubQuery(page, 'domains.list', listed)
  await stubQuery(page, 'domains.create', () => {
    listed.push(domainRow('formsadded', NEW_DOMAIN))
    return { id: 'formsadded' }
  })
  await stubImagePull(page, 'nginx:alpine', { image: { exposedPorts: [{ port: 80, protocol: 'tcp' }] } })
  const dialog = await configureImage(page, 'nginx:alpine', 'nginx')
  const stage = dialog.getByRole('button', { name: 'Stage service' })
  for (const sub of ['web', 'api']) {
    await dialog.getByRole('button', { name: 'Add HTTP address' }).click()
    await dialog
      .getByRole('group', { name: 'New HTTP address' })
      .getByRole('textbox', { name: 'Subdomain' })
      .fill(sub)
  }
  await expect(dialog.getByRole('group', { name: `HTTP address web.${DOMAIN}` })).toBeVisible()
  await expect(stage).toBeEnabled()

  // DOMAIN is removed elsewhere (another tab): this tab learns it with the next list, here the one a domain added for
  // the second address brings
  listed.splice(0, 1)
  await dialog
    .getByRole('group', { name: `HTTP address api.${DOMAIN}` })
    .getByRole('combobox', { name: 'Domain' })
    .click()
  await page.getByRole('option', { name: 'Add a domain…' }).click()
  await addDomainInDialog(page)
  await expect(dialog.getByRole('group', { name: `HTTP address api.${NEW_DOMAIN}` })).toBeVisible()
  // the first one is on a domain the server no longer has: said, and not offered to stage (the server refuses it)
  const web = dialog.getByRole('group', { name: 'New HTTP address' })
  const domain = web.getByRole('combobox', { name: 'Domain' })
  await expect(web.getByRole('textbox', { name: 'Subdomain' })).toHaveValue('web')
  await expect(domain).toHaveAttribute('aria-invalid', 'true')
  await expect(domain).toHaveAccessibleDescription('Domain removed: pick another')
  await expect(domain).toHaveText('removed')
  await expect(stage).toBeDisabled()

  // another domain picked: whole again
  await domain.click()
  await page.getByRole('option', { name: OTHER, exact: true }).click()
  await expect(dialog.getByRole('group', { name: `HTTP address web.${OTHER}` })).toBeVisible()
  await expect(stage).toBeEnabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test("Add a domain… in an address's Domain list gives that address the new domain and the focus back", async ({
  page,
}) => {
  await stubDomains(page)
  await stubImagePull(page, 'nginx:alpine', { image: { exposedPorts: [{ port: 80, protocol: 'tcp' }] } })
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('nginx')
  for (const sub of ['one', 'two']) {
    await dialog.getByRole('button', { name: 'Add HTTP address' }).click()
    await dialog
      .getByRole('group', { name: 'New HTTP address' })
      .getByRole('textbox', { name: 'Subdomain' })
      .fill(sub)
  }
  const two = dialog.getByRole('group', { name: `HTTP address two.${DOMAIN}` })
  const twoDomain = two.getByRole('combobox', { name: 'Domain' })

  // cancelled: the focus goes back to the list it was opened from
  await twoDomain.click()
  await page.getByRole('option', { name: 'Add a domain…' }).click()
  const add = page.getByRole('dialog', { name: 'Add a domain' })
  await add.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(add).toBeHidden()
  await expect(twoDomain).toBeFocused()

  // added: only that address goes on the new domain, and its list has the focus
  await twoDomain.click()
  await page.getByRole('option', { name: 'Add a domain…' }).click()
  await addDomainInDialog(page)
  const moved = dialog.getByRole('group', { name: `HTTP address two.${NEW_DOMAIN}` })
  await expect(moved.getByRole('combobox', { name: 'Domain' })).toHaveText(NEW_DOMAIN)
  await expect(moved.getByRole('combobox', { name: 'Domain' })).toBeFocused()
  await expect(dialog.getByRole('group', { name: `HTTP address one.${DOMAIN}` })).toBeVisible()
  await expect(dialog.getByRole('group', { name: /HTTP address/ })).toHaveCount(2)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('New service cancelled while it saves still stages it, but neither opens its sheet nor closes a dialog opened since', async ({
  page,
}) => {
  let answer = () => {}
  const held = new Promise<void>((done) => {
    answer = done
  })
  await stubMutation(page, 'services.create', async () => {
    await held
    return { id: 'svc_formslate', slug: 'formslate' }
  })
  await stubImagePull(page, 'nginx:alpine')
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('formslate')
  // 'Loading Stage service' once it saves
  const submit = dialog.getByRole('button', { name: /Stage service$/ })
  await submit.click()
  await expect(submit).toBeDisabled()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()

  await page.getByRole('button', { name: 'New service' }).first().click()
  await expect(dialog).toBeVisible()
  answer()
  await expect(page.getByText('formslate staged', { exact: true })).toBeVisible()
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('still-open')
  await expect(page).toHaveURL(/\/projects\/[^?]+$/)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
})

test('Add a domain cancelled while it saves leaves the address as it is, and a dialog opened since stays open', async ({
  page,
}) => {
  await stubDomains(page)
  const listed = [domainRow('formsdomain', DOMAIN)]
  let answer = () => {}
  const held = new Promise<void>((done) => {
    answer = done
  })
  await stubQuery(page, 'domains.list', listed)
  await stubMutation(page, 'domains.create', async () => {
    await held
    listed.push(domainRow('formslate', NEW_DOMAIN))
    return { id: 'formslate' }
  })
  await stubImagePull(page, 'nginx:alpine')
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('button', { name: 'Add HTTP address' }).click()
  await dialog
    .getByRole('group', { name: 'New HTTP address' })
    .getByRole('textbox', { name: 'Subdomain' })
    .fill('one')
  const one = dialog.getByRole('group', { name: `HTTP address one.${DOMAIN}` })
  const domain = one.getByRole('combobox', { name: 'Domain' })

  await domain.click()
  await page.getByRole('option', { name: 'Add a domain…' }).click()
  const add = page.getByRole('dialog', { name: 'Add a domain' })
  await add.getByRole('radio', { name: /^Local certificate authority/ }).click()
  await add.getByRole('textbox', { name: 'Domain', exact: true }).fill(NEW_DOMAIN)
  // 'Loading Add domain' once it saves
  const submit = add.getByRole('button', { name: /Add domain$/ })
  await submit.click()
  await expect(submit).toBeDisabled()
  await add.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(add).toBeHidden()

  // opened again before the server answers: the first one's answer adds the domain, and nothing else
  await domain.click()
  await page.getByRole('option', { name: 'Add a domain…' }).click()
  await expect(add).toBeVisible()
  answer()
  await expect(page.getByText(`${NEW_DOMAIN} added`, { exact: true })).toBeVisible()
  await add.getByRole('textbox', { name: 'Domain', exact: true }).fill('still.open')
  await add.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(add).toBeHidden()
  await expect(domain).toHaveText(DOMAIN)
  await expect(dialog.getByRole('group', { name: /HTTP address/ })).toHaveCount(1)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('the New service dialog edits its variables as the sheet does, and the rows name their buttons after them', async ({
  page,
}) => {
  await stubImagePull(page, 'nginx:alpine')
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  const stage = dialog.getByRole('button', { name: 'Stage service' })

  // the raw view is live: what parses is applied, a name that looks secret starts as a secret
  await dialog.getByRole('button', { name: 'Raw editor' }).click()
  const raw = dialog.getByRole('textbox', { name: 'Raw .env text' })
  await raw.fill('GREETING=hello\nAPI_TOKEN=s3cret\nBROKEN')
  await expect(raw).toHaveAccessibleDescription(/^Line 3: /)
  // blocked with the reason, as the error can sit scrolled out of sight
  await expect(stage).toHaveAttribute('aria-disabled', 'true')
  await expect(stage).toHaveAccessibleDescription(/^Variables, line 3: /)
  // the table cannot take the place of a text that does not parse
  await expect(dialog.getByRole('button', { name: 'Table', exact: true })).toHaveAttribute(
    'aria-disabled',
    'true',
  )
  await raw.fill('GREETING=hello\nAPI_TOKEN=s3cret')
  await expect(stage).toBeEnabled()
  await expect(dialog.getByText('2 variables', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Table', exact: true }).click()
  const draftToken = dialog.getByRole('row').filter({ hasText: 'API_TOKEN' })
  await expect(draftToken).not.toContainText('s3cret')
  await expect(draftToken.getByRole('button', { name: 'Reveal API_TOKEN', exact: true })).toBeVisible()

  // the variable dialog closes with Escape, and the New service dialog stays
  await dialog.getByRole('button', { name: 'New variable' }).click()
  const variable = page.getByRole('dialog', { name: 'New variable' })
  const variableName = variable.getByRole('combobox', { name: 'Name' })
  await expect(variableName).toBeFocused()
  // the Secret switch follows a name that looks secret, until it is set by hand
  const secretSwitch = variable.getByRole('switch', { name: 'Secret' })
  await expect(secretSwitch).not.toBeChecked()
  await variableName.pressSequentially('DB_PASSWORD')
  await expect(secretSwitch).toBeChecked()
  await variableName.fill('DB_HOST')
  await expect(secretSwitch).not.toBeChecked()
  await secretSwitch.click()
  await variableName.fill('DB_PORT')
  await expect(secretSwitch).toBeChecked()
  // an empty name has no suggestions open, so Escape closes the dialog
  await variableName.fill('')
  await page.keyboard.press('Escape')
  await expect(variable).toBeHidden()
  await expect(dialog).toBeVisible()

  // a rename replaces the row: the focus goes to the renamed row's Edit button, and back
  for (const [from, to] of [
    ['GREETING', 'HELLO'],
    ['HELLO', 'GREETING'],
  ] as const) {
    await dialog.getByRole('button', { name: `Edit ${from}`, exact: true }).click()
    const edit = page.getByRole('dialog', { name: `Edit ${from}` })
    await edit.getByRole('combobox', { name: 'Name' }).fill(to)
    await edit.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(edit).toBeHidden()
    await expect(dialog.getByRole('button', { name: `Edit ${to}`, exact: true })).toBeFocused()
  }

  // the raw view shows every value, and Change keeps the variables
  await dialog.getByRole('button', { name: 'Raw editor' }).click()
  await expect(raw).toHaveValue('GREETING=hello\nAPI_TOKEN=s3cret\n')
  await dialog.getByRole('button', { name: 'Change', exact: true }).click()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(raw).toHaveValue('GREETING=hello\nAPI_TOKEN=s3cret\n')
  await stage.click()
  await expect(dialog).toBeHidden()

  const sheet = serviceSheet(page, 'nginx')
  const greeting = sheet.getByRole('row').filter({ hasText: 'GREETING' })
  await expect(greeting.getByRole('button', { name: 'Remove GREETING', exact: true })).toBeVisible()
  await expect(
    greeting.getByRole('button', { name: 'Copy the value of GREETING', exact: true }),
  ).toBeAttached()
  const token = sheet.getByRole('row').filter({ hasText: 'API_TOKEN' })
  await expect(token.getByRole('button', { name: 'Reveal API_TOKEN', exact: true })).toBeVisible()
  await greeting.getByRole('button', { name: 'Edit GREETING', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Edit GREETING' })).toBeVisible()
})

test('Change keeps the name, the port mapping and the volume the user set for the next tag', async ({
  page,
}) => {
  const volumes = ['/var/lib/postgresql/data']
  await stubImagePull(page, 'postgres:17', { image: { volumes } })
  await stubImagePull(page, 'postgres:16', { image: { volumes } })
  const dialog = await openNewService(page)
  const image = dialog.getByRole('combobox', { name: 'Docker image' })
  await image.fill('postgres:17')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  const name = dialog.getByRole('textbox', { name: 'Name', exact: true })
  await expect(name).toHaveValue('postgres')
  await name.fill('Main database')
  await dialog.getByRole('button', { name: 'Add port mapping' }).click()
  await dialog
    .getByRole('group', { name: 'New port mapping' })
    .getByRole('textbox', { name: 'Container port' })
    .fill('5432')
  const readOnly = dialog.getByRole('switch', { name: 'read-only' })
  await readOnly.click()

  await dialog.getByRole('button', { name: 'Change', exact: true }).click()
  await image.fill('postgres:16')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByText('postgres:16', { exact: true })).toBeVisible()
  await expect(name).toHaveValue('Main database')
  // the slug, which cannot change once the service is staged, still follows the typed name
  await expect(dialog.getByRole('textbox', { name: 'Slug', exact: true })).toHaveValue('main-database')
  await expect(dialog.getByRole('group', { name: 'Port mapping 5432 to 5432/tcp' })).toBeVisible()
  // one mount for the image's folder, still read-only
  await expect(readOnly).toHaveCount(1)
  await expect(readOnly).toBeChecked()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
})

test('a Port mappings edit that only reorders the mappings is no change, so the section stays clean', async ({
  page,
}) => {
  await stubImagePull(page, 'nginx:alpine')
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('ports-order')
  // staged only: nothing ever binds these host ports
  for (const p of ['18080', '18081']) {
    await dialog.getByRole('button', { name: 'Add port mapping' }).click()
    await dialog
      .getByRole('group', { name: 'New port mapping' })
      .getByRole('textbox', { name: 'Container port' })
      .fill(p)
  }
  await dialog.getByRole('button', { name: 'Stage service' }).click()
  await expect(dialog).toBeHidden()

  const sheet = serviceSheet(page, 'ports-order')
  await sheet.getByRole('tab', { name: 'Networking' }).click()
  const unstaged = sheet.getByText('Not staged yet')
  // the first mapping removed and added again: now after the other, which runs the same
  await sheet
    .getByRole('group', { name: 'Port mapping 18080 to 18080/tcp' })
    .getByRole('button', { name: 'Remove port mapping' })
    .click()
  await sheet.getByRole('button', { name: 'Add port mapping' }).click()
  await sheet
    .getByRole('group', { name: 'New port mapping' })
    .getByRole('textbox', { name: 'Container port' })
    .fill('18080')
  const mappings = sheet.getByRole('group', { name: /^Port mapping / })
  await expect(mappings).toHaveCount(2)
  await expect(mappings.first()).toHaveAccessibleName('Port mapping 18081 to 18081/tcp')
  await expect(mappings.last()).toHaveAccessibleName('Port mapping 18080 to 18080/tcp')
  await expect(unstaged).toHaveCount(0)
  // a real edit still counts
  await mappings.last().getByRole('textbox', { name: 'Host port' }).fill('18090')
  await expect(unstaged).toBeVisible()
})

test('the New service dialog keeps its size on both tabs and the next step, and its tabs work from the keyboard', async ({
  page,
}) => {
  await stubGithub(page)
  const dialog = await openNewService(page)
  const size = async () => {
    const box = await dialog.boundingBox()
    return box && { width: Math.round(box.width), height: Math.round(box.height) }
  }
  // the size it opens at, once its opening animation is over
  const full = { width: 672, height: 720 }
  await expect.poll(size).toEqual(full)
  // no example images under the field any more
  await expect(dialog.getByRole('button', { name: /alpine|postgres|vaultwarden/ })).toHaveCount(0)

  const imageTab = dialog.getByRole('tab', { name: 'Docker image' })
  const githubTab = dialog.getByRole('tab', { name: 'GitHub repository' })
  const imagePanel = dialog.getByRole('tabpanel', { name: 'Docker image' })
  await expect(imageTab).toHaveAttribute('aria-selected', 'true')
  await expect(imagePanel).toBeVisible()
  await expect(imageTab).toHaveAttribute('aria-controls', (await imagePanel.getAttribute('id')) ?? 'none')
  await githubTab.click()
  await expect(dialog.getByRole('tabpanel', { name: 'GitHub repository' })).toBeVisible()
  expect(await size()).toEqual(full)
  // the arrow keys move between the tabs, and the focus stays on the tabs (the image field does not take it back)
  await githubTab.press('ArrowLeft')
  await expect(imageTab).toBeFocused()
  await expect(imageTab).toHaveAttribute('aria-selected', 'true')
  await expect(imagePanel).toBeVisible()
  await imageTab.press('ArrowRight')
  await expect(githubTab).toBeFocused()
  await expect(githubTab).toHaveAttribute('aria-selected', 'true')
  // Tab goes from the tabs straight to the panel's field: the panel is no stop of its own
  const repo = dialog.getByRole('combobox', { name: 'Repository' })
  await page.keyboard.press('Tab')
  await expect(repo).toBeFocused()

  // the next step: a typed repository is looked up on Enter, and starts from its default branch
  await repo.fill(`${GH_OWNER}/awesome-repo`)
  await repo.press('Enter')
  await expect(dialog.getByRole('combobox', { name: 'Branch' })).toHaveText(/main/)
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('awesome-repo')
  expect(await size()).toEqual(full)

  // a short window: smaller, inside the window, and still the same on every step
  await page.setViewportSize({ width: 1280, height: 560 })
  const short = { width: 672, height: Math.round(560 * 0.92) }
  await expect.poll(size).toEqual(short)
  await expect(dialog.getByRole('button', { name: 'Stage service' })).toBeInViewport({ ratio: 1 })
  // Change goes back to the source, with the focus in its field (the button it was on is gone)
  await dialog.getByRole('button', { name: 'Change', exact: true }).click()
  await expect(githubTab).toHaveAttribute('aria-selected', 'true')
  await expect(repo).toBeFocused()
  expect(await size()).toEqual(short)
  await imageTab.click()
  expect(await size()).toEqual(short)
  await expect(dialog.getByRole('button', { name: 'Continue' })).toBeInViewport({ ratio: 1 })
  // a chosen tab keeps the focus; the image field takes it only when the dialog opens, whichever tab was left
  // last, and also after the tabs were switched back and forth
  const image = dialog.getByRole('combobox', { name: 'Docker image' })
  await expect(imageTab).toBeFocused()
  const reopen = async () => {
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await page.getByRole('button', { name: 'New service' }).first().click()
    await expect(imageTab).toHaveAttribute('aria-selected', 'true')
    await expect(image).toBeFocused()
  }
  await reopen()
  await githubTab.click()
  await imageTab.click()
  await expect(imageTab).toBeFocused()
  await reopen()
  await githubTab.click()
  await reopen()
  // from the Docker image tab too, Tab goes straight to the field
  await imageTab.focus()
  await page.keyboard.press('Tab')
  await expect(image).toBeFocused()
})

test('the Repository field suggests the repositories of the owner typed, best first, and takes one from the keyboard', async ({
  page,
}) => {
  const asked = await stubGithub(page)
  await failQuery(page, 'github.ownerRepos', RATE_LIMITED)
  const dialog = await openNewService(page)
  await dialog.getByRole('tab', { name: 'GitHub repository' }).click()
  const repo = dialog.getByRole('combobox', { name: 'Repository' })
  const list = page.getByRole('listbox', { name: 'GitHub repositories' })
  const owners = () => asked.filter((p) => p === 'github.ownerRepos')

  // before the slash there is no owner to ask about
  await repo.pressSequentially('limited')
  await expectSaid(page, dialog, 'Type the owner and a slash')
  // a list that fails says why in place of the suggestions, not as an error of the field
  await repo.pressSequentially('/')
  await expectSaid(page, dialog, RATE_LIMITED)
  await expect(repo).toHaveAccessibleDescription('')
  await expect(repo).not.toHaveAttribute('aria-invalid', 'true')
  expect(owners()).toHaveLength(1)
  // text that is no repository, with nothing to suggest, is taken as typed when the field is left, and flagged
  await repo.blur()
  await expect(repo).toHaveAttribute('aria-invalid', 'true')
  await expect(repo).toHaveAccessibleDescription('Use owner/name, for example caddyserver/caddy')

  await stubQuery(page, 'github.ownerRepos', OWNER_REPOS)
  await repo.fill('')
  await repo.pressSequentially(`${GH_OWNER}/a`, { delay: 20 })
  // names starting with "a" first, then those containing it; the most recently pushed first in each
  const options = list.getByRole('option')
  await expect(options).toHaveText([
    /^octo-e2e\/another, pushed 2 days ago$/,
    /^octo-e2e\/alpha, pushed 10 days ago$/,
    /^octo-e2e\/awesome-repo, pushed 20 days ago$/,
    /^octo-e2e\/data-api, pushed 3 days ago$/,
    /^octo-e2e\/zeta, pushed 5 days ago$/,
  ])
  // more of the name only filters what the browser has: GitHub is asked once per owner, not per key
  await repo.press('w')
  await expect(options).toHaveText([/^octo-e2e\/awesome-repo\b/])
  expect(owners()).toHaveLength(2)

  // picked with the keyboard: taken at once, with its default branch, and Enter does not submit the step
  await repo.press('ArrowDown')
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await expect(repo).toBeFocused()
  await repo.press('Enter')
  await expect(repo).toHaveValue(`${GH_OWNER}/awesome-repo`)
  await expect(list).toBeHidden()
  await expect(dialog.getByRole('combobox', { name: 'Branch' })).toHaveText(/main/)
  await expect(dialog.getByText('Answered in the browser')).toBeVisible()
  await expect(repo).toHaveAccessibleDescription(/^Public.*Answered in the browser$/)
  await expect(repo).not.toHaveAttribute('aria-invalid', 'true')
  await expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveCount(0)
  // every GitHub question was answered in the browser, but the connection status, which stays on the server
  expect(new Set(asked)).toEqual(
    new Set(['github.status', 'github.ownerRepos', 'github.repo', 'github.branches']),
  )

  // a repository GitHub does not know is an error of the field, read out with it
  const notFound = 'Not found. For a private repository, connect a token in Settings.'
  await failQuery(page, 'github.repo', notFound, 'NOT_FOUND')
  await repo.fill(`${GH_OWNER}/gone`)
  await repo.blur()
  await expect(repo).toHaveAccessibleDescription(notFound)
  await expect(repo).toHaveAttribute('aria-invalid', 'true')
})

/**
 * The connected token's repositories, as github.repos answers: a private one with its own default branch, the
 * owner's website again in other case (GitHub ignores case: one repository), and another owner's.
 */
const TOKEN_REPOS = [
  { fullName: `${GH_OWNER}/secret`, private: true, defaultBranch: 'develop', ago: 4 * 3_600_000 },
  { fullName: 'Octo-E2E/Website', private: false, defaultBranch: 'main', ago: DAY + 60_000 },
  { fullName: 'someone-e2e/tool', private: false, defaultBranch: 'trunk', ago: 6 * DAY },
].map(({ ago, ...r }) => ({ ...r, description: null, pushedAt: Date.now() - ago }))

test('with a token, the Repository field lists its repositories on focus, adds the owner typed, and Enter takes the best match of a partial name', async ({
  page,
}) => {
  const asked = await stubGithub(page)
  // whether a token is connected is only known once the field has the focus
  const focused = Promise.withResolvers<void>()
  await stubQuery(page, 'github.status', async () => {
    await focused.promise
    return { connected: true, login: GH_OWNER }
  })
  await stubQuery(page, 'github.repos', TOKEN_REPOS)
  const dialog = await openNewService(page)
  await dialog.getByRole('tab', { name: 'GitHub repository' }).click()
  const repo = dialog.getByRole('combobox', { name: 'Repository' })
  const list = page.getByRole('listbox', { name: 'GitHub repositories' })
  const options = list.getByRole('option')
  const highlighted = list.locator('[aria-selected=true]')
  const branch = dialog.getByRole('combobox', { name: 'Branch' })

  // the token's repositories before anything is typed, the most recently pushed first, and the first highlighted
  await repo.focus()
  await expect(repo).toBeFocused()
  await expect(options).toHaveCount(0)
  focused.resolve()
  await expect(options).toHaveText([
    /^octo-e2e\/secret, private, pushed /,
    /^Octo-E2E\/Website, pushed /,
    /^someone-e2e\/tool, pushed /,
  ])
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await expect(repo).toHaveAttribute(
    'aria-activedescendant',
    (await options.first().getAttribute('id')) ?? '',
  )

  // part of a name is no repository: Enter takes the best match, with the default branch the token knows
  await repo.pressSequentially('tool')
  await expect(options).toHaveText([/^someone-e2e\/tool\b/])
  await expect(highlighted).toHaveText(/^someone-e2e\/tool\b/)
  await repo.press('Enter')
  await expect(repo).toHaveValue('someone-e2e/tool')
  await expect(branch).toHaveText(/trunk/)

  // owner/: the token's repositories of that owner and the owner's own, each once, the most recently pushed first
  await repo.fill('')
  await repo.pressSequentially(`${GH_OWNER}/`)
  await expect(options).toHaveText([
    /^octo-e2e\/secret, private, pushed /,
    /^Octo-E2E\/Website, pushed /,
    /^octo-e2e\/another\b/,
    /^octo-e2e\/data-api\b/,
    /^octo-e2e\/zeta\b/,
    /^octo-e2e\/alpha\b/,
    /^octo-e2e\/awesome-repo\b/,
  ])
  await expect(highlighted).toHaveText(/^octo-e2e\/secret\b/)
  // a repository typed in full is taken as typed: nothing is highlighted then
  await repo.press('a')
  await expect(options.first()).toHaveText(/^octo-e2e\/another\b/)
  await expect(highlighted).toHaveCount(0)
  await repo.press('Backspace')
  await expect(highlighted).toHaveText(/^octo-e2e\/secret\b/)
  // the private one comes from the token's list, with its default branch (not the main the lookup answers)
  await repo.press('Enter')
  await expect(repo).toHaveValue(`${GH_OWNER}/secret`)
  await expect(list).toBeHidden()
  // once the lookup has answered too
  await expect(dialog.getByText('Answered in the browser')).toBeVisible()
  await expect(branch).toHaveText(/develop/)
  expect(new Set(asked)).toEqual(
    new Set(['github.status', 'github.repos', 'github.ownerRepos', 'github.repo', 'github.branches']),
  )
})

/** A user of a volume, as volumes.list gives it. */
const volumeUser = (project: string, service: string) => ({
  serviceId: `svc-${project}-${service}`,
  projectId: `p-${project}`,
  projectSlug: project,
  serviceSlug: service,
  label: `${project}/${service}`,
  via: 'applied',
  leaving: false,
})
/** A row of volumes.list. */
const volumeRow = (volume: string, state: string, users: ReturnType<typeof volumeUser>[]) => ({
  volume,
  dockerName: `space-station_${volume}`,
  state,
  problem: null,
  hasFolder: state !== 'pending',
  boundTo: null,
  folder: `/srv/space-station/volumes/${volume}`,
  ownFolder: null,
  createdAt: Date.now() - DAY,
  users,
})
/** The server's volumes for the volume field: one another project's database mounts, one folder nobody uses. */
const VOLUMES = [
  volumeRow('shop-db', 'ready', [volumeUser('shop', 'db')]),
  volumeRow('loose', 'folder-only', []),
]
const VOLUME_SIZES = {
  'shop-db': { bytes: 3 * 1024 * 1024, complete: true, incomplete: null, measuredAt: Date.now() },
  loose: { bytes: 4096, complete: true, incomplete: null, measuredAt: Date.now() },
}

/** Pulls `image` (answered in the browser) and goes on to the dialog's settings step. */
async function configureImage(page: Page, image: string, name: string): Promise<Locator> {
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill(image)
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(name)
  return dialog
}

test("the volume field offers the server's volumes, takes one from the keyboard and creates one by name", async ({
  page,
}) => {
  await stubQuery(page, 'volumes.list', VOLUMES)
  await stubQuery(page, 'volumes.sizes', VOLUME_SIZES)
  await stubImagePull(page, 'postgres:17', { image: { volumes: ['/var/lib/postgresql/data'] } })
  const dialog = await configureImage(page, 'postgres:17', 'postgres')
  const stage = dialog.getByRole('button', { name: 'Stage service' })

  // the image's data folder gets a new volume, named after the service
  const field = dialog.getByRole('combobox', { name: 'Volume name' })
  await expect(field).toHaveValue('postgres-data')
  await expect(dialog.getByText('New volume, created on deploy', { exact: true })).toBeVisible()

  // on focus, every volume of the server, whatever the field holds, after the new one it names
  await field.focus()
  const list = page.getByRole('listbox', { name: 'Volumes on this server' })
  await expect(list.getByRole('option')).toHaveText([
    /^Create volume postgres-data/,
    /^loose\s*folder only/,
    /^shop-db/,
  ])
  const shopDb = list.getByRole('option', { name: /^shop-db/ })
  await expect(shopDb).toContainText('used by shop/db')
  await expect(shopDb).toContainText('3.0 MB')
  // no other service mounts loose: its option names no one
  await expect(list.getByRole('option', { name: /^loose/ })).not.toContainText('used by')

  // picked from the keyboard: the focus stays in the field, and the row says it is shared
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(shopDb).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(field).toHaveValue('shop-db')
  await expect(field).toBeFocused()
  await expect(list).toBeHidden()
  // a volume that is there says its size, and nothing about being there
  await expect(dialog.getByText('3.0 MB', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Already used by shop/db: both read and write the same files')).toBeVisible()
  // the lines under the row describe the field
  await expect(field).toHaveAccessibleDescription(
    /^3\.0 MB Already used by shop\/db: both read and write the same files$/,
  )
  await expect(stage).toBeEnabled()

  // a new name: typing narrows the list, and "Create volume" takes it
  await field.fill('pg-fresh')
  await expect(list.getByRole('option')).toHaveText([/^Create volume pg-fresh/])
  await list.getByRole('option', { name: /^Create volume pg-fresh/ }).click()
  await expect(field).toHaveValue('pg-fresh')
  await expect(field).toBeFocused()
  await expect(dialog.getByText('New volume, created on deploy', { exact: true })).toBeVisible()
  await expect(dialog.getByText(/^Already used by/)).toHaveCount(0)

  // a name that is no volume name offers nothing to create, and cannot be staged
  await field.fill('pg_data')
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(list.getByRole('option')).toHaveCount(0)
  await expectSaid(
    page,
    dialog,
    'Not a volume name: 1–32 lowercase letters, digits or dashes; no dash at the start or end',
  )
  await expect(stage).toBeDisabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

/** A folder listing as hostFolders.list gives it. */
const folderList = (path: string, folders: string[]) => ({
  path,
  state: 'folder',
  exists: true,
  folders,
  truncated: false,
  problem: null,
})
const SERVER_FOLDERS: Record<string, ReturnType<typeof folderList>> = {
  '/': folderList('/', ['etc', 'home', 'srv']),
  '/srv': folderList('/srv', ['.snapshots', 'backups', 'media']),
  '/srv/media': folderList('/srv/media', ['movies', 'music']),
}

test("the host folder field suggests the server's folders as you type, and says when one is missing", async ({
  page,
}) => {
  const asked: string[] = []
  await stubQuery(page, 'hostFolders.list', (input: { path: string }) => {
    asked.push(input.path)
    return (
      SERVER_FOLDERS[input.path] ?? {
        ...folderList(input.path, []),
        state: 'missing',
        exists: false,
      }
    )
  })
  // not nginx: an earlier test staged one, so its name is taken and Stage service would be off for that
  await stubImagePull(page, 'httpd:2.4')
  const dialog = await configureImage(page, 'httpd:2.4', 'httpd')
  await dialog.getByRole('button', { name: 'Host folder', exact: true }).click()
  const field = dialog.getByRole('combobox', { name: 'Host folder' })
  const list = page.getByRole('listbox', { name: 'Folders on the server' })

  // a relative path is looked up nowhere
  await field.fill('srv')
  await expectSaid(page, dialog, 'A host folder is an absolute path, starting with /')

  // the folders of / that start with what is typed; a pick goes on to the folder's own
  await field.fill('/s')
  await expect(list.getByRole('option')).toHaveText(['srv'])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(field).toHaveValue('/srv/')
  await expect(field).toBeFocused()
  // hidden folders only once a dot is typed
  await expect(list.getByRole('option')).toHaveText(['backups', 'media'])
  await page.keyboard.type('m')
  await expect(list.getByRole('option')).toHaveText(['media'])
  await list.getByRole('option', { name: 'media' }).click()
  await expect(field).toHaveValue('/srv/media/')
  await expect(field).toBeFocused()
  await expect(list.getByRole('option')).toHaveText(['movies', 'music'])

  // leaving the field drops the last /; the folder is there, so nothing is said under the row
  const target = dialog.getByRole('combobox', { name: 'Path in the container' })
  await target.focus()
  await expect(field).toHaveValue('/srv/media')
  await target.fill('/media')

  // a folder that is not there: Docker creates it, as root, when the service starts. Said while the field still has
  // the focus, so leaving it moves nothing below the row
  await field.fill('/srv/new-share')
  await expectSaid(page, dialog, 'No folders starting with new-share in /srv')
  const missing = dialog.getByText('Missing: Docker creates it when the service starts, owned by root')
  await expect(missing).toBeVisible()
  await expect(field).toBeFocused()
  await expect(field).toHaveAccessibleDescription(
    'Missing: Docker creates it when the service starts, owned by root',
  )
  await target.focus()
  await expect(missing).toBeVisible()
  // a warning, not an error: it can be staged
  await expect(dialog.getByRole('button', { name: 'Stage service' })).toBeEnabled()
  // the folders the field listed, and the one it checked; /s and /srv/m, the start of a suggestion, were not
  // checked, and /srv/media was known from /srv's listing
  expect(new Set(asked)).toEqual(new Set(['/', '/srv', '/srv/media', '/srv/new-share']))

  // typing on, key by key: the line stays until the answer for the new name comes, so nothing below it moves. The
  // caret goes to the end by script: End does not move it on macOS
  await field.focus()
  await field.evaluate((el) => {
    const input = el as unknown as { value: string; setSelectionRange(start: number, end: number): void }
    input.setSelectionRange(input.value.length, input.value.length)
  })
  for (const key of ['-', '2']) {
    await field.press(key)
    expect(await missing.isVisible()).toBe(true)
  }
  await expect(field).toHaveValue('/srv/new-share-2')
  await expect.poll(() => asked).toContain('/srv/new-share-2')
  await expect(missing).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('leaving the host folder field keeps what was typed, and leaving a stored path untouched changes nothing', async ({
  page,
}) => {
  await stubQuery(
    page,
    'hostFolders.list',
    (input: { path: string }) =>
      SERVER_FOLDERS[input.path] ?? { ...folderList(input.path, []), state: 'missing', exists: false },
  )
  await stubImagePull(page, 'httpd:2.4')
  const dialog = await configureImage(page, 'httpd:2.4', 'httpd')
  await dialog.getByRole('button', { name: 'Host folder', exact: true }).click()
  const field = dialog.getByRole('combobox', { name: 'Host folder' })
  const list = page.getByRole('listbox', { name: 'Folders on the server' })
  const target = dialog.getByRole('combobox', { name: 'Path in the container' })

  // the start of a suggestion, left with Tab or a click elsewhere: what was typed stays, nothing is completed
  await field.fill('/srv/me')
  await expect(list.getByRole('option')).toHaveText(['media'])
  await field.press('Tab')
  await expect(field).toHaveValue('/srv/me')
  await field.fill('/srv/b')
  await expect(list.getByRole('option')).toHaveText(['backups'])
  await target.click()
  await expect(field).toHaveValue('/srv/b')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()

  // A service whose host folder is stored with a trailing slash, which leaving the field would tidy away after an
  // edit (staged only, never deployed). Tabbing through it, or clicking in and out, is no edit: nothing to stage.
  const project = await query<{ id: string }>(page, 'projects.get', { slug: PROJECT.slug })
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: project.id,
    name: 'folders',
    source: { type: 'image', image: 'httpd:2.4' },
    mounts: [{ type: 'bind', source: '/srv/media/', target: '/media', readOnly: false }],
  })
  try {
    await page.goto(`/projects/${PROJECT.slug}?service=folders`)
    const sheet = serviceSheet(page, 'folders')
    await sheet.getByRole('tab', { name: 'Volumes' }).click()
    const stored = sheet.getByRole('combobox', { name: 'Host folder' })
    await expect(stored).toHaveValue('/srv/media/')
    await stored.focus()
    await stored.press('Tab')
    await stored.click()
    await sheet.getByRole('combobox', { name: 'Path in the container' }).click()
    await expect(stored).toHaveValue('/srv/media/')
    await expect(sheet.getByText('Not staged yet')).toHaveCount(0)
    await expect(sheet.getByRole('button', { name: 'Reset' })).toHaveCount(0)
  } finally {
    await call(page, 'services.discard', { id })
  }
})

test('How volumes work opens from the keyboard, explains volumes and host folders, and Escape closes it', async ({
  page,
}) => {
  await stubImagePull(page, 'nginx:alpine')
  const dialog = await configureImage(page, 'nginx:alpine', 'nginx')
  const help = dialog.getByRole('button', { name: 'How volumes work' })
  await help.focus()
  await page.keyboard.press('Enter')
  const popover = page.getByRole('dialog', { name: 'Volumes and host folders' })
  await expect(popover).toBeVisible()
  await expect(popover).toContainText(
    "A volume is a folder on the server: volumes/<name> in Space station's data folder",
  )
  // deleted on the Volumes page, or with its service or its project when their delete dialog's box is ticked
  await expect(popover).toContainText(
    'kept across deploys until you delete it: on the Volumes page, or with its service or its project by ticking Also delete its volumes',
  )
  await expect(popover).toContainText('Any service of any project can mount it')
  await expect(popover).toContainText('Docker copies in the files the image has at that path')
  await expect(popover).toContainText(
    "A host folder is a path on the server itself, not inside Space station's container",
  )
  // the first Escape closes the explanation only, and the focus goes back to its button
  await page.keyboard.press('Escape')
  await expect(popover).toBeHidden()
  await expect(dialog).toBeVisible()
  await expect(help).toBeFocused()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

const TARGET_TIP =
  'Only for a Dockerfile with several stages (FROM … AS name): the stage to build, as with docker build --target. Leave it empty to build the last stage.'

test('Root directory, Dockerfile and Build target each take a row and say what they are', async ({
  page,
}) => {
  const dialog = await openNewService(page)
  await dialog.getByRole('tab', { name: 'GitHub repository' }).click()
  const root = dialog.getByRole('textbox', { name: 'Root directory' })
  const dockerfile = dialog.getByRole('textbox', { name: 'Dockerfile' })
  const target = dialog.getByRole('textbox', { name: 'Build target' })
  await expect(root).toHaveAccessibleDescription(/build context/)
  await expect(dockerfile).toHaveAccessibleDescription(/relative to the root directory/)
  await expect(target).toHaveAccessibleDescription(/stage .* to build/)
  // one under the other, each as wide as the form
  const [a, b, c] = await Promise.all([root, dockerfile, target].map((f) => f.boundingBox()))
  const form = await dialog.getByRole('tabpanel', { name: 'GitHub repository' }).boundingBox()
  for (const box of [a, b, c]) {
    expect(box?.x).toBe(a?.x)
    expect(box?.width).toBeGreaterThan((form?.width ?? 0) - 50)
  }
  expect((a?.y ?? 0) < (b?.y ?? 0) && (b?.y ?? 0) < (c?.y ?? 0)).toBe(true)

  // the info button explains Build target when Tab reaches it, and Enter toggles it; a focus the user did not move
  // there (a script's, as a dialog's autofocus) leaves it closed
  const info = dialog.getByRole('button', { name: 'About Build target' })
  const tip = page.getByRole('tooltip')
  await info.focus()
  await expect(info).toBeFocused()
  await expect(tip).toHaveCount(0)
  await info.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(info).toBeFocused()
  await expect(tip).toHaveText(TARGET_TIP)
  await expect(info).toHaveAccessibleDescription(TARGET_TIP)
  await info.press('Enter')
  await expect(tip).toBeHidden()
  await info.press('Enter')
  await expect(tip).toHaveText(TARGET_TIP)
})

test('the icon picker finds an icon, takes a colour and an icon, and scrolls to one far down', async ({
  page,
}) => {
  await stubImagePull(page, 'grafana/grafana:11')
  const dialog = await configureImage(page, 'grafana/grafana:11', 'grafana')
  const trigger = dialog.getByRole('button', { name: 'Change icon' })
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Icon' })
  const search = picker.getByRole('textbox', { name: 'Search icons' })
  await expect(search).toBeFocused()
  // the image's guess is the icon picked so far
  await expect(picker.getByRole('button', { name: 'Grafana', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )

  // a colour keeps the popover open
  const colours = picker.getByRole('radiogroup', { name: 'Icon colour' })
  await expect(colours.getByRole('radio', { name: 'Auto' })).toBeChecked()
  await colours.getByRole('radio', { name: 'Indigo' }).click()
  await expect(colours.getByRole('radio', { name: 'Indigo' })).toBeChecked()
  await expect(picker).toBeVisible()

  // a search that finds nothing says so; one that does is entered with Down, and an icon picked closes it
  await search.fill('no icon is called this')
  await expect(picker.getByRole('status')).toHaveText('No icon matches “no icon is called this”')
  await search.fill('camera')
  await search.press('ArrowDown')
  await expect(picker.getByRole('button', { name: 'Camera (CCTV)', exact: true })).toBeFocused()
  // one tab stop: the arrow keys move in the grid
  await page.keyboard.press('ArrowRight')
  const camera = picker.getByRole('button', { name: 'Camera', exact: true })
  await expect(camera).toBeFocused()
  await expect(camera).toHaveAttribute('tabindex', '0')
  await expect(picker.getByRole('button', { name: 'Camera (CCTV)', exact: true })).toHaveAttribute(
    'tabindex',
    '-1',
  )
  await page.keyboard.press('Enter')
  await expect(picker).toBeHidden()
  await expect(trigger).toBeFocused()

  // the grid scrolls inside the dialog with the wheel, down to the last logo
  await trigger.click()
  const last = picker.getByRole('button', { name: 'Mealie', exact: true })
  await expect(last).not.toBeInViewport()
  await picker.getByRole('button', { name: 'Camera', exact: true }).hover()
  await expect(async () => {
    await page.mouse.wheel(0, 600)
    await expect(last).toBeInViewport({ timeout: 200 })
  }).toPass()
  await last.click()
  await expect(picker).toBeHidden()

  await dialog.getByRole('button', { name: 'Stage service' }).click()
  await expect(dialog).toBeHidden()
  const project = await query<{ services: { id: string; slug: string; icon: string; iconColor: string }[] }>(
    page,
    'projects.get',
    { slug: PROJECT.slug },
  )
  const staged = project.services.find((s) => s.slug === 'grafana')
  try {
    expect(staged).toMatchObject({ icon: 'logo-mealie', iconColor: 'indigo' })
  } finally {
    if (staged) await call(page, 'services.discard', { id: staged.id })
  }
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true })

  test('a tap on the info button shows what Build target is, and the next one hides it', async ({ page }) => {
    const dialog = await openNewService(page)
    await dialog.getByRole('tab', { name: 'GitHub repository' }).tap()
    const info = dialog.getByRole('button', { name: 'About Build target' })
    const tip = page.getByRole('tooltip')
    await info.tap()
    await expect(tip).toHaveText(TARGET_TIP)
    await info.tap()
    await expect(tip).toBeHidden()
  })
})
