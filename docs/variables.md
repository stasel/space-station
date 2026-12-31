# Variables, secrets and references

A variable's value can name another variable with `${{…}}`. So can a service's image name and its mounts. This page
covers three things that were built together:

- **Secrets**: copying one without showing it, and editing one from its current value.
- **Shown values**: where a setting with references is shown, you see what it resolves to.
- **References in the image name and in mounts**: `nginx:${{global.NGINX_VERSION}}`, `${{global.STORAGE_ROOT}}/media`.

It is the reference for the feature: what it does, how the code is laid out, why it works this way, and what to watch
for when you change it. The rest of the variables editor (the raw `.env` view, the name suggestions, server-wide
variables) is in [architecture.md](architecture.md), "Variables and secrets".

## In short

- **Settings keep the text as written.** A deploy resolves it once, when it is queued, and stores the result with the
  deployment. A rollback uses that result, never today's values.
- **A changed variable redeploys** every service whose variables, image name or mounts resolve to something else
  because of it. The review lists it first; nothing redeploys on its own.
- **`${{…}}` shows where the text itself matters**: the field that edits it, and lists of setting changes (the review,
  a deployment's changes, the rollback preview). Everywhere else shows the resolved value, with the written text on
  hover.
- **A secret's value reaches the browser only through `variables.reveal`**, which is audited. Anything that resolves
  through a secret comes to the browser without its value.

## Using it

### References

| Written                             | Means                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------ |
| `${{KEY}}`                          | A variable of the same service. In a shared variable, another shared one |
| `${{shared.KEY}}`                   | A shared variable of the project                                         |
| `${{global.KEY}}`                   | A server-wide variable (Settings → Variables)                            |
| `${{db.KEY}}`                       | A variable of the service `db` in the same project                       |
| `${{SPACE_STATION_PRIVATE_DOMAIN}}` | A built-in, of this service or, as `${{db.SPACE_STATION_…}}`, of another |

A server-wide variable can only reference other server-wide ones. A service cannot have the slug `shared` or `global`.

References work in every variable value, and in these settings:

| Setting                   | Example                           | What it must resolve to                          |
| ------------------------- | --------------------------------- | ------------------------------------------------ |
| Image name                | `nginx:${{global.NGINX_VERSION}}` | An image reference Docker can pull               |
| Volume name of a mount    | `${{SPACE_STATION_PROJECT}}-data` | A volume name: lowercase letters, digits, dashes |
| Host folder of a mount    | `${{global.STORAGE_ROOT}}/media`  | An absolute path                                 |
| Container path of a mount | `${{shared.DATA_DIR}}`            | An absolute path, not `/`, not mounted twice     |

They resolve as they would in one of the service's own variables. Any variable can be used, secrets included. Other
settings (commands, health checks, labels, HTTP addresses, a GitHub repository or branch) take the text literally.

Typing `${{` in one of these fields opens the same list of names a variable's value has. A line under the field says
what the text resolves to, or why it does not. The other lines under a mount (a new volume, its size, a missing
folder) go by the resolved name too.

### Secrets

- **Copy** on a secret's row puts the value on the clipboard without showing it. If the browser refuses the copy, the
  button asks for a second click.
- **Edit** opens with the current value, masked. The eye button shows it. Saving without touching the value keeps the
  stored one, so a newer value saved elsewhere is not overwritten.
- **Turning a secret plain** keeps its value, without asking for it again.
- The audit log records each fetch as `variables.reveal`, on `<project>/<service>:<name>` for a service's variable,
  with `reveal`, `copy` or `edit` as the detail. Opening the edit dialog of a secret counts, even when nothing is
  saved.

### What you see where

| Place                                       | Shows                                                                | On hover                                           |
| ------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------- |
| A row of a variables table                  | The value resolved, `V:1.3-rc`, the part from a reference underlined | `From ${{shared.NGINX_VER}}`                       |
| The same, when a reference reaches a secret | A lock chip, "secret", in place of that part                         | The reference, and "Secret"                        |
| The same, when it does not resolve          | The reference as written, in red                                     | The reference, and why                             |
| Service card, sheet header                  | The image name resolved                                              | `Written as nginx:${{…}}`                          |
| Under an image, volume or path field        | "Resolves to …", or the error                                        |                                                    |
| Review, a deployment's changes              | The text as written, each reference a chip                           | In the review, what it resolves to (new side only) |
| Deployments                                 | The image name that deployment resolved to                           |                                                    |

Copy on a row whose value has references copies the text as written, and its label says so. Pasted into another
variable, it keeps following the same variables.

## How it works

```
 settings (spec, draft)          nginx:${{global.TAG}}       as written, always
        │
        │  a deploy is queued: resolveEnv → resolveSpecTemplates, checked with the strict rules
        ▼
 deployments row                 spec       = as written
                                 env        = resolved variables, sealed
                                 image_ref  = nginx:1.27
                                 mounts     = resolved mounts (JSON), or NULL
        │
        ├── deploymentSpec()      what runs: the engine, drift, compose export, rollback
        └── deploymentSettings()  as written: diffs, the rollback preview
```

### Resolving a text

`packages/shared/src/variables.ts` has one resolver, `createResolver`, behind two functions:

- `resolveServiceEnv(slug, input)` gives a service's whole environment.
- `resolveText(text, scope, input)` resolves any text as if it were a value of a service, of the shared variables or of
  the server-wide ones. It also returns `reached`: every variable whose value went into the result, through other
  values too. Whether a text is secret is decided from that list.

`resolveSpecTemplates` in `packages/shared/src/templates.ts` resolves a spec's image name and mounts with `resolveText`
and checks the results. Its errors name the setting: `Image`, `Volume at /data`, `Host folder at /config`.

On the server, `core/env.ts` prepares the input (`resolveInput`) and offers:

| Function              | For                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| `resolveEnv`          | A deploy and the review: variables, image name and mounts together, one list of errors           |
| `projectInputs`       | A pass over many services: prepares the input once per project, not once per service             |
| `mountResolver`       | Who uses a volume or host folder: resolves mounts, and leaves out one that does not resolve      |
| `resolveAppliedImage` | The update check: the image name with what is applied                                            |
| `resolveTexts`        | The browser: each text resolved with everything staged, without a value when it reaches a secret |
| `secretTexts`         | Whether a text reaches a secret, in the applied or the staged settings                           |

### Two sets of rules for a setting

A stored text and a resolved one are checked differently.

- **As written**, in `spec.ts` and `paths.ts` (`imageTemplateSchema`, `volumeTemplateProblem`, `pathTemplateProblem`):
  each reference stands for `x`, and the rest must fit the strict rule. A reference at the start of a path also stands
  for the leading `/`. Everything that was valid before is still valid, so stored specs needed no transform.
- **As resolved**, in `resolveSpecTemplates`: the strict rules (`imageRefSchema`, `SLUG_RE`, `absPathProblem`), and no
  container path mounted twice.

So `${{global.ROOT}}/media` can be staged while `ROOT` is `data`. The review then refuses it, because `data/media` is
not absolute.

### A deploy

`Engine.enqueue` (`engine/engine.ts`) resolves the applied settings and writes the deployment row.

1. With errors, the row is written as `failed` and nothing runs.
2. Otherwise `image_ref` gets the resolved name, normalized. `mounts` gets the resolved mounts, only when a mount has
   references.
3. The run reads `deploymentSpec`, so containers, volumes and networks are made from the resolved values.
4. An apply keeps the image that is already running when the resolved name is the same as the previous deployment's
   (`#resolveImage`). It compares resolved names. Comparing the written ones would keep the old image after a change
   of the variable.

**The commit of a GitHub build** is not always known when the deploy is queued: a build of the branch head picks it only
once it runs. `enqueue` then resolves the env and the mounts with a stand-in (`PENDING_SHA`) in place of
`${{SPACE_STATION_GIT_SHA}}`, keeps those in memory (`PendingCommit`), and stores the row without a commit. Once the
build has picked one, `#githubImage` puts it in both, stores them, and the run reads the row's mounts again. The stand-in
never reaches the database, Docker or an error message.

A rollback copies `spec`, `env`, `image_ref` and `mounts` from the deployment it goes back to. It resolves nothing.
The settings it restores are the written ones, so the references are back in the fields.

### A variable changes

Shared variables and a service's own are staged. Server-wide ones are saved at once. In both cases services change
only when the project is deployed.

`derivedRedeploys` (`engine/apply.ts`) finds the services without edits of their own whose resolved values would
differ from their latest deployment. `templateChanges` adds the image name and mounts:

```
Image             nginx:1.27 → nginx:1.28
Volume at /data   volume media-a → /data → volume media-b → /data
```

An entry whose text reaches a secret says only "resolved value changes". After a rollback, a service is listed only
once a staged edit changes what it resolves to, or a server-wide variable it reaches is saved after the rollback.
Otherwise the review would undo the rollback right away.

A changed image name or mount always needs a new container. A service with mounts is recreated, not started first.

### Who reads which form

| Reader                                                                              | Reads                                                     |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------- |
| The engine, drift, compose export, network recreate, Resources page                 | `deploymentSpec`: what the deployment resolved            |
| Deployment diffs, rollback preview, the review's settings diff                      | `deploymentSettings` or the spec: as written              |
| Volumes page, volume and project deletes, the shared-volume warning, the Files page | `mountResolver`, and `deploymentSpec` for what runs       |
| Update checks                                                                       | `resolveAppliedImage`, and `deploymentSpec` for what runs |
| Card and header                                                                     | `resolveTexts`, staged                                    |
| "Used by" of a server-wide variable, the canvas arrows                              | The written texts (`specTemplateTexts`)                   |

A server-wide variable that only an image name or a mount uses therefore counts as used: it cannot be removed, and its
"used by" list names the service.

### `variables.resolve`

The browser asks for references, not whole texts: each distinct reference of a table or a field once
(`referenceNames`), then puts the values in place itself (`resolvedTextView`). Typing around a reference asks nothing.

- **Target**: a service, the shared variables, the server-wide ones, or a `draft`, the New service dialog's service
  that the server does not have yet.
- **Answer** per text: `{ value, secret, errors }`. `value` is null when the text reaches a secret.
- **A draft** sends the plain values its texts reach, and only the names of its secrets (`draftResolveTarget`).
- **Limits**: 200 texts per call, 4096 characters each. References past the 200th in one table show as written.
- **Sent as a POST** (`hasLongInput` in `apps/web/src/lib/trpc.ts`, `allowMethodOverride` on the server), because a
  query's input is otherwise in its URL, which has a length limit.

### Copying a secret without showing it

`copyLater` in `apps/web/src/components/common.tsx`. A browser allows a copy only during the click, but the value has
to be fetched first.

- **HTTPS or localhost**: the clipboard is written at once with a `ClipboardItem` that holds a promise of the value.
  Safari needs this.
- **Plain HTTP on a LAN address**: there is no such API. The value is fetched, then copied with the older copy command.
  If the browser no longer counts the click, `CopyLaterButton` holds the value in memory for 30 seconds and asks for a
  second click.

### The masked edit

`VariableDialog` in `features/variables.tsx` fetches the value when it opens (`loadSecret`) and masks the textarea with
`-webkit-text-security`, so typing, pasting and reference completion still work. A browser without it shows a row of
dots that the eye button swaps for the textarea. If the fetch fails, the dialog says so and keeps the stored value
unless a new one is typed.

## Secrets: the rule to keep

**The browser gets a secret's value from `variables.reveal` and from nothing else.** Every place that shows a resolved
value has to ask whether the text reaches a secret, and leave the value out if it does.

| Place                                      | What it does instead                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| `variables.resolve`                        | `value: null, secret: true`                                            |
| Card, header, exposed ports, deployments   | The image name as written, and only the digest of the pulled image     |
| Review entries                             | "resolved value changes". Mount warnings use the written name          |
| Errors of a name or path that does not fit | "resolves to a secret value", never the value                          |
| Drift report                               | "Mounts differ from the deployment"                                    |
| Updates                                    | No image name in errors, and no versions when the tag itself is secret |
| Clean up                                   | The name as written, kept in `tracked_images.written` (migration 008)  |
| Compose export without secrets             | Asks for the value in the `.env` it describes                          |
| A deployment's error, steps and logs       | [Masked](why-down.md#what-is-masked), also a value made secret since   |

`secretTexts` looks at the applied **and** the staged settings. A secret that a staged edit makes plain still hides the
value it had.

## Where the code is

| Part                                           | Where                                                                                        |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| The resolver, `resolveText`                    | `packages/shared/src/variables.ts`                                                           |
| Image name and mounts: resolving and checks    | `packages/shared/src/templates.ts`                                                           |
| Rules for a text as written                    | `packages/shared/src/spec.ts`, `packages/shared/src/paths.ts`                                |
| Resolving on the server, telling secrets       | `apps/server/src/core/env.ts`                                                                |
| `deploymentSpec`, `deploymentSettings`         | `apps/server/src/core/records.ts`                                                            |
| The `mounts` column                            | `apps/server/src/db/migrations/006_deployment_mounts.sql`                                    |
| Redeploys caused by a variable, review entries | `derivedRedeploys`, `templateChanges` in `apps/server/src/engine/apply.ts`                   |
| Queueing a deploy, choosing the image          | `enqueue`, `#resolveImage` in `apps/server/src/engine/engine.ts`                             |
| `resolve`, `reveal`, `upsert`                  | `apps/server/src/trpc/routers/variables.ts`                                                  |
| The image name on the card and header          | `shownSource` in `apps/server/src/trpc/views.ts`                                             |
| Who uses a server-wide variable                | `globalUses` in `apps/server/src/core/global-vars.ts`                                        |
| Canvas arrows from references                  | `apps/server/src/core/references.ts`                                                         |
| Showing resolved and written text              | `apps/web/src/features/reference-text.tsx`                                                   |
| What to ask for, putting values in place       | `apps/web/src/lib/resolved-references.ts`                                                    |
| The fields that take references                | `ReferenceInput` in `apps/web/src/features/variable-suggest.tsx`                             |
| The table, the row, the edit dialog            | `apps/web/src/features/variables.tsx`                                                        |
| Copying a value that is still being fetched    | `copyLater`, `CopyLaterButton` in `apps/web/src/components/common.tsx`                       |
| The image step of the New service dialog       | `apps/web/src/features/new-service-dialog.tsx`                                               |
| The mount fields                               | `mounts-editor.tsx`, `volume-picker.tsx`, `host-folder-input.tsx` in `apps/web/src/features` |

The components in `reference-text.tsx`:

| Component       | Use it for                                                                    |
| --------------- | ----------------------------------------------------------------------------- |
| `ReferenceText` | A value that is shown and not edited: resolved, the reference on hover        |
| `ShownSource`   | An image name the server already resolved, as written on hover                |
| `ResolvedLine`  | The line under a field that edits a text with references                      |
| `WrittenText`   | Where the text itself is the subject, as in the review: chips, value on hover |

## How it was built

| When       | Commit    | What                                                                                                  |
| ---------- | --------- | ----------------------------------------------------------------------------------------------------- |
| 2026-12-17 | `14fcebf` | The feature: secrets, shown values, references in the image name and mounts, migration 006            |
| 2026-12-17 | `f02516d` | The Secret switch turns on for a name that looks like a secret's                                      |
| 2026-12-23 | `34d77ec` | Code review: `secretTexts` and most of the table above, POST for `variables.resolve`, `projectInputs` |
| 2026-12-25 |           | The commit of a branch-head build reaches the mounts too                                              |

It was planned and built in three steps, each with its tests: secrets, then resolving for the browser, then references
in the image name and mounts.

**Shown values were turned around before shipping.** In the first version a label showed the written text and the
value came on hover. The owner tried it and found `nginx:${{shared.NGINX_VER}}` under a service's name, and
`V:${{shared.NGINX_VER}}-rc` in the table, strange to read. It became the rule above: the value on the label, the
written text on hover and in the field.

**What went wrong on the way**, and what guards against it now:

- **The suggestions loaded with the sheet.** The fields asked for `variables.suggestions` as the sheet opened, in the
  same batch as the service, and held the sheet up. They now load once a text has `${{` (`typingReference`).
- **The query outgrew its URL.** With many references, or a long draft value, `variables.resolve` was never sent as a
  GET. It is a POST now, and a failed query shows as an error instead of loading forever.
- **Secrets came out in places that resolve on their own**: deployments, drift, update errors, the clean-up list. The
  first version hid them in `variables.resolve` and on the card only. `secretTexts` is the one test for it now.
- **One input per service.** Resolving each service of a project made the whole project's input again each time.
  `projectInputs` makes it once.
- **The commit reached the env, not the mounts.** A branch-head build mounted `/cache/<space-station-git-sha-…>` and
  asked for a redeploy after every deploy. Found while writing this page.

### Decisions

| Decision                                                        | Why                                                                                          |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Settings keep the text, deployments keep the result             | A rollback, a drift check and an export must not change because a variable did               |
| `mounts` is NULL without references                             | Old rows need no backfill: they read their spec as before                                    |
| Any variable may be used in an image name or mount, secrets too | The owner's choice: no special case. What it resolves to is hidden instead                   |
| A secret is prefilled masked, not replaced blind                | The owner's choice. Changing one character should not mean typing it all again               |
| A reference to a secret says "Secret", without the value        | The owner's choice. Looking at a value stays a deliberate, audited action                    |
| The review shows the text as written                            | The text is the edit. `nginx:1.27` → `nginx:${{shared.V}}` would otherwise read as no change |
| The browser resolves references, not whole texts                | One query per table, and none while typing around a reference                                |
| Shown values use the staged settings                            | They answer "what does the next deploy get", as the fields do                                |

## Known limits

- **A commit does not fit in a volume name.** `${{SPACE_STATION_GIT_SHA}}` is 40 characters, a volume name at most 32.
  Use it in a path instead.
- **Before the first deploy there is no commit.** The review resolves `${{SPACE_STATION_GIT_SHA}}` as empty until then,
  so it checks `/cache/${{SPACE_STATION_GIT_SHA}}` as `/cache/`.
- **The card shows the staged image name**, as it always did for a staged edit. Deployments show what runs.
- **The delete dialog names volumes with staged values.** With a staged edit of a shared variable, it can name another
  volume than the one deployed. The server deletes the volumes that were deployed.
- **A secret in an image name is visible in Docker.** `docker image ls` on the server shows the resolved tag. Space
  station hides it only in its own pages, logs and exports.
- **In the New service dialog**, an image name that reaches a secret is not pulled or read. Its ports and folders are
  entered by hand. Docker Hub suggestions and the tag picker are off for any name with references.
- **Duplicate copies a volume name with references as written**, so the copy shares that volume. See
  [duplicate.md](duplicate.md).

## Changing it

- **Let another setting take references.** Loosen its schema with a rule for the written text, add it to
  `specTemplateTexts` and `resolveSpecTemplates`, store its resolved value with the deployment (a new column and
  migration) and put it back in `deploymentSpec`. Add its entry to `templateChanges`, or a changed variable redeploys
  nothing. Use `ReferenceInput` and `ResolvedLine` for the field.
- **Read a deployment's settings.** Use `deploymentSpec` for what Docker sees, `deploymentSettings` to compare or show
  edits. Using the wrong one passes every test without references.
- **Show a resolved value.** On the server, check it with `secretTexts` first. In the web app, use the components
  above. Do not print a spec's image name or mount directly.
- **Resolve in a loop over services.** Pass `inputs` from `projectInputs`.
- **Report an error with a resolved value in it.** Errors are stored with the deployment and sent to the browser. Say
  "a secret value" when `input.isSecret` says so.
- **Call `variables.reveal`** only for something the user clicked, with the right `purpose`.
- **A new built-in** goes in `BUILTIN_VARIABLES` and `builtinsFor`. If it is known only while a deploy runs, as
  the commit is, it needs a stand-in that is replaced in the env and in the mounts (`PendingCommit`).

## Tests

| File                                                    | Covers                                                                                                     |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `packages/shared/test/resolve-text.test.ts`             | `resolveText` in each scope, what it reached, its errors                                                   |
| `packages/shared/test/templates.test.ts`                | The rules for written and resolved texts, errors that name no secret                                       |
| `apps/server/test/unit/variables-validation.test.ts`    | `variables.resolve`, for a service and a draft; `upsert` keeping a value                                   |
| `apps/server/test/unit/global-vars.test.ts`             | Server-wide values in an image and mounts: redeploys, uses, the run spec, hidden secrets; `reveal`'s audit |
| `apps/server/test/unit/usage.test.ts`                   | A volume told by its resolved name, applied, staged and deployed                                           |
| `apps/server/test/unit/service-card.test.ts`            | The image name on the card, and as written for a secret                                                    |
| `apps/server/test/unit/engine-build-secrets.test.ts`    | The commit in a mount: a branch head, a pinned one, a build that fails before it has one                   |
| `apps/server/test/unit/web-resolved-references.test.ts` | What the browser asks for, putting values in place                                                         |
| `apps/server/test/unit/web-mount-pickers.test.ts`       | Lower-casing a volume name outside its references                                                          |
| `apps/server/test/docker/deploy.test.ts`                | "references in the image name and mounts": a real deploy, a changed variable, a rollback                   |
| `e2e/staged-shell.spec.ts`                              | Copy and edit of a secret, resolved rows and header, completion in the image field                         |

Hidden secrets are also tested where each is shown: `update-checks`, `ports-exposed`, `reconciler` (drift),
`cleanup-secret-names` and `compose-export`, all in `apps/server/test/unit`.

```bash
npx vitest run --project unit resolve-text templates variables-validation global-vars usage service-card engine-build-secrets web-resolved-references web-mount-pickers
npx vitest run --project docker apps/server/test/docker/deploy.test.ts -t "references in the image name and mounts"
npm run build && npx playwright test --project staged-shell
```

In e2e, move the mouse to a tooltip's trigger through a neutral spot, as the `hover` helper of that test does. A tooltip
stays open while the pointer could be on its way to it, and no other one opens meanwhile.
