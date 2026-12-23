import { describeGpus, hasGpus } from './gpus.ts'
import { hostnameFor } from './ids.ts'
import { formatShellWords } from './shell-words.ts'
import {
  defaultSpec,
  type Healthcheck,
  type HttpRoute,
  type Mount,
  type PortMapping,
  primaryRoute,
  type Resources,
  routeOptionsText,
  type ServiceSpec,
  type Source,
  ULIMIT_NAMES,
  ULIMIT_UNLIMITED,
  type Ulimit,
  type UlimitName,
  type Variables,
} from './spec.ts'
import { deepEqual } from './util.ts'

/** live = applied to the running container (or Caddy) without a restart; restart = a new container is needed. */
export type ChangeImpact = 'live' | 'restart'
export type DeployStrategy = 'live' | 'start-first' | 'recreate'

export interface SpecChange {
  section:
    | 'service'
    | 'source'
    | 'deploy'
    | 'resources'
    | 'variables'
    | 'ports'
    | 'routes'
    | 'mounts'
    | 'networking'
    | 'advanced'
    | 'dependsOn'
  label: string
  kind: 'added' | 'removed' | 'changed'
  before: string | null
  after: string | null
  impact: ChangeImpact
  secret?: boolean
}

export interface DiffContext {
  /** Domain id → name, to show hostnames instead of ids. */
  domainName?: (id: string) => string | undefined
}

export const SECRET_MASK = '••••••••'

const DEPLOY_LABELS: Record<string, string> = {
  command: 'Start command',
  entrypoint: 'Entrypoint',
  user: 'User',
  workingDir: 'Working directory',
  restartPolicy: 'Restart policy',
  maxRetries: 'Restart retries',
  stopTimeoutSeconds: 'Stop timeout',
  stopSignal: 'Stop signal',
  init: 'Init process',
  healthcheck: 'Health check',
  healthTimeoutSeconds: 'Health check timeout',
  watchSeconds: 'Crash watch',
}
const DEPLOY_LIVE = new Set(['restartPolicy', 'maxRetries', 'healthTimeoutSeconds', 'watchSeconds'])

const RESOURCE_LABELS: Record<string, [label: string, unit: string]> = {
  cpus: ['CPU limit', ' cores'],
  memoryMb: ['Memory limit', ' MB'],
  memoryReservationMb: ['Memory reservation', ' MB'],
  allowSwap: ['Swap', ''],
  pidsLimit: ['Process limit', ''],
  // one entry per ulimit (diffUlimits)
  ulimits: ['Ulimits', ''],
  shmSizeMb: ['/dev/shm size', ' MB'],
}
/** `docker update` can change these in place (but cannot remove a limit). */
const RESOURCE_LIVE = new Set(['cpus', 'memoryMb', 'memoryReservationMb', 'allowSwap', 'pidsLimit'])

const ADVANCED_LABELS: Record<string, string> = {
  privileged: 'Privileged',
  capAdd: 'Added capabilities',
  capDrop: 'Dropped capabilities',
  devices: 'Devices',
  groupAdd: 'Supplementary groups',
  gpus: 'GPUs',
  extraHosts: 'Extra hosts',
  tmpfs: 'tmpfs mounts',
  sysctls: 'Sysctls',
  labels: 'Labels',
}

export function describeSource(s: Source): string {
  if (s.type === 'image') return s.image
  const at = s.commit ? `${s.branch} @ ${s.commit.slice(0, 7)} (pinned)` : s.branch
  return `github.com/${s.repo} · ${at}`
}

export function describeHealthcheck(h: Healthcheck): string {
  switch (h.type) {
    case 'uptime':
      return h.seconds > 0 ? `Running ${h.seconds}s without restarting` : 'Container started'
    case 'http':
      return `HTTP GET :${h.port}${h.path}`
    case 'image':
      return "Image's HEALTHCHECK"
    case 'command':
      return `Command: ${formatShellWords(h.command)} (every ${h.intervalSeconds}s)`
  }
}

function fmt(v: unknown, unit = ''): string {
  if (v === null || v === undefined || v === '') return '–'
  if (typeof v === 'boolean') return v ? 'on' : 'off'
  if (typeof v === 'number') return `${v}${unit}`
  if (typeof v === 'string') return v
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.length ? v.join(', ') : '–'
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const entries = Object.entries(v)
    if (entries.every(([, x]) => typeof x === 'string'))
      return entries.length ? entries.map(([k, x]) => `${k}=${x}`).join(', ') : '–'
  }
  return JSON.stringify(v)
}

const routeHost = (r: Pick<HttpRoute, 'domainId' | 'subdomain'>, ctx: DiffContext) =>
  hostnameFor(r.subdomain, ctx.domainName?.(r.domainId) ?? r.domainId)

/** Where an HTTP address goes, with its proxy options: "port 3000", "port 3000, buffers uploads". */
const routeText = (r: HttpRoute) =>
  [`port ${r.containerPort}`, routeOptionsText(r)].filter(Boolean).join(', ')

/** The host side of a port mapping: "15432/tcp", or "127.0.0.1:15432/tcp" when it names an address. */
export function describeHostPort(m: Pick<PortMapping, 'hostIp' | 'hostPort' | 'protocol'>): string {
  const ip = m.hostIp ? (m.hostIp.includes(':') ? `[${m.hostIp}]:` : `${m.hostIp}:`) : ''
  return `${ip}${m.hostPort}/${m.protocol}`
}

/**
 * Where a port mapping forwards to. In host network mode there is nothing to forward: the port is the app's own,
 * opened on the server.
 */
export function describeMapping(m: PortMapping, hostNetwork = false): string {
  return hostNetwork ? 'opened by the app (host network)' : `container port ${m.containerPort}`
}

/** A ulimit's values: "65536", "unlimited", or "1024 soft, 4096 hard". */
export function describeUlimit(u: Pick<Ulimit, 'soft' | 'hard'>): string {
  const v = (n: number) => (n === ULIMIT_UNLIMITED ? 'unlimited' : String(n))
  return u.soft === u.hard ? v(u.soft) : `${v(u.soft)} soft, ${v(u.hard)} hard`
}

/** The open-files limit, the one databases and busy servers raise, by its plain name. */
const ulimitLabel = (name: UlimitName) => (name === 'nofile' ? 'Open files limit' : `Ulimit ${name}`)

/** The ulimits added, removed or changed, one entry per name in name order. Each needs a new container. */
function diffUlimits(before: Resources, after: Resources): SpecChange[] {
  const b = new Map(before.ulimits.map((u) => [u.name, u]))
  const a = new Map(after.ulimits.map((u) => [u.name, u]))
  const out: SpecChange[] = []
  for (const name of ULIMIT_NAMES) {
    const x = b.get(name)
    const y = a.get(name)
    if (x?.soft === y?.soft && x?.hard === y?.hard) continue
    out.push({
      section: 'resources',
      label: ulimitLabel(name),
      kind: !x ? 'added' : !y ? 'removed' : 'changed',
      before: x ? describeUlimit(x) : null,
      after: y ? describeUlimit(y) : null,
      impact: 'restart',
    })
  }
  return out
}

export function describeMount(m: Mount): string {
  const src = m.type === 'volume' ? `volume ${m.volume}` : m.source
  return `${src} → ${m.target}${m.readOnly ? ' (read-only)' : ''}`
}

/** A device: "/dev/ttyUSB0", "/dev/ttyUSB0 → /dev/ttyACM0", with its permissions when they are not all of them. */
export function describeDevice(d: ServiceSpec['advanced']['devices'][number]): string {
  const to = d.containerPath === d.hostPath ? '' : ` → ${d.containerPath}`
  return `${d.hostPath}${to}${d.permissions === 'rwm' ? '' : ` (${d.permissions})`}`
}

/** A tmpfs mount: "/tmp", or "/tmp, 64 MB". */
export function describeTmpfs(t: ServiceSpec['advanced']['tmpfs'][number]): string {
  return t.sizeMb === null ? t.target : `${t.target}, ${t.sizeMb} MB`
}

/** An advanced setting's value. */
function describeAdvanced(key: keyof ServiceSpec['advanced'], a: ServiceSpec['advanced']): string {
  if (key === 'gpus') return describeGpus(a.gpus)
  if (key === 'devices') return fmt(a.devices.map(describeDevice))
  // a size has a comma of its own
  if (key === 'tmpfs') return a.tmpfs.map(describeTmpfs).join('; ') || '–'
  return fmt(a[key])
}

/** A mapping by its host side, which is unique in a spec (serviceSpecSchema): what a diff entry is about. */
const mappingKey = (m: PortMapping) => `${m.hostIp}|${m.hostPort}/${m.protocol}`

/**
 * The mappings of a spec as they act. In host network mode the app opens each port on the server itself and the
 * address is not used (serviceSpecSchema, the host-port checks and the container ignore it), so it is left out: the
 * same port with another address left over from bridge mode is no change, and the review does not show an address
 * that means nothing.
 */
const mappingsOf = (spec: ServiceSpec): PortMapping[] =>
  spec.networking.mode === 'host' ? spec.ports.map((m) => (m.hostIp ? { ...m, hostIp: '' } : m)) : spec.ports
const routeKey = (r: Pick<HttpRoute, 'domainId' | 'subdomain'>) => `${r.subdomain}@${r.domainId}`

function byKey<T>(key: (x: T) => string): (a: T, b: T) => number {
  return (a, b) => {
    const ka = key(a)
    const kb = key(b)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  }
}

const hasRoute = (spec: ServiceSpec, r: HttpRoute) => spec.routes.some((x) => routeKey(x) === routeKey(r))

/**
 * The advanced settings as they act. Docker takes the added and dropped capabilities, the supplementary groups and the
 * chosen GPUs as sets, so their order is left out: a name unticked and ticked again in a picker, which puts it at the
 * end, is no change. The names stay as they are written (CAP_NET_ADMIN is not NET_ADMIN here), as the stored lists do.
 * The container's fingerprint (`containerFingerprint` on the server) hashes this too, so the review's "no change" and
 * the deploy's never part.
 */
export const advancedOf = (spec: ServiceSpec): ServiceSpec['advanced'] => ({
  ...spec.advanced,
  capAdd: [...spec.advanced.capAdd].sort(),
  capDrop: [...spec.advanced.capDrop].sort(),
  groupAdd: [...spec.advanced.groupAdd].sort(),
  gpus:
    spec.advanced.gpus.type === 'ids'
      ? { type: 'ids', ids: [...spec.advanced.gpus.ids].sort() }
      : spec.advanced.gpus,
})

/**
 * Whether two specs run the same way, so a staged draft that only reorders lists is no change. Port mappings, HTTP
 * addresses, mounts, ulimits, shared networks, the lists advancedOf sorts and the services it depends on compare as
 * sets, except that the first HTTP address still counts (primaryRoute). The order of every other list counts
 * (commands, health check commands, devices…). Object keys never do: deepEqual sorts them.
 */
export function sameSpec(a: ServiceSpec, b: ServiceSpec): boolean {
  return deepEqual(canonicalSpec(a), canonicalSpec(b))
}

function canonicalSpec(spec: ServiceSpec) {
  return {
    ...spec,
    resources: { ...spec.resources, ulimits: [...spec.resources.ulimits].sort(byKey((u) => u.name)) },
    ports: [...mappingsOf(spec)].sort(byKey((m) => `${mappingKey(m)}|${m.containerPort}`)),
    routes: [...spec.routes].sort(byKey((r) => `${routeKey(r)}|${r.containerPort}`)),
    mounts: [...spec.mounts].sort(byKey((m) => m.target)),
    networking: { ...spec.networking, shared: [...new Set(spec.networking.shared)].sort() },
    advanced: advancedOf(spec),
    dependsOn: dependsOnOf(spec),
    firstRoute: primaryRoute(spec),
  }
}

/** The services a spec depends on as a set: the order of the list does nothing. */
const dependsOnOf = (spec: ServiceSpec): string[] => [...new Set(spec.dependsOn)].sort()

/** Added, removed and changed variables; secret values are never included, only that they changed. */
export function diffVariables(before: Variables, after: Variables): SpecChange[] {
  const out: SpecChange[] = []
  const varKeys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  for (const key of varKeys) {
    const b = before[key]
    const a = after[key]
    const secret = Boolean(b?.secret || a?.secret)
    const show = (v: typeof b) => (v ? (v.secret ? SECRET_MASK : v.value) : null)
    if (!b && a)
      out.push({
        section: 'variables',
        label: key,
        kind: 'added',
        before: null,
        after: show(a),
        impact: 'restart',
        secret,
      })
    else if (b && !a)
      out.push({
        section: 'variables',
        label: key,
        kind: 'removed',
        before: show(b),
        after: null,
        impact: 'restart',
        secret,
      })
    else if (b && a && !deepEqual(b, a)) {
      const flags = (v: typeof b) =>
        [v?.secret ? 'secret' : '', v?.buildArg ? 'build arg' : ''].filter(Boolean).join(', ')
      const valueChanged = b.value !== a.value
      const bText = valueChanged ? show(b) : flags(b) || 'plain'
      const aText = valueChanged ? (a.secret ? 'new value' : a.value) : flags(a) || 'plain'
      out.push({
        section: 'variables',
        label: key,
        kind: 'changed',
        before: bText,
        after: aText,
        // A container gets the resolved value and knows no flags, so a change of only those restarts nothing. Except
        // for a build: a value becomes a build arg or stops being one, or moves between the args and the secrets.
        impact:
          valueChanged || b.buildArg !== a.buildArg || (a.buildArg && b.secret !== a.secret)
            ? 'restart'
            : 'live',
        secret,
      })
    }
  }

  return out
}

export function diffSpecs(
  before: ServiceSpec | null,
  after: ServiceSpec,
  ctx: DiffContext = {},
): SpecChange[] {
  if (!before)
    return [
      {
        section: 'service',
        label: 'New service',
        kind: 'added',
        before: null,
        after: describeSource(after.source),
        impact: 'restart',
      },
    ]
  const out: SpecChange[] = []
  const push = (c: Omit<SpecChange, 'kind'> & { kind?: SpecChange['kind'] }) =>
    out.push({ kind: 'changed', ...c })

  // the build settings of a GitHub source have their own entries below: a change to only those is not listed twice.
  // Compared field by field, not by description: two pinned commits can share the 7 characters it shows.
  const withoutBuild = (s: Source) =>
    s.type === 'github' ? { ...s, rootDir: '', dockerfile: '', target: '' } : s
  if (!deepEqual(withoutBuild(before.source), withoutBuild(after.source)))
    push({
      section: 'source',
      label: 'Source',
      before: describeSource(before.source),
      after: describeSource(after.source),
      impact: 'restart',
    })
  if (before.source.type === 'github' && after.source.type === 'github') {
    const b = before.source
    const a = after.source
    for (const [key, label] of [
      ['rootDir', 'Root directory'],
      ['dockerfile', 'Dockerfile path'],
      ['target', 'Build target'],
    ] as const)
      if (b[key] !== a[key])
        push({ section: 'source', label, before: fmt(b[key]), after: fmt(a[key]), impact: 'restart' })
  }

  for (const key of Object.keys(DEPLOY_LABELS) as (keyof ServiceSpec['deploy'])[]) {
    const b = before.deploy[key]
    const a = after.deploy[key]
    if (deepEqual(b, a)) continue
    let impact: ChangeImpact = DEPLOY_LIVE.has(key) ? 'live' : 'restart'
    // a command check's start period (in the container's Healthcheck) is the health timeout (containerFingerprint)
    if (
      key === 'healthTimeoutSeconds' &&
      (before.deploy.healthcheck.type === 'command' || after.deploy.healthcheck.type === 'command')
    )
      impact = 'restart'
    let bs: string
    let as: string
    if (key === 'healthcheck') {
      const bh = b as Healthcheck
      const ah = a as Healthcheck
      impact = bh.type === 'command' || ah.type === 'command' ? 'restart' : 'live'
      bs = describeHealthcheck(bh)
      as = describeHealthcheck(ah)
    } else if (key === 'command' || key === 'entrypoint') {
      bs = b ? formatShellWords(b as string[]) : 'image default'
      as = a ? formatShellWords(a as string[]) : 'image default'
    } else {
      const unit = key.endsWith('Seconds') ? 's' : ''
      bs = fmt(b, unit)
      as = fmt(a, unit)
    }
    push({ section: 'deploy', label: DEPLOY_LABELS[key] ?? key, before: bs, after: as, impact })
  }

  for (const key of Object.keys(RESOURCE_LABELS) as (keyof ServiceSpec['resources'])[]) {
    if (key === 'ulimits') {
      out.push(...diffUlimits(before.resources, after.resources))
      continue
    }
    const b = before.resources[key]
    const a = after.resources[key]
    if (b === a) continue
    const [label, unit] = RESOURCE_LABELS[key] as [string, string]
    const removesLimit = b !== null && a === null
    const impact: ChangeImpact = RESOURCE_LIVE.has(key) && !removesLimit ? 'live' : 'restart'
    push({
      section: 'resources',
      label,
      before: b === null ? 'unlimited' : fmt(b, unit),
      after: a === null ? 'unlimited' : fmt(a, unit),
      impact,
    })
  }

  out.push(...diffVariables(before.variables, after.variables))

  // A mapping is the container's port bindings: a new container, unless neither spec is in bridge mode (in host
  // network mode a mapping only names a port the app opens itself, so nothing changes in the container)
  const bHost = before.networking.mode === 'host'
  const aHost = after.networking.mode === 'host'
  const mappingImpact: ChangeImpact = bHost && aHost ? 'live' : 'restart'
  const bMaps = new Map(mappingsOf(before).map((m) => [mappingKey(m), m]))
  const aMaps = new Map(mappingsOf(after).map((m) => [mappingKey(m), m]))
  for (const key of [...new Set([...bMaps.keys(), ...aMaps.keys()])]) {
    const b = bMaps.get(key)
    const a = aMaps.get(key)
    const bText = b ? describeMapping(b, bHost) : null
    const aText = a ? describeMapping(a, aHost) : null
    if (deepEqual(b, a) && bText === aText) continue
    out.push({
      section: 'ports',
      label: `Host port ${describeHostPort((a ?? b) as PortMapping)}`,
      kind: !b ? 'added' : !a ? 'removed' : 'changed',
      before: bText,
      after: aText,
      impact: mappingImpact,
    })
  }

  // HTTP addresses, their proxy options included, only change the proxy's routes (and whether the container is on the
  // edge network, which it joins and leaves in place): never a new container
  const bRoutes = new Map(before.routes.map((r) => [routeKey(r), r]))
  const aRoutes = new Map(after.routes.map((r) => [routeKey(r), r]))
  for (const key of [...new Set([...bRoutes.keys(), ...aRoutes.keys()])]) {
    const b = bRoutes.get(key)
    const a = aRoutes.get(key)
    const bText = b ? routeText(b) : null
    const aText = a ? routeText(a) : null
    if (bText === aText) continue
    out.push({
      section: 'routes',
      label: `HTTP ${routeHost((a ?? b) as HttpRoute, ctx)}`,
      kind: !b ? 'added' : !a ? 'removed' : 'changed',
      before: bText,
      after: aText,
      impact: 'live',
    })
  }
  // The first HTTP address (SPACE_STATION_PUBLIC_DOMAIN, the health check's Host header) also changes when addresses
  // that stay are reordered, which the entries above do not show
  const bFirst = primaryRoute(before)
  const aFirst = primaryRoute(after)
  if (
    bFirst &&
    aFirst &&
    routeKey(bFirst) !== routeKey(aFirst) &&
    hasRoute(after, bFirst) &&
    hasRoute(before, aFirst)
  )
    push({
      section: 'routes',
      label: 'First HTTP address',
      before: routeHost(bFirst, ctx),
      after: routeHost(aFirst, ctx),
      impact: 'live',
    })

  const bMounts = new Map(before.mounts.map((m) => [m.target, m]))
  const aMounts = new Map(after.mounts.map((m) => [m.target, m]))
  for (const target of [...new Set([...bMounts.keys(), ...aMounts.keys()])]) {
    const b = bMounts.get(target)
    const a = aMounts.get(target)
    if (deepEqual(b, a)) continue
    out.push({
      section: 'mounts',
      label: `Mount ${target}`,
      kind: !b ? 'added' : !a ? 'removed' : 'changed',
      before: b ? describeMount(b) : null,
      after: a ? describeMount(a) : null,
      impact: 'restart',
    })
  }

  if (before.networking.mode !== after.networking.mode)
    push({
      section: 'networking',
      label: 'Network mode',
      before: before.networking.mode,
      after: after.networking.mode,
      impact: 'restart',
    })
  const bNets = new Set(before.networking.shared)
  const aNets = new Set(after.networking.shared)
  for (const n of aNets)
    if (!bNets.has(n))
      out.push({
        section: 'networking',
        label: `Shared network ${n}`,
        kind: 'added',
        before: null,
        after: 'attached',
        impact: 'live',
      })
  for (const n of bNets)
    if (!aNets.has(n))
      out.push({
        section: 'networking',
        label: `Shared network ${n}`,
        kind: 'removed',
        before: 'attached',
        after: null,
        impact: 'live',
      })

  // compared as they act (a capability list only reordered is no change), shown as they are stored
  const bAdvanced = advancedOf(before)
  const aAdvanced = advancedOf(after)
  for (const key of Object.keys(ADVANCED_LABELS) as (keyof ServiceSpec['advanced'])[]) {
    if (deepEqual(bAdvanced[key], aAdvanced[key])) continue
    push({
      section: 'advanced',
      label: ADVANCED_LABELS[key] ?? key,
      before: describeAdvanced(key, before.advanced),
      after: describeAdvanced(key, after.advanced),
      impact: 'restart',
    })
  }

  // which services start first and stop after it: nothing of the container changes
  const bDeps = dependsOnOf(before)
  const aDeps = dependsOnOf(after)
  if (!deepEqual(bDeps, aDeps))
    push({ section: 'dependsOn', label: 'Depends on', before: fmt(bDeps), after: fmt(aDeps), impact: 'live' })
  return out
}

/**
 * What a staged new service is created with, as added entries: its source, then everything diffSpecs finds against
 * a fresh service of the same source (deploy settings, resources with one entry per ulimit, port mappings, HTTP
 * addresses, mounts, networking, advanced), in diffSpecs' order. Variables are one entry with their number, never their
 * values.
 */
export function describeNewService(spec: ServiceSpec, ctx: DiffContext = {}): SpecChange[] {
  const added = (c: Omit<SpecChange, 'kind' | 'before' | 'impact'>): SpecChange => ({
    ...c,
    kind: 'added',
    before: null,
    impact: 'restart',
  })
  const src = spec.source
  // a fresh service of the same source with the default build settings, so a custom root directory, Dockerfile or
  // build target is listed too (the Source entry below says the rest)
  const fresh = defaultSpec(
    src.type === 'github' ? { ...src, rootDir: '', dockerfile: 'Dockerfile', target: '' } : src,
  )
  const settings = diffSpecs(fresh, { ...spec, variables: {} }, ctx)
    .filter((c) => !(c.section === 'source' && c.label === 'Source'))
    .map(added)
  const vars = Object.values(spec.variables)
  if (vars.length) {
    const secrets = vars.filter((v) => v.secret).length
    // where diffSpecs lists variables: after the build settings, deploy settings and resources, which come first
    const at =
      settings.findLastIndex(
        (c) => c.section === 'source' || c.section === 'deploy' || c.section === 'resources',
      ) + 1
    settings.splice(
      at,
      0,
      added({
        section: 'variables',
        label: 'Variables',
        after: secrets ? `${vars.length} (${secrets} secret)` : String(vars.length),
      }),
    )
  }
  return [added({ section: 'source', label: 'Source', after: describeSource(spec.source) }), ...settings]
}

/**
 * Host devices (a USB dongle, a serial port), or every one of them when privileged: an app often claims a device for
 * itself, so a second container cannot open it while the first one runs. GPUs too: two containers would share one's
 * memory, and the new one may not start for want of it.
 */
const holdsDevices = (spec: ServiceSpec): boolean =>
  spec.advanced.devices.length > 0 || spec.advanced.privileged || hasGpus(spec.advanced.gpus)

/**
 * A new container can start next to the old one only when they would not fight over host ports (it has no port
 * mappings), mounted data or devices. `prev`, the spec of the container it replaces: one with devices holds them
 * until it stops.
 */
export function canStartFirst(spec: ServiceSpec, prev?: ServiceSpec | null): boolean {
  return (
    spec.networking.mode === 'bridge' &&
    spec.ports.length === 0 &&
    spec.mounts.length === 0 &&
    !holdsDevices(spec) &&
    !(prev && holdsDevices(prev))
  )
}

export function chooseStrategy(
  needsNewContainer: boolean,
  next: ServiceSpec,
  prev?: ServiceSpec | null,
): DeployStrategy {
  if (!needsNewContainer) return 'live'
  return canStartFirst(next, prev) ? 'start-first' : 'recreate'
}
