# Development

How to run, change and test Space station. [architecture.md](architecture.md) explains how it works inside;
[server-setup.md](server-setup.md) covers running it on a server.

## Setup

You need Node 26, Docker (Docker Desktop on a Mac works) and, for the end-to-end tests, Google Chrome.

```bash
npm install
npm run dev
```

`npm run dev` starts both dev servers:

- **API**: `npm run dev -w @space-station/server`, on `127.0.0.1:3000`. `node --watch` runs `src/main.ts` directly and
  restarts on every saved file. It reads `apps/server/.env` when there is one. While no admin account exists, it
  prints a one-time setup token to stderr; the setup page asks for it.
- **Web**: `npm run dev -w @space-station/web`, Vite on <http://localhost:5173>. It forwards `/api` (HTTP and WebSocket) to
  `SPACE_STATION_API_URL`, by default `http://127.0.0.1:3000`.

Both can run on their own, e.g. the API in one terminal and Vite in another. `.claude/launch.json` has `space-station-dev`
(runs `npm run dev`) and `space-station-dev-attach` (opens an already running <http://localhost:5173>).

The dev instance keeps its data in `apps/server/data`: `space-station.db`, `master.key`, `space-station.lock`,
`backups/`, `deployments/` and `volumes/`, the folders of its service volumes. Its Docker objects carry its own
instance id. `npm run dev:reset` lists them and its volumes' folders, `npm run dev:reset -- --yes` removes them, and
`-- --yes --data` also deletes `apps/server/data`, so the next start begins with a new setup. Files a container wrote
as root are removed through a root helper container that mounts the folder by its path, so only when Docker sees the
data dir at the same path: with `SPACE_STATION_HOST_DATA_DIR` set to another path, dev-reset leaves such a folder and
says why (remove it with `sudo`).

Service volumes are folders in the data dir, each a Docker volume bound to its folder, so Docker must see the data dir
at the same path. On Docker Desktop that means a shared folder (Settings → Resources → File sharing): `/Users`,
`/Volumes`, `/private`, `/tmp` and `/var/folders` are shared by default, which covers a checkout in your home folder and
the tests' temp folders. Elsewhere a deploy that creates a volume fails with "Volumes cannot be created" and says so,
as does a banner on the Volumes page. A Docker daemon on another machine (`DOCKER_HOST`) cannot use these folders. On
Linux, where the dev server runs as your user, the Volumes page shows "at least" for a volume with folders a container
made for another user (a database's 0700 data folder): Space station measures sizes in its own process, which reads
everything only as root, as in production.

## Environment variables

All are optional, and an empty value counts as not set. `config.ts` reads them, except `SPACE_STATION_DOCKER_PREFIX`
(`core/naming.ts`), `SPACE_STATION_SETUP_TOKEN` (`bootstrap.ts`) and `SPACE_STATION_SELF_CONTAINER`
(`docker/self.ts`).

| Variable                                                          | Default                                           | What it does                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                        | (development)                                     | `production` changes the defaults below and serves the built web app                  |
| `SPACE_STATION_DATA_DIR`                                          | `/data` in production, else `apps/server/data`    | Database, master key, backups, deployment logs, volumes' folders                      |
| `SPACE_STATION_HOST_DATA_DIR`                                     | from its container's mount, else the data dir     | The data dir as Docker sees it (absolute), for the volumes' folders                   |
| `SPACE_STATION_MASTER_KEY_FILE`                                   | `<data dir>/master.key`                           | The key that encrypts variables and tokens                                            |
| `SPACE_STATION_HOST`, `SPACE_STATION_PORT`                        | `0.0.0.0` in production, else `127.0.0.1`; `3000` | Where the API listens                                                                 |
| `SPACE_STATION_WEB_DIST`                                          | `apps/web/dist` in production                     | The built web app to serve                                                            |
| `SPACE_STATION_ALLOWED_HOSTS`                                     | (none)                                            | Comma-separated host names accepted in the Host header, besides IPs and localhost     |
| `SPACE_STATION_LOG_LEVEL`                                         | `info` in production, else `debug`                | Pino log level                                                                        |
| `SPACE_STATION_DOCKER_HOST`, `DOCKER_HOST`                        | the local socket                                  | Which Docker daemon to use                                                            |
| `SPACE_STATION_DOCKER_PREFIX`                                     | `space-station`                                   | Prefix of Space station's own objects, built images and service volumes' Docker names |
| `SPACE_STATION_CADDY_CONTAINER`                                   | `<prefix>-caddy`                                  | Name of the proxy container                                                           |
| `SPACE_STATION_CADDY_HTTP_PORT`, `SPACE_STATION_CADDY_HTTPS_PORT` | `80`, `443`                                       | Host ports of the proxy; set others on a Mac to keep 80/443 free                      |
| `SPACE_STATION_ACME_CA`                                           | Let's Encrypt production                          | ACME directory URL, e.g. Let's Encrypt staging                                        |
| `SPACE_STATION_AUTO_CLEANUP`                                      | on in production, else off                        | `1` schedules the automatic cleanup in development too                                |
| `SPACE_STATION_SETUP_TOKEN`                                       | random                                            | A fixed setup token (the tests use it)                                                |
| `SPACE_STATION_SELF_CONTAINER`                                    | the container's hostname                          | Space station's own container, which joins the internal network so Caddy reaches it   |

## Commands

| Command                                  | What it does                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `npm run check`                          | Biome (lint and format check) and `tsc` in shared, server, web and e2e                     |
| `npm run format`                         | Biome with `--write`: fixes formatting and safe lint issues                                |
| `npm test`                               | Unit tests (Vitest project `unit`)                                                         |
| `npx vitest run --project unit <file>`   | One unit test file                                                                         |
| `npm run test:docker`                    | Integration tests against the local Docker daemon (slow)                                   |
| `npx vitest run --project docker <file>` | One Docker test file                                                                       |
| `npm run test:e2e`                       | Builds the web app, then all Playwright specs                                              |
| `npx playwright test --project <name>`   | One e2e project and the projects it depends on (build the web app first)                   |
| `npm run smoke`                          | Boots a throwaway instance and checks `/api/health`                                        |
| `npm run build`                          | Builds the web app into `apps/web/dist`                                                    |
| `npm run dev:reset`                      | Lists (and with `-- --yes` removes) the dev instance's Docker objects and volumes' folders |

## Code conventions

### TypeScript that Node can run

The server runs its TypeScript source directly (Node's type stripping); `tsc` only checks types. So:

- Use erasable syntax only: no `enum`, `namespace`, parameter properties (`constructor(private x)`) or
  `import x = require()`. `tsconfig` sets `erasableSyntaxOnly`, so `npm run check` catches them, but the unit tests
  would not: Vitest compiles them happily. `npm run smoke` boots the real thing.
- Relative imports carry the `.ts` extension: `import { x } from './foo.ts'`. Inside `apps/server`, use
  `#/dir/file.ts` for `src/dir/file.ts`.
- Type-only imports use `import type` or inline `type` (`verbatimModuleSyntax`).
- The web app is bundled by Vite and imports with `@/…`. Web modules that the unit tests load (pure helpers such as
  `features/metrics-ticks.ts`) must not import anything from the web app or the browser.

### Style

- Biome 2 (`biome.json`): 2 spaces, line width 110, single quotes, no semicolons; it formats Markdown too. Run
  `npm run format`, or `npx biome check --write <files>`, before `npm run check`.
- Biome skips `apps/web/src/components/ui` (shadcn/ui as generated) and `feedback-*.md`.
- Comments explain why, in plain sentences. Exported functions and classes have a doc comment saying what they do and
  what they guarantee.
- TypeScript is strict, with `noUncheckedIndexedAccess`.

### Server patterns

- Functions take `app: App` first and reach the database, Docker and the bus through it.
- Before changing or removing any Docker object, check `isOurs(labels, app.instanceId)`; filter lists with
  `instanceFilter()`. Label every object you create (`baseLabels` in `docker/labels.ts`). The only exceptions are in
  `engine/cleanup.ts`: images Space station pulled itself (`tracked_images`), and the two options of the manual
  clean-up the admin confirms (build cache, dangling images). Don't add others. Even there, nothing is forced, Docker's
  prune endpoints for images, networks and volumes are never called, and each removal is checked again right before it
  happens.
- Run child processes through `run()` in `security/spawn.ts`: argv only, no shell, explicit environment.
- After changing data a page shows, call `app.bus.change({ kind: … })`, and make sure `apps/web/src/lib/live.ts`
  refetches the right queries for that kind.
- Record user actions that change things in the audit log (`audit(app.db, …)` in `db/audit.ts`).
- Pass anything that may contain a secret through a redactor (`createRedactor` in `security/redact.ts`) before it
  reaches a log or an error message. For what a deployment writes, that is `deploymentMask` (`core/env.ts`), as it is
  stored and again where it is shown.
- In tRPC routers, throw with `fail(message, code)` or `notFound(what)` (`trpc/init.ts`). `DockerUnavailableError`
  becomes `PRECONDITION_FAILED`.
- Logic that the browser and the server both need (validation, diffs, status) goes in `packages/shared`.

### Web patterns

- A failed request's toast is `toastError(e)` (`lib/toast-error.ts`), and a toast that says several things gives its
  lines to `toastLines` (`lib/toast-lines.ts`): Sonner runs the lines of a string joined with `'\n'` together.
- A dialog or sheet with no Radix Trigger of its own spreads `useReturnFocus()` on its Content, so closing it gives
  the focus back to what opened it rather than to `<body>`.
- A dialog that stays mounted while closed closes itself in the callbacks of its `mutate(…)` call, not in the
  mutation's own `onSuccess`, and resets the mutation when it opens (`useOnOpen()`, `hooks/use-on-open.ts`). A save it
  was closed on then cannot close it once it is open again. The toast stays in the mutation's `onSuccess`, as what was
  sent is saved all the same. One that also opens a page, or hands what it made to a caller, calls
  `useLetGoOnClose(open, save)` (`hooks/use-let-go-on-close.ts`): a save it was closed on then does neither.
- A form that shows why the server refused it calls `useForgetOnEdit(reset, edits, pending)`
  (`hooks/use-forget-on-edit.ts`), so the refusal goes once what it is about is edited.
- A field that says what is wrong with it only once it was left takes `useLeftField()` (`hooks/use-left-field.ts`)
  for its "left" state, so the line it shows never moves the button whose click left it.
- A list editor (port mappings, mounts, chips) calls `removed` of `useRowFocus()` (`hooks/use-row-focus.ts`) after a
  remove, so the focus goes to the row that takes the removed one's place, or to the Add button, not to the top of the
  sheet. Rows whose fields remember something (text that is no number yet) take their React keys from `useRowKeys()`
  (`hooks/use-row-keys.ts`).
- A menu (a context menu, or a "…" button's) whose items open a sheet or a dialog spreads `useMenuActions(returnTo)`'s
  `contentProps` on its Content and hands those items' actions to `later` (`hooks/use-menu-actions.ts`): they run once
  the menu has closed and the focus is back on `returnTo()`, which the sheet or dialog then gives it back to. An item
  that must act in the click itself (a link, a copy to the clipboard) acts in onSelect.
- Inside a part that lets the pointer through (`pointer-events-none`), take it back with
  `pointer-events-auto-unless-modal` (`styles.css`), not `pointer-events-auto`: that one would keep the element
  clickable under an open menu, whose closing click would then also act on it.

### UI text

The owner prefers a simple, quiet interface: show information when it is needed, not all the time.

- A label names a thing; it does not explain it. A page, a section or a field has no description by default.
- An explanation that helps only sometimes goes behind an info button: `info` on `PageTitle`, `Section` and the
  service sheet's `SectionCard`, `LabelInfo` for a field, `InfoTip` elsewhere (`components/common.tsx`). The button
  is the heading's or the label's sibling, never inside it, so the heading's and the field's names stay their text.
  `LabelInfo` keeps the text as the field's accessible description too. Hover, a tap, Enter, or reaching it with Tab
  opens the text; a focus the user did not move there (a dialog's autofocus, focus given back after a menu) does not,
  so a dialog never opens with a tooltip that takes its first Escape (`useTapTooltip`). In e2e, `expectInfo` reads it.
- A control that cannot act and has a reason is `BlockedButton` (or `RowAction` in a table row): `aria-disabled`,
  not `disabled`, because a disabled button shows no tooltip. It is the same element blocked or not, so a button that
  blocks itself as it is pressed keeps the focus. It is dimmed, and the reason is in a tooltip a tap opens too and in
  an sr-only description. A menu item gives its reason as a `title` and a description instead.
- Warnings and state stay visible (what differs, what is risky, what a delete loses, an exposure past the
  firewall), in one sentence, only while the state holds.
- A placeholder shows the format. An empty state is one line and the action (`EmptyHint`). One fact appears once on
  a screen.
- A setting with `${{…}}` references shows, where it is shown and not edited (a card, a header, a table row), what it
  resolves to, with the reference on hover (`features/reference-text.tsx`). The text as written is the field's that
  edits it, and the review's, whose edit is the text.
- Before removing or rewording a string, search `e2e/` and `apps/server/test/unit` for it: tests read the accessible
  descriptions, so a reason that leaves the screen stays reachable for screen readers.

## Recipes

- **A new API call**: add a procedure to the router in `apps/server/src/trpc/routers/`, using `protectedProcedure`
  and a zod input. A new router is registered in `trpc/router.ts`. The web calls it with TanStack Query:
  `useQuery(trpc.<router>.<proc>.queryOptions(input))` or `useMutation(trpc.<router>.<proc>.mutationOptions())`.
- **A new page**: the component in `apps/web/src/pages/`, and its route in `router.tsx` with
  `lazyRouteComponent(() => import('@/pages/…'), 'XPage')`, never a direct import, so its code is a chunk of its own. A
  heavy part of a page uses `lazyPart` (`lib/code-chunks.ts`) inside a Suspense and an error boundary (as `ChunkTab` in
  `features/service-sheet.tsx`), because its file can be missing after an upgrade.
- **A new service setting**: the schema in `packages/shared/src/spec.ts`, with a default (`defaultSpec` and the
  parse fill it in); the
  diff label and whether it applies live in `packages/shared/src/diff.ts`; the container in
  `apps/server/src/engine/spec-to-container.ts`; what drift compares in `engine/drift.ts`; the compose export in
  `engine/compose.ts`; the form in `apps/web/src/features/service-settings.tsx`, placed on a tab in
  `features/service-tabs.tsx` (a new section also needs its tab in `CHANGE_TAB`, `lib/service-tabs.ts`); and tests
  for each. A change counts as `restart` in the diff exactly when it changes `containerFingerprint`
  (`apps/server/test/unit/spec-ports.test.ts` checks this for the port mappings, HTTP addresses and capabilities):
  a list Docker takes as a set is compared as one in both (`sameSpec`, `advancedOf` in `diff.ts`).
- **A setting that changes shape**: transform each old shape where the spec is parsed (`serviceSpecObject`), so
  applied specs, drafts and deployment snapshots that an earlier build stored keep loading. Put new limits on the
  inputs (`specSectionSchema`, `services.create`), never on what loads.
- **A schema change**: a new `apps/server/src/db/migrations/NNN_name.sql` with the next number per change, and its
  hash in `apps/server/test/unit/migrations-frozen.test.ts`. Never edit a migration that is in the repository,
  `001_init.sql` included: a database applies each file once, so an install would keep its old schema.
- **A new notification event or channel type**: the steps are in [notifications.md](notifications.md#extending-it).
- **A new e2e spec**: `e2e/<name>.spec.ts` plus a project for it in `playwright.config.ts` with its dependencies
  (usually `auth`) and `storageState: AUTH_FILE`. The config refuses to load while a spec has no project.

## Testing

| Kind   | Where                                           | Runs against                                        |
| ------ | ----------------------------------------------- | --------------------------------------------------- |
| unit   | `packages/shared/test`, `apps/server/test/unit` | pure code, fakes; also the web app's pure helpers   |
| docker | `apps/server/test/docker`                       | a real instance (`harness.ts`) and the local Docker |
| e2e    | `e2e/*.spec.ts`                                 | a throwaway instance on port 3917, in Google Chrome |
| smoke  | `npm run smoke`                                 | a real boot of `main.ts`                            |

- **Unit tests** cover the shared package, the server's logic and the web app's pure helpers (those tests live in
  `apps/server/test/unit` and import `../../../web/src/…`).
- **Docker tests**: `harness.ts` boots a real instance with its own temp data folder and instance id, and signs in
  through the API. Vitest gives each run its own `SPACE_STATION_DOCKER_PREFIX`. Files run one at a time, with 5-minute
  timeouts. The GitHub tests need network access. Use `findFreePorts()` for host ports. Volumes are the server's and
  share that prefix, so give each test's volumes names of their own (with the test's project slug or tag). Closing an
  instance removes its temp folder with the volumes' folders; files a container wrote as root (on Linux) go through
  a helper container (`removeLocalFolder` in `docker/folder-helper.ts`).
- **End-to-end tests**: `e2e/server.ts` starts a throwaway instance on the fixed port 3917 with a fixed setup token and
  account (`e2e/fixtures.ts`; they exist only on that instance). Specs depend on each other through Playwright
  projects (auth → deploy → rollback → delete, and so on; see the comment in `playwright.config.ts`). They run with
  one worker. The fixed port means one e2e run at a time; a busy port means an earlier run is still going or was cut
  short. `e2e/global-teardown.ts` and `e2e/instance.ts` remove what a run created. The instance answers the DNS
  providers' APIs itself and refuses every token, so no run saves a DNS key (one would also build the proxy image
  with the DNS modules); a spec that needs a key in a list answers that query in the browser (`stubQuery` in
  `e2e/helpers.ts`; `failQuery` for a list that does not load, or with `'NOT_FOUND'` for a lookup that finds
  nothing; `endStubs` before reading the server's own data), and `domains-cards` answers the key's save there too.
  `stubQuery` may answer with a function of the query's input, as `dialog-forms` does for the host folder field's
  `hostFolders.list`, one listing per path. `dialog-forms` answers the New service dialog's image pulls in the
  browser too (`stubImagePull`: the `images.pull` subscription of one image, with progress, a fallback warning or an
  error, held until a promise settles if asked; the rest of the WebSocket goes to the server), so it needs no
  registry. Call it before the page loads. The specs that deploy pull for real through `stageImageService`.
  A request with only stubbed queries never reaches the server, so a stubbed `github.*` query asks GitHub nothing:
  `dialog-forms` answers the repository suggestions and lookups that way (with and without a token connected), and
  the specs that use the real GitHub (`github` lists a public repository's branches, the GitHub test of
  `ui-coverage` builds one) stub `github.ownerRepos`, so they ask GitHub only about that repository.
- Tests must never bind host ports 80, 443 or 5432, which other software on a developer's machine may use.

Which tests to run:

| You changed                                    | Run                                                 |
| ---------------------------------------------- | --------------------------------------------------- |
| anything                                       | `npm run check` and `npm test`                      |
| server startup, imports, new TypeScript syntax | also `npm run smoke`                                |
| the engine, Docker calls, Caddy, networking    | also the related `npm run test:docker` files        |
| UI flows                                       | also the related e2e project, or `npm run test:e2e` |

## The published image

`.github/workflows/publish-image.yml` builds `deploy/Dockerfile` on every push to `main` and publishes it to
`ghcr.io/<owner>/<repository>` as `1.<n>`, `1` and `latest`, where `<n>` is the workflow's run number: it only goes
up, and a failed run uses up its number too. Re-running a run keeps its number, so it publishes the same version again
and points `1` and `latest` back at it. To move to 2.x, set `MAJOR` in the workflow; the run number carries on. The web stage of the Dockerfile runs on the building machine's own CPU (`--platform=$BUILDPLATFORM`), so
its `node_modules` suit that CPU, not the image's: copy only plain files, such as `dist`, out of it.

## Troubleshooting

- **A deploy in the dev instance says "Deployment cancelled: Space station is shutting down".** Saving a server file
  makes `node --watch` restart the API, which cancels running deployments. Redeploy once you are done editing.
- **Vite hangs before it listens.** A killed Vite leaves lock files in `apps/web/node_modules/.vite/lock/` with its
  process id. Remove one only when that process no longer runs. To find running Vite processes, anchor the pattern:
  `pgrep -f 'node_modules/.bin/vite$'` (without `$` it also matches Vitest).
- **Port 3917 is in use when the e2e tests start.** Another e2e run is going, or one was cut short and its
  `node e2e/server.ts` still runs. Stop that process with SIGTERM: it then removes its Docker objects and data. When
  it was killed outright, the state file (`e2e/instance.ts`) lets the global teardown or the next start clean up.
- **The detected LAN IP is 192.168.65.x.** That is Docker Desktop's VM on a Mac. Set the server LAN IP in Settings.
- **Every volume shows "bound elsewhere" on Docker Desktop.** Its volume list (`docker volume ls`, dockerode's
  `listVolumes`) gives a bind volume's folder under `/host_mnt/…`, the path its VM sees, while `docker volume inspect`
  gives the path it was created with. Code that compares a listed volume's `Options.device` with a folder must pass
  the volume through `listedVolume()` (`core/volume-storage.ts`) first, as `core/volume-list.ts` does.
- **"Volumes cannot be created: Docker finds no check file in …"** or a deploy error that Docker could not mount the
  folder of a volume: Docker Desktop does not share the data dir. Add it, or a folder above it, under Settings →
  Resources → File sharing, or keep the checkout under your home folder.
- **"Docker is unavailable"**: Space station could not reach the daemon; it retries every 10 seconds until it first
  connects, and every few seconds when Docker goes away later. Check Docker is running and `DOCKER_HOST`.
- **"Another Space station is running on the data folder …"**: a dev server already runs on this checkout, or the last
  one is still shutting down (up to 10 seconds).
- **Leftover Docker objects** from tests carry `space-station.managed=true` and a test instance id or prefix. Remove only those,
  never objects without Space station's labels.
