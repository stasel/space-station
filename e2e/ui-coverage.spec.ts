import { expect, type Locator, type Page, test } from '@playwright/test'
import { isOurs, LABEL } from '../apps/server/src/docker/labels.ts'
import { CONTAINER_TIMEOUT, DEPLOY_TIMEOUT, RUN } from './fixtures.ts'
import {
  call,
  createProject,
  deploymentRow,
  deployReviewed,
  expectInfo,
  expectOnline,
  failQuery,
  openProject,
  openReview,
  openService,
  query,
  serviceCard,
  stageImageService,
  stubMutation,
  stubQuery,
  toast,
  withSignedInPage,
} from './helpers.ts'
import { dockerApi, readState } from './instance.ts'

/**
 * Back up now and Clean up (stubbed) on the System page, and parts of the UI that only had server-side tests: the exposed ports of a service's
 * image and the port scan in its settings, the HTTP health check port they suggest, staging its port mappings and
 * HTTP addresses apart (host network mode too), the resource limit sliders, the capability pickers, the drift badge
 * and banner with their fixes, the controls in a service's sheet, why a crashed service is down, and the build log of a
 * GitHub deployment. Its own project; the services, the project and their containers are removed at the end (the e2e
 * panel removes the rest).
 */
test.describe.configure({ mode: 'serial' })

const PROJECT = { name: `UI ${RUN}`, slug: `ui-${RUN}` }
/** nginx serves one more port, which its image doesn't expose: the scan of the running container finds it. */
const EXTRA_PORT = 8081
const NGINX_COMMAND = `sh -c 'echo "server { listen ${EXTRA_PORT}; return 204; }" > /etc/nginx/conf.d/ui-coverage.conf && exec nginx -g "daemon off;"'`
/** A host port for a mapping that is only staged, then discarded: nothing ever binds it. */
const STAGED_HOST_PORT = 18081
/**
 * A domain to choose, listed in the browser only: a real one would start the proxy. One test creates a real domain on
 * purpose (the server checks a staged address against its own) and removes it at its end.
 */
const STUB_DOMAIN = 'ui.localhost'
const STUB_DOMAIN_ROW = {
  id: 'uidomain01',
  name: STUB_DOMAIN,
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
/** The tiny public repository apps/server/test/docker/github.test.ts builds: busybox httpd on port 8000. */
const REPO = 'crccheck/docker-hello-world'
const REPO_SERVICE = 'docker-hello-world'

/**
 * The container of a service's active deployment in this spec's project, found by the labels of the e2e panel
 * (never by name) and checked to be the e2e panel's own before the tests change it behind the panel's back. Right
 * after a start-first deploy the previous container still runs for a few seconds: the deployment label tells them
 * apart.
 */
async function activeContainer(page: Page, service: string) {
  const instanceId = readState()?.instanceId
  if (!instanceId) throw new Error('The e2e panel recorded no instance id: is e2e/server.ts running?')
  const project = await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', {
    slug: PROJECT.slug,
  })
  const id = project.services.find((s) => s.slug === service)?.id
  if (!id) throw new Error(`${service} is not in ${PROJECT.slug}`)
  const active = (await query<{ activeDeployment: { id: string } | null }>(page, 'services.get', { id }))
    .activeDeployment
  if (!active) throw new Error(`${service} has no active deployment`)
  const docker = await dockerApi()
  const found = await docker.listContainers({
    all: true,
    filters: {
      label: [
        `${LABEL.managed}=true`,
        `${LABEL.instance}=${instanceId}`,
        `${LABEL.role}=service`,
        `${LABEL.project}=${PROJECT.slug}`,
        `${LABEL.service}=${service}`,
        `${LABEL.deployment}=${active.id}`,
      ],
    },
  })
  expect(found).toHaveLength(1)
  const [c] = found
  if (!c || !isOurs(c.Labels, instanceId)) throw new Error(`No container of ${service} of this Space station`)
  return { serviceId: id, container: docker.getContainer(c.Id) }
}

/** The restart policy of the active container of a service. */
async function restartPolicy(page: Page, service: string): Promise<string | undefined> {
  const { container } = await activeContainer(page, service)
  return (await container.inspect()).HostConfig.RestartPolicy?.Name
}

/** Sets the restart policy as `docker update --restart` does, behind the panel's back. */
async function setRestartPolicy(page: Page, service: string, name: string): Promise<void> {
  const { container } = await activeContainer(page, service)
  await container.update({ RestartPolicy: { Name: name } })
}

/** A settings section of the service sheet, by its title. */
const settingsSection = (sheet: Locator, title: string) =>
  sheet.locator('section').filter({ has: sheet.page().getByRole('heading', { name: title, exact: true }) })

/** The drift banner of a service sheet. */
const driftBanner = (sheet: Locator) =>
  sheet.getByRole('alert').filter({ hasText: 'The running container differs from its deployment' })

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    type ProjectView = { id: string; services: { id: string; slug: string }[] }
    // no project when the tests stopped before making it
    const project = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug }).catch(() => null)
    if (!project) return
    for (const s of project.services)
      await call(page, 'services.stageDelete', { id: s.id, withVolumes: true, confirm: s.slug })
    await call(page, 'changes.deploy', { projectId: project.id })
    await call(page, 'projects.delete', { id: project.id, confirm: PROJECT.slug })
  })
})

test('Back up now makes a copy of the database, lists it and records it', async ({ page }) => {
  await page.goto('/system')
  const section = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { level: 2, name: 'Database backups' }) })
  // the start of the e2e panel made the day's copy
  await expect(section.getByRole('row').filter({ hasText: 'daily' })).toHaveCount(1)
  await expect(section.getByRole('cell', { name: 'on demand', exact: true })).toHaveCount(0)

  await section.getByRole('button', { name: 'Back up now' }).click()
  const done = toast(page, 'Database backed up')
  await expect(done).toBeVisible()
  const name = (await done.textContent())?.match(/space-station-\d{4}-\d{2}-\d{2}T[\d-]+Z\.db/)?.[0]
  if (!name) throw new Error(`The toast names no copy: ${await done.textContent()}`)

  await expect(section.getByRole('row').filter({ hasText: name })).toContainText('on demand')
  await expect(section.getByRole('row').filter({ hasText: 'daily' })).toHaveCount(1)
  await expect(section.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('row').filter({ hasText: 'system.backup' }).first()).toContainText(name)
})

test('a copy made while the page still loads its list shows up in the list and the audit log', async ({
  page,
}) => {
  // the page's first load of the list is answered before the copy is made and arrives after it
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let held = false
  await page.route(/\/api\/trpc\/[^?]*system\.backups/, async (route) => {
    if (held) return route.continue()
    held = true
    const response = await route.fetch()
    await released
    await route.fulfill({ response })
  })
  await page.goto('/system')
  const section = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { level: 2, name: 'Database backups' }) })
  await section.getByRole('button', { name: 'Back up now' }).click()
  const done = toast(page, 'Database backed up')
  await expect(done).toBeVisible()
  const name = (await done.textContent())?.match(/space-station-\d{4}-\d{2}-\d{2}T[\d-]+Z\.db/)?.[0]
  if (!name) throw new Error(`The toast names no copy: ${await done.textContent()}`)
  release()

  await expect(section.getByRole('row').filter({ hasText: name })).toContainText('on demand')
  await expect(page.getByRole('row').filter({ hasText: 'system.backup' }).first()).toContainText(name)
})

test('Clean up shows what it would remove and the two options unticked, and runs what was confirmed', async ({
  page,
}) => {
  // the preview and both mutations are stubbed: the e2e panel shares the machine's Docker, and no test may clean it
  const MB = 1024 ** 2
  const now = Date.now()
  const image = (c: string, o: Record<string, unknown>) => ({
    id: `sha256:${c.repeat(64)}`,
    createdAt: now - 30 * 86_400_000,
    service: null,
    unusedSince: null,
    ...o,
  })
  const preview = {
    images: [
      image('a', {
        tags: ['postgres:16'],
        size: 400 * MB,
        source: 'pulled',
        unusedSince: now - 8 * 86_400_000,
      }),
      image('b', { tags: [], size: 100 * MB, source: 'built', service: 'shop/web' }),
      image('c', { tags: ['redis:7'], size: 50 * MB, source: 'backfill', unusedSince: now - 86_400_000 }),
    ],
    containers: [{ id: 'c1', name: 'space-station-probe-1', state: 'exited', createdAt: now, volume: null }],
    networks: [{ id: 'n1', name: 'p-gone', createdAt: now }],
    size: 550 * MB,
    pulledImagesOff: null,
    buildCache: { size: 2048 * MB, unavailable: null },
    untagged: {
      images: [{ id: `sha256:${'d'.repeat(64)}`, size: 30 * MB, createdAt: now }],
      size: 30 * MB,
      unavailable: null,
    },
    lastRun: { at: now - 3 * 3_600_000, removed: 4, freed: 200 * MB },
    running: false,
  }
  await stubQuery(page, 'system.cleanupPreview', () => preview)
  const runs: unknown[] = []
  await stubMutation(page, 'system.cleanupRun', (input) => {
    runs.push(input)
    return {
      removed: [],
      kept: [],
      images: 3,
      containers: 1,
      networks: 1,
      freed: 2598 * MB,
      buildCache: 2048 * MB,
    }
  })
  let auto = true
  let scheduled = true
  const switched: unknown[] = []
  await stubQuery(page, 'settings.autoCleanup', () => ({ enabled: auto, scheduled }))
  await stubMutation(page, 'settings.setAutoCleanup', (input) => {
    switched.push(input)
    auto = (input as { enabled: boolean }).enabled
    return { enabled: auto, scheduled }
  })

  await page.goto('/system')
  const section = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { level: 2, name: 'Clean up' }) })
  await expect(section.getByText('Up to 550.0 MB reclaimable', { exact: true })).toBeVisible()
  await expect(
    section.getByText('Last automatic run 3 hours ago · freed up to 200.0 MB', { exact: true }),
  ).toBeVisible()
  const automatic = section.getByRole('switch', { name: 'Automatic' })
  await expect(automatic).toBeChecked()
  await automatic.click()
  await expect(automatic).not.toBeChecked()
  expect(switched).toEqual([{ enabled: false }])

  await section.getByRole('button', { name: 'Clean up now' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Clean up now' })
  await expect(dialog).toBeVisible()
  const pulled = dialog.getByRole('region', { name: 'Pulled images no container uses' })
  await expect(pulled).toContainText('400.0 MB')
  await expect(pulled.getByRole('listitem')).toHaveCount(1)
  await expect(pulled.getByRole('listitem')).toContainText('postgres:16')
  await expect(dialog.getByRole('region', { name: 'Built images no deployment uses' })).toContainText(
    `untagged image ${'b'.repeat(12)} · for shop/web`,
  )
  await expect(dialog.getByRole('region', { name: 'Older images' })).toContainText('redis:7')
  await expect(dialog.getByRole('region', { name: 'Helper containers' })).toContainText(
    'space-station-probe-1 · helper, exited',
  )
  await expect(dialog.getByRole('region', { name: 'Networks left behind' })).toContainText('p-gone')

  // the two options of the whole Docker host start unticked, each with what it costs
  const cache = dialog.getByRole('checkbox', { name: 'Build cache (whole Docker host)' })
  const untagged = dialog.getByRole('checkbox', { name: 'Untagged images from other Docker work' })
  await expect(cache).not.toBeChecked()
  await expect(untagged).not.toBeChecked()
  await expect(cache).toHaveAccessibleDescription(/starts without a cache next time/)
  await expect(untagged).toHaveAccessibleDescription(/pulled by digest/)
  await expect(dialog).toContainText('up to 2.0 GB')
  // the untagged images: how many, not only their size
  await expect(dialog).toContainText('1 image, up to 30.0 MB')
  await expect(dialog.getByRole('button', { name: 'Clean up (up to 550.0 MB)' })).toBeVisible()
  await cache.click()
  await dialog.getByRole('button', { name: 'Clean up (up to 2.5 GB)' }).click()
  await expect(dialog.getByRole('status')).toHaveText(
    'Removed 3 images, 1 container, 1 network and the build cache. Up to 2.5 GB freed.',
  )
  expect(runs).toEqual([{ buildCache: true, untagged: [] }])
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toBeHidden()

  // while a cleanup runs (the automatic one, say), the button says so and opens nothing; a start that schedules no
  // automatic run (development, test) says so beside the switch
  preview.running = true
  scheduled = false
  await page.reload()
  await expect(automatic).toHaveAccessibleDescription(/This start runs no automatic cleanup/)
  const button = section.getByRole('button', { name: 'Clean up now' })
  await expect(button).toHaveAccessibleDescription('A cleanup is running')
  await expect(button).toHaveAttribute('aria-disabled', 'true')
  // a click that would wait for the button to be enabled: forced, it still opens nothing
  await button.click({ force: true })
  await expect(dialog).toBeHidden()
  expect(runs).toHaveLength(1)
})

test('stages and deploys nginx serving a port its image does not expose', async ({ page }) => {
  await createProject(page, PROJECT)
  // no port mapping, no HTTP address: the dialog only lists the image's 80
  const sheet = await stageImageService(page, PROJECT, 'nginx:alpine', 'nginx')
  await sheet.getByRole('tab', { name: 'Advanced' }).click()
  await sheet.getByLabel('Start command', { exact: true }).fill(NGINX_COMMAND)
  await sheet.getByRole('button', { name: 'Stage changes' }).click()
  await expect(sheet.getByRole('button', { name: 'Stage changes' })).toBeHidden()

  await openProject(page, PROJECT)
  await deployReviewed(
    await openReview(page.getByRole('button', { name: 'Review & deploy' })),
    'Deploy 1 change',
  )
  await expectOnline(page, 'nginx')
})

test('Scan the running container lists the ports nginx listens on, and they forward or get an HTTP address', async ({
  page,
}) => {
  // a domain for the address to go on, answered in the browser (with none, the Add a domain dialog would open first)
  await stubQuery(page, 'domains.list', [STUB_DOMAIN_ROW])
  const sheet = await openService(page, PROJECT, 'nginx')
  await sheet.getByRole('tab', { name: 'Networking' }).click()
  const exposed = settingsSection(sheet, 'Exposed ports')
  const list = exposed.getByRole('list', { name: 'Exposed ports' })
  const items = list.getByRole('listitem')
  // without a scan: the port the image exposes, read from the image the deployment runs (said behind the section's
  // info button); whether it listens is not known yet
  await expect(items).toHaveCount(1)
  await expect(items.nth(0)).toContainText('80/tcp')
  await expect(items.nth(0)).not.toContainText('listening')
  await expectInfo(
    exposed.getByRole('button', { name: 'About Exposed ports' }),
    'Read from the image of the current deployment (nginx:alpine).',
  )

  await exposed.getByRole('button', { name: 'Scan the running container' }).click()
  // 80, which the image exposes, and the port only the command opens
  await expect(items).toHaveCount(2)
  await expect(items.nth(0)).toContainText('80/tcp')
  await expect(items.nth(0)).toContainText('listening')
  await expect(items.nth(0)).not.toContainText('not listening')
  await expect(items.nth(1)).toContainText(`${EXTRA_PORT}/tcp`)
  await expect(items.nth(1)).toContainText('listening')
  await expect(exposed.getByText(/ listens on 2 ports$/)).toBeVisible()

  // Forward adds a mapping of the same port, its host port focused to change; nothing is staged
  await list.getByRole('button', { name: `Forward ${EXTRA_PORT}/tcp` }).click()
  const mappings = settingsSection(sheet, 'Port mappings')
  const added = mappings.getByRole('group', { name: `Port mapping ${EXTRA_PORT} to ${EXTRA_PORT}/tcp` })
  await expect(added.getByRole('textbox', { name: 'Host port' })).toBeFocused()
  await expect(items.nth(1)).toContainText('forwarded')
  await expect(mappings.getByText('Not staged yet')).toBeVisible()

  // an HTTP address goes to a TCP port: a new line pointed at it, its subdomain focused
  await list.getByRole('button', { name: 'Add an HTTP address for 80/tcp' }).click()
  const addresses = settingsSection(sheet, 'HTTP addresses')
  const address = addresses.getByRole('group', { name: 'New HTTP address' })
  await expect(address.getByRole('textbox', { name: 'Subdomain' })).toBeFocused()
  await expect(address.getByRole('textbox', { name: 'Container port' })).toHaveValue('80')
  await expect(items.nth(0)).toContainText('has an HTTP address')

  // the lines are edits like any other: Reset drops them, nothing was staged
  await mappings.getByRole('button', { name: 'Reset' }).click()
  await expect(added).toBeHidden()
  await addresses.getByRole('button', { name: 'Reset' }).click()
  await expect(address).toBeHidden()
  await expect(sheet.getByText('Not staged yet')).toHaveCount(0)

  // the image's port stays, as it was before the scan
  await exposed.getByRole('button', { name: 'Hide scan results' }).click()
  await expect(items).toHaveCount(1)
  await expect(items.nth(0)).not.toContainText('listening')
  await expect(exposed.getByRole('button', { name: 'Scan the running container' })).toBeFocused()

  // on the narrowest phone the table of its addresses is cut off at its box, its copy buttons' names with it: a tab
  // that is wider than the screen would slide sideways under a thumb
  await expect(sheet.getByRole('table', { name: 'Addresses' })).toContainText(`p-${PROJECT.slug}`)
  await page.setViewportSize({ width: 320, height: 800 })
  const scroller = sheet.getByRole('tabpanel', { name: 'Networking' }).locator('..')
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
})

test('with no domain, an exposed port asks for one before it gets an HTTP address, which then goes on it', async ({
  page,
}) => {
  // none, and the one the Add a domain dialog adds is listed in the browser too: a real one would start the proxy
  const listed: (typeof STUB_DOMAIN_ROW)[] = []
  await stubQuery(page, 'domains.list', listed)
  await stubQuery(page, 'domains.create', () => {
    listed.push(STUB_DOMAIN_ROW)
    return { id: STUB_DOMAIN_ROW.id }
  })
  const sheet = await openService(page, PROJECT, 'nginx')
  await sheet.getByRole('tab', { name: 'Networking' }).click()
  const list = settingsSection(sheet, 'Exposed ports').getByRole('list', { name: 'Exposed ports' })
  const addresses = settingsSection(sheet, 'HTTP addresses')
  await expect(addresses.getByRole('button', { name: 'Add a domain', exact: true })).toBeVisible()

  await list.getByRole('button', { name: 'Add an HTTP address for 80/tcp' }).click()
  const add = page.getByRole('dialog', { name: 'Add a domain' })
  await expect(add).toBeVisible()
  await add.getByRole('radio', { name: /^Local certificate authority/ }).click()
  await add.getByRole('textbox', { name: 'Domain', exact: true }).fill(STUB_DOMAIN)
  await add.getByRole('button', { name: 'Add domain', exact: true }).click()
  await expect(add).toBeHidden()
  // on the new domain and the port, its subdomain to fill in; only an edit, which Reset drops
  const address = addresses.getByRole('group', { name: 'New HTTP address' })
  await expect(address.getByRole('combobox', { name: 'Domain' })).toHaveText(STUB_DOMAIN)
  await expect(address.getByRole('textbox', { name: 'Container port' })).toHaveValue('80')
  await expect(address.getByRole('textbox', { name: 'Subdomain' })).toBeFocused()
  await addresses.getByRole('button', { name: 'Reset' }).click()
  await expect(address).toHaveCount(0)
  await expect(sheet.getByText('Not staged yet')).toHaveCount(0)
})

test("the exposed ports show the image's without a scan, and a new HTTP check or address starts on the likeliest", async ({
  page,
}) => {
  // the image the deployment runs exposes 3000 and a range (nginx:alpine only exposes 80, the last resort anyway)
  await stubQuery(page, 'ports.exposed', {
    ports: [
      { port: 3000, protocol: 'tcp' },
      { port: 5353, protocol: 'udp' },
    ],
    ranges: [{ start: 49152, end: 49160, protocol: 'udp' }],
    image: { origin: 'deployment', ref: 'example/app:1', id: `sha256:${'f'.repeat(64)}`, commit: null },
    reason: null,
  })
  await stubQuery(page, 'domains.list', [STUB_DOMAIN_ROW])
  const sheet = await openService(page, PROJECT, 'nginx')
  const networking = sheet.getByRole('tab', { name: 'Networking' })
  const advanced = sheet.getByRole('tab', { name: 'Advanced' })
  await networking.click()
  const exposed = settingsSection(sheet, 'Exposed ports')
  const items = exposed.getByRole('list', { name: 'Exposed ports' }).getByRole('listitem')
  await expect(items).toHaveCount(2)
  await expect(items.nth(0)).toContainText('3000/tcp')
  await expect(items.nth(0)).toContainText('likely HTTP')
  await expect(items.nth(1)).toContainText('5353/udp')
  await expect(exposed).toContainText('The image also exposes 49152-49160/udp.')
  await expectInfo(
    exposed.getByRole('button', { name: 'About Exposed ports' }),
    'Read from the image of the current deployment (example/app:1).',
  )

  // nginx has neither port mappings nor HTTP addresses: an HTTP check goes to the port its image exposes, not 80
  const deploy = settingsSection(sheet, 'Deploy')
  const checkPort = deploy.getByRole('textbox', { name: 'Health check port' })
  /** Switches the health check to an HTTP request and back, and says which port it started on. */
  const httpCheckPort = async () => {
    await advanced.click()
    await deploy.getByRole('combobox', { name: 'Health check' }).click()
    await page.getByRole('option', { name: 'HTTP request' }).click()
    const port = await checkPort.inputValue()
    await expect(deploy.getByRole('textbox', { name: 'Health check path' })).toHaveValue('/')
    // only an edit: nothing is staged
    await deploy.getByRole('button', { name: 'Reset' }).click()
    await expect(checkPort).toHaveCount(0)
    await expect(sheet.getByText('Not staged yet')).toHaveCount(0)
    await networking.click()
    return port
  }
  expect(await httpCheckPort()).toBe('3000')

  // a scan adds what nginx listens on: 80 ranks above 3000 for the check and a new HTTP address alike
  await exposed.getByRole('button', { name: 'Scan the running container' }).click()
  await expect(items).toHaveCount(4)
  await expect(items.filter({ hasText: /^80\/tcp/ })).toContainText('listening')
  expect(await httpCheckPort()).toBe('80')
  const addresses = settingsSection(sheet, 'HTTP addresses')
  /** Adds an HTTP address, says which port it started on, and resets the section again. */
  const newAddressPort = async () => {
    await addresses.getByRole('button', { name: 'Add HTTP address' }).click()
    const address = addresses.getByRole('group', { name: 'New HTTP address' })
    const port = await address.getByRole('textbox', { name: 'Container port' }).inputValue()
    // Reset, from the empty subdomain that has the focus: leaving it says the subdomain is missing only once the
    // click is over, so the footer stays under the pointer and the click lands
    await expect(address.getByRole('textbox', { name: 'Subdomain' })).toBeFocused()
    await addresses.getByRole('button', { name: 'Reset' }).click()
    await expect(address).toHaveCount(0)
    await expect(sheet.getByText('Not staged yet')).toHaveCount(0)
    return port
  }
  expect(await newAddressPort()).toBe('80')

  // a later scan finds 8080 on 127.0.0.1 only (answered in the browser: nginx has no such port). The proxy can't
  // reach it, so a new address keeps to 3000; the check's probe shares the container's network and takes 8080
  await stubQuery(page, 'ports.detect', {
    containerName: 'nginx-stub',
    ports: [
      { port: 3000, protocol: 'tcp', loopbackOnly: false },
      { port: 8080, protocol: 'tcp', loopbackOnly: true },
    ],
  })
  await exposed.getByRole('button', { name: 'Scan the running container' }).click()
  await expect(exposed.getByText('nginx-stub listens on 2 ports')).toBeVisible()
  await expect(items.filter({ hasText: '8080/tcp' })).toContainText('Listens on 127.0.0.1 only')
  expect(await newAddressPort()).toBe('3000')
  expect(await httpCheckPort()).toBe('8080')
})

test('the exposed ports follow a staged change of image, and a scan waits for its deploy', async ({
  page,
}) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  const project = await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', {
    slug: PROJECT.slug,
  })
  const id = project.services.find((s) => s.slug === 'nginx')?.id
  if (!id) throw new Error(`nginx is not in ${PROJECT.slug}`)
  /** An image no registry has: only staged, never deployed or pulled. */
  const missing = `stationtest-absent-${RUN}:1`
  await sheet.getByRole('tab', { name: 'Networking' }).click()
  const exposed = settingsSection(sheet, 'Exposed ports')
  const list = exposed.getByRole('list', { name: 'Exposed ports' })
  const scan = exposed.getByRole('button', { name: 'Scan the running container' })
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list).toContainText('80/tcp')
  await expect(scan).toBeEnabled()
  try {
    // staged elsewhere (another tab, the API): the open list follows without a reload
    await call(page, 'services.update', {
      id,
      change: { section: 'source', value: { type: 'image', image: missing } },
    })
    await expect(exposed).toContainText(
      `${missing} is not on the server yet: its ports show once a deploy pulls it.`,
    )
    await expect(list).toHaveCount(0)
    // the running container still runs nginx: a scan would describe that image, not the staged one. The button
    // says so in its tooltip and description
    await expect(scan).toBeDisabled()
    await expect(scan).toHaveAccessibleDescription(
      'The container runs the deployed image, not the staged one: deploy to scan it',
    )
  } finally {
    await call(page, 'services.discard', { id })
  }
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list).toContainText('80/tcp')
  await expectInfo(
    exposed.getByRole('button', { name: 'About Exposed ports' }),
    'Read from the image of the current deployment (nginx:alpine).',
  )
  await expect(scan).toBeEnabled()
})

test('Port mappings and HTTP addresses stage on their own, and a host-network mapping has one port', async ({
  page,
}) => {
  await stubQuery(page, 'domains.list', [STUB_DOMAIN_ROW])
  const sheet = await openService(page, PROJECT, 'nginx')
  const project = await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', {
    slug: PROJECT.slug,
  })
  const id = project.services.find((s) => s.slug === 'nginx')?.id
  if (!id) throw new Error(`nginx is not in ${PROJECT.slug}`)
  try {
    await sheet.getByRole('tab', { name: 'Networking' }).click()
    const mappings = settingsSection(sheet, 'Port mappings')
    const addresses = settingsSection(sheet, 'HTTP addresses')

    // a mapping typed from scratch, its container port first, and an address next to it: one edit per section
    await mappings.getByRole('button', { name: 'Add port mapping' }).click()
    await expect(
      mappings
        .getByRole('group', { name: 'New port mapping' })
        .getByRole('textbox', { name: 'Container port' }),
    ).toBeFocused()
    await page.keyboard.type(String(EXTRA_PORT))
    const hostPort = mappings
      .getByRole('group', { name: `Port mapping ${EXTRA_PORT} to ${EXTRA_PORT}/tcp` })
      .getByRole('textbox', { name: 'Host port' })
    // the host port follows the container port: once it has, a fill replaces it (a late copy would land after the
    // fill cleared the field, and the two would run together)
    await expect(hostPort).toHaveValue(String(EXTRA_PORT))
    await hostPort.fill(String(STAGED_HOST_PORT))
    await addresses.getByRole('button', { name: 'Add HTTP address' }).click()
    await addresses
      .getByRole('group', { name: 'New HTTP address' })
      .getByRole('textbox', { name: 'Subdomain' })
      .fill('ui')
    const address = addresses.getByRole('group', { name: `HTTP address ui.${STUB_DOMAIN}` })
    await address.getByRole('textbox', { name: 'Container port' }).fill('80')

    // staging the mappings stages them alone: the address stays, still to stage
    await mappings.getByRole('button', { name: 'Stage changes' }).click()
    await expect(mappings.getByText('Staged', { exact: true })).toBeVisible()
    await expect(mappings.getByText('Not staged yet')).toHaveCount(0)
    await expect(
      mappings.getByRole('group', { name: `Port mapping ${EXTRA_PORT} to ${STAGED_HOST_PORT}/tcp` }),
    ).toBeVisible()
    await expect(address).toBeVisible()
    await expect(addresses.getByText('Not staged yet')).toBeVisible()
    await expect(addresses.getByText('Staged', { exact: true })).toHaveCount(0)

    // the address goes as an HTTP address: the server checks its domain, which only this page lists
    await addresses.getByRole('button', { name: 'Stage changes' }).click()
    await expect(addresses.getByText('Unknown domain. Add it on the Domains page first.')).toBeVisible()
    await addresses.getByRole('button', { name: 'Reset' }).click()
    await expect(address).toBeHidden()

    // the review lists the mapping by its host port
    const review = await openReview(sheet.getByRole('button', { name: 'Review & deploy' }))
    await expect(
      review
        .getByRole('listitem')
        .filter({ has: page.getByText(`Host port ${STAGED_HOST_PORT}/tcp`, { exact: true }) }),
    ).toContainText(`container port ${EXTRA_PORT}`)
    await page.keyboard.press('Escape')
    await expect(review).toBeHidden()

    // in host network mode the app opens its ports on the server: a mapping is one port, staged as itself
    await call(page, 'services.discard', { id })
    await call(page, 'services.update', {
      id,
      change: { section: 'networking', value: { mode: 'host', shared: [] } },
    })
    // the image's ports stay listed, to add as the ports the app opens; there is nothing to scan
    const exposed = settingsSection(sheet, 'Exposed ports')
    await expect(exposed.getByRole('list', { name: 'Exposed ports' })).toContainText('80/tcp')
    const scan = exposed.getByRole('button', { name: 'Scan the running container' })
    await expect(scan).toHaveAccessibleDescription(
      "In host network mode the container's sockets are the server's: there is nothing to scan",
    )
    await expect(scan).toBeDisabled()
    await mappings.getByRole('button', { name: 'Add port mapping' }).click()
    const line = mappings.getByRole('group', { name: 'New port mapping' })
    await expect(line.getByRole('textbox', { name: 'Port', exact: true })).toBeFocused()
    await expect(line.getByRole('textbox', { name: 'Host port' })).toHaveCount(0)
    await page.keyboard.type(String(EXTRA_PORT))
    await expect(mappings.getByRole('group', { name: `Port mapping ${EXTRA_PORT}/tcp` })).toBeVisible()
    await mappings.getByRole('button', { name: 'Stage changes' }).click()
    await expect(mappings.getByText('Staged', { exact: true })).toBeVisible()
    const staged = await query<{ draft: { ports: unknown[] } | null }>(page, 'services.get', { id })
    expect(staged.draft?.ports).toEqual([
      { containerPort: EXTRA_PORT, protocol: 'tcp', hostPort: EXTRA_PORT, hostIp: '' },
    ])
  } finally {
    // the tests below deploy nginx as it was
    await call(page, 'services.discard', { id })
  }
})

test('a mapping or an address staged in another tab shows up, and the focus stays where the user has it', async ({
  page,
}) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  const project = await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', {
    slug: PROJECT.slug,
  })
  const id = project.services.find((s) => s.slug === 'nginx')?.id
  if (!id) throw new Error(`nginx is not in ${PROJECT.slug}`)
  // a real domain: the server checks a staged address against its own. Removed whatever happens (domains-cards needs
  // none), in a finally of its own, so a failed discard never leaves it
  const domain = `focus-${RUN}.localhost`
  const { id: domainId } = await call<{ id: string }>(page, 'domains.create', {
    name: domain,
    certMode: 'http',
    credentialId: null,
  })
  try {
    try {
      await sheet.getByRole('tab', { name: 'Networking' }).click()
      const mappings = settingsSection(sheet, 'Port mappings')
      const addresses = settingsSection(sheet, 'HTTP addresses')

      // typing the subdomain of a new address while a mapping is staged in another tab
      await addresses.getByRole('button', { name: 'Add HTTP address' }).click()
      const subdomain = addresses.getByRole('textbox', { name: 'Subdomain' })
      await expect(subdomain).toBeFocused()
      await page.keyboard.type('typing')
      await call(page, 'services.update', {
        id,
        change: {
          section: 'ports',
          value: [{ containerPort: EXTRA_PORT, protocol: 'tcp', hostPort: STAGED_HOST_PORT, hostIp: '' }],
        },
      })
      const mapping = mappings.getByRole('group', {
        name: `Port mapping ${EXTRA_PORT} to ${STAGED_HOST_PORT}/tcp`,
      })
      await expect(mapping).toBeVisible()
      await expect(subdomain).toBeFocused()
      await expect(subdomain).toHaveValue('typing')

      // and in a mapping while an address is staged in another tab
      await addresses.getByRole('button', { name: 'Reset' }).click()
      await expect(subdomain).toHaveCount(0)
      const hostPort = mapping.getByRole('textbox', { name: 'Host port' })
      await hostPort.click()
      await call(page, 'services.update', {
        id,
        change: { section: 'routes', value: [{ domainId, subdomain: 'outside', containerPort: 80 }] },
      })
      await expect(addresses.getByRole('group', { name: `HTTP address outside.${domain}` })).toBeVisible()
      await expect(hostPort).toBeFocused()

      // an address added here still takes the focus
      await addresses.getByRole('button', { name: 'Add HTTP address' }).click()
      await expect(
        addresses
          .getByRole('group', { name: 'New HTTP address' })
          .getByRole('textbox', { name: 'Subdomain' }),
      ).toBeFocused()
    } finally {
      await call(page, 'services.discard', { id })
    }
  } finally {
    await call(page, 'domains.delete', { id: domainId })
  }
})

test("an HTTP address's proxy options are switches in a popover, pills while not the default, staged and reviewed", async ({
  page,
}) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  const project = await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', {
    slug: PROJECT.slug,
  })
  const id = project.services.find((s) => s.slug === 'nginx')?.id
  if (!id) throw new Error(`nginx is not in ${PROJECT.slug}`)
  // a real plain HTTP domain to stage on (the server checks a staged address against its own), and an HTTPS one the
  // list only shows, for HTTP/3
  const domain = `proxy-${RUN}.localhost`
  const { id: domainId } = await call<{ id: string }>(page, 'domains.create', {
    name: domain,
    certMode: 'http',
    credentialId: null,
  })
  const secure = 'tls.localhost'
  await stubQuery(page, 'domains.list', [
    { ...STUB_DOMAIN_ROW, id: domainId, name: domain },
    { ...STUB_DOMAIN_ROW, id: 'uidomain02', name: secure, certMode: 'internal', scheme: 'https' },
  ])
  try {
    try {
      await sheet.getByRole('tab', { name: 'Networking' }).click()
      const addresses = settingsSection(sheet, 'HTTP addresses')
      await addresses.getByRole('button', { name: 'Add HTTP address' }).click()
      // the domain first: with a subdomain the line is named after its hostname
      const line = addresses.getByRole('group', { name: 'New HTTP address' })
      await line.getByRole('combobox', { name: 'Domain' }).click()
      await page.getByRole('option', { name: secure }).click()
      await line.getByRole('textbox', { name: 'Subdomain' }).fill('speed')
      const address = addresses.getByRole('group', { name: `HTTP address speed.${secure}` })
      await address.getByRole('textbox', { name: 'Container port' }).fill('80')

      // the defaults: no buffering, HTTP/3 on, and no pill for either; what each is for is behind its info button
      await address.getByRole('button', { name: 'Proxy options' }).click()
      const options = page.getByRole('dialog', { name: 'Proxy options' })
      const buffer = options.getByRole('switch', { name: 'Buffer uploads' })
      const http3 = options.getByRole('switch', { name: 'HTTP/3' })
      await expect(buffer).not.toBeChecked()
      await expect(http3).toBeChecked()
      const bufferInfo = /The proxy reads each upload in full \(up to 64 MB\)/
      await expect(buffer).toHaveAccessibleDescription(bufferInfo)
      await expectInfo(options.getByRole('button', { name: 'About Buffer uploads' }), bufferInfo)
      await expect(address.getByText('buffers uploads')).toHaveCount(0)

      // each shows as a pill while it holds
      await buffer.click()
      await expect(buffer).toBeChecked()
      await http3.click()
      await expect(http3).not.toBeChecked()
      await page.keyboard.press('Escape')
      await expect(options).toBeHidden()
      await expect(address.getByText('buffers uploads', { exact: true })).toBeVisible()
      await expect(address.getByText('no HTTP/3', { exact: true })).toBeVisible()

      // on a plain HTTP domain there is no HTTP/3 to turn off: its pill goes, and the option is off limits
      await address.getByRole('combobox', { name: 'Domain' }).click()
      await page.getByRole('option', { name: domain }).click()
      const plain = addresses.getByRole('group', { name: `HTTP address speed.${domain}` })
      await expect(plain.getByText('buffers uploads', { exact: true })).toBeVisible()
      await expect(plain.getByText('no HTTP/3', { exact: true })).toHaveCount(0)
      await plain.getByRole('button', { name: 'Proxy options' }).click()
      await expect(http3).toBeDisabled()
      await expect(http3).not.toBeChecked()
      await expect(http3).toHaveAccessibleDescription('Only HTTPS domains offer HTTP/3.')
      await page.keyboard.press('Escape')
      await expect(options).toBeHidden()

      // staged with the address, and a live change in the review
      await addresses.getByRole('button', { name: 'Stage changes' }).click()
      await expect(addresses.getByText('Staged', { exact: true })).toBeVisible()
      const staged = await query<{ draft: { routes: unknown[] } | null }>(page, 'services.get', { id })
      expect(staged.draft?.routes).toEqual([
        { domainId, subdomain: 'speed', containerPort: 80, bufferRequests: true, http3: false },
      ])
      const review = await openReview(sheet.getByRole('button', { name: 'Review & deploy' }))
      // as stored: plain HTTP has no HTTP/3 either way
      await expect(
        review.getByRole('listitem').filter({ has: page.getByText(`HTTP speed.${domain}`, { exact: true }) }),
      ).toContainText('port 80, buffers uploads, no HTTP/3')
      await page.keyboard.press('Escape')
      await expect(review).toBeHidden()
    } finally {
      await call(page, 'services.discard', { id })
    }
  } finally {
    await call(page, 'domains.delete', { id: domainId })
  }
})

test('host network mode says which port mappings the server would refuse it for, and links to them', async ({
  page,
}) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  const project = await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', {
    slug: PROJECT.slug,
  })
  const id = project.services.find((s) => s.slug === 'nginx')?.id
  if (!id) throw new Error(`nginx is not in ${PROJECT.slug}`)
  try {
    // two mappings: one host network mode takes as it is, then one made for bridge mode, whose host port is not
    // its container port (staged only, then discarded: nothing binds either port)
    await call(page, 'services.update', {
      id,
      change: {
        section: 'ports',
        value: [
          {
            containerPort: STAGED_HOST_PORT + 1,
            protocol: 'tcp',
            hostPort: STAGED_HOST_PORT + 1,
            hostIp: '',
          },
          { containerPort: EXTRA_PORT, protocol: 'tcp', hostPort: STAGED_HOST_PORT, hostIp: '' },
        ],
      },
    })
    await sheet.getByRole('tab', { name: 'Networking' }).click()
    const networks = settingsSection(sheet, 'Networks')
    const hostMode = networks.getByRole('switch', { name: 'Host network mode' })
    await hostMode.click()
    await expect(networks).toContainText(
      `Port mapping ${EXTRA_PORT} to ${STAGED_HOST_PORT}/tcp (LAN IP): use ${EXTRA_PORT} as the host port`,
    )
    await expect(hostMode).toHaveAccessibleDescription(/these port mappings must change first/)
    // not sent to be refused: the section says what to do
    await expect(networks.getByText('Change the port mappings first')).toBeVisible()
    await expect(networks.getByRole('button', { name: 'Stage changes' })).toBeDisabled()

    await expect(networks.locator('#host-mode-ports').getByRole('listitem')).toHaveCount(1)
    // the link goes to the field to change: the host port of that mapping (not the first one), selected so typing
    // replaces it
    await networks.getByRole('link', { name: 'Port mappings' }).click()
    const mappings = settingsSection(sheet, 'Port mappings')
    const mapping = mappings.getByRole('group', {
      name: `Port mapping ${EXTRA_PORT} to ${STAGED_HOST_PORT}/tcp`,
    })
    const hostPort = mapping.getByRole('textbox', { name: 'Host port' })
    await expect(hostPort).toBeFocused()
    // selected: what is typed replaces it (the group is named after the mapping, so by its new host port now)
    await page.keyboard.type(String(EXTRA_PORT))
    const changed = mappings
      .getByRole('group', { name: `Port mapping ${EXTRA_PORT} to ${EXTRA_PORT}/tcp` })
      .getByRole('textbox', { name: 'Host port' })
    await expect(changed).toHaveValue(String(EXTRA_PORT))
    await expect(changed).toBeFocused()

    // once the host port is the container port and staged, host network mode stages
    await mappings.getByRole('button', { name: 'Stage changes' }).click()
    await expect(mappings.getByText('Staged', { exact: true })).toBeVisible()
    await expect(networks).not.toContainText('these port mappings must change first')
    await expect(hostMode).toBeChecked()
    await networks.getByRole('button', { name: 'Stage changes' }).click()
    await expect(networks.getByText('Staged', { exact: true })).toBeVisible()
    const staged = await query<{ draft: { networking: { mode: string } } | null }>(page, 'services.get', {
      id,
    })
    expect(staged.draft?.networking.mode).toBe('host')
  } finally {
    await call(page, 'services.discard', { id })
  }
})

test('resource limits slide from stop to stop, stage as a live change, and No limit clears them', async ({
  page,
}) => {
  // a server of 4 CPUs and 8 GB, answered in the browser: the stops do not depend on the machine the tests run on
  await stubQuery(page, 'system.host', { cpus: 4, memoryBytes: 8 * 1024 ** 3 })
  const sheet = await openService(page, PROJECT, 'nginx')
  const project = await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', {
    slug: PROJECT.slug,
  })
  const id = project.services.find((s) => s.slug === 'nginx')?.id
  if (!id) throw new Error(`nginx is not in ${PROJECT.slug}`)
  try {
    await sheet.getByRole('tab', { name: 'Advanced' }).click()
    const resources = settingsSection(sheet, 'Resources')
    const stageButton = resources.getByRole('button', { name: 'Stage changes' })
    const memory = resources.getByRole('group', { name: 'Memory limit' })
    const slider = memory.getByRole('slider', { name: 'Memory limit' })
    const field = memory.getByRole('textbox', { name: 'Memory limit (MB)' })
    const noLimit = memory.getByRole('checkbox', { name: 'No limit' })
    // nginx has none: the slider waits for a value, dimmed at its far end: all of the server's memory
    await expect(noLimit).toBeChecked()
    await expect(field).toHaveValue('')
    await expect(slider).toHaveAttribute('aria-valuetext', 'No limit')
    await expect(slider).toHaveAttribute('data-disabled', '')
    // said to assistive technology on the slider itself, not only on its root, which has no role
    await expect(slider).toHaveAttribute('aria-disabled', 'true')
    await expect(memory).toContainText('8 GB')
    const end = (await slider.getAttribute('aria-valuemax')) ?? ''
    await expect(slider).toHaveAttribute('aria-valuenow', end)
    await expect(resources).not.toContainText('so the sliders go up to')

    // No limit turned off starts at 512 MB, and the arrow keys go from stop to stop
    await noLimit.click()
    await expect(field).toHaveValue('512')
    await expect(slider).toHaveAttribute('aria-valuetext', '512 MB')
    await expect(slider).not.toHaveAttribute('aria-disabled')
    await slider.focus()
    await page.keyboard.press('ArrowRight')
    await expect(slider).toHaveAttribute('aria-valuetext', '1 GB')
    await expect(field).toHaveValue('1024')
    await page.keyboard.press('ArrowRight')
    await expect(slider).toHaveAttribute('aria-valuetext', '1.5 GB')
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
    await expect(slider).toHaveAttribute('aria-valuetext', '256 MB')
    await page.keyboard.press('ArrowRight')
    await expect(slider).toHaveAttribute('aria-valuetext', '512 MB')
    await expect(field).toHaveValue('512')
    // End is the server's memory
    await page.keyboard.press('End')
    await expect(slider).toHaveAttribute('aria-valuetext', '8 GB')
    await expect(field).toHaveValue('8192')

    // the number field takes any value, which the slider shows at its nearest stop
    await field.fill('700')
    await expect(slider).toHaveAttribute('aria-valuetext', '700 MB')
    const at512 = await slider.getAttribute('aria-valuenow')
    await field.fill('512')
    await expect(slider).toHaveAttribute('aria-valuenow', at512 ?? '')
    // more memory than the server has: Docker takes it, so a warning that does not keep it from being staged
    await field.fill('12288')
    await expect(slider).toHaveAttribute('aria-valuenow', (await slider.getAttribute('aria-valuemax')) ?? '')
    await expect(memory).toContainText(
      'More than the 8 GB of memory this server has: the container can use all of it',
    )
    await expect(stageButton).toBeEnabled()
    // more CPUs than it has: Docker refuses that, so the section cannot be staged
    const cpu = resources.getByRole('group', { name: 'CPU limit' })
    await cpu.getByRole('textbox', { name: 'CPU limit (CPUs)' }).fill('6')
    await expect(cpu.getByRole('alert')).toHaveText('More than the 4 CPUs of this server: Docker refuses it')
    await expect(cpu.getByRole('slider', { name: 'CPU limit' })).toHaveAttribute('aria-valuetext', '6 CPUs')
    await expect(stageButton).toBeDisabled()
    await cpu.getByRole('checkbox', { name: 'No limit' }).click()
    await expect(cpu.getByRole('alert')).toHaveCount(0)
    // less than 6 MB of memory, or of a reservation: Docker refuses that too, which the field says before Stage, once
    // the value typed is left, and not while one is typed (512 starts with a 5: the line would come and go at its
    // first key), also in a field left before; the section never stages it
    await field.fill('4')
    await expect(stageButton).toBeDisabled()
    await expect(memory.getByRole('alert')).toHaveCount(0)
    await expect(field).not.toHaveAttribute('aria-invalid', 'true')
    await field.press('Tab')
    await expect(memory.getByRole('alert')).toHaveText('Docker needs at least 6 MB')
    await expect(field).toHaveAttribute('aria-invalid', 'true')
    // back in the field, it is still said (a screen reader hears it there), until the next key
    await field.focus()
    await expect(memory.getByRole('alert')).toHaveText('Docker needs at least 6 MB')
    await field.fill('5')
    await expect(memory.getByRole('alert')).toHaveCount(0)
    await field.fill('512')
    await expect(memory.getByRole('alert')).toHaveCount(0)
    const reservation = resources.getByRole('group', { name: 'Memory reservation' })
    const reserved = reservation.getByRole('textbox', { name: 'Memory reservation (MB)' })
    await reserved.fill('5')
    await expect(stageButton).toBeDisabled()
    await expect(reservation.getByRole('alert')).toHaveCount(0)
    await reserved.press('Tab')
    await expect(reservation.getByRole('alert')).toHaveText('Docker needs at least 6 MB')
    await reservation.getByRole('checkbox', { name: 'No limit' }).click()
    await expect(reservation.getByRole('alert')).toHaveCount(0)
    await expect(memory.getByRole('alert')).toHaveCount(0)

    await stageButton.click()
    await expect(resources.getByText('Staged', { exact: true })).toBeVisible()
    // the review lists it as a change of the running container that applies live
    const review = await openReview(sheet.getByRole('button', { name: 'Review & deploy' }))
    const row = review.getByRole('listitem').filter({ has: page.getByText('Memory limit', { exact: true }) })
    await expect(row).toContainText('unlimited')
    await expect(row).toContainText('512 MB')
    await expect(row).toContainText('live')
    await page.keyboard.press('Escape')
    await expect(review).toBeHidden()

    // No limit clears it: nginx is as deployed again, with nothing staged
    await noLimit.click()
    await expect(field).toHaveValue('')
    await expect(slider).toHaveAttribute('aria-valuetext', 'No limit')
    await expect(slider).toHaveAttribute('aria-valuenow', end)
    await stageButton.click()
    await expect(resources.getByText('Staged', { exact: true })).toHaveCount(0)
    expect((await query<{ draft: unknown }>(page, 'services.get', { id })).draft).toBeNull()

    // without Docker's answer the sliders go up to a usual server's size and say so; nothing is checked against it
    await stubQuery(page, 'system.host', null)
    await page.reload()
    await expect(resources).toContainText(
      'Docker is not reachable, so the sliders go up to 8 CPUs and 16 GB, and nothing is checked against the server',
    )
    await expect(memory).toContainText('16 GB')
    await cpu.getByRole('textbox', { name: 'CPU limit (CPUs)' }).fill('6')
    await expect(cpu.getByRole('alert')).toHaveCount(0)
    await expect(stageButton).toBeEnabled()
    await resources.getByRole('button', { name: 'Reset' }).click()
    // and while Space station's own request for it fails, with no earlier answer to go by
    await failQuery(page, 'system.host', 'Space station is restarting')
    await page.reload()
    await expect(resources).toContainText(
      "The server's size could not be read, so the sliders go up to 8 CPUs",
    )
    await expect(memory).toContainText('16 GB')
  } finally {
    // the tests below deploy nginx as it was
    await call(page, 'services.discard', { id })
  }
})

test('capabilities are picked from a catalog that says what each allows, and stored names stay as written', async ({
  page,
}) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  type Advanced = { capAdd: string[]; capDrop: string[] }
  type Detail = { effective: { advanced: Advanced } | null; draft: { advanced: Advanced } | null }
  const project = await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', {
    slug: PROJECT.slug,
  })
  const id = project.services.find((s) => s.slug === 'nginx')?.id
  if (!id) throw new Error(`nginx is not in ${PROJECT.slug}`)
  try {
    await sheet.getByRole('tab', { name: 'Advanced' }).click()
    const advanced = settingsSection(sheet, 'Advanced')
    const add = advanced.getByRole('group', { name: 'Add capabilities' })
    const drop = advanced.getByRole('group', { name: 'Drop capabilities' })
    await expect(add).toContainText("None beyond Docker's defaults")
    await expect(drop).toContainText("None: Docker's defaults stay")
    const list = page.getByRole('listbox')
    const groups = list.getByRole('group')
    const chips = (field: Locator) => field.getByRole('list').getByRole('listitem')

    // Add lists what Docker does not grant first; a word of what one allows finds it, with its risk
    await add.getByRole('button', { name: 'Add capability' }).click()
    const search = page.getByRole('combobox', { name: 'Search capabilities to add' })
    await expect(search).toBeFocused()
    await expect(groups.first()).toHaveAccessibleName('Not granted by default')
    await expect(
      list.getByRole('group', { name: 'Granted by default: adding one changes nothing' }),
    ).toBeVisible()
    await search.fill('firewall')
    const netAdmin = list.getByRole('option', { name: /^NET_ADMIN/ })
    await expect(list.getByRole('option')).toHaveCount(1)
    await expect(netAdmin).toContainText(
      'Change network settings: interfaces, routes, firewall rules, VPN tunnels',
    )
    await expect(netAdmin).toContainText(
      "In host network mode it can change the server's own network and firewall",
    )
    // a pick ticks it and leaves the list open for the next one
    await netAdmin.click()
    await expect(netAdmin).toHaveAttribute('data-checked', 'true')
    await page.keyboard.press('Escape')
    await expect(list).toBeHidden()
    await expect(add.getByRole('button', { name: 'Add capability' })).toBeFocused()
    await expect(chips(add)).toHaveText(['NET_ADMIN'])
    // the chip says what it allows and why it is risky, on hover as on focus; the section says the risk too
    await chips(add).getByRole('button', { name: 'NET_ADMIN', exact: true }).hover()
    await expect(page.getByRole('tooltip')).toHaveText(
      "Change network settings: interfaces, routes, firewall rules, VPN tunnels. In host network mode it can change the server's own network and firewall",
    )
    await expect(add).toContainText(
      "Adds NET_ADMIN: in host network mode it can change the server's own network and firewall",
    )

    // Drop lists ALL first, then what Docker grants
    await drop.getByRole('button', { name: 'Drop capability' }).click()
    await expect(groups.first()).toHaveAccessibleName('Every capability')
    await expect(groups.nth(1)).toHaveAccessibleName('Granted by default')
    const all = list.getByRole('option').first()
    await expect(all).toContainText(
      'Drop every capability: the container gets only those under Add capabilities',
    )
    await all.click()
    // one both added and dropped says what Docker makes of it
    await page.getByRole('combobox', { name: 'Search capabilities to drop' }).fill('net_admin')
    await list.getByRole('option', { name: /^NET_ADMIN/ }).click()
    await page.keyboard.press('Escape')
    await expect(chips(drop)).toHaveText(['ALL', 'NET_ADMIN'])
    await expect(advanced).toContainText(
      'NET_ADMIN is both added and dropped: Docker drops first and then adds, so the container has it',
    )
    // removed with the keyboard, the focus goes on to the chip before it, not to the top of the sheet
    await chips(drop).getByRole('button', { name: 'Remove NET_ADMIN' }).focus()
    await page.keyboard.press('Enter')
    await expect(chips(drop)).toHaveText(['ALL'])
    await expect(chips(drop).getByRole('button', { name: 'Remove ALL' })).toBeFocused()
    await expect(advanced).not.toContainText('both added and dropped')
    // the last chip removed hands the focus to the button; the empty list says what Drop ALL leaves the container
    await chips(add).getByRole('button', { name: 'Remove NET_ADMIN' }).focus()
    await page.keyboard.press('Enter')
    await expect(add.getByRole('button', { name: 'Add capability' })).toBeFocused()
    await expect(add).toContainText('None: with Drop ALL, the container has no capabilities')

    // with ALL dropped, Docker's defaults are the ones to add back: Add lists them first
    await add.getByRole('button', { name: 'Add capability' }).click()
    await expect(groups.first()).toHaveAccessibleName("Docker's defaults, which Drop ALL takes away")
    await page.getByRole('combobox', { name: 'Search capabilities to add' }).fill('net_admin')
    await list.getByRole('option', { name: /^NET_ADMIN/ }).click()
    await page.keyboard.press('Escape')
    await expect(chips(add)).toHaveText(['NET_ADMIN'])

    // staged and reviewed as the lists they are, with the risk among the review's warnings
    await advanced.getByRole('button', { name: 'Stage changes' }).click()
    await expect(advanced.getByText('Staged', { exact: true })).toBeVisible()
    const review = await openReview(sheet.getByRole('button', { name: 'Review & deploy' }))
    const row = (label: string) =>
      review.getByRole('listitem').filter({ has: page.getByText(label, { exact: true }) })
    await expect(row('Added capabilities')).toContainText('NET_ADMIN')
    await expect(row('Dropped capabilities')).toContainText('ALL')
    await expect(review).toContainText(
      "Adds NET_ADMIN: in host network mode it can change the server's own network and firewall",
    )
    await page.keyboard.press('Escape')
    await expect(review).toBeHidden()

    // names stored as written (CAP_ and all) or unknown to the catalog are shown and kept as they are
    const before = (await query<Detail>(page, 'services.get', { id })).effective?.advanced
    if (!before) throw new Error('nginx has no settings')
    await call(page, 'services.update', {
      id,
      change: {
        section: 'advanced',
        value: { ...before, capAdd: ['CAP_NET_ADMIN', 'FUTURE_CAP'], capDrop: [] },
      },
    })
    await expect(chips(add)).toHaveText(['CAP_NET_ADMIN', 'FUTURE_CAP unknown to Space station'])
    await expect(add).toContainText('FUTURE_CAP is not a capability Space station knows')
    // reached with Tab: a focus the user did not move there opens no tooltip (useTapTooltip)
    const future = chips(add).getByRole('button', { name: /^FUTURE_CAP/ })
    await future.focus()
    await future.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(future).toBeFocused()
    await expect(page.getByRole('tooltip').filter({ hasText: 'Unknown to Space station' })).toHaveText(
      'Unknown to Space station: check the name, as Docker refuses a capability it does not know',
    )
    // CAP_NET_ADMIN is NET_ADMIN: ticked in the list; a typed name the catalog lacks can be added
    await add.getByRole('button', { name: 'Add capability' }).click()
    await expect(list.getByRole('option', { name: /^NET_ADMIN/ })).toHaveAttribute('data-checked', 'true')
    // a search that finds nothing says how to add one, to a screen reader too: the list only reports its options
    const noMatch =
      'No capability matches. To add one Space station does not list, type its name: letters and _ only, like NET_ADMIN.'
    const status = page.getByRole('status').filter({ hasText: 'No capability matches' })
    await expect(status).toHaveCount(0)
    await page.getByRole('combobox', { name: 'Search capabilities to add' }).fill('my-cap')
    await expect(list.getByRole('option')).toHaveCount(0)
    await expect(status).toHaveText(noMatch)
    // shown in the list too, where a screen reader would hear it a second time
    await expect(list.getByText(noMatch)).toHaveAttribute('aria-hidden', 'true')
    await page.getByRole('combobox', { name: 'Search capabilities to add' }).fill('cap_my_cap')
    await expect(status).toHaveCount(0)
    const typed = list.getByRole('group', { name: 'Unknown to Space station' }).getByRole('option')
    await expect(typed).toHaveText(/^MY_CAP/)
    await typed.click()
    await page.keyboard.press('Escape')
    await advanced.getByRole('button', { name: 'Stage changes' }).click()
    await expect(advanced.getByText('Not staged yet')).toHaveCount(0)
    await expect
      .poll(async () => (await query<Detail>(page, 'services.get', { id })).draft?.advanced.capAdd)
      .toEqual(['CAP_NET_ADMIN', 'FUTURE_CAP', 'MY_CAP'])
  } finally {
    // the tests below deploy nginx as it was
    await call(page, 'services.discard', { id })
  }
})

test('a container changed behind Space station shows as drifted until a redeploy fixes it', async ({
  page,
}) => {
  await openProject(page, PROJECT)
  const policy = await restartPolicy(page, 'nginx')
  expect(policy).toBeTruthy()
  expect(policy).not.toBe('no')
  await setRestartPolicy(page, 'nginx', 'no')

  // the reconciler compares the containers with their deployments every minute
  const card = serviceCard(page, 'nginx')
  await expect(card).toContainText('Drifted', { timeout: 90_000 })
  await card.click()
  const sheet = page.getByRole('dialog', { name: /^nginx\b/ })
  const banner = driftBanner(sheet)
  await expect(banner).toContainText(`Restart policy is no; the deployment says ${policy}`)

  await banner.getByRole('button', { name: 'Redeploy to fix' }).click()
  await expect(toast(page, 'Redeploying')).toBeVisible()
  // the sheet follows the new deployment, which replaces the container
  await sheet.getByRole('button', { name: 'All deployments' }).click()
  await expect(deploymentRow(sheet, 2)).toContainText('Redeploy')
  await expect(deploymentRow(sheet, 2)).toContainText('Active', { timeout: DEPLOY_TIMEOUT })
  await expect(banner).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(card).toContainText('Online')
  await expect(card).not.toContainText('Drifted')
  expect(await restartPolicy(page, 'nginx')).toBe(policy)
})

test('Check again clears the drift once the container matches its deployment again', async ({ page }) => {
  await openProject(page, PROJECT)
  const policy = (await restartPolicy(page, 'nginx')) ?? ''
  await setRestartPolicy(page, 'nginx', 'no')
  // the check the reconciler makes every minute, made now; it waits while the service is busy (the last deploy
  // stops the previous container a few seconds after it finished)
  const { serviceId } = await activeContainer(page, 'nginx')
  const check = () =>
    call<{ checked: boolean; drift: unknown }>(page, 'services.checkDrift', { id: serviceId })
  await expect.poll(async () => (await check()).drift !== null, { timeout: 30_000 }).toBe(true)
  const card = serviceCard(page, 'nginx')
  await expect(card).toContainText('Drifted')
  await card.click()
  const sheet = page.getByRole('dialog', { name: /^nginx\b/ })
  const banner = driftBanner(sheet)
  await expect(banner).toContainText('Restart policy is no')

  // put back by hand: the banner offers to look again
  await setRestartPolicy(page, 'nginx', policy)
  await banner.getByRole('button', { name: 'Check again' }).click()
  await expect(toast(page, 'The container matches its deployment again')).toBeVisible()
  await expect(banner).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(card).not.toContainText('Drifted')
})

test("the header's controls stop, start and restart the container, and pull and redeploy it", async ({
  page,
}) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  const title = sheet.getByRole('heading', { level: 2, name: /^nginx\b/ })
  await expect(title).toContainText('Online')
  // a deploy still watching its container holds the service, and Stop would wait for it: start from a settled one
  const { serviceId } = await activeContainer(page, 'nginx')
  await expect
    .poll(
      async () =>
        (await query<{ latestDeployment: { status: string } }>(page, 'services.get', { id: serviceId }))
          .latestDeployment.status,
      { timeout: DEPLOY_TIMEOUT },
    )
    .toBe('active')
  // above the tabs, so they stay while another tab is open
  await sheet.getByRole('tab', { name: 'Logs' }).click()
  const controls = sheet.getByRole('group', { name: 'Controls' })

  // icon buttons: their names are in their tooltips, and what Stop and the redeploy do beyond their names is the
  // tooltip's second line and the buttons' descriptions (sr-only text in the group)
  const stop = controls.getByRole('button', { name: 'Stop', exact: true })
  await expect(stop).toHaveAccessibleDescription(
    'Stop keeps the service stopped, across reboots too, until you start it again.',
  )
  await expect(controls.getByText('Stop keeps the service stopped', { exact: false })).toHaveClass(/sr-only/)
  await stop.hover()
  await expect(page.getByRole('tooltip')).toContainText('Stop keeps the service stopped')
  await page.mouse.move(0, 0)
  // pressed from the keyboard: the focus stays on the button while it works, and once it has become Start
  await stop.press('Enter')
  await expect(title).toContainText('Stopped', { timeout: CONTAINER_TIMEOUT })
  await expect(controls.getByRole('button', { name: 'Start', exact: true })).toBeFocused()
  await expect(controls).toContainText(
    'Stopped: the service stays stopped, across reboots too, until you start it.',
  )
  await expect(controls.getByRole('button', { name: 'Pull and redeploy' })).toHaveAccessibleDescription(
    'Pull and redeploy pulls the image again and deploys it, which starts the service.',
  )
  await controls.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(title).toContainText('Online', { timeout: CONTAINER_TIMEOUT })
  await controls.getByRole('button', { name: 'Restart', exact: true }).click()
  await expect(toast(page, 'Restarted')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  await expect(title).toContainText('Online')

  // the deployment it starts opens on the Deployments tab
  const latest = (await query<{ latestDeployment: { seq: number } }>(page, 'services.get', { id: serviceId }))
    .latestDeployment.seq
  await expect(controls.getByRole('button', { name: 'Pull and redeploy' })).toHaveAccessibleDescription(
    'Pull and redeploy pulls the image again and deploys it.',
  )
  // pressed from the keyboard: the sheet moves on to the Deployments tab, and the focus stays on the button
  const redeploy = controls.getByRole('button', { name: 'Pull and redeploy' })
  await redeploy.press('Enter')
  await expect(toast(page, 'Redeploying')).toBeVisible()
  await expect(sheet.getByRole('tab', { name: 'Deployments', selected: true })).toBeVisible()
  await expect(redeploy).toBeFocused()
  await sheet.getByRole('button', { name: 'All deployments' }).click()
  await expect(deploymentRow(sheet, latest + 1)).toContainText('Redeploy')
  await expect(deploymentRow(sheet, latest + 1)).toContainText('Active', { timeout: DEPLOY_TIMEOUT })
})

test('a service that crashed says why on its General tab, its secrets masked, and does not count as drifted', async ({
  page,
}) => {
  const SECRET = `token-${RUN}-e2e`
  await openProject(page, PROJECT)
  const project = await query<{ id: string }>(page, 'projects.get', { slug: PROJECT.slug })
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: project.id,
    name: 'crasher',
    source: { type: 'image', image: 'busybox:1.37' },
    variables: [{ key: 'API_TOKEN', value: SECRET, secret: true }],
  })
  await call(page, 'services.update', {
    id,
    change: {
      section: 'deploy',
      value: {
        // past the health check, so that it is deployed, and goes down after
        command: ['sh', '-c', 'echo starting; sleep 6; echo "cannot sign in with $API_TOKEN"; exit 3'],
        restartPolicy: 'no',
        healthcheck: { type: 'uptime', seconds: 1 },
        watchSeconds: 0,
      },
    },
  })
  await call(page, 'changes.deploy', { projectId: project.id })
  const card = serviceCard(page, 'crasher')
  await expect(card).toContainText('Crashed', { timeout: DEPLOY_TIMEOUT })

  await card.click()
  const sheet = page.getByRole('dialog', { name: /^crasher\b/ })
  // a group named by the reason, not an alert: a screen reader would read a crash loop aloud at every restart
  const banner = sheet.getByRole('group', { name: 'Its container stopped with exit code 3.' })
  await expect(banner).toContainText('Docker does not restart it: its restart policy is no.')
  await expect(banner.locator('time')).toHaveAttribute('title', /\d/)
  await expect(banner).toContainText('starting')
  await expect(banner).toContainText('cannot sign in with ••••••')
  await expect(banner).not.toContainText(SECRET)

  // the reconciler finds that it should run, which the status and the banner say already: loaded afresh, as the
  // server has the difference by then
  type Drift = { drift: { items: { field: string }[] } | null }
  const drift = async () => (await call<Drift>(page, 'services.checkDrift', { id })).drift?.items ?? []
  await expect.poll(async () => (await drift()).map((d) => d.field), { timeout: 30_000 }).toEqual(['state'])
  // from here on by a clock of the page's own: when it stopped goes on being told, though nothing else changes
  await page.clock.install()
  await page.reload()
  await expect(banner).toContainText('cannot sign in with ••••••')
  await expect(driftBanner(sheet)).toHaveCount(0)
  await page.clock.fastForward('05:00')
  await expect(banner.locator('time')).toHaveText(/^\d+ minutes ago$/)

  // a look at another tab keeps the place, though the lines are asked for anew
  const general = sheet.getByRole('tabpanel', { name: 'General' })
  const source = general.getByRole('heading', { name: 'Source' })
  await page.setViewportSize({ width: 1280, height: 500 })
  // in the middle: from the end, the browser itself goes back to it when lines come in above
  await general.locator('..').evaluate((el) => el.scrollTo({ top: 200 }))
  // only how high: the sheet may still slide in from the side
  const height = async () => (await source.boundingBox())?.y
  const place = await height()
  await page.route('**/services.whyDown**', async (route) => {
    await new Promise((r) => setTimeout(r, 500))
    await route.continue()
  })
  await sheet.getByRole('tab', { name: 'Environment' }).click()
  await expect(source).toBeHidden()
  const again = page.waitForResponse(/services\.whyDown/)
  await page.clock.fastForward('00:30')
  await sheet.getByRole('tab', { name: 'General' }).click()
  // with the lines it had, before Docker has said them again and after
  expect(await height()).toBe(place)
  await expect(banner).toContainText('cannot sign in with ••••••')
  await again
  expect(await height()).toBe(place)

  // also when it was restarted from there and went down again: the new banner has asked for its lines by then
  await sheet.getByRole('tab', { name: 'Environment' }).click()
  const asked = page.waitForResponse(/services\.whyDown/)
  await sheet.getByRole('button', { name: 'Restart', exact: true }).click()
  await asked
  const hidden = sheet.getByRole('group', { name: /exit code 3/, includeHidden: true })
  await expect(hidden).toContainText('cannot sign in with ••••••')
  // and General asks once more as it opens: the service may have gone down again before that answer came
  const opened = page.waitForResponse(/services\.whyDown/)
  await sheet.getByRole('tab', { name: 'General' }).click()
  expect(await height()).toBe(place)
  await opened
  expect(await height()).toBe(place)
  await expect(banner).toContainText('cannot sign in with ••••••')

  await banner.getByRole('button', { name: 'Open the log' }).click()
  const logs = sheet.getByRole('tab', { name: 'Logs', selected: true })
  await expect(logs).toBeFocused()
  await expect(sheet.getByRole('tabpanel', { name: 'Logs' })).toContainText('starting')
  // only on General, where a card opens the service
  await expect(banner).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(card).toContainText('Crashed')
  await expect(card).not.toContainText('Drifted')
})

test('a GitHub service shows its source on General without asking GitHub, and its build output in the Build log', async ({
  page,
}) => {
  test.setTimeout(10 * 60_000)
  const unreachable = await fetch(`https://github.com/${REPO}.git/info/refs?service=git-upload-pack`, {
    signal: AbortSignal.timeout(15_000),
  }).then(
    (r) => (r.ok ? null : `HTTP ${r.status}`),
    (err: Error) => err.message,
  )
  test.skip(unreachable !== null, `GitHub is unreachable (${unreachable}); the build needs ${REPO}`)

  // the Repository field's suggestions are tested in dialog-forms: answered here in the browser, so only the
  // repository's own lookups reach GitHub
  await stubQuery(page, 'github.ownerRepos', [])
  await openProject(page, PROJECT)
  await page.getByRole('button', { name: 'New service' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New service' })
  await dialog.getByRole('tab', { name: 'GitHub repository' }).click()
  const repo = dialog.getByLabel('Repository', { exact: true })
  await repo.fill(REPO)
  // the repository is looked up when the field is left
  await repo.blur()
  await dialog.getByRole('combobox', { name: 'Branch' }).click()
  const master = page.getByRole('listbox').getByRole('option', { name: /^master\b/ })
  const rateLimited = page.getByRole('listbox').getByText(/rate limit/i)
  await expect(master.or(rateLimited)).toBeVisible({ timeout: 60_000 })
  if (await rateLimited.isVisible())
    test.skip(true, `GitHub could not list the branches: ${await rateLimited.textContent()}`)
  await master.click()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(REPO_SERVICE)
  await dialog.getByRole('button', { name: 'Stage service' }).click()
  await expect(dialog).toBeHidden()

  await openProject(page, PROJECT)
  await deployReviewed(
    await openReview(page.getByRole('button', { name: 'Review & deploy' })),
    'Deploy 1 change',
  )
  // cloning, building and the health gate
  await expectOnline(page, REPO_SERVICE)

  // General shows the source as it is stored: opening the sheet asks GitHub nothing, until Change source
  const askedGithub: string[] = []
  page.on('request', (r) => {
    if (/\/api\/trpc\/[^?]*\bgithub\./.test(r.url())) askedGithub.push(r.url())
  })
  const sheet = await openService(page, PROJECT, REPO_SERVICE)
  const source = settingsSection(sheet, 'Source')
  await expect(source).toContainText(REPO)
  await expect(source).toContainText('The newest of the branch')
  expect(askedGithub).toEqual([])
  // from the keyboard: the button turns into Cancel and back, and the focus stays on it
  const change = source.getByRole('button', { name: 'Change source' })
  await change.press('Enter')
  await expect(source.getByText('Pin a commit')).toBeVisible()
  await expect(source.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await expect.poll(() => askedGithub.length).toBeGreaterThan(0)
  await source.getByRole('button', { name: 'Cancel', exact: true }).press('Enter')
  await expect(change).toBeFocused()
  await expect(source.getByText('Pin a commit')).toBeHidden()

  await sheet.getByRole('tab', { name: 'Deployments' }).click()
  await deploymentRow(sheet, 1).getByText('#1', { exact: true }).click()
  await expect(sheet.getByText('Build image', { exact: true })).toBeVisible()
  await expect(sheet.getByRole('tab', { name: 'Deploy log', selected: true })).toBeVisible()

  await sheet.getByRole('tab', { name: 'Build log' }).click()
  const build = sheet.getByRole('tabpanel', { name: 'Build log' })
  await expect(build.getByText('Finished', { exact: true })).toBeVisible()
  const buildFilter = build.getByPlaceholder('Filter')
  await buildFilter.fill('docker buildx build')
  await expect(build.getByText(/^docker buildx build /)).toBeVisible()
  // BuildKit's own output
  await buildFilter.fill(' DONE ')
  await expect(build.getByText(/^#\d+ DONE /).first()).toBeVisible()
  await buildFilter.fill('Built in')
  await expect(build.getByText(/^Built in \d+s$/)).toBeVisible()

  await sheet.getByRole('tab', { name: 'Deploy log' }).click()
  const deploy = sheet.getByRole('tabpanel', { name: 'Deploy log' })
  await expect(deploy.getByText('Finished', { exact: true })).toBeVisible()
  const deployFilter = deploy.getByPlaceholder('Filter')
  await deployFilter.fill('buildx')
  await expect(deploy.getByText('No matching lines')).toBeVisible()
  await deployFilter.fill('its output is in the build log')
  await expect(deploy.getByText(/^Building .*: its output is in the build log$/)).toBeVisible()
  await deployFilter.fill('Deployed in')
  await expect(deploy.getByText(/^Deployed in \d+s$/)).toBeVisible()
})
