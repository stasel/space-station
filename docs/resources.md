# The Resources page

One table of every service on the server: what it uses now, the limits it runs with and its highest minute of the
last 7 days. It is there to show at a glance what is heavy, what is near its limit and what has a limit far above what
it needs. This page explains how it works and how it was built, for people and agents who change it. The short
version is in [architecture.md](architecture.md) (Status, logs, metrics, drift); the conventions it follows are in
[development.md](development.md).

**Status:** shipped in `f342b19` (2026-12-19), changed since by later commits (see
[Changes since it shipped](#changes-since-it-shipped)).

## What it shows

The page is at `/resources`, in the sidebar after Volumes and in the command palette (`NAV` and `PAGES` in
`components/app-layout.tsx`).

| Column                  | What it is                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| Service                 | the icon, the name (a link to the service's Metrics tab), the project and the status badge |
| CPU now                 | the newest 10-second sample, a percentage of one core as `docker stats` gives it ("12.5%") |
| CPU limit               | the CPU limit of the active deployment, or "No limit"                                      |
| CPU highest minute      | the highest one-minute average of the last 7 days, deploys left out                        |
| Memory now              | the newest sample, with a bar against the memory limit (warning colour from 90%)           |
| Memory limit            | the memory limit of the active deployment, or "No limit"                                   |
| Memory highest minute   | as for CPU                                                                                 |
| Hint (no visible title) | a mark when the memory limit is near the use, far above it or missing                      |

- **Stopped services** stay listed. Their "now" cells are dashes; their limits and highest minute stay. A service
  that was never deployed has dashes for its limits too, since nothing runs with any.
- **The sort** is by any column, heaviest memory now first by default. Clicking the active column turns it around; a
  new column starts A to Z for the service and largest first for numbers. Rows with nothing in the column (not running,
  no limit, no minutes) come last in both directions. The sort is in the URL (`?sort=cpu&dir=asc`) and the default has
  no search at all, so Back from a service finds the table as it was left.
- **The totals row** adds up CPU and memory now against the server's CPUs and memory, each with a bar. In the memory
  limit column it adds up the memory limits of the services meant to run, against the server's memory: in the
  warning colour, as "more than the server's X", while they add up to more. It also says how many of those services
  have no limit, which the sum cannot count. Without the server's size (Docker does not answer), only the sums show.
- **A click on a row** opens the service's sheet on its Metrics tab. The name's link does the same from the keyboard.
- **The page asks again every 10 s**, as often as the sampler reads, and at once when a project or service is added,
  renamed or deleted.
- **The title's info button** explains the columns: CPU as a percentage of one core, the highest minute as the highest
  one-minute average with deploys left out, and when the marks show. Nothing else on the page explains itself (the UI
  text rules in development.md).

### The hints

A hint looks at memory only. It shows only once a service has 24 hours of stored minutes, has a highest minute, and
was deployed. The rules are checked in this order:

| Mark                | Icon                       | When                                              |
| ------------------- | -------------------------- | ------------------------------------------------- |
| Near its limit      | triangle, warning colour   | highest minute at 90% of the memory limit or more |
| Limit far above use | double chevron down, muted | memory limit more than 4 times the highest minute |
| No limit            | infinity, muted            | no memory limit                                   |

- The suggested limit ("would leave room") is the first stop of the memory slider (the Advanced tab's Resources
  section) at 1.5 times the highest minute or more, so it is a value the slider can pick. There is none when that
  would reach the server's memory, which is no limit at all. For "limit far above use" there is one only when it is
  below the current limit: a tiny limit under the slider's first stop (64 MB) can be far above use and still below the
  suggestion.
- The texts say "highest minute", never "peak": the value is an average over one minute, and a spike of a few seconds
  is lower in it.
- The mark is a link to the Resources section of the service's Advanced tab (`?service=<slug>&tab=advanced#resources`).
  That section scrolls into view and its heading takes the focus.

The mark's tooltip gives the numbers and a limit to set, for example:

- Near its limit: "Highest minute in 7 days: 480.0 MB of its 512 MB limit. 1 GB would leave room."
- Limit far above use: "Limit 4 GB, highest minute in 7 days: 100.0 MB. 256 MB would leave room."
- No limit: "No memory limit. Highest minute in 7 days: 182.0 MB. 512 MB would leave room."

## Where the code is

| Part                                             | File                                                           |
| ------------------------------------------------ | -------------------------------------------------------------- |
| the API, `metrics.overview`, its query and cache | `apps/server/src/trpc/routers/metrics.ts`                      |
| CPU and memory now, the stored minutes           | `apps/server/src/metrics/sampler.ts` (`current`, `metrics_1m`) |
| the server's CPUs and memory                     | `apps/server/src/docker/host.ts` (`hostResources`)             |
| the limits a deployment runs with                | `apps/server/src/core/records.ts` (`deploymentSpec`)           |
| hints, thresholds, sort, totals (pure)           | `apps/web/src/lib/resources.ts`                                |
| the memory slider's stops (suggestions use them) | `apps/web/src/lib/limits.ts` (`memoryScale`)                   |
| the page                                         | `apps/web/src/pages/resources.tsx`                             |
| the route and its search (`sort`, `dir`)         | `apps/web/src/router.tsx` (`resourcesRoute`)                   |
| the sidebar and palette entry                    | `apps/web/src/components/app-layout.tsx` (`NAV`)               |
| a row click, tooltips that open on Tab only      | `lib/utils.ts` (`isRowClick`), `components/common.tsx`         |
| the `#resources` anchor on the Advanced tab      | `apps/web/src/features/service-settings.tsx`                   |
| refetching on changes                            | `apps/web/src/lib/live.ts` (`resources`)                       |
| unit tests of the API                            | `apps/server/test/unit/metrics.test.ts` (the overview block)   |
| unit tests of the hints, sort and totals         | `apps/server/test/unit/web-resources.test.ts`                  |
| end-to-end tests                                 | `e2e/resources.spec.ts`, project `resources`                   |

## How it works

### Where the numbers come from

Nothing new is collected for this page. The sampler (`metrics/sampler.ts`) already reads `docker stats` of every
running service container every 10 s and keeps:

- the last hour of 10-second samples in memory. `current(serviceId)` is the newest one, or null once it is older than
  30 s (`STALE_MS`): the service stopped, or its stats cannot be read. That is the "now" of a row.
- one-minute averages for 7 days in `metrics_1m` (primary key `service_id, minute`, with `minute` as minutes since the
  epoch). A minute is stored once it is over, so the table changes once a minute. While a start-first deploy has two
  containers, a sample adds both up.

The server's size is `hostResources(app)`: `docker info`'s CPU count and memory, kept per connection for 30 s, or null
while Docker does not answer.

### `metrics.overview`

A query procedure (`protectedProcedure`) with no input. It reads only, so it writes no audit entry and sends no bus
change. It returns `{ services, host }`, where `host` is `hostResources` and each service is:

```ts
{
  serviceId, serviceSlug, serviceName, icon, iconColor, projectSlug, projectName,
  status,                         // app.engine.status(svc), the same as everywhere else
  desiredState,                   // 'running' | 'stopped'
  now: { cpu, memBytes } | null,  // sampler.current(); null while it does not run
  limits: { cpus, memoryMb } | null,  // the active deployment's; null for a service never deployed
  highest: { cpu, memBytes } | null,  // highest stored minute in 7 days, deploys left out
  hours,                          // stored minutes in 7 days / 60, deploy minutes included
}
```

- **Services** come from `listAllServices(app)` and one `SELECT id, slug, name FROM projects`. They are ordered by
  project name, then project id, then the service's position in its project. The page sorts them its own way, but a
  stable order from the server keeps the API's answer predictable.
- **Limits** are those of the active deployment (`deploymentSpec(app, active)`), not the newest settings: a staged
  change or a newer spec whose deploy failed does not run. Without an active deployment, the service's spec stands in
  (null for one never deployed). `runningLimits()` wraps this in a try, so a deployment whose stored settings cannot be
  read gives `limits: null` rather than an error for the whole page. `metrics.service` (the Metrics tab) uses the same
  function, so both show the same limits.
- **Highest CPU** is rounded to two decimals; memory is in bytes. A service with no stored minute this week has
  `highest: null` and `hours: 0`.

#### The grouped query

The highest minute and the hours of every service come from one query over `metrics_1m` (`queryWeekOfMinutes`), not
one per service. It leaves out the minutes when a deployment of that service ran. The reason: a start-first deploy
runs the old and the new container side by side, and the sampler adds them up, so a deploy minute can read up to
twice the service's real use. A memory limit applies to each container, so comparing that doubled minute with the
limit would say "near its limit" after every deploy. The hours still count every stored minute: they say how much the
service has been seen, not how much of it is compared.

```sql
WITH RECURSIVE deploy_windows (service_id, minute, last) AS (
  SELECT service_id, MAX(started_at / 60000, :from), COALESCE(finished_at, :now) / 60000 FROM deployments
  WHERE started_at IS NOT NULL AND COALESCE(finished_at, :now) >= :from * 60000
    AND (finished_at IS NOT NULL OR status IN (<in progress>))
  UNION ALL
  SELECT service_id, minute + 1, last FROM deploy_windows WHERE minute < last
),
deploy_minutes AS MATERIALIZED (
  SELECT DISTINCT service_id, CAST(minute AS INTEGER) AS minute FROM deploy_windows
)
SELECT m.service_id AS id, COUNT(*) AS minutes,
       MAX(CASE WHEN d.minute IS NULL THEN m.cpu_pct END) AS cpu,
       MAX(CASE WHEN d.minute IS NULL THEN m.mem_bytes END) AS mem
FROM metrics_1m m
LEFT JOIN deploy_minutes d ON d.service_id = m.service_id AND d.minute = m.minute
WHERE m.minute >= :from
GROUP BY m.service_id
```

Step by step:

1. `deploy_windows` takes each deployment of the week that started: from the minute it started (or the week's first
   minute) to the minute it finished, both included. A deployment still in progress (`IN_PROGRESS_SQL`: queued,
   building, deploying) runs to now. One with no finish time that is no longer in progress is left out, so it cannot
   stretch to now. The recursive part lists every minute of each window.
2. `deploy_minutes` removes duplicates (overlapping deployments of one service) and is `MATERIALIZED`, so SQLite
   builds it once and can put an automatic index on it. The `CAST(minute AS INTEGER)` matters: the recursion's column
   has no declared type, unlike `metrics_1m.minute`, and without the cast SQLite's automatic index covers `service_id`
   only, which made the join about 100 times slower.
3. The final `SELECT` joins each stored minute to the deploy minutes by service and minute. `COUNT(*)` counts every
   stored minute; the two `MAX(CASE …)` skip the ones that matched a deploy. When every stored minute was a deploy,
   both are NULL and the row's `highest` is null.
4. The parameters are bound as `BigInt`: node:sqlite binds a JavaScript number as REAL, and the minute arithmetic must
   stay in integers.

#### The cache

The page asks every 10 s, but the stored minutes change once a minute. `weekOfMinutes(app, now)` keeps the query's
answer in a `WeakMap` keyed by the database, together with the minute it was asked in, and asks again only in a new
minute. The "now" values and the status are read on every call, so they stay at 10-second freshness. Unit tests that
check the cache move the clock with `vi.setSystemTime`.

### The hints, sort and totals (`lib/resources.ts`)

This file is pure: it imports only `formatBytes` from `@space-station/shared` and the slider helpers from
`./limits.ts`, so unit tests in `apps/server/test/unit` can import it. It describes the rows it needs as a
`ResourceRow` interface instead of importing the router's types.

The thresholds are named constants, a first guess kept in one place to tune:

| Constant               | Value         | Meaning                                                       |
| ---------------------- | ------------- | ------------------------------------------------------------- |
| `NEAR_LIMIT`           | `0.9`         | "near its limit" from this share; the bars warn from here too |
| `FAR_ABOVE`            | `4`           | "far above use" past this many times the highest minute       |
| `HINT_MIN_HOURS`       | `24`          | hours of stored minutes before any hint                       |
| `SUGGEST_HEADROOM`     | `1.5`         | a suggested limit is at least this times the highest minute   |
| `RESOURCES_SECTION_ID` | `'resources'` | the Advanced tab's Resources section, the hints' `#hash`      |

- `memoryHint(row, host)` returns `{ kind, label, text, suggestedMb }` or null, by the rules in the table above. The
  checks go near-limit first, then far-above, so a limit cannot be both.
- `suggestedLimitMb(highestBytes, host)` walks `memoryScale(hostMb).stops`: 64, 128, 256 and 512 MB, then 1 GB, 1.5
  GB, 2 GB, 3 GB, 4 GB and so on, doubling with a half step between, while below 90% of the server's memory, and last
  the server's memory itself. It returns the first stop that is at least 1.5 times the highest minute and below the
  server's memory. While the server's size is unknown it uses the sliders' fallback size (16 GB, `FALLBACK_HOST`).
  Examples: a highest minute of 182 MB wants 273 MB, which gives 512 MB; 480 MB wants 720 MB, which gives 1 GB.
- `SORT_KEYS`, `DEFAULT_SORT`, `nextSort` and `sortRows` are the sort. The router validates `?sort=` against
  `SORT_KEYS`. Names compare with `localeCompare` (`sensitivity: 'base'`, `numeric: true`).
- `resourceTotals(rows, host)` sums CPU and memory of the rows that have "now". The memory limits count only services
  meant to run (`desiredState === 'running'`) that were deployed: a stopped service takes nothing, however high its
  limit. `over` is false while the server's size is unknown.
- `fraction`, `memoryShare` and `cpuText` are the bars' fill (0 to 1, null without anything to measure against) and
  the CPU text, which matches the Metrics tab.

### The page (`pages/resources.tsx`)

- The query is `trpc.metrics.overview.queryOptions(undefined, UNBATCHED)` with `refetchInterval: 10_000` and
  `placeholderData: (prev) => prev`. It is a request of its own (`UNBATCHED`) because `docker info` can wait out its
  deadline when Docker does not answer, and a batch would wait with it. The placeholder keeps the table on screen
  between refetches.
- The layout is the usual page: `PageHeader` (crumb "Resources"), `PageBody wide`, `PageTitle` with its `info`.
  Loading is `Loading`, a failed first load is `LoadError` with a retry, and no services is `EmptyHint`.
- The table has a two-row header. The first row has Service and the hint column (both spanning two rows) and the CPU
  and Memory groups (three columns each). The second row has Now, Limit and Highest minute under each group. Each
  sortable heading is a `<button>` inside the `<th>`, named with its group ("Memory now") so a screen reader and the
  tests can tell the two "Now" columns apart. The active heading carries `aria-sort`.
- A sort click calls `navigate({ search, replace: true, resetScroll: false })`. `replace` keeps sort clicks out of the
  history, so Back leaves the page instead of undoing sorts; the default sort writes an empty search.
- A row's click handler opens the Metrics tab only when `isRowClick(e)` says the click was meant for the row: not on
  a link or button inside it (the name, the mark), not from a portal such as a tooltip (React hands those clicks to
  the row too), not with a modifier key, and not the end of a text selection. The Volumes page uses the same helper.
- The hint mark (`HintMark`) is a link wrapped in a Radix tooltip. Its accessible name is the label ("Near its limit")
  and its accessible description is the text, through an sr-only span and `aria-describedby`, so screen readers get
  the numbers without the tooltip. The tooltip opens on hover and on a Tab to the mark, but not on a focus the user did
  not move there: `onFocus={openOnTabOnly}` (`components/common.tsx`) cancels Radix's focus handler unless the last
  input was the Tab key. A click follows the link and not the row.

### The link to the Advanced tab's Resources section

The mark's link ends in `#resources`. On the Advanced tab, `ResourcesSection` calls `useShowResourcesOnArrival()`
(`features/service-settings.tsx`):

- When the URL's hash is `resources`, it scrolls the section into view (`block: 'start'`) and focuses its heading.
  `SectionCard` gives its `<h3>` the id `sectionTitleId(id)` and `tabIndex={-1}` when the card has an `id`, so the
  heading can take the focus.
- It runs in a `requestAnimationFrame`. The service sheet restores each tab's scroll position when a tab opens; a
  scroll made straight in the effect would be undone by it.
- It runs once per navigation, keyed by the router's history key (`location.state.__TSR_key`) in a module-level
  `Set`. A staged change remounts the section, and Back or Forward return to the same key; neither should pull the
  sheet back to the section while the user is elsewhere in it. `space-station-address.tsx` does the same for its own
  section.

### Live updates

The overview reads data that other procedures change, so `lib/live.ts` refetches `metrics.overview` on the `projects`,
`project` and `service` bus kinds (the `resources()` helper). A new, renamed or deleted service or project shows at
once rather than at the next 10-second refetch. A deployment change refetches every `metrics` query already.

## How it was built

The page was built from one brief by the owner and shipped as f342b19 on 2026-12-19. The brief set these constraints,
and they still hold:

- one grouped SQL query over `metrics_1m`, not one per service;
- no schema change and no change to the sampler: every number the page needs was already stored;
- limits from the active deployment's spec (`deploymentSpec`), as the Metrics tab reads them;
- "highest minute", never "peak", since the value is a one-minute average;
- hints only with 24 hours of samples, as a small mark with a tooltip that links to the Advanced tab's Resources
  section;
- the rules in a pure helper under `apps/web/src/lib` with the thresholds as named constants and unit tests;
- a quiet page, with explanations behind info buttons.

### Decisions taken with the owner

Three questions came up while planning, and the owner chose:

1. **Leave deploy minutes out of the highest minute.** The reasoning: a start-first deploy adds two containers up, so
   those minutes would put a "near its limit" mark on a service after every deploy. The hours still count them.
2. **Hints for memory only.** The reasoning: a memory limit that is too low gets a container killed, while a CPU limit
   only slows it down. CPU now, its limit and its highest minute show without hints.
3. **Suggest a rounded limit on every hint**: the first memory slider stop at 1.5 times the highest minute, so the
   value is one the Advanced tab's slider can pick.

### The query's performance

The deploy exclusion is what made the query hard. Measured on a synthetic database of 40 services × 10,080 minutes
(a full week each) with 200 deployments per service:

| Form                                                               | Time    |
| ------------------------------------------------------------------ | ------- |
| no deploy exclusion at all (the baseline)                          | ~41 ms  |
| a correlated `EXISTS` per stored minute against `deployments`      | ~27 s   |
| the same `EXISTS` against a `MATERIALIZED` CTE of windows          | ~6.7 s  |
| `LEFT JOIN` on the recursive CTE of minutes, without the `CAST`    | ~21 s   |
| `LEFT JOIN` on the materialized CTE with `CAST(minute AS INTEGER)` | ~213 ms |

The `EXISTS` forms test every stored minute against every window of its service. The join form lists the deploy
minutes once and lets SQLite index them; the cast is what lets that index cover both columns. A real server has far
fewer deployments, and the cache means the query runs at most once a minute whatever the number of open pages.

### Lessons from the end-to-end tests

- **Radix tooltips and a teleporting pointer.** Playwright's `mouse.move` jumps in one step unless told otherwise. A
  jump from one mark's tooltip to another mark can land in Radix's grace area, the path between a trigger and its
  open tooltip, where Radix keeps the first tooltip open and ignores other triggers. The test moves the pointer away
  in 10 steps, down and to the left past no other mark, before it expects the tooltip to close.
- **Hints need a day of samples**, which no test run has. The hint test answers `metrics.overview` in the browser
  (`stubQuery`) with rows built for each case, using the real project and busybox's real slug so the mark's link opens
  a real sheet.

### Changes since it shipped

- The Metrics tab's live 10-minute range (ed20672) put its e2e test in `e2e/resources.spec.ts`, since it needs the
  same running busybox.
- The code review (34d77ec) made `metrics.service` read its limits through `runningLimits` too, and the query's
  in-progress statuses come from `IN_PROGRESS_SQL` in `core/records.ts` instead of a list of its own.
- The volume files feature (7a929a4) moved the row click's checks into `isRowClick` in `lib/utils.ts`, shared with
  the Volumes page, and added a check that the click's target is inside the row: React passes a tooltip's clicks to
  the row too.

## Tests

- `apps/server/test/unit/metrics.test.ts`, block "the overview of every service (the Resources page)": the order
  across projects; now versus stopped; limits from the active deployment, not newer settings, and none for a service
  never deployed; the 7-day window and the hours; deploy minutes left out of the highest but counted in the hours;
  the per-minute cache; a service whose every stored minute was a deploy. Its fake app has `engine.status`,
  `metrics.current` (from a `Map` the test fills) and `docker: { conn: null }`, so `host` is null.
- `apps/server/test/unit/web-resources.test.ts`: the thresholds' values; suggestions on slider stops, none at the
  server's memory, the fallback size; each hint at its boundaries with its exact text; the 24-hour gate; never
  "peak"; the sort, nulls last, ties; the totals and `over`; the bars and the CPU text.
- `e2e/resources.spec.ts`, Playwright project `resources`:
  1. The sidebar link opens the page; busybox's row (deployed by `deploy.spec.ts`) gets a memory value within the
     sampler's first ticks, its limits read "No limit", the totals read "of N CPUs" and "of X GB"; sorting changes
     `aria-sort` and the URL; a row click opens the Metrics tab, and Back keeps the sort.
  2. The Metrics tab's live 10-minute range (a point every 2 s), which lives here because it needs the same running
     busybox.
  3. With `metrics.overview` stubbed: the three marks with their tooltips and descriptions, a Tab to a mark, no mark
     under 24 hours, dashes for a stopped service, limits over the server's memory, and the mark's link to the
     focused Resources heading.
  4. The palette's Resources entry.

```bash
npx vitest run --project unit apps/server/test/unit/metrics.test.ts apps/server/test/unit/web-resources.test.ts
```

```bash
npm run build && npx playwright test --project resources
```

The `resources` project depends on `deploy` (which depends on `auth`), so the second command runs those first. It
uses the fixed port 3917: one e2e run at a time.

## Changing it

- **Tuning a threshold:** change the constant in `lib/resources.ts`. The unit test "the thresholds" pins the values
  on purpose, so update it and the boundary tests with it, and the title's info text on the page if it names a value
  (it names 24 hours and 7 days).
- **A hint for CPU:** add a `cpuHint` beside `memoryHint` rather than widening it, give it its own constants, and put
  its mark in its own column or next to the memory one. The owner chose memory only; ask first.
- **A new column:** add the value to the overview's row (and to the unit test's expectations), a key to `SORT_KEYS`
  and `numberOf`, a heading and a cell on the page, and move the e2e `COL` indexes after it.
- **A longer window than 7 days:** the sampler keeps 7 days (`KEEP_DAYS`), so this needs a sampler change and the
  owner's word. The query's `from` is `RANGES['7d']`.
- **Text changes:** the e2e and unit tests read the marks' labels and texts and the totals' wording. Search
  `e2e/resources.spec.ts` and `web-resources.test.ts` before rewording.

## Limits and open questions

- The highest minute is an average of a minute, so a spike of a few seconds reads lower in it. A memory limit is hit
  by the spike, so a service can be killed for memory without a "near its limit" mark. The 1.5 headroom of the
  suggestion is there for this.
- A service stores minutes only while it runs, so `hours` is the time it ran this week, at most 168. A service that
  runs only a few hours a day reaches the 24-hour gate later.
- A deploy minute is left out whole, so a service that deploys very often has little left to compare. The worst case,
  every stored minute a deploy, has no highest minute and no hint.
- The limits total counts each service's limit once. During a start-first deploy two containers run with that limit,
  which the total does not show.
- The thresholds are a first guess and have not been tuned on real use.
