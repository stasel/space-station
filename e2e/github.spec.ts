import { expect, test } from '@playwright/test'
import { RUN } from './fixtures.ts'
import { createProject, stubQuery } from './helpers.ts'

const REPO = 'crccheck/docker-hello-world'

// Anonymous GitHub API calls (60 an hour per IP). Without the API the panel lists branches through git.
test('the GitHub tab of a new service lists the branches of a public repository', async ({ page }) => {
  // the Repository field's suggestions are tested in dialog-forms: answered here in the browser, so only the
  // repository's own lookups reach GitHub
  await stubQuery(page, 'github.ownerRepos', [])
  await createProject(page, { name: `GitHub ${RUN}`, slug: `github-${RUN}` })
  await page.getByRole('button', { name: 'New service' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New service' })
  await dialog.getByRole('tab', { name: 'GitHub repository' }).click()
  const repo = dialog.getByLabel('Repository', { exact: true })
  await repo.fill(REPO)
  // the repository is looked up when the field is left
  await repo.blur()

  await dialog.getByRole('combobox', { name: 'Branch' }).click()
  const branches = page.getByRole('listbox')
  const master = branches.getByRole('option', { name: /^master\b/ })
  const rateLimited = branches.getByText(/rate limit/i)
  await expect(master.or(rateLimited)).toBeVisible({ timeout: 60_000 })
  if (await rateLimited.isVisible()) {
    const message = await rateLimited.textContent()
    test.skip(
      true,
      `GitHub's rate limit for anonymous API calls is used up, and git could not help: ${message}`,
    )
  }
  await expect(master).toBeVisible()
})
