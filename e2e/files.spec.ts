import { expect, type Locator, type Page, test } from '@playwright/test'
import { CONTAINER_TIMEOUT, DEPLOY_TIMEOUT, RUN } from './fixtures.ts'
import { call, openService, query, toast, withSignedInPage } from './helpers.ts'

// The Files page of a volume (pages/volume-files.tsx, the server's engine/file-saves.ts): a project of its own with a
// busybox that writes app.conf into its volume when it first starts. The ways to the page, a save that only saves,
// Discard, several files with unsaved edits and their marks in the tree, the syntax warning, a change on the server
// under unsaved edits, and a new file, a rename and a delete from the tree. What a save refuses and how the history
// is kept are the unit tests' (file-saves.test.ts); every file operation for real is the Docker tests'.

const PROJECT = { name: `Files ${RUN}`, slug: `files-${RUN}` } as const
const VOLUME = `conf-${RUN}`
const BOX = `${PROJECT.slug}/box`
const made = { project: '' }

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    made.project = (await call<{ id: string }>(page, 'projects.create', PROJECT)).id
    const { id } = await call<{ id: string }>(page, 'services.create', {
      projectId: made.project,
      name: 'box',
      source: { type: 'image', image: 'busybox:1.37' },
    })
    await call(page, 'services.update', {
      id,
      change: {
        section: 'mounts',
        value: [{ type: 'volume', volume: VOLUME, target: '/conf', readOnly: false }],
      },
    })
    await call(page, 'services.update', {
      id,
      change: {
        section: 'deploy',
        value: {
          // it writes its config when there is none, as an app does at its first start
          command: ['sh', '-c', '[ -f /conf/app.conf ] || echo "mode=ok" > /conf/app.conf; exec sleep 1d'],
          healthcheck: { type: 'uptime', seconds: 2 },
          watchSeconds: 0,
          stopTimeoutSeconds: 2,
        },
      },
    })
    await call(page, 'changes.deploy', { projectId: made.project })
    await expect(async () => {
      const project = await query<{ services: { status: string }[] }>(page, 'projects.get', {
        slug: PROJECT.slug,
      })
      expect(project.services.map((s) => s.status)).toEqual(['online'])
    }).toPass({ timeout: DEPLOY_TIMEOUT })
  })
})

test.afterAll(async ({ browser }) => {
  if (!made.project) return
  await withSignedInPage(browser, async (page) => {
    // a volume whose container is not gone yet refuses its delete
    await expect(async () => {
      await call(page, 'projects.delete', { id: made.project, deleteServices: true, confirm: PROJECT.slug })
    }).toPass({ timeout: DEPLOY_TIMEOUT })
    await expect(async () => {
      await call(page, 'volumes.delete', { volume: VOLUME, confirm: VOLUME })
    }).toPass({ timeout: DEPLOY_TIMEOUT })
  })
})

const tree = (page: Page) => page.getByRole('tree', { name: `Files of ${VOLUME}` })
/** A file's or folder's row in the tree; its name starts the row. */
const row = (page: Page, name: string) =>
  tree(page).getByRole('treeitem', { name: new RegExp(`^${name.replaceAll('.', '\\.')}( |$)`) })
const editor = (page: Page, name: string) => page.getByRole('textbox', { name: `Text of ${name}` })
/** The open file's part of the page: other parts have a Save button too (the prompt for the server LAN IP). */
const pane = (page: Page, name = 'app.conf') => page.getByRole('region', { name, exact: true })
const unsaved = (page: Page, name = 'app.conf') => pane(page, name).getByText('Unsaved', { exact: true })
const saveKey = (page: Page) => page.keyboard.press('ControlOrMeta+s')

/** Opens a file of the volume in its editor. */
async function openFile(page: Page, name = 'app.conf'): Promise<Locator> {
  await page.goto(`/volumes/${VOLUME}/files?file=${name}`)
  // the first call of a volume starts its helper container
  await expect(editor(page, name)).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  return editor(page, name)
}

/** Replaces the whole text in the editor, as a user who selects all and types. */
async function retype(page: Page, field: Locator, text: string): Promise<void> {
  await field.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type(text)
}

/** What the file holds on the server now. */
async function onServer(page: Page, path: string): Promise<string | null> {
  const opened = await query<{ text: { text: string } | null }>(page, 'files.read', { volume: VOLUME, path })
  return opened.text?.text ?? null
}

/** Writes a file as something other than this page would: another browser, the app itself. */
async function writeElsewhere(page: Page, path: string, text: string): Promise<void> {
  const list = await query<{ entries: { name: string }[] }>(page, 'files.list', { volume: VOLUME, path: '' })
  if (!list.entries.some((e) => e.name === path))
    await call(page, 'files.createFile', { volume: VOLUME, path })
  const opened = await query<{ sha256: string }>(page, 'files.read', { volume: VOLUME, path })
  await call(page, 'files.save', { volume: VOLUME, path, text, expect: opened.sha256 })
}

test('opens from a volume’s row and its button on the Volumes page, and from a service’s mount', async ({
  page,
}) => {
  await page.goto('/volumes')
  const volume = page.getByRole('row').filter({ has: page.getByText(VOLUME, { exact: true }) })
  // a click anywhere on the row; its own buttons and links keep what they do
  await volume.getByRole('button', { name: `Download a backup of ${VOLUME}` }).click()
  const backup = page.getByRole('alertdialog', { name: `Download a backup of ${VOLUME}?` })
  await backup.getByRole('button', { name: 'Cancel' }).click()
  await expect(backup).toBeHidden()
  await expect(page).toHaveURL(/\/volumes$/)
  await volume.getByText(VOLUME, { exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/volumes/${VOLUME}/files$`))
  await expect(page.getByRole('heading', { level: 1, name: `Files of ${VOLUME}` })).toBeVisible()

  await page.goBack()
  await page.getByRole('button', { name: `Files of ${VOLUME}`, exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/volumes/${VOLUME}/files$`))
  await expect(row(page, 'app.conf')).toBeVisible({ timeout: CONTAINER_TIMEOUT })

  // who mounts the volume, and where
  const mounts = page.getByRole('list', { name: 'Mounted by' })
  await expect(mounts).toContainText(BOX)
  await expect(mounts).toContainText('/conf')

  await row(page, 'app.conf').click()
  await expect(page).toHaveURL(/[?&]file=app\.conf$/)
  await expect(editor(page, 'app.conf')).toContainText('mode=ok')
  // the path to give a command in the container
  await expect(page.getByRole('list', { name: 'Path in the containers' })).toContainText('/conf/app.conf')
  // nothing to save or to discard yet, and the buttons say so
  await expect(pane(page).getByRole('button', { name: 'Save', exact: true })).toHaveAccessibleDescription(
    'No changes to save',
  )
  await expect(pane(page).getByRole('button', { name: 'Discard', exact: true })).toHaveAccessibleDescription(
    'No edits to discard',
  )

  // a mount's row has the folder too, and no words about a volume that is there
  const sheet = await openService(page, PROJECT, 'box')
  await sheet.getByRole('tab', { name: 'Volumes' }).click()
  await expect(sheet.getByRole('combobox', { name: 'Volume name' })).toHaveValue(VOLUME)
  await expect(sheet.getByText(/Existing volume/)).toHaveCount(0)
  await sheet.getByRole('link', { name: `Files of ${VOLUME}`, exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/volumes/${VOLUME}/files$`))
  await expect(row(page, 'app.conf')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
})

test('saves at once, without a question or a restart, and Discard takes edits out again', async ({
  page,
}) => {
  const field = await openFile(page)
  await retype(page, field, '# the mode of the box\nmode=ok\n')
  await expect(unsaved(page)).toBeVisible()
  await expect(row(page, 'app.conf')).toContainText('unsaved edits')

  // Discard: the file as it is saved, and undo brings the edits back
  await pane(page).getByRole('button', { name: 'Discard', exact: true }).click()
  await expect(unsaved(page)).toBeHidden()
  await expect(field).not.toContainText('# the mode of the box')
  await expect(row(page, 'app.conf')).not.toContainText('unsaved edits')
  await field.click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(field).toContainText('# the mode of the box')
  await expect(unsaved(page)).toBeVisible()

  await saveKey(page)
  await expect(toast(page, 'Saved app.conf')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  // nothing asked: no dialog was in the way of the save
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(unsaved(page)).toBeHidden()
  await expect(row(page, 'app.conf')).not.toContainText('unsaved edits')
  expect(await onServer(page, 'app.conf')).toBe('# the mode of the box\nmode=ok\n')
  // the service was left alone
  await expect(page.getByRole('list', { name: 'Mounted by' })).toContainText('Online')

  // what the file held before, which the box wrote itself, and what was saved
  await pane(page)
    .getByRole('button', { name: /^History/ })
    .click()
  const history = page.getByRole('dialog', { name: 'History of app.conf' })
  const versions = history.getByRole('list', { name: 'Versions' }).getByRole('listitem')
  await expect(versions).toHaveCount(2)
  await expect(versions.nth(0)).toContainText('Saved by')
  await expect(versions.nth(0)).toContainText('The file now')
  await expect(versions.nth(1)).toContainText('Written outside Space station')
  // the older one is compared with the file now
  await expect(history.getByText('From this version to the file now')).toBeVisible()
  await test.info().attach('history', { body: await history.screenshot(), contentType: 'image/png' })
})

test('keeps the unsaved edits of several files, marks them in the tree, and asks once on leaving', async ({
  page,
}) => {
  const app = await openFile(page)
  await writeElsewhere(page, 'extra.conf', 'extra=1\n')
  await expect(row(page, 'extra.conf')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  await app.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('# first\n')
  await expect(unsaved(page)).toBeVisible()

  // another file opens without a question; the first keeps its edits and its mark
  await row(page, 'extra.conf').click()
  await expect(page).toHaveURL(/[?&]file=extra\.conf$/)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  const extra = editor(page, 'extra.conf')
  await expect(extra).toContainText('extra=1', { timeout: CONTAINER_TIMEOUT })
  await expect(row(page, 'app.conf')).toContainText('unsaved edits')
  await extra.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('# second\n')
  await expect(row(page, 'extra.conf')).toContainText('unsaved edits')
  await test.info().attach('two edited files', { body: await page.screenshot(), contentType: 'image/png' })

  // leaving the page asks once, for both
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Volumes' }).click()
  const leave = page.getByRole('alertdialog', { name: 'Discard your edits to 2 files?' })
  await expect(leave).toContainText('app.conf and extra.conf have edits that are not saved')
  await leave.getByRole('button', { name: 'Cancel' }).click()
  await expect(leave).toBeHidden()
  await expect(page).toHaveURL(/[?&]file=extra\.conf$/)

  // back at the first: its text is as it was left, and a save is of the file shown only
  await row(page, 'app.conf').click()
  await expect(app).toContainText('# first')
  await expect(unsaved(page)).toBeVisible()
  await saveKey(page)
  await expect(toast(page, 'Saved app.conf')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  await expect(row(page, 'app.conf')).not.toContainText('unsaved edits')
  await expect(row(page, 'extra.conf')).toContainText('unsaved edits')
  expect(await onServer(page, 'app.conf')).toContain('# first')
  expect(await onServer(page, 'extra.conf')).toBe('extra=1\n')

  // the other still asks, by its name, until its edits are discarded
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Volumes' }).click()
  const one = page.getByRole('alertdialog', { name: 'Discard your edits to extra.conf?' })
  await one.getByRole('button', { name: 'Cancel' }).click()
  await row(page, 'extra.conf').click()
  await expect(extra).toContainText('# second')
  await pane(page, 'extra.conf').getByRole('button', { name: 'Discard', exact: true }).click()
  await expect(row(page, 'extra.conf')).not.toContainText('unsaved edits')
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Volumes' }).click()
  await expect(page).toHaveURL(/\/volumes$/)
})

test('says where YAML does not read, in the status line, and saves all the same', async ({ page }) => {
  await page.goto(`/volumes/${VOLUME}/files`)
  await writeElsewhere(page, 'config.yml', 'queue:\n  name: orders\n')
  const field = await openFile(page, 'config.yml')
  const problem = pane(page, 'config.yml').getByText(/^Does not read as YAML/)
  await expect(problem).toHaveCount(0)
  await field.click()
  await page.keyboard.press('ControlOrMeta+End')
  // a key one space too far in
  await page.keyboard.type('   retries: 3\n')
  // where the parser trips: the line above, which the stray key now reads as part of
  await expect(problem).toContainText(/at line 2, column \d+: \w/, { timeout: CONTAINER_TIMEOUT })
  await test.info().attach('yaml warning', { body: await page.screenshot(), contentType: 'image/png' })

  // a warning, never a refusal: some apps read a dialect of their own
  await saveKey(page)
  await expect(toast(page, 'Saved config.yml')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  expect(await onServer(page, 'config.yml')).toContain('   retries: 3')
  await expect(problem).toBeVisible()

  // mended, it goes (on one line: the editor indents a new line by itself, on top of what is typed)
  await retype(page, field, 'queue: { name: orders, retries: 3 }')
  await expect(problem).toHaveCount(0, { timeout: CONTAINER_TIMEOUT })
})

test('says when the file changed on the server under unsaved edits: a save replaces it, or it is loaded', async ({
  page,
}) => {
  const field = await openFile(page)
  await field.click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('# mine\n')
  await expect(unsaved(page)).toBeVisible()

  // meanwhile the file is written by something else
  await writeElsewhere(page, 'app.conf', '# written elsewhere\nmode=ok\n')
  const changed = page
    .getByRole('alert')
    .filter({ hasText: 'app.conf changed on the server since you opened it' })
  await expect(changed).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  await expect(changed).toContainText('A save replaces that change')
  await expect(field).toContainText('# mine')

  await changed.getByRole('button', { name: 'Show the change' }).click()
  const theirs = page.getByRole('dialog', { name: /^Changed on the server/ })
  await expect(theirs).toContainText('# written elsewhere')
  await theirs.getByRole('button', { name: 'Close' }).first().click()

  // loaded on request: the edits go, and undo would bring them back
  await changed.getByRole('button', { name: 'Load it' }).click()
  await expect(changed).toBeHidden()
  await expect(field).toContainText('# written elsewhere')
  await expect(field).not.toContainText('# mine')
  await expect(unsaved(page)).toBeHidden()

  // again, and this time the save goes over it, as the notice said; the key works as soon as the dialog is on its
  // way out
  await field.click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('# mine again\n')
  await writeElsewhere(page, 'app.conf', '# written elsewhere twice\nmode=ok\n')
  await expect(changed).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  await changed.getByRole('button', { name: 'Show the change' }).click()
  await theirs.getByRole('button', { name: 'Close' }).first().click()
  await saveKey(page)
  await expect(toast(page, 'Saved app.conf')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  await expect(changed).toBeHidden()
  await expect(unsaved(page)).toBeHidden()
  const saved = await onServer(page, 'app.conf')
  expect(saved).toContain('# mine again')
  expect(saved).not.toContain('twice')
})

test('makes a file, renames it with its unsaved edits and its history, and deletes it, from the tree', async ({
  page,
}) => {
  await page.goto(`/volumes/${VOLUME}/files`)
  await expect(row(page, 'app.conf')).toBeVisible({ timeout: CONTAINER_TIMEOUT })

  await page.getByRole('button', { name: 'New file', exact: true }).click()
  const naming = page.getByRole('dialog', { name: 'New file' })
  // a name in use is refused before anything is asked of the server
  await naming.getByLabel('Name', { exact: true }).fill('app.conf')
  await expect(naming).toContainText('app.conf exists already')
  await expect(naming.getByRole('button', { name: 'Create' })).toBeDisabled()
  await naming.getByLabel('Name', { exact: true }).fill('notes.txt')
  await naming.getByRole('button', { name: 'Create' }).click()
  await expect(naming).toBeHidden({ timeout: CONTAINER_TIMEOUT })

  // the new file opens, ready to type
  await expect(page).toHaveURL(/[?&]file=notes\.txt$/)
  const field = editor(page, 'notes.txt')
  await expect(field).toBeFocused({ timeout: CONTAINER_TIMEOUT })
  await page.keyboard.type('renew the certificate in March')
  await saveKey(page)
  await expect(toast(page, 'Saved notes.txt')).toBeVisible({ timeout: CONTAINER_TIMEOUT })
  await page.keyboard.type(', and the domain in May')
  await expect(unsaved(page, 'notes.txt')).toBeVisible()

  // a rename by the row's menu: the open file follows, with its history and the edits not saved yet
  await row(page, 'notes.txt').click({ button: 'right' })
  await page
    .getByRole('menu', { name: 'notes.txt actions' })
    .getByRole('menuitem', { name: 'Rename' })
    .click()
  const renaming = page.getByRole('dialog', { name: 'Rename notes.txt' })
  await renaming.getByLabel('Name', { exact: true }).fill('todo.txt')
  await renaming.getByRole('button', { name: 'Rename' }).click()
  await expect(renaming).toBeHidden({ timeout: CONTAINER_TIMEOUT })
  await expect(page).toHaveURL(/[?&]file=todo\.txt$/)
  await expect(row(page, 'notes.txt')).toBeHidden()
  await expect(row(page, 'todo.txt')).toContainText('unsaved edits')
  await expect(editor(page, 'todo.txt')).toContainText(
    'renew the certificate in March, and the domain in May',
  )
  await expect(unsaved(page, 'todo.txt')).toBeVisible()
  expect(await onServer(page, 'todo.txt')).toBe('renew the certificate in March')
  // a file made empty has one version: its first save
  await expect(pane(page, 'todo.txt').getByRole('button', { name: /^History/ })).toContainText('1')

  // a delete asks, and the file is gone from the tree, the page and the server, its unsaved edits with it
  await row(page, 'todo.txt').click({ button: 'right' })
  await page.getByRole('menu', { name: 'todo.txt actions' }).getByRole('menuitem', { name: 'Delete' }).click()
  const asking = page.getByRole('alertdialog', { name: 'Delete todo.txt?' })
  await expect(asking).toContainText('The file and its history are deleted')
  await asking.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(asking).toBeHidden({ timeout: CONTAINER_TIMEOUT })
  await expect(row(page, 'todo.txt')).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/volumes/${VOLUME}/files$`))
  const left = await query<{ entries: { name: string }[] }>(page, 'files.list', { volume: VOLUME, path: '' })
  expect(left.entries.map((e) => e.name)).not.toContain('todo.txt')
  // nothing is left to ask about: the page is left without a question
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Volumes' }).click()
  await expect(page).toHaveURL(/\/volumes$/)
})
