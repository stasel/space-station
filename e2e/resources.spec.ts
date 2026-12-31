import { expect, type Locator, type Page, test } from '@playwright/test'
import { PROJECT } from './fixtures.ts'
import { openService, serviceSheet, stubQuery } from './helpers.ts'

// The Resources page, and the live range of the Metrics tab. Continues with the project of deploy.spec.ts, where
// busybox runs (nginx may be gone: delete.spec.ts removes it). Other specs' projects may be listed too: each check
// finds its own row. The hints need a day of samples, which no run has, so their test answers metrics.overview in the
// browser.

const MB = 2 ** 20
const GB = 2 ** 30

/** A service's row, by the link its name is and the project under it. */
const serviceRow = (page: Page, name: string): Locator =>
  page
    .getByRole('row')
    .filter({ has: page.getByRole('link', { name, exact: true }) })
    .filter({ hasText: PROJECT.name })

/** The cells of a row, in the table's order. */
const COL = {
  service: 0,
  cpu: 1,
  cpuLimit: 2,
  cpuHighest: 3,
  memory: 4,
  memoryLimit: 5,
  memoryHighest: 6,
  hint: 7,
}

test('lists busybox with what it uses now, sorts by any column and opens its Metrics tab', async ({
  page,
}) => {
  await page.goto('/projects')
  await page.getByRole('link', { name: 'Resources', exact: true }).click()
  await expect(page).toHaveURL(/\/resources$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Resources' })).toBeVisible()

  const row = serviceRow(page, 'busybox')
  await expect(row).toContainText('Online')
  const cells = row.getByRole('cell')
  // the sampler reads every running service every 10 s; the page asks again as often
  await expect(cells.nth(COL.memory)).toHaveText(/^\d+(\.\d)? (B|KB|MB)$/, { timeout: 30_000 })
  await expect(cells.nth(COL.cpu)).toHaveText(/^\d+\.\d%$/)
  // deployed without limits
  await expect(cells.nth(COL.cpuLimit)).toHaveText('No limit')
  await expect(cells.nth(COL.memoryLimit)).toHaveText('No limit')

  // the totals, against what the server has (Docker says)
  const total = page.getByRole('row').filter({ hasText: /^Total/ })
  await expect(total.getByRole('cell').nth(COL.cpu)).toContainText(/of \d+ CPUs?$/)
  await expect(total.getByRole('cell').nth(COL.memory)).toContainText(/of [\d.]+ GB$/)

  // heaviest memory first by default; another column sorts largest first, in the URL
  const memoryNow = page.getByRole('columnheader', { name: 'Memory now' })
  const cpuNow = page.getByRole('columnheader', { name: 'CPU now' })
  await expect(memoryNow).toHaveAttribute('aria-sort', 'descending')
  await page.getByRole('button', { name: 'CPU now', exact: true }).click()
  await expect(page).toHaveURL(/\/resources\?sort=cpu&dir=desc$/)
  await expect(cpuNow).toHaveAttribute('aria-sort', 'descending')
  await expect(memoryNow).not.toHaveAttribute('aria-sort', /./)
  await page.getByRole('button', { name: 'CPU now', exact: true }).click()
  await expect(page).toHaveURL(/\/resources\?sort=cpu&dir=asc$/)
  await expect(cpuNow).toHaveAttribute('aria-sort', 'ascending')

  // a click anywhere on the row opens the service's Metrics tab
  await cells.nth(COL.cpuLimit).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}\\?service=busybox&tab=metrics$`))
  await expect(
    serviceSheet(page, 'busybox').getByRole('tab', { name: 'Metrics', selected: true }),
  ).toBeVisible()

  // Back finds the table sorted as it was left
  await page.goBack()
  await expect(page).toHaveURL(/\/resources\?sort=cpu&dir=asc$/)
  await expect(cpuNow).toHaveAttribute('aria-sort', 'ascending')
})

test("busybox's Metrics tab is live over the last 10 minutes: a point every 2 seconds", async ({ page }) => {
  // each live point comes over the WebSocket as a message of its own; the first message holds the points made so far
  const points: number[] = []
  let stopped = 0
  page.on('websocket', (ws) => {
    ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string' && f.payload.includes('"reset":false')) points.push(Date.now())
    })
    ws.on('framesent', (f) => {
      if (typeof f.payload === 'string' && f.payload.includes('"subscription.stop"')) stopped++
    })
  })
  const sheet = await openService(page, PROJECT, 'busybox')
  await sheet.getByRole('tab', { name: 'Metrics' }).click()
  await expect(sheet.getByRole('radio', { name: '1h' })).toBeChecked()
  await expect(sheet.getByText('Live', { exact: true })).toHaveCount(0)

  await sheet.getByRole('radio', { name: '10m' }).click()
  await expect(sheet.getByText('Live', { exact: true })).toBeVisible({ timeout: 15_000 })
  // the CPU and memory on top are the newest point's
  await expect(sheet.getByText(/^\d+\.\d%$/).first()).toBeVisible()
  await expect(sheet.getByText(/^\d+(\.\d)? (B|KB|MB)$/).first()).toBeVisible()
  const from = points.length
  await expect.poll(() => points.length - from, { timeout: 20_000 }).toBeGreaterThanOrEqual(5)
  const last = points.slice(-5)
  const apart = ((last.at(-1) ?? 0) - (last[0] ?? 0)) / (last.length - 1)
  expect(apart, `${apart} ms apart`).toBeGreaterThan(1500)
  expect(apart, `${apart} ms apart`).toBeLessThan(3000)

  // another range ends the stream
  await sheet.getByRole('radio', { name: '1h' }).click()
  await expect(sheet.getByText('Live', { exact: true })).toHaveCount(0)
  await expect.poll(() => stopped).toBe(1)
})

test('marks a memory limit that is near, far above or missing, with the numbers, and links to the limits', async ({
  page,
}) => {
  const service = (serviceSlug: string, o: Record<string, unknown>) => ({
    serviceId: `svc_${serviceSlug}`,
    serviceSlug,
    serviceName: serviceSlug,
    icon: 'box',
    iconColor: '',
    projectSlug: PROJECT.slug,
    projectName: PROJECT.name,
    status: 'online',
    desiredState: 'running',
    now: { cpu: 2, memBytes: 100 * MB },
    limits: { cpus: null, memoryMb: null },
    highest: { cpu: 5, memBytes: 100 * MB },
    hours: 7 * 24,
    ...o,
  })
  await stubQuery(page, 'metrics.overview', {
    services: [
      // the real busybox, so its mark opens its sheet: 480 MB of 512 MB
      service('busybox', {
        now: { cpu: 3, memBytes: 470 * MB },
        limits: { cpus: 0.5, memoryMb: 512 },
        highest: { cpu: 4, memBytes: 480 * MB },
      }),
      service('api', { limits: { cpus: null, memoryMb: 4096 } }),
      service('cache', { highest: { cpu: 5, memBytes: 182 * MB } }),
      // a few hours of samples say too little: no mark yet
      service('fresh', { hours: 5 }),
      service('old', {
        status: 'stopped',
        desiredState: 'stopped',
        now: null,
        limits: { cpus: null, memoryMb: 128 },
        highest: { cpu: 1, memBytes: 50 * MB },
      }),
    ],
    host: { cpus: 4, memoryBytes: 4 * GB },
  })
  await page.goto('/resources')
  await expect(page.getByRole('heading', { level: 1, name: 'Resources' })).toBeVisible()

  const marks: [string, string, string][] = [
    [
      'busybox',
      'Near its limit',
      'Highest minute in 7 days: 480.0 MB of its 512 MB limit. 1 GB would leave room.',
    ],
    [
      'api',
      'Limit far above use',
      'Limit 4 GB, highest minute in 7 days: 100.0 MB. 256 MB would leave room.',
    ],
    ['cache', 'No limit', 'No memory limit. Highest minute in 7 days: 182.0 MB. 512 MB would leave room.'],
  ]
  for (const [name, label, text] of marks) {
    const mark = serviceRow(page, name).getByRole('link', { name: label, exact: true })
    await expect(mark).toHaveAccessibleDescription(text)
    const tip = page.getByRole('tooltip').filter({ hasText: text })
    await mark.hover()
    await expect(tip).toBeVisible()
    // away as a pointer moves, down and to the left, past no other mark: a pointer that jumps lands on the path to
    // the tooltip (above the mark), which Radix keeps it open for, and the next mark waits for it to move on
    const box = await mark.boundingBox()
    if (!box) throw new Error(`The mark of ${name} has no box`)
    await page.mouse.move(box.x - 600, box.y + 400, { steps: 10 })
    await expect(tip).toBeHidden()
  }
  // a Tab to a mark shows its numbers too
  const near = serviceRow(page, 'busybox').getByRole('link', { name: 'Near its limit', exact: true })
  await serviceRow(page, 'busybox').getByRole('link', { name: 'busybox', exact: true }).focus()
  await page.keyboard.press('Tab')
  await expect(near).toBeFocused()
  await expect(page.getByRole('tooltip').filter({ hasText: marks[0]?.[2] ?? '' })).toBeVisible()

  await expect(serviceRow(page, 'fresh').getByRole('cell').nth(COL.hint).getByRole('link')).toHaveCount(0)
  // stopped: nothing now, its limit and its week stay
  const old = serviceRow(page, 'old').getByRole('cell')
  await expect(old.nth(COL.cpu)).toHaveText('–')
  await expect(old.nth(COL.memory)).toHaveText('–')
  await expect(old.nth(COL.memoryLimit)).toHaveText('128 MB')
  await expect(old.nth(COL.memoryHighest)).toHaveText('50.0 MB')

  // the limits of what is meant to run add up to more than the server has: busybox's and api's, not old's
  const limits = page
    .getByRole('row')
    .filter({ hasText: /^Total/ })
    .getByRole('cell')
    .nth(COL.memoryLimit)
  await expect(limits).toContainText('4.5 GB')
  await expect(limits).toContainText("more than the server's 4.0 GB")
  await expect(limits).toContainText('2 without a limit')

  // the mark opens the Resources section of busybox's Advanced tab, its heading focused
  await near.click()
  await expect(page).toHaveURL(
    new RegExp(`/projects/${PROJECT.slug}\\?service=busybox&tab=advanced#resources$`),
  )
  const sheet = serviceSheet(page, 'busybox')
  await expect(sheet.getByRole('tab', { name: 'Advanced', selected: true })).toBeVisible()
  const heading = sheet.getByRole('heading', { level: 3, name: 'Resources', exact: true })
  await expect(heading).toBeFocused()
  await expect(heading).toBeInViewport()
  // only the tab scrolled to it: the sheet's own heading and controls stay
  await expect(sheet.getByRole('heading', { level: 2, name: /^busybox\b/ })).toBeInViewport({ ratio: 1 })
})

test('the command palette opens the page', async ({ page }) => {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+K')
  const dialog = page.getByRole('dialog', { name: 'Command palette' })
  await dialog
    .getByRole('combobox', { name: 'Search projects, services, pages and actions' })
    .fill('resources')
  await dialog.getByRole('option', { name: 'Resources', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(/\/resources$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Resources' })).toBeFocused()
})
