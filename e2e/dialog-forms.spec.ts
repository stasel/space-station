import { expect, type Locator, type Page, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import { failQuery, openProject, serviceSheet, stubQuery } from './helpers.ts'

/**
 * The forms of the New project and New service dialogs: the dialog's size and tabs, the image combobox (suggestions,
 * keyboard, Escape), the tag picker, the GitHub repository suggestions and build fields, the accessible names of the
 * ports editor and the variable rows. Nothing here needs the network: Docker Hub's search and tag lists and GitHub's
 * answers are given in the browser, a registry image is refused by the panel before it asks anyone, and "Skip the
 * check" stages without pulling.
 */
const PROJECT = { name: `Forms ${RUN}`, slug: `forms-${RUN}` }

test.describe.configure({ mode: 'serial' })
// the size the suggestions were clipped at
test.use({ viewport: { width: 1280, height: 800 } })

/** Twelve search results, the most the panel asks Docker for. */
const RESULTS = Array.from({ length: 12 }, (_, i) => ({
  name: i === 0 ? 'postgres' : `someone/postgres-${i}`,
  description: `PostgreSQL image number ${i}`,
  stars: 1000 - i,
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

/** Lists one domain, so the ports editor offers subdomains (adding a real one would start Caddy). */
async function stubDomains(page: Page): Promise<void> {
  const domain = {
    id: 'formsdomain',
    name: DOMAIN,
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
  }
  await stubQuery(page, 'domains.list', [domain])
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
  await slug.fill(PROJECT.slug)
  await expect(slug).toHaveAttribute('aria-invalid', 'false')
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { level: 1, name: PROJECT.name })).toBeVisible()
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
    /^postgres\s*, official image\s+PostgreSQL image number 0\s+1k stars$/,
  )
  await input.press('ArrowUp')
  const last = options.last()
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

test('the ports editor names its controls and flags an empty subdomain only once it was left', async ({
  page,
}) => {
  await stubDomains(page)
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Skip the check' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('nginx')

  await dialog.getByRole('button', { name: 'Add port' }).click()
  await dialog
    .getByRole('group', { name: 'New port' })
    .getByRole('textbox', { name: 'Container port' })
    .fill('8080')
  const port = dialog.getByRole('group', { name: 'Port 8080/tcp' })
  await expect(port.getByRole('combobox', { name: 'Protocol' })).toHaveText('TCP')
  await expect(port.getByRole('textbox', { name: 'Label' })).toBeVisible()
  await expect(port.getByRole('button', { name: 'Remove port' })).toBeVisible()

  // host binding
  const expose = port.getByRole('switch', { name: 'Expose on host', exact: true })
  await expect(expose).toHaveAccessibleDescription('For non-HTTP clients such as a database tool on your LAN')
  await expose.click()
  await expect(port.getByRole('textbox', { name: 'Host port' })).toHaveValue('8080')
  await port.getByRole('combobox', { name: 'Host IP', exact: true }).click()
  await page.getByRole('option', { name: 'Specific address…' }).click()
  const ip = port.getByRole('textbox', { name: 'Host IP address' })
  await expect(ip).toHaveValue('127.0.0.1')
  await expect(ip).toHaveAttribute('aria-invalid', 'false')
  await ip.fill('not-an-ip')
  await expect(ip).toHaveAttribute('aria-invalid', 'true')
  await expect(ip).toHaveAccessibleDescription('Enter an IPv4 or IPv6 address')
  await ip.fill('127.0.0.1')

  // a new subdomain takes the focus, and says nothing until it is left empty
  await port.getByRole('button', { name: 'Add subdomain' }).click()
  const sub = port.getByRole('textbox', { name: 'Subdomain' })
  await expect(sub).toBeFocused()
  await expect(sub).toHaveAttribute('aria-invalid', 'false')
  await expect(port.getByText('Enter a subdomain')).toHaveCount(0)
  await expect(port.getByRole('combobox', { name: 'Domain' })).toHaveText(DOMAIN)
  await expect(port.getByRole('button', { name: 'Remove subdomain' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Stage service' })).toBeDisabled()
  await sub.press('Tab')
  await expect(sub).toHaveAttribute('aria-invalid', 'true')
  await expect(sub).toHaveAccessibleDescription('Enter a subdomain, or @ for the domain itself')

  await sub.fill('Bad_Name')
  await expect(sub).toHaveValue('bad_name')
  await expect(sub).toHaveAccessibleDescription(
    'One DNS label (letters, digits, dashes), or @ for the domain itself',
  )
  await sub.fill('app')
  await expect(sub).toHaveAttribute('aria-invalid', 'false')
  await expect(sub).toHaveAccessibleDescription(`http://app.${DOMAIN} → :8080`)
  await expect(dialog.getByRole('button', { name: 'Stage service' })).toBeEnabled()

  await port.getByRole('button', { name: 'Remove subdomain' }).click()
  await expect(sub).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('the variable rows name their buttons after the variable', async ({ page }) => {
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Skip the check' }).click()
  const env = dialog.getByRole('textbox', { name: 'Variables' })
  await env.fill('GREETING=hello\nAPI_TOKEN=s3cret')
  await expect(env).toHaveAccessibleDescription(/^2 variables\s*· stored as secrets:\s*API_TOKEN$/)
  await dialog.getByRole('button', { name: 'Stage service' }).click()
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

test('a Ports edit that only reorders the ports is no change, so the section stays clean', async ({
  page,
}) => {
  const dialog = await openNewService(page)
  await dialog.getByRole('combobox', { name: 'Docker image' }).fill('nginx:alpine')
  await dialog.getByRole('button', { name: 'Skip the check' }).click()
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('ports-order')
  for (const p of ['80', '8080']) {
    await dialog.getByRole('button', { name: 'Add port' }).click()
    await dialog
      .getByRole('group', { name: 'New port' })
      .getByRole('textbox', { name: 'Container port' })
      .fill(p)
  }
  await dialog.getByRole('button', { name: 'Stage service' }).click()
  await expect(dialog).toBeHidden()

  const sheet = serviceSheet(page, 'ports-order')
  await sheet.getByRole('tab', { name: 'Networking' }).click()
  const unstaged = sheet.getByText('Not staged yet')
  // port 80 removed and added again: now after 8080, which runs the same
  await sheet.getByRole('group', { name: 'Port 80/tcp' }).getByRole('button', { name: 'Remove port' }).click()
  await sheet.getByRole('button', { name: 'Add port' }).click()
  await sheet
    .getByRole('group', { name: 'New port' })
    .getByRole('textbox', { name: 'Container port' })
    .fill('80')
  const ports = sheet.getByRole('group', { name: /^Port / })
  await expect(ports).toHaveCount(2)
  await expect(ports.first()).toHaveAccessibleName('Port 8080/tcp')
  await expect(ports.last()).toHaveAccessibleName('Port 80/tcp')
  await expect(unstaged).toHaveCount(0)
  // a real edit still counts
  await sheet.getByRole('group', { name: 'Port 80/tcp' }).getByRole('textbox', { name: 'Label' }).fill('web')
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
  const noAccount = /^Public repositories work as they are/

  // before the slash there is no owner to ask about
  await repo.pressSequentially('limited')
  await expectSaid(page, dialog, 'Type the owner and a slash')
  // a list that fails says why in place of the suggestions, not as an error of the field
  await repo.pressSequentially('/')
  await expectSaid(page, dialog, RATE_LIMITED)
  await expect(repo).toHaveAccessibleDescription(noAccount)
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
  await stubQuery(page, 'github.status', { connected: true, login: GH_OWNER })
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

  // the info button explains Build target on focus, and Enter toggles it
  const info = dialog.getByRole('button', { name: 'About Build target' })
  const tip = page.getByRole('tooltip')
  await info.focus()
  await expect(tip).toHaveText(TARGET_TIP)
  await expect(info).toHaveAccessibleDescription(TARGET_TIP)
  await info.press('Enter')
  await expect(tip).toBeHidden()
  await info.press('Enter')
  await expect(tip).toHaveText(TARGET_TIP)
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
