# Server metrics

How loaded the server itself is: CPU, memory and temperature over time on the System page, the free space of the disks
Space station depends on, and a warning in the app and a notification before one is full. It is one section and one
warning, on purpose: no dashboard. The services' own metrics are another thing: the Metrics tab and
[the Resources page](resources.md).

This page explains how it works, the rules to keep and how it was built, for people and agents who change it. The
conventions it follows are in [development.md](development.md); what makes a message news is in
[notifications.md](notifications.md).

- [What it shows](#what-it-shows)
- [Where the code is](#where-the-code-is)
- [How it works](#how-it-works): [reading the server](#reading-the-server), [the temperature](#the-temperature),
  [the disks](#the-disks), [nearly full](#nearly-full), [samples and minutes](#samples-and-minutes),
  [the API](#the-api), [the web app](#the-web-app)
- [Rules to keep](#rules-to-keep)
- [Tests](#tests)
- [How it was built](#how-it-was-built)
- [Limits](#limits)

## What it shows

On the System page:

- **Server**, the first section. The values now: CPU as a percentage of all cores together, with the 1-minute load
  average; memory used, of all there is, with the swap in use if any; and the temperature of the hottest CPU sensor,
  which is left out on a server without one. Below them a chart of each, over the last hour, 6 hours, 24 hours or 7
  days. The CPU's axis goes to 100% and the memory's to all the server has, so the height of a line is how full the
  server is. The section's info button says where the numbers come from.
- **Disk usage** starts with a bar per disk: what is free of the total, in the warning colour when it is nearly full.
- **An alert** at the top of the page for each disk that is nearly full, with a link to what helps: Clean up for
  Docker's disk, the Volumes page for the data folder's, both when they are one.

And a notification, "A disk is nearly full, or has room again" in a channel's choice of events.

| Name on the page | What is on it                                                    |
| ---------------- | ---------------------------------------------------------------- |
| Data disk        | the data folder: the volumes' folders, the database, its backups |
| Docker disk      | Docker's images and containers                                   |
| Server disk      | both: the server has one disk for them                           |

## Where the code is

| What                                                             | Where                                                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| the parsers, the readers, "nearly full", the sampler             | `apps/server/src/metrics/host.ts` (`app.hostMetrics`)                                 |
| the ranges, shared with `metrics.service`                        | `apps/server/src/metrics/range.ts`                                                    |
| the rhythm and how long samples are kept, shared too             | `apps/server/src/metrics/sampler.ts` (`INTERVAL_MS`, `RECENT_MS`, `KEEP_DAYS`…)       |
| the API, `system.load`                                           | `apps/server/src/trpc/routers/system.ts`                                              |
| the table, and the new event for the channels that exist         | `apps/server/src/db/migrations/012_host_metrics.sql`                                  |
| the hook, the keys and the texts of the notification             | `notify/notifier.ts` (`disksChecked`, `diskKey`), `notify/messages.ts` (`diskLow`…)   |
| the disks' names                                                 | `packages/shared/src/disk.ts`                                                         |
| the start, the option that replaces the reader                   | `apps/server/src/bootstrap.ts` (`StartOptions.hostReader`)                            |
| the Server section, the alerts, the bars                         | `apps/web/src/features/server-load.tsx`, used by `pages/system.tsx`                   |
| what the Metrics tab shares: around a chart, the chart, its axes | `metric-charts.tsx`, `value-chart.tsx`, `metrics-ticks.ts` in `apps/web/src/features` |

## How it works

```
/proc, /sys, statfs ──▶ HostReader.read() ──▶ HostSampler.tick(), every 10 s
                                                ├──▶ the last hour, in memory ──┐
                                                ├──▶ host_metrics_1m, 7 days ───┼──▶ system.load ──▶ the System page
                                                └──▶ serverDisks: nearly full? ─┘
                                                       ▲        └──▶ notify.disksChecked ──▶ the bell, the channels
                                                       └── what was told last (table `notified`)
```

### Reading the server

A container sees the server's own `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `/sys/class/hwmon` and
`/sys/class/thermal`: they have no namespace, and Space station's container has no limits that would matter to them. So
Space station reads the files in its own process. There is no helper container, which every 10 seconds would be too
much, and no new dependency. `apps/server/test/docker/server-metrics.test.ts` holds this to a real Docker: the memory
and the number of CPUs a container reads are those of `docker info`.

| Number | From                                                                                                  |
| ------ | ----------------------------------------------------------------------------------------------------- |
| CPU    | the first line of `/proc/stat`, as the difference of two readings: 100% is every core busy            |
| memory | `MemTotal` minus `MemAvailable` of `/proc/meminfo`: the cache that the kernel can drop does not count |
| swap   | `SwapTotal` minus `SwapFree`                                                                          |
| load   | the first number of `/proc/loadavg`                                                                   |

- Waiting for a disk (`iowait`) counts as idle, as in `top`, and time that the host of a virtual machine took (`steal`)
  as busy. `guest` and `guest_nice` are left out, as `user` and `nice` have them already. The kernel can take back
  some `iowait`, so the percentage is held between 0 and 100.
- The first reading after a start has nothing to compare with: it waits a second and reads again (`FIRST_CPU_MS`).
- A file that does not read as expected is an error and no sample, never a server at 0%.

**Outside Linux** there is no `/proc`. In development on a Mac, `computerReader` takes CPU, load and memory from
`node:os` and the data folder's disk only, with no temperature. Those are the Mac's numbers, not those of the virtual
machine that Docker Desktop runs in. `system.load` says so with `linux: false`, and the section's info button tells it.

### The temperature

`readCpuSensors` looks at the hardware monitors (`/sys/class/hwmon/hwmon*/temp*_input`) and the thermal zones
(`/sys/class/thermal/thermal_zone*/temp`), both in thousandths of a degree. `hottestCpu` takes the highest.

- Only the CPU's (`CPU_CHIP`): `coretemp` and `x86_pkg_temp` (Intel), `k10temp`, `k8temp` and `zenpower` (AMD),
  `via_cputemp`, and the zones named after the processor on ARM boards (`cpu-thermal` on a Raspberry Pi, `CPU-therm` on
  an NVIDIA Jetson, `soc-thermal`, `bigcore0-thermal`…). Not the board's (`acpitz`, `nct6775`), which can be anywhere on
  it, nor a disk's.
- The name is read first, and the values only of a chip that is a CPU's: reading a disk's temperature can wake it up.
- AMD's `Tctl` steers the fan, and some chips add a fixed number of degrees to it. Where a chip also gives `Tdie`, the
  real temperature, `Tctl` is left out.
- A value that cannot be read, or that is not between 0 and 150 °C, is no sensor.

A virtual machine usually has none. `temp` is null then, the tile is not there, and neither is the chart unless the
range has older points with one.

### The disks

`fs.statfs` of two folders, every 10 s:

- the data folder: the disk with the volumes and the database;
- `/`, which in Space station's container is an overlay, and an overlay reports the disk below it: the one Docker keeps
  images and containers on. The Docker test compares it with Docker's own folder.

"Free" is what a program that is not root can still write, as `df` says it (`bavail`): some file systems keep a part
for root, and a database in a container is seldom root.

When both folders give the same size and the same free space they are on one disk, and are shown and told as one
(`both`). Something can write between the two reads, so a difference of up to 64 MB still counts as the same
(`SAME_DISK_SLACK`). A disk that cannot be read is left out, and what was told of it stays.

### Nearly full

`isNearlyFull` has two limits, or a disk that moves around one would be told at every turn:

| Constant                 | Value      | Meaning                                                                     |
| ------------------------ | ---------- | --------------------------------------------------------------------------- |
| `LOW_BYTES`, `LOW_SHARE` | 10 GB, 0.1 | nearly full with less free than 10 GB or 10% of the disk, whichever is less |
| `ROOM_AGAIN`             | 1.5        | fine again with more free than one and a half times that                    |

So a disk of 100 GB or more warns below 10 GB and is fine again above 15 GB; one of 30 GB below 3 GB, and above 4.5 GB.
The numbers are a first guess.

Between the two limits it depends on what the disk was before, and that is what was **told** last: the sampler asks the
notifier (`told(diskKey(…))`). So the state survives a restart, and the page and the message cannot disagree. The
sampler judges every reading and calls `notify.disksChecked` with all disks. The notifier tells what is news, with the
keys `disk-data` and `disk-docker`. They have no colon, so `prune()` leaves them alone. A server with one disk uses
`disk-data`, and what was told of `disk-docker` is then forgotten.

| Message (`event`) | Severity | Title                        |
| ----------------- | -------- | ---------------------------- |
| `disk.low`        | warning  | "Docker disk nearly full"    |
| `disk.recovered`  | success  | "Docker disk has room again" |

### Samples and minutes

`HostSampler` keeps the rhythm of the services' sampler: a reading every 10 s, the last hour in memory, and one-minute
averages in `host_metrics_1m` for 7 days, removed hourly. A minute is stored once it is over, or at the stop; a restart
within a minute adds to the row that is there. The temperature is the average of the readings that had one, and the
disks are as last read.

A reading that never ends (a data folder on a network mount that is down) ends the samples, not the server: the next
tick waits for it. The values then read "–" after 30 s (`STALE_MS`), and no disk is shown.

When the server's clock is set back, the samples in memory of the time that comes again are dropped, and `system.load`
leaves out stored minutes that are in the future: a line would run backwards otherwise.

### The API

`system.load({ range })` is a query like `metrics.service`, for `1h` (the default), `6h`, `24h` and `7d`:

```ts
{
  points: HostSample[],        // t, cpu, load, mem, memTotal, swap, swapTotal, temp
  current: HostSample | null,  // the newest, null when none came for 30 s
  intervalSeconds,             // 10 for the last hour, else the seconds a point covers: 60, 240 or 1680
  disks: { holds: 'data' | 'docker' | 'both', size, free, nearlyFull }[],
  linux,                       // false: a developer's computer, not the server
}
```

It only reads, so it is not audited, and it does not ask Docker. The page asks every 10 s: nothing sends a bus change
for a sample.

### The web app

`useServerLoad` is the page's one query and its range, for the section, the alerts and the bars. It is a request of its
own (`UNBATCHED`), so the numbers show while the rest of the page waits for a Docker that does not answer. It keeps the
disks of the newest answer, so a range that fails to load takes no warning off the page.

The Metrics tab and the Server section are made of the same parts: `Stat`, `RangeToggle` and `ChartCard`
(`metric-charts.tsx`), and `ValueChart`, a chart of one value (`value-chart.tsx`). The page loads that one as a chunk of
its own (`lazyPart`), so the numbers and the disks do not wait for the code of the charts. `withGaps` breaks the lines
where Space station was not running.

The alert does not say how much is free, only that the disk is nearly full and what helps: a screen reader reads an
alert again whenever its text changes, which would be every 10 s. The bar has the numbers.

The alert's link goes to `/system#clean-up` (`CLEAN_UP_SECTION_ID`), which scrolls to the section and focuses its
heading (`useSectionLink`).

## Rules to keep

1. **Read in this process, and only cheap files.** It runs every 10 s for as long as the server does.
2. **Never read a sensor that is not the CPU's.** It can wake a disk.
3. **The state told last decides between the two limits.** Do not keep a second memory of it.
4. **Unknown is not fine.** A disk that cannot be read is left out: no "has room again".
5. **Tests, e2e and the smoke start pass `hostReader: fixedHostReader()`**, as they pass `updateSchedule: false`.
   Otherwise a developer's full disk makes a notification that a test did not expect.
6. **The keys, the message events and the names of the disks are an interface**, as
   [notifications.md](notifications.md#rules-to-keep) says.

**Another disk** (a NAS that services mount, say) needs an id in `DiskReading`, a name in `DiskHolds`, its columns in a
new migration, a key without a colon in `diskKey`, and an advice text. In Space station's container only `/`, the data
folder and the Docker socket are there: any other disk has to be read some other way.

## Tests

| File                                                   | What it covers                                                                                                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/test/unit/host-metrics.test.ts`           | the parsers on `/proc` and `/sys` text; the readers; both limits; one disk or two; the sampler and its minutes with a fake clock; what is told; `system.load` |
| `notify-messages`, `notify-notifier`                   | the texts, and that each is told once                                                                                                                         |
| `migration-012.test.ts`                                | the channels that exist are told of the new event                                                                                                             |
| `apps/server/test/docker/server-metrics.test.ts`       | that a container sees the server's memory, CPUs and disk, on a real Docker                                                                                    |
| `e2e/server-metrics.spec.ts`, project `server-metrics` | the section, its charts and ranges, the alert and its links, the notification, one disk, no sensor                                                            |

The e2e panel reads fixed numbers. A spec writes others to `HOST_FILE` (`e2e/fixtures.ts`), and removes it after.

```bash
npx vitest run --project unit host-metrics notify migration
```

```bash
npx vitest run --project docker apps/server/test/docker/server-metrics.test.ts
```

```bash
npm run build && npx playwright test --project server-metrics
```

What is stored, on a server (times in UTC):

```bash
docker exec space-station node -e "const {DatabaseSync}=require('node:sqlite');console.table(new DatabaseSync('/data/space-station.db',{readOnly:true}).prepare(\"SELECT datetime(minute*60,'unixepoch') AS at, * FROM host_metrics_1m ORDER BY minute DESC LIMIT 10\").all())"
```

## How it was built

A coding agent built it on 26 December 2026 from a written brief of the owner's. The brief fixed what to show and what
to leave out, how to read the server, the limits, the table, the notification's keys and the tests. Its first step was
to confirm on a Linux Docker host that a container sees the server's own numbers.

| Decision                                          | Why                                                                                                                                       |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| what was told last is the memory of "nearly full" | it is stored already, so a restart between the two limits neither repeats the message nor calls the disk fine                             |
| one disk is told as `disk-data`                   | the brief has two keys; the data folder is always there, also in development                                                              |
| 64 MB of slack when the two folders are compared  | the brief said "the same free space", but the reads are two moments: a pull in between would split one disk in two and tell twice         |
| free space as `df` gives it, without root's part  | a service that is not root is out of space at that point                                                                                  |
| axes up to 100% and to all the memory             | the question is how loaded the server is; an axis that ends at the highest point makes an idle server look busy                           |
| the disks' free space is stored and not charted   | the brief asks for it in the table, and leaves a forecast for later                                                                       |
| the parts of the charts are in files of their own | the Metrics tab had them inside its own; the chart itself is apart from the rest, as the System page loads its code (Recharts) on its own |

### What the review found

Five agents that did not write it read the change from an angle each (server, notifications, web, tests, docs), and five
more tried to refute what they found; none of it was. Worth knowing before you change this code:

- **The clock.** After it was set back, the first sample in memory was the newest in time, and the chart ran backwards.
- **An alert is a live region.** With the free space in it, a disk that fills would have been read out every 10 s.
- **The warning hung on the range.** The disks come with the charts' query, so a range that failed took the alert away.
- **Tests that could not fail.** 22 small changes to the code went unnoticed, among them root's part counted as free, and
  the Mac's reader used on a server. The tests notice each of them now.

## Limits

- Confirmed on Docker Desktop's virtual machine (Engine 29.10), a Linux host with one disk and no sensor. The parsers
  of the sensors were written from the kernel's documentation and are tested on text in its format, not on a real Intel
  or AMD server or a Raspberry Pi.
- A virtual machine that passes on a made-up sensor is believed.
- With ZFS, memory reads higher than it is, as `MemAvailable` leaves out ZFS's own cache. Two datasets of one pool show
  as two disks: their sizes differ though they share the free space. And the warning can come very late: ZFS gives as a
  disk's size what that one dataset holds plus the pool's free space, so the 10% shrinks as the pool fills. A dataset
  that holds 5 GB is nearly full only below about 0.5 GB, however large the pool is.
- A fresh Docker Engine 29 keeps images and containers in `/var/lib/containerd`, and its own volumes in its data folder
  (`/var/lib/docker`). When the two are on different disks, `/` is the first one's, and the other is not looked at.
- `/` stands for Docker's disk only in a container. Started on a Linux server directly, as in development, it is the
  server's root disk, which Docker's folder may not be on. With a Docker on another machine (`DOCKER_HOST`), all
  numbers are those of the machine Space station runs on.
- A volume whose folder is a mount of its own (a disk mounted at `volumes/<name>`) is on a disk nothing here looks at.
- Not built, by choice of the brief: GPU usage, the disks of host folders that services mount (a NAS, a media disk), a
  forecast of when a disk fills, CPU per core, network and disk traffic, and warnings for CPU, memory or temperature.
