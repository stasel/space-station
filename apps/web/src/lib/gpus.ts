/**
 * What the GPUs field of the Advanced section offers (features/gpu-field.tsx), and what a choice sets. The drop-down
 * has two kinds of GPU:
 * - those Docker gives (`advanced.gpus`): all, a number, or chosen ones from a list of the server's NVIDIA cards, by
 *   model, and of the ones Docker names (as CDI devices, `nvidia.com/gpu=0`), plus a typed id;
 * - an Intel or AMD card found on the server, which a container gets as a device: choosing it fills in Devices and
 *   Supplementary groups, so the settings hold nothing the two fields next to it do not show, and a service that got
 *   the same by hand or by an import reads as having the card.
 * Pure, without imports from the web app: unit tests import it (apps/server/test/unit/web-gpus.test.ts).
 */
import {
  cardProblem,
  describeGpus,
  type GpuCard,
  type Gpus,
  type HostGpus,
  isGpuId,
  nvidiaReady,
  offersGpus,
  VENDOR_NAMES,
} from '@space-station/shared'

const NVIDIA_CDI = 'nvidia.com/gpu='
const AMD_CDI = 'amd.com/gpu='
const DRI = '/dev/dri'
const KFD = '/dev/kfd'
/** How many GPUs the drop-down goes up to when neither Docker nor the server's cards tell. */
export const FALLBACK_GPU_COUNT = 4

/** A GPU under either of its names: `nvidia.com/gpu=0` and `0` are the same one. */
const gpuKey = (id: string) => (id.startsWith(NVIDIA_CDI) ? id.slice(NVIDIA_CDI.length) : id)
const isNumber = (key: string) => /^\d+$/.test(key)

/** The model of a card named by its UUID; "GPU 0" for a numbered one ("AMD GPU 0" for AMD's CDI name); else the id. */
export function gpuLabel(id: string, host: HostGpus | null): string {
  const model = host?.cards?.find((c) => c.uuid === gpuKey(id))?.model
  if (model) return model
  if (id.startsWith(AMD_CDI) && isNumber(id.slice(AMD_CDI.length)))
    return `AMD GPU ${id.slice(AMD_CDI.length)}`
  const key = gpuKey(id)
  return isNumber(key) ? `GPU ${key}` : id
}

/**
 * The GPUs to pick from: the server's NVIDIA cards by UUID, which stays a card's own when the numbers change, then
 * what else Docker names, by full name: the numbered ones in order, then the rest (parts of a GPU, other vendors').
 * Without the UUIDs, the numbers Docker names, else as many as there are cards.
 */
function listedGpus(host: HostGpus | null): string[] {
  const rank = (id: string) => {
    const name = id.slice(id.indexOf('=') + 1)
    return isNumber(name) ? Number(name) : Number.POSITIVE_INFINITY
  }
  const named = (host?.cdiDevices ?? [])
    // devices that are GPUs; `=all` is what "All GPUs" is for
    .filter((id) => /^[^/]+\/gpu=/.test(id) && !id.endsWith('=all'))
  const byRank = (ids: string[]) =>
    ids.sort((a, b) => (rank(a) === rank(b) ? (a < b ? -1 : a > b ? 1 : 0) : rank(a) - rank(b)))
  const cards = nvidiaReady(host?.cards ?? [])
  const uuids = cards.flatMap((c) => (c.uuid ? [c.uuid] : []))
  if (uuids.length && uuids.length === cards.length)
    // the same cards by number or UUID are left out; a part of one (MIG, `0:1`) is not in the list otherwise
    return [...uuids, ...byRank(named.filter((id) => !/^nvidia\.com\/gpu=(?:\d+|GPU-.*)$/.test(id)))]
  return byRank(
    named.some((id) => id.startsWith(NVIDIA_CDI)) ? named : [...cards.map((_, i) => String(i)), ...named],
  )
}

// ── the drop-down ───────────────────────────────────────────────────────────────

/** The settings a choice reads and changes: the GPUs, and the text of the two fields next to it. */
export interface GpuFields {
  gpus: Gpus
  /** Devices, one `host path[:container path[:permissions]]` per line. */
  devices: string
  /** Supplementary groups, one per line. */
  groups: string
}

export interface GpuChoice {
  value: string
  label: string
  /** Shown, with the reason in its label, but not to be chosen. */
  disabled?: boolean
}

/** A card a container gets as a device: what choosing it sets. */
interface DeviceChoice extends GpuChoice {
  /** The host paths that give the card, any one of them; choosing it sets the first. */
  paths: string[]
  /** It needs /dev/kfd too. */
  kfd: boolean
  groups: string[]
}

/**
 * The drop-down's value for a card's devices that are not what choosing a card sets: another card's, several, or
 * without its group or /dev/kfd (an import of `/dev/dri` alone). Choosing the card then adds what is missing.
 */
export const BY_HAND = 'devices'

type GpuTexts = Pick<GpuFields, 'devices' | 'groups'>

/** What earlier choices held, so that trying another one loses nothing. */
export interface GpuMemory {
  /** The text of the two fields under each choice made so far. */
  texts: Record<string, GpuTexts>
  /** What the last choice left in the fields. Once the user edits them, or resets, `texts` no longer fits. */
  now: GpuTexts | null
  /** The GPUs chosen last with "Choose GPUs…". */
  ids: readonly string[]
}

export const NO_MEMORY: GpuMemory = { texts: {}, now: null, ids: [] }

const recalled = (memory: GpuMemory, { devices, groups }: GpuTexts): GpuMemory['texts'] =>
  memory.now?.devices === devices && memory.now.groups === groups ? memory.texts : {}

const textLines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
/** The host path of a line of Devices, without a trailing slash. */
const hostPath = (line: string) => (line.split(':')[0] ?? '').trim().replace(/(?<=.)\/+$/, '')
const isCardPath = (path: string) => path === DRI || path.startsWith(`${DRI}/`)

/**
 * The Intel and AMD cards of the server. `/dev/dri` when it holds that card alone, as most guides write it; else the
 * card's own file: an app takes the first card it finds there, which can be another one, or a virtual machine's display.
 */
function deviceChoices(cards: readonly GpuCard[]): DeviceChoice[] {
  const others = cards.filter((c) => c.vendor !== 'nvidia')
  return others.map((c, i) => {
    const file = c.node?.slice(DRI.length + 1)
    const same = others.filter((o) => o.vendor === c.vendor).length > 1
    const name = `${VENDOR_NAMES[c.vendor]} GPU${same && file ? ` (${file})` : ''}`
    if (!c.node)
      return {
        value: `card:${i}`,
        label: `${name}: ${cardProblem(c)?.label}`,
        disabled: true,
        paths: [],
        kfd: false,
        groups: [],
      }
    return {
      value: `card:${c.node}`,
      label: name,
      paths: c.only ? [DRI, c.node] : [c.node],
      kfd: c.kfd,
      groups: c.groups.map(String),
    }
  })
}

/** The device files of a card among the lines of Devices are this card's and no other's. */
const givesCard = (card: DeviceChoice, paths: readonly string[]) => {
  const files = new Set(paths.filter(isCardPath))
  return files.size === 1 && card.paths.some((p) => files.has(p))
}

/** The drop-down's value for the settings. */
export function gpuChoiceOf(host: HostGpus | null, { gpus, devices, groups }: GpuFields): string {
  if (gpus.type !== 'off') return gpus.type === 'count' ? `count:${gpus.count}` : gpus.type
  const paths = textLines(devices).map(hostPath)
  if (!paths.some(isCardPath)) return 'off'
  const joined = textLines(groups)
  const card = deviceChoices(host?.cards ?? []).find(
    (c) =>
      givesCard(c, paths) && (!c.kfd || paths.includes(KFD)) && c.groups.every((g) => joined.includes(g)),
  )
  return card?.value ?? BY_HAND
}

/** How many GPUs Docker can give, as far as it or the server's cards tell. */
function gpuCount(host: HostGpus | null): number {
  const cards = host?.cards ?? []
  const numbered = (vendor: string) =>
    (host?.cdiDevices ?? []).filter((id) => id.startsWith(vendor) && isNumber(id.slice(vendor.length))).length
  return (
    nvidiaReady(cards).length ||
    numbered(NVIDIA_CDI) ||
    cards.filter((c) => c.vendor === 'nvidia').length ||
    numbered(AMD_CDI) ||
    FALLBACK_GPU_COUNT
  )
}

/**
 * The drop-down's choices. A number of GPUs goes up to how many the server has, and a higher one that is set already
 * (an import) stays. What Docker cannot give is left out only when the server's cards are all Intel's or AMD's and
 * Docker shows none of its own: then it could only fail. A server where no card is found keeps every choice, as a GPU
 * can be one Space station does not see. What was set under Devices stays a choice after another one replaced it.
 */
export function gpuChoices(
  host: HostGpus | null,
  fields: GpuFields,
  memory: GpuMemory = NO_MEMORY,
): GpuChoice[] {
  const { gpus } = fields
  const cards = host?.cards ?? []
  const devices = deviceChoices(cards)
  const nvidia = cards.some((c) => c.vendor === 'nvidia')
  const fromDocker = !devices.length || nvidia || (host !== null && offersGpus(host))
  // next to another vendor's card, "All GPUs" would read as that one too
  const of = nvidia && devices.length ? 'NVIDIA ' : ''
  const max = gpuCount(host)
  const counts = fromDocker ? Array.from({ length: max }, (_, i) => i + 1) : []
  if (gpus.type === 'count' && !counts.includes(gpus.count)) counts.push(gpus.count)
  const choices: GpuChoice[] = [
    { value: 'off', label: 'None' },
    ...devices.map(({ value, label, disabled }) => ({ value, label, ...(disabled ? { disabled } : {}) })),
  ]
  if (fromDocker || gpus.type === 'all') choices.push({ value: 'all', label: `All ${of}GPUs` })
  for (const count of counts)
    choices.push({
      value: `count:${count}`,
      label: describeGpus({ type: 'count', count }).replace(' GPU', ` ${of}GPU`),
    })
  if (fromDocker || gpus.type === 'ids' || listedGpus(host).length)
    choices.push({ value: 'ids', label: `Choose ${of}GPUs…` })
  if (gpuChoiceOf(host, fields) === BY_HAND || recalled(memory, fields)[BY_HAND])
    choices.push({ value: BY_HAND, label: 'Set under Devices' })
  return choices
}

const gpusOf = (value: string, ids: readonly string[]): Gpus => {
  if (value === 'all') return { type: 'all' }
  if (value === 'ids') return { type: 'ids', ids: [...ids] }
  if (value.startsWith('count:')) return { type: 'count', count: Number(value.slice(6)) }
  return { type: 'off' }
}

/**
 * The two fields' text after a choice that was not made before. A card's devices and groups are taken out when another
 * choice replaces it, and by None, which leaves the service no GPU at all. Its groups stay when the service has other
 * devices: they may be what opens those (a webcam's group is often the graphics card's too).
 */
function textsAfter(value: string, host: HostGpus | null, fields: GpuFields): GpuTexts {
  const all = deviceChoices(host?.cards ?? [])
  const card = all.find((c) => c.value === value)
  let devices = textLines(fields.devices)
  let groups = textLines(fields.groups)
  const had = devices.some((l) => isCardPath(hostPath(l)))
  if (!had && !card) return { devices: fields.devices, groups: fields.groups }
  const keep = card !== undefined && givesCard(card, devices.map(hostPath))
  if (had) {
    devices = devices.filter((l) =>
      isCardPath(hostPath(l)) ? keep : hostPath(l) !== KFD || (card?.kfd ?? false),
    )
    const theirs = new Set(all.flatMap((c) => c.groups))
    if (!devices.some((l) => !isCardPath(hostPath(l)) && hostPath(l) !== KFD))
      groups = groups.filter((g) => !theirs.has(g) || card?.groups.includes(g))
  }
  if (card) {
    const paths = devices.map(hostPath)
    const missing = [...(keep ? [] : card.paths.slice(0, 1)), ...(card.kfd ? [KFD] : [])]
    devices.push(...missing.filter((p) => !paths.includes(p)).map((p) => `${p}:${p}:rwm`))
    groups.push(...card.groups.filter((g) => !groups.includes(g)))
  }
  return { devices: devices.join('\n'), groups: groups.join('\n') }
}

/**
 * The settings after a choice, and what to remember for the next one. Going back to a choice brings back the text it
 * had. A change between the GPUs Docker gives leaves Devices alone, as a service can have an Intel card there next to
 * them.
 */
export function chooseGpus(
  value: string,
  host: HostGpus | null,
  fields: GpuFields,
  memory: GpuMemory = NO_MEMORY,
): { fields: GpuFields; memory: GpuMemory } {
  const texts = {
    ...recalled(memory, fields),
    [gpuChoiceOf(host, fields)]: { devices: fields.devices, groups: fields.groups },
  }
  const ids = fields.gpus.type === 'ids' ? fields.gpus.ids : memory.ids
  const gpus = gpusOf(value, ids)
  const fromDocker = gpus.type !== 'off' && fields.gpus.type !== 'off'
  const now =
    texts[value] ??
    (fromDocker || value === BY_HAND
      ? { devices: fields.devices, groups: fields.groups }
      : textsAfter(value, host, fields))
  return { fields: { gpus, ...now }, memory: { texts, now, ids } }
}

/**
 * The commands that let Docker give the server's NVIDIA GPU, once NVIDIA's toolkit is installed; null when nothing
 * asks for one, the card is not ready for them, or Docker has it.
 */
export function toolkitCommands(host: HostGpus | null, gpus: Gpus): string[] | null {
  if (!host || gpus.type === 'off' || offersGpus(host) || !nvidiaReady(host.cards ?? []).length) return null
  return ['sudo nvidia-ctk runtime configure --runtime=docker', 'sudo systemctl restart docker']
}

// ── the list to choose from ─────────────────────────────────────────────────────

export interface GpuItem {
  id: string
  label: string
  /** The full name, when the label is another. */
  detail: string | null
  chosen: boolean
}

/**
 * What the list offers: the GPUs that match the search, by label or name, and a typed id that is not among them,
 * first, as it is what was asked for.
 */
export function gpuItems(host: HostGpus | null, chosen: readonly string[], search: string): GpuItem[] {
  const keys = new Set(chosen.map(gpuKey))
  const listed = listedGpus(host)
  const typed = search.trim()
  const term = typed.toLowerCase()
  const item = (id: string): GpuItem => {
    const label = gpuLabel(id, host)
    return { id, label, detail: label === id || isNumber(id) ? null : id, chosen: keys.has(gpuKey(id)) }
  }
  const found = listed
    .map(item)
    .filter((i) => i.label.toLowerCase().includes(term) || i.id.toLowerCase().includes(term))
  const known = listed.some((id) => gpuKey(id) === gpuKey(typed))
  return isGpuId(typed) && !known ? [item(typed), ...found] : found
}

/** Adds a GPU, or removes it under whichever of its names it is there. */
export function toggleGpu(chosen: readonly string[], id: string): string[] {
  const rest = chosen.filter((c) => gpuKey(c) !== gpuKey(id))
  return rest.length < chosen.length ? rest : [...rest, id]
}

/** What an empty list says, and how to add a GPU it lacks. */
export function noGpuText(host: HostGpus | null): string {
  const why = !host
    ? "This server's GPUs are not known yet."
    : listedGpus(host).length
      ? 'No GPU matches.'
      : 'Docker names no GPU on this server.'
  return `${why} To add one, type its number (0), its UUID (GPU-…) or its CDI name (nvidia.com/gpu=0).`
}
