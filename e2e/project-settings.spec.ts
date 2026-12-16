import { existsSync, readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { expect, type Page, test } from '@playwright/test'
import { DEPLOY_TIMEOUT, RUN } from './fixtures.ts'
import { call, openProject, openReview, query, stubQuery, withSignedInPage } from './helpers.ts'

// A project's settings page (pages/project-settings.tsx): the project page's gear button opens it, the project
// switcher stays on it, it renames the project, edits the shared variables the project page's sheet shows, sets the
// project network's subnet (the Addresses toggle, Suggest a block, the prefix select, both halves and the problems
// shown as typed), exports the project, and deletes it with
// its services, typed to confirm. Where the focus goes after each dialog. Two projects of its own whose services are
// only staged, so nothing of them reaches Docker but the delete itself; a third one is deployed with a subnet, for the
// network's members and their addresses, then its network is recreated with another subnet (the dialog's refusals and
// the notice of a recreate that did not finish are stubbed). Also the Networks page: a project's row, which leads to
// its settings, and a shared network's addresses and members, from the New network dialog's Custom addresses and the
// edit sheet. The blocks are 10.x.y.0/24 that the
// server's own check finds free and that hold none of the host's addresses or routes.

test.describe.configure({ mode: 'serial' })

const ONE = { name: `Settings ${RUN}`, slug: `settings-${RUN}` }
const TWO = { name: `Settings ${RUN} two`, slug: `settings-${RUN}-two` }
/** Deployed with a subnet, for the network's members. */
const NET = { name: `Settings ${RUN} net`, slug: `settings-${RUN}-net` }
const RENAMED = `Settings ${RUN} renamed`
const made: { id: string; slug: string }[] = []

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    for (const p of [ONE, TWO])
      made.push({ ...(await call<{ id: string }>(page, 'projects.create', p)), slug: p.slug })
    // never deployed: the delete still goes through each service
    await call(page, 'services.create', {
      projectId: made[0]?.id,
      name: 'web',
      source: { type: 'image', image: 'busybox:1.37' },
    })
  })
})

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    const left = await query<{ id: string; slug: string }[]>(page, 'projects.list')
    // the deployed one too: its containers and its networks go with it
    for (const p of made)
      if (left.some((l) => l.id === p.id))
        await call(page, 'projects.delete', { id: p.id, deleteServices: true, confirm: p.slug })
  })
})

interface NetworkProblem {
  field: string
  level: 'error' | 'warning'
  message: string
}

/** An IPv4 address as a number. */
const ipNumber = (ip: string) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0)

/** A /proc/net/route field: a little-endian hex IPv4 address, as a number. */
const routeNumber = (hex: string) => {
  const v = Number.parseInt(hex, 16)
  return (
    (v % 256) * 2 ** 24 +
    (Math.floor(v / 256) % 256) * 2 ** 16 +
    (Math.floor(v / 2 ** 16) % 256) * 256 +
    Math.floor(v / 2 ** 24)
  )
}

/**
 * The host's own addresses and, on Linux, the blocks it routes (a VPN's, say; not the default route), as ranges: a
 * Docker bridge on a block that holds one would take the host's traffic for it while the test runs. The server's
 * check sees Docker's networks and the LAN IP only. Docker Desktop's bridges live in its VM, so there the routes do
 * not count, and it has no /proc/net/route on the host.
 */
function hostRanges(): [number, number][] {
  const out: [number, number][] = []
  for (const i of Object.values(networkInterfaces()).flat())
    if (i?.family === 'IPv4') out.push([ipNumber(i.address), ipNumber(i.address)])
  if (existsSync('/proc/net/route'))
    for (const line of readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/)
      const destination = fields[1]
      const mask = fields[7]
      if (!destination || !mask || routeNumber(mask) === 0) continue
      const start = routeNumber(destination)
      out.push([start, start + (2 ** 32 - routeNumber(mask)) - 1])
    }
  return out
}

/**
 * A 10.x.y.0/24 that the server's check finds free (no Docker network, no other network's settings, no LAN IP) and
 * that holds none of the host's addresses or routes (hostRanges).
 */
async function freeBlock(page: Page, taken: string[] = []): Promise<string> {
  const host = hostRanges()
  for (let attempt = 0; attempt < 50; attempt++) {
    const x = 100 + Math.floor(Math.random() * 150)
    const y = Math.floor(Math.random() * 256)
    const block = `10.${x}.${y}.0/24`
    if (taken.some((t) => t.startsWith(`10.${x}.${y}.`))) continue
    const start = ipNumber(`10.${x}.${y}.0`)
    if (host.some(([a, b]) => a <= start + 255 && start <= b)) continue
    const problems = await query<NetworkProblem[]>(page, 'networks.check', {
      kind: 'shared',
      settings: { subnet: block },
    })
    if (problems.length === 0) return block
  }
  throw new Error('no free 10.x.y.0/24 block')
}

/** `10.x.y.0/24` → `10.x.y.` */
const prefixOf = (block: string) => block.slice(0, block.lastIndexOf('.') + 1)

const settingsUrl = (slug: string) => new RegExp(`/projects/${slug}/settings$`)

interface AuditEntry {
  action: string
  target: string | null
  detail: string | null
}

/** The newest audit entries of the project, newest first. */
async function auditOf(page: Page, slug: string): Promise<AuditEntry[]> {
  const entries = await query<AuditEntry[]>(page, 'system.audit', { limit: 50 })
  return entries.filter((e) => e.target === slug)
}
const nameField = (page: Page) => page.getByLabel('Name', { exact: true })

test("the gear button opens the project's settings, and the switcher stays on them", async ({ page }) => {
  await openProject(page, ONE)
  // the gear replaces the old menu of project actions
  await expect(page.getByRole('button', { name: 'Project actions' })).toHaveCount(0)
  await page.getByRole('link', { name: 'Project settings', exact: true }).click()
  await expect(page).toHaveURL(settingsUrl(ONE.slug))
  await expect(page.getByRole('heading', { level: 1, name: 'Project settings' })).toBeVisible()
  for (const section of ['General', 'Shared variables', 'Network', 'Export', 'Danger zone'])
    await expect(page.getByRole('heading', { level: 2, name: section, exact: true })).toBeVisible()
  await expect(nameField(page)).toHaveValue(ONE.name)

  // switching projects keeps the page: the other project's settings
  const trigger = page.getByRole('button', { name: `${ONE.name}, switch project`, exact: true })
  await trigger.click()
  await page.getByRole('menuitemradio', { name: TWO.name, exact: true }).click()
  await expect(page).toHaveURL(settingsUrl(TWO.slug))
  await expect(nameField(page)).toHaveValue(TWO.name)
  // the menu gives the focus back to the switcher, now the other project's
  await expect(page.getByRole('button', { name: `${TWO.name}, switch project`, exact: true })).toBeFocused()

  await page.getByRole('link', { name: 'Back to project' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${TWO.slug}$`))
  await expect(page.getByRole('heading', { level: 1, name: TWO.name })).toBeVisible()
})

test("the Networks page lists a project's own network and leads to it, on its settings page", async ({
  page,
}) => {
  await page.goto('/networks')
  // the projects' networks have a table of their own; a project's settings are on its settings page
  const projects = page.getByRole('table', { name: 'Project networks' })
  const link = page.getByRole('link', { name: `Edit the network of ${ONE.name}`, exact: true })
  const row = projects.getByRole('row').filter({ has: link })
  // never deployed and no subnet: Docker picks the addresses at the first deploy
  await expect(row).toContainText('not created yet')
  await expect(row).toContainText('Automatic')
  await expect(row).toContainText(`p-${ONE.slug}`)
  // its staged service is a member already
  await expect(row.getByRole('listitem').filter({ hasText: `${ONE.slug}/web` })).toContainText('staged')
  await link.click()
  await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}/settings#network$`))
  // the page opens at the section, its heading focused as a link to an anchor does
  await expect(page.getByRole('heading', { level: 2, name: 'Network', exact: true })).toBeFocused()
  await expect(page.getByRole('heading', { level: 2, name: 'Network', exact: true })).toBeInViewport()
})

test('renames the project and saves its description; the slug stays', async ({ page }) => {
  await page.goto(`/projects/${ONE.slug}/settings`)
  // the General section's own (the LAN IP banner above the page has a Save too)
  const save = page
    .getByRole('region', { name: 'General' })
    .getByRole('button', { name: 'Save', exact: true })
  // nothing to save until something changes
  await expect(save).toBeDisabled()
  // that the slug stays is behind the Name field's info button, and is the field's description
  await expect(page.getByRole('button', { name: 'About Name', exact: true })).toBeVisible()
  await expect(nameField(page)).toHaveAccessibleDescription(
    `The slug ${ONE.slug} stays: container, network and DNS names use it.`,
  )
  await nameField(page).fill(RENAMED)
  await page.getByLabel('Description', { exact: true }).fill('Made by the settings spec')
  await save.click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await expect(save).toBeDisabled()
  // the fields keep what was saved, not the old values until the live update comes
  await expect(nameField(page)).toHaveValue(RENAMED)
  await expect(page.getByLabel('Description', { exact: true })).toHaveValue('Made by the settings spec')
  // the crumb and the project page follow, under the same slug
  await expect(page.getByRole('button', { name: `${RENAMED}, switch project`, exact: true })).toBeVisible()
  await openProject(page, { name: RENAMED, slug: ONE.slug })
  await expect(page.getByText('Made by the settings spec')).toBeVisible()
  // recorded, with what changed
  expect((await auditOf(page, ONE.slug))[0]).toMatchObject({
    action: 'project.update',
    detail: `name "${ONE.name}" → "${RENAMED}"; description`,
  })
})

test("edits the shared variables the project page's sheet shows", async ({ page }) => {
  await page.goto(`/projects/${ONE.slug}/settings`)
  const section = page.getByRole('region', { name: 'Shared variables' })
  const add = section.getByRole('button', { name: 'New variable' })
  await add.click()
  const dialog = page.getByRole('dialog', { name: 'New variable' })
  await dialog.getByLabel('Name').fill('REGION')
  await dialog.getByLabel('Value', { exact: true }).fill('eu-west')
  await dialog.getByRole('button', { name: 'Add variable' }).click()
  await expect(dialog).toBeHidden()
  await expect(section.getByRole('row').filter({ hasText: 'REGION' })).toContainText('eu-west')
  // the focus goes back to the button that opened the dialog
  await expect(add).toBeFocused()
  // staged, as on the project page: the top bar's pill says so and opens the review there
  const review = await openReview(page.getByRole('button', { name: /^Review \d+ staged changes?/ }))
  await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}\\?review=true$`))
  await expect(review).toContainText('REGION')

  // the project page's shortcut shows the same variables
  await openProject(page, { name: RENAMED, slug: ONE.slug })
  await page.getByRole('button', { name: /^Shared variables/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Shared variables' })
  await expect(sheet.getByRole('row').filter({ hasText: 'REGION' })).toContainText('eu-west')
})

test('exports the project as a docker-compose.yml', async ({ page }) => {
  await page.goto(`/projects/${ONE.slug}/settings`)
  const section = page.getByRole('region', { name: 'Export' })
  await expect(section).toContainText('Include secret values')
  const download = page.waitForEvent('download')
  await section.getByRole('button', { name: 'Download docker-compose.yml' }).click()
  expect((await download).suggestedFilename()).toBe(`${ONE.slug}.docker-compose.yml`)
  // the service is only staged: not running, so left out
  await expect(page.getByText(`Downloaded ${ONE.slug}.docker-compose.yml`)).toBeVisible()
  await expect(page.getByText('Not running, so left out: web')).toBeVisible()
  expect((await auditOf(page, ONE.slug))[0]).toMatchObject({
    action: 'project.export',
    detail: 'docker-compose.yml',
  })
})

test("sets the project network's subnet before its first deploy: both halves, and the problems as typed", async ({
  page,
}) => {
  const [one, two] = made
  if (!one || !two) throw new Error('no projects')
  await page.goto(`/projects/${ONE.slug}/settings`)
  const block = await freeBlock(page)
  const other = await freeBlock(page, [block])
  // another project's addresses, which this one's must not overlap
  await call(page, 'projects.setNetwork', { id: two.id, settings: { subnet: other } })
  const p = prefixOf(block)

  const section = page.getByRole('region', { name: 'Network' })
  const subnet = section.getByLabel('Subnet', { exact: true })
  const save = section.getByRole('button', { name: 'Save', exact: true })
  const halves = section.getByTestId('network-halves')
  await expect(section.getByTestId('network-state')).toContainText('Not created yet')
  await expect(section.getByTestId('network-state')).toContainText(
    'Docker has neither network yet: the first deploy creates them with these settings.',
  )
  await expect(halves).toHaveText(
    'No subnet: Docker picks the addresses of the network and of its private names network',
  )
  await expect(save).toBeDisabled()
  // Automatic: no address fields until Custom is picked
  await expect(subnet).toHaveCount(0)
  await section.getByRole('radio', { name: 'Custom' }).click()
  await expect(subnet).toHaveValue('')

  // a block the server finds free, at the prefix the select shows (none yet: /24)
  await section.getByRole('button', { name: 'Suggest a block' }).click()
  await expect(subnet).toHaveValue(/^\d+\.\d+\.\d+\.0\/24$/)
  await expect(section).toContainText("No overlap with Docker's networks or other networks' settings")

  // the rules at once, while typing, and a button that puts the block's first address in
  await subnet.fill(`${p}5/24`)
  await expect(section).toContainText(
    `${p}5/24 does not start at the first address of its block: use ${block}`,
  )
  await expect(halves).toHaveCount(0)
  await expect(save).toBeDisabled()
  await section.getByRole('button', { name: `Use ${block}` }).click()
  // the halves of a block, what the containers' half holds, and nothing in the way
  await expect(subnet).toHaveValue(block)
  // the button is gone: the focus is on the field it changed, not back at the top of the page
  await expect(subnet).toBeFocused()
  await expect(halves).toHaveText(`Containers: ${p}0/25 · Private names: ${p}128/25`)
  await expect(section.getByTestId('network-halves-detail')).toHaveText(
    `Gateway ${p}1 · Range ${p}0/25 · 125 usable addresses`,
  )
  await expect(section).toContainText("No overlap with Docker's networks or other networks' settings")
  await expect(save).toBeEnabled()
  // the prefix select mirrors the block, and picking another prefix keeps its address
  const prefix = section.getByRole('combobox', { name: 'Prefix length' })
  await expect(prefix).toHaveText('/24')
  await prefix.click()
  await page.getByRole('option', { name: '/25', exact: true }).click()
  await expect(subnet).toHaveValue(`${p}0/25`)
  await expect(halves).toHaveText(`Containers: ${p}0/26 · Private names: ${p}64/26`)
  await prefix.click()
  await page.getByRole('option', { name: '/24', exact: true }).click()
  await expect(subnet).toHaveValue(block)
  // Automatic stands for no addresses, which are the saved ones; Custom shows what was typed again
  await section.getByRole('radio', { name: 'Automatic' }).click()
  await expect(subnet).toHaveCount(0)
  await expect(save).toBeDisabled()
  await section.getByRole('radio', { name: 'Custom' }).click()
  await expect(subnet).toHaveValue(block)
  // a gateway of the private names' half, under Advanced
  const gateway = section.getByLabel('Gateway', { exact: true })
  await expect(gateway).toHaveCount(0)
  await section.getByRole('button', { name: 'Advanced' }).click()
  await gateway.fill(`${p}129`)
  await expect(section).toContainText(`Use an address of the containers' half, ${p}0/25`)
  await expect(save).toBeDisabled()
  await gateway.fill(`${p}1`)
  // what only the server sees: another project's addresses
  await subnet.fill(other)
  await expect(section).toContainText(`Overlaps the addresses of the project ${TWO.slug} (${other})`)
  await expect(save).toBeDisabled()
  // a project network has no IP range and no Internal: those are a shared network's
  await expect(section.getByLabel('IP range')).toHaveCount(0)
  await expect(section.getByRole('checkbox', { name: /Internal/ })).toHaveCount(0)

  await subnet.fill(block)
  await expect(save).toBeEnabled()
  await save.click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await expect(save).toBeDisabled()
  await expect(subnet).toHaveValue(block)
  await expect(section.getByTestId('network-state')).toContainText('Not created yet')
  expect((await auditOf(page, ONE.slug))[0]).toMatchObject({
    action: 'project.network',
    detail: `subnet Docker's choice → ${block}; gateway Docker's choice → ${p}1`,
  })
  // its staged service is a member already, linking to its Networking tab
  const members = section.getByRole('table')
  const web = page.getByRole('link', { name: `${ONE.slug}/web` })
  await expect(members.getByRole('row').filter({ has: web })).toContainText('staged')
  await web.click()
  await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}\\?service=web&tab=networking$`))
  await expect(page.getByRole('tab', { name: 'Networking', selected: true })).toBeVisible()
})

test("lists the deployed project's members with their addresses in the two halves", async ({ page }) => {
  test.setTimeout(DEPLOY_TIMEOUT + 60_000)
  await page.goto('/projects')
  const taken = await Promise.all(
    made.map(
      async (m) =>
        (await query<{ settings: { subnet?: string } }>(page, 'projects.network', { id: m.id })).settings
          .subnet ?? '',
    ),
  )
  const block = await freeBlock(page, taken)
  const p = prefixOf(block)
  const net = { ...(await call<{ id: string }>(page, 'projects.create', NET)), slug: NET.slug }
  made.push(net)
  await call(page, 'projects.setNetwork', { id: net.id, settings: { subnet: block } })
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: net.id,
    name: 'app',
    source: { type: 'image', image: 'busybox:1.37' },
  })
  const deploy = (
    await query<{ effective: { deploy: Record<string, unknown> } }>(page, 'services.get', { id })
  ).effective.deploy
  await call(page, 'services.update', {
    id,
    change: {
      section: 'deploy',
      value: {
        ...deploy,
        command: ['sleep', '86400'],
        watchSeconds: 1,
        stopTimeoutSeconds: 1,
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  await call(page, 'changes.deploy', { projectId: net.id })

  await page.goto(`/projects/${NET.slug}/settings`)
  const section = page.getByRole('region', { name: 'Network' })
  const row = section
    .getByRole('table')
    .getByRole('row')
    .filter({ hasText: `${NET.slug}/app` })
  await expect(row).toContainText('Online', { timeout: DEPLOY_TIMEOUT })
  // the active container joins the private names network right after it is activated
  const esc = p.replaceAll('.', '\\.')
  const lower = new RegExp(`^${esc}([0-9]|[1-9][0-9]|1[01][0-9]|12[0-7])$`)
  const upper = new RegExp(`^${esc}(12[89]|1[3-9][0-9]|2[0-4][0-9]|25[0-5])$`)
  await expect
    .poll(
      async () =>
        (await query<{ members: { namesIp: string | null }[] }>(page, 'projects.network', { id: net.id }))
          .members[0]?.namesIp,
    )
    .toMatch(upper)
  await page.reload()
  // its address on the network in the lower half, on the private names network in the upper half
  await expect(row.getByRole('cell').nth(2)).toHaveText(lower)
  await expect(row.getByRole('cell').nth(3)).toHaveText(upper)
  await expect(section.getByTestId('network-state')).toContainText('In sync with Docker')
  // the addresses Docker's networks have, the gateway it picked included
  await expect(section.getByTestId('network-docker-addresses')).toHaveText(
    `In Docker: Containers ${p}0/25, gateway ${p}1 · Private names ${p}128/25`,
  )

  // a change now is saved, but Docker keeps the network's addresses: Enter saves, and the recreate dialog opens to
  // apply it; Cancel leaves it pending, with the focus on Recreate network
  const next = await freeBlock(page, [...taken, block])
  const subnet = section.getByLabel('Subnet', { exact: true })
  await subnet.fill(next)
  await expect(section.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
  await subnet.press('Enter')
  const dialog = page.getByRole('alertdialog', { name: `Recreate p-${NET.slug}?` })
  await expect(dialog.getByTestId('recreate-after-save')).toHaveText(
    'The settings are saved. Docker keeps the old addresses until the networks are recreated: Cancel leaves the change pending.',
  )
  await expect(dialog).toContainText('Reconnects 1 container in place, with a new address.')
  await expect(page.getByText('Saved, not applied yet')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  await expect(section.getByRole('button', { name: 'Recreate network' })).toBeFocused()
  await expect(section.getByTestId('network-state')).toContainText('Differs from Docker')
  await expect(section.getByTestId('network-state')).toContainText('nothing changed in Docker')
  await expect(section.getByTestId('network-state')).toContainText(
    `p-${NET.slug}: Docker has the subnet ${p}0/25, the settings ${prefixOf(next)}0/25`,
  )
  await expect(subnet).toHaveValue(next)
  await expect(section.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()

  // the service sheet's Networking tab has the same addresses (Docker keeps them until a recreate), with copy buttons
  type Addresses = { networks: { network: string; ip: string | null; namesIp: string | null }[] }
  const { networks } = await query<Addresses>(page, 'services.addresses', { id })
  expect(networks.map((n) => n.network)).toEqual([`p-${NET.slug}`])
  const own = networks[0]
  expect(own?.ip).toMatch(lower)
  expect(own?.namesIp).toMatch(upper)
  await page.goto(`/projects/${NET.slug}?service=app&tab=networking`)
  const line = page
    .getByRole('table', { name: 'Addresses' })
    .getByRole('row')
    .filter({ hasText: `p-${NET.slug}` })
  await expect(line.getByRole('cell').nth(1)).toContainText(own?.ip ?? '?')
  await expect(line.getByRole('cell').nth(2)).toContainText(own?.namesIp ?? '?')
  await expect(line.getByRole('button', { name: `Copy the address on p-${NET.slug}` })).toBeVisible()
  await expect(
    line.getByRole('button', { name: `Copy the private names address on p-${NET.slug}` }),
  ).toBeVisible()
})

test('recreates the network with the saved subnet: the dialog lists its containers, then it is in sync', async ({
  page,
}) => {
  test.setTimeout(DEPLOY_TIMEOUT + 60_000)
  await page.goto('/projects')
  const net = made.find((m) => m.slug === NET.slug)
  if (!net) throw new Error('the deployed project is missing')
  // saved by the test before, not applied: Docker's networks still have the first block
  const next = (await query<{ settings: { subnet?: string } }>(page, 'projects.network', { id: net.id }))
    .settings.subnet
  if (!next) throw new Error('no saved subnet')
  const p = prefixOf(next)
  type Preview = { containers: { id: string; ip: string | null }[]; refusals: string[] }
  const target = { kind: 'project', id: net.id }
  const before = await query<Preview>(page, 'networks.recreatePreview', target)
  expect(before.refusals).toEqual([])

  await page.goto(`/projects/${NET.slug}/settings`)
  const section = page.getByRole('region', { name: 'Network' })
  await expect(section.getByTestId('network-state')).toContainText('Differs from Docker')
  const open = section.getByRole('button', { name: 'Recreate network' })
  // a recreate applies the saved settings: off while the form holds another block, until it is saved or reset
  const subnet = section.getByLabel('Subnet', { exact: true })
  await subnet.fill('10.1.2.0/24')
  await expect(open).toBeDisabled()
  await expect(section).toContainText(
    'Save or reset your changes first: a recreate applies the saved settings.',
  )
  await section.getByRole('button', { name: 'Reset' }).click()
  await expect(subnet).toHaveValue(next)
  await expect(open).toBeEnabled()
  await open.click()
  const dialog = page.getByRole('alertdialog', { name: `Recreate p-${NET.slug}?` })
  await expect(dialog).toContainText(`p-${NET.slug}_names`)
  await expect(dialog).toContainText(`creates them again with the saved settings (Containers: ${p}0/25`)
  // the containers it takes off the networks and puts back, and what that does to them
  const list = dialog.getByRole('list', { name: 'Containers to reconnect' })
  await expect(dialog).toContainText(
    'Reconnects 1 container in place, with a new address. Nothing restarts. Open connections over these networks drop.',
  )
  await expect(dialog.getByTestId('recreate-after-save')).toHaveCount(0)
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list).toContainText(`${NET.slug}-app-`)
  await expect(list).toContainText(`${NET.slug}/app · running`)
  await expect(list).toContainText(' · private names ')
  // when a service needs a restart after all: folded away
  await expect(dialog).not.toContainText('may need a restart')
  await dialog.getByRole('button', { name: 'When a service needs a restart' }).click()
  await expect(dialog).toContainText('may need a restart')
  await expect(dialog.getByTestId('recreate-refusals')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Recreate network' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText('Network recreated')).toBeVisible()
  // afterwards: in sync, the button gone, and the focus on the state, not lost to the page's top
  const state = section.getByTestId('network-state')
  await expect(state).toContainText('In sync with Docker')
  await expect(state).toBeFocused()
  await expect(section.getByRole('button', { name: 'Recreate network' })).toHaveCount(0)
  // the member's new addresses in the new halves, the same container
  await expect(section.getByTestId('network-docker-addresses')).toHaveText(
    `In Docker: Containers ${p}0/25, gateway ${p}1 · Private names ${p}128/25`,
  )
  const row = section
    .getByRole('table')
    .getByRole('row')
    .filter({ hasText: `${NET.slug}/app` })
  const esc = p.replaceAll('.', '\\.')
  await expect(row.getByRole('cell').nth(2)).toHaveText(
    new RegExp(`^${esc}([0-9]|[1-9][0-9]|1[01][0-9]|12[0-7])$`),
  )
  await expect(row.getByRole('cell').nth(3)).toHaveText(
    new RegExp(`^${esc}(12[89]|1[3-9][0-9]|2[0-4][0-9]|25[0-5])$`),
  )
  await expect(row).toContainText('Online')
  // the same container, not recreated, with another address; nothing left to recreate
  const after = await query<Preview>(page, 'networks.recreatePreview', target)
  expect(after.containers.map((c) => c.id)).toEqual(before.containers.map((c) => c.id))
  expect(after.containers[0]?.ip).not.toBe(before.containers[0]?.ip)
  expect(after.refusals).toEqual([
    "Docker's networks already match these settings: there is nothing to recreate",
  ])
  expect((await auditOf(page, NET.slug))[0]).toMatchObject({ action: 'network.recreate' })
})

test('the recreate dialog says why it would be refused, with its button off, and a recreate that did not finish', async ({
  page,
}) => {
  await page.goto('/projects')
  const net = made.find((m) => m.slug === NET.slug)
  if (!net) throw new Error('the deployed project is missing')
  // the server's own answers, with what the e2e panel cannot reach: a recreate that did not finish (Docker went away
  // halfway), a paused container, and one Space station did not create on the network
  const report = await query<Record<string, unknown>>(page, 'projects.network', { id: net.id })
  const preview = await query<{ containers: Record<string, unknown>[] }>(page, 'networks.recreatePreview', {
    kind: 'project',
    id: net.id,
  })
  const refusals = [
    `The container ${NET.slug}-app-1 (${NET.slug}/app) is paused: unpause or stop it first`,
    'The container stranger is on the network and was not created by Space station, which never disconnects it: take it off the network outside Space station first',
  ]
  await stubQuery(page, 'projects.network', { ...report, unfinishedRecreate: { startedAt: Date.now() } })
  await stubQuery(page, 'networks.recreatePreview', {
    ...preview,
    unfinished: true,
    refusals,
    containers: [
      ...preview.containers,
      {
        id: 'f'.repeat(64),
        name: 'stranger',
        ours: false,
        service: null,
        projectSlug: null,
        serviceSlug: null,
        state: 'running',
        ip: null,
        namesIp: null,
      },
    ],
  })

  await page.goto(`/projects/${NET.slug}/settings`)
  const section = page.getByRole('region', { name: 'Network' })
  // in sync as far as Docker's networks go, but the marker of a recreate is left: the notice and the button
  await expect(section.getByTestId('network-state')).toContainText('In sync with Docker')
  await expect(section.getByTestId('network-unfinished')).toHaveText(
    'A recreate of these networks did not finish and could not be undone. Space station tries it again at its next start, and puts the old networks back if that fails; Recreate network tries it now.',
  )
  const open = section.getByRole('button', { name: 'Recreate network' })
  await open.click()
  const dialog = page.getByRole('alertdialog', { name: `Recreate p-${NET.slug}?` })
  const shown = dialog.getByTestId('recreate-refusals')
  await expect(shown).toContainText('Cannot recreate the networks now:')
  for (const r of refusals) await expect(shown).toContainText(r)
  await expect(dialog.getByRole('button', { name: 'Recreate network' })).toBeDisabled()
  // the stranger blocks it, and is not among those it would put back
  const list = dialog.getByRole('list', { name: 'Containers to reconnect' })
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list).not.toContainText('stranger')
  // the red button is for deletes: nothing is deleted here
  await expect(dialog.getByRole('button', { name: 'Recreate network' })).not.toHaveAttribute(
    'data-variant',
    'destructive',
  )
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  await expect(open).toBeFocused()
})

test("a shared network's addresses and members: the New network dialog's Custom addresses, then its edit sheet", async ({
  page,
}) => {
  const slug = `settings-${RUN}-shared`
  await page.goto('/networks')
  const block = await freeBlock(page)
  const p = prefixOf(block)
  // the first project's staged service joins it, for the members; undone in the finally block, so the network can go
  const web = (
    await query<{ services: { id: string; slug: string }[] }>(page, 'projects.get', { slug: ONE.slug })
  ).services.find((x) => x.slug === 'web')
  if (!web) throw new Error('no web service')
  const joins = (shared: string[]) =>
    call(page, 'services.update', {
      id: web.id,
      change: { section: 'networking', value: { mode: 'bridge', shared } },
    })
  try {
    await page.getByRole('button', { name: 'New network' }).first().click()
    const dialog = page.getByRole('dialog', { name: 'New shared network' })
    await dialog.getByLabel('Name', { exact: true }).fill(slug)
    // Automatic unless Custom is picked
    await expect(dialog.getByRole('radio', { name: 'Automatic' })).toBeChecked()
    await expect(dialog.getByLabel('Subnet', { exact: true })).toHaveCount(0)
    await dialog.getByRole('radio', { name: 'Custom' }).click()
    await dialog.getByLabel('Subnet', { exact: true }).fill(`${p}0/27`)
    await expect(dialog).toContainText('Use a block from /8 to /26')
    // a prefix the select does not offer: it selects nothing
    await expect(dialog.getByRole('combobox', { name: 'Prefix length' })).toHaveText('/…')
    await expect(dialog.getByRole('button', { name: 'Create network' })).toBeDisabled()
    await dialog.getByLabel('Subnet', { exact: true }).fill(block)
    await expect(dialog.getByTestId('network-halves')).toHaveText(
      `Containers: ${p}0/25 · Private names: ${p}128/25`,
    )
    await dialog.getByRole('button', { name: 'Advanced' }).click()
    await dialog.getByLabel('IP range', { exact: true }).fill(`${p}64/26`)
    await expect(dialog.getByTestId('network-halves-detail')).toHaveText(
      `Gateway ${p}1 · Range ${p}64/26 · 63 usable addresses`,
    )
    const internal = dialog.getByRole('checkbox', { name: /^Internal/ })
    await expect(dialog).toContainText('It does not cut them off the internet')
    await internal.check()
    await dialog.getByRole('button', { name: 'Create network' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByText('Network created')).toBeVisible()

    const row = page
      .getByRole('table', { name: 'Shared networks' })
      .getByRole('row')
      .filter({ hasText: slug })
    // not created yet: the settings' block, marked custom
    await expect(row).toContainText(block)
    await expect(row).toContainText(`Containers ${p}0/25 · Private names ${p}128/25`)
    await expect(row).toContainText('not created yet')
    await expect(row).toContainText('custom')
    await expect(row).toContainText('internal')
    await expect(row).toContainText('none')

    // a staged member: listed with its mark, linking to its Networking tab
    await joins([slug])
    const member = row.getByRole('link', { name: `${ONE.slug}/web` })
    await expect(member).toBeVisible()
    await expect(row.getByRole('listitem').filter({ hasText: `${ONE.slug}/web` })).toContainText('staged')

    const edit = row.getByRole('button', { name: `Edit network ${slug}` })
    await edit.click()
    const sheet = page.getByRole('dialog', { name: `Network ${slug}` })
    await expect(sheet.getByTestId('network-state')).toContainText('Not created yet')
    await expect(sheet.getByLabel('Subnet', { exact: true })).toHaveValue(block)
    await expect(sheet.getByLabel('IP range', { exact: true })).toHaveValue(`${p}64/26`)
    await expect(sheet.getByRole('checkbox', { name: /^Internal/ })).toBeChecked()
    const members = sheet.getByRole('table', { name: 'Members' })
    const memberRow = members.getByRole('row').filter({ hasText: `${ONE.slug}/web` })
    await expect(memberRow).toContainText('staged')
    // not deployed: no address yet
    await expect(memberRow.getByRole('cell').nth(2)).toHaveText('–')
    // an IP range outside the containers' half
    await sheet.getByLabel('IP range', { exact: true }).fill(`${p}128/26`)
    await expect(sheet).toContainText(`Use a block inside the containers' half, ${p}0/25`)
    await expect(sheet.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await sheet.getByRole('button', { name: 'Reset' }).click()
    await expect(sheet.getByLabel('IP range', { exact: true })).toHaveValue(`${p}64/26`)
    await sheet.getByLabel('Description', { exact: true }).fill('Shared by the settings spec')
    await sheet.getByRole('checkbox', { name: /^Internal/ }).uncheck()
    await sheet.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Saved', { exact: true })).toBeVisible()
    await expect(sheet.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    // the focus goes back to the button that opened the sheet, and the list has the changes
    await page.keyboard.press('Escape')
    await expect(sheet).toBeHidden()
    await expect(edit).toBeFocused()
    await expect(row).toContainText('Shared by the settings spec')
    await expect(row).not.toContainText('internal')
    expect((await auditOf(page, slug)).map((a) => a.action)).toContain('network.update')

    // the member's link opens its Networking tab
    await member.click()
    await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}\\?service=web&tab=networking$`))
    await expect(page.getByRole('tab', { name: 'Networking', selected: true })).toBeVisible()
  } finally {
    await joins([])
    const nets = await query<{ id: string; slug: string }[]>(page, 'networks.list')
    const made = nets.find((n) => n.slug === slug)
    if (made) await call(page, 'networks.delete', { id: made.id })
  }
})

/** How far the page is scrolled down (the window scrolls, so the html element's scrollTop). */
const scrollY = (page: Page) => page.locator('html').evaluate((html) => html.scrollTop)

test("from the settings page, the palette and the staged pill open the project's page at its top", async ({
  page,
}) => {
  // short, so both pages scroll: a project page that kept the settings page's scroll would not be at its top
  await page.setViewportSize({ width: 1280, height: 300 })
  const scrolledDown = async () => {
    await page.goto(`/projects/${ONE.slug}/settings`)
    await expect(page.getByRole('heading', { level: 2, name: 'Danger zone' })).toBeAttached()
    await page.locator('html').evaluate((html) => {
      html.scrollTop = html.scrollHeight
    })
    await expect.poll(() => scrollY(page)).toBeGreaterThan(0)
  }
  const atTop = async () => {
    // the project page, under the sheet that hides it from the accessibility tree
    await expect(page.locator('h1').filter({ hasText: RENAMED })).toBeAttached()
    expect(
      await page.locator('html').evaluate((html) => html.scrollHeight - html.clientHeight),
    ).toBeGreaterThan(0)
    await expect.poll(() => scrollY(page)).toBe(0)
  }

  // a service of this project, from the palette
  await scrolledDown()
  await page.keyboard.press('ControlOrMeta+K')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox').fill('web')
  // the open project's services come first, and its web service is the one highlighted (the highlight follows the
  // first entry once every service has arrived)
  const web = palette.getByRole('option', { name: new RegExp(`^web ${RENAMED}\\b`) })
  await expect(palette.getByRole('option').first()).toHaveAccessibleName(new RegExp(`^web ${RENAMED}\\b`))
  await expect(web).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}\\?service=web$`))
  await atTop()

  // the review, from the top bar's pill
  await scrolledDown()
  await page.getByRole('button', { name: /^Review \d+ staged changes?/ }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${ONE.slug}\\?review=true$`))
  await atTop()
})

test('a service whose settings cannot be read holds the delete back, and the dialog says why', async ({
  page,
}) => {
  const [one] = made
  if (!one) throw new Error('no project')
  await page.goto(`/projects/${ONE.slug}/settings`)
  // the e2e panel cannot store unreadable settings: the server's preview is shown with such a service added, as
  // projects.deletePreview lists one (the project page leaves it out, and the server refuses the delete)
  const real = await query<{ services: unknown[] }>(page, 'projects.deletePreview', { id: one.id })
  await stubQuery(page, 'projects.deletePreview', {
    ...real,
    services: [
      ...real.services,
      { id: 'svc_odd', slug: 'odd', name: 'odd', busy: false, unreadable: 'Unexpected token' },
    ],
  })
  const open = page.getByRole('button', { name: 'Delete project…' })
  await open.click()
  const confirm = page.getByRole('alertdialog', { name: `Delete ${RENAMED}?` })
  await expect(confirm.getByRole('list', { name: 'Services to delete' }).getByRole('listitem')).toHaveText([
    'web',
    'odd (settings unreadable)',
  ])
  await expect(confirm).toContainText('The settings of odd cannot be read')
  await expect(confirm.getByRole('list', { name: 'Unreadable settings' })).toHaveText('odd: Unexpected token')
  // typing the slug does not let it go ahead
  await confirm.getByLabel(`Type ${ONE.slug} to confirm`).fill(ONE.slug)
  await expect(confirm.getByRole('button', { name: 'Delete project' })).toBeDisabled()
  await page.keyboard.press('Enter')
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirm).toBeHidden()
  expect((await query<{ slug: string }[]>(page, 'projects.list')).map((p) => p.slug)).toContain(ONE.slug)
})

test('deletes the project with its services, typed to confirm, then shows the projects with the focus on top', async ({
  page,
}) => {
  const [one] = made
  if (!one) throw new Error('no project')
  await page.goto(`/projects/${ONE.slug}/settings`)
  // volumes need a deployed service; the server's preview is shown with two, one of them kept, as it would list them
  const real = await query<{ services: unknown[] }>(page, 'projects.deletePreview', { id: one.id })
  await stubQuery(page, 'projects.deletePreview', {
    ...real,
    volumes: [
      { volume: `settings-${RUN}-data`, keptBecause: null },
      { volume: `settings-${RUN}-shared`, keptBecause: `used by ${TWO.slug}/peer` },
    ],
  })
  const open = page.getByRole('button', { name: 'Delete project…' })
  await open.click()
  const confirm = page.getByRole('alertdialog', { name: `Delete ${RENAMED}?` })
  await expect(confirm).toContainText('Right away, not staged')
  await expect(confirm.getByRole('list', { name: 'Services to delete' })).toHaveText('web')
  // Cancel deletes nothing, and the focus goes back to the button
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirm).toBeHidden()
  await expect(open).toBeFocused()

  await open.click()
  const volumes = confirm.locator('label').filter({ hasText: 'Also delete its volumes' })
  const box = volumes.getByRole('checkbox')
  // kept unless ticked; ticked, it says which go and which stay, and why
  await expect(box).not.toBeChecked()
  await expect(volumes).toContainText('A volume a service of another project mounts is kept.')
  await box.check()
  await expect(volumes).toContainText(`To delete: settings-${RUN}-data`)
  await expect(volumes).toContainText(`Kept: settings-${RUN}-shared (used by ${TWO.slug}/peer)`)

  const button = confirm.getByRole('button', { name: 'Delete project' })
  await expect(button).toBeDisabled()
  await confirm.getByLabel(`Type ${ONE.slug} to confirm`).fill(`${ONE.slug}x`)
  await expect(button).toBeDisabled()
  await confirm.getByLabel(`Type ${ONE.slug} to confirm`).fill(ONE.slug)
  await button.click()

  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByText(`Deleted ${RENAMED}`)).toBeVisible()
  await expect(page.getByText('Deleted its service web.')).toBeVisible()
  const heading = page.getByRole('heading', { level: 1, name: 'Projects' })
  await expect(heading).toBeFocused()
  await expect(page.getByRole('link', { name: new RegExp(RENAMED) })).toHaveCount(0)
  const left = await query<{ slug: string }[]>(page, 'projects.list')
  expect(left.map((p) => p.slug)).not.toContain(ONE.slug)
  expect(left.map((p) => p.slug)).toContain(TWO.slug)
  // one entry for the project, next to its service's own
  const [entry] = await auditOf(page, ONE.slug)
  expect(entry).toMatchObject({ action: 'project.delete' })
  expect(entry?.detail).toContain('with its services web')
  const services = await query<AuditEntry[]>(page, 'system.audit', { limit: 50 })
  expect(services.some((e) => e.action === 'service.delete' && e.target === `${ONE.slug}/web`)).toBe(true)
})

test('a project without services is deleted the same way', async ({ page }) => {
  await page.goto(`/projects/${TWO.slug}/settings`)
  await page.getByRole('button', { name: 'Delete project…' }).click()
  const confirm = page.getByRole('alertdialog', { name: `Delete ${TWO.name}?` })
  await confirm.getByLabel(`Type ${TWO.slug} to confirm`).fill(TWO.slug)
  // enabled once the server's preview is there: what it says is the server's, not a guess
  await expect(confirm.getByRole('button', { name: 'Delete project' })).toBeEnabled()
  await expect(confirm).toContainText('The project has no services.')
  await expect(confirm.getByRole('checkbox')).toHaveCount(0)
  // Enter confirms, as in every typed confirmation
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeFocused()
})
