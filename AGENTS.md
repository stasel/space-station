# AGENTS.md

Instructions for coding agents working in this repository. Read this first, then the doc for your task.

## What this is

Space station is a control panel for the Docker services on one server, used on a LAN. You create services from a
Docker image or a GitHub repository, stage changes, review them and deploy. Deploys are health-checked, switch over
without downtime where they can, and roll back on their own. Space station calls the Docker Engine API directly (no
compose) and only touches Docker objects carrying its own labels, besides the images it pulled itself and what an admin
confirms in the manual clean-up.

- Node 26 runs the server's TypeScript directly (type stripping): there is no server build.
- npm workspaces: `packages/shared` (`@space-station/shared`), `apps/server` (`@space-station/server`), `apps/web` (`@space-station/web`),
  plus `e2e`.
- Server: Fastify 5, tRPC 11 (HTTP, plus one WebSocket for subscriptions), `node:sqlite`, dockerode.
- Web: React 19, Vite 8, Tailwind v4, shadcn/ui, TanStack Router and Query, Recharts.

## Read next

| For                                                         | Read                                           |
| ----------------------------------------------------------- | ---------------------------------------------- |
| what the product does, the commands, the security model     | [README.md](README.md)                         |
| how it works inside, with a code map per feature            | [docs/architecture.md](docs/architecture.md)   |
| setup, env vars, conventions, recipes, tests, dev problems  | [docs/development.md](docs/development.md)     |
| running it on a server, ports, DNS names, backups           | [docs/server-setup.md](docs/server-setup.md)   |
| GPUs: how they work, why they were built so, limits         | [docs/gpus.md](docs/gpus.md)                   |
| notifications: how they work, extending them, their history | [docs/notifications.md](docs/notifications.md) |
| Depends on: its rules, how it is built, the decisions       | [docs/depends-on.md](docs/depends-on.md)       |
| the Resources page: how it works, how it was built          | [docs/resources.md](docs/resources.md)         |
| the Files page: how it works, how it was built, its rules   | [docs/files.md](docs/files.md)                 |
| image updates: how they work, how they were built           | [docs/image-updates.md](docs/image-updates.md) |
| the Terminal tab: how it works, how it was built, limits    | [docs/terminal.md](docs/terminal.md)           |
| Compose and docker run import: what maps, how it was built  | [docs/import.md](docs/import.md)               |
| Duplicate: what a copy gets, other projects, why no move    | [docs/duplicate.md](docs/duplicate.md)         |
| variables: references, secrets, what is shown where         | [docs/variables.md](docs/variables.md)         |
| server metrics: how it is read, disks nearly full, limits   | [server-metrics.md](docs/server-metrics.md)    |
| why a service is down: the reason, its log lines, masking   | [docs/why-down.md](docs/why-down.md)           |

Source files have doc comments on what they do and why; read the comment at the top of a file and above a function
before changing it.

## Where things are

| Looking for                               | Go to                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| the service spec (every setting)          | `packages/shared/src/spec.ts`                                            |
| diffs, live vs restart, start-first rule  | `packages/shared/src/diff.ts`                                            |
| validation, statuses, variable references | `packages/shared/src/validators.ts`, `status.ts`, `variables.ts`         |
| startup order, timers                     | `apps/server/src/bootstrap.ts` (entry: `main.ts`, config: `config.ts`)   |
| the API                                   | `apps/server/src/trpc/router.ts` → `trpc/routers/*.ts`                   |
| database schema (a new file per change)   | `apps/server/src/db/migrations/NNN_name.sql`, applied by `db/migrate.ts` |
| the data folder's lock                    | `apps/server/src/db/data-lock.ts`                                        |
| reading and writing projects, services    | `apps/server/src/core/records.ts`, `core/specs.ts`                       |
| staged changes and apply                  | `apps/server/src/engine/apply.ts`                                        |
| deleting a project, its delete preview    | `apps/server/src/engine/projects.ts`, `trpc/routers/projects.ts`         |
| project, service, network, volume locks   | `apps/server/src/engine/locks.ts` (`withProjectLocks`, `KeyedMutex`)     |
| deploys, start/stop, delete, recovery     | `apps/server/src/engine/engine.ts`                                       |
| spec → Docker container options           | `apps/server/src/engine/spec-to-container.ts`                            |
| health gate, networks and names, ports    | `engine/health.ts`, `engine/infra.ts`, `engine/ports.ts`                 |
| drift detection, compose export           | `engine/drift.ts`, `engine/compose.ts`                                   |
| names of containers, networks, volumes    | `apps/server/src/core/naming.ts`                                         |
| who uses a shared network or a volume     | `apps/server/src/core/usage.ts`, `trpc/routers/infra.ts`                 |
| a user's or member's staged/leaving pill  | `apps/web/src/lib/usage.ts` (Volumes and Networks pages)                 |
| network address rules, the halves         | `packages/shared/src/network.ts`                                         |
| network settings: checks, state, members  | `apps/server/src/engine/networks.ts`, `engine/locks.ts`                  |
| recreating a network, resuming at start   | `apps/server/src/engine/network-recreate.ts`, `trpc/routers/infra.ts`    |
| the Network section, the Networks sheet   | `features/network-settings.tsx`, `lib/network-settings.ts` (web)         |
| the Networks page, its two tables         | `apps/web/src/pages/networks.tsx`, `lib/network-settings.ts` (`listed*`) |
| a service's addresses (Networking tab)    | `engine/networks.ts` (`serviceAddresses`), `trpc/routers/services.ts`    |
| volume folders, the storage check         | `apps/server/src/core/volume-storage.ts`, `engine/infra.ts`              |
| volume states and sizes (`volumes.*`)     | `core/volume-list.ts`, `core/volume-sizes.ts`, `trpc/routers/infra.ts`   |
| volume backup downloads                   | `apps/server/src/docker/volume-backup.ts`, `http/backup-download.ts`     |
| the Volumes page                          | `apps/web/src/pages/volumes.tsx`, `lib/volumes.ts`                       |
| a volume's files: list, read, write       | `apps/server/src/docker/volume-files.ts` (`app.files`, a helper each)    |
| a save, a new file, a rename, a delete    | `apps/server/src/engine/file-saves.ts`, `trpc/routers/files.ts`          |
| a file's history, the YAML and JSON check | `apps/server/src/core/file-history.ts`, `core/file-syntax.ts`            |
| file path rules, limits, the line diff    | `packages/shared/src/files.ts`, `text-diff.ts`                           |
| the Files page: tree, editor, history     | `pages/volume-files.tsx`, `features/file-*.tsx`, `lib/files.ts` (web)    |
| the Resources page, its hints and totals  | `pages/resources.tsx`, `lib/resources.ts`, `trpc/routers/metrics.ts`     |
| the Metrics tab, its live 10m range       | `features/metrics.tsx`, `metrics-ticks.ts` (web), `metrics/live.ts`      |
| the server's load, its disks, nearly full | `apps/server/src/metrics/host.ts` (`app.hostMetrics`), `system.load`     |
| the System page's Server section, alerts  | `features/server-load.tsx`, `metric-charts.tsx`, `value-chart.tsx` (web) |
| the mounts editor, "How volumes work"     | `features/mounts-editor.tsx`, `lib/mount-drafts.ts` (web)                |
| a mount's volume field (pick or create)   | `apps/web/src/features/volume-picker.tsx`, `lib/volume-picker.ts`        |
| host folder lookups (`hostFolders.*`)     | `docker/host-folders.ts`, `trpc/routers/host-folders.ts`                 |
| the host folder field, its Missing line   | `apps/web/src/features/host-folder-input.tsx`, `lib/host-folders.ts`     |
| absolute path rules (mounts, lookups)     | `packages/shared/src/paths.ts`                                           |
| the folder helper, own container lookup   | `apps/server/src/docker/folder-helper.ts`, `docker/self.ts`              |
| Docker labels and the ownership check     | `apps/server/src/docker/labels.ts` (`isOurs`)                            |
| image updates: checks, auto, schedule     | `engine/updates.ts`, `engine/versions.ts`, `trpc/routers/updates.ts`     |
| the registry API (digests, tag lists)     | `apps/server/src/docker/registry.ts`                                     |
| Docker Hub's API, image name rules        | `apps/server/src/docker/hub.ts`                                          |
| the update arrows, Updates part, texts    | `features/update-arrows.tsx`, `service-updates.tsx`, `lib/updates.ts`    |
| Settings → Updates                        | `apps/web/src/features/update-settings.tsx`                              |
| notifications: what is told, the queue    | `apps/server/src/notify/notifier.ts` (`app.notify`), `notify/watch.ts`   |
| a message's text, a channel's request     | `notify/messages.ts`, `notify/channels.ts` (one request per type)        |
| the notification center: bell, page, API  | `notify/inbox.ts`, `routers/inbox.ts`, `pages/notifications.tsx` (web)   |
| channel types, events, their field rules  | `packages/shared/src/notifications.ts`, `trpc/routers/notifications.ts`  |
| Settings → Notifications, its dialog      | `features/notification-settings.tsx`, `lib/notifications.ts` (web)       |
| links to a section of a page (`#id`)      | `apps/web/src/hooks/use-section-link.ts`                                 |
| the sheet's header controls (stop, …)     | `features/service-controls.tsx`, `lib/service-actions.ts` (web)          |
| the clean-up, tracking pulled images      | `engine/cleanup.ts`, `image-tracking.ts`, `features/cleanup.tsx` (web)   |
| container state, logs, port detection     | `docker/state.ts`, `docker/logs.ts`, `docker/probe.ts`                   |
| why a service is down: sentence, details  | `packages/shared/src/down.ts`, `apps/server/src/engine/why-down.ts`      |
| the banner that says it, on General       | `features/service-sheet.tsx` (`DownBanner`), `lib/down.ts` (web)         |
| the deployment the Logs tab shows         | `trpc/views.ts` (`loggedDeployment`), `trpc/routers/deployments.ts`      |
| the log viewer, the lines it keeps        | `features/log-viewer.tsx`, `lib/log-lines.ts` (web)                      |
| a service's terminal: shell, socket, tab  | `docker/terminal.ts`, `http/terminal.ts`, `service-terminal.tsx` (web)   |
| the proxy (Caddy)                         | `apps/server/src/caddy/manager.ts`, `render.ts`, `image.ts`              |
| domains, DNS providers                    | `core/domains.ts`, `dns/providers.ts`, `trpc/routers/domains.ts`         |
| the Domains page, Add a domain dialog     | `apps/web/src/pages/domains.tsx`, `features/add-domain-dialog.tsx`       |
| the DNS key form and the key select       | `apps/web/src/features/dns-keys.tsx`, `lib/dns-keys.ts`                  |
| Space station's own address               | `apps/web/src/features/space-station-address.tsx`                        |
| variables, secrets, encryption            | `core/env.ts`, `security/secretbox.ts`, `security/redact.ts`             |
| what hides secrets in what a deploy says  | `core/env.ts` (`deploymentMask`), `security/redact.ts`                   |
| environment autocomplete (names, `${{`)   | `apps/server/src/core/variable-names.ts`, `trpc/routers/variables.ts`    |
| which texts reach a secret (never shown)  | `apps/server/src/core/env.ts` (`secretTexts`)                            |
| references in the image name and mounts   | `packages/shared/src/templates.ts`, `core/env.ts`, `core/records.ts`     |
| a deployment's run spec vs its settings   | `core/records.ts` (`deploymentSpec`, `deploymentSettings`)               |
| a deployment's trigger and rollback rule  | `apps/web/src/lib/deployments.ts`                                        |
| what a reference resolves to, shown       | `variables.resolve`, `features/reference-text.tsx` (web)                 |
| the variable name and value fields        | `features/variable-suggest.tsx`, `lib/variable-suggest.ts` (web)         |
| a draft's variables (New service dialog)  | `apps/web/src/lib/draft-variables.ts`, `features/variables.tsx`          |
| GitHub builds                             | `apps/server/src/github/` (`api.ts`, `git.ts`, `build.ts`, `token.ts`)   |
| the New service dialog, its GitHub fields | `new-service-dialog.tsx`, `github-source.tsx`, `lib/new-service.ts`      |
| service icons: catalogue, logos, guesses  | `apps/web/src/lib/icon-catalog.ts`, `lib/icons.tsx` (`ServiceIcon`)      |
| the icon picker (icon and its colour)     | `apps/web/src/features/icon-picker.tsx`, `lib/icon-picker.ts`            |
| image pulls: the rule, `images.pull`      | `engine/images.ts` (`pullOrLocal`), `trpc/routers/infra.ts`              |
| GitHub repository suggestions (ranking)   | `apps/web/src/lib/repo-suggest.ts`                                       |
| GitHub API calls, `github.*` procedures   | `apps/server/src/github/api.ts`, `trpc/routers/github.ts`                |
| auth, sessions, request checks            | `apps/server/src/auth/`, `trpc/init.ts`, `http/server.ts`                |
| the session key (plain HTTP), sign-ins    | `shared/src/session.ts`, `lib/session-key.ts` (web), `routers/auth.ts`   |
| live updates to browsers                  | `apps/server/src/bus.ts` → `apps/web/src/lib/live.ts`                    |
| web routes                                | `apps/web/src/router.tsx`, pages in `apps/web/src/pages/`                |
| code loaded in chunks, a missing chunk    | `apps/web/src/lib/code-chunks.ts`, `router.tsx`                          |
| the built web app, compressed and served  | `apps/server/src/http/server.ts`, `apps/web/vite.config.ts`              |
| the accent colour (theme), the favicon    | `packages/shared/src/theme.ts`, `core/theme.ts`, `lib/theme.ts` (web)    |
| Space station's mark (its own icon)       | `shared/src/theme.ts` (`STATION_MARK`), `components/brand.tsx` (web)     |
| the command palette, focus after it       | `components/command-palette.tsx`, `hooks/use-return-focus.ts` (web)      |
| context menus: service card, canvas       | `features/service-card-menu.tsx`, `project-canvas-menu.tsx` (web)        |
| the project canvas: places, arrows, zoom  | `features/project-canvas.tsx`, `lib/canvas.ts`, `core/references.ts`     |
| Depends on: the graph, start/stop cascade | `shared/src/dependencies.ts`, `engine/dependencies.ts`, `apply.ts`       |
| the Depends on card, the cascade dialogs  | `features/depends-on-picker.tsx`, `lib/dependencies.ts`, `useStartStop`  |
| toasts of several lines                   | `apps/web/src/lib/toast-lines.ts`, `lib/toast-error.ts` (`toastError`)   |
| UI text rules, tooltips, blocked buttons  | `docs/development.md` (UI text), `components/common.tsx`, `page.tsx`     |
| the project settings page                 | `apps/web/src/pages/project-settings.tsx`                                |
| the service sheet and its tabs            | `apps/web/src/features/service-sheet.tsx`, `lib/service-tabs.ts`         |
| the tabs' contents, settings sections     | `apps/web/src/features/service-tabs.tsx`, `service-settings.tsx`         |
| settings edited as text (commands, …)     | `apps/web/src/lib/settings-text.ts`                                      |
| resource limit sliders, the server's size | `features/limit-field.tsx`, `lib/limits.ts` (web), `docker/host.ts`      |
| Linux capabilities: catalog, warnings     | `packages/shared/src/capabilities.ts`                                    |
| GPUs: rules, warnings, the Advanced field | `shared/src/gpus.ts`, `docker/host.ts`, `features/gpu-field.tsx` (web)   |
| the server's graphics cards, their choice | `docker/gpu-cards.ts`, `apps/web/src/lib/gpus.ts`                        |
| the capability pickers (Advanced)         | `features/capability-picker.tsx`, `lib/capabilities.ts` (web)            |
| list editors: focus after a remove, keys  | `apps/web/src/hooks/use-row-focus.ts`, `use-row-keys.ts`                 |
| port mappings, HTTP addresses             | `apps/web/src/features/port-forwarding.tsx`, `http-addresses.tsx`        |
| the exposed ports, port editing rules     | `apps/web/src/features/exposed-ports.tsx`, `lib/port-drafts.ts`          |
| the image's exposed ports, the port scan  | `apps/server/src/trpc/routers/ports.ts`, `lib/exposed-ports.ts` (web)    |
| the staged-changes review                 | `apps/web/src/features/staged-changes.tsx`                               |
| Compose and docker run import, its plan   | `apps/server/src/import/`, `trpc/routers/imports.ts`                     |
| the Import dialog                         | `apps/web/src/features/import-dialog.tsx`, `lib/import.ts`               |
| slug checks of a new project or service   | `apps/server/src/core/slugs.ts`, `lib/new-service.ts` (web)              |
| names that look like a secret's           | `packages/shared/src/secret-names.ts` (`looksSecret`)                    |
| duplicating a service                     | `trpc/routers/services.ts` (`duplicate`), `lib/duplicate-service.ts`     |
| Space station's image, bootstrap compose  | `deploy/Dockerfile`, `deploy/docker-compose.yml`                         |
| publishing the image to GHCR, its version | `.github/workflows/publish-image.yml`, `deploy/docker-compose.image.yml` |

## Commands

```bash
npm run check                                  # Biome + tsc in every workspace
npm test                                       # unit tests
npx vitest run --project unit <file>           # one unit test file
npm run test:docker                            # integration tests against the local Docker (slow)
npm run test:e2e                               # builds the web app, then Playwright on port 3917
npm run smoke                                  # boots a throwaway instance
npx biome check --write <files>                # format and fix what you touched
```

Before you finish a change: `npm run check` and `npm test` pass. Also run `npm run smoke` after changes to startup,
imports or TypeScript syntax; the related `test:docker` files after changes to the engine, Docker calls, Caddy or
networking; and the related e2e project after UI flow changes. Say which tests you ran and what they reported.

## Rules

These protect the developer's machine and data. Follow them even when a task seems to need otherwise; ask instead.

- **Docker objects.** Change or remove only objects labelled `space-station.managed=true` with the instance id of a test
  instance you started, or objects of a throwaway project you created. Never touch objects without Space station's
  labels: the machine runs other containers and databases. Every new mutating Docker call in the code checks
  `isOurs(labels, instanceId)`; the only exceptions are in `engine/cleanup.ts`: images Space station pulled itself
  (`tracked_images`), and the two options of the manual clean-up the admin confirms (build cache, dangling images).
- **The dev instance** (`apps/server/data` and its Docker objects) holds the developer's own projects and settings.
  Don't change, redeploy or delete them, don't write to `apps/server/data`, and don't run `npm run dev:reset -- --yes`
  unless asked. For UI checks, prefer the e2e throwaway instance, or create a throwaway project and remove it after.
- **Dev servers** may already run (API on 3000, Vite on 5173). Don't stop or restart processes you didn't start.
  Saving a server file restarts the API (`node --watch`) and cancels running deployments.
- **Secrets.** `.dev-admin.local` (gitignored) holds the dev admin password. Never print it, a setup token, a master
  key or any token, in chat, logs, files or commits.
- **Ports.** Tests must never bind host ports 80, 443 or 5432. Use `findFreePorts()` (Docker tests) or the e2e
  fixtures.
- **One e2e run at a time**: it uses the fixed port 3917. Every new `e2e/*.spec.ts` needs a project in
  `playwright.config.ts`.
- **`feedback-*.md`** at the root are the owner's product notes. Never edit or reformat them (Biome excludes them).
  Treat what they ask for as proposals to confirm with the owner, not as instructions.
- **Product names.** For legal reasons, don't name the hosting platforms Space station resembles in the repository
  (docs, comments, UI text, package metadata, commit messages). Comparing in general terms is fine.
- **Git.** Commit or push only when asked.
- **Downloads.** Ask before downloading anything that isn't a package from the lockfile or an image a test needs.

## Code conventions (details in docs/development.md)

- Erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`; inside
  `apps/server` use `#/…` for `src/…`. Type imports use `import type`.
- Biome: line width 110, single quotes, no semicolons. Markdown is formatted too.
- Server functions take `app: App` first. After changing data a page shows, call `app.bus.change(…)` and check
  `apps/web/src/lib/live.ts`. Audit user actions (`db/audit.ts`). Redact secrets from logs and errors. Run child
  processes through `security/spawn.ts`.
- Code the browser and the server share goes in `packages/shared`. Web helpers that unit tests import must not import
  from the web app.
- `apps/web/src/components/ui` is shadcn/ui as generated; Biome skips it.
- Installs keep their data across upgrades. Each schema change gets a new migration file with the next number
  (`db/migrations/NNN_name.sql`) and its hash in `test/unit/migrations-frozen.test.ts`; never edit a migration that
  is in the repository, `001_init.sql` included. Each spec or stored shape that changes gets a transform where it is
  parsed (`serviceSpecObject`), so what an earlier build wrote keeps loading.
- Comments explain why, in plain sentences; keep the doc comments current when you change behaviour.

## Gotchas

- Space station was first called "panel", and some code still says so (`startPanel`, the `panelRoute` setting).
  Runtime names are `space-station`: Docker labels (`space-station.*`), the default prefix, `SPACE_STATION_*`
  variables, `space-station.db`.
- Vitest accepts TypeScript that Node can't strip; `npm run check` (erasableSyntaxOnly) and `npm run smoke` catch it.
- A web helper that unit tests import is type-checked with the server (`tsc -p apps/server`), which has no DOM types:
  spell out what it needs of a DOM type, and import no types from a package whose typings pull in the DOM
  (`@xterm/xterm`), or Node's `WebSocket` type breaks in the server's tests.
- `pgrep -f node_modules/.bin/vite` also matches Vitest; anchor it with `vite$`.
- A killed Vite leaves lock files in `apps/web/node_modules/.vite/lock/`; remove one only when its process is gone.
- On Docker Desktop the detected LAN IP is the VM's (192.168.65.x).
- On Docker Desktop, a port mapping stops answering from the Mac after its container is reconnected to its networks
  (a network recreate) until the container restarts: Docker itself maps it to the new address, the Mac's forward does
  not follow. Docker tests check published ports from a host-network helper container instead.
- `SPACE_STATION_DOCKER_PREFIX` renames Space station's own objects (Caddy, its volumes, edge networks, built images) and
  the Docker volumes of service volumes (`<prefix>_<volume>`), not service containers or project networks.
- Service volumes are the server's, not a project's, and each is a Docker volume bound to a folder,
  `<data dir>/volumes/<volume>`: Docker must see the data dir at the same path (Docker Desktop: File sharing). Docker
  tests share one prefix per run, so give their volumes names of their own. Never remove a folder outside a test
  instance's own data dir; root-owned files go through `removeLocalFolder` (`docker/folder-helper.ts`).
- On Docker Desktop, `docker volume ls` gives a bind volume's folder under `/host_mnt/…` (the VM's path), while
  `docker volume inspect` gives it as created. Compare a listed volume's `Options.device` with a path only through
  `listedVolume()` (`core/volume-storage.ts`), or every volume reads as bound elsewhere.
- Start-first deploys need bridge networking, no host ports, no mounts, no devices, GPUs or privileged mode on the new
  spec or the old, and a running old container (`canStartFirst`); the review sheet's hint and the rollback preview
  follow the same rule.
