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
 * Back up now on the System page, and parts of the UI that only had server-side tests: Detect ports in a service's
 * settings, the drift badge and banner with their fixes, the controls on a service's General tab, and the build log
 * of a GitHub deployment. Its own project;
 * the services, the project and their containers are removed at the end (the e2e panel removes the rest).
 */
test.describe.configure({ mode: 'serial' })

const PROJECT = { name: `UI ${RUN}`, slug: `ui-${RUN}` }
/** nginx serves one more port, which its ports table doesn't list: Detect ports finds it. */
const EXTRA_PORT = 8081
const NGINX_COMMAND = `sh -c 'echo "server { listen ${EXTRA_PORT}; return 204; }" > /etc/nginx/conf.d/ui-coverage.conf && exec nginx -g "daemon off;"'`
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
    await call(page, 'projects.delete', { id: project.id })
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

test('stages and deploys nginx serving a port its table lacks', async ({ page }) => {
  await createProject(page, PROJECT)
  // the image exposes 80, which the dialog lists as a private port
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

test('Detect ports lists what nginx listens on beyond the table, and Add makes it a private port', async ({
  page,
}) => {
  const sheet = await openService(page, PROJECT, 'nginx')
  await sheet.getByRole('tab', { name: 'Networking' }).click()
  const ports = settingsSection(sheet, 'Ports')
  await expect(ports.getByRole('group', { name: 'Port 80/tcp' })).toBeVisible()

  await ports.getByRole('button', { name: 'Detect ports' }).click()
  const detected = ports.getByRole('list', { name: 'Detected ports' })
  // 80 is in the table already: only the other port is offered
  await expect(detected.getByRole('listitem')).toHaveCount(1)
  await expect(detected.getByRole('listitem')).toContainText(`${EXTRA_PORT}/tcp`)
  await expect(detected.getByRole('listitem')).toContainText('listening')
  await expect(detected.getByRole('button', { name: 'Add 80/tcp' })).toHaveCount(0)
  await expect(ports.getByText(/: 1 port not in the table yet$/)).toBeVisible()

  await detected.getByRole('button', { name: `Add ${EXTRA_PORT}/tcp` }).click()
  const added = ports.getByRole('group', { name: `Port ${EXTRA_PORT}/tcp` })
  await expect(added).toBeVisible()
  // private: reached by its private name only, not on the host and on no subdomain
  await expect(added).toContainText('Private')
  await expect(added).toContainText(`nginx.${PROJECT.slug}.internal:${EXTRA_PORT}`)
  await expect(added.getByRole('switch', { name: 'Expose on host', exact: true })).not.toBeChecked()
  await expect(added.getByRole('textbox', { name: 'Subdomain' })).toHaveCount(0)
  await expect(detected).toBeHidden()
  await expect(ports.getByText('The table already lists the ports found in', { exact: false })).toBeVisible()
  await expect(ports.getByText('Not staged yet')).toBeVisible()

  // the row is an edit like any other: Reset drops it, nothing was staged
  await ports.getByRole('button', { name: 'Reset' }).click()
  await expect(added).toBeHidden()
  await expect(ports.getByText('Not staged yet')).toBeHidden()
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
