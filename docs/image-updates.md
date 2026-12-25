# Image updates

Space station tells you when a service could run something newer, and installs it on request or on its own at night.
It knows two kinds. An **update within the tag** happens when the tag a service uses (`postgres:17`) now names a newer
image than the one running, and **Update** installs it. A **newer version beyond the tag** (`18` for `17`) is only
pointed out: you move to it by changing the tag. Services built from GitHub count too: a new commit on their branch is
an update. This page explains how it works and how it was built, for the people and agents who change it. The
user-facing explanation is in [server-setup.md](server-setup.md#image-updates), the short version in
[architecture.md](architecture.md) (Image updates), and the conventions it follows in
[development.md](development.md).

**Status:** shipped in `2ef4f6e` (2026-12-16) and changed by later commits (see
[Changes since it shipped](#changes-since-it-shipped)).

## In short

- **The digest decides.** Publishers move a floating tag to each new release, so an update within the tag is a tag
  whose registry digest is none of the digests of the running image. No version guessing is involved. Version numbers
  matter only for naming the update ("1.37.1") and for finding versions beyond the tag.
- **Checks never pull.** A tag's digest comes from a `HEAD` of its manifest, which Docker Hub does not count against its
  anonymous pull limit. No credentials are ever sent, so a private image reports that it can't be checked.
- **Update is a redeploy** with trigger `update`: it pulls or builds, passes the health check or rolls back. Unlike a
  redeploy, it fails when its pull fails, instead of starting the local copy again.
- **What a check found belongs to one deployment.** It counts only while that deployment is active, and any new active
  deployment triggers a fresh check at once.
- **Automatic updates** are a switch per service, off by default. They run once a day at a set hour (04:00 by default),
  one service at a time. Each new version gets one try.
- **Checks run on their own** every 6 hours by default (Settings → Updates), never in test, e2e or smoke starts.

## What it looks like

| Where                          | What                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Service card                   | an up arrow after the status badge: accent colour within the tag, violet beyond it; a tooltip each                     |
| Sheet header                   | the same arrows after the name and status, whatever tab is open                                                        |
| General tab → Source → Updates | a detail line, the labels (one per kind, one below the other), Check now, Update, the "Update automatically" switch    |
| Card menu                      | "Update to 1.37.1" (or "the newer image", "the newest commit") while an update is available, under the redeploy's rule |
| Projects page                  | "N updates" on a project card: its services with an update within the tag                                              |
| Settings → Updates             | the check interval, the hour of automatic updates and its time zone, the last check's outcome, Check now               |
| Deployments tab                | the trigger "Update" for an update deployment                                                                          |
| Notifications                  | "Update available: …" once per new version found; "Updated: … to …" when an automatic update goes live                 |

The Updates part's detail line joins up to three things: a state, what runs now ("Runs 1.37.0"), and "checked 3 minutes
ago". The state is one of the following:

| State                                                       | When                                                                                               |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| "Not checked yet"                                           | no check of the current source against the active deployment yet (also right after a deploy)       |
| "Up to date"                                                | the last check found nothing to install                                                            |
| "Pinned to a digest: it never changes" (or "to a commit")   | `image@sha256:…`, or a GitHub source with a commit set                                             |
| "The service uses another image than its settings name now" | a failed deploy of other settings left the old one active, or a variable in the image name changed |
| none                                                        | an update is available (its label says so), or the last check failed (its error says why)          |

The labels:

- **Within the tag**: "Update available: 1.37.1". If no more specific tag names the new digest, it reads "A newer 1.37
  image is available". A GitHub update reads "Update available: commit abc1234 "its message"".
- **Beyond the tag**: "1.38 is out: change the tag to move to it", or "19 and 18 are out: change the tag to move to one".
- **A failed check**: "Could not check: …", in the warning colour, under the labels.

The switch says when automatic updates run ("Daily at 04:00 (Europe/Amsterdam)"). In a start without the schedule it
says "This start runs no automatic updates" instead. The Updates part only shows for a service that was deployed and
whose applied settings exist (`hasUpdates`).

## Where the code is

| Part                                                     | File                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------ |
| checks, storage, Update, automatic updates, the schedule | `apps/server/src/engine/updates.ts`                                      |
| version rules: parsing, newer, more specific tags (pure) | `apps/server/src/engine/versions.ts`                                     |
| the anonymous registry client                            | `apps/server/src/docker/registry.ts`                                     |
| Docker Hub's own API (a tag's push date), host names     | `apps/server/src/docker/hub.ts` (`hubTagPushedAt`, `HUB_HOSTS`)          |
| GitHub branch heads and commit messages                  | `apps/server/src/github/git.ts` (`lsRemoteHeads`), `github/api.ts`       |
| the table                                                | `apps/server/src/db/migrations/005_service_updates.sql`                  |
| the settings and their defaults                          | `apps/server/src/db/settings.ts`                                         |
| the API                                                  | `apps/server/src/trpc/routers/updates.ts`                                |
| the card's and sheet's `update` field                    | `apps/server/src/trpc/views.ts` (`serviceCard` → `serviceUpdate`)        |
| the projects page's count                                | `apps/server/src/trpc/routers/projects.ts`                               |
| the `update` trigger, the pull rule, `activeChanged`     | `apps/server/src/engine/engine.ts` (`#resolveImage`, `enqueue`)          |
| wiring: the hook, the schedule, stop                     | `apps/server/src/bootstrap.ts`                                           |
| messages: updates found, update installed                | `notify/notifier.ts` (`updatesChecked`), `notify/messages.ts`            |
| texts and which arrows show (pure)                       | `apps/web/src/lib/updates.ts`                                            |
| the arrows                                               | `apps/web/src/features/update-arrows.tsx`                                |
| the Updates part of Source                               | `apps/web/src/features/service-updates.tsx`                              |
| where the Updates part sits (`SourceSection`'s `extra`)  | `apps/web/src/features/service-settings.tsx`, `service-tabs.tsx`         |
| the card menu's Update and its rule                      | `apps/web/src/lib/service-actions.ts` (`serviceMenu`, `redeployBlocked`) |
| Settings → Updates                                       | `apps/web/src/features/update-settings.tsx`                              |
| the arrows' colours                                      | `apps/web/src/styles.css` (`--newer` per accent preset)                  |
| refetching on changes                                    | `apps/web/src/lib/live.ts` (`updates`)                                   |

## How it works

### The registry client

`docker/registry.ts` speaks the OCI distribution API, which Docker Hub, GHCR, Quay, lscr.io, MCR and the others share.
`registryTarget(ref)` turns an image reference into a host, a repository and a tag. It fills in Docker Hub's defaults
(`nginx` is `registry-1.docker.io`, `library/nginx`, `latest`), returns null for a reference pinned to a digest, and
throws `RegistryError('invalid')` for a name no registry can have.

| Question                                                               | Request                                                                                      | Counts as a Docker Hub pull? |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------- |
| the digest a tag names now                                             | `HEAD /v2/<repo>/manifests/<tag>`, an index first in `Accept`; reads `Docker-Content-Digest` | no                           |
| the same, from a registry that sends no digest header (not Docker Hub) | `GET` of the manifest, hashed with SHA-256                                                   | (never sent to Docker Hub)   |
| the repository's tags                                                  | `GET /v2/<repo>/tags/list?n=1000`, following `Link` headers on the same host                 | no                           |
| when a tag was made, Docker Hub                                        | Docker Hub's own API: the tag's `last_updated`, else `tag_last_pushed` (`hubTagPushedAt`)    | no                           |
| when a tag was made, elsewhere                                         | `GET` of the manifest, then of the small config blob it names: its `created`                 | (never sent to Docker Hub)   |

Anonymous access works the same way everywhere. A request gets a `401` with `WWW-Authenticate: Bearer realm=…`, the
client fetches a token from that realm (HTTPS only, scope `repository:<repo>:pull`), and retries. Tokens are kept per
repository for one pass. A Basic challenge or a refused token means a private image, which reports `denied`.

The errors have a kind (`not-found`, `denied`, `rate-limited`, `unreachable`, `invalid`) and a message in words for
the sheet. Every request has a 10 s timeout and honours the pass's abort signal. A body is read up to 4 MB, and a tag
list at most `MAX_TAG_PAGES` (20) pages of 1000. A `created` before 2013 is treated as no date: reproducible builds
write the epoch or another fixed moment.

**Why not the daemon:** Docker's own `/distribution/{name}/json` answers the same question, but costs one pull from
Docker Hub's anonymous limit per call (measured: the counter went from 100 to 99). That is why the client talks to the
registry itself.

### Within the tag: digests

`checkImage` asks for the tag's digest and compares it with `runningDigests(active)`, the digests of the image the
active deployment runs:

- the deployment's recorded `repo_digest`;
- its `image_id`, which on the containerd image store is the digest of the index, the same one the registry gives for
  the tag;
- every `RepoDigests` entry Docker has for that image, when it is still there (the clean-up may have removed it).

If the tag's digest is none of them, an update is **installable**, provided the deployment runs the source that was
checked (see `deployed` below).

**Naming the version.** A digest is unreadable, so the check tries to name it. `specificTags(tag, tags)` lists up to
three more specific tags, highest first: `1.37.1` and `1.37.0` for `1.37`, `1.29.3-alpine` for `alpine`, `18.1` for
`latest`. `nameDigest` asks for their digests and takes the first match. The answer is cached in `detail.versionOf`, so
it is looked up again only when the digest moves. If nothing matched but a candidate could not be asked (a timeout, a
rate limit), `versionOf` stays empty and the next check asks again. A listed tag that turns out to be gone counts as an
answer.

**What runs now.** When nothing is installable, the version the tag names is what runs. When the tag moves on later,
the check keeps that older name as `running`, as long as the deployment it was found for is still active.

### Beyond the tag: versions

`engine/versions.ts` is pure.

- `parseTag` reads an optional `v` prefix, the numbers, and a suffix (`-alpine3.20`, `-rc1`, `.dev2024…`). A tag that
  names no version (`latest`, `stable`, `alpine`, a commit SHA or anything hex with letters) returns null.
- A tag is compared only with tags of **the same kind**: as many numbers, the same prefix, and a suffix of the same
  shape, with its digits ignored (`-alpine3.20` matches `-alpine3.21`, but `-rc1` matches neither). So a release
  candidate or another variant never counts as newer than a plain tag. Two tags with the same numbers are ordered by
  the numbers in their suffix.
- `newerBeyond(tag, tags, limit)` keeps the newest tag of each major version (the first number) above the current one,
  newest first: `1.4` and `2.1` for `1.2` when 1.3, 1.4, 2.0 and 2.1 exist.
- **Old numberings.** A higher number alone is not enough. linuxserver/qbittorrent has `20.04.1` and `14.3.9` beside
  the current `5.3.1`, leftovers from years ago. `newerReleases` takes up to `MAX_DATED` (8) candidates, asks the date of
  the current tag first, and keeps those not pushed more than `OLDER_RELEASE_MS` (90 days) before it (`newerByDate`),
  `MAX_NEWER` (4) at most. Dates are asked only when there is a candidate. An unknown date keeps the tag: a gap of weeks
  proves nothing, since publishers rebuild their tags on their own schedule, but years do.
- **Long tag lists.** GHCR lists tags in push order, so a repository with a tag per commit (immich-server has about
  35,000 tags) has its newest versions beyond the 20 pages read. When the list is incomplete, `CheckPass.tags` reads
  it again from the service's own tag (the API's `last`), which on such a registry gives the tags pushed since. The
  union of both reads is used. On Docker Hub, which lists by name, this simply gives the tags after it alphabetically.

If the tag list can't be read, the digest check still works. Only the version name and the newer versions are missing
then, and the previous `newer` list is kept.

### Services built from GitHub

`checkGithub` uses `git ls-remote` (`lsRemoteHeads`, with tags), which has no API quota, and the token from
`github/token.ts` when one is set. An update is installable when the branch's head (or the tag's commit, when the
branch field names a tag) differs from the deployment's `git_sha`. The commit's first message line is fetched once
through the API (`getCommit`) and cached with the SHA. A branch that is gone fails the check with "There is no branch or
tag …". GitHub services have no versions beyond the tag.

### What is never checked

- A reference pinned to a digest (`image@sha256:…`) and a GitHub source with a commit set (`isPinned`). They are stored
  as checked, without a remote.
- A service never applied, one staged for deletion, and one with no active deployment (`checkService` returns
  `skipped`).

### Image names with variables and secrets

Since `14fcebf`, an image name can hold `${{…}}` references. `checkedSpec` resolves them the way a deploy does
(`resolveAppliedImage`), so the check follows what the variable says now. If the name doesn't resolve, the check fails
with the reason, and its source is compared as written.

When the name reaches a **secret** variable, nothing it resolves to goes to the browser:

- `ref` is null, and an error from the registry is replaced by a version without the image's name (`UNNAMED_ERRORS`,
  stored as `detail.unnamed`). This also holds when the variable was made secret after the check.
- When the **tag** reaches a secret, `version`, `running` and `newer` are left out too, since they would give the tag
  away. The arrow and Update stay. The Updates part then names no tag (`checkedTag` returns null).

`deployed` is false while a variable in the image name says something other than what was deployed: changed since, or
after a rollback, which brings back the old image but not the variable's old value.

### What a check stores, and when it counts

One row per service in `service_updates`:

| Column           | What                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------- |
| `auto_update`    | the switch; not part of the spec, so it changes at once without staging or a deployment |
| `deployment_id`  | the active deployment the check compared with                                           |
| `source`         | what was checked: the normalised image reference, or `repo@branch` (`sourceKey`)        |
| `checked_at`     | when the check ended                                                                    |
| `remote`         | the digest the tag names, or the branch's commit                                        |
| `installable`    | 1 when the deployment does not run `remote`                                             |
| `detail`         | JSON: `version`, `versionOf`, `running`, `newer`, `message`, `deployed`, `unnamed`      |
| `error`          | why the last check failed; the facts from before it are kept                            |
| `auto_attempted` | the `remote` an update was last started for                                             |

`serviceUpdate(app, svc, active)` turns the row into what the browser gets. It is part of `serviceCard`, so cards,
sheets and the projects page's count all share it:

- Facts count only while `source` is the current source and `deployment_id` is the active deployment. Otherwise
  `checkedAt` is null ("Not checked yet") and nothing is available. Newer versions beyond the tag still show for the
  same source.
- `deployed` is false after a failed deploy of other settings, which leaves the old deployment active: Update would
  deploy the new settings, not the version found. The check then claims no update and no running version.

The write is an `INSERT … SELECT … FROM services WHERE id = :s AND active_deployment_id = :d`. A check whose service
was deleted, or deployed and checked again while it waited for a registry, stores nothing, so a slow old check never
overwrites a newer one.

### After a deploy: `activeChanged`

The engine calls `activeChanged(serviceId)` right after a deployment activates, and again in `enqueue`'s `finally` when
it ends. `bootstrap.ts` wires this hook to `checkAfterDeploy`. For a service that was checked before and whose active
deployment is now another one, that function runs `checkOne` in the background. Calls are chained per service
(`afterDeploy`): a second call waits for the first, then finds nothing to do unless the active deployment changed
again. So the arrow goes as soon as an update is live, and comes back after a rollback.

Why the call at activation: a deployment ends only after the old container has stopped, which can take its whole stop
timeout. Busybox's `sleep` ignores SIGTERM, so the e2e test waited about 30 s, with a stale "Up to date" showing the
whole time.

### One pass at a time

`checkAll` checks every service, one after another. While a pass runs, a second call (the schedule, another browser's
Check now) gets the running one. Each pass has one `CheckPass`, which memoises every question by key (digest, tags,
date, `git ls-remote` of a repository) and holds one `RegistryClient`. So services sharing a repository cost one set of
requests. At the end the pass writes `lastUpdateCheck` (`{ at, checked, available, failed }`), logs it, sends the bus
change `updates`, and calls `app.notify.updatesChecked()`. `checkOne` (the sheet's Check now) checks one service with
its own `CheckPass`.

All of this is tracked work: `stopUpdateWork` aborts the requests when the panel closes and waits for what runs.

### Update

`startUpdate(app, serviceId, actor)` copies `remote` into `auto_attempted` and enqueues a deployment with trigger
`update` and `digest: remote`. The engine handles `update` exactly like `redeploy`: it pulls the tag (or builds the
branch head), passes the health check or rolls back, and switches over start-first where it can. The history shows
"Update"; the audit log records `deploy.update` with the actor (`auto-update` for automatic ones).

One rule is different, in `#resolveImage`. When the pull fails, a redeploy starts the local copy instead. An update
fails, because the local copy is usually the image that already runs, and the running container is left as it is. It
goes on only when the local copy is the very digest it was started for (another service's pull may have brought it).

The server refuses `updates.install` for a service that was never applied or is staged for deletion. The web app
offers Update only under the redeploy's rule (`redeployBlocked`, with its notes), and Update is a control in
`useServiceActions`: it waits for a running control, and the others wait for it.

### Automatic updates

`runAutoUpdates` first runs `checkAll`, then goes through the rows with the switch on, `installable = 1` and a
`remote`, one service at a time, waiting for each deployment (`engine.whenDone`) before the next. It reads each row
again right before acting, since earlier updates can take minutes, during which the switch may be turned off or Update
clicked. It skips a service that:

- is stopped (`desiredState` not `running`), busy, or staged for deletion;
- had a failed check, or a check about another deployment;
- has a version it tried before (`triedBefore`).

`triedBefore(remote, auto_attempted)` is the "one try per version" rule:

- **An update was started for this version** (`remote === auto_attempted`): it counts as tried, whether it went live or
  failed its health check. The exception is an update that **ended without an image** (`endedWithoutImage`): its pull
  failed, it was cancelled, or a crash interrupted it. Those didn't really try the version, so the pass tries again on
  the next days, up to `MAX_WITHOUT_IMAGE` (3) in a row. Deployments don't record which version they were for, so the
  count runs across versions, and after three, a new version still gets its one try. A build that failed on its own
  did try its commit.
- **A rollback undid it**, however it got in (Update, a redeploy, a tag that moved between check and pull): there is a
  rollback (that went live) from a deployment that ran the version back to one that did not. The pass leaves that
  version alone. A version that ran before and that no rollback undid is fine again: a publisher who withdraws a
  release points the tag back at the previous one.

The Update button ignores this rule: you can always install by hand.

### The schedule

`startUpdateSchedule` looks once a minute (an unref'd timer, skipped while Docker is not connected) and asks the pure
`dueWork` what to do:

1. **The automatic pass**, if any service has the switch on, the local hour in `updateTimeZone` is `autoUpdateHour`,
   and the pass hasn't run that day (`lastAutoUpdate.day`). `lastAutoUpdate` is written before the pass starts, so a
   restart during the pass does not run it twice that day.
2. **Otherwise a check**, once `updateCheckHours` have passed since `lastUpdateCheck`, never in the first 2 minutes
   after a start (`FIRST_CHECK_DELAY_MS`), and never when the interval is 0. A last check dated in the future (the
   clock was set back) counts as due.

The settings are read on every look, so a change in Settings needs no restart. `bootstrap.ts` starts the schedule
except in starts with `updateSchedule: false` (unit and Docker tests, e2e, smoke), which never ask a registry
unless a test does. `app.updateScheduled` tells the web app, which then says "This start checks only when asked".

### Settings

| Key                | Default | What                                                                                                |
| ------------------ | ------- | --------------------------------------------------------------------------------------------------- |
| `updateCheckHours` | 6       | one of `UPDATE_CHECK_HOURS` (0, 1, 6, 12, 24); 0 = only Check now                                   |
| `autoUpdateHour`   | 4       | the hour of the automatic pass, 0–23                                                                |
| `updateTimeZone`   | null    | the IANA zone of the browser that saved the hour; null = the server's (UTC in a container, usually) |
| `lastUpdateCheck`  | null    | `{ at, checked, available, failed }` of the last pass                                               |
| `lastAutoUpdate`   | null    | `{ at, day, started }` of the last automatic pass                                                   |

Settings → Updates sends the browser's time zone with the hour, so 04:00 means 04:00 where the admin is.

### The API

| Procedure             | What                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `updates.settings`    | the settings, the effective and server time zones, the last check, `scheduled`             |
| `updates.setSettings` | interval, hour, time zone; validated, audited as `settings.updates`                        |
| `updates.checkAll`    | runs a pass (or joins the running one) and returns its summary                             |
| `updates.check`       | checks one service; returns `available`, `current`, `failed` or `skipped`                  |
| `updates.install`     | `startUpdate`; returns the deployment id. (Named `install` because tRPC reserves `apply`.) |
| `updates.setAuto`     | the switch; audited as `service.auto_update`                                               |

The bus kind `updates` (`bus.ts`) makes `lib/live.ts` refetch the projects, services and updates queries.

### Notifications

Since `8422991` (see [notifications.md](notifications.md)):

- After each pass, `updatesChecked` posts one "Updates available" message listing the services with an update not told
  before (at most 20 named), with the version when known. Each is remembered under the key `update:<service id>` with
  its `remote`, so a version is told once, across restarts too. `availableUpdates` supplies the list.
- Services with the switch on are left out, and their key is forgotten, so switching off later tells of the update
  then. An automatic update that goes live posts "Updated: … to …" (`installedVersion` names it only when the deployed
  digest is the one the check named). One that fails is told like any failed deploy, marked automatic.

### The web app

- `lib/updates.ts` (pure, unit-tested): `updateArrows` (the tooltips and tones), `updateState` (the detail line and
  the within-the-tag label), `newerText`, `checkedTag`, `CHECK_INTERVALS`, `autoWhen`, `lastCheckText`.
- `features/update-arrows.tsx`: `UpdateArrows` renders a span per arrow with `data-update="available|newer"`, a
  tooltip and screen-reader text. `UpdateArrow` is the bare icon (`data-tone`), used in the labels.
- `features/service-updates.tsx`: the Updates part. `SourceSection` takes it as `extra` and renders it inside the
  Source card under a border, before the card's footer. The labels are a `<ul>` with `flex-col items-start`.
- **The colours.** The within-the-tag arrow uses `--primary`, the accent colour, like the Update button. The arrow for
  a version beyond the tag uses `--newer`, set per accent preset in `styles.css`: a light violet
  (`oklch(0.75 0.15 300)`), or amber for the violet and periwinkle accents, which would otherwise collide with it.
  Staged changes are violet too (`--staged`, `oklch(0.62 0.22 302)`, the dashed card border and the "Changes staged"
  pill), so the arrow is the lighter of the two. `apps/server/test/unit/theme.test.ts` checks, for every preset:
  `--newer` is at least 40° of hue from `--primary`, has a contrast of at least 5 on the page and on cards, and is at
  least 0.1 lighter than `--staged` when their hues are within 40°.

## Security and privacy

- Requests go only to the registries of the images in use, to Docker Hub's API for tag dates, and to GitHub for
  GitHub services. All are HTTPS: a token realm over plain HTTP is refused.
- No registry credentials exist in Space station, and none are sent. Private images are not checked.
- Responses are capped in size and time, and validated with zod. Errors reach the sheet as the client's own sentences
  ("Docker Hub has no public repository …"), never as a raw response.
- An image name that reaches a secret is never sent to the browser, nor anything that would reveal it (see above).
- Test, e2e and smoke starts never ask a registry on their own and never update anything unasked.

## How it was built

The owner asked for this as the last piece before deploying Space station on their own server. They wanted to know
when a container could update, within the tag's limits (`1.2` → 1.2.10) and beyond them (version 2), with a button for
the first kind and information only for the second. They also asked for a small up arrow on the service tile,
automatic updates, and a polling interval with a setting and a reasonable default. The research and plan came first,
then the build, all in one session, shipped as `2ef4f6e`.

### What the research found

Each finding was verified against Docker Hub and GHCR before planning:

| Finding                                                                                                                 | Consequence                                                    |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| A floating tag is moved to each release, so an update within the tag is a moved digest                                  | compare digests; no version guessing for the installable kind  |
| A manifest `HEAD` gives `Docker-Content-Digest` (the index digest, as in local `RepoDigests`) and is free on Docker Hub | three HEADs left the anonymous counter untouched               |
| The daemon's `/distribution/{name}/json` costs one pull per call                                                        | the counter went from 100 to 99: talk to the registry directly |
| Anonymous access is one Bearer-challenge flow on every registry                                                         | one generic client covers them all                             |
| Tag lists page with `Link`; Docker Hub lists by name, GHCR by push order                                                | follow `Link`, cap the pages, sort by version ourselves        |
| Space station pulls anonymously already                                                                                 | checks are anonymous too; private images are "could not check" |
| Redeploy already pulls (or builds), health-checks and rolls back                                                        | Update is a redeploy under its own trigger                     |

### Decisions taken with the owner

Asked while planning:

1. **Include GitHub services.** A new commit on the branch is an update, and a pinned commit never is.
2. **Automatic updates are a per-service switch, off by default**, rather than one global switch.
3. **Automatic updates run at a set hour** (default 04:00), while checks run all day on their interval. A deploy can
   restart a service with volumes or host ports, so the owner picks the quiet hour.

Taken in the plan, and kept:

- The switch is a column, not part of the spec: it is Space station's behaviour, not the container's, so it changes at
  once, like the name and icon.
- One automatic try per remote digest, so a version that fails its health check doesn't redeploy every night.
- `update` is a trigger of its own, so history, audit and notifications can tell it apart from a redeploy.
- Six hours as the default interval: frequent enough to notice a patch release the same day, and cheap, since a pass
  costs a few HEADs and tag lists per repository.

### After the first build

The owner reviewed the screenshots and asked for changes, all in the same commit:

1. **The Updates block moved into the Source card**, since it is about the source. That is where `SourceSection`'s
   `extra` slot comes from.
2. **A clear difference between the two kinds**: the same arrow in two colours, and in the Updates part, each kind as
   its own label with the arrow beside plain text. At first the colour for versions beyond the tag was amber (sky blue
   next to warm accents). The owner then chose violet and asked for the labels one below the other.
3. **The arrows in the sheet's header too**, not just on the card.
4. Unrelated but shipped together: the sheet's controls (stop/start, restart, redeploy) moved from the General tab to
   the header as icon buttons with tooltips (`features/service-controls.tsx`), and the "Deployment #2, deployed …" line
   was dropped.

### Lessons from the tests

- **Check at activation, not only at the end.** The first version re-checked only when a deployment ended. In the e2e
  test, the update's deployment finished only about 33 s after it went live, because busybox's `sleep` ignores SIGTERM
  and the old container waited out its stop timeout. Meanwhile the sheet said "Up to date · checked just now", which
  was really the previous deployment's check. Three changes came out of this: the hook also fires at activation,
  checks after a deploy are chained per service, and `checkedAt` is shown only for the active deployment.
- **The Docker test of automatic updates** now waits for the update's deployment to end (`engine.whenDone`) before the
  next step. Once checks could finish earlier, the next step started while that deployment was still busy.
- **Comparing colours in a browser.** `getPropertyValue('--primary')` returns the custom property as written in the
  minified CSS (`oklch(72% .14 255)`), while a computed `color` is serialised as `oklch(0.72 0.14 255)`. The e2e test
  resolves the accent through a probe element styled `color: var(--primary)` and compares computed colours only.
- **`npx playwright test` tests the last build.** Only `npm run test:e2e` builds the web app first. After a web
  change, run `npm run build` before a single Playwright project, or the test runs against old code.
- **Playwright empties `test-results/` when it starts.** Screenshots meant to be kept belong somewhere else.

### Changes since it shipped

- `14fcebf` (2026-12-17), variables in image names: checks resolve references, and a name or tag that reaches a secret
  stays on the server. This added `checkedSpec`, `secretImage`, `UNNAMED_ERRORS` and `ref`.
- `4206c91` (2026-12-20): old tags with higher numbers are left out by their date (`newerByDate`, `createdAt`,
  `hubTagPushedAt`), and long tag lists are read again from the tag.
- `34d77ec` (2026-12-23), code review: an update whose pull fails now fails, instead of restarting the old version and
  counting as done, and is retried up to three times. The nightly pass leaves alone a version that a rollback undid.
  "The service uses another image than its settings name now" replaced a wrong "Up to date" after a failed deploy of
  another tag. Images named through a secret stay hidden in the clean-up too (migration 008).
- `8422991` (2026-12-24): notifications for updates found and automatic updates installed.

## Tests

- `apps/server/test/unit/update-versions.test.ts`: `parseTag`, ordering, `newerBeyond` (kinds, suffixes, the
  limit), `newerByDate`, `specificTags`.
- `apps/server/test/unit/update-registry.test.ts`: `registryTarget`; the token flow, no plain-HTTP realm, the
  hashed fallback and never a `GET` to Docker Hub; errors in words; timeouts and aborts; tag pages, their cap, the
  read after a tag; size limits; `createdAt` on Docker Hub and elsewhere. All of it runs against a fake `fetch`.
- `apps/server/test/unit/update-checks.test.ts`: image checks (digests, naming, running, deployment-bound facts,
  failed deploys, failed checks, deleted services, slow checks, pinned sources, one request per repository), image
  names with references and secrets, GitHub checks, the automatic pass (every `triedBefore` case, the switch turned
  off mid-pass, stopped and busy services), the "updates available" message, and `dueWork` across a summer-time
  change.
- `apps/server/test/unit/web-updates.test.ts`: the arrows, the Updates part's texts, `checkedTag`, `newerText`, the
  Settings texts, the card menu's Update.
- `apps/server/test/unit/theme.test.ts`: the `--newer` colour against `--primary` and `--staged` in every preset.
- `apps/server/test/docker/updates.test.ts`: on the local Docker, with a fake `fetch` for the registry. A newer image
  is found under the tag and named, Update installs it and the service is then up to date, and automatic updates
  try each version once.
- `e2e/updates.spec.ts` (Playwright project `updates`): its own project with a busybox service running `sleep 1d`.
  1. Check now finds 1.37.1 within the tag and 1.38 beyond it. It verifies the two labels and their order, the colours
     (accent versus not), the header arrows on another tab, both card arrows, "Update to 1.37.1" in the menu, and
     "1 update" on the projects page.
  2. Update: the deployment shows "Update", then goes live; afterwards the state is "Up to date", "Runs 1.37.1", only
     the newer arrow remains, and the projects page count is gone.
  3. The switch on and off. 4. The Settings interval.

The e2e server (`e2e/server.ts`) answers `registry-1.docker.io` and `auth.docker.io` from `REGISTRY_FILE` (a JSON
file of digests and tag lists that a spec writes; `local:<tag>` means "the digest of the local image"), so a spec
decides when something newer is out. The deploys' own pulls are real. The tag dates go to Docker Hub's real API; when
it can't be reached, the dates are unknown and the tags stay, so the test needs no internet for its assertions.

```bash
npx vitest run --project unit apps/server/test/unit/update-versions.test.ts apps/server/test/unit/update-registry.test.ts apps/server/test/unit/update-checks.test.ts apps/server/test/unit/web-updates.test.ts apps/server/test/unit/theme.test.ts
```

```bash
npx vitest run --project docker apps/server/test/docker/updates.test.ts
```

```bash
npm run build && npx playwright test --project updates
```

The `updates` project depends on `auth`. It uses the fixed port 3917, so only one e2e run at a time.

## Changing it

- **Another registry.** Usually nothing to do: any registry that follows the distribution spec with anonymous Bearer
  tokens works. A registry that needs credentials needs a credential store, which Space station does not have. Ask
  the owner first.
- **Version rules.** Change `engine/versions.ts` and add cases from real tag sets to `update-versions.test.ts`. Keep
  the "same kind" rule strict: a loose rule reports release candidates and other variants as newer, which is worse
  than missing one.
- **The thresholds** (`MAX_NEWER`, `MAX_DATED`, `MAX_SPECIFIC`, `OLDER_RELEASE_MS`, `MAX_WITHOUT_IMAGE`,
  `MAX_TAG_PAGES`) are named constants with comments on why they are what they are. Each extra request in a pass
  counts against the registry's rate limits.
- **A new check interval:** add it to `UPDATE_CHECK_HOURS` (server) and `CHECK_INTERVALS` (web) together.
- **Anything that changes what runs** (a new trigger, a change to `#resolveImage`) must keep `runningDigests`,
  `installedVersion` and `triedBefore` in step. All three compare a remote with `image_id`, `repo_digest` and
  `git_sha` the same way.
- **Text changes:** `web-updates.test.ts`, `update-checks.test.ts` (error texts) and `e2e/updates.spec.ts` read the
  texts. Search them before rewording.
- **A colour change:** run `theme.test.ts`. It checks every accent preset.

## Limits and open questions

- **Private and local-only images** are not checked. An image built or tagged on the server, with no registry
  behind it, reports that it can't be checked.
- **A moved digest is always an update**, even when the image for this server's platform is unchanged (a publisher
  rebuilt another platform's image, say). Telling the two apart would mean reading the index, which costs a pull on
  Docker Hub.
- **Suffix numbers must keep their shape**: `1.27-alpine3.20` is compared with `1.29-alpine3.22`, but not with a tag
  whose suffix has a different shape.
- **Dates are a heuristic.** A real new major version pushed more than 90 days before the tag in use (a rarely
  rebuilt older line) is left out. An unknown date keeps every candidate.
- **A stopped service is never updated automatically.** It is updated on the first pass after it runs again. If the
  server is off at the set hour, the automatic pass waits for the next day.
- **A rollback restores the image, not the data** a newer version migrated. That is why versions beyond the tag are
  only pointed out, and why automatic updates stay within the tag the owner chose.
- **The count of updates without an image runs across versions**, since deployments don't record which version they
  were started for. That's good enough for an outage or a rate limit, but it can't tell three failures of one version
  from one failure each of three versions.
