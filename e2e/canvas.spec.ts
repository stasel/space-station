import { expect, type Locator, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import { call, openProject, query, serviceCard, serviceSheet, withSignedInPage } from './helpers.ts'

// The project canvas (features/project-canvas.tsx): an arrow from a service to the service its variables reference,
// dashed while only staged settings have it; a card dragged stays where it was dropped, after a reload too, moves no
// other card, and a drag doesn't open its sheet while a click does; the zoom buttons; Arrange puts a service left of
// the one it references; Tab brings a card into sight; the canvas menu opens on empty space, not on a card. A project
// of its own with staged services that are never deployed: nothing of it reaches Docker.

test.describe.configure({ mode: 'serial' })

const PROJECT = { name: `E2E ${RUN} canvas`, slug: `e2e-${RUN}-canvas` }
const made: { project?: string; services: string[] } = { services: [] }

test.beforeAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    made.project = (await call<{ id: string }>(page, 'projects.create', PROJECT)).id
    for (const [name, variables] of [
      ['db', [{ key: 'URL', value: 'postgres://db' }]],
      ['api', [{ key: 'DATABASE_URL', value: '${{db.URL}}' }]],
    ] as const) {
      const s = await call<{ id: string }>(page, 'services.create', {
        projectId: made.project,
        name,
        source: { type: 'image', image: 'busybox:1' },
        variables,
      })
      made.services.push(s.id)
    }
  })
})

test.afterAll(async ({ browser }) => {
  await withSignedInPage(browser, async (page) => {
    for (const id of made.services) await call(page, 'services.discard', { id })
    if (made.project) await call(page, 'projects.delete', { id: made.project, confirm: PROJECT.slug })
  })
})

type CanvasView = { services: { slug: string; canvas: { x: number; y: number } | null }[] }

async function box(card: Locator) {
  const b = await card.boundingBox()
  if (!b) throw new Error('the card is not on the screen')
  return b
}

test('draws a dashed arrow for a staged reference', async ({ page }) => {
  await openProject(page, PROJECT)
  const edge = page.locator('.react-flow__edge')
  await expect(edge).toHaveCount(1)
  await expect(edge.locator('title')).toHaveText('api references db (staged)')
  await expect(edge.locator('.react-flow__edge-path')).toHaveCSS('stroke-dasharray', /6/)
})

test('a dragged card stays where it was dropped, and the drag opens nothing', async ({ page }) => {
  await openProject(page, PROJECT)
  const card = serviceCard(page, 'api')
  // never moved: placed by the page, whose grid starts below the saved places
  const other = serviceCard(page, 'db')
  const before = await box(card)
  const otherBefore = await box(other)
  const otherStays = async () => {
    const now = await box(other)
    expect(Math.abs(now.x - otherBefore.x)).toBeLessThan(3)
    expect(Math.abs(now.y - otherBefore.y)).toBeLessThan(3)
  }
  await page.mouse.move(before.x + 40, before.y + 20)
  await page.mouse.down()
  await page.mouse.move(before.x + 140, before.y + 140, { steps: 10 })
  await page.mouse.up()
  const after = await box(card)
  expect(after.x - before.x).toBeGreaterThan(80)
  expect(after.y - before.y).toBeGreaterThan(80)
  await expect(serviceSheet(page, 'api')).toBeHidden()

  // saved on the server, so another browser (and a reload) has it
  await expect
    .poll(async () => {
      const p = await query<CanvasView>(page, 'projects.get', { slug: PROJECT.slug })
      return p.services.find((s) => s.slug === 'api')?.canvas
    })
    .not.toBeNull()
  await otherStays()
  await page.reload()
  await expect(card).toBeVisible()
  const reloaded = await box(card)
  expect(Math.abs(reloaded.x - after.x)).toBeLessThan(3)
  expect(Math.abs(reloaded.y - after.y)).toBeLessThan(3)
  await otherStays()

  // a click without moving opens the sheet
  await card.click()
  await expect(serviceSheet(page, 'api')).toBeVisible()
})

test('zooms with its buttons, and Arrange puts a service left of the one it references', async ({ page }) => {
  await openProject(page, PROJECT)
  const card = serviceCard(page, 'db')
  const width = (await box(card)).width
  // each step by 1.2, waited for: a click during the last one's animation zooms from where that has got to
  const settlesAt = (w: number) =>
    expect.poll(async () => Math.abs((await box(card)).width - w)).toBeLessThan(2)
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click()
  await settlesAt(width * 1.2)
  await page.getByRole('button', { name: 'Zoom out', exact: true }).click()
  await settlesAt(width)
  await page.getByRole('button', { name: 'Zoom out', exact: true }).click()
  await settlesAt(width / 1.2)

  await page.getByRole('button', { name: /^Arrange/ }).click()
  await expect.poll(async () => (await box(serviceCard(page, 'api'))).x < (await box(card)).x - 50).toBe(true)
})

test('Tab brings a card that is out of sight into it', async ({ page }) => {
  await openProject(page, PROJECT)
  const card = serviceCard(page, 'db')
  const canvas = await box(page.getByTestId('project-canvas'))
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + 100)
  await page.mouse.wheel(4000, 0)
  await expect(card).not.toBeInViewport()
  // the header's last button comes right before the cards
  await page.getByRole('link', { name: 'Project settings', exact: true }).focus()
  await page.keyboard.press('Tab')
  await expect(card).toBeFocused()
  await expect(card).toBeInViewport({ ratio: 1 })
})

test('the canvas menu opens on empty space, a card keeps its own', async ({ page }) => {
  await openProject(page, PROJECT)
  const canvasMenu = page.getByRole('menu', { name: `${PROJECT.name} actions` })
  await serviceCard(page, 'db').click({ button: 'right' })
  await expect(page.getByRole('menu', { name: 'db actions' })).toBeVisible()
  await expect(canvasMenu).toBeHidden()
  await page.keyboard.press('Escape')
  await page.getByTestId('project-canvas').click({ button: 'right', position: { x: 12, y: 300 } })
  await expect(canvasMenu).toBeVisible()
  await expect(canvasMenu.getByRole('menuitem', { name: 'New service from Docker image' })).toBeVisible()
})
