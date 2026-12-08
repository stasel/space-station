import { expect, type Page, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import { call, query, withSignedInPage } from './helpers.ts'

// The Domains page's cards around the domains themselves: the email for certificate notices (the same setting as on
// the Settings page) and the panel's own address, which only shows once there is a domain to put it on. A *.localhost
// domain on Caddy's local CA, removed again; the email the spec found is put back.

test.describe.configure({ mode: 'serial' })

const DOMAIN = `cards-${RUN}.localhost`
const EMAIL = `certs-${RUN}@example.com`
/** Passes the browser's own check of an email field (no dot needed), not the server's. */
const NO_TLD = `certs-${RUN}@localhost`

type Domain = { id: string; name: string }

/** The ACME email before the spec, restored at the end. */
let found: string | null = null

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    found = (await query<{ acmeEmail: string }>(page, 'settings.get')).acmeEmail
  })
})

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    if (found !== null) await call(page, 'settings.update', { acmeEmail: found })
    for (const d of await query<Domain[]>(page, 'domains.list'))
      if (d.name === DOMAIN) await call(page, 'domains.delete', { id: d.id })
  })
})

/** The Settings page's field for the same setting has `value`. */
async function expectInSettings(page: Page, value: string): Promise<void> {
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Email for certificate notices' })).toHaveValue(value)
}

test('the email card on the Domains page sets, refuses and clears the address Settings shows', async ({
  page,
}) => {
  await page.goto('/domains')
  const card = page.getByRole('group', { name: 'Email for certificate notices' })
  const edit = card.getByRole('button', { name: 'Edit email for certificate notices' })
  const input = card.getByRole('textbox', { name: 'Email for certificate notices' })
  const save = card.getByRole('button', { name: 'Save', exact: true })
  await expect(card).toContainText(found || 'Not set')

  await edit.click()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue(found ?? '')
  await input.fill(EMAIL)
  await save.click()
  await expect(input).toBeHidden()
  await expect(card).toContainText(EMAIL)
  // the keyboard is back where it was
  await expect(edit).toBeFocused()
  await expectInSettings(page, EMAIL)

  // the server's own check, inline, with the form still open; nothing changes
  await page.getByRole('link', { name: 'Domains', exact: true }).click()
  await edit.click()
  await input.fill(NO_TLD)
  await save.click()
  await expect(card.getByRole('alert')).toHaveText('acmeEmail: Invalid email address')
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(input).toHaveAccessibleDescription(/^acmeEmail: Invalid email address\b/)
  await expect(input).toHaveValue(NO_TLD)
  await card.getByRole('button', { name: 'Cancel' }).click()
  await expect(card.getByRole('alert')).toHaveCount(0)
  await expect(card).toContainText(EMAIL)
  expect((await query<{ acmeEmail: string }>(page, 'settings.get')).acmeEmail).toBe(EMAIL)

  // cleared
  await edit.click()
  await expect(input).toHaveValue(EMAIL)
  await input.clear()
  await save.click()
  await expect(input).toBeHidden()
  await expect(card).toContainText('Not set')
  await expectInSettings(page, '')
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
