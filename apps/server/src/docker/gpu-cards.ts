/**
 * The graphics cards of the server, for the GPUs setting of a service (`hostGpus` in docker/host.ts): Docker names only
 * GPUs that a CDI file describes, so the cards are looked up on the server itself. Space station may run in a
 * container, so a folder helper (docker/folder-helper.ts: busybox, no network, no capabilities, a read-only root,
 * removed when done) looks: every container sees the server's PCI devices in /sys, and the helper gets /dev, read-only,
 * to tell which group owns a card's device file. It opens no device, which Docker would not let it.
 *
 * Only PCI cards of NVIDIA, AMD and Intel are found. A GPU that is no PCI card (NVIDIA Jetson, a Raspberry Pi, WSL)
 * and a virtual machine's display are not, so "no card" is never a reason to refuse anything.
 *
 * A lookup starts a container, so its answer is kept for GPU_CARDS_TTL_MS per connection: a card does not come or go
 * while the server runs, and a reboot makes a new connection. A driver loaded meanwhile shows within that time.
 */
import type { GpuCard, GpuVendor } from '@space-station/shared'
import type { App } from '#/app.ts'
import { HELPER_FOLDER, runFolderHelper } from './folder-helper.ts'

/** How long the cards found are kept. */
export const GPU_CARDS_TTL_MS = 5 * 60_000
/** How long a lookup that failed is kept: a Docker that cannot mount /dev is not asked with every page. */
export const GPU_CARDS_RETRY_MS = 30_000
/**
 * How long callers wait for a lookup, from its start: a review must not hang on the helper's image being pulled. The
 * lookup itself goes on.
 */
export const GPU_CARDS_WAIT_MS = 6_000
/** A lookup that takes longer than this hangs (a registry that never answers): the next caller starts another. */
export const GPU_CARDS_DEADLINE_MS = 2 * 60_000

const VENDORS: Record<string, GpuVendor> = { '0x10de': 'nvidia', '0x1002': 'amd', '0x8086': 'intel' }

/**
 * ATI's ES1000 (RN50): the display chip built into many older servers, which can show a console and nothing else, but
 * looks like any AMD card.
 */
const DISPLAY_CHIPS = new Set(['0x515e', '0x5969'])

/**
 * One line per PCI device that shows graphics or computes: its address, class, vendor, device id, driver, render node
 * and that node's group; one for /dev/kfd, which AMD's ROCm needs too; and how many render nodes /dev/dri has, other
 * devices' included (a virtual machine's display has one). The class alone does not tell: a GPU can have another one,
 * but then it has a render node, which nothing else has.
 *
 * A render node counts only when /dev has it: Docker in an LXC container sees every card of the machine in /sys, and
 * refuses a device file that is not there. A virtual function (`physfn`), which a server shares its GPU with virtual
 * machines by, is no other card unless its render node is here. The extra nodes of a partitioned AMD Instinct card
 * (`amdgpu_xcp`) are that card's. NVIDIA's driver tells each card's model and UUID in /proc, which containers see too.
 * `sys`, `dev` and `proc` are other folders in the tests.
 */
export function cardsScript(sys = '/sys', dev = HELPER_FOLDER, proc = '/proc'): string {
  return `for d in ${sys}/bus/pci/devices/*; do
  [ -r "$d/class" ] && [ -r "$d/vendor" ] || continue
  read -r class < "$d/class"
  read -r vendor < "$d/vendor"
  node=
  for r in "$d"/drm/renderD*; do
    [ -e "${dev}/dri/\${r##*/}" ] && node=\${r##*/} && break
  done
  if [ -z "$node" ]; then
    case $class in 0x03*|0x12*) ;; *) continue ;; esac
    [ ! -L "$d/physfn" ] || continue
  fi
  device=
  [ -r "$d/device" ] && read -r device < "$d/device"
  driver=$(readlink "$d/driver")
  gid=
  [ -n "$node" ] && gid=$(stat -c %g "${dev}/dri/$node" 2>/dev/null)
  info="${proc}/driver/nvidia/gpus/\${d##*/}/information"
  uuid=
  model=
  if [ -r "$info" ]; then
    uuid=$(sed -n 's/^GPU UUID:[[:space:]]*//p' "$info")
    model=$(sed -n 's/^Model:[[:space:]]*//p' "$info")
  fi
  echo "card at=\${d##*/} class=$class vendor=$vendor device=$device driver=\${driver##*/} node=$node gid=$gid uuid=$uuid model=$model"
done
[ -e "${dev}/kfd" ] && echo "kfd gid=$(stat -c %g "${dev}/kfd" 2>/dev/null)"
n=0
for r in ${sys}/class/drm/renderD*; do
  case $(readlink "$r") in *amdgpu_xcp*) continue ;; esac
  [ -e "${dev}/dri/\${r##*/}" ] && n=$((n + 1))
done
echo "nodes count=$n"
exit 0`
}

/** A group a container can join for the card: not root's, which every card's user in question has or cannot use. */
function groupOf(gid: string | undefined): number[] {
  const n = Number(gid)
  // 65534: a group outside the range of Docker's user namespace, which a container cannot join
  return gid && Number.isInteger(n) && n > 0 && n !== 65534 ? [n] : []
}

/** The cards in what cardsScript printed, in PCI order, which is mostly how NVIDIA numbers them too. */
export function parseCards(out: string): GpuCard[] {
  const rows = out.split('\n').map((line) => {
    // the model comes last, as it has spaces
    const [head = '', model = ''] = line.trim().split(/\smodel=/, 2)
    const [kind, ...pairs] = head.split(/\s+/)
    return { kind, model, ...Object.fromEntries(pairs.map((p) => p.split('=', 2))) } as Record<string, string>
  })
  const kfd = rows.find((r) => r.kind === 'kfd')
  const only = rows.find((r) => r.kind === 'nodes')?.count === '1'
  const slot = (r: Record<string, string>) => `${r.vendor} ${r.at?.replace(/\.\d+$/, '')}`
  /** The function of each slot that stands for its card: one with a driver, else the first. */
  const main = new Map<string, Record<string, string>>()
  for (const r of rows)
    if (r.kind === 'card' && (!main.has(slot(r)) || (r.driver && !main.get(slot(r))?.driver)))
      main.set(slot(r), r)
  return rows.flatMap((r) => {
    const vendor = VENDORS[r.vendor ?? '']
    if (r.kind !== 'card' || !vendor || (vendor === 'amd' && DISPLAY_CHIPS.has(r.device ?? ''))) return []
    const node = /^renderD\d+$/.test(r.node ?? '') ? `/dev/dri/${r.node}` : null
    // an older Intel or AMD card is there twice, for a second screen: no driver takes the second one
    if (!r.driver && !node && main.get(slot(r)) !== r) return []
    // class 0x12, processing accelerators: AMD's Instinct cards, but without a render node Intel's NPUs, no GPUs
    if (!node && r.class?.startsWith('0x12') && vendor !== 'amd') return []
    // the file is amdgpu's: a card on the older radeon driver has no part in it
    const compute = vendor === 'amd' && r.driver === 'amdgpu' && node && kfd ? kfd : null
    return [
      {
        vendor,
        driver: r.driver || null,
        node,
        only: only && node !== null,
        kfd: compute !== null,
        groups: [...new Set([...(node ? groupOf(r.gid) : []), ...(compute ? groupOf(compute.gid) : [])])],
        model: r.model?.trim().slice(0, 100) || null,
        // question marks until the driver has started the card
        uuid: /^GPU-[0-9a-f-]+$/i.test(r.uuid ?? '') ? (r.uuid ?? null) : null,
      },
    ]
  })
}

interface Lookup {
  /** When it started, and once it is done, when it ended. */
  at: number
  answer: Promise<GpuCard[] | null>
  /** The answer once it is there; null before, and when the lookup failed. */
  cards: GpuCard[] | null
  done: boolean
}

/** Per connection (a reconnect looks again). */
const lookups = new WeakMap<object, Lookup>()

/**
 * The server's graphics cards; empty when it has none Space station knows. Null while that is not known: Docker is
 * not connected, it cannot mount /dev, or the lookup takes longer than GPU_CARDS_WAIT_MS (the next call may have it).
 * `run` is the helper (the unit tests pass a fake one).
 */
export async function gpuCards(
  app: App,
  run: typeof runFolderHelper = runFolderHelper,
): Promise<GpuCard[] | null> {
  const conn = app.docker.conn
  if (!conn) return null
  const now = Date.now()
  let lookup = lookups.get(conn)
  const kept = lookup?.done ? (lookup.cards ? GPU_CARDS_TTL_MS : GPU_CARDS_RETRY_MS) : GPU_CARDS_DEADLINE_MS
  if (!lookup || now - lookup.at >= kept) {
    const next: Lookup = { at: now, answer: Promise.resolve(null), cards: null, done: false }
    next.answer = (async () => {
      try {
        const r = await run(conn.docker, app.instanceId, {
          hostPath: '/dev',
          readOnly: true,
          noSelinux: true,
          script: cardsScript(),
        })
        if (r.code !== 0) throw new Error(r.stderr.trim() || `exit code ${r.code}`)
        next.cards = parseCards(r.stdout)
      } catch (err) {
        app.log?.debug({ err }, 'could not look for graphics cards')
      }
      next.at = Date.now()
      next.done = true
      return next.cards
    })()
    lookups.set(conn, next)
    lookup = next
  }
  if (lookup.done) return lookup.cards
  const left = lookup.at + GPU_CARDS_WAIT_MS - now
  if (left <= 0) return null
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), left)
  })
  try {
    return await Promise.race([lookup.answer, late])
  } finally {
    clearTimeout(timer)
  }
}

/** The cards the last lookup found, without looking: for the words of an error that is already there. */
export function knownGpuCards(app: App): GpuCard[] | null {
  const conn = app.docker.conn
  return conn ? (lookups.get(conn)?.cards ?? null) : null
}
