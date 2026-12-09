# AGENTS.md

Instructions for coding agents working in this repository. Read this first, then the doc for your task.

## What this is

Space station is a control panel for the Docker services on one server, used on a LAN. You create services from a
Docker image or a GitHub repository, stage changes, review them and deploy. Deploys are health-checked, switch over
without downtime where they can, and roll back on their own. Space station calls the Docker Engine API directly (no
compose) and only touches Docker objects carrying its own labels.

- Node 26 runs the server's TypeScript directly (type stripping): there is no server build.
- npm workspaces: `packages/shared` (`@space-station/shared`), `apps/server` (`@space-station/server`), `apps/web` (`@space-station/web`),
  plus `e2e`.
- Server: Fastify 5, tRPC 11 (HTTP, plus one WebSocket for subscriptions), `node:sqlite`, dockerode.
- Web: React 19, Vite 8, Tailwind v4, shadcn/ui, TanStack Router and Query, Recharts.

## Read next

| For                                                        | Read                                         |
| ---------------------------------------------------------- | -------------------------------------------- |
| what the product does, the commands, the security model    | [README.md](README.md)                       |
| how it works inside, with a code map per feature           | [docs/architecture.md](docs/architecture.md) |
| setup, env vars, conventions, recipes, tests, dev problems | [docs/development.md](docs/development.md)   |
| running it on a server, ports, DNS names, backups          | [docs/server-setup.md](docs/server-setup.md) |

Source files have doc comments on what they do and why; read the comment at the top of a file and above a function
before changing it.

## Where things are

| Looking for                               | Go to                                                                  |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| the service spec (every setting)          | `packages/shared/src/spec.ts`                                          |
| diffs, live vs restart, start-first rule  | `packages/shared/src/diff.ts`                                          |
| validation, statuses, variable references | `packages/shared/src/validators.ts`, `status.ts`, `variables.ts`       |
| startup order, timers                     | `apps/server/src/bootstrap.ts` (entry: `main.ts`, config: `config.ts`) |
| the API                                   | `apps/server/src/trpc/router.ts` → `trpc/routers/*.ts`                 |
| database schema                           | `apps/server/src/db/migrations/001_init.sql`                           |
| reading and writing projects, services    | `apps/server/src/core/records.ts`, `core/specs.ts`                     |
| staged changes and apply                  | `apps/server/src/engine/apply.ts`                                      |
| deploys, start/stop, delete, recovery     | `apps/server/src/engine/engine.ts`                                     |
| spec → Docker container options           | `apps/server/src/engine/spec-to-container.ts`                          |
| health gate, networks and names, ports    | `engine/health.ts`, `engine/infra.ts`, `engine/ports.ts`               |
| drift detection, compose export           | `engine/drift.ts`, `engine/compose.ts`                                 |
| names of containers, networks, volumes    | `apps/server/src/core/naming.ts`                                       |
| Docker labels and the ownership check     | `apps/server/src/docker/labels.ts` (`isOurs`)                          |
| container state, logs, port detection     | `docker/state.ts`, `docker/logs.ts`, `docker/probe.ts`                 |
| the proxy (Caddy)                         | `apps/server/src/caddy/manager.ts`, `render.ts`, `image.ts`            |
| domains, DNS providers                    | `core/domains.ts`, `dns/providers.ts`, `trpc/routers/domains.ts`       |
| the Domains page, Add a domain dialog     | `apps/web/src/pages/domains.tsx`, `features/add-domain-dialog.tsx`     |
| the DNS key form and the key select       | `apps/web/src/features/dns-keys.tsx`, `lib/dns-keys.ts`                |
| Space station's own address               | `apps/web/src/features/space-station-address.tsx`                      |
| variables, secrets, encryption            | `core/env.ts`, `security/secretbox.ts`, `security/redact.ts`           |
| GitHub builds                             | `apps/server/src/github/` (`api.ts`, `git.ts`, `build.ts`)             |
| the New service dialog, its GitHub fields | `apps/web/src/features/new-service-dialog.tsx`, `github-source.tsx`    |
| GitHub repository suggestions (ranking)   | `apps/web/src/lib/repo-suggest.ts`                                     |
| GitHub API calls, `github.*` procedures   | `apps/server/src/github/api.ts`, `trpc/routers/github.ts`              |
| auth, sessions, request checks            | `apps/server/src/auth/`, `trpc/init.ts`, `http/server.ts`              |
| live updates to browsers                  | `apps/server/src/bus.ts` → `apps/web/src/lib/live.ts`                  |
| web routes                                | `apps/web/src/router.tsx`, pages in `apps/web/src/pages/`              |
| the service sheet and its tabs            | `apps/web/src/features/service-sheet.tsx`, `lib/service-tabs.ts`       |
| the tabs' contents, settings sections     | `apps/web/src/features/service-tabs.tsx`, `service-settings.tsx`       |
| the staged-changes review                 | `apps/web/src/features/staged-changes.tsx`                             |
| Space station's image, bootstrap compose  | `deploy/Dockerfile`, `deploy/docker-compose.yml`                       |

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
  `isOurs(labels, instanceId)`.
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
- Schema changes go in a new migration file (`db/migrations/NNN_name.sql`).
- Comments explain why, in plain sentences; keep the doc comments current when you change behaviour.

## Gotchas

- Space station was first called "panel", and some code still says so (`startPanel`, the `panelRoute` setting).
  Runtime names are `space-station`: Docker labels (`space-station.*`), the default prefix, `SPACE_STATION_*`
  variables, `space-station.db`.
- Vitest accepts TypeScript that Node can't strip; `npm run check` (erasableSyntaxOnly) and `npm run smoke` catch it.
- `pgrep -f node_modules/.bin/vite` also matches Vitest; anchor it with `vite$`.
- A killed Vite leaves lock files in `apps/web/node_modules/.vite/lock/`; remove one only when its process is gone.
- On Docker Desktop the detected LAN IP is the VM's (192.168.65.x).
- `SPACE_STATION_DOCKER_PREFIX` renames only Space station's own objects (Caddy, its volumes, edge networks, built images), not
  service containers, project networks or volumes.
- Start-first deploys need bridge networking, no host ports, no mounts, no devices or privileged mode on the new spec
  or the old, and a running old container (`canStartFirst`); the review sheet's hint and the rollback preview follow
  the same rule.
