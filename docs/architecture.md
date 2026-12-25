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
             <prefix>-internal · service containers <project>-<service>-<seq> · volumes <prefix>_<volume>, each
             bound to a folder <data dir>/volumes/<volume>
```

Space station calls the Docker Engine API directly and never runs `docker compose`. Every service is one container, and
each deploy creates a new one (except live updates). Every Docker object Space station creates carries its labels, and
it never changes an object without them, except in the cleanup: images it pulled itself, and the two options an admin
confirms (see [Cleanup](#cleanup)).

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

`main.ts` reads the config (`config.ts`, environment variables) and calls `startPanel()` (`bootstrap.ts`), which first
takes the data folder (`lockDataFolder`, `db/data-lock.ts`): a second Space station on the same folder is refused
before it touches anything, as it would fail the deployments the first one runs. Then it:

1. Runs the migrations (`db/migrate.ts`). When the database already holds data, it is copied first. The database and
   its copies are readable by their owner only.
2. Opens the SecretBox with the master key (`security/secretbox.ts`). A missing key for an existing database, a key
   that does not belong to it, or a damaged key file stops the start: a new key would leave the stored secrets
   unreadable.
3. Builds the `App` (`app.ts`), then `ContainerStates`, `Engine`, `MetricsSampler` and `CaddyManager`.
4. Connects to Docker, and tries again every 10 seconds while it can't. Space station serves without Docker; Docker
   calls then fail with `DockerUnavailableError`. When a connected Docker stops answering, `ContainerStates` notes it
   (`DockerHolder.unreachable`) until it answers again and sends `system`: meanwhile an apply and the delete of a
   project with services are refused, and `/api/health` says `docker: false`.
5. Once Docker is there: `states.start()` (the events stream), `engine.recoverInterrupted()` and then
   `resumeNetworkRecreates()` in the background (see [Recovery](#recovery)), the first drift check and the first look
   for services to notify of once both are done (see [Notifications](#notifications)),
   removal of stale helper containers, `removeLeftoverFolders()` in the background (the folders of deleted volumes a
   stop left half removed, `core/volume-storage.ts`) and `caddy.apply()`.
6. Every 60 seconds: `caddy.check()` (see [Proxy](#proxy-caddy)), and `states.refresh()`, then `watch.sweep()`,
   `notify.keepWaiting()` and the drift check. Daily: a database copy (when the last is more than 20 hours old) and
   removal of expired sessions, year-old audit entries and notifications older than 90 days. The automatic cleanup
   (`startCleanupSchedule`, see [Cleanup](#cleanup)): 10 minutes after the start unless the last run was less than 20
   hours ago, then daily; a development start schedules it only with `SPACE_STATION_AUTO_CLEANUP=1`. The update schedule
   (`startUpdateSchedule`, see [Image updates](#image-updates)) looks once a minute whether a check or the automatic
   updates are due; test, e2e and smoke starts pass `updateSchedule: false`.
7. Starts the metrics sampler and the Caddy manager, registers the HTTP routes and listens.

On SIGTERM it cancels running deployments (5 s at most), then closes; notifications still queued are dropped. `main.ts --smoke` (`npm run smoke`) boots a
throwaway instance and checks `/api/health`. While no user exists, the setup token is printed to stderr.

### The App object

`app.ts` holds what every module needs, passed as the first argument (`app: App`): `cfg`, `log`, `db`, `box`
(SecretBox), `bus`, `settings`, `docker` (`DockerHolder`: `.get()` returns the client or throws
`DockerUnavailableError`, `.requireReachable()` also throws while Docker is known not to answer), `setupToken`,
`instanceId`, `trustedProxies`, `allowedHosts`, `engine`, `metrics`, `caddy`, `notify`, and what this start schedules
(`autoCleanupScheduled`, `updateScheduled`).

### Live updates: the bus

`bus.ts` carries server-side changes to browsers. A `Change` names what changed: `projects`, `project`, `service`,
`deployment`, `domains`, `caddy`, `networks`, `volumes`, `settings`, `variables`, `cleanup`, `updates`, `notifications`,
`files` or `system`. It also carries deployment log lines (`n`, `t`, `s`: out, err or sys, `m`, `k`: deploy or build)
and `deploymentDone`.

`trpc/routers/events.ts` turns these into tRPC subscriptions over the WebSocket. In the browser,
`apps/web/src/lib/live.ts` maps each change kind to the queries to refetch. When code changes data that a page
shows, it calls `app.bus.change(…)`; a new kind of data needs an entry in `live.ts` too. `channel()` in `bus.ts`
turns callbacks into a subscription's stream; the deployment logs and `images.pull` use it too.

### Data model

The schema is the files in `apps/server/src/db/migrations/`, `001_init.sql` first. `db/migrate.ts` applies the
`NNN_name.sql` files not applied yet in order, each in a transaction, after copying a database that already holds
data (`backups/pre-migrate-*.db`), and records them in `schema_migrations`. A file is applied once per database, so
an install keeps its data across upgrades only when each change gets a new file, never an edit to one that is in the
repository (`apps/server/test/unit/migrations-frozen.test.ts` holds each file's hash and fails on an edit). A stored
shape that changes (specs, drafts, snapshots, settings) gets a transform where it is read.

| Table                   | What it holds                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `settings`              | key/value: `serverLanIp`, `panelRoute`, `globalVars`, routes, theme, GitHub, backup, cleanup           |
| `users`                 | the admin account (one)                                                                                |
| `sessions`              | sign-ins, by token hash, with the session key's hash for one over plain HTTP                           |
| `known_addresses`       | where each account signed in or used Space station from in the last 30 days, for the sign-in limits    |
| `projects`              | slug, name, shared variables and staged draft, network settings, a cut-short delete's volumes          |
| `services`              | slug (immutable), icon and colour, `spec` (applied), `draft`, `pending_delete`, active deployment      |
| `deployments`           | one per deploy: status, trigger, strategy, the spec and env snapshot, image, mounts, commit, container |
| `deployment_steps`      | the durable steps of a deployment (source, infrastructure, create, start, health, activate…)           |
| `networks`              | shared networks, with their address settings (`settings`)                                              |
| `network_recreates`     | a network recreate in progress: old and new networks, the containers to put back (see Recovery)        |
| `tracked_images`        | images Space station pulled (or deployed before it tracked pulls), since when unused                   |
| `service_updates`       | per service: what the last update check found, for which deployment, and the auto-update switch        |
| `notification_channels` | where notifications go: type, address, sealed token, events, when it last sent, its last error         |
| `notified`              | what was told last, a state per key: a message is made only when it changes                            |
| `notifications`         | the notification center: every message, with its page and when it was seen                             |
| `file_versions`         | the Files page's history: a file's earlier texts (encrypted), who saved them and when                  |
| `dns_credentials`       | DNS provider tokens (encrypted)                                                                        |
| `domains`               | public domains: certificate mode and status, DNS check                                                 |
| `audit_log`             | who did what: sign-ins, applies, starts and stops, deletes, reveals, backups, file changes, settings   |
| `metrics_1m`            | one-minute averages per service, kept 7 days                                                           |

Specs are JSON (`ServiceSpec` in `packages/shared/src/spec.ts`). Variable values inside them are encrypted before
they are stored (`core/specs.ts`), and so are the deployment env snapshot and the tokens. `core/records.ts` reads and
writes projects, services and deployments; routers and the engine go through it.

A spec's `ports` are port mappings only (a container port, its protocol, a host port and the address it listens on,
`''` for the server's LAN IP); its `routes` are its HTTP addresses (a subdomain of a domain, to a container port, TCP
by nature). Ports nobody maps need no entry: other containers on the service's networks reach every port. Every
reader parses stored specs with `serviceSpecObject`, which fills defaults; the rules an edit must pass are
`serviceSpecSchema`'s, so a stored spec always loads. A spec may not use a host port twice (per address and protocol;
in host network mode a mapping has one port, the container's own, and no address: the checks, the diff and
`sameSpec` leave it out) or list a hostname twice. `MAX_PORTS` and `MAX_ROUTES` limit what `services.create` and
`services.update` accept, never what loads.

The data directory (`SPACE_STATION_DATA_DIR`: `/data` in production, `apps/server/data` in development) holds `space-station.db`,
`space-station.lock` (empty, locked while Space station runs), `master.key`, `backups/` (database copies),
`deployments/` (`<id>.jsonl` build and deploy logs, `<id>.runtime.jsonl` the last runtime log of a removed container)
and `volumes/` (a folder per service volume, see [Volumes](#volumes)). Builds use a temp directory per build.

### Staged changes and apply

Every edit is a draft: `services.draft`, `services.pending_delete` and `projects.shared_vars_draft`. A new service has
a draft and no spec. Nothing touches Docker until an apply.

- `engine/apply.ts` `stagedSummary()` lists a project's staged items (create, update, delete, redeploy) with their
  field changes (`diffSpecs`, `diffVariables` in `packages/shared/src/diff.ts`), the strategy each needs
  (`predictStrategy`, against the settings the running container was deployed with, which after a failed deploy are
  not the applied ones), warnings (`specWarnings`) and errors: host-port clashes (`engine/ports.ts`), hostnames used
  twice, broken variable references (`crossServiceProblems`), and a CPU limit above the server's CPU count, which
  Docker refuses (`resourceChecks`; a memory limit or reservation above the server's memory is a warning, as Docker
  takes it, and so is a limit the server's kernel does not support, `hostLimits()`, as Docker leaves it out). The
  server's size is `docker/host.ts` `hostResources()`: `docker info`'s CPUs and memory, kept per connection for 30 s,
  null while Docker does not answer (the check is then skipped; a failure is not kept, so a review asks once for all
  its services); the System page and `system.host` read it too. A service that asks for GPUs Docker shows no sign of
  gets a warning (`gpuWarnings`, from `hostGpus()`: the same answer of `docker info`, and the server's cards), never
  an error: Docker does not say which GPUs it can give, so only the deploy can tell. A service whose resolved
  variables change because of staged edits elsewhere (a shared variable, a service it refers to) gets a staged
  redeploy (`derivedRedeploys`).
- `applyStaged()` holds the project's lock (`withProjectLocks` in `engine/locks.ts`, which `rollbackTo()` and the
  project delete take too). It refuses while there are errors, or when something was staged or discarded while its
  checks waited for Docker (an edit does not take the lock), promotes the drafts to specs, queues the deployments in
  dependency order (a service deploys after the services its variables refer to and the ones it depends on), then runs
  the staged deletes. Each is read again right before: one taken back meanwhile is not run, and when the apply gave
  the kept service's hostname or host port to another one, `keptClashes` says so. Once a delete runs, the service's
  staging steps are refused. The review refuses a Depends on list that names the service itself, a service the project
  does not have, or closes a loop, and the staged delete of a service another one still depends on (see Dependencies).
- `discardStaged()` drops the drafts (audited, `changes.discard`); `changes.discardShared` only the staged shared
  variables (audited, `changes.discard_shared`, by the project's slug and without the variables). A service whose
  delete runs is left as it is. `rollbackTo()` queues a deployment of an old deployment's snapshot. The settings it
  saves leave out of Depends on a service that is gone or would close a loop (`restoredDependsOn`); its preview
  compares with those settings, and its warnings name what is left out.
- One service's staging steps are `trpc/routers/services.ts` procedures, each audited with its target
  `<project>/<service>`: `create` (`service.stage_create`), `duplicate` (`service.stage_duplicate`, by the copy's
  name, from which service), `discard` (its draft and staged deletion, `service.discard`), `stageDelete`
  (`service.stage_delete`, typed to confirm), `unstageDelete` (`service.unstage_delete`); a service never deployed is
  removed at once by `discard` or `stageDelete` (`service.remove`). A settings edit (`update`) is not: the apply's
  entry (`changes.apply`) lists what it deploys.
- `rename` saves a service's name, icon and icon colour at once, without staging (they are cosmetic), audited as
  `service.rename` with what changed; a save that changes nothing writes and audits nothing.
- `duplicate` stages a new service from another's settings as its sheet shows them (`draft ?? spec`), so a service
  never deployed can be copied, and so can one staged for deletion. It is made on the server, as the browser never
  gets secret values. Port mappings and HTTP addresses are copied as they are: the review's checks
  (`crossServiceProblems`) refuse the deploy while the original holds them. `volumes` renames the volumes the copy
  mounts: the Duplicate dialog gives each one a new empty volume (named in `apps/web/src/lib/duplicate-service.ts`);
  a volume left out is shared with the original, which the review warns about. The project's services are numbered again
  with the copy right after the original. Variable references are copied as written: `${{KEY}}` is then the copy's
  own variable, `${{<original>.KEY}}` still the original's.
- `duplicate` with `projectId` stages the copy in another project instead: last in its order, placed by the page, its
  slug checked against that project's services, its references resolved there (the review refuses one that does not
  resolve). The copy is an ordinary new service, so every name built from the slugs (container, network,
  `<service>.<project>.internal`, built image) is its own, and nothing in the engine changes. There is no move: a
  service's slugs, and the names built from them, never change; deleting the original after the copy is up is the
  user's own step.
- The web shows this in `apps/web/src/features/staged-changes.tsx` (the review sheet) and
  `components/staged-pill.tsx`; `trpc/routers/changes.ts` serves it.

### Projects

A project is a row of `projects`: slug (immutable: network and DNS names use it), name, description, shared variables
and their staged draft. `projects.update` renames it and is audited (`project.update`, what changed). Its settings
page has the rest (see Web app).

Deleting one is `deleteProject()` in `engine/projects.ts`, under the project's lock, so an apply or a rollback asked
for meanwhile waits and then finds the project gone. It is refused, before anything is deleted, when the slug typed
(`confirm`) does not match, while the project has services and `deleteServices` is off, while one of them is busy
(`Engine.busy`: a deployment queued or running, a start, stop, restart or delete, a recovery), when a service's
settings cannot be read, and without Docker while it has services. Otherwise it deletes the services one at a time
through `Engine.deleteService()` (which takes each service's own lock; the two kinds of lock never nest the other
way, and `KeyedMutex` is not reentrant), reading the next one from the database each time, so a service staged
meanwhile goes too, then the project's row with nothing awaited after the last check, then, under the locks of its
two networks (`withNetworkLocks`), the marker of a recreate left unfinished and the networks
(`removeProjectNetworks`, best-effort): a resume of that recreate at start holds the same locks, so it either finishes
before the networks go or finds its marker gone. With `withVolumes`, each service's volumes go right after that service
(`Engine.removeUnusedVolumes()`, the pass `deleteService()` makes for one service). One another service of the project
still uses (in its settings, or only in its staged changes) is kept then and looked at again with that service, and
the volumes kept on the way once more at the end, before the row goes, so two of its services on one volume do not
keep it for each other; one a service of another project uses stays. Before the first service goes, the volumes it
looks at are recorded on the project's row (`projects.delete_volumes`): a delete cut short by a restart leaves the
project with the record, and the next delete with volumes looks at those too, so neither a deleted service's volumes
nor one kept for a sibling's staged mount is left behind for a retry to miss. A service Docker refuses stops the
delete there: the services before it stay deleted and their volumes are handled as usual, the rest and the project
stay (with the record), and the error says which (a `project.delete_failed` audit entry has it).
A finished delete is one `project.delete` entry listing the services and the volumes removed and kept, next to each
service's own `service.delete`. `projects.deletePreview` (`projectDeletePreview()`) tells the dialog beforehand the
same: the services, which are busy, which have settings that cannot be read (`unreadable`, why: the project page
leaves such a service out, and the dialog lists it as "settings unreadable" with the delete held back, as the server
refuses it), the volumes (those a delete cut short recorded included) and per volume why it would stay (`volumeKeptBecause` in `core/usage.ts`, and
`core/volume-list.ts` for a Docker volume of that name this install did not create; volumes not created yet have
nothing to remove and are left out).

### Import

`imports.preview` and `imports.stage` (`trpc/routers/imports.ts`) turn a pasted Compose file or `docker run` commands
into staged services of a project, a new one or one that exists. Nothing runs: they are staged changes like any
others, reviewed and deployed the usual way. Both are mutations, so a file's secrets never travel in a URL.

- Reading (`import/compose.ts`, `import/docker-run.ts`) gives a draft: per service a spec, its mounts, `depends_on`
  and notes (`info`, `warn`, or `skip` for what is left out), and the file's `${VAR}` names. Text is read as
  `docker run` when a line starts one (after `$`, `sudo` and comments; backslash lines joined; commands split at an
  unquoted `;`, `&&`, `||`, `|` or lone `&`, redirections dropped; other `docker` commands are skipped with a note),
  else as YAML (duplicate keys refused, merge keys allowed; an error carries its line). Compose interpolation is
  Docker's (`$$`, `${VAR:-default}`, `${VAR:?error}`, `${VAR:+alt}`, …, `Interpolator` in `import/common.ts`): a
  `${VAR}` that is a variable's whole value or a part of it becomes a reference to a project shared variable of that
  name, valued from the pasted `.env`, else the default, else empty with a warning. Compose fills in each place on its
  own, so a place whose default differs from the shared value keeps its own written in, with a note. Elsewhere (ports,
  image, command) it is substituted before the setting is read, so a number or a switch may be a variable too.
  `env_file` and `--env-file` read the pasted `.env`: for a Compose file as Compose does (`composeEnv` in
  `import/plan.ts`: a `${NAME}` in a value is filled in from the values above it, but not in single quotes or where
  the `$` is written `\$`), for `docker run` as written. A local `build:` is left out with a note; a GitHub URL as its
  context becomes a GitHub source. Everything without a setting here (`logging`, `security_opt`, `secrets`, `configs`,
  …) gets a note naming it, never silence.
- Planning (`import/plan.ts`, `fullPlan`) places the draft on this server: slugs made unique and checked as a new
  service's (`core/slugs.ts`, which `services.create` and `projects.create` use too); named volumes
  `<project>-<name>`, never one a service already uses or one with a folder (`uniqueVolumeName`), so an import never
  shares a database's data by accident (an external volume keeps its name, with a warning when it does not exist; a
  `./folder`, or a `docker run` source that starts with a shell variable such as `$DATA_DIR`, becomes a volume, with a
  warning to copy its files in; a single file mounted that way is left out with a note, as a volume is a folder; an
  anonymous one becomes a volume too); a variable with the same value as a secret of a service it `depends_on` becomes
  `${{that.KEY}}`, so the value is set in one place; its `depends_on` (and `links`) becomes its Depends on, for the
  services imported with it (one left out gets a note); host ports another service, Space station or the proxy maps
  (the proxy's two also while there is no domain) get a warning (the review refuses them). A secret whose value is a
  placeholder (`isPlaceholder`: `changeme`, `example`, `<…>`, …) is replaced with a random one (`generateSecrets`),
  the same value wherever the file repeats it, but only when every place it appears is a whole secret's value; a
  placeholder also inside a URL, a plain variable or a command stays, with a warning. Into an existing project a
  shared variable it has keeps its value. `previewImport` blanks every secret value before it answers.
- Staging (`applyImport`) plans again and refuses an unreadable file, a project problem, no service chosen, or a chosen
  service whose spec does not validate or has more than `MAX_PORTS` port mappings. In one transaction it creates the
  project (when new), adds the shared variables it lacks to the project's draft, and inserts each service (last in the
  order, the icon the dialog guessed) with its spec as its draft, so the page places the cards and the review lists
  every service as new. It audits `project.create` (when new) and `project.import` (the format, the services and how
  many secrets it generated).

### Deploy engine

`Engine` (`engine/engine.ts`) runs one queue per service (`KeyedMutex` in `engine/locks.ts`); builds run one at a
time. `enqueue()` creates the deployment row (status `queued`) and returns its id. `#run()` then goes through the
steps, each recorded in `deployment_steps` and logged (`engine/logger.ts`):

1. **source**: pull the image or build from GitHub (`github/build.ts`). Status `building` during a build. The pull
   follows `pullOrLocal` (`engine/images.ts`), the rule the New service dialog's pull follows too: when the registry
   fails (down, rate limited, a tag only built on this server), the copy Docker already has is used, with the
   registry's message as a warning line in the log; a cancelled pull never falls back, and without a local copy the
   deploy fails with that message. An update falls back only to a copy with the digest its check found (another
   service's pull brought it); otherwise it fails there, with the running container untouched. Docker's pull errors
   quote URLs, so `redactUrls` (`security/redact.ts`) hides their passwords and query strings (registries sign
   download links there).
2. **infrastructure**: make sure the service's networks and volumes exist (`engine/infra.ts`; volumes below).
3. **Strategy**: `live` when only things `docker update`, network changes or Caddy can apply changed (same
   container fingerprint, `spec-to-container.ts`, which hashes the lists Docker takes as sets in a fixed order, as
   `diffSpecs` compares them); `start-first` when `canStartFirst(spec, prevSpec)` in
   `packages/shared/src/diff.ts` allows it and the old container runs; else `recreate`. Start-first needs bridge
   networking, no port mappings, no mounts, and no devices, GPUs or privileged mode on the new spec or the previous
   one.
   A change to the port mappings needs a new container (in host network mode they publish nothing, so there it is
   live); a change to the HTTP addresses is live, as Caddy applies it.
4. **update** (live), or **stop-previous** (recreate only), **create**, **start** and **health**: the health gate
   (`engine/health.ts`) waits for the service's health check (an HTTP probe from a busybox helper that shares the
   container's network namespace, the image's HEALTHCHECK, a command, or a minimum uptime), then watches for crashes.
5. **activate**: in one transaction the new deployment becomes `active` and the previous one `superseded`. The new
   container joins the names networks and the Caddy routes move to it. From here, a failing step no longer undoes
   the deploy.
6. Start-first: after 3 seconds (`DRAIN_MS`) the old container stops. Then retention: the containers of the
   service's inactive deployments are removed with their anonymous volumes, after their last runtime log lines are
   saved, and an image Space station built for one goes with it. Only the active container stays, and every deployment
   that ran in a removed container (live updates hand one on) turns from `superseded` to `removed`. The exception is
   the service's latest deployment when it failed or was cancelled: its container stays, stopped with restart policy
   `no`, until the service's next deployment ends. The same rule runs for every idle service at startup.

When a step before activate fails, the new container is stopped and kept for its logs, and the previous container is
started again: the auto-rollback. Cancel works until the point of no return. Deployment statuses (`packages/shared/
src/status.ts`): queued, building, deploying, active, superseded, failed, cancelled, removed.

Start, stop and restart act on the active container and create no deployment. A start or restart whose container, or a
network of it, is gone fails with an error that says to redeploy. Start and Stop from the API go through
`engine/dependencies.ts` first (see Dependencies). `deleteService()` removes the service's containers, routes and built
images, and its volumes only when asked: once its row is gone, it removes each volume no other service uses
(`removeUnusedVolumes()`, `core/usage.ts`, every project) and reports the ones it kept, and why, in a `DeleteResult`,
which the apply passes on (`keptVolumes`) and the audit log records. A volume it could not remove is reported
(`volumeErrors`), not thrown: the service is already deleted. A deployment log or built image it could not remove is a
warning in the server's log. A project delete calls it for each service without volumes and makes that pass itself
after each one, to weigh the project's volumes together (see Projects).

`exclusive()` holds the locks of several services at once, for work on their containers that no deploy or action may
cross (a network recreate). It is refused (`ServicesBusyError`) when one of them is busy, before any lock is taken,
rather than wait behind a deploy; otherwise it claims every lock in the same tick, in sorted id order, so a deploy or
action asked for afterwards waits, and the services read as busy meanwhile. Not reentrant, like every lock here.

### Dependencies

A service's `dependsOn` (its Depends on, Compose's `depends_on`) lists the services of the same project it needs, by
slug. Only the services picked count: a variable reference (`${{db.URL}}`) orders deploys and draws an arrow, but
never starts or stops anything. The graph helpers are pure, in `packages/shared/src/dependencies.ts`
(`dependenciesOf` in start order, `dependentsOf` in stop order, `dependencyProblems`, `dependencyLoop`), so the review
and the web app's picker (`apps/web/src/lib/dependencies.ts`) say the same.

- **Start** (`startWithDependencies` in `engine/dependencies.ts`, behind `services.start`): first the services it
  depends on, directly or through others, that are stopped or whose container does not run, deepest first; each must
  pass its own health check (`engine.waitHealthy`: the deploy's `healthGate`, without the crash watch) before the next
  one starts. One that cannot start or is not healthy in its health timeout stops it there: the ones started so far stay
  running, and the service is not started.
- **Stop** (`stopWithDependents`, behind `services.stop`): first the services that depend on it, directly or through
  others, that run or are meant to, the top-most first; each stays stopped (`desired_state`), across reboots too.
- **Restart** acts on the one service. Restarting the services that depend on it too (as Compose's `restart` does) was
  left out on purpose: most apps reconnect, and the restart policy brings back one that crashes.
- **Deploys** (apply, redeploy, rollback) only wait for what a service depends on; nothing else restarts, as a deploy
  can switch over without a pause, which restarting the services that depend on it would undo.
- Each step is the engine's own `start` or `stop`, under that service's lock, audited with `<project>/<service>` as
  target and `via <slug>` as detail. The graph is the applied settings', and a service with no deployment is left out.
  `services.cascade` says which other services a Start or Stop would act on, for the dialog that asks first.
- A change to the list is staged like any setting, but applied live: the container fingerprint leaves it out. The
  review refuses a list that names the service itself, a service the project does not have, or closes a loop, and the
  delete of a service another one still depends on. Import fills the list from `depends_on` and `links` (`--link`),
  for the services imported with it; the Compose export writes it back as `depends_on`, without the services that are
  stopped (a running one could not depend on them there) or that a rollback took out of the settings; a duplicate in
  another project keeps the services of the same slugs there.

### Recovery

A deploy cut short by a Space station restart is finished on the next start: `recoverInterrupted()` marks it failed and
puts the previous container back. It runs in the background; meanwhile the service shows as Recovering and its
deploys and actions wait.

A network recreate cut short (see [Network settings](#network-settings)) leaves its marker, a `network_recreates`
row, and so does one that could neither finish nor put the old networks back (Docker went away halfway): that marker
is left set to go forward. Right after `recoverInterrupted()` is called, `resumeNetworkRecreates()`
(`engine/network-recreate.ts`) takes the network locks of every pair with a marker, before either awaits Docker, so
the recovery's names sync and any deploy wait for it. Under them it reads each marker again: one a project delete
removed meanwhile is gone, one whose project or shared network is gone is dropped, and one going forward takes the
settings saved since the recreate began (`currentMarker`), so a subnet changed before the restart is the one applied.
It then finishes each recreate (creates what is missing,
reconnects what is not connected) or, when that fails or the stop came while it was rolling back, puts the old
networks back. Either way it then starts each container that ran when the recreate began and is stopped now, when it
is its service's active one and the service should run (`desired_state`): a reboot in the middle of a recreate stops
them, and Docker cannot start one while a network of it is missing (`startAgain`, a plain start of a container this
install created). Then it clears the marker and audits it as the user who asked for it. When even that fails (Docker away), the
marker stays, set to go forward, for the next start. Going back, a container Docker gives no answer for does not hold
up the others: they are put back, and the marker stays for that one; one Docker refuses is only named in the error.
Meanwhile the network's report says so (`unfinishedRecreate`), and Recreate network does the same now. A marker a run
in this process is working on reads as `recreating` instead (`markRecreating` in `engine/networks.ts`): the report
says the networks are being recreated, and another recreate is refused. The drift check waits for both.

### Networking

Names are built in `core/naming.ts`:

- `p-<project>`: the project network; services get the aliases `<service>` and `<service>.<project>.internal`.
- `s-<slug>`: a shared network (Networks page); services get only the full `<service>.<project>.internal`.
- `p-<project>_names`, `s-<slug>_names`: internal networks that carry the private names for active containers
  only, with a higher endpoint priority, so a name leads to the active container (`syncNames` in
  `engine/infra.ts`). [server-setup.md](server-setup.md#private-dns-names) explains why.
- `<prefix>-edge`: Caddy and every service with an HTTP address. `<prefix>-internal`: Caddy and Space station.

`SPACE_STATION_DOCKER_PREFIX` (default `space-station`) names Space station's own objects, `<prefix>-edge`,
`<prefix>-internal`, `<prefix>-caddy-data`, `<prefix>-caddy-config` and built images `<prefix>/<project>-<service>`,
and the Docker volumes of service volumes, `<prefix>_<volume>` (`volumeName`). It does not name service containers or
project and shared networks. Tests set their own prefix so they never meet the dev instance's objects.

#### Network settings

A project network's settings (`projects.network`, JSON) are a subnet and a gateway; a shared network's
(`networks.settings`) add an IP range and Internal. With no subnet, Docker picks the addresses. The rules are in
`packages/shared/src/network.ts`, for the browser and the server alike, each with words for the field it is about:

- The subnet is one IPv4 block, aligned, from /8 to /26 (`SUBNET_MIN_PREFIX`, `SUBNET_MAX_PREFIX`), and not a
  reserved one (loopback, link-local, multicast…); outside the private ranges is a warning. It is split in two
  (`splitSubnet`): the lower half is the network's, where containers get their addresses; the upper half is its
  `_names` twin's, where private names lead.
- The gateway and the IP range are in the containers' half; the gateway is neither its first nor its last address.
- Internal is Docker's: the network gets no route out (its containers get no default route through it), so traffic
  on it stays between its containers. Docker still gives it its gateway address (the Docker test checks this), so the
  gateway field stays. A service's containers still reach the outside through their project network, so it does not
  cut them off the internet; the UI says so. The `_names` twins are always internal.

`engine/networks.ts` adds what only the server knows (`checkNetworkProblems`): overlaps with every Docker network,
Space station's or not, with the subnets stored for other projects and shared networks, and the server's LAN IP.
`networks.check` runs it for the forms as they are typed in; a save runs it again. A subnet cannot be saved while
Docker cannot be asked; clearing one can.

`ensureNetwork` (`engine/infra.ts`) creates a network with the settings it has then (`createSettingsFor`, from
`networkSettingsFor`), passing IPAM to Docker only when a subnet is set, and wraps Docker's refusal of the addresses
in a message that says where they are set. It labels the network with the subnet and gateway those settings gave it
(`space-station.subnet`, `space-station.gateway`: `settingsLabels`), as Docker reports the addresses it picked itself
just the same. Docker cannot change the addresses of a network it has: a change saved
once the networks exist is stored, the save answers `pending`, and the state reads "differs from Docker"
(`networkState`: not created, in sync, differs, with what differs) until the user recreates the networks (below).
A subnet the settings leave to Docker matches any Docker picked, but not one the labels say earlier settings gave;
a gateway they leave out is the first address of the half, so one earlier settings set elsewhere differs too: a
subnet or gateway cleared after the networks exist reads "differs", and Recreate network applies it.
Deploys meanwhile go on using the networks as they are. The `_names` twin is created only when a container
is activated, so it can come after its network (a first deploy that failed leaves the network alone); it, or a
network created after its twin, gets the settings' addresses only when the other network of the pair already has its
half, else Docker picks (`createSettingsFor`), so a pending change never reaches half of the pair. A same-named Docker
network that Space station did not create reads `foreign` (deploys that need it fail; the save answers `foreign`);
without Docker the state is `unknown` and a save answers `unchecked`. The compose export leaves the addresses out: its
networks would otherwise ask Docker for a subnet the running ones already hold.

A save (`saveNetworkSettings`) is audited (`project.network`, `network.update`, with what changed) and emits a
`networks` change. It runs under the project locks (for a shared network, those of every project that uses it), and
under per-network locks (`withNetworkLocks` in `engine/locks.ts`) that `ensureNetwork` takes too, so a network is
never created from settings that a save is changing; one more key, taken by every save and by creating a shared
network, keeps two saves from missing each other's overlaps; `ensureNetwork` takes the locks of both networks of
the pair. The lock order is project locks, service locks, network locks, volume locks (`engine/locks.ts`; nothing
holds a volume lock while it asks for another lock); a recreate takes the first three. After writing, the save inspects both
networks again for the state it answers. A LAN IP change emits a `networks` change too, so the forms ask
`networks.check` again: its problems name a subnet that holds it.

"Suggest a block" asks `networks.suggest` (`suggestBlock`, a mutation, so each press asks Docker again) for the first
free block of a size: from 10.20.0.0 up to the end of 10.0.0.0/8, then 172.16.0.0/12 and 192.168.0.0/16. It skips
Docker's address pools (`docker info`'s `DefaultAddressPools`, else Docker's documented defaults, 172.17–31.0.0/16 and
192.168.0.0/16), where Docker puts networks created without a subnet, the /16 around the server's LAN IP, and every
block `checkNetworkProblems` says anything about, warnings included. Without Docker it refuses: an unchecked block may
be taken. Tests never take their blocks from it (Docker tests use `freeBlock()`).

`projects.network`, `networks.list` (the shared networks) and `networks.projects` (every project's network, for the
Networks page) carry a report per network (`reportFor`): the settings, the halves, the
state with the addresses Docker's networks have (the UI shows them, Docker's own choice included), and
the members (`networkMembers`): each service that uses it (`core/usage.ts`, applied, staged or leaving, marked by
`apps/web/src/lib/usage.ts` as the Volumes page marks a volume's users), its status, and its addresses on the network
and on the `_names` twin, from its active container, else one that runs, else any (`containerRank`). Other containers
Docker has on these networks (not Space station's, or of a service that left them) are listed apart, and never
touched. A list reads Docker's networks and their containers once for all its rows (`reportContext`); in
`networks.projects` a project whose settings or report cannot be read keeps its row, with why (`unreadable`) and
Docker's side alone (`bareReport`). `services.addresses` gives one service's addresses the same way, from one list of
its own containers (`serviceAddresses`): one entry per project or shared network with the `_names` address, never the
proxy's networks, none in host network mode or without a container, and `unavailable` with why, rather than an error,
when Docker cannot be asked. A save writes the answer into the
query's cache (`features/network-settings.tsx`), so the form keeps its focus and follows the save without the live
connection. What is wrong with the settings is not in the report: the form shows `networks.check`'s answer for what is
typed, the stored settings included.

**Recreating a network.** `recreateNetwork()` (`engine/network-recreate.ts`, `networks.recreate`) applies the stored
settings to a pair that exists: both networks are removed and created again with the new halves, and every container
on them is taken off and put back in place, nothing started, stopped or recreated. Each container keeps its aliases
(from its deployment's spec through `networksFor` and `namesNetworksFor`, else Docker's own) and, on the twin, the
names' endpoint priority (`NAMES_PRIORITY`), as `spec-to-container.ts` connects them; Docker picks the default route
by endpoint priority and then network name, so the order of the reconnects never moves it. A stopped container is
reconnected too and gets its new addresses when it starts. It takes the project locks (every project that uses a
shared network, and those of the containers' services), then the locks of every service on the network at once
(`Engine.exclusive`, refused while one is busy rather than waiting behind a deploy), then the network locks of both
networks and the save key, and plans again under them. It is refused, changing nothing, while a container Space station
did not create is on either network (it never disconnects one), while a service on it is busy or a container is
paused or restarting, when the settings have errors (`checkNetworkProblems`), and when there is nothing to recreate
(neither network exists, or both match), and while a recreate of them runs. Before anything changes it writes a
marker (`network_recreates`: the old networks with their ids and addresses, the new ones, each container's networks
and aliases and whether it ran); when Docker refuses the new networks (a block taken meanwhile), the old ones are created again with
Docker's old addresses, every container goes back on them, and the error says so: the settings stay saved and still
differ. When the old ones cannot be created either, the marker stays (see [Recovery](#recovery)), and running it again
puts back the marker's containers that are off the networks too, and starts again what a reboot stopped
(`startAgain`, see [Recovery](#recovery)): its answer and its error name those it started and those Docker would not
start, and the toast is a warning then (`recreatedText`). A run is audited as `network.recreate` (old and new
addresses, the containers) or `network.recreate_failed`, and emits `networks` when it starts and, when it is over,
`networks`, the project and each service. `networks.recreatePreview` tells the confirm dialog beforehand the
containers it puts back (those a recreate that did not finish left off the networks included), their addresses now,
those Space station did not create (`ours: false`, which refuse it), and the refusals in words; the browsers refetch
it with the services' deploys and states (`lib/live.ts`). The dialog applies the saved settings, so its button is off
while the form has unsaved changes. The Save button holds back changed settings with errors only: a shared
network's description saves while its unchanged stored subnet has an error (`saveDisabled` in
`apps/web/src/lib/network-settings.ts`). A shared network's delete takes the same network locks (it waits for a
recreate of it, which then finds it gone), and it and a project's delete drop the marker under them.

A names network that could not be created (a deploy carries on without it, `syncNames`) is reported by the drift
check. When it was to get the upper half of the settings' subnet (its pair has the lower half, or is not there:
`createSettingsFor`; the check reads Docker's subnets of this install's networks), the message names those addresses
and where the subnet is set, as another network may have taken them since the save; otherwise Docker picked its
addresses, and the message says its pools may be used up.

### Volumes

A volume is the server's, not a project's: services of any project that mount `pg` share it. Its files are a folder of
the data dir, `<data dir>/volumes/<volume>` (`core/volume-storage.ts`, `volumeDir`: a volume name only, and never a
symbolic link or a file in the folder's place), and its Docker volume, `<prefix>_<volume>`, is a `local` volume bound
to that folder (`type none`, `o bind`, `device` the folder as Docker sees it), labelled with `space-station.volume`
and no project. `ensureVolume` (`engine/infra.ts`) creates the folder and the Docker volume the first time a service
mounts it; an empty folder gets the image's files at the mount point, with their owners (Docker's copy-up), and a
folder already there is used as it is. `hasOwnVolume` refuses a volume of that name without this instance's labels,
one bound elsewhere (another device, a plain Docker volume), one a container of someone else uses, and an existing
volume whose folder is missing (a disk not mounted), so a service never starts on an empty folder by mistake.

Docker needs the folder's path as it sees it. `resolveHostDataDir` finds the data dir's: `SPACE_STATION_HOST_DATA_DIR`
when set; in a container, the source of its own bind mount at the data dir (`docker/self.ts` `findSelfContainer`; a
named volume there is refused); else the data dir itself, links resolved. Before it creates a volume, `verifyStorage`
writes a random value to `volumes/.storage-check` and reads it back through a helper container
(`docker/folder-helper.ts` `runFolderHelper`: busybox, no network, no capabilities, read-only root, the folder mounted
read-only, Space station's own uid) that bind-mounts the folder by that path, so a volume is never created in a
folder Space station does not see. A pass is kept for the process; a failure is asked again next time and fails the
deploy with what to change. Docker Desktop must share the folder (File sharing), and a deploy, start or restart whose
container cannot mount a volume's folder (when Docker creates it and copies the image's files in, or starts it) adds
what to fix to its error (`volumeMountHint`: a folder that is gone, File sharing, `SPACE_STATION_HOST_DATA_DIR`).

`Engine.removeVolume` deletes one, or the folder alone when it has no Docker volume: stale backup helpers, then the
stopped containers of earlier deployments that mount it (`releaseVolume`), then the Docker volume, then the folder
(`detachVolumeFolder`: a link in its place is removed, never followed; a file there is left, `FileInPlaceError`, and
the delete answers `folderNote`, as the delete dialog promises no files go). A volume's folder is a folder of the
server, so a host folder mount can name it or a folder in it (`volumeFolders`, `isInFolder`): `volumeUsers`
(`core/usage.ts`) lists the services whose settings, staged changes or current deployment do so with those that mount
the volume (`hostFolder`, "host folder" on the Volumes page), so the page, the delete, a delete with volumes and the
project delete's preview count them alike. The delete is also refused while a container mounts it that way
(`containersBinding` in `engine/infra.ts`: Docker's own volume filter matches a host folder mount only by its exact
path; Docker Desktop's `/host_mnt` paths are read as the folder's), as the files would go from under it: a service's
current container (running or not), a deployment in progress, or a container Space station did not create for a
service. A stopped container of an earlier deployment does not hold it back, as nothing starts that again (a rollback
creates a new container). The last checks (who uses the volume, asked by the caller with `keep` and read afresh for
each volume of a service delete; host folder mounts; the volume's own users) run under the volume's lock
(`withVolumeLocks` in `engine/locks.ts`) through the removal of the Docker volume and the rename of the folder; a
folder that cannot be renamed (a mount point of its own) is emptied under the lock too. A deploy takes the same lock
from making sure its volumes exist (again) to creating its container (`withServiceVolumes`), so a container is never
created on a volume a delete is removing, nor on a Docker volume of that name without its folder, nor on a folder
half deleted. A delete and a download of one
volume exclude each other (`claimVolumeDelete` in `docker/volume-backup.ts`, checked and marked before either awaits):
the delete is refused while this process prepares or streams a download of the volume, and a download while the volume
is being deleted. A service delete that keeps a volume says why in a few words (`VolumeRefusedError`'s `reason`). The
folder is first renamed to `volumes/.deleting-<volume>-<random>`, in one step, and its files are then deleted
asynchronously, so a large folder never blocks the server and a deploy that mounts the name meanwhile, or after a
restart halfway, gets a new empty folder rather than half of the old files; what a restart left behind goes when Space
station next connects to Docker (`removeLeftoverFolders`). Files Space station's process may not remove (written by a
container as root) are removed by a root helper with only `DAC_OVERRIDE` and `FOWNER` (`emptyFolderAsRoot`), only once
`verifyStorage` has confirmed that Docker's path leads to that very folder. Once anything is removed (the Docker
volume, or the folder renamed out of the volume's name), a folder whose files cannot all be deleted is reported
(`folderError`), not thrown, and the delete is still audited, a folder-only volume's too; it throws only while nothing
was removed. The review warns when a service starts to mount a volume that a service of this or another project mounts
(`engine/apply.ts`). The compose export marks volumes `external: true`, named as Space station's, with their folder in
a comment.

The Volumes page reads four procedures (`trpc/routers/infra.ts`). `volumes.list` (`core/volume-list.ts`) gives one row
per volume name found in Docker's volume list, the volumes folder (slugs only: `.storage-check` and `.deleting-*` are
never volumes) or the services' settings, with the state a deploy would find, by the same checks (`isOwnVolume`,
`isBoundTo` and their messages in `core/volume-storage.ts`, shared with `hasOwnVolume`): `ready`, `pending` (only
settings mount it), `folder-only` (adopted with its files by the next deploy that mounts it), `missing-folder`,
`elsewhere` (bound to another folder, or none) and `taken` (a same-named Docker volume of someone else). Each row has
its folder as Docker sees it and, when Space station runs in a container, as Space station does, and its users from
`core/usage.ts` with their slugs and ids, for links to the service sheet's Volumes tab. `hasFolder` says whether its
folder is there whatever the state (an `elsewhere` or `taken` row may have none), which decides its size, backup and
delete text on the page (`apps/web/src/lib/volumes.ts`); `boundTo` is the folder an `elsewhere` Docker volume keeps
its files in (they stay there when it is removed; files kept in Docker do not). `volumes.sizes` (`core/volume-sizes.ts`) walks the folders in Space station's own process,
asynchronously and at most 16 file system calls at once, counting blocks as `du` does, within 10 s per call, and keeps
each folder's size for a minute (a folder made again under the same name, another inode, is measured afresh). Not `du`
in a helper container: in production Space station runs as root in its container with Docker's default capabilities,
which read every service's files; where it runs as a user (Linux development), a folder it may not read makes the size
incomplete. A size is `complete` or a lower bound with the reason, never a wrong exact number, and the page shows a
total only when every size is exact. `system.diskUsage` adds the folders to Docker's volumes, as `docker system df`
leaves out volumes with mount options. `volumes.storage` gives the volumes folder as Docker sees it, how the data folder's path was found and the
storage check's answer (`checkedStorage`: a pass is kept for the process, so the page starts no helper once it
passed). It and `volumes.list` say that Docker is unavailable when it does not answer, rather than blame the data
folder. `volumes.delete` and `volumes.prepareBackup` take the volume's name. A click on a row, or the row's folder
button, opens the volume's files (`isRowClick` in `lib/utils.ts`, as on the Resources page; `filesBlocked` says when
there are none to open). A backup (`docker/volume-backup.ts`)
reads the folder, not the Docker volume, so a folder-only volume is backed up too: a helper container, created and
never started, labelled with the volume's name, bind-mounts the folder read-only by the path Docker sees (the storage
check must pass) and Docker's archive API streams it, every file whatever its owner; the file is named
`<volume>-<UTC time>.tar.gz`. On the page, a row shows the folder as Docker sees it with a copy button (Space station's
own path, marked so, when Docker's is not known); Space station's own path, when the two differ, is behind the row's
"About the folder of <volume>" info button, and the Docker volume's name, after the state's explanation, behind
"About <volume>" (`dockerVolumeText`). A row's actions are named after its volume; one that is not possible stays
focusable and says why in a tooltip that a tap opens too (`useTapTooltip` in `components/common.tsx`, as `InfoTip`
does), and a backup waits for the storage check to pass. Every `ConfirmDialog` gives the focus back to what opened it
(`useReturnFocus`); after a delete, whose row is gone, it goes to the Delete of the row in its place
(`focusFallback`).

A service's mounts are edited in `features/mounts-editor.tsx` (the service sheet's Volumes tab and the New service
dialog). The volume field (`features/volume-picker.tsx`) is a text field with the server's volumes as suggestions
(`volumes.list`; sizes from `volumes.sizes`, measured only once a list opens): every volume when the field takes the
focus, narrowed as you type, and "Create volume <name>" first for a valid name no volume has (none while the list
loads or failed to load: the field says so instead). A name is only text until a deploy creates the volume. It is an `AutocompleteInput`, not the button of `components/combobox.tsx`: a
name is typed as often as picked, the image's default names (`uniqueVolumeName`) are edited in place, and the focus
stays in the field. The caption under the row (`lib/volume-picker.ts`) says when a volume is new (a name only this
service's own staged settings mount is still new; one only another service's settings name is shared but not
created yet), an existing one's size (it is not called existing: no "New volume" line says as much), the state when
it is not ready in the Volumes page's words (`lib/volumes.ts`), and the other services that mount it ("Already used
by"; the service itself is left out, other projects' are named `project/service`). In the service sheet, a volume
whose folder is there has a folder button before Read-only that opens its files (see [Files](#files)). It does not name the folder (`volumes/<name>` is in "How volumes work"), an empty field has none
(its list offers the volumes and says how to make one), and none shows while `volumes.list` loads or failed, as new or
existing is not known then. "How volumes work" is a popover behind a real button: a volume is a folder of the data dir
any project can mount, kept across deploys until it is deleted on the Volumes page or with its service or its project
("Also delete its volumes", which keeps a volume another service mounts), filled with the image's files on its first
mount; a host folder is a path on the server, not in Space station's container. A path in the container that an
earlier row mounts already is said under the later row and holds back staging (`lib/mount-drafts.ts`); the temporary
folders, and paths that only their references make the same, are left to the server.

The host folder field (`features/host-folder-input.tsx`, `lib/host-folders.ts`) suggests the sub-folders of the
folder typed so far, 250 ms after the text stops changing and only for an absolute path, and a pick goes on to the
folder's own. Which paths are looked up and how they are cleaned (`//srv/./media/` is `/srv/media`) is
`packages/shared/src/paths.ts`, used by the browser and the server alike: the field takes an answer only for the
cleaned path it asked for. Leaving the field drops a trailing `/`, only from text typed or picked since it took the
focus, so tabbing through a stored path changes nothing. These lookups are not refetched when the window takes the
focus again, as each starts a helper. `hostFolders.list` (`trpc/routers/host-folders.ts`, `docker/host-folders.ts`) reads the folder as
Docker sees it, so a Space station in a container lists the server's folders, not its own: a folder helper
(`runFolderHelper`) bind-mounts it read-only by a `Mounts` entry, which Docker refuses for a missing path rather than
create it (`Binds` would, as root), so a lookup changes nothing and a missing path answers `exists: false`. It runs
`find -mindepth 1 -maxdepth 1 -type d -print0`, cut at 1 MiB; the names are read as bytes (spaces and newlines kept;
a name that is not UTF-8 is left out, as no mount could name it), sorted, at most 500 with `truncated`. Links are not
followed (inside the helper an absolute link points into the helper), so a link is looked up only when typed. A file,
a folder the helper may not read (it runs as root without capabilities: "access denied") and a path Docker cannot
mount (Docker Desktop's File sharing) are answers in words, not errors, and so are a script that runs out of time
(`ExecTimeoutError`) and a helper Docker does not create or start within 15 s (a network mount that is down may never
answer); a pull of the helper's image that times out is an error. At most two helpers run at once for the whole server
and eight more wait; any beyond are refused with TOO_MANY_REQUESTS, which the browser retries. An answer is kept 5 s
per path, and lookups of one path share one helper. `/` is listed like any folder: it is where the suggestions start,
and an admin who can mount any folder of the server sees nothing new in its names. Once the text has not changed for
250 ms, the row warns of a missing folder ("Docker creates it when the service starts, owned by root": service mounts
set `CreateMountpoint`), known from a listing the suggestions loaded (the folder's own, or its parent's when that
lists it or is missing itself), else looked up itself (`parentSays`, `useHostFolderCheck`; the line's words are
`folderCaption`). It says so whether the field has the focus or not: a line that came on leaving the field would move
Reset or Stage between the press and the release of a click. Only the start of a suggestion is not looked up while
typing, and the last answer stays until the next one comes, so the line does not go and come back with each keystroke
of a new folder's name. An answer the row checked is kept a minute in the browser.

`engine/spec-to-container.ts` turns a spec into Docker's create options: networks and aliases, host port bindings
(the port mappings, grouped per container port as Docker keeps them; none in host network mode), limits, mounts,
labels, restart policy and the `local` log driver.

Who uses a shared network, a project network or a volume comes from `core/usage.ts`: each service's applied settings, staged changes and
current deployment, with one entry per service and the reason (`applied`, `staged`, or `deployment` when only its
current deployment still has it: its settings dropped it, but no deploy without it has gone live yet, because one is
queued or running, or it failed), and whether applying the staged changes ends the use (`leaving`, also for every use
of a service staged for deletion). The Networks and Volumes pages list these services (`trpc/routers/infra.ts`,
`core/volume-list.ts`); volumes are keyed by their name, as they are the server's, and host folder mounts by their
cleaned path (`hostFolders`), which `volumeUsers` adds to a volume's users when they name its folder or a folder in
it. Deleting a network or a volume is
refused while a service is listed, while a service's settings or current deployment cannot be read, or while Docker
has a container on it that is not an earlier deployment's (`containersUsing` in `engine/infra.ts`).

### Files

The Files page of a volume (`/volumes/<volume>/files`) lists the volume's folder and edits its text files. It has three
parts on the server, behind the `files.*` procedures (`trpc/routers/files.ts`): the files themselves
(`docker/volume-files.ts`), their history (`core/file-history.ts`) and what a save does (`engine/file-saves.ts`). The
path rules, the limits and the types both sides share are `packages/shared/src/files.ts`; the line diff that the
history shows is `packages/shared/src/text-diff.ts`.

- **Reaching the files** (`VolumeFileStore`, `app.files`): every call runs a script in a busybox helper container that
  bind-mounts only that volume's folder, by the path Docker sees (the checks of `prepareVolumeBackup`: the volume's
  name, its folder, the storage check, and not while the volume is being deleted). Never Space station's own process:
  a container can plant a symbolic link in its volume, which the server's process would follow to its master key or
  its database, and which in the helper leads only to busybox's own read-only files. Where a link leads is checked
  all the same (`realpath` under the volume's root), so that one out of the volume, or to nothing, is refused in
  words (`link`) rather than shown as busybox's files. The helper runs as root with `DAC_OVERRIDE`, `FOWNER` and
  `CHOWN` only, `no-new-privileges`, no network, a read-only root and a small tmpfs, so files of any owner read and
  save, also when Space station runs as a user or in a container. Starting a container takes far longer than an
  exec, so one helper per volume is kept `HELPER_IDLE_MS` (5 minutes) after its last use, as the health gate keeps
  its probe helper; it sleeps `HELPER_LIFE_SECONDS` (8 minutes) at most and removes itself. It takes new calls only
  for `HELPER_FRESH_MS`: later, the end of its sleep could cut a call short, and a write cut short leaves a file half
  written, so the next call gets a new helper and the old one goes once its own calls are over. It carries a backup
  helper's labels (role `probe`, the volume), so a start of Space station, a delete of the volume and the clean-up
  clear it too. Its life is shorter than the age at which a download removes helpers left behind
  (`STALE_HELPER_SECONDS`), which would end a write halfway too; a unit test holds these times together. A path is checked
  before it gets here and reaches a script as arguments, never as part of its text. A script ends with an exit code
  that `failure` puts into words: a `VolumeFileError` with a code (`not-found`, `changed`, `exists`, `link`,
  `wrong-kind`, `refused`, `damaged`, `unavailable`, `failed`), which the router answers as NOT_FOUND, CONFLICT,
  PRECONDITION_FAILED or BAD_REQUEST. Every call has a deadline (a script 30 s, a write 60 s, a delete
  120 s, the helper's start 60 s): one that gets no answer ends as "did not answer in time" rather than hold the
  page, and a helper that starts late is kept for the next call.
- **Listing and reading**: a folder's entries come from one `find … -exec stat` whose records end in `//`, which no
  name holds (`parseFolderListing`): their kinds and sizes, folders first, at most `FOLDER_ENTRIES_MAX` (2000) with
  `truncated`. A name no call could name (bytes that are not UTF-8, a control character) is counted as `hidden`, not
  listed. A read gives the file's stat, its SHA-256 and its text, when it has at most `FILE_EDIT_MAX` bytes (512 KB)
  and is text (`decodeFileText`: UTF-8 without NUL bytes; a byte order mark is taken off and remembered); else why
  it is not opened (`folder`, `other`, `too-large`, `binary`).
- **Writing**: the new content travels over the exec's stdin (`execCollect`'s `stdin`) to the helper's tmpfs and is
  checked there against its SHA-256, so a connection that drops halfway never reaches the file. The file must still
  have the SHA-256 the editor opened (`expect`, else `changed`). It is then written in place, so it keeps its owner,
  its mode and its inode (a hard link, a bind mount of the one file), and read back. When that write fails (a full
  disk), the content it replaced, kept in memory too, is written again, and `damaged` says when even that failed. A
  new file or folder takes its folder's owner and permissions (a file's without the execute bits).
- **History** (`file_versions`, migration 011): per file (volume and path), what the file held before a save
  (`found`, kept only when it is not the last version known, so something outside Space station wrote it, and not
  when it is empty: a file just made) and what a save wrote (`saved`, with who). The content is sealed with the
  master key (`app.box`), as config files hold passwords. At most `FILE_VERSIONS_KEEP` (20) a file and
  `FILE_HISTORY_MAX_BYTES` (64 MiB) in all, the oldest going first. A history moves with a rename on the page
  (`moveVersions`, the files of a renamed folder too; matched without LIKE, whose wildcards a path may hold) and
  goes with a delete on the page and with the volume (`dropVersions`, `Engine.removeVolume`).
- **A save** (`FileSaves`, `app.fileSaves`) refuses what the editor does not save (the same text, too large, no
  text), keeps what the file holds, writes, keeps what it wrote, and audits (`file.save`: the sizes, never content).
  It writes the file and nothing else: no service is restarted, since a change often spans several files and the
  restart is the user's, from the service's own controls. One change of a volume's files runs at a time (a
  `KeyedMutex` per volume). `files.services` names the services whose settings, staged changes or current
  deployment mount the volume (`volumeUsers`, a host folder mount of its folder included), with their status and
  where each container has it, for the page's header and the path it gives of the open file.
- **Live updates**: `files` when a file changed (a save, a new file, a rename, a delete): the page's tree, open
  files and history read again, each through the helper.
- **The syntax check** (`core/file-syntax.ts`, `files.check`): a YAML or JSON file that does not parse gives a
  problem, with its line where the parser names one. The page asks once the typing pauses and says it under the
  editor, as a warning that never blocks the save: some apps read a dialect of their own.

### Proxy (Caddy)

`CaddyManager` (`caddy/manager.ts`) runs one Caddy container, only while at least one domain exists.
`caddy/render.ts` renders its JSON config from the domains and every active HTTP address: routes by hostname, and
one TLS policy per domain (a wildcard certificate through DNS-01, Caddy's internal CA, or HTTP only). The manager
uploads the config through the Docker archive API, runs `caddy validate`, then `caddy reload`, so a bad config never
goes live.

The image: stock `caddy:2.11.9-alpine` until anything needs DNS-01 (a DNS-01 domain or a DNS key), then
`space-station/caddy-dns:2.11.9-<hash>`, built on the host from `DNS_DOCKERFILE` in `caddy/image.ts`, and kept for good so
adding or removing a domain never recreates Caddy. A new image, address or ports need a new container; if it fails to
start, the old one is put back (`#kept`) and keeps serving.

`CaddyManager.check()` runs every minute, in turn with the applies: a Caddy that was running and has stopped, is gone
or restarts in a loop puts the status on error. It does not start it, as someone may have stopped it on purpose; once
it runs again, an apply brings the status back. Retry (`domains.retryCaddy`) stops one that restarts in a loop and
starts it with the current config, and reloads a running one with `--force`, so Caddy requests missing certificates
again. A service whose current deployment cannot be read is routed by its applied settings, with a warning on the
proxy card, so it does not hold back the others; removing a domain, setting Space station's address and saving a LAN
host are refused meanwhile (`routeUses` with `strict`).

`caddy/certs.ts` reads the stored certificates for the Domains page, and the certificate errors from the end of
Caddy's log. The manager remembers the open errors in memory, so one stays until Caddy got the certificate, also when
newer lines pushed it out. What Caddy prints is masked (`dnsTokenRedactor`, `core/domains.ts`). DNS providers
(DigitalOcean, Cloudflare) are in `dns/providers.ts`: the Caddy module, the token test and the zone list. Space
station's own hostname (`panelRoute` setting, Domains → Space station address) is routed first, over
`<prefix>-internal`, and added to the allowed hosts (`core/domains.ts`). It goes on HTTPS domains only, since on plain
HTTP the password and session cookie would cross the network in the clear: `domains.setPanelRoute` refuses a plain
HTTP domain, `domains.update` refuses to switch the domain that carries it to Plain HTTP, and `domains.delete` to
remove that domain. Nothing else writes it (domains are never renamed, and a new one carries nothing).

LAN hosts (`externalRoutes` setting, Domains → LAN hosts, `core/external-routes.ts`) are hostnames that the proxy
forwards to a `host:port` outside Docker, such as a second Pi-hole or a UniFi controller in a VM; `upstreamTls` dials
the device over TLS without checking its certificate, for devices that serve only HTTPS with a self-signed one. They
are routed after Space station's own hostname and before the services' (`#routes`). A hostname belongs to one of
them: `domains.createExternalRoute` and `updateExternalRoute` refuse a hostname a service or Space station's address
uses (however the name is split between subdomain and domain), `setPanelRoute` refuses one a LAN host has, an apply
refuses a service address on one (`crossServiceProblems`), and `domains.delete` keeps a domain while a LAN host is on
it. A target that is the proxy itself is refused, as it would loop. They are kept in the settings rather than a table
so adding them needed no schema change.

`proxyRoutes` groups the routes by upstream (and scheme, and proxy options), and every `reverse_proxy` sets
`X-Real-IP` to the client's address next to Caddy's own `X-Forwarded-For`: some apps (Vaultwarden) read only that one
for logins and IP logging.

An HTTP address has two proxy options (`bufferRequests`, `http3` in `httpRouteSchema`), set with the switches of its Proxy options popover
and applied live like the rest of the address:

- **Buffer uploads** (`request_buffers`, `REQUEST_BUFFER_MB` of each body, in memory). Caddy streams request bodies,
  while nginx reads them in full first. An app that answers before it has read an upload (a speed test's upload
  endpoint, OpenSpeedTest among them) then has Caddy end the request with its answer: the browser stops sending and
  counts the whole upload as sent, so the test reports far more than the network carries. Buffered, the browser sends
  every byte before the answer comes. Off by default, for the memory it takes.
- **HTTP/3** (on by default). Caddy offers HTTP/3 on the whole HTTPS server (an `Alt-Svc` header on every response);
  turned off, the address's route sets `Alt-Svc: clear` before the proxy runs, so its error pages say it too, and
  drops the upstream's own. Browsers then stay on HTTP/2 over TCP, and forget HTTP/3 if they had learnt it. Browsers
  report upload progress over HTTP/3 too early for a speed test. Plain HTTP domains offer no HTTP/3, so it does
  nothing there.

The compose export lists the options next to each hostname, for the proxy that replaces Caddy.

### Variables and secrets

- Server-wide variables (`globalVars` setting, Settings → Variables, `core/global-vars.ts`): `${{global.KEY}}` in
  any service's or project's variables. They are not staged (an apply is per project, and they span projects): a save
  writes them at once (audited by name, `variables.global.save`, and `{ kind: 'variables' }` on the bus), and each
  service whose resolved values change shows as a redeploy in its project's staged changes (`derivedRedeploys`
  compares the deployed values). A server-wide value can reference only other server-wide ones; the resolver and
  the save both refuse `${{shared.…}}` there. `variables.globalUses` lists which services and shared variables
  reference each one; removing or renaming one that is still referenced, by those or by another server-wide variable,
  is refused. The service slugs `shared` and `global` are reserved, since a reference would read them as those scopes.
  Their secrets are redacted from every deployment's output (`globalSecrets`).
- References (`packages/shared/src/variables.ts`): `${{shared.KEY}}`, `${{global.KEY}}`, `${{service.KEY}}`, `${{KEY}}`. Built-ins:
  `SPACE_STATION_PROJECT`, `SPACE_STATION_SERVICE`, `SPACE_STATION_PRIVATE_DOMAIN`, `SPACE_STATION_PUBLIC_DOMAIN` (reference only),
  `SPACE_STATION_GIT_SHA`. `core/env.ts` resolves them at deploy time. One resolver (`createResolver`) serves
  `resolveServiceEnv` (a service's variables) and `resolveText` (any text, as a value of a service, the shared
  variables or the server-wide ones), which also lists every variable it read, through other values too.
- References in the image name and in mounts (the volume name, the host folder, the path in the container): the
  spec keeps the text as written (a template); `spec.ts` checks what is written around the references
  (`imageTemplateSchema`, `absPathTemplate`, `volumeTemplateProblem`), so every spec stored before still loads.
  `packages/shared/src/templates.ts` (`resolveSpecTemplates`) resolves them as values of the service and checks what
  they resolve to with the strict rules (an image Docker can pull, a volume name, an absolute path, no container path
  twice). `resolveEnv` (`core/env.ts`) runs it with the variables, so its errors block the apply and its
  dependencies order the deploys like the variables'. A pass over all services of a project prepares what it resolves
  with once (`projectInputs`). A deployment stores what it resolved to: the image in `image_ref`, the mounts as JSON
  in `mounts` (migration 006; NULL for a spec without references, and for every deployment before it).
  `deploymentSpec` (`core/records.ts`) gives that run spec, which the engine, drift, the compose export, the update
  check, the port scan and volume usage read, so a rollback or a drift check never resolves again with today's values;
  `deploymentSettings` gives the spec as written, for diffs and the rollback preview. Once a variable an image name or
  mount reaches changes, `derivedRedeploys` (`engine/apply.ts`, `templateChanges`) lists the service with an Image or
  mount change from the deployed value to the new one. One that reaches a secret (`secretTexts`, `core/env.ts`) says
  only that the resolved value changes. `mountResolver` resolves the mounts of many services for volume usage, the
  delete paths and the shared-volume warning, skipping one that does not resolve; the review's mount warnings name a
  volume or host folder as it resolves, or as written when it reaches a secret; `globalUses` and the canvas's arrows
  count these references too.
- Values are encrypted with AES-256-GCM (`security/secretbox.ts`) under `master.key`. The API returns secret values
  masked (`viewSpec` in `core/specs.ts`, `variables.list` in `trpc/routers/variables.ts`); revealing one is an audited
  call (`variables.reveal`, by `<project>/<service>:<name>` for a service's, its purpose in the detail: `reveal`,
  `copy` or `edit`). A secret row copies its value without showing it (`CopyLaterButton`, `components/common.tsx`: a
  `ClipboardItem` given the reveal's promise keeps the click's user gesture; a browser that refuses holds the value
  for 30 s for a second click). Editing a secret loads its value into the dialog masked (`-webkit-text-security`, a
  row of dots where the browser has none), with an eye to show it; a value left untouched is not sent, so a newer one
  saved elsewhere is kept.
- What a reference resolves to (`variables.resolve`, `resolveTexts` in `core/env.ts`): each text resolved with
  everything staged, as the next deploy gets it, for a service, the shared or the server-wide variables, or the New
  service dialog's draft (`draftResolveTarget`: its plain values that the texts reach, and its secrets by name only,
  as a value that reaches one is never sent back). The query is sent as a POST (`lib/trpc.ts`), as many references or
  a long value do not fit in a URL. A text that reaches a secret, directly or through other values, comes back without
  a value. The rule of the UI: a setting shown and not edited shows what it resolves to, and the text as written is
  the field's that edits it. A row of a variables table shows its value resolved, each reference's value underlined
  with the reference on hover and focus, a secret as a lock (`ReferenceText`, `features/reference-text.tsx`), one
  query per table for every reference in it; its Copy copies the value as written. The card and the sheet's header
  name the image resolved (`serviceCard` in `trpc/views.ts`, `ShownSource`; as written when it reaches a secret or
  does not resolve). A deployment (`deploymentSummary`) and the image above the exposed ports are named as written too
  when the name reaches a secret, and the drift report says only that the mounts differ when one of them reaches a
  secret. A field with references (`ReferenceInput`, `features/variable-suggest.tsx`: an `AutocompleteInput` that
  completes `${{` like the value textarea) has a line under it with what it resolves to (`ResolvedLine`, each
  reference put in place by `resolvedTextView`, `lib/resolved-references.ts`) or why the query failed, and the mounts'
  captions (a new volume, its size, a missing folder) go by the resolved names. The review of staged changes keeps the
  text as written, since the text is the edit, with each reference a chip that shows its value on hover
  (`WrittenText`).
- `security/redact.ts` replaces secret values in build and deploy logs, errors and the audit log.
- `packages/shared/src/dotenv.ts` parses the raw .env editor without interpolation, so `$`, `#`, quotes and newlines
  stay as written. For the Compose import, which does interpolate, it also gives every assignment in order with a
  `template`, where a `$` that is only a `$` is written `$$`. Env values go into the container's `Env` array as they
  are.
- The editor (`features/variables.tsx`) is made of parts that show variables and know nothing of where they are
  kept (`VariablesPanel`, `VariableRowView`, `VariableDialog`, `RawEditorView`: rows, words and callbacks that return
  promises). `VariablesEditor` puts them together for the variables the server keeps (a service's, the shared ones,
  the server-wide ones): a call per change, a secret's value only through the audited reveal, and a raw editor that
  saves against the snapshot it loaded and says when the variables changed elsewhere. A new name in it that looks like
  a secret's (`looksSecret`) is saved as a secret; a variable already there keeps its flag. Edits in it hold the Table
  button back until they are staged (saved, for the server-wide ones) or cancelled. A refetch of the list that fails
  keeps the table, the raw text and an open dialog, with the error above them. `DraftVariablesEditor` puts them
  together for the New service dialog (below). What a value can reference is behind the info button beside the count.
- Suggestions in the editor (`variables.suggestions`, `core/variable-names.ts`): the names in use on the server
  (every project's services, applied or staged, and shared variables; the most used first, with how many services
  and projects use each), and for references this project's shared variables, its services but those staged for
  deletion, with their variables' names as the next apply resolves them (staged settings first), and the built-ins.
  Names only: they are the plain keys of the stored JSON, read without the master key, so no value is opened, sent
  or shown. Reading them through `core/records.ts` would open every value. The web side
  (`features/variable-suggest.tsx`, `lib/variable-suggest.ts`): the name field is an `AutocompleteInput` that leaves
  out the names the variables have already; a value field (the dialog's, and the raw editor's) completes a reference
  as it is typed: `${{` opens a list under it with `shared.` and the other services, which go on to their names (a
  service's built-ins too), then the same service's names and built-ins (a shared value has none); a picked variable
  closes it with `}}`, as typing one does, and a picked scope changes only the scope of a name already there. The
  variable the value is of is never offered where it would name itself (a circular reference); in the raw editor
  that is the entry whose value the `${{` is in. The textarea stays a textbox (`useAutocomplete` for the list) and the
  list opens at the `${{`, found with a hidden copy of the textarea, also while the suggestions load: it shows when
  they arrive. The list refreshes on the variables path's live updates and when a project is deleted. Unknown
  references are still warned about where they were.

### GitHub builds

`github/api.ts` talks to the GitHub REST API (repositories, branches, commits) with the token from Settings, which
`github/token.ts` opens for the dialogs, the deploys and the update checks. `github/git.ts` lists branches, and tags
for a deploy or an update check (a branch wins over a tag of its name), with `git ls-remote`, and fetches exactly one
commit; the token reaches git through `GIT_CONFIG_*` environment variables, never the URL or argv. `github/build.ts`
runs `docker buildx build`, streams its output as the build log (`k: 'build'`), and skips the build when an image with
the same build key (commit, build settings, build-time values) exists. Build arguments reach the docker CLI under
their own names through its environment, so names the CLI reads itself (`PATH`, `DOCKER_HOST`, …: `CLI_ENV`) are
refused; a secret goes under a name of Space station's own, so it can have any. A fetch may take 10 minutes, a
build 60. Every child process runs through `security/spawn.ts`: argv only, no shell, an explicit environment, stdin
closed. A cancel or a timeout sends SIGTERM, then SIGKILL after 10 s.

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
- Runtime logs come from Docker (`docker/logs.ts`); lines that arrive within 50 ms go to the browser together. The
  Logs tab shows the active deployment's container or, while a service has none, that of the one in progress, else of
  the newest that started: `loggedDeployment` (`trpc/views.ts`) decides, for the stream (`deployments.runtimeLog`)
  and for the sheet, which opens a new stream when it changes. Build and deploy logs are the JSONL files above.
- `metrics/sampler.ts` samples every running service every 10 s, keeps an hour in memory and stores one-minute
  averages for 7 days. While a start-first deploy overlaps, a sample adds up the old and the new container.
  `trpc/routers/metrics.ts` groups them to about 360 points per range (`metrics.service`, the Metrics tab).
- The Metrics tab's 10m range is live: `metrics/live.ts` `LiveMetrics` opens Docker's stats stream (a reading a
  second) of each running container of a service while a browser watches it (`metrics.live`, a subscription), and
  makes a point every 2 s of the readings in between, averaged: 300 points over the 10 minutes. Viewers share one set
  of streams, which ends a minute after the last one leaves; the container list is read again every 5 s, so a deploy's
  new container joins. The tab draws `metrics.service`'s 10-second samples up to the first live point
  (`withLive`, `features/metrics-ticks.ts`).
- `metrics.overview` (the Resources page, `pages/resources.tsx`) lists every service of every project. For each it
  gives the CPU and memory now (the sampler's `current`), the limits of its active deployment (`deploymentSpec`, not
  newer settings), the highest stored minute of the last 7 days and the hours of minutes stored. It also gives the
  server's CPUs and memory (`hostResources`). The highest minute comes from one grouped query over `metrics_1m`. That
  query leaves out the minutes when a deployment of the service ran, listed once by a recursive CTE and joined by
  service and minute: a memory limit applies to each container, and a start-first deploy's minutes would read
  double. It is kept for the current minute, since the table changes only once a minute. The hints, the sort and the
  totals are `apps/web/src/lib/resources.ts`, with the thresholds as named constants (90% of the limit, a limit 4×
  the use, 24 hours of samples, and a suggested limit of the first memory slider stop at 1.5× the highest minute). A
  hint links to `#resources`, the Resources section of the service's Advanced tab, which scrolls into view on
  arrival.
- `engine/drift.ts` `DriftChecker` compares every active container with its deployment every 60 s. It only reads;
  a redeploy is the fix it offers, except for a limit the server's kernel does not support, which a new container
  would miss too. Busy services are skipped.
- Exposed ports (`trpc/routers/ports.ts`): `ports.exposed` reads the EXPOSE list of the image a service will run,
  for the Networking tab's exposed ports list without a scan. It reads the image of the settings that tab edits (the
  staged ones when there are any, so a staged change of source shows the new image's ports) and only inspects: it
  never pulls, builds or starts anything. For an image source that is the image the active deployment runs when it
  was deployed from the same reference (an apply keeps that image even after a later pull moved the tag), else
  Docker's copy of the reference (`local`), else nothing (`not-pulled`); for a GitHub source the active deployment's
  build (by image id, then its tag) when it was built from the same repository, root directory, Dockerfile and target
  (another branch or commit of it counts), else nothing (`not-built`). It answers single ports and ranges apart
  (`groupExposedPorts`), the image (`origin`, reference, id, commit) or the reason there is none
  (`ImageExposedPorts` in `packages/shared/src/spec.ts`); `lib/live.ts` refetches it on `project`, `service`,
  `deployment` and `variables` changes (an image's name can refer to a server-wide variable).
- Port detection: `docker/probe.ts` and `docker/proc-net.ts` read the ports a service's container listens on, from
  `/proc/net` in a busybox helper that shares its network namespace, for the exposed ports list ("Scan the running
  container", `ports.detect`): what the container really opens, which its image may not EXPOSE. `docker/hub.ts`
  lists Docker Hub tags (`images.tags`) and searches Docker Hub's repositories (`images.search`, with pull counts;
  when Docker Hub cannot answer, the daemon's own search, stars only).
- Images: `engine/images.ts` reads an image (`inspectImage`: exposed ports, volumes, health check, user) and pulls
  one (`pullImage`, with readable lines for a deploy log and per-layer progress, `onLayer`; its signal ends the request
  to Docker, which stops the pull). `images.pull` (`trpc/routers/infra.ts`) is the New service dialog's pull, a
  subscription: the layers at most every 250 ms (`PULL_PROGRESS_MS`), then what the dialog fills in from and the
  fallback warning, or the error "Cannot pull <ref>: <reason>". Unsubscribing stops the pull.

### Terminal

The service sheet's Terminal tab is a shell in the service's running container, over a WebSocket of its own:
`GET /api/services/:id/terminal?cols=&rows=[&root=1]` (`http/terminal.ts`; a plain GET gets 404). Not a tRPC
subscription, which carries the server's messages only. Binary frames are the terminal's bytes, both ways; text frames
are JSON (`packages/shared/src/terminal.ts`): `auth` and `resize` from the browser, `ready`, `exit` and `error` from
the server.

- Checks: the request guard (Host, a same-origin Origin) runs on its upgrade like any other. The route reads the session
  from the cookie; for a session signed in over plain HTTP, the browser's first message is `auth` with its session key
  (see [Auth and request checks](#auth-and-request-checks)), and nothing opens before it arrives (10 s at most). It
  tracks the socket with the session (`auth/socket-registry.ts`), so signing out, or a revoked or expired session,
  closes it with 4401 and the browser signs in again. The container is the active deployment's, and must pass
  `isOurs` and be running. Each terminal that opens is audited (`service.terminal`, "as root" when asked); what is
  typed is never stored or logged.
- The shell (`docker/terminal.ts`): an exec with a TTY and stdin, of the size the browser asked for, as the container's
  user or uid 0. It runs `sh -c` that prints its PID, then `exec`s bash when the image has it, else sh: the same
  process. The PID line is read off the output and never reaches the browser. An image without `sh` on its PATH gets
  "This image has no shell". Once the shell ends on its own (exit, or its container stopped or replaced by a deploy),
  the browser gets `exit` with the code and whether the container stopped, after the last of the output.
- Ending it: Docker has no call that ends an exec, and a shell whose connection drops keeps running. So when the socket
  closes, `end()` signals the shell's PID from a second, short exec as the same user: HUP, then KILL if it still runs
  after 2 s, and only while Docker says the exec still runs, so the PID is the shell's and never a reused one. A
  shutdown ends every open terminal's shell before the server closes (`preClose`, at most 5 s).
- Limits: 8 terminals at once on a server; a ping every 25 s, the socket closed after 10 s without a pong (a browser
  that vanished); the shell's output paused while more than 1 MiB waits for the browser.
- The web (`features/service-terminal.tsx`, rules in `lib/terminal.ts`): xterm.js and its fit add-on, in a chunk of
  their own that the sheet loads on the tab's first visit. When it can't be loaded (the server was upgraded since the
  page was opened), only the tab says so and offers to reload the page, so the edits in the sheet stay. The tab then
  stays mounted until the sheet closes, so a look at another tab keeps the session; closing the sheet closes the
  socket. Escape typed in it is the shell's (the sheet's `onEscapeKeyDown` lets it be), as is Tab, so Ctrl+M
  (Control+Shift+M on a Mac) takes the focus back to the tabs. Off a Mac, Ctrl+K typed in it is the shell's too, not
  the command palette's. Open as root, and back, starts a new session; the old one's shell ends.

### Auth and request checks

- First run: the setup token (`auth/setup-token.ts`) is needed to create the one admin account. Passwords use
  argon2id, or scrypt where that is missing (`auth/password.ts`).
- Sessions (`auth/sessions.ts`): opaque tokens stored by hash, 30 days. The cookie is `space_station_session` over HTTP and
  `__Host-space_station_session` (Secure) over HTTPS, HttpOnly and SameSite=Strict. Signing out closes that session's
  WebSockets (`auth/socket-registry.ts`).
- The session key (`packages/shared/src/session.ts`): browsers send a cookie to every port of an address, so on
  `http://ip:3000` any service on another port of that IP receives the plain cookie. A sign-in over plain HTTP therefore
  answers with a second secret, stored by hash in `sessions.key_hash`, which the web app keeps in localStorage (per
  origin, port included: `lib/session-key.ts`) and sends with every request: the `x-space-station-key` header on HTTP
  (`lib/trpc.ts`), the tRPC WebSocket's connection parameter `key` (its first message, never the URL), and the
  terminal socket's first message. The plain cookie counts only for a session that has a key, with that key; the
  `__Host-` cookie only for a session signed in over HTTPS, which has none, and it wins when both are sent. A token
  taken from one cookie never works in the other. A backup download carries no header: its single-use link stands in
  for the key, and belongs to the session that asked for it.
- Sign-in limits (`trpc/routers/auth.ts`, `auth/guards.ts`): addresses count by `addressKey` (an IPv6 address by its
  /64, an IPv4-mapped one as IPv4). 10 attempts a minute per address, 20 per 15 minutes per account and address, and
  per account from everywhere: once more than 20 attempts in 15 minutes came from at least 3 addresses the account
  doesn't know (`RateLimiter`'s `minSources`), it takes sign-ins only from its known addresses until the window ends.
  Known (`known_addresses`, `auth/sessions.ts`): signed in from, or used from, in the last 30 days, noted at each
  sign-in and whenever an HTTP request renews a session (`rememberAddress`), so a device in daily use stays known after
  signing out. Their attempts never count towards that lock. One address alone stays under its own 20, so it can't
  lock the others out. Names that are no account count in limiters of their own, so made-up names can't push a real
  account's counts out of the maps (100k keys at most each). A `WorkLimiter` runs 2 password checks at once with 16
  waiting (known addresses go first); past that a sign-in is refused at once. The limiters are in memory: a restart
  clears them.
- Every request: the Host header must be an IP, `localhost` or a configured hostname (`auth/guards.ts`, against DNS
  rebinding). `index.html` is never served as a static file: the not-found handler sends it with the accent colour. A
  missing file under `/assets/` gets a 404 instead, so a tab left open across an upgrade learns that the old script is
  gone. Scripts and stylesheets go out as the `.br` or `.gz` the web build wrote next to them
  (`apps/web/vite.config.ts`), when the browser takes one. Every change and WebSocket upgrade needs a same-origin
  Origin header. Helmet sets the CSP.
- tRPC procedures are `publicProcedure` or `protectedProcedure` (`trpc/init.ts`); almost everything is protected.
- Volume backup downloads (`http/backup-download.ts`) use a one-time token that expires after a minute, belongs to
  the session that asked for it, and is audited.
- The Terminal tab's WebSocket (`http/terminal.ts`) is the second one: the same guard, the session from the cookie and
  the key in its first message, tracked like the tRPC socket's (see [Terminal](#terminal)).

### Cleanup

`engine/cleanup.ts` holds one pass that the automatic run (`runAutomaticCleanup`, daily) and the System page's "Clean
up now" (`system.cleanupPreview`, `system.cleanupRun`, `features/cleanup.tsx`) share. It may remove:

- **Images Space station pulled.** A deploy's source step and the New service dialog's pull
  (`engine/image-tracking.ts`, `trackPulledImage`) write a `tracked_images` row (`pulled`) only after a pull that
  fetched an image (`pullOrLocal` answers `fetched`), never for an image Docker already had (a pull that found it up
  to date included) or a local image a deploy fell back to. Each pass sets `unused_since` once an image is neither
  protected nor used by any container, clears it when it is again, and drops the rows of images Docker no longer has;
  a deployment that records its image clears it too (`markImageUsed`), as does a pull that found it up to date. The
  automatic run removes an image unused for more than 7 days; the button removes every one that is unused and
  unprotected now, without that wait. Either removes it by the tag Space station pulled (a tag someone else added
  keeps it, and a tag that moved to another image meanwhile is left alone) or by id when untagged.
- **Images deployed before tracking began** (`backfill` rows, from migration 003): they can't be told apart from a
  local image a deploy fell back to, so only the button removes them, once unprotected and unused.

  The preview, the run's answer and the audit log name either kind by its tags. When the name in the service's settings
  reaches a secret, they show that name as written, and not what Docker says when a removal fails. A deployment records
  such a name with the image (`tracked_images.written`, migration 008), because the image is mostly left over once the
  service, and its deployments with it, is gone. For an image from before that, or a variable made secret since, its
  deployments still tell (`unrecordedSecretNames`), and what they tell is written down right before anything that can
  take them or the variable away: an apply, a rollback, a save of the server-wide variables, the delete of a service
  (`recordSecretNames`).
- **Built images** no deployment uses, **stopped helper containers** older than 10 minutes (`findLeftovers`) and
  **orphan networks**: this install's project or shared networks (and their `_names` twins, never the proxy's two)
  whose project or record is gone, with no recreate marker, no deployment in flight, older than an hour and no
  container on them, checked again under `withNetworkLocks`.

Protected, from the database (`protectedImages`): the image of any deployment that has its container, is in progress
or is active; a rollback's target while the rollback is in flight; per service the previous version (the newest
superseded or removed deployment whose image differs from the active one's); and any image-source deployment without a
repo digest, which could not be pulled again. A previous version built from GitHub is normally gone already, removed
with its container (a rollback builds the commit again); one still there is kept. Right before each removal the image
is inspected again (same id, still tracked and unused, unprotected, no container, and each tag still naming it),
inside `engine.exclusive(...)` for the services whose deployments name it: a busy service keeps it until the next run.
Nothing is forced, and a 409 keeps the object silently. The pass skips images while a deploy's source step or a dialog
pull runs (`beginImageWork`). When another Space station's containers or networks are on the same Docker, pulled,
backfill and untagged images are left alone: its rollback images would look unused here.

The button can also, only when the admin ticks it and confirms, empty the whole Docker host's build cache
(`POST /build/prune` with `all`, inside the build slot, refused while a build or the proxy's image build runs) and
remove untagged ("dangling") images from other Docker work, by the ids the preview showed, each checked again. These
two options and the pulled images are the only removals of objects without Space station's labels. A server started
with `daemonCleanup: false` (Docker tests, e2e, `npm run smoke`) refuses the two options before any Docker call.

Never: volumes, forced removals, Docker's image, network or volume prune endpoints. One cleanup runs at a time; the
button answers CONFLICT meanwhile. The button is audited (action `system.cleanup`) on every run; the automatic run as
`system.cleanup_auto` by `Space station`, only when it removed something, and its last run (when, how many objects,
bytes freed) is stored in `settings`. The bus kind `cleanup` refreshes the cleanup queries, `system.diskUsage` and the
audit log.

### Image updates

`engine/updates.ts` checks whether what a service's applied settings name has moved on since its active deployment.
The registry client (`docker/registry.ts`) speaks the OCI distribution API anonymously: a `401` with a Bearer
challenge gets a token from the challenge's realm (HTTPS only, the scope `repository:<repo>:pull`), kept per
repository for the pass; a Basic challenge or a refused token means a private image, not checked. A tag's digest comes
from a `HEAD` of its manifest (an index first in `Accept`), which Docker Hub does not count as a pull; the daemon's
`/distribution/{name}/json` would, so it is never used. Only a registry other than Docker Hub that sends no
`Docker-Content-Digest` gets a `GET`, hashed. Tag lists follow `Link` headers on the same host, 20 pages of 1000 at
most; a longer one is read again from the service's tag (`last`), 20 pages more (`CheckPass.tags`): GHCR lists tags
in the order they were pushed, so a repository with a tag per commit has its newest versions beyond the first pages,
and from the tag it gives those pushed since.

- **Within the tag**: the tag's digest is not among the digests of the image the active deployment runs (its recorded
  `repo_digest`, the `RepoDigests` Docker has for its `image_id`, and the id itself, which is the index digest on the
  containerd store). The version is named by asking the digests of up to three more specific tags (`specificTags`,
  `engine/versions.ts`), only when the digest moved or one of them could not be asked the last time. A deployment of
  other settings that failed leaves the old one active: its check claims no update and no running version, and the
  Updates part says that the service uses another image than its settings name (`deployed`), not "Up to date". The
  same holds while a variable in the image name says something else than what was deployed: changed since, or after a
  rollback, which brings the old image back but not the variable's old value.
- **Beyond the tag**: `newerBeyond` compares the tag with the tag list: same count of numbers, `v` prefix and suffix
  shape (`-alpine3.20` and `-alpine3.21` alike, `-rc1` another), the newest of each major version. Of up to eight,
  those last pushed more than 90 days before the service's tag are left out (`newerByDate`), four are kept: an old
  numbering leaves higher numbers behind (linuxserver/qbittorrent's `14.3.9` and `20.04.1` beside `5.3.1`). The date
  is asked only when there is a tag beyond (`RegistryClient.createdAt`): on Docker Hub its own API's `last_updated`,
  as a manifest `GET` there counts as a pull; elsewhere the `created` of the image's config, through the manifest (an
  index's first image that is not an attestation). An unknown date, or a `created` before 2013 (reproducible builds),
  keeps the tag.
- **GitHub**: `git ls-remote` (no API quota) for the branch head (or the commit of a tag, when the branch field names
  one), `getCommit` for its message once.
- Pinned digests and commits are not checked.

A check stores its facts in `service_updates` with the deployment it compared with; `serviceUpdate()` (in
`serviceCard`, so cards, sheets and `projects.list`'s count share it) shows them only while that deployment is active
and the source unchanged (until then it says "Not checked yet"). The engine's `activeChanged` hook (on activation,
before a start-first deploy stops the old container, and at the deployment's end) re-checks a service checked before
once another deployment is active, so the arrow goes as soon as an update is in. A failed check keeps the facts before
it and stores its message, without the image's name when that reaches a secret; a tag that reaches one goes to the
browser without the versions found from it. A check whose service was deleted or
deployed meanwhile stores nothing. One pass (`checkAll`) runs at a time, each repository asked once (`CheckPass`).

`startUpdate` enqueues a deployment with trigger `update`, which the engine pulls or builds as it does a redeploy, and
records the digest or commit as `auto_attempted`. `runAutoUpdates` checks every service, then updates those whose
switch is on, running, not busy and not staged for deletion, one at a time, each awaited and the next read again right
before. It leaves out one whose check failed and a version tried before (`triedBefore`): an update was started for it,
or a rollback undid it. An update that ended without an image (its pull failed, or it was cancelled) is no try until
three in a row did. The schedule looks every minute (`dueWork`): the automatic pass during `autoUpdateHour` in
`updateTimeZone` once a day (`lastAutoUpdate`, recorded before it starts), else a check once `updateCheckHours` have
passed (2 minutes after a start at the earliest). Closing the panel aborts the requests and awaits what runs
(`stopUpdateWork`). The router `updates` has `settings`, `setSettings`, `checkAll`, `check`, `install` and `setAuto`
(audited as `settings.updates` and `service.auto_update`; an update itself as `deploy.update`, by `auto-update` for
the automatic ones). The bus kind `updates` refreshes the projects, services and updates queries.

In the browser, `lib/updates.ts` holds the texts and which arrows show, `features/update-arrows.tsx` the arrows (the
accent colour for an update within the tag, `--newer` for a version beyond it, a light violet `styles.css` keeps
apart from every accent and from the staged colour) on the service card and in the sheet's header, `features/service-updates.tsx` the updates under the
Source section on the General tab (a label with its arrow for each, one below the other, Update, Check now, the switch),
`features/update-settings.tsx` Settings → Updates, and `serviceMenu` (`lib/service-actions.ts`) the card menu's Update
item, which follows the redeploy's rule.

### Notifications

`notify/` tells the admin of what needs them, in the notification center and through the channels of Settings →
Notifications. `Notifier` (`notifier.ts`, `app.notify`) decides what is news, keeps it, queues it and delivers it;
`messages.ts` makes an event a title, a text and a severity (pure); `channels.ts` makes it a request, one shape per
type; `watch.ts` follows the services' statuses. The hooks return at once and never throw: whatever goes wrong is
logged, and no deploy, check or timer waits for a message.

**What is told once.** `notified` holds a state per key, and a message is made only when the state is another one, so
a restart repeats nothing and still knows what was broken before it:

| Key                | State                                                       | Told by                                      |
| ------------------ | ----------------------------------------------------------- | -------------------------------------------- |
| `service:<id>`     | the status (`crashed`, `oom`…), then `ok`                   | `ServiceWatch`                               |
| `deploy:<id>`      | the service's last deployment that was told of              | the engine's `deploymentEnded` hook          |
| `update:<id>`      | the digest or commit that was found                         | `checkAll` (`updatesChecked`)                |
| `backup`           | `failed`, then `ok`                                         | the daily copy, Back up now (`backupDone`)   |
| `cert:<domain id>` | `failed` or `renewal:<expiry of the one in use>`, then `ok` | `refreshCertificates` (`certificateChecked`) |

The notification center takes every message, so a channel added later hears only of what comes after. An `ok` is told
only after a problem was. A renewal's error is known from Caddy's log, which a restart of Space station forgets, so a
renewal counts as made only once the certificate's date moved. The start forgets the rows of deleted services and
domains (`prune`).

- **Deployments**: the engine calls `deploymentEnded(id)` wherever one ends: the `finally` of `#run` (after a crash of
  the run too), the recovery of an interrupted one, and an enqueue that fails at once. The notifier reads the row: a
  failed one is told, with its stored error (redacted when it was stored, and `redactUrls` again) and what Docker says
  runs now; one a user cancelled is not. One that a shutdown cancelled (`SHUTDOWN_ERROR`) is told at the next start
  (`tellCutShort`, not one older than a week), as the queue would die with the process. An active one is told when
  `auto-update` started it, which only the audit log knows (`deploy.update`).
- **Services** (`watch.ts`): the status is the cards' own (`Engine.status`). `crashing`, `crashed`, `oom`, `unhealthy`
  and `missing` are down once they hold for 30 s, and it is back after 60 s online. From one problem to another at most
  one message per 10 minutes. Nothing is looked at before Docker is connected, the first refresh is in and the recovery
  is done, nor while Docker does not answer; a busy service (deploying, recovering, an action) is left alone and its
  clock starts again after. What was told of one the user stops is forgotten. One that was told down and then ended by
  itself (a job that went well) for 60 s is noted as `ended`: its next failure is news, and so is that it is online for
  good. It looks when the bus says a service changed, when a timer for the 30 or 60 s ends, and every minute.
- **Updates**: one message per check lists the services whose update was not told. Those that update automatically are
  left out: their update, or its failure, is a deployment.

**The notification center** (`inbox.ts`, the `notifications` table): `#post` stores each message before it is queued for
the channels, with or without one that takes it; the test message and "N more held back" are a channel's own and are not
in it. One that cannot be stored (a full disk) waits in memory and is tried again with the next message and every minute
(`keepWaiting`). `inbox.unread` is the bell's count (`components/notification-bell.tsx`, in every page's top bar): red
while an `error` or a `warning` is unread, blue for `success` and `info` only (`lib/inbox.ts`). `inbox.list` gives the
Notifications page the newest first, 50 at a time, without a link when the service is gone. Opening it marks everything
as read (`inbox.markRead`, only while the tab is visible; its answer says from which one on they were new, so the older
ones loaded later are marked too), and `inbox.remove` and `inbox.clear` are the clean-up. Both "up to" calls take the
newest id the page had (for the clean-up, when its dialog opened), and an id is never used again, so what came in since
stays. The newest 1000 are kept, for 90 days (`pruneInbox`, with the old audit entries). The bus kind `notifications`
refreshes both.

**Delivery.** Each channel has a queue in memory, sent in order, so "back online" never overtakes "crashed". A message a
server does not take within 10 s, or refuses, is tried again after 10 s, 1 minute and 5 minutes, then dropped; those
that waited behind it for as long get one try each. Of the messages it took, a channel gets at most 20 in 10 minutes;
the rest are counted and told as one "N more held back" when the window allows. `last_sent_at` and `last_error` are on
the row, for the settings they were sent with. A change of the channel wakes its queue.

**Requests** (`channelRequest`): ntfy's JSON publishing at the server's root, Gotify's `POST /message`, or the
webhook's own payload (listed in [server-setup.md](server-setup.md#webhook)). Tokens go in headers only. `send` follows
no redirect, reads at most 4 KB of a refusal, masks the token in what it says, and names the server's host only: a
webhook's path is often its key, so it is masked too where the server quotes it. The address in a message
(`stationUrl`) is `panelRoute`'s hostname, else the server LAN IP and the port, else none.

**API** (`notifications.*`): `list` says that there is a token (`secretSet`), never what it is; a save or a test
without one uses the stored one, refused when the address has another origin (`channelOrigin`). The rules of the fields
are in `packages/shared/src/notifications.ts`, so the dialog says the same as the server. Tests give the `Notifier` a
sender of their own; the e2e spec points a webhook at a listener on this machine.

### Docker safety

Labels (`docker/labels.ts`): `space-station.managed`, `space-station.instance`, `space-station.role` (service, probe, caddy, network,
volume, image), `space-station.project`, `space-station.service`, `space-station.service-id`, `space-station.deployment`, `space-station.seq`,
`space-station.volume`, `space-station.network`. `isOurs(labels, instanceId)` guards every call that changes or removes an object;
list calls filter on `instanceFilter()`; `volumes.list` reads Docker's whole volume list, only to notice a same-named
volume of someone else. Objects without Space station's labels, and other instances' objects, are never
changed, with the exceptions in `engine/cleanup.ts` only: images Space station pulled itself (`tracked_images`), and the
two options of the manual clean-up the admin confirms, the build cache and dangling images (see [Cleanup](#cleanup)).
Docker's build cache is shared by every build on the host, so no timer prunes it. Folders are
removed only inside the data dir's `volumes/`, by a validated volume name, and only after the Docker volume of that
name proved to be this instance's (or there is none).

`docker/client.ts` pins the Docker API version (1.52, or the daemon's when older) and refuses daemons older than 1.44
(Engine 25).

## Web app

- `apps/web/src/router.tsx`: the routes. `/setup`, `/login`, then inside `AppLayout`: `/projects`,
  `/projects/$projectSlug`, `/projects/$projectSlug/settings`, `/domains`, `/networks`, `/volumes`,
  `/volumes/$volume/files` (the open file in `?file=`), `/resources`
  (its sort in `?sort=&dir=`), `/notifications`, `/settings`, `/system`. Each page is a chunk of its own (`lazyRouteComponent`), and so
  are the Metrics tab's charts and the Terminal tab (`lib/code-chunks.ts`). Once the first page is up and the browser
  is idle, the pages and the charts are loaded ahead, so they open at once, also after the server was upgraded. A page
  whose chunk is missing reloads once by itself, then offers a reload. The project page opens a service sheet through
  search parameters:
  `?service=<slug>&tab=general|networking|environment|volumes|deployments|metrics|logs|terminal|advanced` (General
  when there is none, Deployments when there is a `deployment`; a `tab` it doesn't know is dropped), plus
  `deployment`, `review` (the staged changes) and `shared` (shared variables).
- The top bar (`PageHeader` in `components/page.tsx`) is a CSS container (`@container/header`), so what it shows
  follows its own width, which an open sidebar takes from, not the window's. As it narrows, the project page's
  actions become icons (below 60rem; their names stay for screen readers), then the palette's button (below 48rem),
  then the trail starts at the crumb that truncates and the staged pill shows just its count (below 36rem); below
  28rem the project page leaves out Shared variables, which its settings page has too, and Import, which the canvas
  menu and the palette have. The notifications' bell is always the last on the right.
- The command palette (`components/command-palette.tsx`, Cmd+K or Ctrl+K, except Ctrl+K typed in a service's terminal,
  and the top bar's button) closes before the entry chosen runs. A sheet or dialog that entry opens (a service, New
  service, New project, shared variables, the staged-changes review) gives the focus back, when it closes, to what had
  it before the palette (`handOnOpener` in `hooks/use-return-focus.ts`: its own opener, the palette's field, is gone
  by then); the review, to the project's heading when that is gone too. Otherwise the focus goes to the heading of the
  page it opened (`pageHeading` in `components/page.tsx`: `PageTitle`'s h1 and the project page's take the focus), or
  back to where it was when it stayed on the page (`settleFocus`), never to <body>, from where the next Tab would
  start over at the sidebar. Escape gives the focus back to where it was.
- Toasts say several things as a list (`toastLines` in `lib/toast-lines.ts`): Sonner runs the lines of a string
  joined with line breaks together. An error toast (`toastError` in `lib/toast-error.ts`) lists the lines of a
  message of several (a refused apply or rollback lists one problem per line) under the first.
- A field that says what is wrong with it only once it was left (an HTTP address's subdomain and port, the Add a
  domain dialog's name, a LAN host's hostname and target) marks itself as left only once the click that left it is
  over (`useLeftField` in `hooks/use-left-field.ts`): the line it then shows would otherwise move the button pressed
  (a section's Reset, a dialog's Cancel) away from under the pointer before the release, and the click would miss it.
  Only a press that can click counts, and a context menu, a drag, a key or the window losing the focus ends one too
  (`lib/press-watch.ts`), so a field left with the keyboard is always marked at once.
- The service sheet (`features/service-sheet.tsx`): the header (name, status, update arrows, source, private
  hostname, URLs, the controls, the deployment and drift banners) and the tabs listed in `lib/service-tabs.ts`. The
  controls (`features/service-controls.tsx`: stop or start, restart, pull or build and redeploy) are icon buttons, each
  named in its tooltip, with what Stop and the redeploy do beyond their names as the tooltip's second line and the
  button's description; they stay while any tab is open. When Start or Stop also acts on other services
  (`services.cascade`), a dialog names them first (`useStartStop` in `features/service-actions.tsx`, which the card's
  menu and the drift banner use too). A banner is its state as a title and its
  button; why, and what the button does, is behind the title's info button (`BannerTitle`), and an sr-only line of the
  banner, so a screen reader still hears it. General has the name, icon and icon colour, the source with its updates,
  Depends on (`features/depends-on-picker.tsx`, its choices in `lib/dependencies.ts`: the referenced services first,
  one that would close a loop disabled with why, and the services that need this one under it), and the Danger zone; Networking the exposed ports, port
  mappings, HTTP addresses and networks; Environment the variables; Volumes the mounts; Advanced the deploy, resources
  and low-level settings (`features/service-tabs.tsx` puts the sections of `features/service-settings.tsx` on them). A
  GitHub source shows as a summary until "Change source", so opening General asks GitHub nothing. The settings tabs
  mount on their first visit and then stay mounted, so edits not staged yet survive a tab switch (each keeps its scroll
  position too); the sections and the raw variables editor report those edits (`features/unstaged-edits.ts`), their tabs
  show a dot, and closing the sheet asks first. Edits being staged or saved do not count: the section takes no edits
  until the settings are refetched, and a refusal that comes after the sheet closed is a toast. The question goes
  away, and the sheet with it, when no unstaged edits are left. Tabs also mark staged changes (`stagedTabs`, from the
  service's `changes`) and risky settings (`warningTab`, from `specWarnings`). Terminal
  (`features/service-terminal.tsx`, see [Terminal](#terminal)) mounts on its first visit too and stays mounted until
  the sheet closes, which keeps its shell open across tab switches. General's Duplicate section, above the Danger zone
  (`DuplicateServiceDialog`), stages a copy and opens it, in this project or another one (the page goes there); edits
  not staged yet are left out, as the dialog says.
- Context menus (`components/ui/context-menu.tsx`, shadcn/ui's shape on the `radix-ui` package's ContextMenu). A service
  card's (`features/service-card-menu.tsx`; a right click, a long press, or the context-menu key or Shift+F10 on the
  focused card itself, `openMenuFromKeyboard`) has Open, Logs, Terminal and Deployments (the sheet on that tab), Stop
  or Start, Restart, Pull or Build and redeploy, Open URL (a link, a submenu for several addresses), Copy private
  hostname, Duplicate…, Discard staged changes… and Delete… (Keep service while a deletion is staged). `serviceMenu` in
  `lib/service-actions.ts` lists them, by the rule of the sheet's controls (`serviceActionState`; why a redeploy or an
  update cannot run is one text for the menu, the controls, Updates and the drift banner, `redeployBlocked`), and the
  actions and dialogs are the sheet's (`features/service-actions.tsx`: `useServiceActions`, `DeleteServiceDialog`,
  `DiscardStagedDialog`), so they ask, toast and audit the same (Stop, Start and Keep service toast too, as the menu has
  closed by the time they are done). Each item is one line. An item that cannot run stays, dimmed and `aria-disabled`,
  with its reason as its description (sr-only) and its title (on hover), and keeps the focus on the arrow keys (Radix's
  `disabled` would skip it, and a screen reader would never get to the reason). The sheet's controls that cannot run
  do the same, and a tap opens their tooltip. The redeploy says what it does beyond its name the same way, as the
  sheet's controls do (it starts a stopped service; staged changes wait). A control running on a service, started from
  its card's menu, the sheet's controls or the sheet's drift banner (Stop to fix, Redeploy to fix), shows on the card
  (and as a spinner on the sheet's button) while it runs, and holds the controls of all three, each saying what runs
  as its reason (`CONTROL_RUNNING`; the sheet's are `aria-disabled` with no click, `heldControl`, so the pressed one
  keeps the focus): each has its own mutations (`useServiceActions`), keyed per service and control, and each reads
  the one running from the mutation cache (`useRunningControl`), so a second one is not sent from another. The
  canvas's menu (`features/project-canvas-menu.tsx`) offers a new service from a Docker image or a GitHub repository
  (`NewServiceDialog`'s `initialKind`), an import into the project (`ImportDialog`) and the project's settings. With
  services, its trigger is the canvas (below), whose cards, arrows and buttons stop the right click and the
  pointerdown (the long press) from reaching it, so the cards' menus, links and what a card opens in portals keep
  their own menus. Without services, its trigger is a layer under the page's content, which is `pointer-events-none`
  where it shows nothing. What the content shows takes the pointer back with `pointer-events-auto-unless-modal`
  (`styles.css`), which leaves it off while a modal layer has turned it off on `<body>`, as for the rest of the page:
  a click that closes a menu does nothing else. A link on a card stops the right click and a touch's pointerdown (the
  long press), and has its touch callout back, which keeps the browser's own menu for it (a new tab, copy the link),
  and so do Shift+F10 and the context-menu key pressed on the focused link (`openMenuFromKeyboard` acts only on a key
  pressed on the card itself); an open menu keeps the browser's off itself (Windows fires the context-menu key's event
  as the key comes up, at the menu's first item by then). Items run once the menu has closed (`useMenuActions` in
  `hooks/use-menu-actions.ts`): the focus goes back to the card (to the project's heading from the canvas) first, so the
  sheet or dialog an item opens gives it back there in turn. A card that goes while it has the focus (a new service
  deleted) hands it to the project's heading. Duplicate…'s dialog is the General tab's (`DuplicateServiceDialog`), which
  opens the copy once it is staged.
- The project canvas (`features/project-canvas.tsx`, React Flow; geometry in `lib/canvas.ts`): the service cards
  (256px wide), where someone dragged them, with an arrow from each service to every service it depends on or its
  variables reference, directly or through shared variables (`projects.get`'s `references`, `core/references.ts`, by
  `referencedServices` in `packages/shared/src/variables.ts`; it does not follow into another service's values). One
  arrow per pair; a dependency's is stronger. An arrow only the staged settings have, or whose dependency only they
  have, is dashed in the staged colour; one they drop is left out. A card's place is `services.canvas_x/_y`
  (`canvas` on the card), saved at once by `services.layout` on drop or by Arrange (columns by reference, so the arrows
  point right; a card taller than its row pushes the next one down), neither staged nor audited: it changes nothing
  that runs. A card without a saved place is placed by the page (`placeNodes`, a grid below the placed ones); the
  first drop saves the places of those too (`dropPlaces`), so dropping one card moves no other. A duplicate goes 40px
  down and right of its original. Scrolling or dragging empty space pans, pinching or Ctrl+scroll zooms; the zoom and
  pan are this browser's, per project (`localStorage`), and the first visit fits the cards. A card stays a button (a
  click after a drag doesn't open it; React Flow takes no focus and selects nothing), and a service opened from
  elsewhere, or a card reached with Tab, that is out of sight is panned to. The heading and the staged changes bar
  float over the canvas: fitting the cards leaves room for both, and toasts start above the bar.
- Resource limits (Advanced tab, `ResourcesSection`): the CPU limit, memory limit and memory reservation are each a
  `LimitField` (`features/limit-field.tsx`): a slider (`components/ui/slider.tsx`, shadcn/ui's shape on the
  `radix-ui` package's Slider), a number field kept in step with it, and "No limit" (null, the slider dimmed at its
  far end; an empty number field is no limit too). `lib/limits.ts` has the stops: memory doubles from 64 MB, with one
  and a half times each from 1 GB on (1, 1.5, 2, 3, 4, 6 GB…), CPUs go by tenths, and each ends at the server's own
  amount (`system.host`, a request of its own as `docker info` can wait out its deadline; its last answer is kept
  when a refetch fails; 8 CPUs and 16 GB while there is none, which the section says). The slider snaps to the stops;
  the number field takes any value, which the slider shows at its nearest stop. More CPUs than the server has is an
  error (the section does not stage it; the review refuses it), more memory a warning. Less than 6 MB of memory or
  of a reservation is not staged either (`memoryBelowMinimum`, in the spec's words, `MIN_MEMORY_MB`): Docker refuses
  both, and `resourcesSchema` does. The field says so once a value typed in it is left, and not while one is typed
  (`LimitField`'s `settledError`, with `useLeftField`): most values start with a digit under 6 (512, 2048), and the
  line would otherwise come and go, and be announced, at their first key. A slider with nothing to slide (No limit, text that is no number)
  is `aria-disabled` on its thumb, which is the element with the slider role. The process limit, `/dev/shm` and the
  ulimits stay number fields.
- Supplementary groups (Advanced tab, `AdvancedSection`, `advanced.groupAdd`): one group name or number per line,
  checked as typed (`GROUP_RE`), compared as a set (`advancedOf`), and given to Docker as `HostConfig.GroupAdd` (and
  `group_add` in the compose export). Drift does not check them, as it does not check extra hosts.
- Settings edited as text (`lib/settings-text.ts`: the start command and entrypoint, and the labels, sysctls, devices
  and tmpfs mounts of the Advanced tab): what is stored and not touched keeps its exact value, also where a line
  cannot say it (a label with line breaks, an entrypoint of `[]`). A command field emptied by hand means the image's
  own.
- GPUs (Advanced tab, `features/gpu-field.tsx`): a drop-down with None, the server's Intel and AMD cards, and the GPUs
  Docker gives (`advanced.gpus`): All GPUs, a number of them, or Choose GPUs…, which adds a list to pick from. The
  choices and what each sets are in `lib/gpus.ts` (web); the rules, words and warnings in
  `packages/shared/src/gpus.ts`; the chosen ids are compared as a set (`advancedOf`).
  - The cards come from `gpuCards()` (`docker/gpu-cards.ts`): a folder helper with `/dev` mounted read-only reads the
    PCI devices of `/sys`, which every container sees: vendor, driver, render node (only when `/dev` has it, and whether
    it is the only one there) and that node's group, and an NVIDIA card's model and UUID from its driver's files in
    `/proc`. The helper runs without SELinux's confinement, whose older policies hide files under `/dev`. Kept for 5 minutes per
    connection, a failure (`null`, not "no card") for 30 seconds. Callers wait for at most 6 seconds from the start of a
    lookup, the page asks again for a minute while the cards are not known, and a lookup that hangs for 2 minutes is
    started again. A GPU that is no PCI card is not found, so finding none never hides a choice.
  - An Intel or AMD card is no setting of its own: choosing it writes `advanced.devices` and `advanced.groupAdd`
    (`chooseGpus`), and the drop-down reads the card back from them (`gpuChoiceOf`), so an import or a hand-set
    `/dev/dri` with its group shows as the card, and anything else with a card's device as Set under Devices. Choosing the
    card then adds what is missing. Going back to an earlier choice brings back the text it had (`GpuMemory`), until the
    user edits the fields.
  - The container gets them as `HostConfig.DeviceRequests` (`gpuDeviceRequests` in `spec-to-container.ts`), what
    `docker run --gpus` sends: a count (-1 for all) or ids for the driver Docker picks, and CDI names
    (`nvidia.com/gpu=0`) in a request of their own for the `cdi` driver, which takes only names.
  - `hostGpus()` (`docker/host.ts`, `system.gpus`) adds the runtimes and CDI devices of `docker info`. Docker lists
    GPUs only as CDI devices (API 1.50), so the list has the NVIDIA cards found, by model and stored by UUID (a number
    can become another card's when the server restarts), and an id can be typed. A
    sign that Docker can give a GPU is the runtime or a CDI device of NVIDIA or AMD, not any CDI device: Docker Desktop
    lists `docker.com/gpu=webgpu`, and `--gpus all` fails there. Without a sign, `gpuWarnings` says what the server
    lacks for the card it has (`noGpuReason`), and for an NVIDIA card that only lacks the toolkit the field shows the
    commands (`toolkitCommands`).
  - Docker resolves the request when the container starts. When it can't, the deploy fails at that step with Docker's
    message and what to fix (`gpuHint`, through `withDockerHint` in `engine.ts`), and the old container is started
    again, as after any failed recreate.
  - The compose export writes `deploy.resources.reservations.devices`. The imports read that, `gpus:`, `--gpus`, CDI
    names under `devices:` or `--device`, and the older `runtime: nvidia` with `NVIDIA_VISIBLE_DEVICES`.
  - Drift does not check them: Docker cannot change them on a container that exists, so they differ only in a container
    that was replaced, which the other checks see.
- Capabilities (Advanced tab, `AdvancedSection`): Add capabilities and Drop capabilities are pickers
  (`features/capability-picker.tsx`): the chosen ones as chips (what each allows in a tooltip, on hover, focus or a
  tap; a cross to remove it, which hands the focus to the next chip's cross or the button) and a button that opens the
  catalog to search by name or by the words of what one allows ("clock" finds SYS_TIME). A pick toggles and the list
  stays open. An empty list says what the container has then (`noneText`: Docker's defaults, none with Drop ALL, every
  one with Add ALL or privileged mode). The catalog (`packages/shared/src/capabilities.ts`, `CAPABILITIES`) is every
  capability Docker accepts (capabilities(7) up to CHECKPOINT_RESTORE), each with a plain line, whether Docker grants
  it by default (its 14 defaults, as Docker Engine 29 has them) and, for the dangerous ones, why (written for the
  container: SYS_BOOT only stops it, and the kernel refuses AUDIT_CONTROL there). `lib/capabilities.ts` orders it: Add
  lists what Docker does not grant first and its defaults after ("adding one changes nothing"), unless Drop has ALL,
  when the defaults are the ones to add back and come first; Drop lists ALL first, then the defaults, then the rest
  ("dropping one changes nothing", unless Add has ALL). A typed name the catalog lacks can still be added if the spec
  takes it (`CAP_NAME_RE`, the same rule `capName` in `spec.ts` checks; not `CAP_ALL`, which Docker does not know:
  every capability is the bare `ALL`, which a typed `CAP_ALL` finds), and shows as unknown to Space station. A search
  that finds nothing says how to add one in the list (hidden from screen readers there) and in a status region, as
  the list only reports options; names
  are compared through `normalizeCap` (upper case, no `CAP_`) and never rewritten, so a stored `CAP_NET_ADMIN` stays
  as it is. Docker takes both lists as sets, so their order is no change (`advancedOf`, which `sameSpec`, `diffSpecs`
  and the container's fingerprint share, and so the compose export's "settings changed" note): a name unticked and
  ticked again, which goes to the end, stages nothing, and with a live change the deploy stays live.
  `capabilityWarnings` says, under the pickers and among the risky settings (`specWarnings`, paths `advanced.capAdd`
  and `advanced.capDrop`): each risky one added, each unknown name (once, in whichever list has it first), one known
  name both added and dropped with what Docker makes of it (`effectiveCapabilities`, after Moby's
  TweakCapabilities: privileged mode gets every capability and ignores both lists, Add ALL gets all but the dropped
  ones, Drop ALL only the added ones, otherwise the dropped ones come off the defaults first and the added ones go on
  after, so one in both is kept), and lists that privileged mode makes pointless. All are warnings, never errors.
- Ports, in the Networking tab and the New service dialog alike: the exposed ports (`features/exposed-ports.tsx`, the
  ports the image exposes and those "Scan the running container" finds, read-only, each with Forward and, for TCP, Add
  an HTTP address; the dialog has the pulled image's ports, the Networking tab `ports.exposed`; an empty list says
  why there are none in one line, `exposedPortsEmpty` in `lib/exposed-ports.ts`, and in the service sheet where the
  ports were read, `exposedPortsOrigin`, is behind the Exposed ports section's info button), the port mappings
  (`features/port-forwarding.tsx`, one line each: container port → host port, protocol, address; one port in host
  network mode) and the HTTP addresses (`features/http-addresses.tsx`, subdomain . domain → port, whose Domain list
  opens the Add a domain dialog, and whose Proxy options popover holds the Buffer uploads and HTTP/3 switches (what each is
  for behind its info button), each a pill under the address while it is not the default). With no domain yet, every way to add an address (the button under the list, an
  exposed port's "Add an HTTP address", through the list's `addFor`) opens the Add a domain dialog first, and the
  address goes on the domain it adds; cancelled, none is added, also when the domain was already being saved (it is
  still added, and a toast says so). A line added through either list (its button, an exposed port's Forward through
  the port mappings' `add`, or its Add an HTTP address through `addFor`) takes the focus; lines that come from outside
  (a change staged in another tab, which starts the edits again) leave the focus where it is. The dialog says a domain
  is added only once the domain list has it. An address on a domain removed since it was chosen (in another tab) says
  "Domain removed: pick another" and is not offered to stage, as the server refuses it (`routeDomainProblem`). The
  sheet stages the mappings and the addresses as two sections (`ports`, `routes`). The rules they check while typing
  are in `lib/port-drafts.ts`. A new HTTP address, and an HTTP health check (Advanced tab, `defaultHttpCheckPort`),
  start on the likeliest port the service is known to have (`likeliestHttpPort`): among its mappings and addresses,
  which the user chose, and only when those suggest none, among the image's ports and the last scan's (`knownPorts`,
  `useScannedPorts`), so an internal service whose image exposes 3000 is checked on 3000, not 80, and a mapping of
  3000 is not outranked by an EXPOSE 80 of a base image. A new address leaves out the ports the scan found on
  127.0.0.1 only, which the proxy can't reach; the health check keeps them, as its probe shares the container's
  network. A scan reads the running container, so after a staged change of source, when the list reads another image,
  it is not offered and an earlier one is left out until a deploy (`scanMatchesImage`): the Scan button is then
  `aria-disabled` (`BlockedButton`) with the reason as its tooltip and description, as it is in host network mode and
  without a running container. With host network mode switched on in the Networks section over mappings made for
  bridge mode, the section says the rule once and lists the mappings the server would refuse it for, each with its fix
  in a few words (`hostModeProblems` in `lib/port-drafts.ts`, from `portMappingIssues` in
  `packages/shared/src/spec.ts`, the rule the server applies), in a live region so a screen reader reads it as it
  appears. Its link goes to the host port of the first such mapping in Port mappings, selected, and the section does
  not offer to stage until they change.
- A project's settings page (`pages/project-settings.tsx`), behind the gear button of the project page and the
  command palette's "Project settings": General (name and description; an untouched field follows the stored value),
  Shared variables (the same `VariablesEditor` and queries as the project page's Shared variables sheet, which stays),
  Network (`ProjectNetworkSettings` in `features/network-settings.tsx`: the address fields, the problems as typed, the
  state, Recreate network, which a save that leaves the change pending opens at once, and the members, which link to
  each service's Networking tab), Export (the
  docker-compose.yml download) and the Danger zone. Its sections are a list (`SECTIONS`) later settings
  add to; a link to one (`…/settings#network`) opens the page there, its heading focused, once the project has loaded.
  The palette finds it by what it holds (`PROJECT_SETTINGS_WORDS` in `lib/palette-score.ts`: the network's subnet and
  gateway too). The delete dialog is a `ConfirmDialog` typed to confirm with the slug, listing the services (a busy one, or
  one whose settings cannot be read, holds the delete back) and, with "Also delete its volumes" ticked, the volumes
  removed and kept (`projects.deletePreview`); confirming deletes at once, not staged. Then the projects page opens with the focus on its heading (`PageTitle`'s `id`; the dialog's
  `focusFallback`, as its opener is gone with the page). The project switcher (`components/project-switcher.tsx`)
  stays on the page it is on: from one project's settings to another's. Shared variables edited there are staged, so
  its top bar has the project page's staged pill. Links to the project page that only change its search (the pill,
  the palette's service and project actions) keep its scroll only when it is open already (`useProjectPageSlug`,
  `hooks/use-project-page.ts`; the settings page has the same `projectSlug` parameter); from elsewhere it opens at the
  top.
- The Files page of a volume (`pages/volume-files.tsx`, its rules in `lib/files.ts`; see [Files](#files)): the tree
  (`features/file-tree.tsx`: a folder is listed when it is opened; `role="tree"` with the arrow keys, Home, End, F2,
  Delete and the context-menu key; its buttons, the row menu, and the dialogs that name and delete), the editor
  (`features/file-editor.tsx`: CodeMirror 6, in the page's chunk, coloured as the syntax `fileLanguage` tells from
  the name and, for a `.conf`, from the text), the history (`features/file-history.tsx`) and its line diff
  (`features/text-diff.tsx`). The file shown is in the address (`?file=<path>`), which follows a rename. Save writes
  at once, with no dialog. A file with unsaved edits keeps its pane, hidden, while another is shown (its editor,
  with the text and the undo history): the page holds their paths (`edited`), the tree marks them with a dot
  (`rowEdited`: a closed folder that holds one too), and a rename carries their text to the new path. A pane holds
  three texts: what the editor counts as saved (`base`), a copy the server sent while the editor had edits
  (`theirs`), and the editor's own. `onServerCopy` says what a new copy from the server means: the editor's own
  save answered late, a reload when there are no edits to lose, or a conflict the user settles (Show the change,
  Load it, or a save over it, as the notice says). Discard puts the saved text back as one step of the undo
  history. Leaving the page with unsaved edits asks once for all files (`useBlocker`, `leaveQuestion`); another file
  of the volume never asks. Ctrl/Cmd+S is the shown pane's listener on the document, which lets an open dialog be.
  The syntax warning (`files.check`, asked once the typing pauses) is in the status line under the editor.
  `files.list`, `files.read` and `files.count` travel in a batch of their own (`lib/trpc.ts`), so a helper
  that is slow to start does not hold back the page's other queries. On a phone the tree shows while no file is
  open, and the editor while one is.
- The Networks page (`pages/networks.tsx`) has two tables: Shared networks (`networks.list`) and Project networks
  (`networks.projects`), each row with its addresses (`listedAddresses` in `lib/network-settings.ts`: Docker's subnet
  and gateway while Space station's network exists, else the settings' block, else "Automatic"; marked custom and
  internal), its marks (`listedMarks`: not created yet, differs, "Name taken in Docker", a recreate running or one that
  did not finish) and its members as list items (link, staged or leaving pill, address). A shared row's Edit button
  opens a sheet with `SharedNetworkSettings` (`features/network-settings.tsx`: description, the address fields,
  members) and its Delete is blocked while a service uses it; a project row has one link, to its settings page at
  `#network`. The New network dialog has the same address fields (`NetworkAddressFields`: the Addresses toggle,
  Automatic or Custom; in Custom the subnet with its prefix select, "Suggest a block" (`networks.suggest`, for the
  name typed), the halves and their details, the "Use …" button of an unaligned block, the positive line once the
  server's check finds nothing, and Advanced with the gateway and IP range; Internal in both modes). The drafts, the
  problems as typed (the shared rules, plus the server's check once it is for the same settings) and the state's words
  are in `lib/network-settings.ts`.
- The service sheet's Networking tab, section Networks (`NetworkingSection` in `features/service-settings.tsx`): the
  container's addresses (`services.addresses`), a row per network with Address and Private names, each with a copy
  button, then the shared networks to join and host network mode, which unticks them (switched off again before
  staging, it brings them back).
- The New service dialog (`features/new-service-dialog.tsx`) has one height on both tabs (Docker image, GitHub
  repository) and both steps, so switching never resizes it; the header and footer stay and the body scrolls. The
  image field suggests Docker Hub images, each with its pull count (`compactCount` in `lib/format.ts`; its stars when
  the daemon's search answered), and tags (`components/autocomplete-input.tsx`, `components/combobox.tsx`).
  A reference Docker could never pull (`imageRefSchema`, which the server checks too) is flagged at the field and
  never sent. Continue pulls the image (`images.pull`) with a progress bar (a share of the bytes once Docker has
  said every layer's size; before that a sweeping segment, or a striped bar with reduced motion, never a full one;
  `lib/pull-progress.ts`) and turns into Cancel pull, one button, so the focus stays on it; a polite status line
  says the image and each quarter of the download. A click on the footer's buttons does only what the button said
  when the pointer pressed it (`useFooterClicks`): the second click of a double-click would land on what the first
  made of the button, and the release of a Cancel pull held down while the pull answered on what the answer made of
  it (Continue again, or Stage service in its place); both do nothing, and a cancel that comes after the answer
  leaves the answer as it is. Space station pulls without registry credentials, so the image field's info button
  (after the Tag field; the same text is the field's description) names Docker Hub's limit for anonymous pulls
  (other registries set their own, or none). Closing the dialog or
  choosing the GitHub tab stops the pull too, and an answer that comes after changes nothing (`useImagePull`). A
  fallback warning shows on the next step; a failed pull shows its reason on the first.
  Its Variables are the same editor on a draft the dialog keeps, the raw view's text included (`DraftVariablesEditor`,
  `lib/draft-variables.ts`): the raw view is live (a text that parses is applied as it is typed; one that does not
  keeps Stage service and the Table button blocked, its errors under it), shows every value, secrets included, as
  nothing is stored yet, and a name new since it opened starts as a secret when it looks like one (`looksSecret`,
  `packages/shared/src/secret-names.ts`); the other names keep their flags. The table and the text scroll inside the
  dialog, and the variable dialog opened from it closes on Escape without closing it. A GitHub source sends each
  variable's build-time flag too (`services.create` stores `buildArg` as `variables.upsert` does). Change keeps what
  the user filled in: the variables, a typed name and slug, a picked icon, the port mappings, the HTTP addresses, and
  the mounts added or changed. Only what was left alone follows the new source (`mountRowsFor`, `lib/new-service.ts`).
  The GitHub tab is `features/github-source.tsx` (see GitHub builds). Its build fields each take a row, and Root
  directory, Dockerfile and Build target explain themselves behind info buttons (`LabelInfo` in
  `components/common.tsx`, which a tap or a click opens too, and whose text is the field's description). The line an
  autocomplete field shows in place of suggestions (a hint, "looking up", an error) is also in a status region next to
  the field, so a screen reader says it. The tab panels are no Tab stop of their own: Tab goes from the tabs to the
  panel's field. The source field takes the focus when the dialog opens and after Change, not when a tab is chosen.
- The Import dialog (`features/import-dialog.tsx`, words in `lib/import.ts`; see [Import](#import)), from the Projects
  page's Import (a new project), the project page's Import, the canvas's menu and the empty project (into this one)
  and the command palette:
  the text on the left (pasted, opened, or a file dropped on it; an `.env` dropped goes to its own field), the preview
  on the right, asked for 250ms after the last keystroke. The last one stays on screen while the next loads, but Stage
  waits for the preview of what was typed. A service row has a checkbox (it follows the click at once), its icon
  (`guessIcon`, sent along when staging), its ports, volumes, folders, variables, limits, command, health check and
  links as chips, its warnings in a line each, and its other notes behind an info button. Stage is a `BlockedButton`
  that says why it cannot run (`stageBlocked`, or a project name or slug that was emptied); after staging, the dialog
  opens the project.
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
- LAN hosts (`features/lan-hosts.tsx`) are a section of the Domains page, after Space station's address, once there
  is a domain: hostname → target rows, and a dialog whose target field also takes a pasted URL (`parseExternalTarget`
  in `packages/shared/src/external-routes.ts`: its scheme sets the HTTPS switch and the default port). The page's
  Routes list shows them, with a LAN host pill, between Space station's own hostname and the services', in the
  proxy's order, and each domain card counts them.
- Notifications (`features/notification-settings.tsx`) are a section of the Settings page, id `notifications`, which the
  command palette and a test message's link open (`hooks/use-section-link.ts`, as for the server-wide variables): a row
  per channel with its switch and how the last message went, and one dialog to add or edit. `lib/notifications.ts` holds
  its rules: what is wrong with a field, what is sent, and when the stored token stays (shown as Set, with Replace) or
  must be entered again.
- Server-wide variables (`features/global-variables.tsx`) are a section of the Settings page, id `variables`, which
  the command palette opens: the same `VariablesEditor` with the `global` target, which saves rather than stages and
  completes only server-wide names in a value, and a Used by list (`variables.globalUses`) linking to each service's
  Environment tab or the project's shared variables. Every other variables editor completes `${{global.…}}`.
- Space station's own address (`features/space-station-address.tsx`) is a section of the Domains page, under the
  domains, with the id `space-station-address`. What it is for is behind its info button; while no address is set, one
  warning says that on `http://ip:<port>` the password and session cross the network unencrypted. That the proxy answers on every interface while no server LAN IP is
  set is for the proxy card and the LAN IP banner to say, not the section. Settings (a short section with the address
  now) and a pointer card on the Networks page (`AddressSummary`, `AddressPointer`), the Domains page's Routes and the
  command palette link to `/domains#space-station-address`. Arriving there scrolls to the section and focuses its
  heading (`hooks/use-section-link.ts`; a `Section` with an `id` gives its heading `tabIndex` -1), as a link to an anchor does.
  The router scrolls to a hash only as the page renders, while the Domains page may still show its spinner, so the
  section does it itself once the page above it has loaded, once per navigation: the history keys it was shown for are
  module state, so Back or Forward to one keeps the scroll the router restores and the focus where it is (`scroll-mt-16`
  on `Section` keeps it clear of the sticky top bar). The router ignores a link to the URL it is at, so from
  `/domains#space-station-address` itself a link (`AddressSectionLink`) shows the section directly, and the command
  palette once it has closed (`choose`'s `then`, after Radix gives the focus back). Its domain select lists the HTTPS
  domains only (`addressDomains` and `pickAddressDomain` in `lib/space-station-address.ts`); with none it says why and
  opens the Add a domain dialog with Plain HTTP turned off (its `disabledModes`), whose new domain it then chooses, the
  focus moving on to Use (the link that opened the dialog goes with its sentence; `useReturnFocus`'s fallback when the
  dialog is still closing). The section is there with no domain too, as a sentence with a link-styled "Add a domain", so
  the empty state keeps its one "Add domain" button. The subdomain field shows why it refuses a value
  (`subdomainProblem` in `packages/shared`, as a service's subdomain fields do); what it takes is only its accessible
  description. The reasons the chosen address may not load at once (certificate not issued, the bare domain's own
  certificate and DNS record, a failed DNS check) show under the choice, before Use. Use stays off only for the route
  that is set now, not for the same hostname on another domain. Routes lists the address first, as Space station's, and
  the certificate dialog turns Plain HTTP off, with the reason, for the domain that carries it (`ModePicker`'s
  `disabled`).
- `lib/trpc.ts`: the tRPC client (queries and mutations over HTTP, subscriptions over the WebSocket) and the
  TanStack Query client. `lib/live.ts`: refetches on bus changes.
- The accent colour is a server setting (`themeColor`, presets in `packages/shared/src/theme.ts`, blue by default;
  a stored choice is kept). The server writes it on `<html data-theme>` when it serves `index.html` (`http/server.ts`,
  `core/theme.ts`), so the first paint has it and the CSP needs no inline script; `auth.state` (public) carries it
  for the sign-in page and other tabs, and `components/theme-sync.tsx` applies it. `styles.css` has one
  `[data-theme]` block per preset; the neutrals are grey with no hue, so the page stays near-black. The favicon
  follows the colour: `GET /api/favicon.svg?theme=<id>` draws it from the preset's hex values (`faviconSvg`), the
  served `index.html` links it, and `lib/theme.ts` repoints the link when the colour changes. The mark on it
  (`STATION_MARK` in the same file) is the one `components/brand.tsx` draws in the app.
- A service's icon (`ServiceIcon` in `lib/icons.tsx`) is drawn on a tile in its icon colour: one of twelve
  (`packages/shared/src/icon-color.ts`, stored in `services.icon_color`), or Auto (''), which hashes the slug onto the
  same twelve, so a service has one colour on every page (the Projects page gets the slug in `projects.list`'s
  `icons`). The colours are `--icon-<id>` in `styles.css`, a fixed set apart from the chart colours, as `--chart-1`
  follows the accent colour and an icon should not change with it; `lib/icons.tsx` writes out each colour's classes
  whole, for Tailwind. A colour a later build drops reads as Auto (`parseIconColor`).
- The icons are a catalogue (`lib/icon-catalog.ts`): line icons from lucide-react and single-colour logos of
  self-hosted apps from simple-icons (`logo-<slug>`, drawn in `currentColor`, so they take the icon colour), each with
  a label, a group and search words, and the guesses `guessIcon` makes from an image or a repository name, logos
  first. `ServiceIcon` resolves an id there (an own-property lookup), else draws Box. The ids services stored before
  the catalogue keep their icons. No logo of a hosting, deployment or app-platform product (the kind of tool Space
  station is) is included; Docker's is, as the runtime.
- The icon picker (`features/icon-picker.tsx`, in the General section and the New service dialog) is a modal popover
  on the icon itself: the colour dots (Auto and the twelve, a radio group), a search box and the catalogue by group in
  a grid that scrolls. The grid is one tab stop and the arrow keys move in it (`gridMove` in `lib/icon-picker.ts`,
  where each group starts a row). A colour keeps the popover open; an icon closes it. It is modal because a
  non-modal popover inside a dialog cannot be scrolled with the wheel. General saves the name, icon and colour
  together (`services.rename`); the New service dialog sends the colour with `services.create` and keeps the icon
  the user picked when the source changes, otherwise it guesses again.
- `pages/`: one file per page. `features/`: the larger parts (service sheet, its tabs and settings sections, staged
  changes, variables, deployments, logs, metrics, dialogs). `components/`: the layout and small shared parts.
  `components/ui/` is shadcn/ui, kept as generated and excluded from Biome; a component added there without the
  shadcn CLI (`context-menu.tsx`) is written in the shape the CLI generates, from the installed `radix-ui`.

## Design decisions

- **Docker API, not compose.** Compose mangles values with `$`, `#` and quotes, can recreate or restart services
  you didn't touch, and can't do health-gated cutovers. Space station writes env values straight into the container.
  Export to compose (`engine/compose.ts`) is the way out (without secrets, it asks for them from a `.env` file, also
  where one is part of an image name, a mount, a command or a label; only a volume's name stays, and the header says
  so), and import (`import/`) the way in: a Compose file is read once into service specs, never run.
- **SQLite with plain SQL.** `node:sqlite` needs no native module; no ORM. Backups use `VACUUM INTO`.
- **No server build.** Node 26 strips the TypeScript types at run time, so the server source is what runs.
- **One container per service, a new one per deploy.** The container a deploy replaces is removed once the new one
  is active, so `docker ps -a` shows what runs and no pile of stopped ones. Its last log lines are saved, and a
  rollback creates a new container from the earlier deployment's image, pulled or built again when it is gone.
- **Immutable service slugs.** Container, network and DNS names come from them; the display name can change.

## Known limitations and open items

- An image that declares `VOLUME`s with no mount in the spec gets anonymous volumes; the deploy log warns about it.
  Explicit, labelled mounts for them are an open product decision. Not verified: the check (`unkeptImageVolumes` in
  `engine/engine.ts`) counts an image `VOLUME` as covered by a mount at a parent path, while Docker may still create an
  anonymous volume there; it needs a Docker test of its own.
- A volume is one folder, mounted whole. Mounting several folders of one volume (`app-config/data` → `/config/data`)
  is not built; the idea on record is an optional folder per volume mount through Docker's `VolumeOptions.Subpath`
  (API 1.45 or newer), with the folder created before the container.
- Not covered by the cleanup: the proxy's superseded images and Space station's own previous image. Neither is
  tracked, so they stay until removed by hand.
- A terminal lives as long as its service's sheet: there is no session to come back to after closing it or reloading,
  no idle timeout, and no shell for a service that is not running (a shell in a stopped container's image would be a
  container of its own).
- `feedback-1.md` at the repository root holds the owner's first product review. Done: the accent colour, the
  station mark, dropping the certificate email, the service sheet's tabs, the Domains page's empty state with
  the DNS key form inside the domain dialogs, the New service dialog's look (fixed size, tabs, the GitHub
  mark, stacked build fields) with repository suggestions after `owner/`, and Space station's address on the
  Domains page, on HTTPS domains only, the ports split (port mappings and HTTP addresses), and server-wide volumes as
  folders under `/data/volumes`, with their states, folders and sizes on the Volumes page, picked or named in a
  service's volume field, with the server's folders suggested in the host folder field and "How volumes work", and
  a settings page per project, which deletes a project with its services, and network settings (a project's and a
  shared network's addresses, Internal, members and state), and recreating a network to apply changed settings,
  its containers reconnected in place, and Continue in the New service dialog always pulling the image (progress,
  Cancel, a fallback to the server's copy), context menus on the service cards and the project canvas, and the
  resource limits as sliders up to the server's CPUs and memory, the capabilities as pickers from a catalog that
  says what each allows, and the environment editor's suggestions (names used elsewhere, `${{…}}` references).
- The owner's second review (feedback-2, kept out of the repository) asked for a quieter interface. Done: the UI text
  rules (`docs/development.md`, "UI text"), with explanations behind info buttons (`InfoTip`, `LabelInfo`, `info` on
  page titles and sections), controls that cannot act saying why in a tooltip (`BlockedButton`, `RowAction`) and
  one-line empty states (`EmptyHint`), applied to the service sheet, the dialogs, the card menu (one line per item)
  and every page; sixteen accent colours as dots at the top of Settings, blue by default, a neutral near-black page
  whatever the colour, and a favicon that follows it; the New service dialog's variables in the same editor as
  elsewhere (`DraftVariablesEditor`) and Docker Hub pull counts in its image suggestions; an icon colour per service,
  more icons and single-colour app logos, and an icon picker with search; every network on the Networks page with its
  addresses and its members' addresses, a service's own addresses on its Networking tab, and a subnet form with
  Automatic or Custom, a prefix select and "Suggest a block"; and the cleanup, automatic and daily for what Space
  station pulled, built or created, with "Clean up now" on the System page.
- Image updates: a tag's digest that moved while the image for this server's platform stayed the same (a rebuild for
  another platform) still shows as an update once; telling them apart would need the index, a `GET` that Docker Hub
  counts as a pull. Registries are asked without credentials, so private images and images only on the server are not
  checked. A newer version beyond the tag whose tag was last pushed more than 90 days before the service's (a
  publisher that rebuilt the old tag but not the newer one) is not shown. Automatic updates run in one hour of the
  day: when the server is off then, they wait for the next day, and an hour summer time skips (02:00 in much of
  Europe, one night a year) has none.
- Volume sizes are walked in Space station's own process: where it runs as a user rather than root (Linux
  development), folders a container made for another user cannot be read, and their sizes show "at least".
- On Docker Desktop, the detected LAN IP is the VM's (192.168.65.x), not the Mac's.
- Drift detection has no way to ignore a difference. A service on a shared network Space station has no record of still
  gets `s-<slug>` on deploy, and drift reports it with a general message.
- Notifications have no quiet hours and no muting of one project or service, and outside the web app they go to ntfy,
  Gotify and webhooks only. Drift, low disk space, Docker not answering and sign-ins are not told. "Back online" after
  a crash loop comes about 10 minutes after the last restart, as the card shows Crashing until then.
- Not built: auto-deploy on push, several hosts, replicas, environments, private registries.
