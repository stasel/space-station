import { createHash } from 'node:crypto'
import { advancedOf, isCdiName, type ServiceSpec, stableStringify } from '@space-station/shared'
import type Docker from 'dockerode'
import {
  containerName,
  EDGE_NETWORK,
  privateDomain,
  projectNamesNetwork,
  projectNetwork,
  sharedNamesNetwork,
  sharedNetwork,
  volumeName,
} from '#/core/naming.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'

const MB = 1024 * 1024

export interface ContainerInput {
  instanceId: string
  projectSlug: string
  serviceSlug: string
  serviceId: string
  deploymentId: string
  seq: number
  spec: ServiceSpec
  env: Record<string, string>
  /** Image ID (sha256:…) to run, so a re-tagged image can never sneak in between pull and create. */
  image: string
  /** Default host IP for port mappings that name none; '' = all interfaces. */
  serverLanIp: string
}

/** Whether the container joins the edge network, where Caddy reaches it: bridge mode and an HTTP address. */
export function needsEdge(spec: ServiceSpec): boolean {
  return spec.networking.mode === 'bridge' && spec.routes.length > 0
}

/**
 * The networks a service container is created with, and its DNS aliases on each: the project network (`db`,
 * `db.shop.internal`), its shared networks (`db.shop.internal` only, so two projects' `db` never clash) and the edge
 * network when it has an HTTP address. A new container has them from the start, so it reaches its siblings by name before
 * it is active. Which container the names lead to is decided by the names networks (namesNetworksFor), which every
 * active container asks first.
 */
export function networksFor(
  spec: ServiceSpec,
  projectSlug: string,
  serviceSlug: string,
): Map<string, string[]> {
  const nets = new Map<string, string[]>()
  if (spec.networking.mode !== 'bridge') return nets
  const fqdn = privateDomain(projectSlug, serviceSlug)
  nets.set(projectNetwork(projectSlug), [serviceSlug, fqdn])
  for (const s of spec.networking.shared) nets.set(sharedNetwork(s), [fqdn])
  if (needsEdge(spec)) nets.set(EDGE_NETWORK, [])
  return nets
}

/**
 * Endpoint priority (GwPriority, API 1.48) of a container on a names network. Docker's embedded DNS asks a
 * container's networks in the order of their endpoint priority and answers from the first one that knows the name,
 * so a container on the names networks never sees the same name on the project or shared network, where a starting
 * container has it too. The names networks are internal (no gateway), so the priority never moves the default route.
 */
export const NAMES_PRIORITY = 1

/**
 * The names networks of a service's active container and its aliases on each: the project's (`db`,
 * `db.shop.internal`) and one per shared network (`db.shop.internal`). The engine connects a new container to them
 * when it activates it (after its health gate, together with the proxy switch), and takes the previous container off
 * once that one has stopped. Empty in host mode.
 */
export function namesNetworksFor(
  spec: ServiceSpec,
  projectSlug: string,
  serviceSlug: string,
): Map<string, string[]> {
  const nets = new Map<string, string[]>()
  if (spec.networking.mode !== 'bridge') return nets
  const fqdn = privateDomain(projectSlug, serviceSlug)
  nets.set(projectNamesNetwork(projectSlug), [serviceSlug, fqdn])
  for (const s of spec.networking.shared) nets.set(sharedNamesNetwork(s), [fqdn])
  return nets
}

/**
 * Every network the service's ACTIVE container should be on, with its aliases there (an empty list: none), for
 * drift checks. It is networksFor (what the container was created with) plus namesNetworksFor (joined at activation
 * with GwPriority NAMES_PRIORITY; isNamesNetwork tells them apart). Docker reports an endpoint's own aliases in
 * NetworkSettings.Networks[net].Aliases, in any order; its DNSNames add the container name, short ID and hostname.
 * Empty in host mode. Containers of inactive deployments should be on no names network.
 */
export function desiredNetworksForActive(
  spec: ServiceSpec,
  projectSlug: string,
  serviceSlug: string,
): Map<string, string[]> {
  return new Map([
    ...networksFor(spec, projectSlug, serviceSlug),
    ...namesNetworksFor(spec, projectSlug, serviceSlug),
  ])
}

/** Docker refuses longer hostnames ("hostname … is too long (maximum 64 bytes)"). */
const MAX_HOSTNAME = 64

/**
 * A bridge container's hostname: its private name (db.shop.internal), the same for every deployment, so
 * hostname-keyed state (a RabbitMQ node name, say) survives redeploys. Not the bare slug: Docker also
 * registers the hostname as a DNS name on every network the container joins, so on a shared network or the
 * edge network another project's `db` would answer for this project's `db` while it is down. A starting container's
 * hostname is shadowed by the names networks like its aliases are (see NAMES_PRIORITY). The Compose export uses the
 * same rule. Undefined in host mode, and when the name is too long for Docker (it then uses the container ID).
 */
export function containerHostname(
  spec: ServiceSpec,
  projectSlug: string,
  serviceSlug: string,
): string | undefined {
  if (spec.networking.mode !== 'bridge') return undefined
  const fqdn = privateDomain(projectSlug, serviceSlug)
  return Buffer.byteLength(fqdn) <= MAX_HOSTNAME ? fqdn : undefined
}

export function restartPolicyFor(spec: ServiceSpec): { Name: string; MaximumRetryCount?: number } {
  const p = spec.deploy.restartPolicy
  return p === 'on-failure' ? { Name: p, MaximumRetryCount: spec.deploy.maxRetries } : { Name: p }
}

/** The subset of HostConfig that `docker update` can change on a running container (never the ulimits). */
export function liveResources(spec: ServiceSpec): Record<string, number | object> {
  const r = spec.resources
  const out: Record<string, number | object> = { RestartPolicy: restartPolicyFor(spec) }
  if (r.cpus !== null) out.NanoCpus = Math.round(r.cpus * 1e9)
  if (r.memoryMb !== null) {
    out.Memory = r.memoryMb * MB
    out.MemorySwap = r.allowSwap ? -1 : r.memoryMb * MB
  }
  if (r.memoryReservationMb !== null) out.MemoryReservation = r.memoryReservationMb * MB
  if (r.pidsLimit !== null) out.PidsLimit = r.pidsLimit
  return out
}

/**
 * The device requests for a service's GPUs, as `docker run` makes them: `--gpus` asks for the `gpu` capability and
 * leaves the driver to Docker (Count -1 is all of them; with ids it is 0, as Docker refuses both), and CDI names go to
 * the `cdi` driver, which takes nothing but the names. Undefined for none.
 */
export function gpuDeviceRequests(spec: ServiceSpec): Docker.DeviceRequest[] | undefined {
  const { gpus } = spec.advanced
  const request = (r: { Count: number; DeviceIDs?: string[] }): Docker.DeviceRequest => ({
    Driver: '',
    ...r,
    Capabilities: [['gpu']],
  })
  switch (gpus.type) {
    case 'off':
      return undefined
    case 'all':
      return [request({ Count: -1 })]
    case 'count':
      return [request({ Count: gpus.count })]
    case 'ids': {
      const cdi = gpus.ids.filter(isCdiName)
      const ids = gpus.ids.filter((id) => !isCdiName(id))
      return [
        ...(ids.length ? [request({ Count: 0, DeviceIDs: ids })] : []),
        ...(cdi.length ? [{ Driver: 'cdi', DeviceIDs: cdi }] : []),
      ]
    }
  }
}

export function containerCreateOptions(i: ContainerInput): Docker.ContainerCreateOptions & { name: string } {
  const { spec } = i
  const bridge = spec.networking.mode === 'bridge'
  const labels: Record<string, string> = {
    ...spec.advanced.labels,
    ...baseLabels(i.instanceId, 'service'),
    [LABEL.project]: i.projectSlug,
    [LABEL.service]: i.serviceSlug,
    [LABEL.serviceId]: i.serviceId,
    [LABEL.deployment]: i.deploymentId,
    [LABEL.seq]: String(i.seq),
  }

  // Docker keeps the bindings of a container port in one list: several host ports can forward to one port. In host
  // network mode there is nothing to publish (the mappings name ports the app opens on the server itself).
  const exposed: Record<string, object> = {}
  const bindings: Record<string, { HostIp: string; HostPort: string }[]> = {}
  if (bridge)
    for (const m of spec.ports) {
      const key = `${m.containerPort}/${m.protocol}`
      exposed[key] = {}
      bindings[key] = [
        ...(bindings[key] ?? []),
        { HostIp: m.hostIp || i.serverLanIp, HostPort: String(m.hostPort) },
      ]
    }

  const mounts = spec.mounts.map((m) =>
    m.type === 'volume'
      ? {
          Type: 'volume' as const,
          Source: volumeName(m.volume),
          Target: m.target,
          ReadOnly: m.readOnly,
        }
      : {
          Type: 'bind' as const,
          Source: m.source,
          Target: m.target,
          ReadOnly: m.readOnly,
          BindOptions: { CreateMountpoint: true },
        },
  )

  const tmpfs: Record<string, string> = {}
  for (const t of spec.advanced.tmpfs) tmpfs[t.target] = t.sizeMb ? `size=${t.sizeMb}m` : ''

  const r = spec.resources
  const ulimits = r.ulimits
  const hostConfig: Record<string, unknown> = {
    ...liveResources(spec),
    NetworkMode: bridge ? projectNetwork(i.projectSlug) : 'host',
    PortBindings: bindings,
    Mounts: mounts,
    Init: spec.deploy.init || undefined,
    Privileged: spec.advanced.privileged || undefined,
    CapAdd: spec.advanced.capAdd.length ? spec.advanced.capAdd : undefined,
    CapDrop: spec.advanced.capDrop.length ? spec.advanced.capDrop : undefined,
    Devices: spec.advanced.devices.map((d) => ({
      PathOnHost: d.hostPath,
      PathInContainer: d.containerPath,
      CgroupPermissions: d.permissions,
    })),
    DeviceRequests: gpuDeviceRequests(spec),
    GroupAdd: spec.advanced.groupAdd.length ? spec.advanced.groupAdd : undefined,
    ExtraHosts: spec.advanced.extraHosts.length ? spec.advanced.extraHosts : undefined,
    Tmpfs: Object.keys(tmpfs).length ? tmpfs : undefined,
    Sysctls: Object.keys(spec.advanced.sysctls).length ? spec.advanced.sysctls : undefined,
    // -1 is RLIM_INFINITY; the daemon adds its default ulimits for the names left out
    Ulimits: ulimits.length ? ulimits.map((u) => ({ Name: u.name, Soft: u.soft, Hard: u.hard })) : undefined,
    ShmSize: r.shmSizeMb !== null ? r.shmSizeMb * MB : undefined,
    LogConfig: { Type: 'local', Config: { 'max-size': '10m', 'max-file': '5' } },
  }

  const endpoints: Record<string, { Aliases: string[] }> = {}
  for (const [net, aliases] of networksFor(spec, i.projectSlug, i.serviceSlug))
    endpoints[net] = { Aliases: aliases }

  const hc = spec.deploy.healthcheck
  return {
    name: containerName(i.projectSlug, i.serviceSlug, i.seq),
    Image: i.image,
    Env: Object.entries(i.env).map(([k, v]) => `${k}=${v}`),
    Cmd: spec.deploy.command ?? undefined,
    Entrypoint: spec.deploy.entrypoint ?? undefined,
    User: spec.deploy.user || undefined,
    WorkingDir: spec.deploy.workingDir || undefined,
    Hostname: containerHostname(spec, i.projectSlug, i.serviceSlug),
    Labels: labels,
    ExposedPorts: exposed,
    StopTimeout: spec.deploy.stopTimeoutSeconds,
    StopSignal: spec.deploy.stopSignal || undefined,
    Healthcheck:
      hc.type === 'command'
        ? {
            Test: ['CMD', ...hc.command],
            Interval: hc.intervalSeconds * 1e9,
            Timeout: Math.min(30, hc.intervalSeconds) * 1e9,
            Retries: 3,
            // Without a start period Docker first probes one full interval after the start, so the health gate
            // (which waits for 'healthy' up to the health timeout) would wait that long, or time out on an interval
            // at least as long. Until the first success in the gate's window it probes every second instead;
            // failures then do not count towards Retries.
            StartPeriod: spec.deploy.healthTimeoutSeconds * 1e9,
            StartInterval: 1e9,
          }
        : undefined,
    HostConfig: hostConfig as Docker.HostConfig,
    NetworkingConfig: bridge ? { EndpointsConfig: endpoints } : undefined,
  }
}

/** `docker update` can add or change a limit but cannot remove one. */
export function removesLiveLimit(prev: ServiceSpec, next: ServiceSpec): boolean {
  const keys = ['cpus', 'memoryMb', 'memoryReservationMb', 'pidsLimit'] as const
  return keys.some((k) => prev.resources[k] !== null && next.resources[k] === null)
}

const byKey =
  <T>(key: (x: T) => string) =>
  (a: T, b: T): number =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0

/**
 * A hash of everything that needs a new container to change. Two deployments with the same fingerprint differ
 * only in things `docker update`, network connect/disconnect or a Caddy reload can apply in place.
 * - Port mappings and mounts are hashed in a fixed order, as diffSpecs compares them: Docker keeps port bindings in
 *   a map and sorts mounts itself, so removing a row and adding it back is no change. Mappings only in bridge mode:
 *   in host network mode they publish nothing. HTTP addresses are not hashed: they only change Caddy's routes.
 * - The hostname follows from the slugs (immutable) and the network mode, which is hashed.
 * - Networks are not hashed: the shared, edge and names networks are joined and left in place.
 * - Ulimits hash as a set, and so do the added and dropped capabilities, the groups and the chosen GPUs (`advancedOf`,
 *   which diffSpecs and sameSpec compare too): Docker takes them as sets, and a name unticked and ticked again in a
 *   picker goes to the end.
 * - A setting added later (`advanced.gpus`) changes no comparison: both specs are parsed, so both have its default.
 */
export function containerFingerprint(
  spec: ServiceSpec,
  env: Record<string, string>,
  imageId: string,
): string {
  const r = spec.resources
  const hc = spec.deploy.healthcheck
  const material = {
    imageId,
    env,
    deploy: {
      ...spec.deploy,
      restartPolicy: null,
      maxRetries: null,
      // a command check's start period (in the container's Healthcheck) is the health timeout
      healthTimeoutSeconds: hc.type === 'command' ? spec.deploy.healthTimeoutSeconds : null,
      watchSeconds: null,
      healthcheck: hc.type === 'command' ? hc : null,
    },
    resources: { shmSizeMb: r.shmSizeMb, ulimits: [...r.ulimits].sort(byKey((u) => u.name)) },
    hostPorts:
      spec.networking.mode === 'bridge'
        ? [...spec.ports].sort(byKey((m) => `${m.containerPort}/${m.protocol}|${m.hostIp}|${m.hostPort}`))
        : [],
    mounts: [...spec.mounts].sort(byKey((m) => m.target)),
    mode: spec.networking.mode,
    advanced: advancedOf(spec),
  }
  return createHash('sha256').update(stableStringify(material)).digest('hex')
}
