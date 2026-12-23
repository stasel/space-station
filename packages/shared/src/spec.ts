import { z } from 'zod'
import { CAP_NAME_RE } from './capabilities.ts'
import { GPU_ID_HINT, isGpuId, MAX_GPU_COUNT, MAX_GPU_IDS } from './gpus.ts'
import { envKeySchema, idSchema, SLUG_HINT, SLUG_RE, slugSchema, subdomainSchema } from './ids.ts'
import { ABS_PATH_MAX, absPathProblem, cleanAbsPath, pathTemplateProblem } from './paths.ts'
import { REFERENCE_RE } from './variables.ts'

export const portNumberSchema = z.number().int().min(1).max(65535)

/** A path checked by a rule of paths.ts (absPathProblem, or pathTemplateProblem for one with references). */
const pathSchema = (problemOf: (path: string) => string | null) =>
  z
    .string()
    .max(ABS_PATH_MAX)
    .superRefine((p, ctx) => {
      // the rules have the length too, which is said above
      const message = p.length > ABS_PATH_MAX ? null : problemOf(p)
      if (message) ctx.addIssue({ code: 'custom', message })
    })

const absPath = pathSchema(absPathProblem)

/**
 * A mount's path as the settings hold it: an absolute path, or one with `${{…}}` references
 * (`${{global.STORAGE_ROOT}}/media`), whose resolved path a deploy checks (templates.ts). What is written around the
 * references is checked as absPath does.
 */
const absPathTemplate = pathSchema(pathTemplateProblem)

const relPath = z
  .string()
  .max(512)
  .refine(
    (p) => !p.startsWith('/') && !p.split('/').includes('..') && !p.includes('\0'),
    'Use a path inside the repository',
  )

// ── Source ────────────────────────────────────────────────────────────────────

const IMAGE_REF_RE = /^[a-z0-9][a-z0-9._\-/:@]*$/i

/** An image reference Docker can pull: what an image name resolves to. */
export const imageRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(IMAGE_REF_RE, 'Not a valid image reference')

/**
 * An image name as the settings hold it: an image reference, or one with `${{…}}` references
 * (`nginx:${{global.NGINX_VERSION}}`), which a deploy resolves and checks as imageRefSchema (templates.ts). What is
 * written around the references must fit an image reference, each reference standing for a name.
 */
export const imageTemplateSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((t) => IMAGE_REF_RE.test(t.replace(REFERENCE_RE, 'x')), 'Not a valid image reference')

export const imageSourceSchema = z.object({
  type: z.literal('image'),
  image: imageTemplateSchema,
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
  field: 'healthTimeoutSeconds' | 'workingDir'
  message: string
}

/**
 * What can never deploy in a service's deploy settings (none: they are valid). serviceSpecSchema and the editor share
 * it. Not a refinement of deploySchema: a stored spec must always load, so a rule added later never makes one
 * unreadable.
 */
export function deployIssues(
  d: Pick<DeploySettings, 'healthcheck' | 'healthTimeoutSeconds' | 'workingDir'>,
): DeployIssue[] {
  const out: DeployIssue[] = []
  // Docker refuses it when it creates the container, which for many services is after the old one has stopped
  if (d.workingDir && !d.workingDir.startsWith('/'))
    out.push({ field: 'workingDir', message: 'Use an absolute path starting with /' })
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

/**
 * The least memory Docker takes for a limit or a reservation, in MB: it refuses less, at create and at `docker update`
 * alike ("Minimum memory limit allowed is 6MB", "Minimum memory reservation allowed is 6MB").
 */
export const MIN_MEMORY_MB = 6
/** What the spec says of a memory limit or reservation under MIN_MEMORY_MB; the Resources section says it too. */
export const MIN_MEMORY_MESSAGE = `Docker needs at least ${MIN_MEMORY_MB} MB`
/** 4 TB: the largest memory limit or reservation a spec takes. */
export const MAX_MEMORY_MB = 4_194_304
const memoryMbSchema = z.number().int().min(MIN_MEMORY_MB, MIN_MEMORY_MESSAGE).max(MAX_MEMORY_MB)

export const resourcesSchema = z.object({
  cpus: z.number().positive().max(1024).nullable().default(null),
  memoryMb: memoryMbSchema.nullable().default(null),
  memoryReservationMb: memoryMbSchema.nullable().default(null),
  allowSwap: z.boolean().default(false),
  pidsLimit: z.number().int().min(1).max(4_194_304).nullable().default(null),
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
 * resourcesSchema: a stored spec must always load, so a rule added later never makes one unreadable.
 */
export function resourceIssues(r: Pick<Resources, 'memoryMb' | 'memoryReservationMb'>): ResourceIssue[] {
  const out: ResourceIssue[] = []
  if (r.memoryMb !== null && r.memoryReservationMb !== null && r.memoryReservationMb > r.memoryMb)
    out.push({ field: 'memoryReservationMb', message: 'The reservation cannot be above the memory limit' })
  return out
}

// ── Variables ─────────────────────────────────────────────────────────────────

export const variableSchema = z.object({
  value: z.string().max(65_536),
  secret: z.boolean().default(false),
  /** Also pass to `docker buildx build` (as --build-arg, or --secret when secret). GitHub sources only. */
  buildArg: z.boolean().default(false),
})
export const variablesSchema = z.record(envKeySchema, variableSchema)

// ── Ports and HTTP addresses ──────────────────────────────────────────────────

export const portProtocolSchema = z.enum(['tcp', 'udp'])

/**
 * Where a host port listens. '' = the server LAN IP from Settings. 0.0.0.0 publishes on every interface (and bypasses
 * ufw).
 */
export const hostIpSchema = z.union([z.literal(''), z.ipv4(), z.ipv6()])

/**
 * A port published on the server: clients reach `hostIp:hostPort` and Docker forwards to `containerPort` (a port
 * mapping). Services in the same project or on a shared network reach every port of the container without one. In
 * host network mode the container has no ports of its own: a mapping there names a port its app opens on the server
 * itself, so `hostPort` equals `containerPort` and `hostIp` is not used (serviceSpecSchema checks).
 */
export const portMappingSchema = z.object({
  containerPort: portNumberSchema,
  protocol: portProtocolSchema.default('tcp'),
  hostPort: portNumberSchema,
  hostIp: hostIpSchema.default(''),
})

/**
 * An HTTP address: a hostname on one of the domains (`subdomain` of `domainId`, `@` for the domain itself) that the
 * proxy serves over HTTP and HTTPS and forwards to `containerPort`. HTTP runs over TCP, so the port is a TCP port.
 * The code calls these routes; "address" means an IP there.
 */
export const httpRouteSchema = z.object({
  domainId: idSchema,
  subdomain: subdomainSchema,
  containerPort: portNumberSchema,
  /**
   * The proxy reads each request body in full (up to REQUEST_BUFFER_MB) before it passes the request on, as nginx does
   * by default; otherwise it streams the body. For apps that answer before they have read an upload: once the answer
   * is out the proxy ends the request, so the browser stops sending and takes the upload as done (a speed test then
   * measures far more than the network can carry). It holds the bodies in memory, so it is off unless asked for.
   */
  bufferRequests: z.boolean().default(false),
  /**
   * Browsers are offered HTTP/3 (QUIC) for this hostname. Turned off, the proxy tells them to forget it (`Alt-Svc:
   * clear`), and they stay on HTTP/2 over TCP: browsers report upload progress over HTTP/3 too early for a speed test
   * to measure. Only HTTPS domains offer HTTP/3.
   */
  http3: z.boolean().default(true),
})

/** How much of each request body the proxy holds before it passes the request on, for `bufferRequests`. */
export const REQUEST_BUFFER_MB = 64

/** An HTTP address's proxy options that differ from the defaults, in words: "buffers uploads, no HTTP/3", or ''. */
export function routeOptionsText(r: Pick<HttpRoute, 'bufferRequests' | 'http3'>): string {
  return [r.bufferRequests && 'buffers uploads', r.http3 === false && 'no HTTP/3'].filter(Boolean).join(', ')
}

/** Most port mappings one service can list; checked on input (services.create, services.update), not when loading. */
export const MAX_PORTS = 64
/** How many services one service can depend on. */
export const MAX_DEPENDENCIES = 64
/** Most HTTP addresses one service can list; checked on input, like MAX_PORTS. */
export const MAX_ROUTES = 64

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

/**
 * The ports the image of a service declares (EXPOSE), as `ports.exposed` reads them from an image already on the server
 * (it never pulls): grouped like `groupExposedPorts`, with the image they come from or why there is none.
 */
export interface ImageExposedPorts {
  ports: ExposedPort[]
  ranges: ExposedRange[]
  /** The image they were read from; null when there is none on the server to read (`reason` says why). */
  image: {
    /**
     * 'deployment': the image the active deployment runs, which an apply of the same source keeps; 'local': the copy
     * Docker has of the image the settings name (a new or changed source, or the deployment's image is gone).
     */
    origin: 'local' | 'deployment'
    /** The reference the settings name; for a GitHub build, the tag Space station gave it. */
    ref: string | null
    /** Docker's image id (sha256:…). */
    id: string
    /** The commit a GitHub build was made from. */
    commit: string | null
  } | null
  /**
   * Why `image` is null: 'no-image', the service has no readable settings to name one; 'not-pulled', the image the
   * settings name is not on the server and the active deployment runs another one or none; 'not-built', a GitHub
   * source the active deployment did not build (not deployed yet, or a staged change to another repository or
   * Dockerfile), or whose build is gone. Null when `image` is set.
   */
  reason: 'no-image' | 'not-pulled' | 'not-built' | null
}

// ── Mounts ────────────────────────────────────────────────────────────────────

/** The longest volume name the settings hold with `${{…}}` references in it; what it resolves to is a slug. */
export const VOLUME_TEMPLATE_MAX = 256

/**
 * What is wrong with a volume name as the settings hold it, in words; null when nothing: a slug, or one with
 * `${{…}}` references (`${{SPACE_STATION_PROJECT}}-data`) where what is written around them fits a slug, each
 * reference standing for a name. What it resolves to is checked as a slug when deploying.
 */
export function volumeTemplateProblem(name: string): string | null {
  if (name.length > VOLUME_TEMPLATE_MAX) return `Use at most ${VOLUME_TEMPLATE_MAX} characters`
  return SLUG_RE.test(name.replace(REFERENCE_RE, 'x')) ? null : SLUG_HINT
}

export const volumeMountSchema = z.object({
  type: z.literal('volume'),
  /**
   * A volume of the server, by name: any service of any project that names it mounts the same one. Its files are the
   * folder `volumes/<volume>` in Space station's data folder; the Docker volume is `<prefix>_<volume>`. It may have
   * `${{…}}` references, resolved when deploying (templates.ts).
   */
  volume: z.string().superRefine((v, ctx) => {
    const problem = volumeTemplateProblem(v)
    if (problem) ctx.addIssue({ code: 'custom', message: problem })
  }),
  target: absPathTemplate,
  readOnly: z.boolean().default(false),
})

export const bindMountSchema = z.object({
  type: z.literal('bind'),
  source: absPathTemplate,
  target: absPathTemplate,
  readOnly: z.boolean().default(false),
})

export const mountSchema = z.discriminatedUnion('type', [volumeMountSchema, bindMountSchema])

// ── Networking / advanced ─────────────────────────────────────────────────────

export const networkingSchema = z.object({
  mode: z.enum(['bridge', 'host']).default('bridge'),
  /** Shared network slugs this service joins (besides its project network). */
  shared: z.array(slugSchema).max(16).default([]),
})

/**
 * Any well-formed capability name, not only those the catalog lists (capabilities.ts): a name for a newer kernel and
 * Docker keeps working, and a stored one keeps loading as it was written. `CAP_ALL` is refused with a message of its
 * own (CAP_NAME_RE refuses it too): Docker knows every capability only as `ALL`.
 */
const capName = z
  .string()
  .refine((n) => n !== 'CAP_ALL', {
    message: 'Write ALL for every capability: Docker does not know CAP_ALL',
    abort: true,
  })
  .regex(CAP_NAME_RE, 'Capability names look like NET_ADMIN')

/** A supplementary group as Docker takes it: a name in the image's /etc/group, or a number. */
export const GROUP_RE = /^[A-Za-z0-9._-]{1,32}$/

/**
 * The GPUs a container gets through Docker's device requests, as `docker run --gpus` asks for them (gpus.ts): none, all
 * of them, a number (Docker's NVIDIA driver takes the first ones), or the ones named.
 */
export const gpusSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('off') }),
  z.object({ type: z.literal('all') }),
  z.object({ type: z.literal('count'), count: z.number().int().min(1).max(MAX_GPU_COUNT) }),
  z.object({
    type: z.literal('ids'),
    ids: z
      .array(z.string().refine(isGpuId, GPU_ID_HINT))
      .min(1, 'Choose at least one GPU')
      .max(MAX_GPU_IDS)
      .refine((ids) => new Set(ids).size === ids.length, 'A GPU is listed twice'),
  }),
])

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
  /**
   * Supplementary groups for the container's process, by name (looked up in the image's /etc/group) or by number:
   * e.g. dialout to open a USB serial device as a non-root user, or the host's render group id for /dev/dri.
   */
  groupAdd: z.array(z.string().regex(GROUP_RE, 'Use a group name or number')).max(32).default([]),
  /** GPUs Docker hands out (NVIDIA, CDI). Specs stored before it parse as off. */
  gpus: gpusSchema.default({ type: 'off' }),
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

/**
 * A service's settings as stored and as the engine reads them. Parsing fills the defaults. It never limits how many
 * ports or HTTP addresses a spec has: inputs are checked against MAX_PORTS and MAX_ROUTES (specSectionSchema,
 * services.create), and a stored spec must always load.
 */
export const serviceSpecObject = z.object({
  source: sourceSchema,
  deploy: deploySchema.prefault({}),
  resources: resourcesSchema.prefault({}),
  variables: variablesSchema.default({}),
  ports: z.array(portMappingSchema).default([]),
  routes: z.array(httpRouteSchema).default([]),
  mounts: z.array(mountSchema).max(64).default([]),
  networking: networkingSchema.prefault({}),
  advanced: advancedSchema.prefault({}),
  /**
   * The services of the same project this one needs, by slug (Compose's `depends_on`): starting this service starts
   * them first, stopping one of them stops this service first, and an apply deploys them first (dependencies.ts).
   * Nothing of the container depends on it, so a change is applied live. Specs stored before it parse with none.
   */
  dependsOn: z.array(slugSchema).max(MAX_DEPENDENCIES).default([]),
})

/** The host side of a mapping: in host network mode the address is not used, so only the port and protocol. */
const hostPortKey = (m: PortMapping, hostNetwork: boolean) =>
  hostNetwork ? `${m.hostPort}/${m.protocol}` : `${m.hostIp}:${m.hostPort}/${m.protocol}`

/**
 * A port mapping that breaks portMappingIssues' rules: its index in the list, why as the server says it (`message`),
 * and the same in a few words (`short`: `use 5432 as the host port`), for a list that names the mapping and says the
 * rule once.
 */
export interface PortMappingIssue {
  index: number
  message: string
  short: string
}

/**
 * Why port mappings cannot be staged together in a network mode: in host network mode the app opens its ports on the
 * server itself, so a host port must be its container port; and a host port (per address and protocol, without the
 * address in host network mode) used twice. serviceSpecSchema checks them, and the Networks section of a service says
 * them before host network mode is staged on mappings made for bridge mode.
 */
export function portMappingIssues(ports: readonly PortMapping[], hostNetwork: boolean): PortMappingIssue[] {
  const out: PortMappingIssue[] = []
  const hostPorts = new Set<string>()
  ports.forEach((m, index) => {
    if (hostNetwork && m.hostPort !== m.containerPort) {
      const short = `use ${m.containerPort} as the host port`
      out.push({
        index,
        short,
        message: `In host network mode the app opens its ports on the server itself: ${short} too`,
      })
    }
    const key = hostPortKey(m, hostNetwork)
    if (hostPorts.has(key)) {
      out.push({
        index,
        short: `host port ${m.hostPort}/${m.protocol} is used twice`,
        message: `Host port ${m.hostPort}/${m.protocol} is used twice`,
      })
    }
    hostPorts.add(key)
  })
  return out
}

/** What Docker says of the container path `/`, before it creates anything: a mount goes on a path inside. */
export const ROOT_TARGET_MESSAGE = 'Docker cannot mount on /: use a path below it'

/** The rules a spec must pass to be staged or deployed, on top of the shape serviceSpecObject parses. */
export const serviceSpecSchema = serviceSpecObject.superRefine((spec, ctx) => {
  for (const issue of portMappingIssues(spec.ports, spec.networking.mode === 'host'))
    ctx.addIssue({ code: 'custom', path: ['ports', issue.index, 'hostPort'], message: issue.message })
  /** subdomain@domainId → the container port it goes to: the proxy routes a hostname to one port only. */
  const hostnames = new Map<string, number>()
  spec.routes.forEach((r, i) => {
    const key = `${r.subdomain}@${r.domainId}`
    const first = hostnames.get(key)
    if (first === undefined) hostnames.set(key, r.containerPort)
    else
      ctx.addIssue({
        code: 'custom',
        path: ['routes', i, 'subdomain'],
        message:
          first === r.containerPort
            ? 'This hostname is listed twice'
            : `This hostname already goes to port ${first}`,
      })
  })
  for (const issue of resourceIssues(spec.resources))
    ctx.addIssue({ code: 'custom', path: ['resources', issue.field], message: issue.message })
  for (const issue of deployIssues(spec.deploy))
    ctx.addIssue({ code: 'custom', path: ['deploy', issue.field], message: issue.message })
  const targets = new Set<string>()
  const mount = (target: string, path: (string | number)[]) => {
    // the path Docker uses (it cleans them): /a//b/./c/ is /a/b/c, and absPath rules out ..
    const t = cleanAbsPath(target)
    if (t === '/') {
      ctx.addIssue({ code: 'custom', path, message: ROOT_TARGET_MESSAGE })
      return
    }
    if (targets.has(t)) ctx.addIssue({ code: 'custom', path, message: `${t} is mounted twice` })
    targets.add(t)
  }
  for (const [i, m] of spec.mounts.entries()) mount(m.target, ['mounts', i, 'target'])
  // Docker silently mounts a tmpfs over a volume or bind mount on its path: the data would go to memory instead
  for (const [i, t] of spec.advanced.tmpfs.entries()) mount(t.target, ['advanced', 'tmpfs', i, 'target'])
  // Docker takes only an address, or its own word for the server's, after the name
  for (const [i, line] of spec.advanced.extraHosts.entries()) {
    const address = line.slice(line.indexOf(':') + 1)
    if (address !== 'host-gateway' && !hostIpSchema.safeParse(address).success)
      ctx.addIssue({
        code: 'custom',
        path: ['advanced', 'extraHosts', i],
        message: `${address} is not an IP address: use one, or host-gateway for the server`,
      })
  }
  const deps = new Set<string>()
  spec.dependsOn.forEach((slug, i) => {
    if (deps.has(slug))
      ctx.addIssue({ code: 'custom', path: ['dependsOn', i], message: `${slug} is listed twice` })
    deps.add(slug)
  })
})

/**
 * The hostname of a service that counts as its own: SPACE_STATION_PUBLIC_DOMAIN and the Host header of the HTTP
 * health check. The first HTTP address listed; the order of the others changes nothing.
 */
export function primaryRoute(spec: Pick<ServiceSpec, 'routes'>): HttpRoute | null {
  return spec.routes[0] ?? null
}

export type ServiceSpec = z.output<typeof serviceSpecObject>
export type ServiceSpecInput = z.input<typeof serviceSpecObject>
export type Source = z.output<typeof sourceSchema>
export type GithubSource = z.output<typeof githubSourceSchema>
export type DeploySettings = z.output<typeof deploySchema>
export type Resources = z.output<typeof resourcesSchema>
export type Ulimit = z.output<typeof ulimitSchema>
export type Variable = z.output<typeof variableSchema>
export type Variables = Record<string, Variable>
export type PortMapping = z.output<typeof portMappingSchema>
export type HttpRoute = z.output<typeof httpRouteSchema>
export type PortProtocol = z.output<typeof portProtocolSchema>
export type Mount = z.output<typeof mountSchema>
export type Networking = z.output<typeof networkingSchema>
export type Advanced = z.output<typeof advancedSchema>
export type Gpus = z.output<typeof gpusSchema>
export type Healthcheck = z.output<typeof healthcheckSchema>

/** One settings section of a service, edited and staged independently from the UI. */
export const specSectionSchema = z.discriminatedUnion('section', [
  z.object({ section: z.literal('source'), value: sourceSchema }),
  z.object({ section: z.literal('deploy'), value: deploySchema }),
  z.object({ section: z.literal('resources'), value: resourcesSchema }),
  z.object({ section: z.literal('ports'), value: z.array(portMappingSchema).max(MAX_PORTS) }),
  z.object({ section: z.literal('routes'), value: z.array(httpRouteSchema).max(MAX_ROUTES) }),
  z.object({ section: z.literal('mounts'), value: z.array(mountSchema).max(64) }),
  z.object({ section: z.literal('networking'), value: networkingSchema }),
  z.object({ section: z.literal('advanced'), value: advancedSchema }),
  z.object({ section: z.literal('dependsOn'), value: z.array(slugSchema).max(MAX_DEPENDENCIES) }),
])

export function defaultSpec(source: Source): ServiceSpec {
  return serviceSpecObject.parse({ source })
}
