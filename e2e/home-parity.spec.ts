import { expect, type Page, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import { call, openService, query, withSignedInPage } from './helpers.ts'

// What a server that used to run hand-written compose files needs: LAN hosts on the Domains page (a device outside
// Docker by name, also one that serves only HTTPS), server-wide variables in Settings (TZ for every project, and where
// it is used), and a service's supplementary groups on its Advanced tab. A *.localhost domain on Caddy's local CA and
// a project of their own, removed again; the LAN hosts' addresses are never dialled.

test.describe.configure({ mode: 'serial' })

const DOMAIN = `lan-${RUN}.localhost`
const PROJECT = { name: `Parity ${RUN}`, slug: `parity-${RUN}` } as const
const SERVICE = 'clock'

type Domain = { id: string; name: string; external: { id: string }[] }

const section = (page: Page, title: string) =>
  page.locator('section').filter({ has: page.getByRole('heading', { level: 2, name: title }) })

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    await call(page, 'domains.create', { name: DOMAIN, certMode: 'internal', credentialId: null })
    const { id: projectId } = await call<{ id: string }>(page, 'projects.create', PROJECT)
    // staged only: nothing of it reaches Docker
    await call(page, 'services.create', {
      projectId,
      name: SERVICE,
      source: { type: 'image', image: 'busybox:1.37' },
      variables: [{ key: 'TZ', value: '${{global.TZ}}' }],
    })
  })
})

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    // every step is tried, so one that fails leaves no more behind for the specs after this one
    const failed: unknown[] = []
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step()
      } catch (err) {
        failed.push(err)
      }
    }
    for (const d of (await query<Domain[]>(page, 'domains.list')).filter((x) => x.name === DOMAIN)) {
      for (const r of d.external) await attempt(() => call(page, 'domains.deleteExternalRoute', { id: r.id }))
      await attempt(() => call(page, 'domains.delete', { id: d.id }))
    }
    // a project gone already (projects.get refuses it) has nothing to remove
    const project = await query<{ id: string }>(page, 'projects.get', { slug: PROJECT.slug }).catch(
      () => null,
    )
    if (project)
      await attempt(() =>
        call(page, 'projects.delete', { id: project.id, deleteServices: true, confirm: PROJECT.slug }),
      )
    // the server-wide TZ, once nothing references it (its service went with the project)
    const rows = await query<{ key: string }[]>(page, 'variables.list', { target: { kind: 'global' } })
    for (const r of rows.filter((x) => x.key === 'TZ'))
      await attempt(() => call(page, 'variables.remove', { target: { kind: 'global' }, key: r.key }))
    if (failed.length) throw new AggregateError(failed, 'cleanup failed')
  })
})

test('a LAN host forwards a hostname to a device, over HTTPS when a pasted URL says so', async ({ page }) => {
  await page.goto('/domains')
  const lan = section(page, 'LAN hosts')
  await expect(lan).toContainText('None yet')
  await lan.getByRole('button', { name: 'Add LAN host' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add LAN host' })
  await dialog.getByLabel('Hostname', { exact: true }).fill('unifi')
  await dialog.getByRole('combobox', { name: 'Domain' }).click()
  await page.getByRole('option', { name: DOMAIN, exact: true }).click()
  await expect(dialog).toContainText(`Served as https://unifi.${DOMAIN}`)
  const https = dialog.getByRole('switch', { name: 'The device speaks HTTPS' })
  await expect(https).not.toBeChecked()
  // the proxy's own loopback is refused as it is typed: it would never reach the LAN
  await dialog.getByLabel('Forward to', { exact: true }).fill('localhost:8443')
  await expect(dialog).toContainText("localhost is the proxy's own container, not your LAN")
  await expect(dialog.getByRole('button', { name: 'Add', exact: true })).toBeDisabled()
  // a URL's scheme turns the switch on, and gives the port when it has none
  await dialog.getByLabel('Forward to', { exact: true }).fill('https://10.0.1.20:8443/')
  await expect(dialog).not.toContainText("the proxy's own container")
  await expect(https).toBeChecked()
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(dialog).toBeHidden()

  const row = lan.getByRole('listitem').filter({ hasText: `unifi.${DOMAIN}` })
  await expect(row).toContainText('https://10.0.1.20:8443')
  await expect(row).toContainText('certificate not checked')
  // the Routes list has it too, in the proxy's order, and the domain card counts it
  await expect(
    section(page, 'Routes')
      .getByRole('listitem')
      .filter({ hasText: `unifi.${DOMAIN}` }),
  ).toContainText('LAN host')
  await expect(page.getByText('1 LAN host', { exact: false }).first()).toBeVisible()

  // the same hostname twice is refused, in the dialog
  await lan.getByRole('button', { name: 'Add LAN host' }).click()
  await dialog.getByLabel('Hostname', { exact: true }).fill('unifi')
  await dialog.getByRole('combobox', { name: 'Domain' }).click()
  await page.getByRole('option', { name: DOMAIN, exact: true }).click()
  await dialog.getByLabel('Forward to', { exact: true }).fill('10.0.1.21:80')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(dialog).toContainText(`unifi.${DOMAIN} already goes to 10.0.1.20:8443`)
  await dialog.getByRole('button', { name: 'Cancel' }).click()

  // edited to a plain device: host:port without a scheme leaves the switch as it is
  await row.getByRole('button', { name: `Actions for unifi.${DOMAIN}` }).click()
  await page.getByRole('menuitem', { name: 'Edit' }).click()
  const edit = page.getByRole('dialog', { name: `Edit unifi.${DOMAIN}` })
  await edit.getByLabel('Forward to', { exact: true }).fill('10.0.1.11:80')
  await expect(edit.getByRole('switch', { name: 'The device speaks HTTPS' })).toBeChecked()
  await edit.getByRole('switch', { name: 'The device speaks HTTPS' }).click()
  await edit.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(edit).toBeHidden()
  await expect(row).toContainText('http://10.0.1.11:80')
  await expect(row).not.toContainText('certificate not checked')

  await row.getByRole('button', { name: `Actions for unifi.${DOMAIN}` }).click()
  await page.getByRole('menuitem', { name: 'Remove' }).click()
  const confirm = page.getByRole('alertdialog', { name: `Remove unifi.${DOMAIN}?` })
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(row).toHaveCount(0)
  await expect(lan).toContainText('None yet')
})

test('a server-wide variable is saved at once, and lists the services that reference it', async ({
  page,
}) => {
  await page.goto('/settings')
  const vars = section(page, 'Server-wide variables')
  await vars.getByRole('button', { name: 'New variable' }).click()
  const dialog = page.getByRole('dialog', { name: 'New variable' })
  await expect(dialog).toContainText('Saved at once')
  await dialog.getByLabel('Name', { exact: true }).fill('TZ')
  await dialog.getByLabel('Value', { exact: true }).fill('Europe/Amsterdam')
  await dialog.getByRole('button', { name: 'Add variable' }).click()
  await expect(dialog).toBeHidden()
  await expect(vars.getByRole('row').filter({ hasText: 'TZ' })).toContainText('Europe/Amsterdam')
  // no staged state: it is saved, not "added"
  await expect(vars.getByRole('row').filter({ hasText: 'TZ' })).not.toContainText('added')

  const usedBy = vars.getByRole('listitem').filter({ hasText: 'TZ' })
  const link = usedBy.getByRole('link', { name: `${PROJECT.slug}/${SERVICE}` })
  await expect(link).toBeVisible()

  // removing it asks first, as there is nothing to undo, and is refused while a service references it
  await vars.getByRole('button', { name: 'Remove TZ' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Remove TZ?' })
  await expect(confirm).toContainText('removed at once, for every project')
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(page.getByText(`TZ is used by ${PROJECT.slug}/${SERVICE}`)).toBeVisible()
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(vars.getByRole('row').filter({ hasText: 'TZ' })).toBeVisible()

  await link.click()
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}\\?.*service=${SERVICE}`))
  await expect(page.getByRole('dialog', { name: new RegExp(`^${SERVICE}\\b`) })).toBeVisible()
})

test('the command palette opens the server-wide variables', async ({ page }) => {
  await page.goto('/projects')
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByRole('combobox').fill('server-wide')
  await page.getByRole('option', { name: 'Server-wide variables' }).click()
  await expect(page).toHaveURL(/\/settings#variables$/)
  await expect(page.getByRole('heading', { level: 2, name: 'Server-wide variables' })).toBeFocused()
})

test('a service joins supplementary groups on its Advanced tab, each checked as typed', async ({ page }) => {
  const sheet = await openService(page, PROJECT, SERVICE)
  await sheet.getByRole('tab', { name: 'Advanced' }).click()
  const groups = sheet.getByLabel('Supplementary groups', { exact: true })
  await groups.fill('dialout\nnot a group')
  await expect(sheet).toContainText('Use a group name or number, not:')
  await expect(sheet.getByRole('button', { name: 'Stage changes' }).first()).toBeDisabled()
  await groups.fill('dialout\n110')
  await expect(sheet).not.toContainText('Use a group name or number, not:')
  await sheet.getByRole('button', { name: 'Stage changes' }).first().click()
  await expect
    .poll(async () => {
      const svc = await query<{ effective: { advanced: { groupAdd: string[] } } | null }>(
        page,
        'services.bySlug',
        {
          project: PROJECT.slug,
          service: SERVICE,
        },
      )
      return svc.effective?.advanced.groupAdd
    })
    .toEqual(['dialout', '110'])
})
