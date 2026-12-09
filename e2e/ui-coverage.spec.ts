import { expect, type Locator, type Page, test } from '@playwright/test'
import { connectDocker } from '../apps/server/src/docker/client.ts'
import { isOurs, LABEL } from '../apps/server/src/docker/labels.ts'
import { CONTAINER_TIMEOUT, DEPLOY_TIMEOUT, RUN } from './fixtures.ts'
import {
  call,
  createProject,
  deploymentRow,
  deployReviewed,
  expectOnline,
  openProject,
  openReview,
  openService,
  query,
  serviceCard,
  stageImageService,
  stubQuery,
  withSignedInPage,
} from './helpers.ts'
import { readState } from './instance.ts'

/**
 * Back up now on the System page, and parts of the UI that only had server-side tests: the exposed ports of a service's
 * image and the port scan in its settings, the HTTP health check port they suggest, staging its port mappings and
 * HTTP addresses apart (host network mode too), the drift badge and banner
 * with their fixes, the controls on a service's General tab, and the build log of a GitHub deployment. Its own project;
 * the services, the project and their containers are removed at the end (the e2e panel removes the rest).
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

async function dockerApi() {
  return (await connectDocker(process.env.SPACE_STATION_DOCKER_HOST ?? process.env.DOCKER_HOST)).docker
}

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

/** A toast, by its text. */
const toast = (page: Page, text: string | RegExp) =>
  page
    .getByRole('region', { name: /^Notifications/ })
    .getByRole('listitem')
    .filter({ hasText: text })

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

test('stages and deploys nginx serving a port its image does not expose', async ({ page }) => {
  await createProject(page, PROJECT)
  // no port mapping, no HTTP address: the dialog only lists the image's 80
  const sheet = await stageImageService(page, PROJECT, 'nginx:alpine', 'nginx')
  await sheet.getByRole('tab', { name: 'Advanced' }).click()
  await sheet.getByLabel('Start command').fill(NGINX_COMMAND)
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
  // without a scan: the port the image exposes, read from the image the deployment runs
  await expect(items).toHaveCount(1)
  await expect(items.nth(0)).toContainText('80/tcp')
  await expect(items.nth(0)).toContainText('exposed by the image')
  await expect(items.nth(0)).not.toContainText('listening')
  await expect(
    exposed.getByText('Read from the image of the current deployment (nginx:alpine).'),
  ).toBeVisible()

  await exposed.getByRole('button', { name: 'Scan the running container' }).click()
  // 80, which the image exposes, and the port only the command opens
  await expect(items).toHaveCount(2)
  await expect(items.nth(0)).toContainText('80/tcp')
  await expect(items.nth(0)).toContainText('listening · exposed by the image')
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
  await expect(items.nth(0)).toContainText('exposed by the image')
  await expect(items.nth(1)).toContainText('5353/udp')
  await expect(exposed).toContainText(
    'The image also exposes 49152-49160/udp. Read from the image of the current deployment (example/app:1).',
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
      `${missing} is not on the server: deploying pulls it, and its exposed ports show here then.`,
    )
    await expect(list).toHaveCount(0)
    // the running container still runs nginx: a scan would describe that image, not the staged one
    await expect(scan).toBeDisabled()
    await expect(exposed).toContainText(
      'The container runs the deployed image, not the staged one: deploy to scan it',
    )
  } finally {
    await call(page, 'services.discard', { id })
  }
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list).toContainText('80/tcp')
  await expect(
    exposed.getByText('Read from the image of the current deployment (nginx:alpine).'),
  ).toBeVisible()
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
    await mappings
      .getByRole('group', { name: `Port mapping ${EXTRA_PORT} to ${EXTRA_PORT}/tcp` })
      .getByRole('textbox', { name: 'Host port' })
      .fill(String(STAGED_HOST_PORT))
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
    await expect(exposed).toContainText(
      "In host network mode the container's sockets are the server's: there is nothing to scan",
    )
    await expect(exposed.getByRole('button', { name: 'Scan the running container' })).toBeDisabled()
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

test("General's controls stop, start and restart the container, and pull and redeploy it", async ({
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
  const controls = settingsSection(sheet, 'Controls')
  await expect(controls).toContainText(/Deployment #\d+, deployed /)

  // what Stop and the redeploy do beyond their names is written out, for keyboards and touch screens too
  await expect(controls).toContainText(
    'Stop keeps the service stopped, across reboots too, until you start it again.',
  )
  // pressed from the keyboard: the focus stays on the button while it works, and once it has become Start
  await controls.getByRole('button', { name: 'Stop', exact: true }).press('Enter')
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
  // pressed from the keyboard: the button hides with General, and the focus moves on to the Deployments tab
  await controls.getByRole('button', { name: 'Pull and redeploy' }).press('Enter')
  await expect(toast(page, 'Redeploying')).toBeVisible()
  const deployments = sheet.getByRole('tab', { name: 'Deployments', selected: true })
  await expect(deployments).toBeVisible()
  await expect(deployments).toBeFocused()
  await sheet.getByRole('button', { name: 'All deployments' }).click()
  await expect(deploymentRow(sheet, latest + 1)).toContainText('Redeploy')
  await expect(deploymentRow(sheet, latest + 1)).toContainText('Active', { timeout: DEPLOY_TIMEOUT })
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
