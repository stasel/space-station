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
  stageImageService,
} from './helpers.ts'
import { readState } from './instance.ts'

/**
 * The Domains flow and the two kinds of exposure, with no internet: a DNS key whose token the provider refuses
 * (e2e/server.ts answers for the providers), a *.localhost domain on Caddy's local CA, nginx tunnelled through the
 * proxy on a subdomain of it, and Postgres published on a free loopback port (never 5432: a Postgres of the host
 * may hold it). Its own project; the services, their volumes, the project and the domain are removed at the end.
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
      await call(page, 'projects.delete', { id: project.id })
    }
    for (const d of await query<{ id: string; name: string }[]>(page, 'domains.list'))
      if (d.name === DOMAIN) await call(page, 'domains.delete', { id: d.id })
  } finally {
    await context.close()
  }
})

test('a DNS key whose token the provider refuses says why, and nothing is saved', async ({ page }) => {
  await page.goto('/domains')
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await page.getByRole('button', { name: 'Add key', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add a DNS API key' })
  const provider = dialog.getByRole('combobox', { name: 'Provider' })
  await expect(provider).toHaveText('DigitalOcean')
  await dialog.getByRole('textbox', { name: 'Label', exact: true }).fill(`e2e ${RUN}`)
  await dialog.getByLabel('API token', { exact: true }).fill(FAKE_TOKEN)
  const save = dialog.getByRole('button', { name: 'Check and save' })
  await save.click()

  // the reason, in the dialog, which stays open to try again
  await expect(dialog.getByRole('alert')).toHaveText(
    'DigitalOcean rejected the token (401). Check it was copied completely.',
  )
  await expect(save).toBeEnabled()
  // another provider says it in its own words
  await provider.click()
  await page.getByRole('option', { name: 'Cloudflare' }).click()
  await save.click()
  await expect(dialog.getByRole('alert')).toHaveText('Invalid API Token')

  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText('No keys yet.')).toBeVisible()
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

test('stages nginx tunnelled through the proxy on a subdomain', async ({ page }) => {
  await createProject(page, PROJECT)
  await stageImageService(page, PROJECT, 'nginx:alpine', 'nginx', async (dialog) => {
    const port = dialog.getByRole('group', { name: 'Port 80/tcp' })
    await port.getByRole('button', { name: 'Add subdomain' }).click()
    await port.getByRole('textbox', { name: 'Subdomain' }).fill('web')
    await expect(port.getByRole('combobox', { name: 'Domain' })).toHaveText(DOMAIN)
  })
})

test('stages Postgres on a free host port bound to 127.0.0.1', async ({ page }) => {
  test.skip(!pgPulled, PG_NOT_PULLED)
  await stageImageService(page, PROJECT, PG_IMAGE, 'postgres', async (dialog) => {
    const port = dialog.getByRole('group', { name: 'Port 5432/tcp' })
    await port.getByRole('switch', { name: 'Expose on host', exact: true }).click()
    // it starts as the container port: replaced before anything is staged
    const hostPort = port.getByRole('textbox', { name: 'Host port' })
    await expect(hostPort).toHaveValue('5432')
    await hostPort.fill(String(pgPort))
    await port.getByRole('combobox', { name: 'Host IP', exact: true }).click()
    await page.getByRole('option', { name: 'Specific address…' }).click()
    await expect(port.getByRole('textbox', { name: 'Host IP address' })).toHaveValue('127.0.0.1')
    await dialog.getByRole('textbox', { name: 'Variables' }).fill(`POSTGRES_PASSWORD=${PG_PASSWORD}`)
  })
})

test('the review lists the subdomain and the host port, and deploys them', async ({ page }) => {
  await openProject(page, PROJECT)
  const review = await openReview(page.getByRole('button', { name: 'Review & deploy' }))
  await expect(reviewRow(review, 'Port 80/tcp')).toContainText(`proxy ${WEB_HOST}`)
  if (pgPulled) await expect(reviewRow(review, 'Port 5432/tcp')).toContainText(`host 127.0.0.1:${pgPort}`)
  await deployReviewed(review, pgPulled ? 'Deploy 2 changes' : 'Deploy 1 change')
  await expectOnline(page, 'nginx')
  if (pgPulled) await expectOnline(page, 'postgres')
})

test('nginx answers on its subdomain through Caddy, with a certificate of the local CA', async ({ page }) => {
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
