import { expect, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import { call, query, withSignedInPage } from './helpers.ts'

// The Domains page's cards around the domains themselves: the panel's own address, which only shows once there is
// a domain to put it on. A *.localhost domain on Caddy's local CA, removed again.

test.describe.configure({ mode: 'serial' })

const DOMAIN = `cards-${RUN}.localhost`

type Domain = { id: string; name: string }

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    for (const d of await query<Domain[]>(page, 'domains.list'))
      if (d.name === DOMAIN) await call(page, 'domains.delete', { id: d.id })
  })
})

test('neither the Domains page nor Settings asks for an email for certificates', async ({ page }) => {
  await page.goto('/domains')
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await expect(page.getByText(/certificate notices/i)).toHaveCount(0)
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  // the Server section is still there, with only the LAN IP
  await expect(page.getByRole('heading', { level: 2, name: 'Server', exact: true })).toBeVisible()
  await expect(page.getByText(/certificate notices/i)).toHaveCount(0)
})

test('Space station address section waits for a domain, and shows once a local-CA domain exists', async ({
  page,
}) => {
  await page.goto('/domains')
  expect(await query<Domain[]>(page, 'domains.list'), 'no domain is left from another spec').toEqual([])
  const section = page.getByRole('heading', { level: 2, name: 'Space station address' })
  const empty = page.getByText('No domains yet', { exact: true })

  // with no domain there is nothing to pick: the empty state says what comes first
  await expect(empty).toBeVisible()
  await expect(page.getByText(/^Add a (DNS API key first|domain, then)\b/)).toBeVisible()
  await expect(section).toHaveCount(0)
  // Settings has the section, sending you to the Domains page
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('heading', { level: 2, name: 'Space station address' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Add a domain', exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Add a domain', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()

  // made from this page's session: the live updates bring the section in, no reload
  await call(page, 'domains.create', { name: DOMAIN, certMode: 'internal', credentialId: null })
  const actions = page.getByRole('button', { name: `Actions for ${DOMAIN}`, exact: true })
  await expect(actions).toBeVisible()
  await expect(section).toBeVisible()
  await expect(empty).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Space station subdomain' })).toHaveValue('station')
  await expect(page.getByRole('combobox', { name: 'Space station domain' })).toHaveText(DOMAIN)
  await expect(page.getByRole('button', { name: `Use station.${DOMAIN}`, exact: true })).toBeEnabled()

  // removed again: the section goes with it
  await actions.click()
  await page.getByRole('menuitem', { name: 'Remove domain' }).click()
  const confirm = page.getByRole('alertdialog', { name: `Remove ${DOMAIN}?` })
  await confirm.getByRole('button', { name: 'Remove domain' }).click()
  await expect(confirm).toBeHidden()
  await expect(actions).toHaveCount(0)
  await expect(section).toHaveCount(0)
  await expect(empty).toBeVisible()
})
