import type { App } from '#/app.ts'

/**
 * The GitHub token an admin connected (Settings), opened; null without one. The dialogs, the deploys and the update
 * checks all ask GitHub with it.
 */
export function githubToken(app: App): string | null {
  const sealed = app.settings.get('githubToken')
  return sealed ? app.box.open(sealed) : null
}
