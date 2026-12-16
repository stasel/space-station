import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { connect } from 'node:net'
import { expect, type Locator, test } from '@playwright/test'
import { connectDocker, isNotFound } from '../apps/server/src/docker/client.ts'
import { LABEL } from '../apps/server/src/docker/labels.ts'
import { AUTH_FILE, BASE_URL, DEPLOY_TIMEOUT, freePort, RUN } from './fixtures.ts'
import {
  caddyPorts,
  call,
  createProject,
  deployReviewed,
  expectOnline,
  openProject,
  openReview,
  query,
  serviceCard,
  serviceSheet,
  stageImageService,
} from './helpers.ts'
import { readState } from './instance.ts'

/**
 * The Domains flow and the two kinds of exposure, with no internet: a DNS key whose token the provider refuses, in
 * the Add domain dialog's own key form (e2e/server.ts answers for the providers), a *.localhost domain on Caddy's
 * local CA, nginx on an HTTP address of it through the proxy, and Postgres mapped to a free loopback port
 * (never 5432: a Postgres of the host may hold it). Its own project; the services, their volumes, the project and
 * the domain are removed at the end.
 */
test.describe.configure({ mode: 'serial' })

const PROJECT = { name: `Proxy ${RUN}`, slug: `proxy-${RUN}` }
const DOMAIN = `e2e-${RUN}.localhost`
const WEB_HOST = `web.${DOMAIN}`
const PG_IMAGE = 'postgres:18-alpine'
const PG_NOT_PULLED = `${PG_IMAGE} is not pulled; \`docker pull ${PG_IMAGE}\` includes the Postgres tests`
/** Made up, and never sent anywhere: e2e/server.ts answers the providers' APIs itself. */
const FAKE_TOKEN = `e2e-fake-dns-token-${RUN}-not-real`
const PG_PASSWORD = randomBytes(12).toString('hex')

let pgPulled = false
let pgPort = 0

async function dockerApi() {
  return (await connectDocker(process.env.SPACE_STATION_DOCKER_HOST ?? process.env.DOCKER_HOST)).docker
}

/** HTTPS to the e2e Caddy on the loopback, with the hostname as SNI and Host, trusting only the given root. */
function viaCaddy(host: string, ca: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      { host: '127.0.0.1', port: caddyPorts().https, path: '/', servername: host, headers: { host }, ca },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => {
          body += c
        })
        res.on('end', () => resolve(`${res.statusCode} ${body}`))
      },
    )
    req.setTimeout(5_000, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end()
  })
}

/**
 * Postgres's SSLRequest (length 8, code 80877103) on 127.0.0.1: a Postgres server answers it with one byte, S or N,
 * before any login.
 */
function sslRequest(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(5_000, () => socket.destroy(new Error('timed out')))
    socket.once('connect', () => socket.write(Buffer.from('0000000804d2162f', 'hex')))
    socket.once('data', (b) => {
      socket.destroy()
      resolve(b.toString('latin1'))
    })
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('closed without an answer')))
  })
}

/** A row of the review dialog, by its label. */
const reviewRow = (review: Locator, label: string) =>
  review.getByRole('listitem').filter({ has: review.page().getByText(label, { exact: true }) })

test.beforeAll(async () => {
  pgPulled = await (await dockerApi())
    .getImage(PG_IMAGE)
    .inspect()
    .then(
      () => true,
      (err: unknown) => {
        if (isNotFound(err)) return false
        throw err
      },
    )
  pgPort = await freePort()
  if (pgPort === 5432) throw new Error('Port 5432 is not for the tests')
})

test.afterAll(async ({ browser }) => {
  const context = await browser.newContext({ baseURL: BASE_URL, storageState: AUTH_FILE })
  try {
    const page = await context.newPage()
    await page.goto('/projects')
    type ProjectView = { id: string; services: { id: string; slug: string }[] }
    // no project when the tests stopped before making it
    const project = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug }).catch(() => null)
    if (project) {
      for (const s of project.services)
        await call(page, 'services.stageDelete', { id: s.id, withVolumes: true, confirm: s.slug })
      await call(page, 'changes.deploy', { projectId: project.id })
      await call(page, 'projects.delete', { id: project.id, confirm: PROJECT.slug })
    }
    for (const d of await query<{ id: string; name: string }[]>(page, 'domains.list'))
      if (d.name === DOMAIN) await call(page, 'domains.delete', { id: d.id })
  } finally {
    await context.close()
  }
})

test('with no DNS key, the Add domain dialog asks for one; a token the provider refuses says why there', async ({
  page,
}) => {
  await page.goto('/domains')
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await page.getByRole('button', { name: 'Add domain', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add a domain' })
  // DNS-01 is the default and there is no key to choose: the key form is there instead of an empty select, with
  // nothing to cancel back to
  const keyForm = dialog.getByRole('group', { name: 'New DNS key' })
  await expect(keyForm).toBeVisible()
  await expect(dialog.getByRole('combobox', { name: 'DNS key' })).toHaveCount(0)
  await expect(keyForm.getByRole('button', { name: 'Cancel' })).toHaveCount(0)
  const provider = keyForm.getByRole('combobox', { name: 'Provider' })
  await expect(provider).toHaveText('DigitalOcean')
  await keyForm.getByRole('textbox', { name: 'Label', exact: true }).fill(`e2e ${RUN}`)
  const token = keyForm.getByLabel('API token', { exact: true })
  await expect(token).toHaveAttribute('type', 'password')
  await token.fill(FAKE_TOKEN)
  await dialog.getByRole('textbox', { name: 'Domain', exact: true }).fill(DOMAIN)
  const save = keyForm.getByRole('button', { name: 'Check and save key' })
  await save.click()

  // the reason, in the form, which keeps what was typed to try again; the domain waits for its key
  await expect(keyForm.getByRole('alert')).toHaveText(
    'DigitalOcean rejected the token (401). Check it was copied completely.',
  )
  await expect(save).toBeEnabled()
  await expect(token).toHaveValue(FAKE_TOKEN)
  await expect(dialog.getByRole('button', { name: 'Add domain', exact: true })).toBeDisabled()
  // another provider says it in its own words; Enter in a key field checks the key. Once the list has closed and
  // given the focus back to its trigger: it does so a moment after the click (when its closing animation ends), and
  // an Enter pressed in the token field before that would land on the trigger and open the list again
  await provider.click()
  await page.getByRole('option', { name: 'Cloudflare' }).click()
  await expect(provider).toHaveText('Cloudflare')
  await expect(provider).toBeFocused()
  await token.press('Enter')
  await expect(keyForm.getByRole('alert')).toHaveText('Invalid API Token')
  await expect(dialog).toBeVisible()

  // a mode that needs no key has no key form
  await dialog.getByRole('radio', { name: /^Local certificate authority/ }).click()
  await expect(keyForm).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Add domain', exact: true })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  // nothing was saved, so there is no DNS API keys section
  expect(await query<unknown[]>(page, 'domains.credentials')).toEqual([])
  await expect(page.getByRole('heading', { level: 2, name: 'DNS API keys' })).toHaveCount(0)
})

test('a *.localhost domain on the local certificate authority starts the proxy on its free ports', async ({
  page,
}) => {
  const ports = caddyPorts()
  await page.goto('/domains')
  await page.getByRole('button', { name: 'Add domain', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add a domain' })
  await dialog.getByRole('radio', { name: /^Local certificate authority/ }).click()
  await dialog.getByRole('textbox', { name: 'Domain', exact: true }).fill(DOMAIN)
  await dialog.getByRole('button', { name: 'Add domain' }).click()
  // adding checks the wildcard in DNS first, which may wait for the resolver to give up on a *.localhost name
  await expect(dialog).toBeHidden({ timeout: 60_000 })

  await expect(page.getByRole('button', { name: `Actions for ${DOMAIN}`, exact: true })).toBeVisible()
  await expect(page.getByText(`ports ${ports.http} and ${ports.https}`)).toBeVisible()
  await expect(page.getByText(/^Running\b/)).toBeVisible({ timeout: DEPLOY_TIMEOUT })
})

test('stages nginx on an HTTP address through the proxy', async ({ page }) => {
  await createProject(page, PROJECT)
  await stageImageService(page, PROJECT, 'nginx:alpine', 'nginx', async (dialog) => {
    // the image's port, listed for reference, gets an address: a new line pointed at it, its subdomain focused
    await dialog
      .getByRole('list', { name: 'Exposed ports' })
      .getByRole('button', { name: 'Add an HTTP address for 80/tcp' })
      .click()
    const subdomain = dialog
      .getByRole('group', { name: 'New HTTP address' })
      .getByRole('textbox', { name: 'Subdomain' })
    await expect(subdomain).toBeFocused()
    await subdomain.fill('web')
    const address = dialog.getByRole('group', { name: `HTTP address ${WEB_HOST}` })
    await expect(address.getByRole('combobox', { name: 'Domain' })).toHaveText(DOMAIN)
    await expect(address.getByRole('textbox', { name: 'Container port' })).toHaveValue('80')
  })
})

test('stages Postgres on a free host port bound to 127.0.0.1', async ({ page }) => {
  test.skip(!pgPulled, PG_NOT_PULLED)
  await stageImageService(page, PROJECT, PG_IMAGE, 'postgres', async (dialog) => {
    await dialog
      .getByRole('list', { name: 'Exposed ports' })
      .getByRole('button', { name: 'Forward 5432/tcp' })
      .click()
    // the name follows the host port as it is typed
    const port = dialog.getByRole('group', { name: /^Port mapping 5432 to / })
    // it starts as the container port, focused: replaced before anything is staged
    const hostPort = port.getByRole('textbox', { name: 'Host port' })
    await expect(hostPort).toHaveValue('5432')
    await expect(hostPort).toBeFocused()
    await hostPort.fill(String(pgPort))
    await expect(port).toHaveAccessibleName(`Port mapping 5432 to ${pgPort}/tcp`)
    await port.getByRole('combobox', { name: 'Host IP', exact: true }).click()
    await page.getByRole('option', { name: 'Specific address…' }).click()
    await expect(port.getByRole('textbox', { name: 'Host IP address' })).toHaveValue('127.0.0.1')
    await dialog.getByRole('button', { name: 'Raw editor' }).click()
    await dialog.getByRole('textbox', { name: 'Raw .env text' }).fill(`POSTGRES_PASSWORD=${PG_PASSWORD}`)
  })
})

test('the review lists the HTTP address and the host port, and deploys them', async ({ page }) => {
  await openProject(page, PROJECT)
  const review = await openReview(page.getByRole('button', { name: 'Review & deploy' }))
  await expect(reviewRow(review, `HTTP ${WEB_HOST}`)).toContainText('port 80')
  if (pgPulled)
    await expect(reviewRow(review, `Host port 127.0.0.1:${pgPort}/tcp`)).toContainText('container port 5432')
  await deployReviewed(review, pgPulled ? 'Deploy 2 changes' : 'Deploy 1 change')
  await expectOnline(page, 'nginx')
  if (pgPulled) await expectOnline(page, 'postgres')
})

test('nginx answers on its HTTP address through Caddy, with a certificate of the local CA', async ({
  page,
}) => {
  await page.goto('/domains')
  const route = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: WEB_HOST }) })
  await expect(route).toContainText(`${PROJECT.slug}/nginx:80`)
  await expect(route).not.toContainText('not live yet')

  // the root certificate as the Domains page hands it out; Caddy makes it with the first local certificate
  let ca = ''
  await expect(async () => {
    const downloading = page.waitForEvent('download', { timeout: 5_000 })
    await page.getByRole('button', { name: 'Root certificate' }).click()
    ca = readFileSync(await (await downloading).path(), 'utf8')
  }).toPass({ timeout: 60_000 })
  expect(ca).toContain('BEGIN CERTIFICATE')

  await expect
    .poll(() => viaCaddy(WEB_HOST, ca).catch((err: Error) => err.message), { timeout: 60_000 })
    .toMatch(/^200 [\s\S]*Welcome to nginx!/)

  // the route's service link opens the sheet on Networking, where the HTTP address is set
  await route.getByRole('link', { name: `${PROJECT.slug}/nginx:80` }).click()
  const sheet = serviceSheet(page, 'nginx')
  await expect(sheet.getByRole('tab', { name: 'Networking', selected: true })).toBeVisible()
  await expect(sheet.getByRole('heading', { name: 'HTTP addresses', exact: true })).toBeVisible()
  await expect(sheet.getByRole('group', { name: `HTTP address ${WEB_HOST}` })).toBeVisible()
})

test('Postgres accepts connections on its loopback host port, and only there', async ({ page }) => {
  test.skip(!pgPulled, PG_NOT_PULLED)
  await openProject(page, PROJECT)
  await expect(serviceCard(page, 'postgres')).toContainText(`:${pgPort}`)

  const instanceId = readState()?.instanceId ?? ''
  const [container, ...more] = await (await dockerApi()).listContainers({
    filters: {
      label: [
        `${LABEL.instance}=${instanceId}`,
        `${LABEL.project}=${PROJECT.slug}`,
        `${LABEL.service}=postgres`,
      ],
    },
  })
  expect(more).toEqual([])
  expect(container?.Ports.filter((p) => p.PublicPort)).toEqual([
    { IP: '127.0.0.1', PrivatePort: 5432, PublicPort: pgPort, Type: 'tcp' },
  ])

  // a fresh database initialises before it listens on TCP
  await expect
    .poll(() => sslRequest(pgPort).catch((err: Error) => err.message), { timeout: 60_000 })
    .toMatch(/^[NS]$/)
})
