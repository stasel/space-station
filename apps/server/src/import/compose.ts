/**
 * A Compose file as an import draft (common.ts): each service's settings as Space station holds them, with a note for
 * each part done another way or left out. Space station never runs Compose; this only reads the file. What Compose
 * does that Space station does another way:
 *
 * - Interpolation (`${NAME:-default}`) comes from the pasted .env. In variables it becomes the project's shared
 *   variable NAME (Interpolator), elsewhere its value.
 * - Named volumes, folders next to the file (`./config`) and anonymous volumes all become Space station volumes:
 *   folders in its data folder, named by plan.ts. External volumes are the server's volume of that name.
 * - Networks are left out: a project's services share its network and reach each other by their names, as on
 *   Compose's default network.
 * - A build from a GitHub URL (`https://github.com/owner/repo.git#branch:folder`) is a GitHub source; a build from a
 *   local folder cannot be imported.
 */
import {
  type Healthcheck,
  isCdiName,
  looksSecret,
  parseGithubRepo,
  parseShellWords,
  type Source,
  ULIMIT_NAMES,
  type Ulimit,
  type UlimitName,
  type Variables,
} from '@space-station/shared'
import { parseDocument } from 'yaml'
import {
  anonVolume,
  capability,
  cdiRequest,
  type DraftMount,
  type DraftService,
  device,
  durationSeconds,
  type ExternalVolume,
  emptySpec,
  extraHost,
  type GpuRequest,
  gpusFromRequests,
  groupName,
  type ImportDraft,
  type ImportNote,
  ImportParseError,
  Interpolator,
  mountFromSource,
  nvidiaRuntimeGpus,
  restartPolicy,
  shortPort,
  shortVolume,
  sizeMb,
  tmpfsMount,
  validKey,
} from './common.ts'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v])

/** Keys Space station has no setting for, by what to say about them. */
const LEFT_OUT: Record<string, string> = {
  secrets: 'Secrets are left out: use secret variables',
  configs: 'Configs are left out: mount a volume or a host folder instead',
  logging: 'Logging options are left out: Space station keeps Docker’s logs',
  security_opt: 'security_opt is left out',
  read_only: 'read_only is left out',
  tty: 'tty is left out',
  stdin_open: 'stdin_open is left out',
  dns: 'dns is left out',
  dns_search: 'dns_search is left out',
  dns_opt: 'dns_opt is left out',
  extends: 'extends is not followed: copy the settings into the service',
  volumes_from: 'volumes_from is left out: mount the same volumes instead',
  platform: 'platform is left out: Docker pulls the image for this server',
  ipc: 'ipc is left out',
  pid: 'pid is left out',
  uts: 'uts is left out',
  userns_mode: 'userns_mode is left out',
  cgroup: 'cgroup is left out',
  cgroup_parent: 'cgroup_parent is left out',
  mac_address: 'mac_address is left out',
  oom_kill_disable: 'oom_kill_disable is left out',
  oom_score_adj: 'oom_score_adj is left out',
  cpu_shares: 'cpu_shares is left out: set a CPU limit instead',
  cpu_quota: 'cpu_quota is left out: set a CPU limit instead',
  cpu_period: 'cpu_period is left out: set a CPU limit instead',
  cpuset: 'cpuset is left out',
  blkio_config: 'blkio_config is left out',
  storage_opt: 'storage_opt is left out',
  device_cgroup_rules: 'device_cgroup_rules is left out',
  isolation: 'isolation is left out',
  credential_spec: 'credential_spec is left out',
  develop: 'develop is left out',
  post_start: 'post_start hooks are left out',
  pre_stop: 'pre_stop hooks are left out',
  scale: 'scale is left out: Space station runs one container per service',
  mem_swappiness: 'mem_swappiness is left out',
}

/** Keys with nothing to say: Compose's own bookkeeping, or what the notes of other keys cover. */
const QUIET = new Set(['version', 'annotations', 'attach', 'label_file', 'pull_policy'])

/** The parsed YAML of a Compose file; anchors and merge keys (`<<: *defaults`) are followed. */
export function readYaml(text: string): unknown {
  const doc = parseDocument(text, { merge: true, uniqueKeys: true })
  const err = doc.errors[0]
  if (err) {
    // the message's first line, without the place, which `line` gives
    const message = (err.message.split('\n')[0] ?? '').replace(/ at line \d+, column \d+:?$/, '')
    throw new ImportParseError(message || 'Not valid YAML', err.linePos?.[0]?.line ?? null)
  }
  return doc.toJS({ maxAliasCount: 1000 })
}

/** The services of a Compose file: under `services:`, or at the top in a file of Compose's first format. */
function servicesOf(data: Obj): { services: Obj; v1: boolean } {
  if (isObj(data.services)) return { services: data.services, v1: false }
  if (data.services !== undefined) throw new ImportParseError('services: should be a map of services')
  const entries = Object.entries(data).filter(([k]) => k !== 'version' && !k.startsWith('x-'))
  if (entries.length > 0 && entries.every(([, v]) => isObj(v) && ('image' in v || 'build' in v)))
    return { services: Object.fromEntries(entries), v1: true }
  throw new ImportParseError('No services found: a Compose file lists them under services:')
}

/** Whether a text reads as a Compose file (a YAML map with services), for telling it from a `docker run` command. */
export function isComposeData(data: unknown): boolean {
  if (!isObj(data)) return false
  try {
    servicesOf(data)
    return true
  } catch {
    return false
  }
}

/**
 * A build context on GitHub, as Compose takes a Git URL: `https://github.com/owner/repo.git#ref:folder`, also as
 * `github.com/owner/repo`. Without a ref, `main`: Compose would build the default branch, which a URL doesn't say.
 */
function githubBuild(
  build: unknown,
  sub: (s: string) => string,
): { source: Source; notes: ImportNote[] } | null {
  const b = isObj(build) ? build : { context: build }
  if (typeof b.context !== 'string') return null
  const context = sub(b.context)
  const [url = '', fragment = ''] = context.split('#')
  if (!/github\.com[/:]/i.test(url)) return null
  const repo = parseGithubRepo(url)
  if (!repo) return null
  const [ref = '', folder = ''] = fragment.split(':')
  const notes: ImportNote[] = []
  const sha = /^[0-9a-f]{40}$/.test(ref)
  if (!ref || sha)
    notes.push({
      level: 'warn',
      text: `Builds branch main of ${repo}: change it if the repository uses another`,
    })
  const source: Source = {
    type: 'github',
    repo,
    branch: ref && !sha ? ref : 'main',
    commit: sha ? ref : null,
    rootDir: folder.replace(/^\/+|\/+$/g, ''),
    dockerfile: typeof b.dockerfile === 'string' ? sub(b.dockerfile) : 'Dockerfile',
    target: typeof b.target === 'string' ? sub(b.target) : '',
  }
  if (isObj(b.args) || Array.isArray(b.args))
    notes.push({ level: 'skip', text: 'Build args are left out: add them as variables passed to the build' })
  return { source, notes }
}

/** A health check as Space station runs one: a command in the container, or none when it is turned off. */
function healthcheck(
  h: Obj,
  sub: (s: string) => string,
): { check: Healthcheck | null; timeout: number | null; notes: ImportNote[] } {
  if (h.disable === true)
    return { check: null, timeout: null, notes: [{ level: 'info', text: 'Its health check is off' }] }
  const test = Array.isArray(h.test)
    ? h.test.map((t) => sub(String(t)))
    : typeof h.test === 'string'
      ? sub(h.test)
      : null
  let command: string[] | null = null
  if (typeof test === 'string') command = ['/bin/sh', '-c', test]
  else if (test && test[0] === 'CMD') command = test.slice(1)
  else if (test && test[0] === 'CMD-SHELL') command = ['/bin/sh', '-c', test.slice(1).join(' ')]
  else if (test && test[0] === 'NONE')
    return { check: null, timeout: null, notes: [{ level: 'info', text: 'Its health check is off' }] }
  if (!command?.length) return { check: null, timeout: null, notes: [] }
  const interval = Math.min(300, Math.max(1, durationSeconds(h.interval) ?? 30))
  // Space station gives up after its health timeout: at least the start period and the retries Compose would wait
  const retries = typeof h.retries === 'number' && h.retries > 0 ? h.retries : 3
  const wait = (durationSeconds(h.start_period) ?? 0) + interval * retries
  return {
    check: { type: 'command', command, intervalSeconds: interval },
    timeout: wait > 120 ? Math.min(3600, wait) : null,
    notes: [],
  }
}

/** `KEY=value` or `KEY` (from the shell), as list items of environment, labels and sysctls. */
function pairs(v: unknown): [string, unknown][] {
  if (isObj(v)) return Object.entries(v)
  return list(v).map((item) => {
    const s = String(item)
    const eq = s.indexOf('=')
    return eq === -1 ? [s, null] : [s.slice(0, eq), s.slice(eq + 1)]
  })
}

/**
 * Translates a Compose file. `env` holds the pasted .env: the values of `${…}` and, when `envFile`, the variables of
 * every service that reads an env_file (the only file there is to read).
 */
export function translateCompose(
  text: string,
  env: ReadonlyMap<string, string>,
  envFile: boolean,
): ImportDraft {
  const data = readYaml(text)
  if (!isObj(data)) throw new ImportParseError('Not a Compose file: it should be a map with services:')
  const { services, v1 } = servicesOf(data)
  const interp = new Interpolator(env)
  const sub = (s: string) => interp.substitute(s)
  const notes: ImportNote[] = []
  if (v1)
    notes.push({ level: 'info', text: 'Read as a Compose file of the first format, services at the top' })

  const topVolumes = isObj(data.volumes) ? data.volumes : {}
  const external: ExternalVolume = (name) => {
    const v = topVolumes[name]
    if (!isObj(v) || (v.external !== true && !isObj(v.external))) return null
    const named = isObj(v.external) && typeof v.external.name === 'string' ? v.external.name : v.name
    return typeof named === 'string' ? sub(named) : name
  }
  for (const [name, v] of Object.entries(topVolumes))
    if (isObj(v) && (v.driver || v.driver_opts))
      notes.push({
        level: 'skip',
        text: `Volume ${name}: its driver options are left out; it becomes a folder`,
      })

  const topNetworks = isObj(data.networks) ? data.networks : {}
  const externalNetworks = Object.entries(topNetworks)
    .filter(([, v]) => isObj(v) && (v.external === true || isObj(v.external)))
    .map(([k]) => k)
  let networksNoted = Object.keys(topNetworks).length === 0
  const noteNetworks = () => {
    if (networksNoted) return
    networksNoted = true
    notes.push({
      level: 'info',
      text: 'Networks are left out: the services share the project’s network and reach each other by name',
    })
  }
  if (!networksNoted) noteNetworks()
  if (externalNetworks.length)
    notes.push({
      level: 'warn',
      text: `External network${externalNetworks.length > 1 ? 's' : ''} ${externalNetworks.join(', ')}: join a shared network on a service’s Networking tab`,
    })
  for (const key of ['secrets', 'configs', 'include'] as const)
    if (data[key] !== undefined)
      notes.push({
        level: 'skip',
        text:
          key === 'include'
            ? 'include is not followed: paste the other files’ services too'
            : `Top-level ${key} are left out`,
      })

  const draft: DraftService[] = []
  for (const [key, raw] of Object.entries(services)) {
    if (!isObj(raw)) {
      notes.push({ level: 'skip', text: `${key} is not a service: it should be a map` })
      continue
    }
    draft.push(translateService(key, raw, { interp, sub, env, envFile, external, noteNetworks }))
  }
  if (draft.length === 0) throw new ImportParseError('The file has no services')
  for (const [name, message] of interp.required)
    notes.push({ level: 'warn', text: `\${${name}} needs a value${message ? `: ${message}` : ''}` })
  const name = typeof data.name === 'string' ? sub(data.name) : null
  return { format: 'compose', name, services: draft, shared: interp.shared, notes }
}

/**
 * One item of `gpus:` or of `deploy.resources.reservations.devices`: Compose gives every GPU when it names neither a
 * count nor ids. Null for a reservation that is not for GPUs, which `gpus:` items always are.
 */
function gpuRequest(item: unknown, str: (v: unknown) => string, reservation: boolean): GpuRequest | null {
  if (!isObj(item)) return null
  const capabilities = list(item.capabilities).map(str)
  const driver = item.driver === undefined || item.driver === null ? '' : str(item.driver)
  if (reservation && !driver && !capabilities.includes('gpu')) return null
  const ids = list(item.device_ids).map(str)
  const count = item.count === undefined || item.count === null ? null : str(item.count)
  return {
    driver,
    count: count === null ? (ids.length ? null : 'all') : count === 'all' ? 'all' : Number(count),
    ids,
    capabilities,
    options: isObj(item.options) && Object.keys(item.options).length > 0,
  }
}

interface Context {
  interp: Interpolator
  sub: (s: string) => string
  env: ReadonlyMap<string, string>
  envFile: boolean
  external: ExternalVolume
  noteNetworks: () => void
}

function translateService(key: string, def: Obj, ctx: Context): DraftService {
  const { interp, sub, env } = ctx
  const svc: DraftService = { key, source: null, spec: emptySpec(), mounts: [], dependsOn: [], notes: [] }
  const { spec, notes } = svc
  const note = (level: ImportNote['level'], text: string) => notes.push({ level, text })
  const str = (v: unknown) => sub(String(v))

  // ── source
  if (typeof def.image === 'string' && def.image.trim()) {
    svc.source = { type: 'image', image: sub(def.image).trim() }
    if (def.build !== undefined) note('info', 'Runs its image; build is left out')
  } else if (def.build !== undefined) {
    const gh = githubBuild(def.build, sub)
    if (gh) {
      svc.source = gh.source
      notes.push(...gh.notes)
    } else {
      const ctxPath = isObj(def.build) ? def.build.context : def.build
      note(
        'skip',
        `Built from a local folder${typeof ctxPath === 'string' ? ` (${ctxPath})` : ''}: push it to GitHub and add it as a GitHub service`,
      )
    }
  } else note('skip', 'Has no image')

  // ── variables: env_file first, environment over it, as Compose does
  const variables: Variables = {}
  const setVar = (k: string, value: string) => {
    if (!validKey(k)) {
      note('skip', `Variable ${k} has a name Space station can’t store`)
      return
    }
    variables[k] = { value, secret: looksSecret(k), buildArg: false }
  }
  if (def.env_file !== undefined) {
    const files = list(def.env_file).map((f) => (isObj(f) ? String(f.path) : String(f)))
    if (ctx.envFile) {
      for (const [k, v] of env) setVar(k, v)
      note('info', `Its env_file (${files.join(', ')}) is read from the pasted .env`)
    } else note('warn', `Reads variables from ${files.join(', ')}: paste it as .env to bring them in`)
  }
  for (const [k, v] of pairs(def.environment)) {
    if (v === null || v === undefined) {
      // from the shell: the .env has it, or nobody does
      if (env.has(k)) setVar(k, interp.reference(`\${${k}}`))
      else note('skip', `${k} takes its value from the shell: give it one on the Environment tab`)
      continue
    }
    setVar(k, interp.reference(typeof v === 'object' ? JSON.stringify(v) : String(v)))
  }
  spec.variables = variables

  // ── deploy
  if (def.command !== undefined && def.command !== null)
    spec.deploy.command = Array.isArray(def.command)
      ? def.command.map(str)
      : parseShellWords(str(def.command))
  if (def.entrypoint !== undefined && def.entrypoint !== null)
    spec.deploy.entrypoint = Array.isArray(def.entrypoint)
      ? def.entrypoint.map(str)
      : parseShellWords(str(def.entrypoint))
  if (def.user !== undefined) spec.deploy.user = str(def.user)
  if (typeof def.working_dir === 'string') spec.deploy.workingDir = str(def.working_dir)
  if (typeof def.restart === 'string') {
    const r = restartPolicy(str(def.restart))
    if (r) {
      spec.deploy.restartPolicy = r.policy
      spec.deploy.maxRetries = r.retries
    } else note('skip', `restart: ${def.restart} is not a restart policy`)
  }
  if (typeof def.stop_signal === 'string') {
    const signal = str(def.stop_signal).toUpperCase()
    if (/^[A-Z0-9+]{1,16}$/.test(signal)) spec.deploy.stopSignal = signal
    else note('skip', `stop_signal ${def.stop_signal} is left out`)
  }
  if (def.stop_grace_period !== undefined) {
    const s = durationSeconds(
      typeof def.stop_grace_period === 'string' ? str(def.stop_grace_period) : def.stop_grace_period,
    )
    if (s !== null) spec.deploy.stopTimeoutSeconds = Math.min(3600, s)
  }
  if (def.init === true) spec.deploy.init = true
  if (isObj(def.healthcheck)) {
    const h = healthcheck(def.healthcheck, sub)
    if (h.check) spec.deploy.healthcheck = h.check
    if (h.timeout) spec.deploy.healthTimeoutSeconds = h.timeout
    notes.push(...h.notes)
  }

  /** What asks for GPUs: `gpus`, device reservations, and CDI names under `devices`. */
  const gpuRequests: GpuRequest[] = []

  // ── resources
  const memory = (v: unknown, field: 'memoryMb' | 'memoryReservationMb', label: string) => {
    if (v === undefined || v === null) return
    const mb = sizeMb(typeof v === 'string' ? str(v) : v)
    if (mb !== null && mb >= 6) spec.resources[field] = Math.min(mb, 4_194_304)
    else note('skip', `${label} ${String(v)} is left out`)
  }
  const cpus = (v: unknown) => {
    if (v === undefined || v === null) return
    const n = Number(typeof v === 'string' ? str(v) : v)
    if (n > 0 && n <= 1024) spec.resources.cpus = n
    else note('skip', `cpus ${String(v)} is left out`)
  }
  const pids = (v: unknown) => {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1)
      spec.resources.pidsLimit = Math.min(v, 4_194_304)
  }
  memory(def.mem_limit, 'memoryMb', 'mem_limit')
  memory(def.mem_reservation, 'memoryReservationMb', 'mem_reservation')
  cpus(def.cpus)
  pids(def.pids_limit)
  if (def.memswap_limit !== undefined) {
    const swap = def.memswap_limit === -1 ? Number.POSITIVE_INFINITY : sizeMb(def.memswap_limit)
    if (swap !== null && swap > (spec.resources.memoryMb ?? 0)) spec.resources.allowSwap = true
  }
  if (def.shm_size !== undefined) {
    const mb = sizeMb(typeof def.shm_size === 'string' ? str(def.shm_size) : def.shm_size)
    if (mb !== null) spec.resources.shmSizeMb = mb
  }
  if (isObj(def.ulimits)) {
    const ulimits: Ulimit[] = []
    for (const [name, v] of Object.entries(def.ulimits)) {
      if (!(ULIMIT_NAMES as readonly string[]).includes(name)) {
        note('skip', `Ulimit ${name} is left out`)
        continue
      }
      const soft = isObj(v) ? Number(v.soft) : Number(v)
      const hard = isObj(v) ? Number(v.hard) : Number(v)
      if (Number.isSafeInteger(soft) && Number.isSafeInteger(hard))
        ulimits.push({ name: name as UlimitName, soft, hard })
      else note('skip', `Ulimit ${name} could not be read`)
    }
    spec.resources.ulimits = ulimits
  }
  if (isObj(def.deploy)) {
    const d = def.deploy
    const limits = isObj(d.resources) && isObj(d.resources.limits) ? d.resources.limits : {}
    const reservations = isObj(d.resources) && isObj(d.resources.reservations) ? d.resources.reservations : {}
    cpus(limits.cpus)
    memory(limits.memory, 'memoryMb', 'The memory limit')
    pids(limits.pids)
    memory(reservations.memory, 'memoryReservationMb', 'The memory reservation')
    for (const item of list(reservations.devices)) {
      const r = gpuRequest(item, str, true)
      if (r) gpuRequests.push(r)
      else note('skip', 'A device reservation is left out: only GPUs are imported')
    }
    if (isObj(d.restart_policy) && typeof d.restart_policy.condition === 'string') {
      const c = d.restart_policy.condition
      spec.deploy.restartPolicy = c === 'none' ? 'no' : c === 'on-failure' ? 'on-failure' : 'always'
      if (typeof d.restart_policy.max_attempts === 'number')
        spec.deploy.maxRetries = Math.min(1000, Math.max(0, d.restart_policy.max_attempts))
    }
    if (typeof d.replicas === 'number' && d.replicas > 1)
      note('skip', `replicas: ${d.replicas} is left out: Space station runs one container per service`)
    for (const k of ['placement', 'update_config', 'rollback_config', 'endpoint_mode', 'labels', 'mode'])
      if (d[k] !== undefined) note('skip', `deploy.${k} is left out`)
  }

  // ── ports
  const hostMode = def.network_mode === 'host'
  for (const p of list(def.ports)) {
    let short: string
    if (isObj(p)) {
      const target = p.target === undefined ? '' : str(p.target)
      const published = p.published === undefined || p.published === null ? '' : str(p.published)
      const ip = typeof p.host_ip === 'string' ? str(p.host_ip) : ''
      const proto = typeof p.protocol === 'string' ? `/${str(p.protocol)}` : ''
      short = published
        ? `${ip ? `${ip.includes(':') ? `[${ip}]` : ip}:` : ''}${published}:${target}${proto}`
        : `${target}${proto}`
    } else short = str(p)
    const parsed = shortPort(short)
    notes.push(...parsed.notes)
    for (const m of parsed.mappings) {
      if (hostMode && m.hostPort !== m.containerPort) {
        note(
          'skip',
          `Port ${short} is left out: in host network mode the app opens its ports on the server itself`,
        )
        continue
      }
      spec.ports.push(hostMode ? { ...m, hostIp: '' } : m)
    }
  }
  if (def.expose !== undefined && def.ports === undefined)
    note('info', 'expose needs nothing: other services reach every port')

  // ── mounts
  const mounts: DraftMount[] = []
  for (const v of list(def.volumes)) {
    if (typeof v === 'string') {
      const r = shortVolume(sub(v), key, ctx.external)
      notes.push(...r.notes)
      if (r.mount) mounts.push(r.mount)
      continue
    }
    if (!isObj(v) || typeof v.target !== 'string') {
      note('skip', 'A volume could not be read')
      continue
    }
    const target = str(v.target)
    const readOnly = v.read_only === true
    if (v.type === 'tmpfs') {
      const size = isObj(v.tmpfs) ? sizeMb(v.tmpfs.size) : null
      spec.advanced.tmpfs.push({ target, sizeMb: size })
      continue
    }
    if (v.type !== 'volume' && v.type !== 'bind') {
      note('skip', `Volume ${target}: type ${String(v.type)} is left out`)
      continue
    }
    if (isObj(v.volume) && v.volume.subpath)
      note(
        'skip',
        `Volume ${target}: subpath ${String(v.volume.subpath)} is left out; the whole volume is mounted`,
      )
    mounts.push(
      typeof v.source === 'string' && v.source
        ? mountFromSource(str(v.source), target, readOnly, ctx.external)
        : anonVolume(target, key, readOnly),
    )
  }
  for (const m of mounts)
    if (m.type === 'bind' && /^\/(var\/)?run\/docker\.sock$/.test(m.source))
      note('warn', 'Mounts the Docker socket: it can control every container on this server')
  svc.mounts = mounts
  for (const t of list(def.tmpfs)) {
    const parsed = tmpfsMount(str(t))
    if (parsed) spec.advanced.tmpfs.push(parsed)
    else note('skip', `tmpfs ${String(t)} could not be read`)
  }

  // ── advanced
  if (def.privileged === true) {
    spec.advanced.privileged = true
    note('warn', 'Runs privileged: it can do almost anything on the server')
  }
  for (const [field, raw] of [
    ['capAdd', def.cap_add],
    ['capDrop', def.cap_drop],
  ] as const)
    for (const c of list(raw)) {
      const name = capability(c)
      if (name) spec.advanced[field].push(name)
      else note('skip', `Capability ${String(c)} is not one Docker knows`)
    }
  for (const d of list(def.devices)) {
    const name = str(isObj(d) ? d.source : d)
    if (isCdiName(name)) {
      gpuRequests.push(cdiRequest(name))
      continue
    }
    const parsed = isObj(d)
      ? device(`${String(d.source)}:${String(d.target ?? d.source)}:${String(d.permissions ?? 'rwm')}`)
      : device(str(d))
    if (parsed) spec.advanced.devices.push(parsed)
    else note('skip', `Device ${JSON.stringify(d)} could not be read`)
  }
  for (const item of list(def.gpus)) {
    const r = gpuRequest(isObj(item) ? item : { count: item }, str, false)
    if (r) gpuRequests.push(r)
  }
  const gpus = gpusFromRequests(gpuRequests)
  spec.advanced.gpus = gpus.gpus
  notes.push(...gpus.notes)
  if (def.runtime === 'nvidia') {
    if (!gpuRequests.length) {
      const visible = variables.NVIDIA_VISIBLE_DEVICES?.value
      const old = nvidiaRuntimeGpus(visible === undefined ? visible : interp.written(visible))
      spec.advanced.gpus = old.gpus
      notes.push(old.note)
    }
  } else if (def.runtime !== undefined) note('skip', 'runtime is left out')
  for (const g of list(def.group_add)) {
    const name = groupName(g)
    if (name) spec.advanced.groupAdd.push(name)
    else note('skip', `Group ${String(g)} is left out`)
  }
  const hosts = isObj(def.extra_hosts)
    ? Object.entries(def.extra_hosts).map(([h, ip]) =>
        extraHost(h, Array.isArray(ip) ? String(ip[0]) : String(ip)),
      )
    : list(def.extra_hosts).map((h) => extraHost(str(h)))
  for (const [i, h] of hosts.entries()) {
    if (h) spec.advanced.extraHosts.push(h)
    else note('skip', `Host entry ${JSON.stringify(list(def.extra_hosts)[i] ?? '')} could not be read`)
  }
  for (const [k, v] of pairs(def.sysctls)) {
    if (/^[a-z0-9_.\-/]+$/.test(k) && v !== null) spec.advanced.sysctls[k] = str(v)
    else note('skip', `sysctl ${k} is left out`)
  }
  for (const [k, v] of pairs(def.labels)) {
    if (k.startsWith('space-station.') || !/^[A-Za-z0-9._\-/]+$/.test(k)) {
      note('skip', `Label ${k} is left out`)
      continue
    }
    spec.advanced.labels[k] = v === null ? '' : str(v)
  }

  // ── networking
  if (typeof def.network_mode === 'string') {
    const mode = def.network_mode
    if (mode === 'host') spec.networking.mode = 'host'
    else if (mode !== 'bridge' && mode !== 'default')
      note('skip', `network_mode: ${mode} is left out: it uses the project’s network`)
  }
  if (def.networks !== undefined) ctx.noteNetworks()
  if (def.container_name !== undefined)
    note('info', `container_name is left out: Space station names its containers`)
  if (def.hostname !== undefined || def.domainname !== undefined)
    note('info', `Other services reach it as ${key} on the project’s network`)

  // ── order
  if (isObj(def.depends_on)) svc.dependsOn = Object.keys(def.depends_on)
  else svc.dependsOn = list(def.depends_on).map(String)
  for (const l of list(def.links)) {
    const target = String(l).split(':')[0] ?? ''
    if (target && !svc.dependsOn.includes(target)) svc.dependsOn.push(target)
  }
  if (def.profiles !== undefined)
    note('info', `In profile ${list(def.profiles).join(', ')}: imported all the same`)

  // ── the rest
  const handled = new Set([
    'image',
    'build',
    'environment',
    'env_file',
    'command',
    'entrypoint',
    'user',
    'working_dir',
    'restart',
    'stop_signal',
    'stop_grace_period',
    'init',
    'healthcheck',
    'mem_limit',
    'mem_reservation',
    'cpus',
    'pids_limit',
    'memswap_limit',
    'shm_size',
    'ulimits',
    'deploy',
    'ports',
    'expose',
    'volumes',
    'tmpfs',
    'privileged',
    'cap_add',
    'cap_drop',
    'devices',
    'gpus',
    'runtime',
    'group_add',
    'extra_hosts',
    'sysctls',
    'labels',
    'network_mode',
    'networks',
    'container_name',
    'hostname',
    'domainname',
    'depends_on',
    'links',
    'external_links',
    'profiles',
  ])
  for (const k of Object.keys(def)) {
    if (handled.has(k) || QUIET.has(k) || k.startsWith('x-')) continue
    note('skip', LEFT_OUT[k] ?? `${k} is left out`)
  }
  return svc
}
