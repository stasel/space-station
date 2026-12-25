# Duplicate a service

Duplicate stages a new service with another service's settings, in the same project or in another one. The copy is an
ordinary new service: it is staged, and nothing runs until its project is deployed. There is no move. A service stays in
the project it was created in, and its slug never changes.

This page is the reference for the feature: what it does, how the code is laid out, why it works this way, and what to
watch for when you change it. For the rest of the system, read [architecture.md](architecture.md).

## In short

- **Where**: Duplicate… in a service card's menu, and the Duplicate section of the sheet's General tab, above the Danger
  zone. A staged copy can be duplicated again.
- **What it copies**: the settings the sheet shows (the staged ones, else the applied ones), secret values included.
- **Volumes**: the copy gets new empty volumes, named after its slug. Host folders are mounted as they are.
- **Another project**: pick it in the dialog's Project field. The page then opens the copy there.
- **Moving a service**: there is no button for it. Duplicate it to the other project, deploy, then delete the
  original. See [Moving a service by hand](#moving-a-service-by-hand).

## What the copy gets

| Part                                | In the same project                                         | In another project                                 |
| ----------------------------------- | ----------------------------------------------------------- | -------------------------------------------------- |
| Settings                            | The staged ones, else the applied ones (`draft ?? spec`)    | The same                                           |
| Variables                           | Every one, secret values included                           | The same                                           |
| References (`${{api.KEY}}`)         | Copied as written                                           | Copied as written, and resolved in that project    |
| Volumes                             | New empty ones, named after the copy's slug                 | The same                                           |
| A volume name with references       | Copied as written, so it is shared. The dialog warns        | The same                                           |
| Host folders                        | Mounted as they are, so they are shared                     | The same                                           |
| Port mappings, HTTP addresses       | Copied. The review refuses them while the original has them | The same                                           |
| Depends on                          | Kept                                                        | Only the slugs that name a service in that project |
| Shared networks                     | Kept                                                        | Kept                                               |
| Name, slug                          | Chosen in the dialog ("API copy", `api-copy`)               | Chosen, the original's by default when free there  |
| Icon and icon colour                | The original's                                              | The original's                                     |
| Place in the list and on the canvas | Right after the original, its card 40px down and right      | Last in the list. The page places its card         |

A reference is copied as written. In the same project, `${{KEY}}` then means the copy's own variable and
`${{api.KEY}}` still means api's. In another project, `${{api.KEY}}` means the api of that project, and the review
refuses the deploy when it does not resolve there.

**What the copy does not get:**

- Edits in the sheet that are not staged yet. The dialog says so.
- A staged deletion: a copy of a service staged for deletion is an ordinary new service.
- Anything kept per service outside its settings: deployments and their logs, metrics, the image update state and the
  auto-update switch (`service_updates`). Those stay with the original. The audit log keeps both services' entries.

## The dialog

`DuplicateServiceDialog` in `apps/web/src/features/service-actions.tsx` has three fields.

- **Project**: the original's project first, then the others. Changing it changes the suggestions below.
- **Name**: in the same project, a copy's name (`copyName`: "API copy", then "API copy 2"). In another project, the
  original's name, unless that project has a service with it.
- **Slug**: suggested the same way (`copySlug`: `api-copy`, `api-copy-2`, at most 32 characters). It follows the name
  once the name is edited, until the slug is edited itself. Its info names the copy's private hostname,
  `<slug>.<project>.internal`, in the chosen project.

Below the fields, the dialog lists the new empty volumes (`copyVolumes`: `api-data` becomes `api-copy-data`, `pgdata`
becomes `api-copy-pgdata`, never a name the server has). It warns about a volume name with references, which cannot be
renamed and is shared. **Stage duplicate** stages the copy and the page opens its sheet: in the same project with
`openStaged`, in another project by going to that project's page with the copy open (`openDuplicate` in
`apps/web/src/pages/project.tsx`). If the dialog is closed while the copy is saved, the copy is still staged, and the
page stays where it is.

The dialog checks the slug as it is typed (`serviceSlugProblem`, `apps/web/src/lib/new-service.ts`). The server checks
it again, with one rule more: a slug that would give the same container names as a service of another project is
refused. `shop` with `db-copy` and `shop-db` with `copy` would both be `shop-db-copy-<n>`.

## In another project

The copy is a new service of that project, so every name built from the project and service slugs is its own
(`apps/server/src/core/naming.ts`):

| Name                                    | Example in project `blog` |
| --------------------------------------- | ------------------------- |
| Container (`containerName`)             | `blog-db-1`               |
| Project network (`projectNetwork`)      | `p-blog`                  |
| Private hostname (`privateDomain`)      | `db.blog.internal`        |
| Built image of a GitHub service         | `space-station/blog-db`   |
| Labels `space-station.project`, service | `blog`, `db`              |

The engine needed no change for this. It deploys the copy as it deploys any new service.

The target project's review checks the copy like any staged service. It refuses a reference that does not resolve
there, a host port or a hostname another service still has (`crossServiceProblems`), and it warns when the copy mounts
a volume that a service of another project mounts.

### Moving a service by hand

A move is four steps, all of them ordinary:

1. Duplicate the service into the other project.
2. For a service with data, open the copy's Volumes tab and pick the original's volume in place of the new empty one.
   Volumes belong to the server, not to a project, so any service can mount any volume.
3. Stage the original's deletion, keeping its volumes, and deploy the old project first. This frees its host ports,
   hostnames and volume.
4. Deploy the new project.

Deploy the old project first. The review refuses the copy while the original still has its host ports or hostnames,
but it does not refuse a shared volume. Deployed the other way round, both containers would run on the same files until
the old project is deployed. See [Known limits](#known-limits).

Services of the old project that reference the original (`${{db.URL}}`) or depend on it block the old project's deploy
until they are changed. That is the review's usual rule for a deleted service.

## Where the code is

| Part                                     | Where                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------ |
| The API                                  | `services.duplicate` in `apps/server/src/trpc/routers/services.ts`                               |
| The slug rule (taken, reserved, clashes) | `newServiceSlugProblem` in `apps/server/src/core/slugs.ts`                                       |
| Inserting the row                        | `insertService` in `apps/server/src/core/records.ts`                                             |
| Secret values sealed again               | `storeSpec` in `apps/server/src/core/specs.ts`                                                   |
| The dialog                               | `DuplicateServiceDialog` in `apps/web/src/features/service-actions.tsx`                          |
| Its suggestions                          | `copyName`, `copySlug`, `copyDefaults`, `copyVolumes` in `apps/web/src/lib/duplicate-service.ts` |
| Its slug check                           | `serviceSlugProblem` in `apps/web/src/lib/new-service.ts`                                        |
| Where it opens from                      | `features/service-card-menu.tsx`, the Duplicate section in `features/service-settings.tsx`       |
| Opening the copy, in its project         | `openDuplicate` in `apps/web/src/pages/project.tsx`; the `OnDuplicated` callback type            |
| The review's checks of the copy          | `summarize`, `crossServiceProblems` in `apps/server/src/engine/apply.ts`                         |

### `services.duplicate`, step by step

Input: `id`, `name`, an optional `slug` (the name's when left out), `volumes` (old name → new name) and an optional
`projectId`.

1. Reads the original and its project, and the target project (the original's when `projectId` is left out).
2. Takes the settings the sheet shows, `draft ?? spec`. Staged settings that cannot be read count as none, so the
   applied ones are copied. It refuses only when there is nothing to copy.
3. Checks the slug against the target project (`newServiceSlugProblem`).
4. Checks that each volume in `volumes` is one the original mounts, and renames those mounts. A volume left out is
   shared with the original, files and all. The dialog always sends a new name for every volume it can rename.
5. In another project, keeps only the Depends on slugs that name a service there.
6. Validates the result as any staged spec is validated, which includes the domains of its HTTP addresses.
7. In one transaction, inserts the service with the spec as its draft, then numbers the project's services again: the
   copy right after the original, or last in another project.
8. Audits `service.stage_duplicate`, with target `<project>/<copy>` and detail `from <original>`, or
   `from <project>/<original>` from another project.
9. Sends a `project` change for the target project, and returns `{ id, slug, projectSlug }`.

The copy is made on the server because the browser never gets secret values. The server opens the original's sealed
values and seals them again for the copy.

## How it was built

| When       | Commit    | What                                                                                      |
| ---------- | --------- | ----------------------------------------------------------------------------------------- |
| 2026-12-15 | `0cd4127` | Duplicate in the same project: the card's menu, the General tab, new empty volumes        |
| 2026-12-18 | `d7fb183` | A copy can go to another project                                                          |
| 2026-12-18 | `da2a2b1` | Import moved the slug rule to `core/slugs.ts`, shared by create, duplicate and import     |
| 2026-12-20 | `b0dd9cb` | Depends on: a copy in another project keeps only the slugs that exist there               |
| 2026-12-23 | `34d77ec` | Code review: `insertService`, the shared slug check in the dialog, closing while it saves |

### The first version

The first version (`0cd4127`) copied a service within its own project. Before it was built, the owner settled two
questions:

- **Port mappings and HTTP addresses** are copied as they are, with no notice of their own in the dialog. The review's
  regular checks (`crossServiceProblems`) already refuse a host port or a hostname that another service has, so they
  say what to change on the copy.
- **Volumes** were first a choice in the dialog: _Same volumes_ (the default) or _New empty volumes_. After trying it,
  the owner dropped the question, and every copy now gets new empty volumes. The server's `volumes` input kept its
  shape, so a volume the dialog does not rename is still shared.

The owner also moved Duplicate… out of the General section's title row, next to the name and icon, into a section of
its own at the bottom of the General tab, above the Danger zone.

These details of that version still hold:

- **The copy is made on the server.** `viewSpec` (`apps/server/src/trpc/views.ts`) strips variables before a spec
  reaches the browser, so the web cannot build a copy through `services.create`.
- **The whole project is numbered again.** Services are ordered by `position, created_at`, and positions start at 0, so
  they often tie. Moving the services after the original down by one would not put the copy next to it. The
  procedure numbers every service of the project again (1, 2, …), with the copy right after the original.
- **The first slug comes from the original's slug**, not from the suggested name, because a slug need not match its
  service's name. A service named "Postgres" with the slug `db` gets `db-copy`, not `postgres-copy`. The slug follows
  the name only once the name is edited.
- **A copy of a copy is numbered** ("API copy 2", `api-copy-2`): `copyName` and `copySlug` strip a trailing "copy" and
  its number first. `copySlug` uses `uniqueSlug` (`packages/shared/src/ids.ts`), which was split out of
  `uniqueVolumeName` for it: the same `base`, `base-2`, … rule, within 32 characters.

### From "move" to "copy"

The owner asked to move a service to another project, with its slugs updated. A real move was planned first, then
dropped. The owner was worried it would make the system unstable, and the investigation agreed. A move would have
had to:

- Change the deploy engine's core path. Every Docker name of a service is built from its project's slug: containers,
  the project networks, the private hostname, the built image, the labels. A move would recreate the container under
  new names, on other networks, outside the usual deploy.
- Span two projects. An apply locks and deploys one project. A move would need both projects' locks, and a rollback
  that crosses projects, which nothing else needs.
- Drop the rule that slugs never change. The UI says a slug "cannot change later", and references, Depends on lists
  and deployment snapshots rely on it.
- Decide what happens to the history. Deployments keep the container names and settings they ran with, so a rollback
  after a move would point at the old project.

A copy needs none of that: it is a new service, so every name is new by construction, and the engine and the schema
stay as they are. The cost is that a move takes a few steps by hand, and the history stays with the original.

### The option that was taken out

The first version of the copy had a "Remove _service_ from _project_" checkbox that made it a move in one step. It
staged the original's deletion in the same transaction (`removeOriginal`). The copy kept the original's volumes instead
of new empty ones, and the dialog said which project to deploy first.

That made a new review error necessary. When the copy starts to mount a volume or host folder, and a service of
another project that is staged for deletion still runs on it, the review refused the copy until the old project was
deployed. Without it, deploying the new project first would run two containers on the same files, a database's
included. The review only warned about services that keep a volume, and said nothing about the ones that leave it.

Before it shipped, the owner had the checkbox taken out to keep the feature simple. The review error went with it, as
only the checkbox made that case likely. The order of the deploys is now the user's to get right, as for any service
that is deleted while another one starts to use its volume.

### Decisions

| Decision                                            | Why                                                                                       |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| No move, only a copy                                | A move changes the engine's core path and every name of a service. A copy changes neither |
| No "remove the original" option                     | Simpler. Deleting the original is an ordinary step the user takes once the copy runs      |
| The copy gets new empty volumes                     | Two services on the same files is rarely what someone wants. Sharing one stays possible   |
| In another project, the original's name and slug    | A copy elsewhere is usually meant to take the original's place there                      |
| References are copied as written                    | Rewriting them would guess. The target's review says which ones do not resolve            |
| Depends on keeps only the slugs found in the target | A service of the old project cannot be a dependency. The review would refuse the copy     |
| Host ports and hostnames are copied                 | Leaving them out would lose settings. The review refuses them while the original has them |
| The copy is made on the server                      | The browser never gets secret values                                                      |

## Known limits

- **A shared volume and a service staged for deletion.** When the copy mounts the original's volume and the original
  is staged for deletion, neither review says anything. Deploying the copy's project first runs both on the same files
  until the old project is deployed. The removed review error (above) is how to close this if it matters.
- **Shared host folders are never mentioned.** A copy mounts the original's host folders, and the review does not warn
  about a host folder that two services mount, in any project.
- **History stays behind.** The copy starts with no deployments, logs or metrics.
- **One service at a time.** There is no way to copy a group of services that reference each other. Copying them one by
  one works: references by slug resolve once all of them are in the target project.

## Changing it

- **A new spec field** is copied without any change: the spec is copied whole. If the field names other services by
  slug, as Depends on does, filter it for another project in `services.duplicate`, as `dependsOn` is.
- **A new per-service table** (keyed by `service_id`) is not copied. Decide whether the copy should start with the
  original's rows, and say so in the dialog's description if it does.
- **The slug rules** are in `core/slugs.ts` for the server and `lib/new-service.ts` for the dialog. Keep the two in step
  with the New service dialog, which uses the same ones.
- **The suggestions** are pure functions in `lib/duplicate-service.ts`, imported by the unit tests. Keep them free of
  imports from the web app.

## Tests

| File                                              | Covers                                                                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `apps/server/test/unit/service-duplicate.test.ts` | The copy's settings and secrets, slugs, volumes, audit, the review's checks, another project, the dialog's suggestions |
| `apps/server/test/unit/dependencies.test.ts`      | Depends on in a copy, in the same project and in another one                                                           |
| `e2e/context-menus.spec.ts`                       | Duplicate… from the card's menu and the General tab, and a copy to another project                                     |

```bash
npx vitest run --project unit service-duplicate dependencies
npm run build && npx playwright test --project context-menus
```

The e2e test of another project creates a project of its own, which only ever has staged services, and deletes it at
the end, also when the test fails.
