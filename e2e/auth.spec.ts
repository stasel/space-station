import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { expect, test } from '@playwright/test'
import { ADMIN, AUTH_FILE, SETUP_TOKEN } from './fixtures.ts'

// the first test creates the account the others sign in with
test.describe.configure({ mode: 'serial' })

test('the setup page creates the admin account and signs in; signing out ends the session', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page).toHaveURL(/\/setup$/)
  await expect(page.getByText('Create the admin account')).toBeVisible()
  await page.getByLabel('Setup token').fill(SETUP_TOKEN)
  await page.getByLabel('Username').fill(ADMIN.username)
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password)
  await page.getByLabel('Repeat password').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Create account' }).click()

  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()

  await page.getByRole('button', { name: ADMIN.username }).click()
  await expect(page.getByRole('menu')).toContainText(`Signed in as ${ADMIN.username}`)
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()

  // the session is gone, not just the page
  await page.goto('/projects')
  await expect(page).toHaveURL(/\/login\?redirect=/)
})

test('signing in with the right password works', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('Username').fill(ADMIN.username)
  await page.getByLabel('Password').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByRole('button', { name: ADMIN.username })).toBeVisible()

  // the other specs start with this session
  mkdirSync(dirname(AUTH_FILE), { recursive: true })
  await page.context().storageState({ path: AUTH_FILE })
})

test('a wrong password shows an error', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('Username').fill(ADMIN.username)
  await page.getByLabel('Password').fill('not-the-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText('Wrong username or password')
  await expect(page).toHaveURL(/\/login$/)
})

test('a sign-in that the browser does not keep says so', async ({ page }) => {
  // site data blocked for the address: the session key of a session over plain HTTP has nowhere to go
  await page.addInitScript({
    content: `Storage.prototype.setItem = () => { throw new DOMException('Blocked', 'SecurityError') }`,
  })
  await page.goto('/login')
  await page.getByLabel('Username').fill(ADMIN.username)
  await page.getByLabel('Password').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText(/^This browser did not keep the sign-in\. Allow cookies/)
  await expect(page).toHaveURL(/\/login$/)
})
