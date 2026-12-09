import { z } from 'zod'
import { envKeySchema, idSchema, slugSchema, subdomainSchema } from './ids.ts'

export const portNumberSchema = z.number().int().min(1).max(65535)

const absPath = z
  .string()
  .max(1024)
  .regex(/^\/[^\0]*$/, 'Use an absolute path starting with /')
  .refine((p) => !p.split('/').includes('..'), 'Path may not contain ..')

const relPath = z
  .string()
  .max(512)
  .refine(
    (p) => !p.startsWith('/') && !p.split('/').includes('..') && !p.includes('\0'),
    'Use a path inside the repository',
  )

// ── Source ────────────────────────────────────────────────────────────────────

export const imageRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9._\-/:@]*$/i, 'Not a valid image reference')

export const imageSourceSchema = z.object({
  type: z.literal('image'),
  image: imageRefSchema,
})

export const githubSourceSchema = z.object({
  type: z.literal('github'),
  repo: z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, 'Use owner/name'),
  branch: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\s~^:?*[\\]+$/, 'Not a valid branch name'),
  /** Pinned commit (full SHA). null = the branch head at deploy time. */
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}$/, 'Use the full 40-character commit SHA')
    .nullable()
    .default(null),
  rootDir: relPath.default(''),
  dockerfile: relPath.refine((p) => p.trim() !== '', 'Name the Dockerfile').default('Dockerfile'),
  target: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9._-]*$/)
    .default(''),
})

export const sourceSchema = z.discriminatedUnion('type', [imageSourceSchema, githubSourceSchema])

/**
 * A GitHub user or organisation name as GitHub allows it: 1-39 letters, digits and single hyphens, not starting or
 * ending with one. Stricter than the owner part of `repo`: it only decides whether the Repository field asks GitHub
 * for an owner's repositories, so a repository of an owner outside it can still be typed in full.
 */
export const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/
export const githubOwnerSchema = z.string().regex(GITHUB_OWNER_RE, 'Not a GitHub user or organisation name')

/** owner/name from "owner/name", a github.com URL (any page of the repository) or an SSH remote; null if none. */
export function parseGithubRepo(input: string): string | null {
  const s = input.trim()
  const m =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+)/i.exec(s) ??
    /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)\/?$/i.exec(s) ??
    /^([^/\s:]+)\/([^/\s]+)$/.exec(s)
  if (!m?.[1] || !m[2]) return null
  const repo = `${m[1]}/${m[2].replace(/\.git$/i, '')}`
  return githubSourceSchema.shape.repo.safeParse(repo).success ? repo : null
}

// ── Deploy ────────────────────────────────────────────────────────────────────

export const healthcheckSchema = z.discriminatedUnion('type', [
  /** Healthy once the container has run this long without restarting. */
  z.object({ type: z.literal('uptime'), seconds: z.number().int().min(0).max(600).default(5) }),
  /** An HTTP GET from inside the container's network namespace must answer 2xx/3xx. */
  z.object({
    type: z.literal('http'),
    port: portNumberSchema,
    path: z.string().startsWith('/').max(1024).default('/'),
  }),
  /** Wait for the image's own HEALTHCHECK. */
  z.object({ type: z.literal('image') }),
  /** A command run inside the container (becomes the container's HEALTHCHECK). */
  z.object({
    type: z.literal('command'),
    command: z.array(z.string()).min(1),
    intervalSeconds: z.number().int().min(1).max(300).default(10),
  }),
])

export const restartPolicies = ['unless-stopped', 'always', 'on-failure', 'no'] as const

export const deploySchema = z.object({
  /** null = the image's default. */
  command: z.array(z.string()).nullable().default(null),
  entrypoint: z.array(z.string()).nullable().default(null),
  user: z.string().max(128).default(''),
  workingDir: z.string().max(1024).default(''),
  restartPolicy: z.enum(restartPolicies).default('unless-stopped'),
  maxRetries: z.number().int().min(0).max(1000).default(0),
  stopTimeoutSeconds: z.number().int().min(0).max(3600).default(30),
  stopSignal: z
    .string()
    .max(16)
    .regex(/^[A-Z0-9+]*$/)
    .default(''),
  init: z.boolean().default(false),
  healthcheck: healthcheckSchema.prefault({ type: 'uptime' }),
  healthTimeoutSeconds: z.number().int().min(10).max(3600).default(120),
  /** After the health check passes, keep watching for crashes this long before the deployment counts. */
  watchSeconds: z.number().int().min(0).max(600).default(30),
})

export interface DeployIssue {
  field: 'healthTimeoutSeconds'
  message: string
}

/**
 * What can never deploy in a service's deploy settings (none: they are valid). serviceSpecSchema and the editor share
 * it. Not a refinement of deploySchema: stored specs and deployment snapshots, saved before the rule, must keep
 * loading.
 */
export function deployIssues(d: Pick<DeploySettings, 'healthcheck' | 'healthTimeoutSeconds'>): DeployIssue[] {
  const out: DeployIssue[] = []
  const hc = d.healthcheck
  // the health gate gives up after healthTimeoutSeconds: an uptime check that long or longer never passes
  if (hc.type === 'uptime' && hc.seconds >= d.healthTimeoutSeconds)
    out.push({
      field: 'healthTimeoutSeconds',
      message: `Give up after (${d.healthTimeoutSeconds}s) must be longer than the ${hc.seconds}s of uptime the health check waits for`,
    })
  return out
}

// ── Resources ─────────────────────────────────────────────────────────────────

/** The process limits (setrlimit) Docker can set in a container, by their `docker run --ulimit` names. */
export const ULIMIT_NAMES = [
  'core',
  'cpu',
  'data',
  'fsize',
  'locks',
  'memlock',
  'msgqueue',
  'nice',
  'nofile',
  'nproc',
  'rss',
  'rtprio',
  'rttime',
  'sigpending',
  'stack',
] as const
export type UlimitName = (typeof ULIMIT_NAMES)[number]

/** A ulimit of -1: no limit (RLIM_INFINITY). */
export const ULIMIT_UNLIMITED = -1
/** Open files: the kernel refuses more than fs.nr_open (1048576 unless raised), "unlimited" included. */
export const NOFILE_MIN = 64
export const NOFILE_MAX = 1_048_576

export interface UlimitIssue {
  field: 'soft' | 'hard'
  message: string
}

/** Whether a soft limit is above its hard limit, -1 being unlimited. */
const softAboveHard = (soft: number, hard: number) =>
  hard !== ULIMIT_UNLIMITED && (soft === ULIMIT_UNLIMITED || soft > hard)

/**
 * What is wrong with a ulimit's values, by field (none: it is valid). The schema and the editor share it, so NaN (a
 * field with invalid text) gets a message too.
 */
export function ulimitIssues(u: { name: UlimitName; soft: number; hard: number }): UlimitIssue[] {
  const out: UlimitIssue[] = []
  const nofile = u.name === 'nofile'
  for (const field of ['soft', 'hard'] as const) {
    const v = u[field]
    if (!Number.isSafeInteger(v) || v < ULIMIT_UNLIMITED)
      out.push({
        field,
        message: nofile
          ? `Enter ${NOFILE_MIN} to ${NOFILE_MAX}`
          : 'Enter a whole number, or -1 for unlimited',
      })
    else if (nofile && (v < NOFILE_MIN || v > NOFILE_MAX))
      out.push({
        field,
        message:
          v === ULIMIT_UNLIMITED
            ? `Open files cannot be unlimited; enter ${NOFILE_MIN} to ${NOFILE_MAX}`
            : `Enter ${NOFILE_MIN} to ${NOFILE_MAX}`,
      })
  }
  if (out.length === 0 && softAboveHard(u.soft, u.hard))
    out.push({ field: 'soft', message: 'The soft limit cannot be above the hard limit' })
  return out
}

export const ulimitSchema = z
  .object({ name: z.enum(ULIMIT_NAMES), soft: z.number(), hard: z.number() })
  .superRefine((u, ctx) => {
    for (const issue of ulimitIssues(u))
      ctx.addIssue({ code: 'custom', path: [issue.field], message: issue.message })
  })

export const ulimitsSchema = z
  .array(ulimitSchema)
  .max(ULIMIT_NAMES.length)
  .superRefine((list, ctx) => {
    const seen = new Set<string>()
    list.forEach((u, i) => {
      if (seen.has(u.name))
        ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `Ulimit ${u.name} is listed twice` })
      seen.add(u.name)
    })
  })

const resourcesObject = z.object({
  cpus: z.number().positive().max(1024).nullable().default(null),
  memoryMb: z.number().int().min(6).max(4_194_304).nullable().default(null),
  memoryReservationMb: z.number().int().min(1).max(4_194_304).nullable().default(null),
  allowSwap: z.boolean().default(false),
  pidsLimit: z.number().int().min(1).max(4_194_304).nullable().default(null),
  /**
   * @deprecated The open-files limit (soft = hard) of specs from before `ulimits`. Parsing moves it into `ulimits`,
   * so a parsed spec never has it; read resourceUlimits().
   */
  nofile: z.number().int().min(NOFILE_MIN).max(NOFILE_MAX).nullable().optional(),
  shmSizeMb: z.number().int().min(1).max(1_048_576).nullable().default(null),
  /** Process limits in the container, at most one per name. They need a new container to change. */
  ulimits: ulimitsSchema.default([]),
})

export interface ResourceIssue {
  field: 'memoryReservationMb'
  message: string
}

/**
 * What Docker refuses in a service's resources on any host (none: they are valid); the CPU count is checked against
 * the server when the change is reviewed. serviceSpecSchema and the editor share it. Not a refinement of
 * resourcesObject: stored specs and deployment snapshots, saved before the rule, must keep loading.
 */
export function resourceIssues(r: Pick<Resources, 'memoryMb' | 'memoryReservationMb'>): ResourceIssue[] {
  const out: ResourceIssue[] = []
  if (r.memoryMb !== null && r.memoryReservationMb !== null && r.memoryReservationMb > r.memoryMb)
    out.push({ field: 'memoryReservationMb', message: 'The reservation cannot be above the memory limit' })
  return out
}

/** Resources; a legacy `nofile` becomes the nofile ulimit (stored specs, drafts and snapshots load unchanged). */
export const resourcesSchema = resourcesObject.transform(
  ({ nofile, ...r }): Resources => ({ ...r, ulimits: resourceUlimits({ nofile, ulimits: r.ulimits }) }),
)

/**
 * A service's ulimits. Specs from before ulimits had only the open-files limit, in `nofile`: parsing moves it into
 * the list, and here it counts for a spec built without parsing, unless the list names nofile itself.
 */
export function resourceUlimits(r: Pick<Resources, 'nofile' | 'ulimits'>): Ulimit[] {
  const legacy = r.nofile ?? null
  if (legacy === null || r.ulimits.some((u) => u.name === 'nofile')) return r.ulimits
  return [...r.ulimits, { name: 'nofile', soft: legacy, hard: legacy }]
}

// ── Variables ─────────────────────────────────────────────────────────────────

export const variableSchema = z.object({
  value: z.string().max(65_536),
  secret: z.boolean().default(false),
  /** Also pass to `docker buildx build` (as --build-arg, or --secret when secret). GitHub sources only. */
  buildArg: z.boolean().default(false),
})
export const variablesSchema = z.record(envKeySchema, variableSchema)

// ── Ports ─────────────────────────────────────────────────────────────────────

export const proxyRouteSchema = z.object({
  domainId: idSchema,
  subdomain: subdomainSchema,
})

export const hostBindingSchema = z.object({
  hostPort: portNumberSchema,
  /** '' = the server LAN IP from Settings. 0.0.0.0 publishes on every interface (and bypasses ufw). */
  hostIp: z.union([z.literal(''), z.ipv4(), z.ipv6()]).default(''),
})

export const portSpecSchema = z.object({
  containerPort: portNumberSchema,
  protocol: z.enum(['tcp', 'udp']).default('tcp'),
  name: z.string().max(64).default(''),
  /** Hostnames that Caddy tunnels (HTTP/HTTPS) to this port. Empty = not proxied. */
  proxy: z.array(proxyRouteSchema).max(20).default([]),
  /** Publish on the host for TCP/UDP clients. null = not published. */
  host: hostBindingSchema.nullable().default(null),
})

/** Most ports one service can list. */
export const MAX_PORTS = 64

export interface ExposedPort {
  port: number
  protocol: 'tcp' | 'udp'
}

export interface ExposedRange {
  start: number
  end: number
  protocol: 'tcp' | 'udp'
}

/** This many consecutive ports or more count as a range (EXPOSE 49152-65535/udp) instead of single ports. */
export const EXPOSED_RANGE_MIN = 5

/**
 * An image's EXPOSE list as single ports and ranges. Docker stores every port of a range as its own entry, so an
 * image can declare thousands. Duplicates and invalid numbers are dropped; both lists are sorted by port.
 */
export function groupExposedPorts(exposed: readonly ExposedPort[]): {
  ports: ExposedPort[]
  ranges: ExposedRange[]
} {
  const ports: ExposedPort[] = []
  const ranges: ExposedRange[] = []
  for (const protocol of ['tcp', 'udp'] as const) {
    const nums = [
      ...new Set(
        exposed
          .filter(
            (p) => p.protocol === protocol && Number.isInteger(p.port) && p.port >= 1 && p.port <= 65535,
          )
          .map((p) => p.port),
      ),
    ].sort((a, b) => a - b)
    let start = 0
    for (let i = 0; i < nums.length; i++) {
      const n = nums[i] as number
      if (nums[i + 1] === n + 1) continue
      const run = nums.slice(start, i + 1)
      if (run.length >= EXPOSED_RANGE_MIN) ranges.push({ start: run[0] as number, end: n, protocol })
      else for (const port of run) ports.push({ port, protocol })
      start = i + 1
    }
  }
  // stable: tcp stays before udp on the same port
  ports.sort((a, b) => a.port - b.port)
  ranges.sort((a, b) => a.start - b.start)
  return { ports, ranges }
}

// ── Mounts ────────────────────────────────────────────────────────────────────

export const volumeMountSchema = z.object({
  type: z.literal('volume'),
  /** Volume slug within the project; the Docker volume is <project>_<volume>. */
  volume: slugSchema,
  target: absPath,
  readOnly: z.boolean().default(false),
})

export const bindMountSchema = z.object({
  type: z.literal('bind'),
  source: absPath,
  target: absPath,
  readOnly: z.boolean().default(false),
})

export const mountSchema = z.discriminatedUnion('type', [volumeMountSchema, bindMountSchema])

// ── Networking / advanced ─────────────────────────────────────────────────────

export const networkingSchema = z.object({
  mode: z.enum(['bridge', 'host']).default('bridge'),
  /** Shared network slugs this service joins (besides its project network). */
  shared: z.array(slugSchema).max(16).default([]),
})

const capName = z.string().regex(/^(?:CAP_)?[A-Z_]{2,40}$/, 'Capability names look like NET_ADMIN')

export const advancedSchema = z.object({
  privileged: z.boolean().default(false),
  capAdd: z.array(capName).max(64).default([]),
  capDrop: z.array(capName).max(64).default([]),
  devices: z
    .array(
      z.object({
        hostPath: absPath,
        containerPath: absPath,
        permissions: z
          .string()
          .regex(/^[rwm]{1,3}$/)
          .default('rwm'),
      }),
    )
    .max(32)
    .default([]),
  /** "name:ip" lines, e.g. host.docker.internal:host-gateway */
  extraHosts: z
    .array(z.string().regex(/^[A-Za-z0-9._-]+:[A-Za-z0-9.:_-]+$/, 'Use name:ip'))
    .max(64)
    .default([]),
  tmpfs: z
    .array(z.object({ target: absPath, sizeMb: z.number().int().positive().nullable().default(null) }))
    .max(16)
    .default([]),
  sysctls: z.record(z.string().regex(/^[a-z0-9_.\-/]+$/), z.string().max(256)).default({}),
  labels: z
    .record(
      z
        .string()
        .regex(/^[A-Za-z0-9._\-/]+$/)
        .refine((k) => !k.startsWith('space-station.'), 'Labels starting with space-station. are reserved'),
      z.string().max(4096),
    )
    .default({}),
})

// ── Service spec ──────────────────────────────────────────────────────────────

export const serviceSpecObject = z.object({
  source: sourceSchema,
  deploy: deploySchema.prefault({}),
  resources: resourcesSchema.prefault({}),
  variables: variablesSchema.default({}),
  ports: z.array(portSpecSchema).max(MAX_PORTS).default([]),
  mounts: z.array(mountSchema).max(64).default([]),
  networking: networkingSchema.prefault({}),
  advanced: advancedSchema.prefault({}),
})

export const serviceSpecSchema = serviceSpecObject.superRefine((spec, ctx) => {
  const seenPorts = new Set<string>()
  const seenHostPorts = new Set<string>()
  /** subdomain@domainId → the container port that proxies it: Caddy routes a hostname to one port only. */
  const routes = new Map<string, number>()
  spec.ports.forEach((p, i) => {
    const key = `${p.containerPort}/${p.protocol}`
    if (seenPorts.has(key))
      ctx.addIssue({ code: 'custom', path: ['ports', i], message: `Port ${key} is listed twice` })
    seenPorts.add(key)
    if (p.proxy.length > 0 && p.protocol !== 'tcp')
      ctx.addIssue({ code: 'custom', path: ['ports', i, 'proxy'], message: 'Only TCP ports can be proxied' })
    if (p.host) {
      const hk = `${p.host.hostIp}:${p.host.hostPort}/${p.protocol}`
      if (seenHostPorts.has(hk))
        ctx.addIssue({
          code: 'custom',
          path: ['ports', i, 'host'],
          message: `Host port ${p.host.hostPort} is used twice`,
        })
      seenHostPorts.add(hk)
    }
    p.proxy.forEach((r, j) => {
      const rk = `${r.subdomain}@${r.domainId}`
      const first = routes.get(rk)
      if (first === undefined) routes.set(rk, p.containerPort)
      else
        ctx.addIssue({
          code: 'custom',
          path: ['ports', i, 'proxy', j],
          message:
            first === p.containerPort ? 'Duplicate hostname' : `This hostname already goes to port ${first}`,
        })
    })
  })
  if (spec.networking.mode === 'host' && spec.ports.some((p) => p.host))
    ctx.addIssue({
      code: 'custom',
      path: ['ports'],
      message: 'Host network mode does not use port publishing',
    })
  for (const issue of resourceIssues(spec.resources))
    ctx.addIssue({ code: 'custom', path: ['resources', issue.field], message: issue.message })
  for (const issue of deployIssues(spec.deploy))
    ctx.addIssue({ code: 'custom', path: ['deploy', issue.field], message: issue.message })
  const targets = new Set<string>()
  const mount = (target: string, path: (string | number)[]) => {
    // the path Docker uses (it cleans them): /a//b/./c/ is /a/b/c, and absPath rules out ..
    const t = `/${target
      .split('/')
      .filter((s) => s !== '' && s !== '.')
      .join('/')}`
    if (targets.has(t)) ctx.addIssue({ code: 'custom', path, message: `${t} is mounted twice` })
    targets.add(t)
  }
  for (const [i, m] of spec.mounts.entries()) mount(m.target, ['mounts', i, 'target'])
  // Docker silently mounts a tmpfs over a volume or bind mount on its path: the data would go to memory instead
  for (const [i, t] of spec.advanced.tmpfs.entries()) mount(t.target, ['advanced', 'tmpfs', i, 'target'])
  if (spec.deploy.healthcheck.type === 'http' && spec.networking.mode === 'host') {
    // fine: the probe runs in the host namespace and reaches 127.0.0.1:<port>
  }
})

export type ServiceSpec = z.output<typeof serviceSpecObject>
export type ServiceSpecInput = z.input<typeof serviceSpecObject>
export type Source = z.output<typeof sourceSchema>
export type GithubSource = z.output<typeof githubSourceSchema>
export type ImageSource = z.output<typeof imageSourceSchema>
export type DeploySettings = z.output<typeof deploySchema>
export type Resources = z.output<typeof resourcesObject>
export type Ulimit = z.output<typeof ulimitSchema>
export type Variable = z.output<typeof variableSchema>
export type Variables = Record<string, Variable>
export type PortSpec = z.output<typeof portSpecSchema>
export type ProxyRoute = z.output<typeof proxyRouteSchema>
export type HostBinding = z.output<typeof hostBindingSchema>
export type Mount = z.output<typeof mountSchema>
export type Networking = z.output<typeof networkingSchema>
export type Advanced = z.output<typeof advancedSchema>
export type Healthcheck = z.output<typeof healthcheckSchema>

/** One settings section of a service, edited and staged independently from the UI. */
export const specSectionSchema = z.discriminatedUnion('section', [
  z.object({ section: z.literal('source'), value: sourceSchema }),
  z.object({ section: z.literal('deploy'), value: deploySchema }),
  z.object({ section: z.literal('resources'), value: resourcesSchema }),
  z.object({ section: z.literal('ports'), value: z.array(portSpecSchema).max(MAX_PORTS) }),
  z.object({ section: z.literal('mounts'), value: z.array(mountSchema).max(64) }),
  z.object({ section: z.literal('networking'), value: networkingSchema }),
  z.object({ section: z.literal('advanced'), value: advancedSchema }),
])
export type SpecSection = z.output<typeof specSectionSchema>
export type SpecSectionName = SpecSection['section']

export function defaultSpec(source: Source): ServiceSpec {
  return serviceSpecObject.parse({ source })
}
