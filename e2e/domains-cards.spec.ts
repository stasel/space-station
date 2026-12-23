import { expect, type Locator, type Page, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import {
  call,
  endStubs,
  expectInfo,
  failQuery,
  query,
  stubMutation,
  stubQuery,
  withSignedInPage,
} from './helpers.ts'

// The Domains page's cards around the domains themselves: the empty state, which offers only "Add domain", and a
// list that does not load; the DNS API keys section, which shows once there is a key, with its key dialog; the key
// form inside the domain dialogs, refused and (answered in the browser) saved; and Space station's own address: its
// section, there with no domain too, offers HTTPS domains only, and once set the address shows in Routes and on its
// domain's card, whose certificate settings keep it on HTTPS; Settings, the Networks page and a fresh load land on
// the section. A *.localhost domain on Caddy's local CA and a plain HTTP one, removed again. The tab never moves to
// Space station's new hostname (the e2e panel cannot serve it): it is on 127.0.0.1, not on that hostname.

test.describe.configure({ mode: 'serial' })

const DOMAIN = `cards-${RUN}.localhost`
/** A plain HTTP domain, which Space station's address may not use. */
const PLAIN = `plain-${RUN}.localhost`
const STATION_HOST = `station.${DOMAIN}`
/** Made up, and never sent anywhere: e2e/server.ts answers the providers' APIs itself, refusing every token. */
const FAKE_TOKEN = `e2e-fake-dns-token-${RUN}-not-real`

type Domain = { id: string; name: string }

/**
 * A saved DNS key, as the browser sees it. The e2e panel cannot save one: its providers refuse every token, and a
 * key would start building the proxy image with the DNS modules, which needs the internet. So the key list is
 * answered in the browser.
 */
const KEY = {
  id: `cardskey${RUN}`,
  provider: 'digitalocean',
  providerName: 'DigitalOcean',
  label: `Cards key ${RUN}`,
  lastTestAt: null,
  lastTestOk: null,
  lastTestMessage: null,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  domains: [],
}

/** The key a save answers with, as if the provider had taken the token (`stubKeySave`). */
const NEW_KEY = { ...KEY, id: `cardsnewkey${RUN}`, label: `Saved key ${RUN}` }

const addDomainButtons = (page: Page) => page.getByRole('button', { name: 'Add domain', exact: true })
const headerAddDomain = (page: Page) =>
  page.locator('header').getByRole('button', { name: 'Add domain', exact: true })
const keysSection = (page: Page) => page.getByRole('heading', { level: 2, name: 'DNS API keys' })
const addressHeading = (page: Page) => page.getByRole('heading', { level: 2, name: 'Space station address' })
/** The Domains page's Space station address section. */
const addressSection = (page: Page) => page.locator('section').filter({ has: addressHeading(page) })
const routesSection = (page: Page) =>
  page.locator('section').filter({ has: page.getByRole('heading', { level: 2, name: 'Routes' }) })
const NOT_SET = 'Not set: reachable on its port only'
/** How far the page is scrolled down (the window scrolls, so the html element's scrollTop). */
const scrollY = (page: Page) => page.locator('html').evaluate((html) => html.scrollTop)
const scrollToBottom = (page: Page) =>
  page.locator('html').evaluate((html) => {
    html.scrollTop = html.scrollHeight
  })

/**
 * Answers domains.createCredential in this page as if the provider had taken the token, adding NEW_KEY to `keys`
 * (the stubbed key list, which the next refetch shows); nothing reaches the server. Returns how many saves came.
 */
async function stubKeySave(page: Page, keys: unknown[]): Promise<() => number> {
  let saves = 0
  await page.route(/\/api\/trpc\/[^?]*domains\.createCredential/, async (route) => {
    saves++
    keys.push(NEW_KEY)
    const answer = { result: { data: { id: NEW_KEY.id, message: 'DigitalOcean took the token' } } }
    await route.fulfill({
      json: new URL(route.request().url()).searchParams.has('batch') ? [answer] : answer,
    })
  })
  return () => saves
}

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    const ours = (await query<Domain[]>(page, 'domains.list')).filter(
      (d) => d.name === DOMAIN || d.name === PLAIN,
    )
    // a domain that carries Space station's address cannot be removed: the address goes first
    const { panelRoute } = await query<{ panelRoute: { domainId: string } | null }>(page, 'settings.get')
    if (panelRoute && ours.some((d) => d.id === panelRoute.domainId))
      await call(page, 'domains.setPanelRoute', { route: null })
    for (const d of ours) await call(page, 'domains.delete', { id: d.id })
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

test('lists that do not load say why, instead of "No domains yet"', async ({ page }) => {
  await failQuery(page, 'domains.list', 'The domains did not load')
  await failQuery(page, 'domains.credentials', 'The keys did not load')
  await page.goto('/domains')
  await expect(page.getByText('The domains did not load', { exact: true })).toBeVisible()
  await expect(page.getByText('No domains yet.', { exact: true })).toHaveCount(0)
  await expect(addDomainButtons(page)).toHaveCount(0)
  // the keys may be there: their section says why it has none to show
  await expect(keysSection(page)).toBeVisible()
  await expect(page.getByText('The keys did not load', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add key', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(2)
})

test('with no domain the page offers only "Add domain"; the DNS API keys section shows once there is a key', async ({
  page,
}) => {
  await page.goto('/domains')
  expect(await query<Domain[]>(page, 'domains.list'), 'no domain is left from another spec').toEqual([])
  expect(await query<unknown[]>(page, 'domains.credentials'), 'no key is left from another spec').toEqual([])
  await expect(page.getByText('No domains yet.', { exact: true })).toBeVisible()
  // one way in: the empty state's button, not the header's, and nothing about keys
  await expect(addDomainButtons(page)).toHaveCount(1)
  await expect(headerAddDomain(page)).toHaveCount(0)
  await expect(keysSection(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: /\bkey\b/i })).toHaveCount(0)

  // a key, and still no domain: the keys section, and still the one "Add domain"
  await stubQuery(page, 'domains.credentials', [KEY])
  await page.reload()
  await expect(keysSection(page)).toBeVisible()
  await expect(page.getByRole('button', { name: `Actions for ${KEY.label}`, exact: true })).toBeVisible()
  await expect(addDomainButtons(page)).toHaveCount(1)
  await expect(headerAddDomain(page)).toHaveCount(0)

  // the section's "Add key": the key form in a dialog, which keeps the token the provider refuses
  const addKey = page.getByRole('button', { name: 'Add key', exact: true })
  await addKey.click()
  const keyDialog = page.getByRole('dialog', { name: 'Add a DNS API key' })
  await expect(keyDialog.getByRole('combobox', { name: 'Provider' })).toHaveText('DigitalOcean')
  await keyDialog.getByRole('textbox', { name: 'Label', exact: true }).fill(`dialog ${RUN}`)
  const token = keyDialog.getByLabel('API token', { exact: true })
  await expect(token).toHaveAttribute('type', 'password')
  await token.fill(FAKE_TOKEN)
  await keyDialog.getByRole('button', { name: 'Check and save', exact: true }).click()
  await expect(keyDialog.getByRole('alert')).toHaveText(
    'DigitalOcean rejected the token (401). Check it was copied completely.',
  )
  await expect(token).toHaveValue(FAKE_TOKEN)
  await keyDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(keyDialog).toBeHidden()
  // opened by a plain button: the focus goes back to it
  await expect(addKey).toBeFocused()

  // a key card's "Rename or rotate": the same form for that key, with no provider to choose
  await page.getByRole('button', { name: `Actions for ${KEY.label}`, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Rename or rotate' }).click()
  const editKey = page.getByRole('dialog', { name: `Edit ${KEY.label}` })
  await expect(editKey.getByRole('textbox', { name: 'Label', exact: true })).toHaveValue(KEY.label)
  await expect(editKey.getByRole('combobox', { name: 'Provider' })).toHaveCount(0)
  // empty keeps the current token: said behind the field's info button, and as the field's description
  const newToken = editKey.getByLabel('New token', { exact: true })
  const tokenInfo =
    'Leave it empty to keep the current token. A new one is checked with the provider before it is saved.'
  await expect(newToken).toHaveValue('')
  await expect(newToken).toHaveAccessibleDescription(tokenInfo)
  await expectInfo(editKey.getByRole('button', { name: 'About New token', exact: true }), tokenInfo)
  // a plain Save while the token is empty; a typed token is checked first, and the button says so
  await expect(editKey.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
  await newToken.fill(FAKE_TOKEN)
  await expect(editKey.getByRole('button', { name: 'Check and save', exact: true })).toBeVisible()
  await expect(editKey.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await editKey.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(editKey).toBeHidden()
  // the server's own list, past the stub: the refused key was not saved
  await endStubs(page)
  expect(await query<unknown[]>(page, 'domains.credentials')).toEqual([])
})

test('"New DNS key…" opens the key form in the Add domain dialog, and Cancel goes back to the key select', async ({
  page,
}) => {
  await stubQuery(page, 'domains.credentials', [KEY])
  await page.goto('/domains')
  await addDomainButtons(page).click()
  const dialog = page.getByRole('dialog', { name: 'Add a domain' })
  // DNS-01 is the default: its key select starts on the one key
  const keySelect = dialog.getByRole('combobox', { name: 'DNS key' })
  await expect(keySelect).toContainText(KEY.label)
  const add = dialog.getByRole('button', { name: 'Add domain', exact: true })

  // from the keyboard: the form takes the select's place, with the focus on its first field
  await keySelect.focus()
  await keySelect.press('Enter')
  await page.getByRole('option', { name: 'New DNS key…' }).press('Enter')
  const keyForm = dialog.getByRole('group', { name: 'New DNS key' })
  await expect(keyForm).toBeVisible()
  await expect(keySelect).toHaveCount(0)
  const provider = keyForm.getByRole('combobox', { name: 'Provider' })
  await expect(provider).toBeFocused()
  await expect(provider).toHaveText('DigitalOcean')
  // the Enter that picked "New DNS key…" did not open the provider select too
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await dialog.getByRole('textbox', { name: 'Domain', exact: true }).fill(DOMAIN)
  // the domain waits while a new key is open
  await expect(add).toBeDisabled()

  // the provider refuses the token: its reason shows in the form, which keeps the token
  await keyForm.getByRole('textbox', { name: 'Label', exact: true }).fill(`cards ${RUN}`)
  const token = keyForm.getByLabel('API token', { exact: true })
  await token.fill(FAKE_TOKEN)
  await keyForm.getByRole('button', { name: 'Check and save key' }).click()
  await expect(keyForm.getByRole('alert')).toHaveText(
    'DigitalOcean rejected the token (401). Check it was copied completely.',
  )
  await expect(token).toHaveValue(FAKE_TOKEN)
  await expect(dialog).toBeVisible()

  // Cancel: back to the select, with its key and the focus, and the domain can be added again
  await keyForm.getByRole('button', { name: 'Cancel new key', exact: true }).click()
  await expect(keyForm).toHaveCount(0)
  await expect(keySelect).toBeFocused()
  await expect(keySelect).toContainText(KEY.label)
  await expect(add).toBeEnabled()

  // opened again, the form starts empty
  await keySelect.click()
  await page.getByRole('option', { name: 'New DNS key…' }).click()
  await expect(keyForm.getByLabel('API token', { exact: true })).toHaveValue('')
  await expect(keyForm.getByRole('alert')).toHaveCount(0)
  // the dialog's own Cancel, which the form's does not share a name with
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  // the focus goes back to the button that opened the dialog
  await expect(addDomainButtons(page)).toBeFocused()
  // the server's own list, past the stub: the refused key was not saved
  await endStubs(page)
  expect(await query<unknown[]>(page, 'domains.credentials')).toEqual([])
})

test('a key saved in the Add domain dialog is chosen once the list has it; the focus stays where the user went', async ({
  page,
}) => {
  const keys: unknown[] = [KEY]
  // the list can be held back, as a slow refetch after the save would be
  let listHeld = Promise.resolve()
  await stubQuery(page, 'domains.credentials', async () => {
    await listHeld
    return keys
  })
  const saves = await stubKeySave(page, keys)
  await page.goto('/domains')
  await addDomainButtons(page).click()
  const dialog = page.getByRole('dialog', { name: 'Add a domain' })
  const keySelect = dialog.getByRole('combobox', { name: 'DNS key' })
  await expect(keySelect).toContainText(KEY.label)
  await keySelect.click()
  await page.getByRole('option', { name: 'New DNS key…' }).click()
  const keyForm = dialog.getByRole('group', { name: 'New DNS key' })
  await keyForm.getByRole('textbox', { name: 'Label', exact: true }).fill(NEW_KEY.label)
  const token = keyForm.getByLabel('API token', { exact: true })
  await token.fill(FAKE_TOKEN)

  let releaseList = () => {}
  listHeld = new Promise<void>((resolve) => {
    releaseList = resolve
  })
  const save = keyForm.getByRole('button', { name: 'Check and save key' })
  await save.click()
  await expect(page.getByText('DigitalOcean took the token', { exact: true })).toBeVisible()
  // saved, and the list is not back yet: the form waits, and neither its button nor Enter saves the key again
  await expect(save).toBeDisabled()
  await token.press('Enter')
  // meanwhile the user goes on to the domain
  const name = dialog.getByRole('textbox', { name: 'Domain', exact: true })
  const [first, rest] = [DOMAIN.slice(0, 6), DOMAIN.slice(6)]
  await name.fill(first)

  releaseList()
  await expect(keyForm).toHaveCount(0)
  await expect(keySelect).toContainText(NEW_KEY.label)
  // the focus stayed in the domain, which takes the rest of the name, not the select's type-ahead
  await expect(name).toBeFocused()
  await page.keyboard.type(rest)
  await expect(name).toHaveValue(DOMAIN)
  // the DNS record the domain needs stays on screen, and follows the name
  await expect(dialog).toContainText(`Then point *.${DOMAIN} at the server's LAN IP on your LAN DNS.`)
  await expect(keySelect).toContainText(NEW_KEY.label)
  await expect(dialog.getByRole('button', { name: 'Add domain', exact: true })).toBeEnabled()
  expect(saves()).toBe(1)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: `Actions for ${NEW_KEY.label}`, exact: true })).toBeVisible()
})

test('a key list that does not come back after a save says so, and the key is chosen once it loads again', async ({
  page,
}) => {
  const keys: unknown[] = [KEY]
  await stubQuery(page, 'domains.credentials', keys)
  const saves = await stubKeySave(page, keys)
  await page.goto('/domains')
  await addDomainButtons(page).click()
  const dialog = page.getByRole('dialog', { name: 'Add a domain' })
  const keySelect = dialog.getByRole('combobox', { name: 'DNS key' })
  await keySelect.click()
  await page.getByRole('option', { name: 'New DNS key…' }).click()
  const keyForm = dialog.getByRole('group', { name: 'New DNS key' })
  await keyForm.getByRole('textbox', { name: 'Label', exact: true }).fill(NEW_KEY.label)
  const token = keyForm.getByLabel('API token', { exact: true })
  await token.fill(FAKE_TOKEN)

  // saved, but the refreshed list fails: the form says so, and offers only to load the list again
  await failQuery(page, 'domains.credentials', 'The keys did not load')
  await keyForm.getByRole('button', { name: 'Check and save key' }).click()
  await expect(keyForm.getByRole('alert')).toHaveText(
    'The key was saved, but the list of keys did not load: The keys did not load',
  )
  await expect(keyForm.getByRole('button', { name: 'Check and save key' })).toHaveCount(0)
  const again = keyForm.getByRole('button', { name: 'Load the keys again' })
  await expect(again).toBeEnabled()
  // Enter in a field does not save a second copy either
  await token.press('Enter')

  await stubQuery(page, 'domains.credentials', keys)
  await again.click()
  await expect(keyForm).toHaveCount(0)
  await expect(keySelect).toContainText(NEW_KEY.label)
  // the focus went down with the form: it comes back on the select
  await expect(keySelect).toBeFocused()
  expect(saves()).toBe(1)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
})

test("with no key, the first key saved in the Add domain dialog takes the key form's place", async ({
  page,
}) => {
  const keys: unknown[] = []
  await stubQuery(page, 'domains.credentials', keys)
  const saves = await stubKeySave(page, keys)
  await page.goto('/domains')
  await expect(page.getByText('No domains yet.', { exact: true })).toBeVisible()
  await expect(keysSection(page)).toHaveCount(0)
  await addDomainButtons(page).click()
  const dialog = page.getByRole('dialog', { name: 'Add a domain' })
  const keyForm = dialog.getByRole('group', { name: 'New DNS key' })
  const keySelect = dialog.getByRole('combobox', { name: 'DNS key' })
  // nothing to go back to: no select and no Cancel in the form
  await expect(keyForm).toBeVisible()
  await expect(keySelect).toHaveCount(0)
  await expect(keyForm.getByRole('button', { name: /^Cancel/ })).toHaveCount(0)
  await keyForm.getByRole('textbox', { name: 'Label', exact: true }).fill(NEW_KEY.label)
  await keyForm.getByLabel('API token', { exact: true }).fill(FAKE_TOKEN)
  await keyForm.getByRole('button', { name: 'Check and save key' }).click()

  // the select takes the form's place, with the new key and the focus, which went down with the form
  await expect(keySelect).toContainText(NEW_KEY.label)
  await expect(keyForm).toHaveCount(0)
  await expect(keySelect).toBeFocused()
  await dialog.getByRole('textbox', { name: 'Domain', exact: true }).fill(DOMAIN)
  await expect(dialog.getByRole('button', { name: 'Add domain', exact: true })).toBeEnabled()
  expect(saves()).toBe(1)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  // the page has a key now, so its section shows
  await expect(keysSection(page)).toBeVisible()
  await endStubs(page)
  expect(await query<unknown[]>(page, 'domains.credentials'), 'nothing reached the server').toEqual([])
})

test('with no HTTPS domain, the Space station address section says what it needs and adds one; it lists HTTPS domains only', async ({
  page,
}) => {
  await page.goto('/domains')
  expect(await query<Domain[]>(page, 'domains.list'), 'no domain is left from another spec').toEqual([])
  const section = addressSection(page)
  const empty = page.getByText('No domains yet.', { exact: true })

  // with no domain the section is there all the same (this is where people find it), saying what comes first; the
  // empty state's button stays the one "Add domain", the section's is a link in its sentence
  await expect(empty).toBeVisible()
  await expect(addressHeading(page)).toBeVisible()
  await expect(section).toContainText('It needs a domain with HTTPS.')
  await expect(addDomainButtons(page)).toHaveCount(1)
  await expect(headerAddDomain(page)).toHaveCount(0)
  const addHere = section.getByRole('button', { name: 'Add a domain', exact: true })
  await expect(addHere).toBeVisible()
  await expect(section.getByRole('textbox', { name: 'Space station subdomain' })).toHaveCount(0)

  // a plain HTTP domain is no use to it: it says so, and still offers to add one
  const { id: plainId } = await call<{ id: string }>(page, 'domains.create', {
    name: PLAIN,
    certMode: 'http',
    credentialId: null,
  })
  await expect(page.getByRole('button', { name: `Actions for ${PLAIN}`, exact: true })).toBeVisible()
  await expect(section).toContainText(`It needs a domain with HTTPS, and ${PLAIN} is plain HTTP.`)
  await expect(section.getByRole('textbox', { name: 'Space station subdomain' })).toHaveCount(0)
  // nor does the server take it
  await expect(
    call(page, 'domains.setPanelRoute', { route: { domainId: plainId, subdomain: 'station' } }),
  ).rejects.toThrow(`${PLAIN} is plain HTTP, and Space station's address needs HTTPS`)

  // the section's own "Add a domain", from the keyboard: the domain dialog, without Plain HTTP, which the address
  // cannot use, and the new domain is the one chosen
  await addHere.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Add a domain' })
  await expect(dialog.getByRole('radio', { name: /^Plain HTTP/ })).toBeDisabled()
  await expect(dialog).toContainText("Space station's address needs HTTPS.")
  await dialog.getByRole('radio', { name: /^Local certificate authority/ }).click()
  await dialog.getByRole('textbox', { name: 'Domain', exact: true }).fill(DOMAIN)
  await dialog.getByRole('button', { name: 'Add domain', exact: true }).click()
  // adding checks the wildcard in DNS first, which may wait for the resolver to give up on a *.localhost name
  await expect(dialog).toBeHidden({ timeout: 60_000 })
  await expect(page.getByRole('button', { name: `Actions for ${DOMAIN}`, exact: true })).toBeVisible()
  const subdomain = section.getByRole('textbox', { name: 'Space station subdomain' })
  await expect(subdomain).toHaveValue('station')
  const select = section.getByRole('combobox', { name: 'Space station domain' })
  await expect(select).toHaveText(DOMAIN)
  const use = section.getByRole('button', { name: `Use ${STATION_HOST}`, exact: true })
  await expect(use).toBeEnabled()
  await expect(section.getByRole('button', { name: 'Add a domain', exact: true })).toHaveCount(0)
  // the link that opened the dialog went with its sentence: the focus is on Use, the next step
  await expect(use).toBeFocused()

  // the subdomain field says what it takes, @ included, and why it refuses a value
  await expect(subdomain).toHaveAccessibleDescription(
    `A subdomain such as station, or @ for ${DOMAIN} itself.`,
  )
  await subdomain.fill('my_station')
  const refused = 'One DNS label (letters, digits, dashes), or @ for the domain itself'
  await expect(subdomain).toHaveAccessibleDescription(refused)
  await expect(section.getByText(refused, { exact: true })).toBeVisible()
  await expect(section.getByRole('button', { name: `Use my_station.${DOMAIN}`, exact: true })).toBeDisabled()
  await subdomain.fill('station')
  await expect(use).toBeEnabled()
  // only the HTTPS domain to choose from; the plain one is named as left out
  await select.click()
  await expect(page.getByRole('option')).toHaveText([DOMAIN])
  await page.keyboard.press('Escape')
  await expect(section).toContainText(`Not listed: ${PLAIN}, on plain HTTP`)
  // the page has domains now: the header's "Add domain" takes over from the empty state's
  await expect(empty).toHaveCount(0)
  await expect(headerAddDomain(page)).toBeVisible()
  await expect(addDomainButtons(page)).toHaveCount(1)

  // its certificate settings: with no key, a switch to DNS-01 brings the key form, and Save waits for a key
  const actions = page.getByRole('button', { name: `Actions for ${DOMAIN}`, exact: true })
  await actions.click()
  await page.getByRole('menuitem', { name: 'Certificate settings' }).click()
  const certs = page.getByRole('dialog', { name: `Certificates for ${DOMAIN}` })
  const saveCerts = certs.getByRole('button', { name: 'Save', exact: true })
  const keyForm = certs.getByRole('group', { name: 'New DNS key' })
  await expect(keyForm).toHaveCount(0)
  await expect(saveCerts).toBeEnabled()
  // no Space station address on it yet: Plain HTTP is a choice like the others
  await expect(certs.getByRole('radio', { name: /^Plain HTTP/ })).toBeEnabled()
  const dns01 = certs.getByRole('radio', { name: /^Let's Encrypt via DNS/ })
  await dns01.click()
  await expect(keyForm).toBeVisible()
  await expect(certs.getByRole('combobox', { name: 'DNS key' })).toHaveCount(0)
  await expect(keyForm.getByRole('button', { name: /^Cancel/ })).toHaveCount(0)
  await expect(saveCerts).toBeDisabled()
  // the mode picker's arrow keys change the mode as they move: what was typed outlives a look at the next one
  const label = keyForm.getByRole('textbox', { name: 'Label', exact: true })
  await label.fill(`kept ${RUN}`)
  // (Radix checks the radio the focus moves to while the arrow key is still down, as it is for a person)
  await dns01.focus()
  await page.keyboard.down('ArrowDown')
  await expect(certs.getByRole('radio', { name: /^Local certificate authority/ })).toBeChecked()
  await page.keyboard.up('ArrowDown')
  await expect(keyForm).toHaveCount(0)
  await expect(saveCerts).toBeEnabled()
  await page.keyboard.down('ArrowUp')
  await expect(dns01).toBeChecked()
  await page.keyboard.up('ArrowUp')
  await expect(label).toHaveValue(`kept ${RUN}`)
  await certs.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(certs).toBeHidden()
})

test('a dialog opened again while its last save is still under way stays open once that is through', async ({
  page,
}) => {
  /** Saves in the dialog `open` opens, cancels it before the answer, and opens it again before it comes. */
  const reopened = async (o: {
    mutation: string
    data: unknown
    open: () => Promise<void>
    dialog: Locator
    edit: () => Promise<void>
    submit: string
    /** The toast: what was sent is saved all the same. */
    said: string
  }) => {
    let answer = () => {}
    const held = new Promise<void>((done) => {
      answer = done
    })
    await stubMutation(page, o.mutation, async () => {
      await held
      return o.data
    })
    const cancel = o.dialog.getByRole('button', { name: 'Cancel', exact: true })
    await o.open()
    await o.edit()
    await o.dialog.getByRole('button', { name: o.submit, exact: true }).click()
    await cancel.click()
    await expect(o.dialog).toBeHidden()
    await o.open()
    await expect(o.dialog).toBeVisible()
    answer()
    await expect(page.getByText(o.said, { exact: true })).toBeVisible()
    await cancel.click()
    await expect(o.dialog).toBeHidden()
  }

  await page.goto('/domains')
  const certs = page.getByRole('dialog', { name: `Certificates for ${DOMAIN}` })
  await reopened({
    mutation: 'domains.update',
    data: { ok: true },
    open: async () => {
      await page.getByRole('button', { name: `Actions for ${DOMAIN}`, exact: true }).click()
      await page.getByRole('menuitem', { name: 'Certificate settings' }).click()
    },
    dialog: certs,
    edit: () => certs.getByRole('radio', { name: /^Plain HTTP/ }).click(),
    submit: 'Save',
    said: 'Saved',
  })

  await stubQuery(page, 'domains.credentials', [KEY])
  await page.reload()
  const key = page.getByRole('dialog', { name: 'Add a DNS API key' })
  await reopened({
    mutation: 'domains.createCredential',
    data: { id: NEW_KEY.id, message: 'DigitalOcean took the token' },
    open: () => page.getByRole('button', { name: 'Add key', exact: true }).click(),
    dialog: key,
    edit: async () => {
      await key.getByRole('textbox', { name: 'Label', exact: true }).fill(NEW_KEY.label)
      await key.getByLabel('API token', { exact: true }).fill(FAKE_TOKEN)
    },
    submit: 'Check and save',
    said: 'DigitalOcean took the token',
  })

  await page.goto('/networks')
  const network = page.getByRole('dialog', { name: 'New shared network' })
  const name = network.getByLabel('Name', { exact: true })
  await reopened({
    mutation: 'networks.create',
    data: { id: `cardsnet${RUN}`, warnings: [] },
    open: async () => {
      await page.getByRole('button', { name: 'New network' }).first().click()
      // each opening starts empty
      await expect(name).toHaveValue('')
    },
    dialog: network,
    edit: () => name.fill(`cards-${RUN}`),
    submit: 'Create network',
    said: 'Network created',
  })
})

test("Use sets Space station's address: Routes and the domain card show it, and its domain stays on HTTPS", async ({
  page,
}) => {
  await page.goto('/domains')
  const section = addressSection(page)
  await section.getByRole('button', { name: `Use ${STATION_HOST}`, exact: true }).click()
  await expect(page.getByText(`Space station answers on ${STATION_HOST}`, { exact: true })).toBeVisible()
  // this tab is not on that hostname, so it stays where it is
  await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:\d+\/domains$/)
  const url = new RegExp(`^https://${STATION_HOST.replaceAll('.', '\\.')}(:\\d+)?$`)
  await expect(section.getByRole('link', { name: url })).toBeVisible()
  // unchanged, nothing to use; it keeps the focus all the same, so the next Tab goes on from the section
  await expect(section.getByRole('button', { name: `Use ${STATION_HOST}`, exact: true })).toBeDisabled()
  await expect(section.getByRole('button', { name: `Use ${STATION_HOST}`, exact: true })).toBeFocused()

  // Routes has it, first, as Space station's; the domain card names it too
  const row = routesSection(page).getByRole('listitem').first()
  await expect(row.getByRole('link', { name: STATION_HOST, exact: true })).toBeVisible()
  await expect(row.getByRole('link', { name: 'Space station', exact: true })).toBeVisible()
  await expect(page.getByText(`Space station at ${STATION_HOST}`)).toBeVisible()

  // its domain cannot go plain HTTP: the option says why, and the server refuses it too
  await page.getByRole('button', { name: `Actions for ${DOMAIN}`, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Certificate settings' }).click()
  const certs = page.getByRole('dialog', { name: `Certificates for ${DOMAIN}` })
  await expect(certs.getByRole('radio', { name: /^Plain HTTP/ })).toBeDisabled()
  await expect(
    certs.getByText(`Space station's own address, ${STATION_HOST}, is on this domain and needs HTTPS.`, {
      exact: false,
    }),
  ).toBeVisible()
  await certs.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(certs).toBeHidden()
  const domain = (await query<Domain[]>(page, 'domains.list')).find((d) => d.name === DOMAIN)
  await expect(
    call(page, 'domains.update', { id: domain?.id, certMode: 'http', credentialId: null }),
  ).rejects.toThrow(`Space station's own address, ${STATION_HOST}, is on this domain and needs HTTPS`)

  // the route's "Space station" goes to the section, and the focus with it
  await page.setViewportSize({ width: 1280, height: 360 })
  const toSection = row.getByRole('link', { name: 'Space station', exact: true })
  await toSection.click()
  await expect(page).toHaveURL(/\/domains#space-station-address$/)
  await expect(addressHeading(page)).toBeInViewport()
  await expect(addressHeading(page)).toBeFocused()
  // again from that same URL, which the router leaves alone: the link shows the section all the same
  await scrollToBottom(page)
  await expect(addressHeading(page)).not.toBeInViewport()
  await toSection.click()
  await expect(addressHeading(page)).toBeInViewport()
  await expect(addressHeading(page)).toBeFocused()
})

test('Settings, the Networks page and a fresh load land on the section at /domains#space-station-address', async ({
  page,
}) => {
  // short, so the section is below the fold until something scrolls to it
  await page.setViewportSize({ width: 1280, height: 360 })
  const url = new RegExp(`^https://${STATION_HOST.replaceAll('.', '\\.')}(:\\d+)?$`)

  // Settings shows the address, and links to where it is set
  await page.goto('/settings')
  const settings = page.locator('section').filter({ has: addressHeading(page) })
  await expect(settings.getByRole('link', { name: url })).toBeVisible()
  await settings.getByRole('link', { name: 'Set it on the Domains page', exact: true }).click()
  await expect(page).toHaveURL(/\/domains#space-station-address$/)
  await expect(page.getByRole('combobox', { name: 'Space station domain' })).toBeVisible()
  await expect(addressHeading(page)).toBeInViewport()
  // the focus lands there too, so the next Tab goes on from the section
  await expect(addressHeading(page)).toBeFocused()

  // Back to it from another page keeps the scroll the router restored, and the focus where it was, rather than show
  // the section again
  await scrollToBottom(page)
  const scrolled = await scrollY(page)
  expect(scrolled).toBeGreaterThan(0)
  await expect(addressHeading(page)).not.toBeInViewport()
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(/\/domains#space-station-address$/)
  await expect(page.getByRole('combobox', { name: 'Space station domain' })).toBeVisible()
  await expect.poll(() => scrollY(page)).toBe(scrolled)
  await expect(addressHeading(page)).not.toBeInViewport()
  await expect(addressHeading(page)).not.toBeFocused()

  // the Networks page's pointer: the same, and no network
  await page.goto('/networks')
  const pointer = page.getByRole('complementary', { name: "Space station's own address" })
  await expect(pointer.getByRole('link', { name: url })).toBeVisible()
  await pointer.getByRole('link', { name: 'Set it on the Domains page', exact: true }).click()
  await expect(page).toHaveURL(/\/domains#space-station-address$/)
  await expect(page.getByRole('combobox', { name: 'Space station domain' })).toBeVisible()
  await expect(addressHeading(page)).toBeInViewport()
  await expect(addressHeading(page)).toBeFocused()

  // a fresh load: the page shows its spinner first, then scrolls once the section is there
  await page.goto('/projects')
  await page.goto('/domains#space-station-address')
  await expect(page.getByRole('combobox', { name: 'Space station domain' })).toBeVisible()
  await expect(addressHeading(page)).toBeInViewport()
  await expect(addressHeading(page)).toBeFocused()

  // removed: Routes and the card drop it, and Settings and the pointer say it is not set
  const section = addressSection(page)
  await section.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(page.getByText('Space station address removed', { exact: true })).toBeVisible()
  await expect(section).toContainText('http://<server-ip>:')
  // Remove went with the address, and the focus moved on to Use rather than to the top of the page
  await expect(section.getByRole('button', { name: /^Use / })).toBeFocused()
  await expect(page.getByText(`Space station at ${STATION_HOST}`)).toHaveCount(0)
  await expect(routesSection(page)).toHaveCount(0)
  await page.goto('/settings')
  await expect(page.locator('section').filter({ has: addressHeading(page) })).toContainText(NOT_SET)
  await page.goto('/networks')
  await expect(page.getByRole('complementary', { name: "Space station's own address" })).toContainText(
    NOT_SET,
  )
})

test('an address on the bare name of a subdomain domain is another route than the same hostname on its parent', async ({
  page,
}) => {
  // The browser is told of a domain lan.DOMAIN that carries the address: the real settings and domains, plus that one.
  await page.goto('/domains')
  const real = await query<(Domain & { panel: string | null })[]>(page, 'domains.list')
  const settingsNow = await query<Record<string, unknown>>(page, 'settings.get')
  const section = addressSection(page)

  // An address on the bare name of a domain that is itself a subdomain of another (lan.DOMAIN as @ of lan.DOMAIN):
  // the same hostname as lan of DOMAIN, but another route, on DOMAIN's wildcard certificate. Use takes it.
  const https = real.find((d) => d.name === DOMAIN)
  if (!https) throw new Error(`${DOMAIN} is missing`)
  const lan = { ...https, id: `cardslan${RUN}`, name: `lan.${DOMAIN}`, panel: `lan.${DOMAIN}`, routes: [] }
  await stubQuery(page, 'settings.get', { ...settingsNow, panelRoute: { domainId: lan.id, subdomain: '@' } })
  await stubQuery(page, 'domains.list', [...real, lan])
  await page.goto('/domains')
  const select = section.getByRole('combobox', { name: 'Space station domain' })
  await expect(select).toHaveText(lan.name)
  await expect(section.getByRole('textbox', { name: 'Space station subdomain' })).toHaveValue('@')
  // unchanged, nothing to use
  await expect(section.getByRole('button', { name: `Use ${lan.name}`, exact: true })).toBeDisabled()
  await select.click()
  await page.getByRole('option', { name: DOMAIN, exact: true }).click()
  await section.getByRole('textbox', { name: 'Space station subdomain' }).fill('lan')
  await expect(section.getByRole('button', { name: `Use ${lan.name}`, exact: true })).toBeEnabled()
  await endStubs(page)
})

test('under the address row, what may keep a new address from loading: the certificate, the bare name, the DNS check', async ({
  page,
}) => {
  // The browser is told that DOMAIN's certificate is still pending, that its last DNS check failed, and that the
  // address is station.DOMAIN (the test above removed it); nothing is used.
  await page.goto('/domains')
  const real = await query<(Domain & { panel: string | null })[]>(page, 'domains.list')
  const settingsNow = await query<Record<string, unknown>>(page, 'settings.get')
  const https = real.find((d) => d.name === DOMAIN)
  if (!https) throw new Error(`${DOMAIN} is missing`)
  await stubQuery(page, 'settings.get', {
    ...settingsNow,
    panelRoute: { domainId: https.id, subdomain: 'station' },
  })
  const pending = {
    ...https,
    certStatus: 'pending',
    certError: 'the CA is busy',
    dnsCheckOk: false,
    dnsCheckMessage: `${DOMAIN} has no A record`,
  }
  await stubQuery(
    page,
    'domains.list',
    real.map((d) => (d.id === https.id ? pending : d)),
  )
  await page.goto('/domains')
  const section = addressSection(page)
  const sub = section.getByRole('textbox', { name: 'Space station subdomain' })
  await expect(sub).toHaveValue('station')
  const cert = section.getByText(
    `The certificate for ${DOMAIN} is not issued yet (the CA is busy), so the new address may not load.`,
    { exact: true },
  )
  const bare = section.getByText(`${DOMAIN} needs a certificate of its own, separate from *.${DOMAIN}.`)
  const dns = section.getByText(`The last DNS check of ${DOMAIN} failed: ${DOMAIN} has no A record`, {
    exact: true,
  })
  // the address as it is: nothing to say about a change
  for (const line of [cert, bare, dns]) await expect(line).toHaveCount(0)

  // another subdomain on it: the certificate and the DNS check, under the row, before Use
  await sub.fill('other')
  const use = section.getByRole('button', { name: `Use other.${DOMAIN}`, exact: true })
  await expect(use).toBeEnabled()
  await expect(cert).toBeVisible()
  await expect(dns).toBeVisible()
  await expect(bare).toHaveCount(0)
  for (const line of [cert, dns]) {
    const below = await line.boundingBox()
    const row = await use.boundingBox()
    expect(below && row && below.y > row.y + row.height - 1).toBe(true)
  }

  // the bare name needs a certificate of its own, and DNS for the name itself
  await sub.fill('@')
  await expect(section.getByRole('button', { name: `Use ${DOMAIN}`, exact: true })).toBeEnabled()
  await expect(bare).toBeVisible()
  await expect(bare).toContainText(`Your LAN DNS must also answer for ${DOMAIN} itself`)
  await expect(cert).toBeVisible()
  await expect(dns).toBeVisible()

  // back to the address as it is: the lines go
  await sub.fill('station')
  for (const line of [cert, bare, dns]) await expect(line).toHaveCount(0)
  await endStubs(page)
})

test('with its domains removed, the page is back to one "Add domain", and the section to what it needs', async ({
  page,
}) => {
  await page.goto('/domains')
  for (const name of [DOMAIN, PLAIN]) {
    const actions = page.getByRole('button', { name: `Actions for ${name}`, exact: true })
    await actions.click()
    await page.getByRole('menuitem', { name: 'Remove domain' }).click()
    const confirm = page.getByRole('alertdialog', { name: `Remove ${name}?` })
    await confirm.getByRole('button', { name: 'Remove domain' }).click()
    await expect(confirm).toBeHidden()
    await expect(actions).toHaveCount(0)
  }
  await expect(page.getByText('No domains yet.', { exact: true })).toBeVisible()
  await expect(headerAddDomain(page)).toHaveCount(0)
  await expect(addDomainButtons(page)).toHaveCount(1)
  await expect(addressSection(page)).toContainText('It needs a domain with HTTPS.')
})
