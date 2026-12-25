# Depends on

A service can list the other services of its project that it needs, such as a database and a cache. Space station then
starts those first, stops this service before them, and deploys them first in an apply. It is the counterpart of
Compose's `depends_on`.

This page is the reference for the feature: what it does, how the code is laid out, why it works this way, and what to
watch for when you change it. For the rest of the system, read [architecture.md](architecture.md).

## What each action does

| Action                                    | What happens to other services                                                                |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| Start                                     | The stopped services it depends on start first, one at a time, each healthy before the next   |
| Stop                                      | The running services that depend on it stop first, and stay stopped until someone starts them |
| Restart                                   | Nothing                                                                                       |
| Review & deploy (an apply)                | Services in the same apply deploy in dependency order. Nothing else restarts                  |
| Redeploy, rollback, update of one service | Nothing. It does not wait for its dependencies, and does not start a stopped one              |
| Delete (staged)                           | Refused while another service still depends on it                                             |

Dependencies are followed through other services. With this project:

```
web ──▶ api ──▶ db
         └────▶ cache
worker ──▶ db
```

- **Start web**, with everything stopped: db, cache, api, then web. worker stays stopped.
- **Stop db**: web, api, worker, then db. cache keeps running.
- **Start db** afterwards starts only db. To bring everything back, start web and worker.

## The rules

**Only the services you pick count.** A variable reference such as `${{db.URL}}` still orders an apply and draws an
arrow on the canvas, but never starts or stops anything.

**Start**

- It acts on dependencies that are marked stopped or whose container is not running. One that is running is left alone,
  even when it is unhealthy: Start does not wait for it.
- Each one must pass its own health check, within its own health timeout, before the next starts. This is the check its
  deploys use, without the extra watch for crashes afterwards.
- If one cannot start or does not become healthy, the start ends there with an error that names it. Services started so
  far stay running, and the one you asked for is not started.

**Stop**

- It acts on dependents that run, or that are meant to (one that crashed counts). Each is saved as stopped, so it stays
  stopped after a reboot.
- If one cannot be stopped, the stop ends there. Services stopped so far stay stopped, and the one you asked for keeps
  running.

**Both**

- They use the applied settings, not the staged ones. A dependency you have staged has no effect until you deploy it.
- A service that was never deployed has no container, so it is left out.
- Each step is recorded in the audit log under its own service, with `via <slug>` as the detail when it was part of
  another service's start or stop.

**Editing the list**

- It is staged like any setting, and applied without replacing the container.
- The order of the list means nothing. A service can list up to 64 others.
- The list stores slugs. A slug never changes, so renaming a service breaks nothing.
- The review refuses a list that names the service itself, names a service the project does not have, or closes a loop.
  The message spells the loop out: `Depends on web, which needs db: db → web → db is a loop`.

## In the web app

- **General tab, "Depends on" card**: one line per service, and "Add service" to search the project's other services.
  The ones this service references come first. One that would close a loop, or that is staged for deletion, is listed
  but cannot be picked, and says why. "Needed by …" under the list names the services that depend on this one.
- **Start and Stop** ask first when they would act on other services, and list them in the order they go. Otherwise they
  run at once. This covers the sheet's controls, the service card's menu and the drift banner.
- **Canvas**: one arrow per pair of services, from the one that needs to the one it needs. A dependency is thicker than a
  reference. An arrow is dashed while the link, or the dependency part of it, is only staged.

The dialog belongs to the web app. The API does not ask: `services.stop` stops the dependents straight away.

## Where the list comes from and goes

| Feature        | What it does with the list                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| Import         | Filled from `depends_on` and `links` (`--link`). A service that is not imported is left out, with a note |
| Compose export | Written as `depends_on`. A running service's stopped dependencies are left out                           |
| Duplicate      | Kept in the same project. In another project, only the slugs that exist there are kept                   |
| Rollback       | Restored, without services that are gone or would now close a loop. The preview warns about each         |

Import drops Compose's `condition:`. Every dependency becomes "wait until healthy", also one written as
`service_completed_successfully`.

## How it is built

The list is one field of the service spec, `dependsOn: string[]`. The spec is stored as JSON and the field defaults to
`[]`, so the feature needed no migration and older specs, drafts and deployment snapshots load unchanged.

The graph logic is a set of pure functions in the shared package. The server's review and cascades and the web app's
picker all use them, so they agree on what a loop is.

| Part                                      | Where                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The field, its limit, the staged section  | `packages/shared/src/spec.ts` (`dependsOn`, `MAX_DEPENDENCIES`)                                |
| The graph: orders, loops, problems        | `packages/shared/src/dependencies.ts`                                                          |
| Its diff (a live change, compared as set) | `packages/shared/src/diff.ts`                                                                  |
| Start and Stop with other services        | `apps/server/src/engine/dependencies.ts`                                                       |
| Waiting for a dependency's health         | `engine.waitHealthy` in `apps/server/src/engine/engine.ts`, over `healthGate` (`health.ts`)    |
| The review's checks, the deploy order     | `summarize`, `applyStaged` in `apps/server/src/engine/apply.ts`                                |
| What a rollback restores                  | `restoredDependsOn` in `apps/server/src/engine/apply.ts`                                       |
| The API                                   | `services.cascade`, `start`, `stop`, `duplicate` in `apps/server/src/trpc/routers/services.ts` |
| The canvas's arrows                       | `apps/server/src/core/references.ts`, `apps/web/src/features/project-canvas.tsx`               |
| Import and export                         | `apps/server/src/import/plan.ts`, `apps/server/src/engine/compose.ts`                          |
| The card and its picker                   | `DependenciesSection` in `features/service-settings.tsx`, `features/depends-on-picker.tsx`     |
| The dialogs                               | `useStartStop` in `apps/web/src/features/service-actions.tsx`                                  |
| The picker's choices, the dialogs' words  | `apps/web/src/lib/dependencies.ts`                                                             |

### A start or stop, step by step

1. The web app asks `services.cascade` which other services the action would affect. It asks every time, because what
   runs can change without the page knowing. If there are any, the dialog lists them.
2. `services.start` or `services.stop` calls `startWithDependencies` or `stopWithDependents`. They work out the list
   again (`cascadePlan`) rather than trust the browser's.
3. `cascadePlan` builds the graph from the applied specs, takes `dependenciesOf` or `dependentsOf` in order, and drops
   the services that need no action.
4. Each service goes through the engine's ordinary `start` or `stop`, under that service's own lock. After starting a
   dependency, `waitHealthy` runs its health check.
5. The service you asked for goes last.

No lock covers the whole sequence, and nothing about it is stored. The request stays open until the last step. If Space
station stops halfway, the services already handled stay as they are and the rest is not resumed.

### The order of an apply

`applyStaged` gives each service to deploy a set of others to wait for: those its variables reference, those it depends
on, and those whose host port it takes over. Only services in the same apply count. Two details matter:

- A service waits for the other deploy to **finish**, not to succeed. If db's deploy fails, web still deploys.
- Loops through Depends on are refused, but references can still form one, alone or together with a dependency (web
  depends on db, and db references web). That is allowed: the services in it deploy together, without an order.

## Decisions

| Decision                                                 | Why                                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| References never start or stop a service                 | Naming a service in a variable does not mean it is needed to run. A stop should have no surprises         |
| Restart acts on one service                              | Most apps reconnect, and the restart policy brings back one that crashes. Compose does restart dependents |
| A deploy never restarts dependents                       | A deploy can switch over without downtime. Restarting the dependents would undo that                      |
| Start waits for health, not only for a running container | A database that runs but does not accept connections yet would make the next service fail                 |
| Start and Stop have no "only this one" option            | web without db, or db stopped under a running web, is a broken service                                    |
| Deleting a needed service is refused                     | The owner takes it out of the lists knowingly, instead of the lists changing on their own                 |
| A rollback drops what no longer fits, and says so        | Refusing would rule out every deployment from before a dependency was deleted                             |
| A card on the General tab                                | The sheet already has many tabs, and the list is short                                                    |

A restart that carries on to the dependents was planned in detail and left out to keep the first version small. The plan
was to restart in place, wait for the service's health check, then restart the running dependents one level at a time,
with an "only this one" button. Restarting in place matters: stopping the dependents first would leave them down if
Space station stopped halfway.

## History

- **Before**: the canvas drew arrows for references, an apply deployed in that order, and import used `depends_on` only
  to turn shared secrets into references. There was no way to say "worker needs redis" when no variable named redis,
  and Start and Stop acted on one container.
- **2026-12-20, `b0dd9cb`**: the feature and its tests.
- **2026-12-23, `34d77ec`** (code review): a rollback leaves out dependencies that no longer fit, and the export does too;
  waiting for health handles an image with `HEALTHCHECK NONE`; audit entries name the project as well as the service.

## What it does not do

- **Order a reboot.** Docker starts the containers in its own order after a server restart, by their restart policies.
- **Cross projects.** A service can only depend on services of its own project.
- **Wait for a one-off job.** A dependency has to stay running to pass its health check. A container that does its work
  and exits, such as a migration, does not.
- **Watch dependencies while they run.** If db crashes, nothing happens to web.

## Changing it

- Put graph rules in `packages/shared/src/dependencies.ts`, so the review and the picker keep agreeing. Its functions
  must also end on a loop: stored settings are not checked when they are read.
- Keep `dependsOn` out of `containerFingerprint` (`engine/spec-to-container.ts`). With it, every edit of the list would
  replace the container, while the diff says it applies live.
- New code that starts or stops a service for a user should call `startWithDependencies` or `stopWithDependents`.
  `engine.start` and `engine.stop` act on one container only.
- A new button for Start or Stop in the web app should use `useStartStop`, or it skips the dialog.
- A new place that restores or copies settings has to deal with slugs that do not exist there. See `restoredDependsOn`
  and `services.duplicate`.
- `ResolvedEnv` also has a field called `dependsOn` (`packages/shared/src/variables.ts`). It is unrelated: it lists what
  a service's variables read.

## Tests

| File                                             | Covers                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `packages/shared/test/dependencies.test.ts`      | The graph, its orders and loops, the spec field, the diff                             |
| `apps/server/test/unit/dependencies.test.ts`     | The review, the apply's order, rollbacks, the cascades with a fake engine, duplicate  |
| `apps/server/test/unit/web-dependencies.test.ts` | The picker's choices and the dialogs' words                                           |
| `apps/server/test/unit/project-canvas.test.ts`   | The arrows                                                                            |
| `apps/server/test/unit/import.test.ts`           | Import (`compose-export.test.ts` next to it covers the export)                        |
| `apps/server/test/docker/dependencies.test.ts`   | A real stop and start of three services in order, a restart of one, the audit entries |
| `e2e/dependencies.spec.ts`                       | The card, the dashed and solid arrow, both dialogs                                    |

```bash
npx vitest run --project unit dependencies
npx vitest run --project docker apps/server/test/docker/dependencies.test.ts
npm run build && npx playwright test --project dependencies
```
