import { expect, test } from '@playwright/test'
import { BASE_URL } from './fixtures.ts'
import { call, query, withSignedInPage } from './helpers.ts'

// Settings → Appearance: the accent colour is one setting for the whole server. A pick applies at once, survives a
// reload (the server writes it into index.html) and shows on the sign-in page of a browser that never signed in.
// The colour the spec found is put back at the end.

test.describe.configure({ mode: 'serial' })

let found: string | null = null

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    found = (await query<{ theme: string }>(page, 'auth.state')).theme
  })
})

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    if (found) await call(page, 'settings.setTheme', { color: found })
  })
})

test('the accent colour applies at once, after a reload, and on the sign-in page', async ({
  page,
  browser,
}) => {
  await page.goto('/settings')
  const colours = page.getByRole('radiogroup', { name: 'Accent colour' })
  await expect(colours.getByRole('radio')).toHaveCount(8)
  await expect(colours.getByRole('radio', { name: 'Violet' })).toBeChecked()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'violet')

  await colours.getByRole('radio', { name: 'Teal' }).click()
  await expect(colours.getByRole('radio', { name: 'Teal' })).toBeChecked()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'teal')
  await expect.poll(async () => (await query<{ theme: string }>(page, 'auth.state')).theme).toBe('teal')

  // straight from the server: index.html carries it before any script runs
  const html = await (await page.request.get('/settings')).text()
  expect(html).toContain('<html data-theme="teal"')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'teal')
  await expect(
    page.getByRole('radiogroup', { name: 'Accent colour' }).getByRole('radio', { name: 'Teal' }),
  ).toBeChecked()

  // a browser with no session and nothing cached
  const stranger = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } })
  try {
    const signIn = await stranger.newPage()
    await signIn.goto('/login')
    await expect(signIn.getByRole('button', { name: /sign in/i })).toBeVisible()
    await expect(signIn.locator('html')).toHaveAttribute('data-theme', 'teal')
  } finally {
    await stranger.close()
  }

  await page.getByRole('radiogroup', { name: 'Accent colour' }).getByRole('radio', { name: 'Violet' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'violet')
})
