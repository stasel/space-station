import { expect, type Locator, type Page, test } from '@playwright/test'
import { PULL_TIMEOUT } from './fixtures.ts'
import { call, lanIpBanner, query, withSignedInPage } from './helpers.ts'

// The prompt for the server LAN IP: on a fresh install nothing sets it, so host ports and the proxy listen on every
// interface, and every signed-in page asks for it. The setup page lands on Projects, where it shows. The spec saves
// 127.0.0.1 (where the e2e panel can publish ports) and puts back the value it found.

test.describe.configure({ mode: 'serial' })

type SettingsView = { serverLanIp: string }

/** The server LAN IP before the spec, restored at the end. */
let found: string | null = null

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    found = (await query<SettingsView>(page, 'settings.get')).serverLanIp
    // as on a fresh install, whatever an earlier spec did
    if (found !== '') await call(page, 'settings.update', { serverLanIp: '' })
  })
})

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    if (found !== null) await call(page, 'settings.update', { serverLanIp: found })
  })
})

/** Opens a page from the sidebar, as a click does: the layout, and with it the banner, stays mounted. */
async function navigateTo(page: Page, label: string): Promise<void> {
  await page.getByRole('link', { name: label, exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: label })).toBeVisible()
}

/** Nothing sticks out sideways, and the prompt's controls are on screen. */
async function expectFits(page: Page, banner: Locator): Promise<void> {
  const width = page.viewportSize()?.width ?? 0
  expect(await page.locator('html').evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(width)
  await expect(banner.getByRole('textbox', { name: 'Server LAN IP' })).toBeInViewport({ ratio: 1 })
  for (const name of ['Detect', 'Save', 'Later'])
    await expect(banner.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
}

test('a fresh install asks for the server LAN IP above every page; Later hides it until the next load', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  // where the setup page lands
  await page.goto('/projects')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  const banner = lanIpBanner(page)
  await expect(banner).toBeVisible()
  await expect(banner).toHaveAccessibleDescription(/open on every network interface of the server, past ufw/)
  await expect(banner.getByRole('textbox', { name: 'Server LAN IP' })).toHaveValue('')
  // nothing to save yet
  await expect(banner.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await expectFits(page, banner)

  await navigateTo(page, 'Volumes')
  await expect(banner).toBeVisible()

  // Later: gone for this visit, with the keyboard focus on the page rather than lost
  await banner.getByRole('button', { name: 'Later', exact: true }).click()
  await expect(banner).toBeHidden()
  await expect(page.getByRole('main')).toBeFocused()
  await navigateTo(page, 'Domains')
  await expect(banner).toBeHidden()

  // the value is still empty: back on the next load
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await expect(banner).toBeVisible()
  expect((await query<SettingsView>(page, 'settings.get')).serverLanIp).toBe('')

  // a narrow window: the controls wrap onto lines of their own
  await page.setViewportSize({ width: 390, height: 844 })
  await expectFits(page, banner)
})

test('Detect fills in an address to confirm; a typed one is checked, saved, and the prompt goes away', async ({
  page,
}) => {
  await page.goto('/system')
  const banner = lanIpBanner(page)
  const input = banner.getByRole('textbox', { name: 'Server LAN IP' })
  const save = banner.getByRole('button', { name: 'Save', exact: true })
  await expect(input).toHaveValue('')

  // checked before anything is sent; the reason is the field's description, in a live region
  await input.fill('192.168.1')
  await save.click()
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(input).toHaveAccessibleDescription('Enter an IPv4 or IPv6 address, like 192.168.1.10.')
  await input.fill('0.0.0.0')
  await expect(input).not.toHaveAttribute('aria-invalid')
  await save.click()
  await expect(input).toHaveAccessibleDescription(/^0\.0\.0\.0 means every interface\./)

  // a detection that fails (as with Docker not connected) says why; the address typed is not what is wrong
  const detectLanIp = /\/api\/trpc\/settings\.detectLanIp\b/
  await page.route(detectLanIp, (route) =>
    route.fulfill({
      status: 500,
      json: [
        {
          error: {
            message: 'Docker is not connected',
            code: -32603,
            data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500, path: 'settings.detectLanIp' },
          },
        },
      ],
    }),
  )
  await banner.getByRole('button', { name: 'Detect', exact: true }).click()
  await expect(input).toHaveAccessibleDescription('Docker is not connected')
  await expect(input).not.toHaveAttribute('aria-invalid')
  await expect(input).toHaveValue('0.0.0.0')
  await page.unroute(detectLanIp)

  // Detect asks the host (a throwaway busybox in its network), and only fills in the field
  await banner.getByRole('button', { name: 'Detect', exact: true }).click()
  await expect(input).toHaveAccessibleDescription(/^Detected \S+\. Check that your LAN reaches the server/, {
    timeout: PULL_TIMEOUT,
  })
  const detected = await input.inputValue()
  expect(detected).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/)
  expect(detected).not.toBe('0.0.0.0')
  await expect(input).toHaveAccessibleDescription(
    `Detected ${detected}. Check that your LAN reaches the server on it, then save.`,
  )
  await expect(input).not.toHaveAttribute('aria-invalid')
  expect((await query<SettingsView>(page, 'settings.get')).serverLanIp).toBe('')

  // the server refuses an address the host does not have (a documentation one): its reason, in the same place
  await input.fill('192.0.2.50')
  await save.click()
  await expect(input).toHaveAccessibleDescription(/^Ports cannot be published on 192\.0\.2\.50\b/, {
    timeout: PULL_TIMEOUT,
  })
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(banner).toBeVisible()
  expect((await query<SettingsView>(page, 'settings.get')).serverLanIp).toBe('')

  // on Docker Desktop that is the VM's address: the e2e panel publishes on the loopback instead
  await input.fill('127.0.0.1')
  await save.click()
  await expect(banner).toBeHidden()
  await expect(page.getByText('Server LAN IP set to 127.0.0.1')).toBeVisible()
  await expect(page.getByRole('main')).toBeFocused()

  await navigateTo(page, 'Settings')
  await expect(page.getByRole('textbox', { name: 'Server LAN IP' })).toHaveValue('127.0.0.1')
  await page.reload()
  await expect(page.getByRole('textbox', { name: 'Server LAN IP' })).toHaveValue('127.0.0.1')
  await expect(banner).toHaveCount(0)
})
