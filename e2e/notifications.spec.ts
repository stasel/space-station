import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, type Page, test } from '@playwright/test'
import { DEPLOY_TIMEOUT, RUN } from './fixtures.ts'
import { call, query, toast, withSignedInPage } from './helpers.ts'

// Settings → Notifications, end to end: a webhook channel whose server is a listener in this spec. Nothing is sent to
// any other host. And the notification center: the bell in the top bar and the Notifications page.

const PROJECT = { name: `Notify ${RUN}`, slug: `notify-${RUN}` } as const
const CHANNEL = `Hook ${RUN}`
const SECRET = 'e2e-webhook-secret'

interface Received {
  path: string
  headers: IncomingHttpHeaders
  body: Record<string, unknown>
}
const received: Received[] = []
/** What the listener answers. */
let status = 200
let listener: Server
let host = ''
const made = { project: '', service: '' }
/** The server LAN IP the instance had, which a message's link needs; null until this spec changed it. */
let lanIp: string | null = null

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  listener = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk) => {
      text += chunk
    })
    req.on('end', () => {
      received.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(text) })
      res.writeHead(status).end(status === 200 ? 'thanks' : 'not today')
    })
  })
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done))
  host = `127.0.0.1:${(listener.address() as AddressInfo).port}`
})

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    if (lanIp !== null) await call(page, 'settings.update', { serverLanIp: lanIp })
    // a test that failed may leave the channel, which would tell this listener of the other specs' deploys
    for (const c of await query<{ id: string; name: string }[]>(page, 'notifications.list'))
      if (c.name.startsWith(CHANNEL)) await call(page, 'notifications.delete', { id: c.id })
    if (made.project)
      await expect(async () => {
        await call(page, 'projects.delete', { id: made.project, deleteServices: true, confirm: PROJECT.slug })
      }).toPass({ timeout: DEPLOY_TIMEOUT })
  })
  await new Promise((done) => listener.close(done))
})

const section = (page: Page) => page.getByRole('region', { name: 'Notifications', exact: true })

async function openSection(page: Page) {
  await page.goto('/settings#notifications')
  await expect(section(page).getByRole('heading', { name: 'Notifications' })).toBeFocused()
  return section(page)
}
const row = (page: Page, name = CHANNEL) => section(page).getByRole('listitem').filter({ hasText: name })

async function menu(page: Page, item: string, name = CHANNEL) {
  await row(page, name)
    .getByRole('button', { name: `Actions for ${name}` })
    .click()
  await page.getByRole('menuitem', { name: item }).click()
}

test('the command palette finds the section by what it sends to', async ({ page }) => {
  await page.goto('/projects')
  // the page listens to the key once it is drawn, which is after it has loaded
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByRole('combobox').fill('ntfy')
  await expect(page.getByRole('option')).toHaveText(['Notification channels'])
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/settings#notifications$/)
  await expect(section(page).getByRole('heading', { name: 'Notifications' })).toBeFocused()
})

test('a webhook channel: Send test arrives before it is saved, and its secret never comes back', async ({
  page,
}) => {
  const list = await openSection(page)
  await expect(list).toContainText('No channels yet.')
  await list.getByRole('button', { name: 'Add channel' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add channel' })
  await dialog.getByRole('combobox', { name: 'Type' }).click()
  await page.getByRole('option', { name: 'Webhook' }).click()

  // nothing is sent while a field is wrong, which the button then says
  await dialog.getByRole('button', { name: 'Send test' }).click()
  await expect(dialog.getByLabel('URL', { exact: true })).toHaveAccessibleDescription(
    /Use an http:\/\/ or https:\/\/ address/,
  )
  expect(received).toEqual([])

  await dialog.getByLabel('Name', { exact: true }).fill(CHANNEL)
  await dialog.getByLabel('URL', { exact: true }).fill(`http://${host}/hook?from=e2e`)
  await dialog.getByLabel('Header (optional)', { exact: true }).fill('X-Webhook-Secret')
  await dialog.getByLabel('Header value', { exact: true }).fill(SECRET)
  await dialog.getByRole('button', { name: 'Send test' }).click()
  // the button's spinner is a status too
  await expect(dialog.getByRole('status').filter({ hasText: host })).toHaveText(`${host} accepted it (200)`)
  expect(received).toHaveLength(1)
  expect(received[0]).toMatchObject({ path: '/hook?from=e2e', headers: { 'x-webhook-secret': SECRET } })
  expect(Object.keys(received[0]?.body ?? {}).sort()).toEqual(
    ['at', 'event', 'instance', 'message', 'project', 'service', 'severity', 'title', 'url'].sort(),
  )
  expect(received[0]?.body).toMatchObject({ event: 'test', project: null, service: null })

  await dialog.getByRole('checkbox', { name: 'Updates are available' }).uncheck()
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(toast(page, `${CHANNEL} added`)).toBeVisible()
  await expect(row(page)).toContainText('Webhook')
  await expect(row(page)).toContainText(host)
  await expect(row(page)).toContainText('Nothing sent yet')

  expect(JSON.stringify(await query(page, 'notifications.list'))).not.toContain(SECRET)
  await page.reload()
  await menu(page, 'Edit')
  const edit = page.getByRole('dialog', { name: `Edit ${CHANNEL}` })
  await expect(edit.getByRole('checkbox', { name: 'Updates are available' })).not.toBeChecked()
  await expect(edit.getByRole('checkbox', { name: 'A deploy failed' })).toBeChecked()
  // the value is only shown as set; Replace opens its field, and Cancel keeps the stored one
  await expect(edit.getByLabel('Header value', { exact: true })).toHaveCount(0)
  await edit.getByRole('button', { name: 'Replace header value' }).click()
  await expect(edit.getByLabel('Header value', { exact: true })).toBeFocused()
  // a header name typed anew keeps the focus: the rest of it must not end up in the value's field
  const header = edit.getByLabel('Header (optional)', { exact: true })
  await header.fill('')
  await header.pressSequentially('X-New')
  await expect(header).toHaveValue('X-New')
  await expect(edit.getByLabel('Header value', { exact: true })).toHaveValue('')
  await header.fill('X-Webhook-Secret')
  await edit.getByRole('button', { name: 'Keep the current header value' }).click()
  await expect(edit.getByRole('button', { name: 'Replace header value' })).toBeFocused()
  // another server would be sent the stored value: it is asked for again
  await edit.getByLabel('URL', { exact: true }).fill('http://127.0.0.1:1/hook')
  await expect(edit.getByLabel('Header value', { exact: true })).toHaveAccessibleDescription(
    new RegExp(`only sent to http://${host}`),
  )
  await page.keyboard.press('Escape')
  await expect(edit).toBeHidden()
})

test('a deploy that fails sends "Deploy failed", with a link to the service', async ({ page }) => {
  await page.goto('/projects')
  const before = (await query<{ serverLanIp: string }>(page, 'settings.get')).serverLanIp
  await call(page, 'settings.update', { serverLanIp: '127.0.0.1' })
  lanIp = before
  made.project = (await call<{ id: string }>(page, 'projects.create', PROJECT)).id
  const { id } = await call<{ id: string }>(page, 'services.create', {
    projectId: made.project,
    name: 'broken',
    source: { type: 'image', image: 'busybox:1.37' },
  })
  made.service = id
  await call(page, 'services.update', {
    id,
    change: { section: 'deploy', value: { command: ['sh', '-c', 'exit 3'], restartPolicy: 'no' } },
  })
  received.length = 0
  await call(page, 'changes.deploy', { projectId: made.project })
  await expect
    .poll(() => received.map((r) => r.body.event), { timeout: DEPLOY_TIMEOUT })
    .toContain('deploy.failed')
  const got = received.find((r) => r.body.event === 'deploy.failed')
  expect(got?.headers['x-webhook-secret']).toBe(SECRET)
  expect(got?.body).toMatchObject({
    severity: 'error',
    title: `Deploy failed: ${PROJECT.slug}/broken`,
    message: expect.stringContaining('Deployment #1 failed.'),
    project: PROJECT.slug,
    service: 'broken',
    url: expect.stringMatching(
      new RegExp(`^http://127\\.0\\.0\\.1:\\d+/projects/${PROJECT.slug}\\?service=broken&deployment=`),
    ),
  })
  await openSection(page)
  await expect(row(page)).toContainText('Last sent')

  // its page says so too, and offers no rollback: there is nothing to go back to
  await page.goto(`/projects/${PROJECT.slug}?service=broken`)
  const sheet = page.getByRole('dialog', { name: /^broken\b/ })
  const banner = sheet.getByRole('alert').filter({ hasText: 'Deployment #1 failed' })
  await expect(banner).toContainText('Its settings stay current. Fix them and deploy again.')
  await expect(banner).not.toContainText(/still running|roll back/)
  // a staged fix is what to deploy
  await call(page, 'services.update', {
    id,
    change: { section: 'deploy', value: { command: ['sh', '-c', 'exit 4'], restartPolicy: 'no' } },
  })
  await expect(sheet.getByRole('alert').getByRole('button', { name: 'Review & deploy' })).toBeVisible()
  await expect(banner).toHaveCount(0)
  await call(page, 'services.discard', { id })
  await banner.getByRole('button', { name: 'View logs' }).click()
  await expect(sheet.getByRole('tab', { name: 'Deployments', selected: true })).toBeVisible()
  await expect(page).toHaveURL(/[?&]deployment=/)
})

// by its address: on its own page the breadcrumb is a link of the same name
const bell = (page: Page) => page.locator('header a[href="/notifications"]')
const FAILED = `Deploy failed: ${PROJECT.slug}/broken`

test('the bell counts what was not seen, in red for a problem, and its page lists it, links to it and cleans up', async ({
  page,
}) => {
  await page.goto('/projects')
  await expect(bell(page)).toHaveAccessibleName(/^Notifications, \d+ unread, \d+ problems?$/)
  await expect(bell(page).locator('[data-tone]')).toHaveAttribute('data-tone', 'problem')
  await bell(page).click()
  await expect(page).toHaveURL(/\/notifications$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible()
  const failed = page.getByRole('main').getByRole('listitem').filter({ hasText: FAILED })
  await expect(failed).toHaveCount(1)
  await expect(failed).toContainText('Deployment #1 failed.')
  // seen now: the bell has no badge, while the page still says which were new
  await expect(bell(page)).toHaveAccessibleName('Notifications')
  await expect(failed).toContainText('New: ')

  // one that comes in while the page is open shows by itself, and counts as seen
  await call(page, 'services.redeploy', { id: made.service })
  await expect(failed).toHaveCount(2, { timeout: DEPLOY_TIMEOUT })
  await expect(failed.first()).toContainText('Deployment #2 (redeploy) failed.')
  await expect(bell(page)).toHaveAccessibleName('Notifications')

  await failed.first().getByRole('link', { name: FAILED }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}\\?service=broken&deployment=`))
  await expect(page.getByRole('dialog')).toContainText('broken')
  await page.goBack()
  // seen on an earlier visit
  await expect(failed).toHaveCount(2)
  await expect(failed.first()).not.toContainText('New: ')

  const remove = page.getByRole('main').getByRole('button', { name: `Remove ${FAILED}` })
  const button = await remove.first().boundingBox()
  if (!button) throw new Error('no button to remove a notification')
  await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2)
  await page.mouse.down()
  await page.mouse.up()
  await expect(failed).toHaveCount(1)
  await expect(failed).toContainText('Deployment #1 failed.')
  await expect(remove).toBeFocused()
  // the second click of a double click lands on the next one's button, which has taken the place: it stays
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })

  // Clear all removes what was there when its dialog opened, not what comes in behind it
  await page.getByRole('button', { name: 'Clear all' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Clear all notifications?' })
  await expect(confirm).toBeVisible()
  await call(page, 'services.redeploy', { id: made.service })
  // the dialog hides the page from the accessibility tree, so not by role
  await expect(page.locator('main li').filter({ hasText: FAILED })).toHaveCount(2, {
    timeout: DEPLOY_TIMEOUT,
  })
  await confirm.getByRole('button', { name: 'Clear all' }).click()
  await expect(confirm).toBeHidden()
  await expect(failed).toHaveCount(1)
  await expect(failed).toContainText('Deployment #3 (redeploy) failed.')

  await page.getByRole('button', { name: 'Clear all' }).click()
  await confirm.getByRole('button', { name: 'Clear all' }).click()
  await expect(confirm).toBeHidden()
  await expect(page.getByText('No notifications.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Clear all' })).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeFocused()
})

test('a password in a failed deploy stays off the phone, and is hidden on its page once its variable is secret', async ({
  page,
}) => {
  // not encoded, so its address cannot be read: what a program then prints has it in full
  const PASSWORD = 'hun/ter#2'
  const target = { kind: 'service', serviceId: made.service }
  await page.goto('/projects')
  await call(page, 'variables.upsert', {
    target,
    key: 'DATABASE_URL',
    value: `postgres://app:${PASSWORD}@db/shop`,
  })
  await call(page, 'services.update', {
    id: made.service,
    change: {
      section: 'deploy',
      value: {
        command: ['sleep', '300'],
        stopTimeoutSeconds: 1,
        healthTimeoutSeconds: 10,
        healthcheck: {
          type: 'command',
          command: ['sh', '-c', 'echo "no answer from $DATABASE_URL"; exit 1'],
          intervalSeconds: 1,
        },
      },
    },
  })
  received.length = 0
  await call(page, 'changes.deploy', { projectId: made.project })
  await expect
    .poll(() => received.map((r) => r.body.event), { timeout: DEPLOY_TIMEOUT })
    .toContain('deploy.failed')
  const { body } = received.find((r) => r.body.event === 'deploy.failed') as Received
  expect(body.message).toContain('no answer from postgres://app:••••••@db/shop')
  expect(JSON.stringify(received.map((r) => r.body))).not.toContain(PASSWORD)

  // no secret yet: its owner can read it on its page, in the error and in the log below it
  const { pathname, search } = new URL(String(body.url))
  await page.goto(`${pathname}${search}`)
  const sheet = page.getByRole('dialog', { name: /^broken\b/ })
  const error = sheet.getByRole('alert').filter({ hasText: 'Deployment failed' })
  const log = sheet.getByRole('tabpanel', { name: 'Deploy log' })
  await expect(error).toContainText(PASSWORD)
  await expect(log).toContainText(`Deployment failed: Not healthy after 10s`)
  await expect(log).toContainText(PASSWORD)

  // marked secret, and changed, in an edit that is only staged
  await call(page, 'variables.upsert', { target, key: 'DATABASE_URL', value: 'postgres://db', secret: true })
  await page.reload()
  await expect(error).toContainText('no answer from ••••••')
  await expect(error).not.toContainText(PASSWORD)
  await expect(log).toContainText('no answer from ••••••')
  await expect(log).not.toContainText(PASSWORD)
  // the bell keeps what was sent, so it never had it
  await page.goto('/notifications')
  const told = page.getByRole('main').getByRole('listitem').filter({ hasText: FAILED })
  await expect(told.first()).toContainText('no answer from postgres://app:••••••@db/shop')
  await call(page, 'services.discard', { id: made.service })
})

test('a server that refuses shows on the channel, which can be switched off and deleted', async ({
  page,
}) => {
  await openSection(page)
  status = 503
  await menu(page, 'Send test')
  await expect(row(page)).toContainText(`Not delivered: ${host} answered 503: not today`)
  // since when it has been failing
  await expect(row(page)).toContainText('Last sent')
  status = 200
  await menu(page, 'Send test')
  await expect(row(page)).not.toContainText('Not delivered')

  const onOff = row(page).getByRole('switch', { name: `Send to ${CHANNEL}` })
  await onOff.click()
  await expect(onOff).not.toBeChecked()
  await page.reload()
  await expect(onOff).not.toBeChecked()

  await menu(page, 'Delete')
  await page
    .getByRole('alertdialog', { name: `Delete ${CHANNEL}?` })
    .getByRole('button', { name: 'Delete' })
    .click()
  await expect(section(page)).toContainText('No channels yet.')
  // the row took the button that had the focus with it
  await expect(section(page).getByRole('heading', { name: 'Notifications' })).toBeFocused()
})
