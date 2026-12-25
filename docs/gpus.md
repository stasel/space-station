# GPUs

How a service gets a graphics card in Space station, and how and why it was built this way. This page is for people and
agents who change the feature. To set up a server's card, read [server-setup.md](server-setup.md#gpus).

**Status:** shipped in `7bfedef` (2026-12-22). It has only been tested with made-up cards, never on a server that has
one: see [Check it on a real card](#check-it-on-a-real-card).

## In short

- The **GPUs** drop-down on a service's Advanced tab lists the server's Intel and AMD cards, and the GPUs Docker can
  give: all, a number, or chosen ones. NVIDIA cards are listed by model under **Choose GPUs…**.
- There are two ways to give a container a GPU, and the drop-down has both:

| Chosen                                     | Stored in the spec                         | Sent to Docker                                |
| ------------------------------------------ | ------------------------------------------ | --------------------------------------------- |
| **Intel GPU**, **AMD GPU**                 | `advanced.devices` and `advanced.groupAdd` | `HostConfig.Devices` and `GroupAdd`           |
| **All GPUs**, **2 GPUs**, **Choose GPUs…** | `advanced.gpus`                            | `HostConfig.DeviceRequests`, as `--gpus` does |
| **None**                                   | `advanced.gpus` is `{ type: 'off' }`       | nothing                                       |

- Intel and AMD cards work as plain device files, with the driver Linux has. NVIDIA cards need NVIDIA's driver and the
  NVIDIA Container Toolkit, which hands them out through Docker's device requests.
- Space station finds cards and sets up services. It never installs a driver or a toolkit.
- Not finding a card is never a reason to refuse something. For the GPUs Docker gives, the review warns, and only the
  start of the container can tell. A card given as a device is not checked at all.

## How it works

```
Advanced tab ── system.gpus ──▶ hostGpus()
                                  ├─ docker info: runtimes and CDI devices      kept for 30 seconds
                                  └─ gpuCards(): a helper container that reads  kept for 5 minutes
                                     /sys, /proc and the server's /dev
choose
  ├─ an Intel or AMD card ──▶ devices + groupAdd ──▶ review ──▶ deploy ──▶ HostConfig.Devices, GroupAdd
  │
  └─ GPUs Docker gives ─────▶ gpus ──▶ review: gpuWarnings ──▶ deploy ──▶ HostConfig.DeviceRequests
                                                                 └─ at the start, Docker has no such GPU:
                                                                    its error + gpuHint
```

### The setting

`gpusSchema` in `packages/shared/src/spec.ts` is one of:

```ts
{ type: 'off' }                                   // the default
{ type: 'all' }
{ type: 'count', count: 2 }                       // 1 to 64
{ type: 'ids', ids: ['GPU-fef8089b-…', '0'] }     // 1 to 32, none twice
```

It is part of the spec's JSON in the database: the applied settings (`services.spec`), the staged ones
(`services.draft`) and each deployment's snapshot (`deployments.spec`), which a rollback reads. A spec stored before the
setting parses as `off`, so there was no migration. No container was recreated for it either: the container's
fingerprint is not stored, a deploy computes it for the old and the new spec, and both have the default.

An id is one of two kinds (`isGpuId` in `packages/shared/src/gpus.ts`):

- a GPU of the driver Docker picks: a number (`0`), a UUID (`GPU-…`) or a part of a GPU (`MIG-…`, `0:1`);
- a CDI name, `vendor/class=name`: `nvidia.com/gpu=0`. CDI (Container Device Interface) is a standard for files on the
  server that describe devices for containers.

The pattern is strict on purpose: NVIDIA's runtime reads words such as `all` and `none` in place of an id as something
else.

### Finding the cards

Docker does not say which GPUs its drivers can give: `docker info` lists only CDI devices. So Space station looks for
the cards itself. `gpuCards()` in `apps/server/src/docker/gpu-cards.ts` runs a shell script (`cardsScript`) in a
throwaway busybox container (`runFolderHelper`), and `parseCards` reads what it printed. The helper has no network, no
capabilities and a read-only root. Every container sees the server's PCI devices in its own `/sys`, and the files of
NVIDIA's driver in `/proc`, so only the server's `/dev` is mounted, read-only. The script looks at which files are there
and who owns them, and opens no device.

| Read from                                        | Gives                                                                       |
| ------------------------------------------------ | --------------------------------------------------------------------------- |
| `/sys/bus/pci/devices/*`                         | vendor, class, device id, driver, and the card's render node (`renderD128`) |
| `/dev/dri/renderD*`, `/dev/kfd`                  | whether the file is really there, and the number of the group that owns it  |
| `/sys/class/drm/renderD*`                        | how many devices have a render node in `/dev/dri`, for `only`               |
| `/proc/driver/nvidia/gpus/<address>/information` | an NVIDIA card's model and UUID                                             |

A device of one of the three vendors counts as a card when its PCI class says display (`0x03`), when it is an AMD
accelerator (`0x12`), or when it has a render node, whatever its class. Then:

- **A render node counts only when `/dev` has it.** Docker in an LXC container sees every card of the machine in `/sys`,
  also those the container was not given. Such a card stays in the list without a `node`: the drop-down shows an Intel
  or AMD one greyed out and offers an NVIDIA one as usual.
- **Virtual functions** (`physfn`), which share one card with virtual machines, are left out unless their own render
  node is there.
- **The second function of an older Intel or AMD card**, which no driver takes, is left out: it is the same card. The
  function with a driver stands for the card, or the first one when Linux has no driver for the card at all.
- **Intel's NPUs** have class `0x12` and no render node, so they are left out.
- **ATI's ES1000**, the display chip of many older servers, looks like any AMD card but only shows a console, so it is
  left out (`DISPLAY_CHIPS`).
- **Groups 0 and 65534** are not given. Root's group is no use here, and 65534 stands for a group outside the range of
  Docker's user namespace, which a container cannot join.

The answer is a list of `GpuCard`:

```json
{
  "vendor": "amd",
  "driver": "amdgpu",
  "node": "/dev/dri/renderD128",
  "only": true,
  "kfd": true,
  "groups": [993],
  "model": null,
  "uuid": null
}
```

- `node`: its render node, the device file apps use. `null` when there is none in `/dev`.
- `only`: `/dev/dri` has no other device's render node, so the whole folder gives this card and nothing else. The extra
  nodes of a partitioned AMD Instinct card (`amdgpu_xcp`) are that card's own and are not counted.
- `kfd`: the card also gets `/dev/kfd`, which AMD's ROCm needs. Only for the `amdgpu` driver, whose file it is.
- `model` and `uuid`: only for a card NVIDIA's driver runs, and the UUID only once the driver has started the card.

**`null` and `[]` mean different things.** `cards: null` is "could not look, or not yet"; `[]` is "looked and found
none". The texts differ, and the page asks again only for `null`.

A lookup starts a container, so it is shared and kept per Docker connection:

| What                                       | How long   | Constant                |
| ------------------------------------------ | ---------- | ----------------------- |
| cards found (also none) are kept           | 5 minutes  | `GPU_CARDS_TTL_MS`      |
| a failed lookup is kept                    | 30 seconds | `GPU_CARDS_RETRY_MS`    |
| a caller waits, from the lookup's start    | 6 seconds  | `GPU_CARDS_WAIT_MS`     |
| a lookup that hangs is started again after | 2 minutes  | `GPU_CARDS_DEADLINE_MS` |

The first lookup on a new server may have to pull busybox, which can take longer than 6 seconds. The caller then gets
`null`, the lookup goes on, and the page asks every 5 seconds for about a minute.

`hostGpus()` in `docker/host.ts` puts the cards next to what `docker info` says: the runtimes, and the CDI devices
Docker found (`null` before API 1.50, which cannot list them). That answer is kept for 30 seconds
(`HOST_RESOURCES_TTL_MS`). The API call is `system.gpus`, for the signed-in admin. It is not audited, as it only reads.
The review and the rollback preview call `hostGpus()` too, but only for a service whose `gpus` is not `off`.

**After setting up the toolkit**, the warning goes within 30 seconds of `docker info` showing NVIDIA's runtime or CDI
file, once the page asks again: go back to the browser window or reopen the tab. Toolkit 1.18 and newer write the CDI
file as they are installed, so the warning can go before Docker is restarted. Until that restart, a deploy still fails,
with `AMD CDI spec not found`. After installing a driver, the cards can take their 5 minutes.

### The drop-down

`apps/web/src/lib/gpus.ts` decides what is offered and what a choice sets. It is pure and has the unit tests.
`features/gpu-field.tsx` only draws it.

**Intel and AMD: the card is not stored.** Choosing it writes the Devices and Supplementary groups fields
(`chooseGpus`), and the drop-down reads the card back from those two fields (`gpuChoiceOf`):

- Devices gets `/dev/dri` when the card is the `only` one there, else the card's own file, such as
  `/dev/dri/renderD129`. An app takes the first card it finds in the folder, which may be the wrong one. A card with
  `kfd` also gets `/dev/kfd`.
- Supplementary groups gets the numbers of the groups that own those files, for images that do not run as root.

What the drop-down then shows:

| In the settings                                                                   | Shown                 |
| --------------------------------------------------------------------------------- | --------------------- |
| `gpus` is set                                                                     | that choice           |
| no `/dev/dri` line under Devices                                                  | **None**              |
| only this card's `/dev/dri` line, with its groups, and `/dev/kfd` if it has `kfd` | the card              |
| any other `/dev/dri` line                                                         | **Set under Devices** |

**Set under Devices** (`BY_HAND`) has many causes: a group that is missing or given by name (`render`), `/dev/dri/card0`
next to the render node, `/dev/dri` on a server with two cards, a file whose number changed, or cards that are not known
(yet). Choosing the card repairs all but the last: it adds the group and `/dev/kfd`, and puts `/dev/dri` or its own
file, as above, in place of lines that are not only this card's.

What a change of choice does to the two fields:

- Another choice takes the card out again: every `/dev/dri` line, typed ones too, and `/dev/kfd` with them. Its groups
  stay when the service has other devices, which may need them.
- A change from one of Docker's choices to another leaves both fields alone. A service can have an Intel card under
  Devices next to NVIDIA GPUs.
- Going back to an earlier choice brings back the text it had (`GpuMemory`), until the user edits the fields.

**GPUs Docker gives:**

- **All GPUs** and the numbers. The numbers go up to how many GPUs Docker can give, as far as known (`gpuCount`): the
  NVIDIA cards found, or the numbered CDI devices, else 4. A higher number that is set already stays.
- **Choose GPUs…** shows the chosen GPUs and an **Add GPU** button, which opens a list: the NVIDIA cards that NVIDIA's
  driver runs, by model and stored by UUID, then the other GPUs Docker names as CDI devices. When the UUID of any card
  is not known, the list has numbers instead. Any other id can be typed. The section cannot be staged while none is
  chosen.
- When all the cards found are Intel's or AMD's and Docker shows no sign of a GPU of its own, these choices are left
  out, as they could only fail. One that is set already stays, and so does **Choose GPUs…** when Docker lists another
  vendor's GPU as a CDI device.

**Cards that can't be used.** An Intel or AMD card is shown greyed out with the reason (`cardProblem`): kept for a
virtual machine, missing from `/dev/dri`, or no driver. An NVIDIA card that NVIDIA's driver does not run is not listed:
only the warning tells about it, once the service asks for GPUs.

### The review and the deploy

1. **Review.** `gpuWarnings` has two warnings:
   - For all, a number, or ids that are no CDI names: Docker shows no sign of a GPU. A sign is a runtime or a CDI device
     of NVIDIA or AMD (`offersGpus`). It says what the server lacks for the card it has (`noGpuReason`).
   - For CDI names: the ones Docker does not list, when it can list them.

   The Advanced tab and the rollback preview show the same text. For an NVIDIA card that only lacks the toolkit, the tab
   also shows the commands (`toolkitCommands`). Nothing checks whether the server has the number, the UUID or the count
   asked for.

2. **Strategy.** A change of GPUs needs a new container. And in every deploy that makes a new container, also for a new
   image or variable, the old one stops first when the new or the old settings have GPUs or devices (`holdsDevices` in
   `diff.ts`). Two containers would share the GPU's memory, and the new one might not start for want of it. So a service
   with a GPU has a short downtime at each of those deploys, and there is no setting for it.

3. **Create.** `gpuDeviceRequests` in `engine/spec-to-container.ts` makes the requests:

   | Setting        | `DeviceRequests`                                                      |
   | -------------- | --------------------------------------------------------------------- |
   | all            | `{ Driver: '', Count: -1, Capabilities: [['gpu']] }`                  |
   | a number       | `{ Driver: '', Count: 2, Capabilities: [['gpu']] }`                   |
   | numbers, UUIDs | `{ Driver: '', Count: 0, DeviceIDs: ['0'], Capabilities: [['gpu']] }` |
   | CDI names      | `{ Driver: 'cdi', DeviceIDs: ['nvidia.com/gpu=0'] }`                  |

   CDI names go in a request of their own, because the `cdi` driver takes only names and refuses a count or options.

4. **Start.** Docker looks for the GPU only now, and again at every later start. When it has none, the deploy fails at
   this step, and the old container is started again if it ran before. Start and Restart of a service can fail the same
   way. `gpuHint` in `docker/host.ts` adds what to fix to Docker's message. It knows these:

   | Docker's message                       | Docker version                      | Means                                                                                                                   |
   | -------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
   | `could not select device driver ""`    | up to 29.2, later only with CDI off | the toolkit is missing, or Docker was not restarted after it was installed                                              |
   | `failed to discover GPU vendor`        | from 29.3                           | the same: Docker then tries AMD's driver, which finds no GPU in the CDI files                                           |
   | `AMD CDI spec not found`               | from 29.3                           | Docker did not find the toolkit when it started, but the toolkit's CDI file is there: restart Docker, or use a CDI name |
   | `could not select device driver "cdi"` | any                                 | CDI is turned off in Docker                                                                                             |
   | `no CDI device driver registered`      | from 29.2                           | the toolkit is there, but CDI is turned off in Docker                                                                   |
   | `CDI device injection failed`          | any                                 | no CDI device of that name                                                                                              |

   Docker looks for the toolkit's programs only when Docker itself starts. The order of the checks in `gpuHint` matters:
   `no CDI device driver registered` also contains `could not select device driver ""`.

**Drift detection** does not compare GPUs. Docker cannot change them on a container that exists, so they differ only in
a container that was replaced, which the other checks see.

### Import and export

The Compose export writes `deploy.resources.reservations.devices`. The imports read:

- Compose's `gpus:` and `deploy.resources.reservations.devices`, and `docker run --gpus` in all its forms;
- CDI names under `devices:` or `--device`;
- the older `runtime: nvidia` or `--runtime nvidia`, but only when nothing else in the service asks for GPUs. The GPUs
  are the ones `NVIDIA_VISIBLE_DEVICES` names. Not set, it is all GPUs; unreadable, all GPUs with a warning; empty,
  `none` or `void`, none.

A service has one GPU setting (`gpusFromRequests` in `import/common.ts`): all wins over ids, ids over a number, and of
several numbers the highest is kept. Ids, drivers, options and capabilities that are left out get a note. A number that
something else replaces does not always.

## Where the code is

| What                                                   | Where                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------- |
| the setting                                            | `packages/shared/src/spec.ts` (`gpusSchema`)                      |
| id rules, card types, warnings and their words         | `packages/shared/src/gpus.ts`                                     |
| the review's label, the start-first rule, ids as a set | `packages/shared/src/diff.ts` (`holdsDevices`, `advancedOf`)      |
| finding the cards                                      | `apps/server/src/docker/gpu-cards.ts`, `folder-helper.ts`         |
| what Docker says, the hint on a failed deploy          | `apps/server/src/docker/host.ts` (`hostGpus`, `gpuHint`)          |
| the API call                                           | `apps/server/src/trpc/routers/system.ts` (`system.gpus`)          |
| the review and the rollback preview                    | `apps/server/src/engine/apply.ts`                                 |
| the container's options                                | `apps/server/src/engine/spec-to-container.ts`                     |
| where Docker's error gets the hint                     | `apps/server/src/engine/engine.ts` (`withDockerHint`)             |
| the Compose export                                     | `apps/server/src/engine/compose.ts`                               |
| the imports                                            | `apps/server/src/import/common.ts`, `compose.ts`, `docker-run.ts` |
| what the drop-down offers and sets                     | `apps/web/src/lib/gpus.ts`                                        |
| the drop-down, the list, the toolkit's commands        | `apps/web/src/features/gpu-field.tsx`                             |
| the field's state, and no staging with none chosen     | `apps/web/src/features/service-settings.tsx` (`AdvancedSection`)  |

## How it was built

It was built in two rounds, and shipped in one commit:

1. **The setting.** The brief was `docker run --gpus` as a setting like any other: staged, reviewed, deployed, exported
   and imported. Intel and AMD cards were left to Devices, typed by hand. The owner read the plan and asked for
   drop-down lists, so before any code was written, the text field for ids became a second list to pick from.
2. **Detection.** The owner then asked what happens with an NVIDIA, Intel or AMD card. The lookup was added, the
   drop-down got the cards by name, and the warnings got words for the card the server has.

Without a GPU to try things on, the behaviour of Docker, Linux and NVIDIA's toolkit was read in their documentation and
source code, not assumed. One set of agents answered a list of questions with a source for each, and a second set tried
to prove the answers wrong. Separate agents then reviewed the whole change.

### Decisions

| Decision                                                            | Why                                                                                                                                                                                                                            |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An Intel or AMD card is stored as devices and groups, not as a card | Nothing is hidden from the user, a service set up by hand or by an import reads as having the card, and it works without a toolkit. The price: the drop-down has to work the card out from the text.                           |
| A helper container looks for the cards                              | Space station may run in a container itself, without the server's `/dev`.                                                                                                                                                      |
| Files are looked up, devices are never opened                       | It needs no capability and no device access, so the helper keeps every other limit.                                                                                                                                            |
| The helper runs with SELinux's `label=disable`, only when read-only | Older policies for containers hide `/dev/dri` (container-selinux before 2.222) and `/dev/kfd` (before 2.239). A working card would show as missing from `/dev/dri`, or come without `/dev/kfd`, and nothing would say why.     |
| No GPU is a warning, not an error                                   | Docker finds NVIDIA's toolkit by its programs, not by the listed runtime, so `--gpus` can work where nothing shows it.                                                                                                         |
| Only NVIDIA's and AMD's CDI devices count as a sign                 | Docker Desktop lists `docker.com/gpu=webgpu`, and `--gpus all` fails there.                                                                                                                                                    |
| NVIDIA cards are stored by UUID                                     | NVIDIA does not promise that a GPU keeps its number after a restart of the server.                                                                                                                                             |
| Space station does not install the toolkit                          | It takes root on the server, and restarting Docker stops every container, Space station's too.                                                                                                                                 |
| The export uses the long form, not `gpus:`                          | Compose before 2.30 does not know `gpus:`. The long form has a catch: Compose refuses a `mem_reservation` that the reservation next to it does not repeat, so the export writes a service's memory reservation in both places. |

Considered and left out:

- **`/dev/dri/by-path` names**, which stay a card's own when the `renderD` numbers change. They contain colons, which
  separate the parts of a line in the Devices field.
- **Comparing device numbers in an LXC container**, to tell a file that was passed through from one that only has the
  same name.
- **Finding GPUs that are no PCI cards** (WSL, most NVIDIA Jetson boards, a Raspberry Pi). Each needs its own check, and
  the choices stay open without one.

### What the checks caught

These were real mistakes in the first version. They are worth keeping in mind for a change here:

- An import of `runtime: nvidia` with `NVIDIA_VISIBLE_DEVICES: ${GPU}` gave the service every GPU: the variable had
  already become a reference (`${{shared.GPU}}`), which is no GPU id. `Interpolator.written()` reads its value first.
- The page never asked again after a slow first lookup, so the card did not show while the page stayed open and in
  front.
- A lookup that hung was never started again, and every review of a GPU service waited 6 seconds for it.
- The warning told the user to choose a card that the drop-down showed greyed out. `noGpuReason` now names only a card
  that can be used.
- **None** removed a group the user had typed for another device.
- With CDI turned off, the hint blamed a missing toolkit.
- The Docker test skipped itself when the review's warning was missing, so it could not have caught that.

## Tests

| File                                                                   | Covers                                                                        |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `packages/shared/test/gpus.test.ts`                                    | the setting, id rules, the review's words, the start-first rule, the warnings |
| `apps/server/test/unit/gpu-cards.test.ts`                              | `parseCards`, and how long lookups are kept, waited for and retried           |
| `apps/server/test/unit/gpus.test.ts`                                   | the device requests, the fingerprint, `gpuHint`, both imports                 |
| `apps/server/test/unit/web-gpus.test.ts`                               | what the drop-down offers and what each choice sets                           |
| `apps/server/test/unit/host-resources.test.ts`                         | `hostGpus`                                                                    |
| `apps/server/test/unit/apply-staged.test.ts`, `compose-export.test.ts` | the warning in the review and the rollback preview; the export                |
| `apps/server/test/docker/gpu-cards.test.ts`                            | the script in the real helper, against a made-up `/sys`, `/dev` and `/proc`   |
| `apps/server/test/docker/gpus.test.ts`                                 | a deploy that fails for want of a GPU, and the old container coming back      |
| `e2e/home-parity.spec.ts`                                              | the drop-down in the browser, with a stubbed `system.gpus`                    |

```bash
npx vitest run --project unit gpu host-resources apply-staged compose-export
npx vitest run --project docker apps/server/test/docker/gpus.test.ts apps/server/test/docker/gpu-cards.test.ts
```

To see another server's cards in the browser, stub the answer in an e2e test: `stubQuery(page, 'system.gpus', {
runtimes, cdiDevices, cards })`.

### Check it on a real card

No test runs a container with a GPU. On the first server that has one:

1. Look at what the server has, to compare with the drop-down:

   ```bash
   lspci -nnk | grep -EA3 'VGA|3D|Display|Processing accel'
   ls -ln /dev/dri /dev/kfd
   cat /proc/driver/nvidia/gpus/*/information
   docker info --format '{{json .Runtimes}} {{json .DiscoveredDevices}}'
   ```

2. Open a service's Advanced tab. The card should be in the drop-down, an NVIDIA one by model under **Choose GPUs…**. If
   it is not, see [When a card is not found](#when-a-card-is-not-found).
3. Deploy with the card and use it: `nvidia-smi` in the service's Terminal for NVIDIA, a video that needs converting in
   Jellyfin for Intel or AMD. Try an image that does not run as root too, as that is what the group is for.
4. Update the **Status** line at the top of this page.

### When a card is not found

An Intel or AMD card without a usable device file is still listed, greyed out. For a card that is not listed at all,
look at the answer of `system.gpus` in the browser's network panel:

- **`cards: null`**: the lookup failed or is not done. Set `SPACE_STATION_LOG_LEVEL=debug` and look for "could not look
  for graphics cards" in Space station's log.
- **An NVIDIA card whose `driver` is not `nvidia`**: NVIDIA's driver does not run it.
- **A list without the card**: one of the rules under [Finding the cards](#finding-the-cards) left it out, or the
  machine Docker runs on does not have it (a virtual machine that was not given the card).

To see what the script finds, print it here and run it on the server. It only reads:

```bash
node -e "import('./apps/server/src/docker/gpu-cards.ts').then((m) => console.log(m.cardsScript('/sys', '/dev')))" > cards.sh
```

Without a line for the card, `cardsScript` skipped it. With one, `parseCards` did.

## Known limits

- **Services can share a GPU, and nothing warns about it.** Docker reserves nothing, and a number is always the first
  GPUs: two services with **1 GPU** both get GPU 0. To give each its own, use **Choose GPUs…**.
- **Not found:** NVIDIA Jetson boards up to Orin, a Raspberry Pi's graphics and GPUs under WSL. A Jetson Thor may be
  found as an ordinary NVIDIA card, but NVIDIA's runtime hook refuses `--gpus` there. Docker 29.2 and newer tries CDI
  before that hook, so it may work; nobody has checked. Until then, leave GPUs at None on every Jetson
  ([server-setup.md](server-setup.md#nvidia)).
- **Device files can change.** Linux can give Intel and AMD cards other `renderD` numbers after a restart or a change of
  cards, and an upgrade can change a group's number. A service keeps what it was given. When the file is gone, the
  deploy fails with Docker's own message and no hint.
- **LXC:** a render node that is there but belongs to another card is not noticed.
- **NVIDIA's extra capabilities** (video, graphics, display) have no setting: they go in the variable
  `NVIDIA_DRIVER_CAPABILITIES`. An import says so.
- **The hint of a failed deploy** uses the cards of the last lookup and does not look again. When there was none, its
  words are general.

## Changing it

- **The shape of the setting**: no SQL migration, but `gpusSchema` must keep reading the old shape, with a transform. An
  applied spec that does not parse makes its service unreadable.
- **A new message from Docker**: add it to `gpuHint`, above any check whose pattern it also matches. Add a line to the
  test "says what to fix for the errors Docker gives about GPUs" in `apps/server/test/unit/gpus.test.ts`. When it is
  what Docker says without any GPU, add it to the pattern in `apps/server/test/docker/gpus.test.ts` too. Then update the
  table above and the messages in server-setup.md.
- **A device wrongly shown as a card, or a card not found**: look at both `cardsScript`, which already drops devices by
  class and virtual functions, and `parseCards`, which decides the rest (a console chip goes in `DISPLAY_CHIPS`). Add
  the device to both `gpu-cards.test.ts` files. The script runs in busybox's `sh`, not bash.
- **A GPU that is no PCI card** (WSL, Jetson): `cardsScript` only goes through `/sys/bus/pci`, so let it print another
  kind of line and read that in `parseCards`. An NVIDIA one needs `driver: 'nvidia'` (`nvidiaReady`), else the warning
  says its driver is missing. An Intel or AMD one needs a file under `/dev/dri`: `cardProblem` and `isCardPath` know no
  other, and WSL has `/dev/dxg`.
- **A new vendor**: `GpuVendor` and `VENDOR_NAMES` in `gpus.ts` (shared), and `VENDORS` in `gpu-cards.ts`. The drop-down
  treats every vendor but NVIDIA as a device. Then check what is written for these three: "an" before the name in
  `noGpuReason`, class `0x12` only for AMD in `parseCards`, and the field's info text. If Docker can give the vendor's
  GPUs too, also `offersGpus` and the drivers `gpusFromRequests` takes.
- **A new form of id**: `GPU_ID_RE` or `CDI_NAME_RE`, and the texts that name the forms (`GPU_ID_HINT`, `noGpuText`). If
  it is another name for a GPU the list already has, also `gpuKey` and `listedGpus`, or the GPU is listed twice. Only
  widen the patterns, as a stored spec must keep loading, but keep `all`, `none` and `void` out: the import relies on
  it.
- **The start-first rule**: `holdsDevices`, which the review, the engine and the rollback preview all use, and the hint
  in `features/staged-changes.tsx`.
- **Words**: `noGpuReason` is worded around in two places, `gpuWarnings` and `gpuHint`, so read both after a change. The
  Docker test and `e2e/home-parity.spec.ts` look for pieces of the text, and `npm test` does not run those.

## Sources

- Docker: [GPU access](https://docs.docker.com/engine/containers/gpu/), and the source of the
  [NVIDIA device driver](https://github.com/moby/moby/blob/docker-v29.2.0/daemon/devices_nvidia_linux.go) and of the
  [paths it hides from containers](https://github.com/moby/moby/blob/master/daemon/pkg/oci/defaults.go)
- NVIDIA: the [Container Toolkit's install guide](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html),
  its [CDI support](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html), and the
  [nvidia-smi manual](https://docs.nvidia.com/deploy/nvidia-smi/index.html) on GPU numbers and UUIDs
- CDI: the [specification](https://github.com/cncf-tags/container-device-interface/blob/main/SPEC.md), for device names
- SELinux: the [container policy](https://github.com/containers/container-selinux/blob/v2.240.0/container.te)
- Jellyfin: [hardware acceleration](https://jellyfin.org/docs/general/post-install/transcoding/hardware-acceleration/amd),
  for the device and group an app needs
