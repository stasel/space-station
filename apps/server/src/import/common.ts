/**
 * What the two importers (compose.ts and docker-run.ts) share: the draft they both produce, and the parsers of the
 * values Compose and `docker run` write the same way (ports, volumes, sizes, durations, restart policies, ulimits).
 * Everything here is pure: plan.ts turns a draft into services of a project, against what the server already has.
 */
import {
  CAP_NAME_RE,
  defaultSpec,
  ENV_KEY_RE,
  type Gpus,
  GROUP_RE,
  isCdiName,
  isGpuId,
  MAX_GPU_COUNT,
  MAX_GPU_IDS,
  type PortMapping,
  restartPolicies,
  type ServiceSpec,
  type Source,
  slugify,
  ULIMIT_NAMES,
  type Ulimit,
  type UlimitName,
} from '@space-station/shared'

/**
 * A remark on what the import did with a part of the file. `info`: done another way than written, nothing lost;
 * `warn`: imported, but look at it before you deploy; `skip`: left out.
 */
export type NoteLevel = 'info' | 'warn' | 'skip'
export interface ImportNote {
  level: NoteLevel
  text: string
}

/**
 * A mount as the file wrote it. A volume's final name is plan.ts's (the project's slug in front, never one another
 * service already keeps its data in): `origin` says which mounts are the same volume (`named:db-data`,
 * `path:./config`, `anon:web:/data`), and `base` is the name it suggests.
 */
export type DraftMount =
  | {
      type: 'volume'
      origin: string
      base: string
      /** An external Compose volume: the server's volume of exactly this name, shared on purpose. */
      external: boolean
      /** How the file wrote it, for the notes: `db-data`, `./config`, or the target of an anonymous volume. */
      from: string
      target: string
      readOnly: boolean
    }
  | { type: 'bind'; source: string; target: string; readOnly: boolean }

/** The settings of a service but its source and mounts, which plan.ts finishes. */
export type DraftSpec = Omit<ServiceSpec, 'source' | 'mounts'>

export interface DraftService {
  /** Its name in the file: the Compose service's key, or `docker run --name` (else the image's name). */
  key: string
  /** null when there is nothing Space station can run: a build from a local folder (a `skip` note says so). */
  source: Source | null
  spec: DraftSpec
  mounts: DraftMount[]
  /** The services it waits for (`depends_on`, `--link`): their variables are the ones its own may copy (plan.ts). */
  dependsOn: string[]
  notes: ImportNote[]
}

/** A `${NAME}` the file interpolates in a variable's value: it becomes the project's shared variable NAME. */
export interface DraftShared {
  value: string
  /** Where the value came from: the pasted .env, the default written in the file (`${NAME:-default}`), or nowhere. */
  origin: 'env' | 'default' | 'missing'
}

export interface ImportDraft {
  format: 'compose' | 'docker-run'
  /** The Compose file's `name:`, for a new project's name. */
  name: string | null
  services: DraftService[]
  shared: Map<string, DraftShared>
  notes: ImportNote[]
}

/** Thrown for a file that cannot be read at all; `line` when the parser knows where. */
export class ImportParseError extends Error {
  readonly line: number | null
  constructor(message: string, line: number | null = null) {
    super(message)
    this.name = 'ImportParseError'
    this.line = line
  }
}

export function emptySpec(): DraftSpec {
  const { source: _source, mounts: _mounts, ...rest } = defaultSpec({ type: 'image', image: 'busybox' })
  return rest
}

// ── Interpolation ─────────────────────────────────────────────────────────────

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/

/**
 * Compose's interpolation (`$NAME`, `${NAME}`, `${NAME:-default}`, `${NAME-default}`, `${NAME:?error}`,
 * `${NAME:+other}`, `$$` for a `$`), over the values of the pasted .env. `docker run` commands get none: a shell
 * would have expanded them, and a pasted one still holds them as written.
 *
 * In a variable's value (`reference`), a name becomes a reference to the project's shared variable of that name, with
 * the value it would have had: what was one value in the Compose file stays one value, editable in one place. Anywhere
 * else (`substitute`: the image, ports, paths, commands) the value is written in, as Compose would.
 */
export class Interpolator {
  readonly #env: ReadonlyMap<string, string>
  readonly shared = new Map<string, DraftShared>()
  /** Names that had no value anywhere a value was needed (not in a variable: those are shared variables to fill). */
  readonly missing = new Set<string>()
  /** `${NAME:?message}`s with no value, by name. */
  readonly required = new Map<string, string>()

  constructor(env: ReadonlyMap<string, string>) {
    this.#env = env
  }

  substitute(text: string): string {
    return this.#run(text, false)
  }

  /** For a variable's value: a plain `${NAME}`, with or without a default, becomes `${{shared.NAME}}`. */
  reference(text: string): string {
    return this.#run(text, true)
  }

  /** A variable's value with the references `reference` put in it written out: for a setting read from one. */
  written(value: string): string {
    return value.replace(/\$\{\{shared\.(\w+)\}\}/g, (ref, name) => this.shared.get(name)?.value ?? ref)
  }

  #resolve(name: string, op: string, arg: string, asReference: boolean): string {
    const has = this.#env.has(name)
    const value = this.#env.get(name) ?? ''
    const set = op.startsWith(':') ? has && value !== '' : has
    if (op === ':+' || op === '+') return set ? this.substitute(arg) : ''
    let resolved: string
    let origin: DraftShared['origin']
    if (set || (has && op === '')) {
      resolved = value
      origin = 'env'
    } else if (op === ':-' || op === '-') {
      resolved = this.substitute(arg)
      origin = 'default'
    } else {
      resolved = ''
      origin = 'missing'
      if (op === ':?' || op === '?') this.required.set(name, arg.trim())
    }
    if (asReference) {
      if (!this.shared.has(name)) this.shared.set(name, { value: resolved, origin })
      return `\${{shared.${name}}}`
    }
    if (origin === 'missing') this.missing.add(name)
    return resolved
  }

  #run(text: string, asReference: boolean): string {
    let out = ''
    let i = 0
    while (i < text.length) {
      const ch = text[i]
      if (ch !== '$') {
        out += ch
        i++
        continue
      }
      const next = text[i + 1]
      if (next === '$') {
        out += '$'
        i += 2
        continue
      }
      if (next === '{') {
        // the matching brace, past nested ${…} in a default
        let depth = 1
        let j = i + 2
        while (j < text.length && depth > 0) {
          if (text[j] === '{') depth++
          else if (text[j] === '}') depth--
          if (depth > 0) j++
        }
        if (depth > 0) throw new ImportParseError(`Unclosed \${ in ${JSON.stringify(text.slice(i, i + 40))}`)
        const inner = text.slice(i + 2, j)
        const name = NAME.exec(inner)?.[0]
        if (!name) throw new ImportParseError(`Not a variable: \${${inner}}`)
        const rest = inner.slice(name.length)
        const op = /^(:-|-|:\?|\?|:\+|\+)?/.exec(rest)?.[0] ?? ''
        if (!op && rest) throw new ImportParseError(`Not a variable: \${${inner}}`)
        out += this.#resolve(name, op, rest.slice(op.length), asReference)
        i = j + 1
        continue
      }
      const name = NAME.exec(text.slice(i + 1))?.[0]
      if (name) {
        out += this.#resolve(name, '', '', asReference)
        i += 1 + name.length
        continue
      }
      out += '$'
      i++
    }
    return out
  }
}

// ── Values ────────────────────────────────────────────────────────────────────

const UNITS: Record<string, number> = { '': 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }

/** `512m`, `1.5g`, `2GB`, `1048576` (bytes) in whole MB; null when it is no size. */
export function sizeMb(value: unknown): number | null {
  if (typeof value === 'number')
    return Number.isFinite(value) && value > 0 ? Math.round(value / 1024 ** 2) : null
  if (typeof value !== 'string') return null
  const m = /^\s*(\d+(?:\.\d+)?)\s*([bkmgt]?)b?\s*$/i.exec(value)
  if (!m) return null
  const bytes = Number(m[1]) * (UNITS[(m[2] ?? '').toLowerCase()] ?? 1)
  return bytes > 0 ? Math.max(1, Math.round(bytes / 1024 ** 2)) : null
}

const DURATION_UNITS: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600 }

/** `1m30s`, `10s`, `500ms`, `1h` (a bare number is seconds) in whole seconds; null when it is no duration. */
export function durationSeconds(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value) : null
  if (typeof value !== 'string' || !value.trim()) return null
  const s = value.trim()
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s))
  let total = 0
  let rest = s
  while (rest) {
    const m = /^(\d+(?:\.\d+)?)(ms|h|m|s)/.exec(rest)
    if (!m) return null
    total += Number(m[1]) * (DURATION_UNITS[m[2] as string] ?? 1)
    rest = rest.slice(m[0].length)
  }
  return Math.round(total)
}

/** `unless-stopped`, `on-failure:5` and the rest; null when it is none of Docker's. */
export function restartPolicy(
  value: string,
): { policy: (typeof restartPolicies)[number]; retries: number } | null {
  const [policy, retries] = value.trim().split(':')
  if (!(restartPolicies as readonly string[]).includes(policy ?? '')) return null
  const n = retries === undefined ? 0 : Number(retries)
  if (!Number.isInteger(n) || n < 0) return null
  return { policy: policy as (typeof restartPolicies)[number], retries: Math.min(n, 1000) }
}

/** A capability as Docker writes it in a list: NET_ADMIN, CAP_NET_ADMIN or ALL. */
export function capability(value: unknown): string | null {
  const s = String(value).trim().toUpperCase()
  return s === 'ALL' || CAP_NAME_RE.test(s) ? s : null
}

/** A supplementary group name or number. */
export const groupName = (value: unknown): string | null =>
  GROUP_RE.test(String(value).trim()) ? String(value).trim() : null

/** `nofile=1024:2048` (soft:hard) or `nofile=1024` (both), as `docker run --ulimit` writes them. */
export function ulimitFlag(value: string): Ulimit | null {
  const m = /^([a-z]+)=(-?\d+)(?::(-?\d+))?$/.exec(value.trim())
  if (!m || !(ULIMIT_NAMES as readonly string[]).includes(m[1] as string)) return null
  const soft = Number(m[2])
  return { name: m[1] as UlimitName, soft, hard: m[3] === undefined ? soft : Number(m[3]) }
}

/** `name:ip` for a host entry, from Compose's `name:ip`, `name=ip` or a map's pair. */
export function extraHost(name: string, ip?: string): string | null {
  let line: string
  if (ip !== undefined) line = `${name.trim()}:${String(ip).trim()}`
  else {
    // an IPv6 address has colons of its own, so a `=` is the separator wherever there is one
    const s = name.trim()
    const eq = s.indexOf('=')
    line = eq === -1 ? s : `${s.slice(0, eq)}:${s.slice(eq + 1)}`
  }
  return /^[A-Za-z0-9._-]+:[A-Za-z0-9.:_-]+$/.test(line) ? line : null
}

/** A variable's name as Space station takes it. */
export const validKey = (key: string): boolean => ENV_KEY_RE.test(key) && key.length <= 255

// ── Ports ─────────────────────────────────────────────────────────────────────

/** More ports than this in one range are left out: a mapping each would crowd the service, and Space station's limit. */
export const MAX_RANGE = 64

const portNumber = (s: string): number | null => {
  const n = Number(s)
  return /^\d+$/.test(s) && n >= 1 && n <= 65535 ? n : null
}

function portRange(s: string): [number, number] | null {
  const [a, b] = s.split('-')
  const start = portNumber(a ?? '')
  const end = b === undefined ? start : portNumber(b)
  return start !== null && end !== null && end >= start ? [start, end] : null
}

export interface ParsedPorts {
  mappings: PortMapping[]
  notes: ImportNote[]
}

/**
 * One port entry, `docker run -p` or Compose's short syntax: `8080:80`, `127.0.0.1:8080:80/tcp`, `53:53/udp`,
 * `[::1]:80:80`, `8000-8010:8000-8010`, or a container port alone. A host address Docker would take as every interface
 * is left to Space station's default (the server's LAN IP, Settings). A container port with no host port needs no
 * mapping: other services on the project's network reach every port.
 */
export function shortPort(spec: string): ParsedPorts {
  const text = spec.trim()
  const slash = text.lastIndexOf('/')
  const protocol = slash === -1 ? 'tcp' : text.slice(slash + 1).toLowerCase()
  const body = slash === -1 ? text : text.slice(0, slash)
  if (protocol !== 'tcp' && protocol !== 'udp')
    return { mappings: [], notes: [{ level: 'skip', text: `Port ${text}: ${protocol} is not supported` }] }
  let ip = ''
  let rest = body
  const v6 = /^\[([^\]]+)\]:(.*)$/.exec(body)
  if (v6) {
    ip = v6[1] as string
    rest = v6[2] as string
  }
  const parts = rest.split(':')
  if (!v6 && parts.length === 3) ip = parts.shift() as string
  if (parts.length > 2 || (v6 && parts.length !== 2))
    return { mappings: [], notes: [{ level: 'skip', text: `Port ${text} could not be read` }] }
  const container = portRange(parts.at(-1) ?? '')
  const host = parts.length === 2 ? (parts[0] === '' ? null : portRange(parts[0] as string)) : null
  if (!container) return { mappings: [], notes: [{ level: 'skip', text: `Port ${text} could not be read` }] }
  if (parts.length === 1 || parts[0] === '')
    return {
      mappings: [],
      notes: [
        {
          level: 'info',
          text: `Port ${container[0]}${container[1] > container[0] ? `-${container[1]}` : ''}/${protocol} has no host port: other services reach it without one`,
        },
      ],
    }
  if (!host) return { mappings: [], notes: [{ level: 'skip', text: `Port ${text} could not be read` }] }
  const count = container[1] - container[0] + 1
  if (host[1] - host[0] + 1 !== count)
    return {
      mappings: [],
      notes: [{ level: 'skip', text: `Port ${text}: the host range and the container range differ in size` }],
    }
  if (count > MAX_RANGE)
    return {
      mappings: [],
      notes: [{ level: 'skip', text: `Port ${text}: more than ${MAX_RANGE} ports in a range` }],
    }
  // every interface is how Docker reads no address; Space station's default is the server's LAN IP
  const hostIp = ip === '0.0.0.0' || ip === '::' ? '' : ip
  const notes: ImportNote[] = []
  if (hostIp && !/^[\d.]+$/.test(hostIp) && !hostIp.includes(':'))
    return { mappings: [], notes: [{ level: 'skip', text: `Port ${text}: ${hostIp} is not an IP address` }] }
  if (ip === '0.0.0.0' || ip === '::')
    notes.push({
      level: 'info',
      text: `Port ${text} listens on the server's LAN IP instead of every interface; change it under Port mappings`,
    })
  const mappings: PortMapping[] = []
  for (let i = 0; i < count; i++)
    mappings.push({
      containerPort: container[0] + i,
      hostPort: host[0] + i,
      protocol: protocol as 'tcp' | 'udp',
      hostIp,
    })
  return { mappings, notes }
}

// ── Mounts ────────────────────────────────────────────────────────────────────

/** A name for a volume made of a path's last two segments: `./data/db` → `data-db`, `/var/lib/mysql` → `lib-mysql`. */
export function pathVolumeBase(path: string): string {
  const segments = path
    .replace(/^~/, 'home')
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
  return slugify(segments.slice(-2).join('-')) || 'data'
}

/** The server volume an external Compose volume names (its `name:`, else its key); null for a volume of the file's own. */
export type ExternalVolume = (name: string) => string | null

/**
 * A mount's source as written: an absolute path is a host folder; a relative one (`./config`, `../media`, `~/x`) is
 * a folder next to the file, whose place on this server nobody knows, so it becomes a volume (a folder in Space
 * station's data folder) to copy the files into; anything else names a volume.
 */
export function mountFromSource(
  source: string,
  target: string,
  readOnly: boolean,
  external: ExternalVolume,
): DraftMount {
  if (source.startsWith('/')) return { type: 'bind', source, target, readOnly }
  if (/^(\.{1,2}|~)(\/|$)/.test(source))
    return {
      type: 'volume',
      origin: `path:${source.replace(/\/+$/, '')}`,
      base: pathVolumeBase(source),
      external: false,
      from: source,
      target,
      readOnly,
    }
  const name = external(source)
  return {
    type: 'volume',
    origin: name === null ? `named:${source}` : `external:${name}`,
    base: slugify(name ?? source) || 'data',
    external: name !== null,
    from: source,
    target,
    readOnly,
  }
}

/** A volume with only a target (`- /var/lib/data`): Docker would make an anonymous one; here it gets a name. */
export function anonVolume(target: string, service: string, readOnly = false): DraftMount {
  return {
    type: 'volume',
    origin: `anon:${service}:${target}`,
    base: slugify(`${service}-${pathVolumeBase(target).split('-').at(-1)}`) || 'data',
    external: false,
    from: target,
    target,
    readOnly,
  }
}

/**
 * Compose's short syntax and `docker run -v`: `source:target[:options]` or a target alone. Options are `ro`, `rw` and
 * SELinux labels (`z`, `Z`), which Space station has no setting for. Null with a note when it can't be read.
 */
export function shortVolume(
  spec: string,
  service: string,
  external: ExternalVolume,
): { mount: DraftMount | null; notes: ImportNote[] } {
  const parts = spec.split(':')
  const notes: ImportNote[] = []
  if (parts.length === 1) return { mount: anonVolume(spec, service), notes }
  const [source = '', target = '', options = ''] = parts
  if (parts.length > 3 || !target.startsWith('/'))
    return { mount: null, notes: [{ level: 'skip', text: `Volume ${spec} could not be read` }] }
  const opts = options.split(',').filter(Boolean)
  const readOnly = opts.includes('ro')
  const unknown = opts.filter((o) => !['ro', 'rw', 'z', 'Z', 'nocopy'].includes(o))
  if (opts.some((o) => o === 'z' || o === 'Z'))
    notes.push({ level: 'info', text: `Volume ${spec}: SELinux labels (${opts.join(',')}) are left out` })
  if (unknown.length)
    notes.push({ level: 'skip', text: `Volume ${spec}: options ${unknown.join(', ')} are left out` })
  return { mount: mountFromSource(source, target, readOnly, external), notes }
}

/** `/dev/ttyUSB0`, `/dev/ttyUSB0:/dev/ttyACM0` or `/dev/dri:/dev/dri:rw`, as Compose and `docker run --device` write them. */
export function device(
  spec: string,
): { hostPath: string; containerPath: string; permissions: string } | null {
  const [hostPath = '', containerPath = hostPath, permissions = 'rwm'] = spec.trim().split(':')
  if (!hostPath.startsWith('/') || !containerPath.startsWith('/') || !/^[rwm]{1,3}$/.test(permissions))
    return null
  return { hostPath, containerPath, permissions }
}

// ── GPUs ──────────────────────────────────────────────────────────────────────

/** One request for GPUs, as Compose's `gpus` and device reservations and `docker run --gpus` make them. */
export interface GpuRequest {
  /** '' leaves it to Docker. */
  driver: string
  count: number | 'all' | null
  ids: string[]
  capabilities: string[]
  /** Has driver options, which Space station has no setting for. */
  options: boolean
}

export const cdiRequest = (id: string): GpuRequest => ({
  driver: 'cdi',
  count: null,
  ids: [id],
  capabilities: [],
  options: false,
})

/** What NVIDIA's runtime gives a container anyway; the others have to be asked for (NVIDIA_DRIVER_CAPABILITIES). */
const USUAL_GPU_CAPS = new Set(['gpu', 'nvidia', 'compute', 'utility'])

/**
 * The GPU setting for a service's requests, with a note for each part it has no room for. All of them wins over ids,
 * and ids over a number: Docker would make every request, and a service has one setting. Several numbers are the
 * highest one, as Docker takes the first GPUs for each.
 */
export function gpusFromRequests(requests: readonly GpuRequest[]): { gpus: Gpus; notes: ImportNote[] } {
  const notes: ImportNote[] = []
  const skip = (text: string) => notes.push({ level: 'skip', text })
  let all = false
  let count = 0
  const ids = new Set<string>()
  const caps = new Set<string>()
  for (const r of requests) {
    if (!['', 'nvidia', 'cdi'].includes(r.driver)) {
      skip(`Devices of the ${r.driver} driver are left out`)
      continue
    }
    if (r.options) skip('GPU driver options are left out')
    for (const c of r.capabilities) caps.add(c)
    for (const id of r.ids) {
      if (id === 'all') all = true
      else if (r.driver === 'cdi' ? isCdiName(id) : isGpuId(id)) ids.add(id)
      else skip(`GPU ${id} could not be read`)
    }
    if (r.count === 'all' || r.count === -1) all = true
    else if (r.count !== null && r.ids.length)
      skip(`A count of ${r.count} GPUs next to their ids is left out`)
    else if (r.count !== null) {
      if (Number.isInteger(r.count) && r.count >= 1 && r.count <= MAX_GPU_COUNT)
        count = Math.max(count, r.count)
      else skip(`A count of ${r.count} GPUs is left out`)
    }
  }
  const extra = [...caps].filter((c) => !USUAL_GPU_CAPS.has(c))
  if (extra.length)
    notes.push({
      level: 'warn',
      text: `GPU capabilities ${extra.join(', ')} are left out: set the variable NVIDIA_DRIVER_CAPABILITIES to ${[...caps].filter((c) => c !== 'gpu' && c !== 'nvidia').join(',')} instead`,
    })
  if (all) {
    if (ids.size) skip(`GPUs ${[...ids].join(', ')} are left out: it gets all GPUs`)
    return { gpus: { type: 'all' }, notes }
  }
  if (ids.size) {
    if (count) skip(`A count of ${count} GPUs is left out: it gets the ones named`)
    if (ids.size > MAX_GPU_IDS) skip(`Only the first ${MAX_GPU_IDS} GPUs are kept`)
    return { gpus: { type: 'ids', ids: [...ids].slice(0, MAX_GPU_IDS) }, notes }
  }
  return { gpus: count ? { type: 'count', count } : { type: 'off' }, notes }
}

/**
 * The GPUs of a container that runs on NVIDIA's runtime (`runtime: nvidia`, `--runtime nvidia`), the way to ask for
 * them before `--gpus`: the ones its NVIDIA_VISIBLE_DEVICES names. Set to nothing, `none` or `void` it gives no GPU;
 * not set here, the image has it, nearly always as `all`. Space station leaves the runtime out and asks Docker for the
 * same GPUs. The variable stays: Docker writes its own over it.
 */
export function nvidiaRuntimeGpus(visible: string | undefined): { gpus: Gpus; note: ImportNote } {
  const words = (visible ?? 'all')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!words.length || (words.length === 1 && /^(?:none|void)$/.test(words[0] ?? '')))
    return {
      gpus: { type: 'off' },
      note: { level: 'skip', text: 'The nvidia runtime is left out: NVIDIA_VISIBLE_DEVICES names no GPU' },
    }
  const note: ImportNote = { level: 'info', text: 'The nvidia runtime is imported as the GPUs setting' }
  if (words.every(isGpuId))
    return { gpus: { type: 'ids', ids: [...new Set(words)].slice(0, MAX_GPU_IDS) }, note }
  return {
    gpus: { type: 'all' },
    note: words.includes('all')
      ? note
      : { level: 'warn', text: 'NVIDIA_VISIBLE_DEVICES could not be read: it gets all GPUs' },
  }
}

/**
 * The value of `docker run --gpus`: comma-separated fields, one in double quotes when it has commas of its own
 * (`"device=0,1",capabilities=utility`). A field without a name is the count; without one or ids Docker gives one GPU.
 */
export function gpusFlag(value: string): GpuRequest {
  const out: GpuRequest = { driver: '', count: null, ids: [], capabilities: ['gpu'], options: false }
  const words = (v: string) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  for (const m of value.matchAll(/"([^"]*)"|([^,"]+)/g)) {
    const field = (m[1] ?? m[2] ?? '').trim()
    if (!field) continue
    const eq = field.indexOf('=')
    const key = eq === -1 ? 'count' : field.slice(0, eq)
    const v = eq === -1 ? field : field.slice(eq + 1)
    if (key === 'count') {
      // `device=0,1` without the quotes, which Docker refuses: the 1 is another id
      if (eq === -1 && out.ids.length) out.ids.push(v)
      else out.count = v === 'all' ? 'all' : Number(v)
    } else if (key === 'device') out.ids.push(...words(v))
    else if (key === 'driver') out.driver = v
    else if (key === 'capabilities') out.capabilities.push(...words(v))
    else out.options = true
  }
  if (out.count === null && !out.ids.length) out.count = 1
  return out
}

/** `/run` or `/run:size=64m,mode=1777`, as `docker run --tmpfs` and Compose's `tmpfs` write them. */
export function tmpfsMount(spec: string): { target: string; sizeMb: number | null } | null {
  const [target = '', options = ''] = spec.trim().split(':')
  if (!target.startsWith('/')) return null
  const size = /(?:^|,)size=([^,]+)/.exec(options)?.[1]
  return { target, sizeMb: size ? sizeMb(size) : null }
}

/** The name an image suggests for its service: `lscr.io/linuxserver/sonarr:latest` → `sonarr`. */
export function imageServiceName(image: string): string {
  const path = image.split('@')[0] ?? image
  const last = path.split('/').at(-1) ?? path
  return slugify(last.split(':')[0] ?? last) || 'service'
}
