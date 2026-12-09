# Architecture

How Space station works inside, and where each part lives in the code. This page is for people and agents who change
Space station. To run it on a server, read [server-setup.md](server-setup.md); to work on the code, read
[development.md](development.md).

## Overview

```
browser ── HTTP /api/trpc (queries, mutations) + one WebSocket /api/trpc (subscriptions) ──▶ Fastify
  Fastify (apps/server/src/http/server.ts)
    ├─ tRPC routers (trpc/routers/*): the whole API
    ├─ SQLite space-station.db (node:sqlite): the only source of truth
    ├─ Engine (engine/engine.ts): one deploy queue per service
    ├─ CaddyManager (caddy/manager.ts): the proxy container and its config
    ├─ ContainerStates, DriftChecker, MetricsSampler: what Docker is doing now
    └─ dockerode over the Docker socket; the docker and git CLIs for builds only
Docker host: <prefix>-caddy on 80/443 · networks p-<project>, s-<shared>, their _names twins, <prefix>-edge,
             <prefix>-internal · service containers <project>-<service>-<seq> · volumes <project>_<volume>
```

Space station calls the Docker Engine API directly and never runs `docker compose`. Every service is one container, and
each deploy creates a new one (except live updates). Every Docker object Space station creates carries its labels, and
it never changes an object without them.

## Workspaces

| Workspace         | Package                 | What it holds                                                                    |
| ----------------- | ----------------------- | -------------------------------------------------------------------------------- |
| `packages/shared` | `@space-station/shared` | zod schemas of the service spec, diffs and strategy rules, .env parser, statuses |
| `apps/server`     | `@space-station/server` | Fastify + tRPC API, deploy engine, Docker adapter, Caddy, GitHub builds, SQLite  |
| `apps/web`        | `@space-station/web`    | React 19 single-page app (Vite, Tailwind v4, shadcn/ui, TanStack Router + Query) |
| `e2e`             | (no package)            | Playwright tests against a throwaway instance                                    |
| `deploy`          |                         | Space station's Dockerfile and the bootstrap `docker-compose.yml`                |

Imports: the server and the web import `@space-station/shared` (its TypeScript source, no build). Inside `apps/server`,
`#/…` maps to `src/…` (`package.json#imports`). The web uses `@/…` for its own `src`, and imports the server's
`AppRouter` type only, through `@server/…` (`apps/web/tsconfig.json`).

## Server

### Startup

`main.ts` reads the config (`config.ts`, environment variables) and calls `bootstrap()` (`bootstrap.ts`), which:

1. Runs the migrations (`db/migrate.ts`). When the database already holds data, it is copied first.
2. Opens the SecretBox with the master key (`security/secretbox.ts`). A missing key for an existing database, or a
   key that does not belong to it, stops the start: a new key would leave the stored secrets unreadable.
3. Builds the `App` (`app.ts`), then `ContainerStates`, `Engine`, `MetricsSampler` and `CaddyManager`.
4. Connects to Docker, and tries again every 10 seconds while it can't. Space station serves without Docker; Docker
   calls then fail with `DockerUnavailableError`.
5. Once Docker is there: `states.start()` (the events stream), `engine.recoverInterrupted()` in the background (see
   [Recovery](#recovery)), the first drift check, removal of stale helper containers and `caddy.apply()`.
6. Every 60 seconds: `states.refresh()`, then the drift check. Daily: a database copy (when the last is more than 20
   hours old) and removal of expired sessions and year-old audit entries.
7. Starts the metrics sampler and the Caddy manager, registers the HTTP routes and listens.

On SIGTERM it cancels running deployments (5 s at most), then closes. `main.ts --smoke` (`npm run smoke`) boots a
throwaway instance and checks `/api/health`. While no user exists, the setup token is printed to stderr.

### The App object

`app.ts` holds what every module needs, passed as the first argument (`app: App`): `cfg`, `log`, `db`, `box`
(SecretBox), `bus`, `settings`, `docker` (`DockerHolder`: `.get()` returns the client or throws
`DockerUnavailableError`), `setupToken`, `instanceId`, `trustedProxies`, `allowedHosts`, `engine`, `metrics`,
`caddy`.

### Live updates: the bus

`bus.ts` carries server-side changes to browsers. A `Change` names what changed: `projects`, `project`, `service`,
`deployment`, `domains`, `caddy`, `networks`, `volumes`, `settings` or `system`. It also carries deployment log
lines (`n`, `t`, `s`: out, err or sys, `m`, `k`: deploy or build) and `deploymentDone`.

`trpc/routers/events.ts` turns these into tRPC subscriptions over the WebSocket. In the browser,
`apps/web/src/lib/live.ts` maps each change kind to the queries to refetch. When code changes data that a page
shows, it calls `app.bus.change(…)`; a new kind of data needs an entry in `live.ts` too.

### Data model

`apps/server/src/db/migrations/001_init.sql` is the whole schema; `db/migrate.ts` applies `NNN_name.sql` files in
order, each in a transaction, and records them in `schema_migrations`. Change the schema with a new file, never by
editing one that has shipped.

| Table              | What it holds                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| `settings`         | key/value: `serverLanIp`, `panelRoute`, `themeColor`, `githubToken`, `githubLogin`, last backup    |
| `users`            | the admin account (one)                                                                            |
| `sessions`         | sign-ins, by token hash                                                                            |
| `projects`         | slug, name, shared variables and their staged draft                                                |
| `services`         | immutable slug, `spec` (last applied), `draft` (staged), `pending_delete`, active deployment       |
| `deployments`      | one per deploy: status, trigger, strategy, the spec and env snapshot, image, git commit, container |
| `deployment_steps` | the durable steps of a deployment (source, infrastructure, create, start, health, activate…)       |
| `networks`         | shared networks                                                                                    |
| `dns_credentials`  | DNS provider tokens (encrypted)                                                                    |
| `domains`          | public domains: certificate mode and status, DNS check                                             |
| `audit_log`        | who did what: sign-ins, applies, starts and stops, deletes, reveals, backups, settings changes     |
| `metrics_1m`       | one-minute averages per service, kept 7 days                                                       |

Specs are JSON (`ServiceSpec` in `packages/shared/src/spec.ts`). Variable values inside them are encrypted before
they are stored (`core/specs.ts`), and so are the deployment env snapshot and the tokens. `core/records.ts` reads and
writes projects, services and deployments; routers and the engine go through it.

The data directory (`SPACE_STATION_DATA_DIR`: `/data` in production, `apps/server/data` in development) holds `space-station.db`,
`master.key`, `backups/` (database copies) and `deployments/` (`<id>.jsonl` build and deploy logs,
`<id>.runtime.jsonl` the last runtime log of a removed container). Builds use a temp directory per build.

### Staged changes and apply

Every edit is a draft: `services.draft`, `services.pending_delete` and `projects.shared_vars_draft`. A new service has
a draft and no spec. Nothing touches Docker until an apply.

- `engine/apply.ts` `stagedSummary()` lists a project's staged items (create, update, delete, redeploy) with their
  field changes (`diffSpecs`, `diffVariables` in `packages/shared/src/diff.ts`), the strategy each needs
  (`chooseStrategy`), warnings (`specWarnings`) and errors: host-port clashes (`engine/ports.ts`), hostnames used
  twice, broken variable references (`crossServiceProblems`). A service whose resolved variables change because of
  staged edits elsewhere (a shared variable, a service it refers to) gets a staged redeploy (`derivedRedeploys`).
- `applyStaged()` holds a per-project lock. It refuses while there are errors, promotes the drafts to specs, queues
  the deployments in dependency order (a service deploys after the services its variables refer to), then runs the
  staged deletes.
- `discardStaged()` drops the drafts. `rollbackTo()` queues a deployment of an old deployment's snapshot.
- The web shows this in `apps/web/src/features/staged-changes.tsx` (the review sheet) and
  `components/staged-pill.tsx`; `trpc/routers/changes.ts` serves it.

### Deploy engine

`Engine` (`engine/engine.ts`) runs one queue per service (`KeyedMutex` in `engine/locks.ts`); builds run one at a
time. `enqueue()` creates the deployment row (status `queued`) and returns its id. `#run()` then goes through the
steps, each recorded in `deployment_steps` and logged (`engine/logger.ts`):

1. **source**: pull the image (`engine/images.ts`) or build from GitHub (`github/build.ts`). Status `building`
   during a build.
2. **infrastructure**: make sure the service's networks and volumes exist (`engine/infra.ts`).
3. **Strategy**: `live` when only things `docker update`, network changes or Caddy can apply changed (same
   container fingerprint, `spec-to-container.ts`); `start-first` when `canStartFirst(spec, prevSpec)` in
   `packages/shared/src/diff.ts` allows it and the old container runs; else `recreate`. Start-first needs bridge
   networking, no host ports, no mounts, and no devices or privileged mode on the new spec or the previous one.
4. **update** (live), or **stop-previous** (recreate only), **create**, **start** and **health**: the health gate
   (`engine/health.ts`) waits for the service's health check (an HTTP probe from a busybox helper that shares the
   container's network namespace, the image's HEALTHCHECK, a command, or a minimum uptime), then watches for crashes.
5. **activate**: in one transaction the new deployment becomes `active` and the previous one `superseded`. The new
   container joins the names networks and the Caddy routes move to it. From here, a failing step no longer undoes
   the deploy.
6. Start-first: after 3 seconds (`DRAIN_MS`) the old container stops. Then retention: the containers of the last 5
   inactive deployments stay, stopped with restart policy `no`; older ones are removed with their anonymous volumes,
   after their last runtime log lines are saved.

When a step before activate fails, the new container is stopped and kept for its logs, and the previous container is
started again: the auto-rollback. Cancel works until the point of no return. Deployment statuses (`packages/shared/
src/status.ts`): queued, building, deploying, active, superseded, failed, cancelled, removed.

Start, stop and restart act on the active container and create no deployment. `deleteService()` removes the
service's containers, routes and built images, and its volumes only when asked.

### Recovery

A deploy cut short by a Space station restart is finished on the next start: `recoverInterrupted()` marks it failed and
puts the previous container back. It runs in the background; meanwhile the service shows as Recovering and its
deploys and actions wait.

### Networking

Names are built in `core/naming.ts`:

- `p-<project>`: the project network; services get the aliases `<service>` and `<service>.<project>.internal`.
- `s-<slug>`: a shared network (Networks page); services get only the full `<service>.<project>.internal`.
- `p-<project>_names`, `s-<slug>_names`: internal networks that carry the private names for active containers
  only, with a higher endpoint priority, so a name leads to the active container (`syncNames` in
  `engine/infra.ts`). [server-setup.md](server-setup.md#private-dns-names) explains why.
- `<prefix>-edge`: Caddy and every service with a proxied port. `<prefix>-internal`: Caddy and Space station.

`SPACE_STATION_DOCKER_PREFIX` (default `space-station`) applies only to Space station's own objects: `<prefix>-edge`,
`<prefix>-internal`, `<prefix>-caddy-data`, `<prefix>-caddy-config` and built images `<prefix>/<project>-<service>`.
Tests set their own prefix so they never meet the dev instance's objects.

`engine/spec-to-container.ts` turns a spec into Docker's create options: networks and aliases, host port bindings
(only for ports exposed on the host), limits, mounts, labels, restart policy and the `local` log driver.

### Proxy (Caddy)

`CaddyManager` (`caddy/manager.ts`) runs one Caddy container, only while at least one domain exists.
`caddy/render.ts` renders its JSON config from the domains and every active proxied port: routes by hostname, and
one TLS policy per domain (a wildcard certificate through DNS-01, Caddy's internal CA, or HTTP only). The manager
uploads the config through the Docker archive API, runs `caddy validate`, then `caddy reload`, so a bad config never
goes live.

The image: stock `caddy:2.11.9-alpine` until anything needs DNS-01 (a DNS-01 domain or a DNS key), then
`space-station/caddy-dns:2.11.9-<hash>`, built on the host from `DNS_DOCKERFILE` in `caddy/image.ts`, and kept for good so
adding or removing a domain never recreates Caddy. A new image, address or ports need a new container; if it fails to
start, the old one is put back (`#kept`) and keeps serving.

`caddy/certs.ts` reads the stored certificates for the Domains page. DNS providers (DigitalOcean, Cloudflare) are in
`dns/providers.ts`: the Caddy module, the token test and the zone list. Space station's own hostname (`panelRoute`
setting, Domains → Space station address) is routed first, over `<prefix>-internal`, and added to the allowed hosts
(`core/domains.ts`). It goes on HTTPS domains only, since on plain HTTP the password and session cookie would cross
the network in the clear: `domains.setPanelRoute` refuses a plain HTTP domain, `domains.update` refuses to switch the
domain that carries it to Plain HTTP, and `domains.delete` to remove that domain. Nothing else writes it (domains are
never renamed, and a new one carries nothing). An address saved on plain HTTP before the rule, or brought back with an
old database, is still served, with a warning on the Domains page to move it; there is no migration.

### Variables and secrets

- References (`packages/shared/src/variables.ts`): `${{shared.KEY}}`, `${{service.KEY}}`, `${{KEY}}`. Built-ins:
  `SPACE_STATION_PROJECT`, `SPACE_STATION_SERVICE`, `SPACE_STATION_PRIVATE_DOMAIN`, `SPACE_STATION_PUBLIC_DOMAIN` (reference only),
  `SPACE_STATION_GIT_SHA`. `core/env.ts` resolves them at deploy time.
- Values are encrypted with AES-256-GCM (`security/secretbox.ts`) under `master.key`. The API returns secret values
  masked (`viewSpec`, `viewVariables` in `core/specs.ts`); revealing one is an audited call.
- `security/redact.ts` replaces secret values in build and deploy logs, errors and the audit log.
- `packages/shared/src/dotenv.ts` parses the raw .env editor without interpolation, so `$`, `#`, quotes and newlines
  stay as written. Env values go into the container's `Env` array as they are.

### GitHub builds

`github/api.ts` talks to the GitHub REST API (repositories, branches, commits) with the token from Settings.
`github/git.ts` lists branches with `git ls-remote` and fetches exactly one commit; the token reaches git through
`GIT_CONFIG_*` environment variables, never the URL or argv. `github/build.ts` runs `docker buildx build`, streams
its output as the build log (`k: 'build'`), and skips the build when an image with the same build key (commit,
build settings, build-time values) exists. Every child process runs through `security/spawn.ts`: argv only, no
shell, an explicit environment, stdin closed.

The Repository field (`features/github-source.tsx`, in the New service dialog and General's "Change source")
suggests repositories: the token's (`github.repos`, cached for a minute) and, once `owner/` is typed, that owner's
public ones (`github.ownerRepos`: `listOwnerRepos`, `/users/{owner}/repos`, at most two pages of 100, with the
token when there is one). Anonymous calls are limited to 60 an hour, so the browser asks once per owner (300 ms
after the owner part stops changing, only while the field is in use) and filters the name itself, and the server
keeps each owner's answer for 5 minutes, for at most 50 owners (the oldest goes first), keyed by the owner in lower
case and whether a token asked; connecting or disconnecting a token clears it. An unknown owner has no
repositories; a rate limit (403 or 429) is a message in place of the suggestions. `lib/repo-suggest.ts` parses
what is typed (`owner/prefix`, also from a github.com address) and ranks the matches: names starting with the
prefix, then names containing it, the most recently pushed first. Typing the repository by hand always works: it is
looked up when the field is left or on Enter. While the text is no repository yet (`awe`, `stasel/`), the best
suggestion is highlighted and Enter takes it.

### Status, logs, metrics, drift

- `docker/state.ts` `ContainerStates`: a cache of every managed container's state, kept current from Docker's
  events and a refresh every 60 s. A restart within 10 minutes counts as crashing.
- `packages/shared/src/status.ts`: one mapping from Docker state to service status (new, recovering, deploying,
  online, unhealthy, crashing, crashed, oom, stopped, missing, failed), used by the server and the web.
- Runtime logs come from Docker (`docker/logs.ts`). Build and deploy logs are the JSONL files above.
- `metrics/sampler.ts` samples every running service every 10 s, keeps an hour in memory and stores one-minute
  averages for 7 days. `trpc/routers/metrics.ts` groups them to about 360 points per range.
- `engine/drift.ts` `DriftChecker` compares every active container with its deployment every 60 s. It only reads;
  a redeploy is the fix it offers. Busy services are skipped.
- Port detection: `docker/probe.ts` and `docker/proc-net.ts` read the ports a service's container listens on, from
  `/proc/net` in a busybox helper that shares its network namespace, to suggest port rows. `docker/hub.ts` lists
  Docker Hub tags.

### Auth and request checks

- First run: the setup token (`auth/setup-token.ts`) is needed to create the one admin account. Passwords use
  argon2id, or scrypt where that is missing (`auth/password.ts`).
- Sessions (`auth/sessions.ts`): opaque tokens stored by hash, 30 days. The cookie is `space_station_session` over HTTP and
  `__Host-space_station_session` (Secure) over HTTPS, HttpOnly and SameSite=Strict. Signing out closes that session's
  WebSockets (`auth/socket-registry.ts`).
- Every request: the Host header must be an IP, `localhost` or a configured hostname (`auth/guards.ts`, against DNS
  rebinding). `index.html` is never served as a static file: the not-found handler sends it with the accent colour. Every change and WebSocket upgrade needs a same-origin Origin header. Logins are rate-limited; helmet
  sets the CSP.
- tRPC procedures are `publicProcedure` or `protectedProcedure` (`trpc/init.ts`); almost everything is protected.
- Volume backup downloads (`http/backup-download.ts`) use a one-time token that expires after a minute, and are
  audited.

### Docker safety

Labels (`docker/labels.ts`): `space-station.managed`, `space-station.instance`, `space-station.role` (service, probe, caddy, network,
volume, image), `space-station.project`, `space-station.service`, `space-station.service-id`, `space-station.deployment`, `space-station.seq`,
`space-station.volume`, `space-station.network`. `isOurs(labels, instanceId)` guards every call that changes or removes an object;
list calls filter on `instanceFilter()`. Objects without Space station's labels, and other instances' objects, are never
changed. Docker's build cache is shared by every build on the host, so Space station leaves it to Docker.

`docker/client.ts` pins the Docker API version (1.52, or the daemon's when older) and refuses daemons older than 1.44
(Engine 25).

## Web app

- `apps/web/src/router.tsx`: the routes. `/setup`, `/login`, then inside `AppLayout`: `/projects`,
  `/projects/$projectSlug`, `/domains`, `/networks`, `/volumes`, `/settings`, `/system`. The project page opens a
  service sheet through search parameters:
  `?service=<slug>&tab=general|networking|environment|volumes|deployments|metrics|logs|advanced` (General when
  there is none, Deployments when there is a `deployment`; the old `variables` and `settings` open Environment and
  General), plus `deployment`, `review` (the staged changes) and `shared` (shared variables).
- The service sheet (`features/service-sheet.tsx`): the header (name, status, source, private hostname, URLs, the
  deployment and drift banners) and the tabs listed in `lib/service-tabs.ts`. General has the controls (stop or
  start, restart, pull or build and redeploy), the name and icon, the source and the Danger zone; Networking the
  ports, HTTP addresses and networks; Environment the variables; Volumes the mounts; Advanced the deploy, resources
  and low-level settings (`features/service-tabs.tsx` puts the sections of `features/service-settings.tsx` on
  them). A GitHub source shows as a summary until "Change source", so opening General asks GitHub nothing. The
  settings tabs mount on their first visit and then stay mounted, so edits not staged yet survive a tab switch (each
  keeps its scroll position too); the sections and the raw variables editor report those edits
  (`features/unstaged-edits.ts`), their tabs show a dot, and closing the sheet asks first.
  Tabs also mark staged changes (`stagedTabs`, from the service's `changes`) and risky settings (`warningTab`, from
  `specWarnings`).
- The New service dialog (`features/new-service-dialog.tsx`) has one height on both tabs (Docker image, GitHub
  repository) and both steps, so switching never resizes it; the header and footer stay and the body scrolls. The
  image field suggests Docker Hub images and tags (`components/autocomplete-input.tsx`, `components/combobox.tsx`);
  the GitHub tab is `features/github-source.tsx` (see GitHub builds). Its build fields each take a row, and Build
  target explains itself in an info tooltip (`InfoTip` in `components/common.tsx`) that a tap or a click shows too.
  The line an autocomplete field shows in place of suggestions (a hint, "looking up", an error) is also in a status
  region next to the field, so a screen reader says it. The tab panels are no Tab stop of their own: Tab goes from
  the tabs to the panel's field. The source field takes the focus when the dialog opens and after Change, not when
  a tab is chosen.
- The Domains page (`pages/domains.tsx`): with no domain it shows one "Add domain" button; the header's button
  joins once there is a domain, and the DNS API keys section once there is a key (a list that does not load says
  why instead). The Add a domain dialog
  (`features/add-domain-dialog.tsx`) loads its own DNS keys and reports the new domain's id (`onAdded`), so other
  places can open it. Its key select, and the certificate dialog's, has "New DNS key…", which opens the key form in
  the select's place ("Check and save key"); with no key at all and a mode that needs one, the form shows at once.
  A saved key is chosen only once the refreshed key list has it (`pickKey` in `lib/dns-keys.ts`, with the
  certificate modes), and the form cannot save it twice meanwhile. The key field stays mounted, hidden, for a mode
  that needs no key, so the mode picker's arrow keys do not wipe what was typed. The key form (`useKeyForm`, `KeyFields`) and `KeyDialog`, for a key card's "Rename or rotate",
  are in `features/dns-keys.tsx`.
- Space station's own address (`features/space-station-address.tsx`) is a section of the Domains page, under the
  domains, with the id `space-station-address`: Settings (a short section with the address now) and a pointer card on
  the Networks page (`AddressSummary`, `AddressPointer`), the Domains page's Routes and the command palette link to
  `/domains#space-station-address`. Arriving there scrolls to the section and focuses its heading
  (`showAddressSection`; a `Section` with an `id` gives its heading `tabIndex` -1), as a link to an anchor does. The
  router scrolls to a hash only as the page renders, while the Domains page may still show its spinner, so the section
  does it itself once the page above it has loaded, once per navigation: the history keys it was shown for are module
  state, so Back or Forward to one keeps the scroll the router restores and the focus where it is (`scroll-mt-16` on
  `Section` keeps it clear of the sticky top bar). The router ignores a link to the URL it is at, so from
  `/domains#space-station-address` itself a link (`AddressSectionLink`) shows the section directly, and the command
  palette once it has closed (`choose`'s `then`, after Radix gives the focus back). Its domain select lists the HTTPS
  domains only (`addressDomains` and `pickAddressDomain` in `lib/space-station-address.ts`); with none it says why and
  opens the Add a domain dialog with Plain HTTP turned off (its `disabledModes`), whose new domain it then chooses,
  the focus moving on to Use (the link that opened the dialog goes with its sentence; `useReturnFocus`'s fallback when
  the dialog is still closing). The section is there with no domain too, as a sentence with a link-styled "Add a
  domain", so the empty state keeps its one "Add domain" button. The subdomain field says what it takes and why it
  refuses a value (`subdomainProblem` in `packages/shared`, as a service's subdomain fields do), and the reasons the
  chosen address may not load at once (certificate not issued, the bare domain's own certificate and DNS record, a
  failed DNS check) show under the choice, before Use. Use stays off only for the route that is set now, not for the
  same hostname on another domain. Routes lists the address first, as Space station's, and the certificate dialog
  turns Plain HTTP off, with the reason, for the domain that carries it (`ModePicker`'s `disabled`).
- `lib/trpc.ts`: the tRPC client (queries and mutations over HTTP, subscriptions over the WebSocket) and the
  TanStack Query client. `lib/live.ts`: refetches on bus changes.
- The accent colour is a server setting (`themeColor`, presets in `packages/shared/src/theme.ts`). The server writes
  it on `<html data-theme>` when it serves `index.html` (`http/server.ts`, `core/theme.ts`), so the first paint has
  it and the CSP needs no inline script; `auth.state` (public) carries it for the sign-in page and other tabs, and
  `components/theme-sync.tsx` applies it. `styles.css` has one `[data-theme]` block per preset; the neutrals take a
  faint tint of the accent through `--tint-h` and `--tint`.
- `pages/`: one file per page. `features/`: the larger parts (service sheet, its tabs and settings sections, staged
  changes, variables, deployments, logs, metrics, dialogs). `components/`: the layout and small shared parts.
  `components/ui/` is shadcn/ui, kept as generated and excluded from Biome.

## Design decisions

- **Docker API, not compose.** Compose mangles values with `$`, `#` and quotes, can recreate or restart services
  you didn't touch, and can't do health-gated cutovers. Space station writes env values straight into the container.
  Export to compose (`engine/compose.ts`) is the way out.
- **SQLite with plain SQL.** `node:sqlite` needs no native module; no ORM. Backups use `VACUUM INTO`.
- **No server build.** Node 26 strips the TypeScript types at run time, so the server source is what runs.
- **One container per service, a new one per deploy.** Old containers stay stopped for logs and fast rollbacks.
- **Immutable service slugs.** Container, network and DNS names come from them; the display name can change.

## Known limitations and open items

- An image that declares `VOLUME`s with no mount in the spec gets anonymous volumes; the deploy log warns about it.
  Explicit, labelled mounts for them are an open product decision.
- `feedback-1.md` at the repository root holds the owner's first product review. Done: the accent colour, the
  station mark, dropping the certificate email, the service sheet's tabs, the Domains page's empty state with
  the DNS key form inside the domain dialogs, the New service dialog's look (fixed size, tabs, the GitHub
  mark, stacked build fields) with repository suggestions after `owner/`, and Space station's address on the
  Domains page, on HTTPS domains only. Agreed with the owner but not built yet:
  the ports split (host mappings and HTTP addresses), server-wide volumes as folders under `/data/volumes`, project
  settings, network settings, context menus.
- On Docker Desktop, the detected LAN IP is the VM's (192.168.65.x), not the Mac's.
- Drift detection has no way to ignore a difference. A service on a shared network Space station has no record of still
  gets `s-<slug>` on deploy, and drift reports it with a general message.
- Not built: compose import, auto-deploy on push, image update alerts, a browser shell, several hosts, replicas,
  environments, private registries.
