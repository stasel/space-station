/**
 * `docker run` commands as an import draft (common.ts), one service per command: what a README's quick start
 * pastes. Lines ending in a backslash continue; `&&` and `;` separate commands; `sudo` and a `$ ` prompt are dropped.
 * Other Docker commands (`docker pull`, `docker volume create`) are skipped with a note. Nothing is expanded: a shell
 * would have, so `$HOME` stays as written, and so do the values of `-e`.
 */
import { isCdiName, looksSecret, parseShellWords, type Variables } from '@space-station/shared'
import {
  anonVolume,
  capability,
  cdiRequest,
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
  'memory-swappiness',
  'stop-timeout',
])

/** Switches with nothing to import and nothing worth a note: how the command ran in a terminal. */
const QUIET = new Set(['detach', 'interactive', 'tty', 'rm', 'quiet', 'sig-proxy', 'pull', 'name', 'attach'])

/** The commands of a text: lines joined at a trailing backslash, comment lines dropped, split at && ; || and |. */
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
  for (const line of logical) {
    let words: string[]
    try {
      words = parseShellWords(line)
    } catch (err) {
      throw new ImportParseError(`${(err as Error).message} in: ${line.trim().slice(0, 80)}`)
    }
    let cmd: string[] = []
    for (const w of words) {
      if (w.startsWith('#') && cmd.length) break
      if (w === '&&' || w === ';' || w === '||' || w === '|') {
        if (cmd.length) out.push(cmd)
        cmd = []
        continue
      }
      cmd.push(w)
    }
    if (cmd.length) out.push(cmd)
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
    services.push(translateCommand(w.slice(runAt + 1), env, envFile, interp))
  }
  if (services.length === 0) throw new ImportParseError('No docker run command found')
  return { format: 'docker-run', name: null, services, shared: interp.shared, notes }
}

function translateCommand(
  args: string[],
  env: ReadonlyMap<string, string>,
  envFile: boolean,
  interp: Interpolator,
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
      const chars = a.slice(1)
      const first = SHORT[chars[0] as string]
      if (first && VALUE.has(first)) {
        // -p8080:80 or -p 8080:80
        if (chars.length > 1) flags.push({ name: first, value: chars.slice(1) })
        else {
          flags.push({ name: first, value: args[i + 1] ?? '' })
          i++
        }
      } else for (const c of chars) flags.push({ name: SHORT[c] ?? `-${c}`, value: 'true' })
      i++
      continue
    }
    image = a
    i++
    break
  }
  const command = args.slice(i)
  svc.key = flags.findLast((f) => f.name === 'name')?.value || imageServiceName(image ?? '')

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
    if (mb !== null && mb >= 6) return Math.min(mb, 4_194_304)
    note('skip', `${label} ${v} is left out`)
    return null
  }

  let healthCmd: string | null = null
  let healthInterval: number | null = null
  let swap: string | null = null
  /** What asks for GPUs: `--gpus`, and CDI names under `--device`. */
  const gpuRequests: GpuRequest[] = []
  let nvidiaRuntime = false
  for (const { name, value } of flags) {
    switch (name) {
      case 'env': {
        const eq = value.indexOf('=')
        if (eq !== -1) setVar(value.slice(0, eq), value.slice(eq + 1))
        else if (env.has(value)) setVar(value, interp.reference(`\${${value}}`))
        else note('skip', `${value} takes its value from the shell: give it one on the Environment tab`)
        break
      }
      case 'env-file':
        break
      case 'publish': {
        const parsed = shortPort(value)
        notes.push(...parsed.notes)
        spec.ports.push(...parsed.mappings)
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
        spec.deploy.entrypoint = value ? [value] : null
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
        const n = Number(value)
        if (Number.isInteger(n) && n >= 1) spec.resources.pidsLimit = Math.min(n, 4_194_304)
        break
      }
      case 'shm-size': {
        const mb = sizeMb(value)
        if (mb !== null) spec.resources.shmSizeMb = mb
        break
      }
      case 'stop-signal':
        if (/^[A-Z0-9+]{1,16}$/i.test(value)) spec.deploy.stopSignal = value.toUpperCase()
        break
      case 'stop-timeout': {
        const n = Number(value)
        if (Number.isInteger(n) && n >= 0) spec.deploy.stopTimeoutSeconds = Math.min(3600, n)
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
        healthInterval = durationSeconds(value)
        break
      case 'health-retries':
      case 'health-start-period':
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
    notes.push(old.note)
  } else {
    const gpus = gpusFromRequests(gpuRequests)
    spec.advanced.gpus = gpus.gpus
    notes.push(...gpus.notes)
  }
  if (healthCmd)
    spec.deploy.healthcheck = {
      type: 'command',
      command: ['/bin/sh', '-c', healthCmd],
      intervalSeconds: Math.min(300, Math.max(1, healthInterval ?? 30)),
    }
  if (swap !== null) {
    const mb = swap === '-1' ? Number.POSITIVE_INFINITY : sizeMb(swap)
    if (mb !== null && mb > (spec.resources.memoryMb ?? 0)) spec.resources.allowSwap = true
  }
  if (spec.networking.mode === 'host' && spec.ports.length) {
    spec.ports = spec.ports.filter((p) => p.hostPort === p.containerPort).map((p) => ({ ...p, hostIp: '' }))
    note('info', 'In host network mode the app opens its ports on the server itself')
  }
  for (const m of svc.mounts)
    if (m.type === 'bind' && /^\/(var\/)?run\/docker\.sock$/.test(m.source))
      note('warn', 'Mounts the Docker socket: it can control every container on this server')
  spec.variables = variables
  return svc
}
