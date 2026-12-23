import { posix } from 'node:path'
import {
  ENV_KEY_RE,
  hasReferences,
  hostnameFor,
  routeOptionsText,
  type ServiceSpec,
  sameSpec,
  shortSha,
  splitImageRef,
} from '@space-station/shared'
import { Document, isMap, isScalar, parse, visit } from 'yaml'
import type { App } from '#/app.ts'
import { domainNames, resolvedSecrets, resolveEnv, secretsFor, secretTexts } from '#/core/env.ts'
import { globalSecrets } from '#/core/global-vars.ts'
import { privateDomain, sharedNetwork, volumeName } from '#/core/naming.ts'
import {
  type DeploymentRow,
  deploymentEnv,
  deploymentSettings,
  deploymentSpec,
  getDeployment,
  listServices,
  type Project,
  type Service,
} from '#/core/records.ts'
import { secretValues } from '#/core/specs.ts'
import { containerHostname, gpuDeviceRequests } from '#/engine/spec-to-container.ts'
import { createRedactor } from '#/security/redact.ts'

/**
 * "Export as docker-compose.yml": the escape hatch. It renders what runs now, each service's active
 * deployment (its settings and resolved variables, the image digest or Git commit), as one Compose file, so
 * the same containers can run without the panel. The panel itself never runs Compose.
 *
 * - Every `$` in a value becomes `$$`, so Compose's interpolation can't change any value.
 * - Secret values are left out by default: the file asks for them as ${NAME} from a .env file next to it (see
 *   envNames for NAME). An image name or a mount that reaches one is asked for as a whole, but for the digest Docker
 *   pulled; of the command, the entrypoint, the health check, the labels and the extra hosts only the secret in them
 *   is, and the rest of the text stays (textsOf, cutSecrets). Only the name of a volume stays, and the header says so.
 * - Volumes point at the panel's existing Docker volumes (external), so the data comes along; a comment above each
 *   names its folder.
 * - Each Compose service is named by its private name (web.shop.internal), not its slug: Compose makes the service
 *   name an alias on every network the service joins, shared ones included, and two projects' `db` must never
 *   answer for each other there. The bare slug is an alias on the project's own network only, as in the panel.
 * - The Compose project is <slug>_compose. Slugs never contain "_", so its containers
 *   (<slug>_compose-web.<slug>.internal-1) never clash with the panel's (<project>-<service>-<n>), which may still
 *   exist, stopped.
 * - What Compose can't express (the proxy's hostnames, HTTP health probes, health-gated cutover) is listed in the
 *   header comment instead.
 */
export interface ComposeExport {
  filename: string
  yaml: string
  /**
   * The names the file expects in .env: secret values left out, and build secrets (Compose reads those only
   * from the environment). The header maps each one to its services and variable.
   */
  omittedSecrets: string[]
  /** Services not exported because no deployment of theirs is running (never deployed successfully). */
  skipped: string[]
}

type Json = string | number | boolean | null | Json[] | { [k: string]: Json }

const escapeDollars = (s: string) => s.replaceAll('$', '$$$$')

function escapeDeep(v: Json): Json {
  if (typeof v === 'string') return escapeDollars(v)
  if (Array.isArray(v)) return v.map(escapeDeep)
  if (v && typeof v === 'object') {
    const out: { [k: string]: Json } = {}
    for (const [k, x] of Object.entries(v)) out[k] = escapeDeep(x)
    return out
  }
  return v
}

/** Strings that YAML 1.1 or 1.2 would read as something else (on, yes, 0123, 1e3, null, a: b…) get quoted. */
function ambiguous(s: string): boolean {
  if (s.includes('\n')) return false
  for (const version of ['1.1', '1.2'] as const) {
    try {
      if (typeof parse(s, { version }) !== 'string') return true
    } catch {
      return true
    }
  }
  return false
}

const mb = (n: number) => `${n}m`

/** The image as the panel runs it: pinned to the digest it pulled, e.g. postgres:17@sha256:…. */
function pinnedImage(image: string, repoDigest: string | null): string {
  const pin = repoDigest ? splitImageRef(repoDigest) : null
  if (!repoDigest || !pin?.digest) return image
  const ref = splitImageRef(image)
  // a digest recorded under another name of the image is just as exact
  if (ref.repository !== pin.repository) return repoDigest
  return `${ref.repository}${ref.tag ? `:${ref.tag}` : ''}@${pin.digest}`
}

/** A value the file asks for (from .env) instead of containing it. */
interface Asked {
  service: string
  key: string
  value: string
}

const askedId = (service: string, key: string) => `${service}\n${key}`

/** Compose interpolation reads [A-Za-z_][A-Za-z0-9_]* only: ${API-KEY} is API with the default "KEY". */
function composeName(s: string): string {
  const n = s.replace(/[^A-Za-z0-9_]/g, '_')
  return /^[0-9]/.test(n) ? `_${n}` : n
}

/**
 * One .env name per asked value, keyed by askedId.
 * - A variable keeps its own name while Compose can read it and every service holds the same value, as when
 *   apps reference one database's password.
 * - When the values differ, each service gets its own name (DB_B__POSTGRES_PASSWORD), so two values never
 *   have to share one .env line.
 * - Names are unique: variables whose name works as is are served first, a clash gets a suffix (API_KEY_2).
 */
function envNames(asked: readonly Asked[]): Map<string, string> {
  const byKey = new Map<string, Asked[]>()
  for (const a of asked) byKey.set(a.key, [...(byKey.get(a.key) ?? []), a])
  const wanted: { ids: string[]; base: string; exact: boolean }[] = []
  for (const [key, list] of byKey) {
    const services = [...new Set(list.map((a) => a.service))].sort()
    if (new Set(list.map((a) => a.value)).size === 1)
      wanted.push({
        ids: services.map((s) => askedId(s, key)),
        base: composeName(key),
        exact: ENV_KEY_RE.test(key),
      })
    else
      for (const s of services)
        wanted.push({ ids: [askedId(s, key)], base: composeName(`${s.toUpperCase()}__${key}`), exact: false })
  }
  const order = (w: (typeof wanted)[number]) => `${w.exact ? 0 : 1}${w.base}\n${w.ids[0]}`
  wanted.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))
  const taken = new Set<string>()
  const names = new Map<string, string>()
  for (const w of wanted) {
    let name = w.base
    for (let n = 2; taken.has(name); n++) name = `${w.base}_${n}`
    taken.add(name)
    for (const id of w.ids) names.set(id, name)
  }
  return names
}

/** A text of a service's body outside its variables that can hold a secret's value. */
interface BodyText {
  /** Where it is in the body; null for the name of a volume, which the file needs as it is. */
  path: (string | number)[] | null
  /** What it is asked for as. With a space, so it is never the key of a variable (askedId). */
  key: string
  value: string
  /** The text as written, of one that can have references; what it resolved to when deployed is `value`. */
  written?: string
  /** What follows `value` there and stays in the file: the digest of an image. */
  after?: string
}

/**
 * The texts outside the variables that can hold a secret's value: the image name and the mounts through their
 * references, the others when it was typed into them (`redis-server --requirepass …`). `spec` is what runs, `written`
 * the same settings as written, `ref` the image as the file names it.
 */
function textsOf(spec: ServiceSpec, written: ServiceSpec, ref: string): BodyText[] {
  // the digest of the pull is no secret, and without it the file would not say which image runs; one in the name
  // itself may come from a reference too
  const pulled = spec.source.type === 'image' && !spec.source.image.includes('@') ? ref.indexOf('@') : -1
  const nameEnd = pulled < 0 ? ref.length : pulled
  const words = (
    at: (string | number)[],
    key: string,
    list: readonly string[] | null,
    skip = 0,
  ): BodyText[] =>
    (list ?? []).map((value, i) => ({ path: [...at, i + skip], key: `${key} ${i + 1}`, value }))
  const hc = spec.deploy.healthcheck
  return [
    ...(written.source.type === 'image'
      ? [
          {
            path: ['image'],
            key: 'IMAGE NAME',
            value: ref.slice(0, nameEnd),
            after: ref.slice(nameEnd),
            written: written.source.image,
          },
        ]
      : []),
    ...words(['entrypoint'], 'ENTRYPOINT', spec.deploy.entrypoint),
    ...words(['command'], 'COMMAND', spec.deploy.command),
    // after its 'CMD'
    ...(hc.type === 'command' ? words(['healthcheck', 'test'], 'HEALTHCHECK', hc.command, 1) : []),
    ...spec.mounts.flatMap((m, i): BodyText[] => {
      const w = written.mounts[i]
      const source = (x: ServiceSpec['mounts'][number]) => (x.type === 'volume' ? x.volume : x.source)
      return [
        {
          path: m.type === 'volume' ? null : ['volumes', i, 'source'],
          key: `MOUNT ${i + 1} SOURCE`,
          value: source(m),
          written: w ? source(w) : '',
        },
        {
          path: ['volumes', i, 'target'],
          key: `MOUNT ${i + 1} TARGET`,
          value: m.target,
          written: w?.target ?? '',
        },
      ]
    }),
    ...Object.entries(spec.advanced.labels).map(([k, value]) => ({
      path: ['labels', k],
      key: `LABEL ${k}`,
      value,
    })),
    ...words(['extra_hosts'], 'EXTRA HOST', spec.advanced.extraHosts),
  ]
}

/**
 * A typed text cut at the secrets in it, so that only those are asked for and the rest of the text stays in the file: a
 * script, or a flag such as `--requirepass=`. Secrets that overlap are one piece. A short one (80) would match ordinary
 * words, as in createRedactor.
 */
function cutSecrets(text: string, secrets: readonly string[]): { text: string; secret: boolean }[] {
  const found: { start: number; end: number }[] = []
  for (const s of secrets) {
    if (s.length < 4) continue
    for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + s.length))
      found.push({ start: i, end: i + s.length })
  }
  const cuts: typeof found = []
  for (const f of found.sort((a, b) => a.start - b.start)) {
    const last = cuts.at(-1)
    if (last && f.start < last.end) last.end = Math.max(last.end, f.end)
    else cuts.push(f)
  }
  const pieces: { text: string; secret: boolean }[] = []
  let done = 0
  for (const { start, end } of cuts) {
    pieces.push(
      { text: text.slice(done, start), secret: false },
      { text: text.slice(start, end), secret: true },
    )
    done = end
  }
  return [...pieces, { text: text.slice(done), secret: false }]
}

/** Replaces the value at `path` in a service's body. */
function setAt(body: { [k: string]: Json }, path: readonly (string | number)[], value: string): void {
  let at = body as Record<string | number, Json>
  for (const k of path.slice(0, -1)) at = at[k] as Record<string | number, Json>
  at[path[path.length - 1] as string | number] = value
}

/** `ref` is what runs: the pinned image of an image source, the commit of a GitHub one. */
function serviceBody(
  spec: ServiceSpec,
  project: Project,
  slug: string,
  env: Record<string, string>,
  buildArgs: Record<string, string>,
  lanIp: string,
  ref: string,
): { [k: string]: Json } {
  const s: { [k: string]: Json } = {}
  const src = spec.source
  if (src.type === 'image') s.image = ref
  else {
    const build: { [k: string]: Json } = {
      // Compose fetches git contexts itself: owner/name.git#<ref>:<subdirectory>
      context: `https://github.com/${src.repo}.git#${ref}${src.rootDir ? `:${src.rootDir.replace(/^\.\/|\/$/g, '')}` : ''}`,
      dockerfile: src.dockerfile,
    }
    if (src.target) build.target = src.target
    if (Object.keys(buildArgs).length) build.args = buildArgs
    s.build = build
  }

  const d = spec.deploy
  if (d.entrypoint) s.entrypoint = d.entrypoint
  if (d.command) s.command = d.command
  if (d.user) s.user = d.user
  if (d.workingDir) s.working_dir = d.workingDir
  s.restart =
    d.restartPolicy === 'on-failure' && d.maxRetries > 0 ? `on-failure:${d.maxRetries}` : d.restartPolicy
  s.stop_grace_period = `${d.stopTimeoutSeconds}s`
  if (d.stopSignal) s.stop_signal = d.stopSignal
  if (d.init) s.init = true
  // the Healthcheck the panel gives its container (containerCreateOptions): probes every second from the start until
  // the first success, for up to the health timeout, then every interval
  if (d.healthcheck.type === 'command')
    s.healthcheck = {
      test: ['CMD', ...d.healthcheck.command],
      interval: `${d.healthcheck.intervalSeconds}s`,
      timeout: `${Math.min(30, d.healthcheck.intervalSeconds)}s`,
      retries: 3,
      start_period: `${d.healthTimeoutSeconds}s`,
      start_interval: '1s',
    }

  if (Object.keys(env).length) s.environment = env

  const r = spec.resources
  if (r.cpus !== null) s.cpus = r.cpus
  if (r.memoryMb !== null) {
    s.mem_limit = mb(r.memoryMb)
    // as the panel sets MemorySwap: -1 is unlimited swap; left out, Docker would allow swap up to the limit only
    s.memswap_limit = r.allowSwap ? -1 : mb(r.memoryMb)
  }
  if (r.memoryReservationMb !== null) s.mem_reservation = mb(r.memoryReservationMb)
  if (r.pidsLimit !== null) s.pids_limit = r.pidsLimit
  // `nproc: 65535` sets both limits; -1 is unlimited in Compose too
  const ulimits = r.ulimits
  if (ulimits.length)
    s.ulimits = Object.fromEntries(
      ulimits.map((u) => [u.name, u.soft === u.hard ? u.soft : { soft: u.soft, hard: u.hard }]),
    )
  if (r.shmSizeMb !== null) s.shm_size = mb(r.shmSizeMb)

  if (spec.networking.mode === 'host') s.network_mode = 'host'
  else {
    // the hostname the panel gives the container, so hostname-keyed state (a RabbitMQ node) comes along
    const hostname = containerHostname(spec, project.slug, slug)
    if (hostname) s.hostname = hostname
    const ports = spec.ports.map((m) => ({
      target: m.containerPort,
      published: String(m.hostPort),
      host_ip: m.hostIp || lanIp || '0.0.0.0',
      protocol: m.protocol,
    }))
    if (ports.length) s.ports = ports
    // the names on the project and shared networks only: the panel's names networks exist for its health-gated
    // cutover, which Compose doesn't do (it replaces a container in place). The bare slug only on the project's
    // network, as in the panel. Shared networks are keyed by their Docker name: a network named `default` must not
    // replace the project's own.
    const alias = privateDomain(project.slug, slug)
    const networks: { [k: string]: Json } = { default: { aliases: [slug, alias] } }
    for (const n of spec.networking.shared) networks[sharedNetwork(n)] = { aliases: [alias] }
    s.networks = networks
  }

  if (spec.mounts.length)
    s.volumes = spec.mounts.map((m) =>
      m.type === 'volume'
        ? { type: 'volume', source: m.volume, target: m.target, read_only: m.readOnly }
        : { type: 'bind', source: m.source, target: m.target, read_only: m.readOnly },
    )

  const a = spec.advanced
  if (a.privileged) s.privileged = true
  if (a.capAdd.length) s.cap_add = a.capAdd
  if (a.capDrop.length) s.cap_drop = a.capDrop
  if (a.devices.length) s.devices = a.devices.map((x) => `${x.hostPath}:${x.containerPath}:${x.permissions}`)
  // as a device reservation, which every Compose v2 reads; the shorter `gpus:` needs a newer one
  const gpus = gpuDeviceRequests(spec)
  if (gpus)
    s.deploy = {
      resources: {
        reservations: {
          // Compose refuses a mem_reservation that a reservation next to it does not repeat
          ...(r.memoryReservationMb !== null ? { memory: mb(r.memoryReservationMb) } : {}),
          devices: gpus.map((g) => ({
            ...(g.Driver ? { driver: g.Driver } : {}),
            ...(g.DeviceIDs
              ? { device_ids: g.DeviceIDs }
              : { count: g.Count === -1 ? 'all' : (g.Count ?? 1) }),
            // Compose wants it for every reservation; Docker ignores it when a driver is named
            capabilities: ['gpu'],
          })),
        },
      },
    }
  if (a.groupAdd.length) s.group_add = a.groupAdd
  if (a.extraHosts.length) s.extra_hosts = a.extraHosts
  if (a.tmpfs.length) s.tmpfs = a.tmpfs.map((t) => (t.sizeMb ? `${t.target}:size=${mb(t.sizeMb)}` : t.target))
  if (Object.keys(a.sysctls).length) s.sysctls = a.sysctls
  if (Object.keys(a.labels).length) s.labels = a.labels
  s.logging = { driver: 'local', options: { 'max-size': '10m', 'max-file': '5' } }
  return s
}

export function exportCompose(
  app: App,
  project: Project,
  opts: {
    includeSecrets: boolean
    /** `<data dir>/volumes` as Docker sees it (core/volume-storage.ts), for the volumes' comments; null if unknown. */
    volumesFolder?: string | null
  },
): ComposeExport {
  const services = listServices(app, project.id)
  const domains = domainNames(app)
  const lanIp = app.settings.get('serverLanIp')

  // what runs: each service's active deployment, not settings applied since (a failed deploy keeps them)
  const running: { svc: Service; dep: DeploymentRow; spec: ServiceSpec; env: Record<string, string> }[] = []
  const skipped: string[] = []
  for (const svc of services) {
    const dep = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
    if (dep) running.push({ svc, dep, spec: deploymentSpec(app, dep), env: deploymentEnv(app, dep) })
    else skipped.push(svc.slug)
  }
  // secret as it runs, as applied since, or as staged (marking a variable secret is a staged change)
  const isSecret = (svc: Service, spec: ServiceSpec, k: string) =>
    !!spec.variables[k]?.secret || !!svc.spec?.variables[k]?.secret || !!svc.draft?.variables[k]?.secret
  // every value a secret has, so a value that contains one stays out: as written and as resolved (a secret can
  // embed a reference, and a plain variable can reference it), applied and staged, and as each running deployment
  // has it (a rollback runs older values)
  const secrets = opts.includeSecrets
    ? []
    : [
        ...new Set([
          ...[false, true].flatMap((staged) => [
            ...secretsFor(project, services, { staged }),
            ...resolvedSecrets(app, project, services, domains, { staged }),
          ]),
          ...globalSecrets(app),
          ...running.flatMap((r) => [
            ...secretValues(r.spec.variables),
            ...Object.entries(r.env).flatMap(([k, v]) => (isSecret(r.svc, r.spec, k) ? [v] : [])),
          ]),
        ]),
      ].filter((v) => v.length > 0)

  const out: { [k: string]: Json } = {}
  const volumes = new Set<string>()
  const shared = new Set<string>()
  const routes: string[] = []
  const httpChecks: string[] = []
  const pinned: string[] = []
  const unpinned: string[] = []
  const commits: string[] = []
  const stopped: string[] = []
  const behind: string[] = []
  // values asked for from .env, inserted after escaping, because these references must keep their single $
  const asked: Asked[] = []
  const refs: {
    service: string
    key: string
    env: string[]
    args: string[]
    secrets: string[]
    /** `parts`: the text as it stays in the file, and the keys of what is asked for in it. */
    texts: { path: (string | number)[]; parts: (string | { key: string })[] }[]
  }[] = []
  // for the header, which quotes free texts too
  const redact = createRedactor(secrets)
  /** Services with a volume whose name contains a secret value: the file has to name the volume. */
  const secretVolumes = new Set<string>()

  for (const { svc, dep, spec, env } of running) {
    const key = privateDomain(project.slug, svc.slug)
    // today's settings count too, applied and staged, so a value that has become secret since this deployment
    // stays out
    const resolved = (staged: boolean) =>
      (staged ? !svc.pendingDelete && (svc.draft ?? svc.spec) : svc.spec)
        ? resolveEnv(app, project, services, svc.slug, { staged, domains }).env
        : {}
    const current = opts.includeSecrets ? [] : [resolved(false), resolved(true)]
    const hidden = (k: string, v: string) =>
      !opts.includeSecrets &&
      (isSecret(svc, spec, k) ||
        // own keys only: a variable the settings no longer have may be named `toString`
        [v, ...current.map((c) => (Object.hasOwn(c, k) ? (c[k] ?? '') : ''))].some((x) =>
          secrets.some((sv) => x.includes(sv)),
        ))
    const r: (typeof refs)[number] = { service: svc.slug, key, env: [], args: [], secrets: [], texts: [] }
    const kept: Record<string, string> = {}
    for (const [k, v] of Object.entries(env)) {
      if (hidden(k, v)) {
        asked.push({ service: svc.slug, key: k, value: v })
        r.env.push(k)
      } else kept[k] = v
    }

    // build values as the build runner passes them: the commit as SPACE_STATION_GIT_SHA (a variable of the same name
    // wins, as its later --build-arg does), secrets as build secrets, the rest as build args
    const buildArgs: Record<string, string> = {}
    if (spec.source.type === 'github' && dep.git_sha) buildArgs.SPACE_STATION_GIT_SHA = dep.git_sha
    if (spec.source.type === 'github')
      for (const [k, v] of Object.entries(spec.variables).sort(([x], [y]) => x.localeCompare(y))) {
        if (!v.buildArg) continue
        const value = env[k] ?? v.value
        if (v.secret) {
          // Compose has no inline build secrets: they always come from the environment
          asked.push({ service: svc.slug, key: k, value })
          r.secrets.push(k)
        } else if (hidden(k, value)) {
          asked.push({ service: svc.slug, key: k, value })
          r.args.push(k)
        } else buildArgs[k] = value
      }
    refs.push(r)

    const src = spec.source
    let ref: string
    if (src.type === 'image') {
      ref = pinnedImage(src.image, dep.repo_digest)
      if (dep.repo_digest) pinned.push(svc.slug)
      else if (!src.image.includes('@')) unpinned.push(svc.slug)
    } else {
      ref = dep.git_sha ?? src.commit ?? src.branch
      if (dep.git_sha && !src.commit) commits.push(`${svc.slug} (${shortSha(dep.git_sha)} of ${src.branch})`)
    }
    const written = deploymentSettings(app, dep)
    if (!opts.includeSecrets) {
      const reachesSecret = secretTexts(app, project, svc.slug, services)
      // under the key this service already asks for the same value with (its own variable, mostly), else one of its own
      const askFor = (value: string, base: string): { key: string } => {
        const mine = asked.filter((a) => a.service === svc.slug)
        const same = mine.find((a) => a.value === value)
        if (same) return { key: same.key }
        let key = base
        for (let n = 2; mine.some((a) => a.key === key); n++) key = `${base} ${n}`
        asked.push({ service: svc.slug, key, value })
        return { key }
      }
      for (const t of textsOf(spec, written, ref)) {
        if (t.written === undefined) {
          const pieces = cutSecrets(t.value, secrets)
          if (t.path && pieces.some((x) => x.secret))
            r.texts.push({
              path: t.path,
              parts: pieces.map((x) => (x.secret ? askFor(x.text, t.key) : x.text)),
            })
          continue
        }
        // a name or path without references is no secret's: `postgres:17` stays, whatever the password is
        if (
          !hasReferences(t.written) ||
          !(reachesSecret(t.written) || secrets.some((sv) => t.value.includes(sv)))
        )
          continue
        if (t.path) r.texts.push({ path: t.path, parts: [askFor(t.value, t.key), t.after ?? ''] })
        else secretVolumes.add(svc.slug)
      }
    }
    const body = serviceBody(spec, project, svc.slug, kept, buildArgs, lanIp, ref)
    // what it depends on, of the services exported: a stopped one is in the `stopped` profile, which a running service
    // cannot depend on (Compose refuses a dependency its profiles leave out). Without what the applied settings no
    // longer have: a rollback leaves out what would close a loop, which Compose refuses too, but its deployment keeps
    // the list as it was.
    const dependsOn = spec.dependsOn
      .filter((slug) => svc.spec?.dependsOn.includes(slug) ?? true)
      .map((slug) => running.find((r) => r.svc.slug === slug)?.svc)
      .filter((d): d is Service => !!d && (d.desiredState !== 'stopped' || svc.desiredState === 'stopped'))
      .map((d) => privateDomain(project.slug, d.slug))
    if (dependsOn.length) body.depends_on = dependsOn
    if (svc.desiredState === 'stopped') stopped.push(svc.slug)
    out[key] = svc.desiredState === 'stopped' ? { profiles: ['stopped'], ...body } : body
    // as the review compares them (sameSpec): settings that only list the same ports or capabilities in another
    // order run the same, so they are not behind
    // (as written: `spec` has what references in the image name and mounts resolved to when deployed)
    if (svc.spec && !sameSpec(svc.spec, written)) behind.push(`${svc.slug} (#${dep.seq})`)
    for (const m of spec.mounts) if (m.type === 'volume') volumes.add(m.volume)
    for (const n of spec.networking.shared) shared.add(n)
    for (const route of spec.routes) {
      const domain = domains.get(route.domainId)
      // its proxy options too ("buffers uploads"), which the other proxy needs as much
      const options = routeOptionsText(route)
      if (domain)
        routes.push(
          `https://${hostnameFor(route.subdomain, domain)} → ${key}:${route.containerPort}${options ? ` (${options})` : ''}`,
        )
    }
    if (spec.deploy.healthcheck.type === 'http')
      httpChecks.push(
        `${svc.slug} (GET :${spec.deploy.healthcheck.port}${redact(spec.deploy.healthcheck.path)})`,
      )
  }

  const names = envNames(asked)
  const nameOf = (service: string, key: string) => names.get(askedId(service, key)) ?? composeName(key)
  // `?` without a colon: an empty value is a value, only a missing line is an error
  const ask = (name: string) => `\${${name}?set ${name} in .env}`
  const doc: { [k: string]: Json } = { name: `${project.slug}_compose`, services: escapeDeep(out) }
  const servicesOut = doc.services as { [k: string]: { [k: string]: Json } }
  const buildSecrets = new Set<string>()
  for (const r of refs) {
    const s = servicesOut[r.key]
    if (!s) continue
    if (r.env.length) {
      const env = (s.environment ?? {}) as { [k: string]: Json }
      for (const k of r.env) env[k] = ask(nameOf(r.service, k))
      s.environment = env
    }
    for (const t of r.texts)
      setAt(
        s,
        t.path,
        t.parts
          .map((x) => (typeof x === 'string' ? escapeDollars(x) : ask(nameOf(r.service, x.key))))
          .join(''),
      )
    const build = s.build as { [k: string]: Json } | undefined
    if (!build) continue
    if (r.args.length) {
      const args = (build.args ?? {}) as { [k: string]: Json }
      for (const k of r.args) args[k] = ask(nameOf(r.service, k))
      build.args = args
    }
    if (r.secrets.length) {
      // long syntax, so the id the Dockerfile mounts (--mount=type=secret,id=KEY) stays the variable's name
      build.secrets = r.secrets.map((k) => ({ source: nameOf(r.service, k), target: k }))
      for (const k of r.secrets) buildSecrets.add(nameOf(r.service, k))
    }
  }
  if (volumes.size)
    doc.volumes = Object.fromEntries(
      [...volumes].sort().map((v) => [v, { name: volumeName(v), external: true }]),
    )
  if (shared.size)
    doc.networks = Object.fromEntries(
      [...shared].sort().map((n) => [sharedNetwork(n), { name: sharedNetwork(n), external: true }]),
    )
  if (buildSecrets.size)
    doc.secrets = Object.fromEntries([...buildSecrets].sort().map((n) => [n, { environment: n }]))

  // one .env line per name, with the services and the variable it stands for
  const dotenv = new Map<string, { key: string; services: Set<string> }>()
  for (const a of asked) {
    const name = nameOf(a.service, a.key)
    const line = dotenv.get(name) ?? { key: a.key, services: new Set<string>() }
    line.services.add(a.service)
    dotenv.set(name, line)
  }
  const envNamesOut = [...dotenv.keys()].sort()

  const filename = `${project.slug}.docker-compose.yml`
  const header = [
    ` ${project.name}: exported by Space station on ${new Date().toISOString().slice(0, 10)}, as it runs now.`,
    ` Run it with: docker compose -f ${filename} up -d`,
    " Stop Space station's containers of this project first: Compose starts its own containers on the same",
    ' volumes and host ports.',
    '',
    ` Each service is named by its private name (${privateDomain(project.slug, '<service>')}), so no two projects'`,
    ' services share a name on a shared network. Within the project the bare name works too.',
    '',
    " Volumes are Space station's existing Docker volumes (external: true), each kept in the folder named above it.",
    ' On another machine, remove "external" and "name" to start with empty volumes.',
  ]
  if (envNamesOut.length)
    header.push(
      '',
      ...(opts.includeSecrets
        ? [
            ' Build secrets are not in this file: Compose reads them only from the environment.',
            ' Put them in a .env file next to it, each value in single quotes:',
          ]
        : [
            ' Secret values are not in this file. Put them in a .env file next to it, each in single quotes:',
          ]),
      ...envNamesOut.map((name) => {
        const line = dotenv.get(name)
        const services = [...(line?.services ?? [])].sort().join(', ')
        return `   ${name}='…'   (${services}${line && line.key !== name ? `: ${line.key}` : ''})`
      }),
      ' Keep the single quotes: without them Compose expands $ and cuts the value at " #". Write a \'',
      " inside a value as \\'.",
    )
  if (secretVolumes.size)
    header.push(
      '',
      ` A volume name of ${[...secretVolumes].join(', ')} contains a secret value, and is in this file: Compose finds the`,
      ' volume by it.',
    )
  if (opts.includeSecrets)
    header.push('', ' This file contains secret values in plain text. Store it like a password.')
  if (buildSecrets.size)
    header.push(
      '',
      ` The GitHub builds read these build secrets from it: ${[...buildSecrets].sort().join(', ')}`,
    )
  if (pinned.length)
    header.push(
      '',
      ` Images are pinned to the digest Space station runs (@sha256:…): ${pinned.join(', ')}.`,
      ' Remove the digest to follow the tag instead.',
    )
  if (unpinned.length)
    header.push(
      '',
      ` No registry digest is known for ${unpinned.join(', ')} (built or loaded locally): the tag is used.`,
    )
  if (running.some((r) => r.spec.source.type === 'github'))
    header.push(
      '',
      ' Compose fetches GitHub repositories itself, with your own git credentials for private ones.',
    )
  if (commits.length)
    header.push('', ` The builds use the deployed commit, not the branch head: ${commits.join(', ')}`)
  if (routes.length)
    header.push(
      '',
      ' Space station proxied these hostnames; Compose has no proxy, so set them up in your own:',
      ...routes.map((r) => `   ${r}`),
    )
  if (httpChecks.length)
    header.push(
      '',
      ' HTTP health checks run from Space station and are not exported:',
      ...httpChecks.map((c) => `   ${c}`),
    )
  if (stopped.length)
    header.push(
      '',
      ` Stopped in Space station: ${stopped.join(', ')}. They are in the "stopped" profile, so`,
      ` docker compose -f ${filename} up -d leaves them out (add --profile stopped to start them too).`,
    )
  if (behind.length)
    header.push(
      '',
      ` Settings changed since the running deployment (a failed deploy, say): ${behind.join(', ')}.`,
      ' The file has what runs, not the current settings.',
    )
  if (skipped.length)
    header.push(
      '',
      ` No deployment running (never deployed successfully), so not included: ${skipped.join(', ')}`,
    )

  const yamlDoc = new Document(doc)
  yamlDoc.commentBefore = header.join('\n')
  const folders = yamlDoc.get('volumes', true)
  if (isMap(folders))
    for (const pair of folders.items)
      if (isScalar(pair.key))
        pair.key.commentBefore = ` folder ${opts.volumesFolder ? posix.join(opts.volumesFolder, String(pair.key.value)) : `volumes/${pair.key.value} in Space station's data folder`}`
  visit(yamlDoc, {
    Scalar(_key, node) {
      if (typeof node.value === 'string' && ambiguous(node.value)) node.type = 'QUOTE_DOUBLE'
    },
  })
  return {
    filename,
    yaml: yamlDoc.toString({ lineWidth: 0 }),
    omittedSecrets: envNamesOut,
    skipped,
  }
}
