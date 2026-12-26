import { rmSync, writeFileSync } from 'node:fs'
import { expect, type Page, test } from '@playwright/test'
import { HOST_FILE } from './fixtures.ts'
import { call, expectInfo, query, withSignedInPage } from './helpers.ts'

// The System page's Server section, its disks and the warning before one is full. The e2e panel reads fixed numbers
// (e2e/server.ts), or those a test writes to HOST_FILE: the server reads them every 10 s and the page asks as often,
// so a change shows within 20 s.

const GB = 1024 ** 3
const CHANGE_TIMEOUT = 30_000

const section = (page: Page, name: string) =>
  page.locator('section').filter({ has: page.getByRole('heading', { level: 2, name, exact: true }) })
/** The free space of the data folder's disk and of Docker's, whose sizes are 500 and 100 GB. */
const disks = (data: number, docker: number) => ({
  disks: [
    { id: 'data', size: 500 * GB, free: data * GB },
    { id: 'docker', size: 100 * GB, free: docker * GB },
  ],
})
const serverReads = (numbers: object) => writeFileSync(HOST_FILE, JSON.stringify(numbers))

test.afterAll(async ({ browser }) => {
  rmSync(HOST_FILE, { force: true })
  // what this spec was told, so that the other specs' notifications are as if it had not run
  await withSignedInPage(browser, async (page) => {
    const { items } = await query<{ items: { id: number; title: string }[] }>(page, 'inbox.list', {})
    for (const i of items) if (i.title.includes(' disk ')) await call(page, 'inbox.remove', { id: i.id })
  })
})

test('the System page shows how loaded the server is, now and over time, and how full its disks are', async ({
  page,
}) => {
  await page.goto('/system')
  const server = section(page, 'Server')
  // the first on the page, once the rest is there
  await expect(section(page, 'Disk usage')).toBeVisible()
  await expect(page.locator('main').getByRole('heading', { level: 2 }).first()).toHaveText('Server')
  await expect(server.getByText('12.5%', { exact: true })).toBeVisible({ timeout: CHANGE_TIMEOUT })
  await expect(server).toContainText('load 0.42')
  await expect(server).toContainText('6.0 GB')
  await expect(server).toContainText('of 16.0 GB')
  await expect(server.getByText('48.5 °C', { exact: true })).toBeVisible()
  await expectInfo(server.getByRole('button', { name: 'About Server' }), "The server's own numbers")

  // a chart each, on an axis up to all the server has
  await expect(server.locator('svg.recharts-surface')).toHaveCount(3)
  for (const top of ['100%', '16 GB', '100 °C']) await expect(server.getByText(top)).toBeVisible()
  const range = (name: string) => server.getByRole('radio', { name, exact: true })
  await expect(range('1h')).toBeChecked()
  const asked = page.waitForRequest((r) => r.url().includes('system.load') && r.url().includes('7d'))
  await range('7d').click()
  await asked
  await expect(range('7d')).toBeChecked()
  await expect(server.getByText('12.5%', { exact: true })).toBeVisible()

  const usage = section(page, 'Disk usage')
  await expect(usage).toContainText('Data disk320.0 GB free of 500.0 GB')
  await expect(usage).toContainText('Docker disk60.0 GB free of 100.0 GB')
  await expect(page.getByText(/nearly full/i)).toHaveCount(0)
})

test('a disk that is nearly full is an alert with what helps, and a notification, until it has room again', async ({
  page,
}) => {
  serverReads(disks(320, 4))
  await page.goto('/system')
  const alert = page.getByRole('alert').filter({ hasText: 'disk nearly full' })
  await expect(alert).toHaveCount(1, { timeout: CHANGE_TIMEOUT })
  await expect(alert).toContainText('Docker disk nearly full')
  await expect(alert.getByRole('link', { name: 'Volumes' })).toHaveCount(0)
  await expect(section(page, 'Disk usage')).toContainText('Nearly full: 4.0 GB free of 100.0 GB')

  // to the section, also a second time, when the page is at its address already
  for (let i = 0; i < 2; i++) {
    await alert.getByRole('link', { name: 'Clean up' }).click()
    const heading = page.getByRole('heading', { level: 2, name: 'Clean up' })
    await expect(heading).toBeFocused()
    await expect(heading).toBeInViewport()
    await page.getByRole('heading', { level: 1, name: 'System' }).focus()
  }

  // the data disk's points to the volumes; the server has one disk when both say the same
  serverReads(disks(6, 4))
  await expect(alert).toHaveCount(2, { timeout: CHANGE_TIMEOUT })
  await alert.filter({ hasText: 'Data disk' }).getByRole('link', { name: 'Volumes' }).click()
  await expect(page).toHaveURL(/\/volumes$/)

  await page.locator('header a[href="/notifications"]').click()
  const told = (title: string) => page.locator('main li').filter({ hasText: title })
  await expect(told('Docker disk nearly full')).toHaveCount(1)
  await expect(told('Data disk nearly full')).toHaveCount(1)
  serverReads(disks(320, 60))
  await expect(told('Docker disk has room again')).toContainText('60.0 GB of 100.0 GB is free.', {
    timeout: CHANGE_TIMEOUT,
  })
  await told('Docker disk has room again').getByRole('link').click()
  await expect(page).toHaveURL(/\/system$/)
  await expect(section(page, 'Disk usage')).toContainText('Docker disk60.0 GB free of 100.0 GB')
  await expect(alert).toHaveCount(0)
})

test('a server without a sensor has no temperature, and one with a single disk one bar', async ({ page }) => {
  const one = { size: 58.4 * GB, free: 21 * GB }
  serverReads({
    temp: null,
    disks: [
      { id: 'data', ...one },
      { id: 'docker', ...one },
    ],
  })
  await page.goto('/system')
  const usage = section(page, 'Disk usage')
  await expect(usage).toContainText('Server disk21.0 GB free of 58.4 GB', { timeout: CHANGE_TIMEOUT })
  await expect(usage).not.toContainText('Docker disk')
  const server = section(page, 'Server')
  await expect(server.getByText('12.5%', { exact: true })).toBeVisible()
  // only the title of the chart, which has the readings from before
  await expect(server.getByText('Temperature', { exact: true })).toHaveCount(1)
})
