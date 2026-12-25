/**
 * `docker run` commands as an import draft (common.ts), one service per command: what a README's quick start
 * pastes. Lines ending in a backslash continue; `&&` and `;` separate commands; `sudo`, a `$ ` prompt and redirections
 * are dropped. Other Docker commands (`docker pull`, `docker volume create`) are skipped with a note. Nothing is
 * expanded: a shell would have, so `$HOME` stays as written, and so do the values of `-e`. As a mount's source it is a
 * folder whose place nobody knows (mountFromSource).
 */
import {
  isCdiName,
  looksSecret,
  MAX_MEMORY_MB,
  MIN_MEMORY_MB,
  parseShellWords,
  type Variables,
} from '@space-station/shared'
import {
  addMappings,
  anonVolume,
  capability,
  cdiRequest,
  commandCheck,
  type DraftMount,
  type DraftService,
  device,
  durationSeconds,
  emptySpec,
  extraHost,
  type GpuRequest,
  gpusFlag,
  gpusFromRequests,
  groupName,
  type ImportDraft,
  type ImportNote,
  ImportParseError,
  Interpolator,
  imageServiceName,
  int,
  mountFromSource,
  nvidiaRuntimeGpus,
  restartPolicy,
  shortPort,
  shortVolume,
  sizeMb,
  tmpfsMount,
  ulimitFlag,
  validKey,
} from './common.ts'

/** Whether a text holds a `docker run` (or `podman run`, or `docker create`) command, at a line's start. */
export function hasDockerRun(text: string): boolean {
  return /^[ \t]*(?:\$[ \t]+)?(?:sudo[ \t]+)?(?:docker|podman)[ \t]+(?:container[ \t]+)?(?:run|create)\b/m.test(
    text,
  )
}

const SHORT: Record<string, string> = {
  e: 'env',
  p: 'publish',
  v: 'volume',
  u: 'user',
  w: 'workdir',
  m: 'memory',
  h: 'hostname',
  l: 'label',
  a: 'attach',
  c: 'cpu-shares',
  d: 'detach',
  i: 'interactive',
  t: 'tty',
  P: 'publish-all',
  q: 'quiet',
}

/** Flags that take a value: everything else is taken for a switch, so an unknown one never swallows the image. */
const VALUE = new Set([
  'env',
  'env-file',
  'publish',
  'volume',
  'mount',
  'name',
  'restart',
  'network',
  'net',
  'network-alias',
  'cap-add',
  'cap-drop',
  'device',
  'group-add',
  'add-host',
  'tmpfs',
  'sysctl',
  'label',
  'label-file',
  'ulimit',
  'user',
  'workdir',
  'entrypoint',
  'memory',
  'memory-reservation',
  'memory-swap',
  'memory-swappiness',
  'cpus',
  'cpu-shares',
  'cpuset-cpus',
  'cpuset-mems',
  'cpu-period',
  'cpu-quota',
  'cpu-rt-period',
  'cpu-rt-runtime',
  'pids-limit',
  'shm-size',
  'stop-signal',
  'stop-timeout',
  'hostname',
  'domainname',
  'health-cmd',
  'health-interval',
  'health-retries',
  'health-start-period',
  'health-timeout',
  'health-start-interval',
  'log-driver',
  'log-opt',
  'dns',
  'dns-search',
  'dns-option',
  'dns-opt',
  'ip',
  'ip6',
  'mac-address',
  'link',
  'link-local-ip',
  'platform',
  'pull',
  'runtime',
  'security-opt',
  'storage-opt',
  'gpus',
  'ipc',
  'pid',
  'uts',
  'userns',
  'cgroupns',
  'cgroup-parent',
  'isolation',
  'kernel-memory',
  'blkio-weight',
  'blkio-weight-device',
  'device-cgroup-rule',
  'device-read-bps',
  'device-read-iops',
  'device-write-bps',
  'device-write-iops',
  'attach',
  'cidfile',
  'expose',
  'oom-score-adj',
  'volumes-from',
  'volume-driver',
  'detach-keys',
  'annotation',
])

/** Switches with nothing to import and nothing worth a note: how the command ran in a terminal. */
const QUIET = new Set(['detach', 'interactive', 'tty', 'rm', 'quiet', 'sig-proxy', 'pull', 'name', 'attach'])

/** A redirection with its target: `> /dev/null`, `2>&1`, `&> run.log`. */
const REDIRECTION = /(?:\d*|&)>>?(?:&[\d-]+|[ \t]*(?:"[^"]*"|'[^']*'|[^\s;|&]+)?)/y

/**
 * The commands of one line, still quoted: split at `;`, `&&`, `||`, `|` and a `&` that stands alone, without
 * redirections and without a comment. It has to run before the quotes are taken off, which tell the `;` that ends a
 * command from one inside an argument. A `&` inside a word stays (an unquoted URL has them), and so does a `<`, as
 * READMEs write `<your-token>`.
 */
function splitLine(line: string): string[] {
  const out: string[] = []
  let current = ''
  let atWord = true
  let i = 0
  const end = () => {
    if (current.trim()) out.push(current)
    current = ''
    atWord = true
  }
  while (i < line.length) {
    const ch = line[i] as string
    if (ch === '\\') {
      current += line.slice(i, i + 2)
      atWord = false
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      let close = i + 1
      while (close < line.length && line[close] !== ch) close += ch === '"' && line[close] === '\\' ? 2 : 1
      current += line.slice(i, close + 1)
      atWord = false
      i = close + 1
      continue
    }
    if (atWord) {
      if (ch === '#') break
      REDIRECTION.lastIndex = i
      const redirection = REDIRECTION.exec(line)
      if (redirection) {
        i += redirection[0].length
        continue
      }
      if (ch === '&' && !/\S/.test(line[i + 1] ?? '')) {
        end()
        i++
        continue
      }
    }
    if (ch === ';' || ch === '|' || line.startsWith('&&', i)) {
      end()
      i += line[i + 1] === ch ? 2 : 1
      continue
    }
    current += ch
    atWord = /\s/.test(ch)
    i++
  }
  end()
  return out
}

/** The commands of a text, in words: lines joined at a trailing backslash, comment lines dropped, split (splitLine). */
function commands(text: string): string[][] {
  const logical: string[] = []
  let current = ''
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!current && /^\s*#/.test(line)) continue
    if (/\\\s*$/.test(line)) {
      current += `${line.replace(/\\\s*$/, '')} `
      continue
    }
    current += line
    if (current.trim()) logical.push(current)
    current = ''
  }
  if (current.trim()) logical.push(current)
  const out: string[][] = []
  for (const line of logical)
    try {
      out.push(...splitLine(line).map(parseShellWords))
    } catch (err) {
      throw new ImportParseError(`${(err as Error).message} in: ${line.trim().slice(0, 80)}`)
    }
  return out
}

/** `--mount type=bind,source=/srv,target=/data,readonly`. */
function mountFlag(
  value: string,
  service: string,
): { mount: DraftMount | null; tmpfs?: { target: string; sizeMb: number | null }; note?: ImportNote } {
  const fields = new Map<string, string>()
  for (const part of value.split(',')) {
    const eq = part.indexOf('=')
    fields.set((eq === -1 ? part : part.slice(0, eq)).trim(), eq === -1 ? 'true' : part.slice(eq + 1).trim())
  }
  const type = fields.get('type') ?? 'volume'
  const target = fields.get('target') ?? fields.get('destination') ?? fields.get('dst') ?? ''
  const source = fields.get('source') ?? fields.get('src') ?? ''
  const ro = fields.get('readonly') ?? fields.get('ro')
  const readOnly = ro !== undefined && ro !== 'false' && ro !== '0'
  if (!target.startsWith('/'))
    return { mount: null, note: { level: 'skip', text: `--mount ${value} could not be read` } }
  if (type === 'tmpfs') return { mount: null, tmpfs: { target, sizeMb: sizeMb(fields.get('tmpfs-size')) } }
  if (type !== 'bind' && type !== 'volume')
    return { mount: null, note: { level: 'skip', text: `--mount type=${type} is left out` } }
  if (type === 'bind' && !source.startsWith('/'))
    return {
      mount: null,
      note: { level: 'skip', text: `--mount ${value}: a host folder needs an absolute path` },
    }
  return {
    mount: source
      ? mountFromSource(source, target, readOnly, () => null)
      : anonVolume(target, service, readOnly),
  }
}

export function translateDockerRun(
  text: string,
  env: ReadonlyMap<string, string>,
  envFile: boolean,
): ImportDraft {
  const notes: ImportNote[] = []
  const services: DraftService[] = []
  const keys = new Set<string>()
  const interp = new Interpolator(env)
  for (const words of commands(text)) {
    let w = [...words]
    while (w[0] === '$' || w[0] === 'sudo' || (w[0]?.startsWith('-') && words[0] === 'sudo')) w = w.slice(1)
    const runAt = w[1] === 'container' ? 2 : 1
    if ((w[0] !== 'docker' && w[0] !== 'podman') || (w[runAt] !== 'run' && w[runAt] !== 'create')) {
      const shown = w.join(' ')
      notes.push({ level: 'skip', text: `Skipped: ${shown.length > 60 ? `${shown.slice(0, 57)}…` : shown}` })
      continue
    }
    services.push(translateCommand(w.slice(runAt + 1), env, envFile, interp, keys))
  }
  if (services.length === 0) throw new ImportParseError('No docker run command found')
  return { format: 'docker-run', name: null, services, shared: interp.shared, notes }
}

/** One command. `keys` are the names of the services before it, which its own is added to. */
function translateCommand(
  args: string[],
  env: ReadonlyMap<string, string>,
  envFile: boolean,
  interp: Interpolator,
  keys: Set<string>,
): DraftService {
  const svc: DraftService = { key: '', source: null, spec: emptySpec(), mounts: [], dependsOn: [], notes: [] }
  const { spec, notes } = svc
  const note = (level: ImportNote['level'], text: string) => notes.push({ level, text })
  const flags: { name: string; value: string }[] = []
  let i = 0
  let image: string | null = null
  // flags until the image, then the image's command
  while (i < args.length) {
    const a = args[i] as string
    if (a === '--') {
      i++
      continue
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq)
      if (eq !== -1) flags.push({ name, value: a.slice(eq + 1) })
      else if (VALUE.has(name)) {
        flags.push({ name, value: args[i + 1] ?? '' })
        i++
      } else flags.push({ name, value: 'true' })
      i++
      continue
    }
    if (a.startsWith('-') && a.length > 1) {
      // letter by letter, as Docker reads them: the first that takes a value has the rest of the word, or the next
      // one (-p8080:80, -p=8080:80, -dp 8080:80)
      for (let c = 1; c < a.length; c++) {
        const name = SHORT[a[c] as string] ?? `-${a[c]}`
        const rest = a.slice(c + 1)
        if (!rest.startsWith('=') && !VALUE.has(name)) {
          flags.push({ name, value: 'true' })
          continue
        }
        flags.push({ name, value: rest ? rest.replace(/^=/, '') : (args[++i] ?? '') })
        break
      }
      i++
      continue
    }
    image = a
    i++
    break
  }
  const command = args.slice(i)
  // a README's variants of one command share a name or an image: the first keeps it, so a --link still finds it
  const base = flags.findLast((f) => f.name === 'name')?.value || imageServiceName(image ?? '')
  svc.key = base
  for (let n = 2; keys.has(svc.key); n++) svc.key = `${base} ${n}`
  keys.add(svc.key)

  if (image) svc.source = { type: 'image', image }
  else note('skip', 'Has no image')
  if (command.length) spec.deploy.command = command

  const variables: Variables = {}
  const setVar = (k: string, value: string) => {
    if (!validKey(k)) note('skip', `Variable ${k} has a name Space station can’t store`)
    else variables[k] = { value, secret: looksSecret(k), buildArg: false }
  }
  // --env-file first, -e over it, as Docker does
  const envFiles = flags.filter((f) => f.name === 'env-file').map((f) => f.value)
  if (envFiles.length && envFile) {
    for (const [k, v] of env) setVar(k, v)
    note('info', `Its --env-file (${envFiles.join(', ')}) is read from the pasted .env`)
  } else if (envFiles.length)
    note('warn', `Reads variables from ${envFiles.join(', ')}: paste it as .env to bring them in`)

  const memoryMb = (v: string, label: string) => {
    const mb = sizeMb(v)
    if (mb !== null && mb >= MIN_MEMORY_MB) return Math.min(mb, MAX_MEMORY_MB)
    note('skip', `${label} ${v} is left out`)
    return null
  }
  const seconds = (v: string, label: string) => {
    const s = durationSeconds(v)
    if (s === null) note('skip', `${label} ${v} is left out`)
    return s
  }

  let healthCmd: string | null = null
  let healthInterval: number | null = null
  let healthStart: number | null = null
  let healthRetries: number | null = null
  let swap: string | null = null
  /** What asks for GPUs: `--gpus`, and CDI names under `--device`. */
  const gpuRequests: GpuRequest[] = []
  let nvidiaRuntime = false
  for (const { name, value } of flags) {
    // a switch turned off (--privileged=false), as Docker reads one
    if (!VALUE.has(name) && /^(?:0|f|false)$/i.test(value)) continue
    switch (name) {
      case 'env': {
        const eq = value.indexOf('=')
        if (eq !== -1) setVar(value.slice(0, eq), value.slice(eq + 1))
        else if (env.has(value)) setVar(value, interp.named(value))
        else note('skip', `${value} takes its value from the shell: give it one on the Environment tab`)
        break
      }
      case 'env-file':
        break
      case 'publish': {
        const parsed = shortPort(value)
        notes.push(...parsed.notes)
        addMappings(spec.ports, parsed.mappings)
        break
      }
      case 'publish-all':
        note('skip', '-P is left out: map the ports you need')
        break
      case 'expose':
        note('info', '--expose needs nothing: other services reach every port')
        break
      case 'volume': {
        const r = shortVolume(value, svc.key, () => null)
        notes.push(...r.notes)
        if (r.mount) svc.mounts.push(r.mount)
        break
      }
      case 'mount': {
        const r = mountFlag(value, svc.key)
        if (r.mount) svc.mounts.push(r.mount)
        if (r.tmpfs) spec.advanced.tmpfs.push(r.tmpfs)
        if (r.note) notes.push(r.note)
        break
      }
      case 'tmpfs': {
        const t = tmpfsMount(value)
        if (t) spec.advanced.tmpfs.push(t)
        else note('skip', `--tmpfs ${value} could not be read`)
        break
      }
      case 'restart': {
        const r = restartPolicy(value)
        if (r) {
          spec.deploy.restartPolicy = r.policy
          spec.deploy.maxRetries = r.retries
        } else note('skip', `--restart ${value} is not a restart policy`)
        break
      }
      case 'network':
      case 'net':
        if (value === 'host') spec.networking.mode = 'host'
        else if (value !== 'bridge' && value !== 'default')
          note(
            'info',
            `Network ${value} is left out: the services share the project’s network and reach each other by name`,
          )
        break
      case 'link': {
        const target = value.split(':')[0]
        if (target) svc.dependsOn.push(target)
        break
      }
      case 'cap-add':
      case 'cap-drop':
        for (const c of value.split(',')) {
          const cap = capability(c)
          if (cap) spec.advanced[name === 'cap-add' ? 'capAdd' : 'capDrop'].push(cap)
          else note('skip', `Capability ${c} is not one Docker knows`)
        }
        break
      case 'device': {
        if (isCdiName(value)) {
          gpuRequests.push(cdiRequest(value))
          break
        }
        const d = device(value)
        if (d) spec.advanced.devices.push(d)
        else note('skip', `Device ${value} could not be read`)
        break
      }
      case 'gpus':
        gpuRequests.push(gpusFlag(value))
        break
      case 'runtime':
        if (value === 'nvidia') nvidiaRuntime = true
        else note('skip', '--runtime is left out')
        break
      case 'group-add': {
        const g = groupName(value)
        if (g) spec.advanced.groupAdd.push(g)
        else note('skip', `Group ${value} is left out`)
        break
      }
      case 'add-host': {
        const h = extraHost(value)
        if (h) spec.advanced.extraHosts.push(h)
        else note('skip', `Host entry ${value} could not be read`)
        break
      }
      case 'sysctl': {
        const eq = value.indexOf('=')
        const k = value.slice(0, eq)
        if (eq !== -1 && /^[a-z0-9_.\-/]+$/.test(k)) spec.advanced.sysctls[k] = value.slice(eq + 1)
        else note('skip', `--sysctl ${value} is left out`)
        break
      }
      case 'label': {
        const eq = value.indexOf('=')
        const k = eq === -1 ? value : value.slice(0, eq)
        if (k.startsWith('space-station.') || !/^[A-Za-z0-9._\-/]+$/.test(k))
          note('skip', `Label ${k} is left out`)
        else spec.advanced.labels[k] = eq === -1 ? '' : value.slice(eq + 1)
        break
      }
      case 'ulimit': {
        const u = ulimitFlag(value)
        if (u) spec.resources.ulimits = [...spec.resources.ulimits.filter((x) => x.name !== u.name), u]
        else note('skip', `--ulimit ${value} could not be read`)
        break
      }
      case 'user':
        spec.deploy.user = value
        break
      case 'workdir':
        spec.deploy.workingDir = value
        break
      case 'entrypoint':
        // an empty one clears the image's, which null would keep
        spec.deploy.entrypoint = value ? [value] : []
        break
      case 'memory':
        spec.resources.memoryMb = memoryMb(value, '--memory')
        break
      case 'memory-reservation':
        spec.resources.memoryReservationMb = memoryMb(value, '--memory-reservation')
        break
      case 'memory-swap':
        swap = value
        break
      case 'cpus': {
        const n = Number(value)
        if (n > 0 && n <= 1024) spec.resources.cpus = n
        else note('skip', `--cpus ${value} is left out`)
        break
      }
      case 'pids-limit': {
        const n = int(value)
        if (n === null) note('skip', `--pids-limit ${value} is left out`)
        // 0 and -1 are no limit
        else if (n >= 1) spec.resources.pidsLimit = Math.min(n, 4_194_304)
        break
      }
      case 'shm-size': {
        const mb = sizeMb(value)
        if (mb !== null) spec.resources.shmSizeMb = mb
        else note('skip', `--shm-size ${value} is left out`)
        break
      }
      case 'stop-signal':
        if (/^[A-Z0-9+]{1,16}$/i.test(value)) spec.deploy.stopSignal = value.toUpperCase()
        else note('skip', `--stop-signal ${value} is left out`)
        break
      case 'stop-timeout': {
        const n = int(value)
        // -1, to wait for as long as it takes, is no setting here
        if (n !== null && n >= 0) spec.deploy.stopTimeoutSeconds = Math.min(3600, n)
        else note('skip', `--stop-timeout ${value} is left out`)
        break
      }
      case 'init':
        spec.deploy.init = true
        break
      case 'privileged':
        spec.advanced.privileged = true
        note('warn', 'Runs privileged: it can do almost anything on the server')
        break
      case 'hostname':
      case 'domainname':
        note('info', 'Its hostname is left out: other services reach it by its name')
        break
      case 'health-cmd':
        healthCmd = value
        break
      case 'health-interval':
        healthInterval = seconds(value, '--health-interval')
        break
      case 'health-start-period':
        healthStart = seconds(value, '--health-start-period')
        break
      case 'health-retries':
        healthRetries = int(value)
        if (healthRetries === null) note('skip', `--health-retries ${value} is left out`)
        break
      case 'health-timeout':
      case 'health-start-interval':
        break
      case 'no-healthcheck':
        note('info', 'Its health check is off')
        break
      case 'log-driver':
      case 'log-opt':
        if (!notes.some((n) => n.text.startsWith('Logging options')))
          note('skip', 'Logging options are left out: Space station keeps Docker’s logs')
        break
      default:
        if (!QUIET.has(name)) note('skip', `--${name.replace(/^-/, '')} is left out`)
    }
  }
  if (nvidiaRuntime && !gpuRequests.length) {
    const visible = variables.NVIDIA_VISIBLE_DEVICES?.value
    const old = nvidiaRuntimeGpus(visible === undefined ? visible : interp.written(visible))
    spec.advanced.gpus = old.gpus
    notes.push(...old.notes)
  } else {
    const gpus = gpusFromRequests(gpuRequests)
    spec.advanced.gpus = gpus.gpus
    notes.push(...gpus.notes)
  }
  if (healthCmd) {
    const h = commandCheck(['/bin/sh', '-c', healthCmd], healthInterval, healthStart, healthRetries)
    spec.deploy.healthcheck = h.check
    if (h.timeout) spec.deploy.healthTimeoutSeconds = h.timeout
  }
  if (swap !== null) {
    const n = int(swap)
    const mb = n === -1 ? Number.POSITIVE_INFINITY : sizeMb(swap)
    // 0 is the same as not set
    if (mb === null && n !== 0) note('skip', `--memory-swap ${swap} is left out`)
    if (mb !== null && mb > (spec.resources.memoryMb ?? 0)) spec.resources.allowSwap = true
  }
  if (spec.networking.mode === 'host' && spec.ports.length) {
    const own = spec.ports.filter((p) => p.hostPort === p.containerPort)
    spec.ports = []
    // without their addresses two of them may be the same
    addMappings(
      spec.ports,
      own.map((p) => ({ ...p, hostIp: '' })),
    )
    note('info', 'In host network mode the app opens its ports on the server itself')
  }
  for (const m of svc.mounts)
    if (m.type === 'bind' && /^\/(var\/)?run\/docker\.sock$/.test(m.source))
      note('warn', 'Mounts the Docker socket: it can control every container on this server')
  spec.variables = variables
  return svc
}
