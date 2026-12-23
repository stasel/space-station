import { expect, type Locator, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import { call, query, serviceCard, withSignedInPage } from './helpers.ts'

// Compose import (apps/web/src/features/import-dialog.tsx, apps/server/src/import/): a Compose file staged as a new
// project from the Projects page, with its preview first (a generated secret, a volume named after the project, a
// password linked to the database's, what is left out), then `docker run` commands imported into that project from
// the canvas's menu (the header's Import opens the same dialog). A project of its own whose services are only
// staged: nothing of it reaches Docker.

test.describe.configure({ mode: 'serial' })

const PROJECT = { name: `e2e-${RUN}-import`, slug: `e2e-${RUN}-import` }
/** Never bound: the services are only staged. */
const HOST_PORT = 39188

const COMPOSE = `name: ${PROJECT.name}
services:
  db:
    image: postgres:18-alpine
    environment:
      POSTGRES_USER: shop
      POSTGRES_PASSWORD: changeme
    volumes:
      - data:/var/lib/postgresql
  app:
    image: nginx:1.27
    depends_on: [db]
    ports:
      - "${HOST_PORT}:80"
    environment:
      DB_HOST: db
      DB_PASSWORD: changeme
      TZ: \${TZ:-Europe/Amsterdam}
    logging:
      driver: json-file
volumes:
  data:
`

const DOCKER_RUN = `# from a README
sudo docker run -d --restart=always \\
  -p ${HOST_PORT}:3001 \\
  -v kuma:/app/data \\
  --memory 512m \\
  --name kuma \\
  louislam/uptime-kuma:1
`

/** The text field, whose label says what it holds: "Compose file or docker run", "Compose file" or "docker run". */
const textField = (dialog: Locator) => dialog.getByRole('textbox', { name: /^(Compose file|docker run)/ })

type ProjectView = {
  id: string
  services: { id: string; slug: string }[]
  references: { from: string; to: string; staged: boolean; dependsOn: boolean; references: boolean }[]
}

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    const project = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug }).catch(() => null)
    if (project)
      await call(page, 'projects.delete', { id: project.id, confirm: PROJECT.slug, deleteServices: true })
  })
})

test('a Compose file shows its preview and is staged as a new project', async ({ page }) => {
  await page.goto('/projects')
  await page.getByRole('button', { name: 'Import', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Import' })
  await expect(dialog.getByRole('button', { name: 'Stage' })).toHaveAttribute('aria-disabled', 'true')

  await textField(dialog).fill(COMPOSE)
  await expect(dialog.getByText('Compose file', { exact: true })).toBeVisible()
  // the project's name and slug come from the file's name:
  await expect(dialog.getByRole('textbox', { name: 'Project', exact: true })).toHaveValue(PROJECT.name)
  await expect(dialog.getByRole('textbox', { name: 'Slug', exact: true })).toHaveValue(PROJECT.slug)

  await expect(dialog.getByRole('checkbox', { name: 'Import db' })).toBeChecked()
  await expect(dialog.getByText(`${PROJECT.slug}-data`, { exact: true })).toBeVisible()
  await expect(dialog.getByText('POSTGRES_PASSWORD generated')).toBeVisible()
  await expect(dialog.getByText('DB_PASSWORD = db.POSTGRES_PASSWORD')).toBeVisible()
  await expect(dialog.getByText(`${HOST_PORT} → 80`)).toBeVisible()
  await expect(
    dialog.getByText('Logging options are left out: Space station keeps Docker’s logs'),
  ).toBeVisible()
  // TZ became a shared variable, valued from its default:
  await expect(dialog.getByRole('heading', { name: 'Shared variables' })).toBeVisible()
  await expect(dialog.getByText('Europe/Amsterdam', { exact: true })).toBeVisible()

  // a file that cannot be read says where, and holds Stage back:
  await textField(dialog).fill('services:\n  web:\n    image: a\n    image: b\n')
  await expect(dialog.getByText('Line 4: Map keys must be unique')).toBeVisible()
  await expect(dialog.getByText('Fix the file to see its services')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Stage' })).toHaveAttribute('aria-disabled', 'true')

  await textField(dialog).fill(COMPOSE)
  await dialog.getByRole('button', { name: 'Stage 2 services' }).click()
  await expect(page.getByText('Staged 2 services, 1 secret generated')).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT.slug}$`))
  await expect(serviceCard(page, 'db')).toBeVisible()
  await expect(serviceCard(page, 'app')).toBeVisible()

  // app depends on db, and its password is a reference to db's (one arrow on the canvas), staged, never deployed:
  const project = await query<ProjectView>(page, 'projects.get', { slug: PROJECT.slug })
  const id = (slug: string) => project.services.find((s) => s.slug === slug)?.id
  expect(project.references).toContainEqual({
    from: id('app'),
    to: id('db'),
    staged: true,
    dependsOn: true,
    references: true,
  })
  await expect(page.getByRole('button', { name: /^Review \d+ staged changes$/ })).toBeVisible()
})

test('docker run commands are imported into the project from the canvas menu', async ({ page }) => {
  await page.goto(`/projects/${PROJECT.slug}`)
  await expect(serviceCard(page, 'db')).toBeVisible()
  // the header's Import opens the same dialog, for this project:
  await page.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(page.getByRole('dialog', { name: `Import into ${PROJECT.name}` })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByTestId('project-canvas').click({ button: 'right', position: { x: 12, y: 12 } })
  await page
    .getByRole('menu', { name: `${PROJECT.name} actions` })
    .getByRole('menuitem', { name: 'Import Compose file or docker run' })
    .click()
  const dialog = page.getByRole('dialog', { name: `Import into ${PROJECT.name}` })
  await textField(dialog).fill(DOCKER_RUN)
  await expect(dialog.getByText('docker run', { exact: true })).toBeVisible()
  await expect(dialog.getByText(`${PROJECT.slug}-kuma`, { exact: true })).toBeVisible()
  await expect(dialog.getByText('512 MB')).toBeVisible()
  // the port app already maps:
  await expect(dialog.getByText(`Host port ${HOST_PORT}/tcp is taken by ${PROJECT.slug}/app`)).toBeVisible()

  await dialog.getByRole('button', { name: 'Stage 1 service' }).click()
  await expect(page.getByText('Staged 1 service', { exact: true })).toBeVisible()
  await expect(serviceCard(page, 'kuma')).toBeVisible()
  await expect(dialog).toBeHidden()
})
