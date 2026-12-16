import { isUnspecifiedIp, themeColorSchema, unspecifiedIpMessage } from '@space-station/shared'
import type Docker from 'dockerode'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { clearDnsChecks, liveDeployment, recheckAllDns } from '#/core/domains.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { getProject, listAllServices } from '#/core/records.ts'
import { audit } from '#/db/audit.ts'
import { dockerErrorMessage } from '#/docker/client.ts'
import { baseLabels, isOurs } from '#/docker/labels.ts'
import { ensureImage } from '#/engine/images.ts'
import { fail, protectedProcedure, router } from '../init.ts'

/**
 * Refuses an address ports cannot be published on, before Caddy is recreated on it: a throwaway container publishes
 * a port there, and Docker answers "cannot assign requested address" for an address the host does not have. The
 * port is a fixed one, picked at random: Docker Desktop checks the address only then.
 */
async function checkBindable(app: App, ip: string): Promise<void> {
  const { docker } = app.docker.get()
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = 40_000 + Math.floor(Math.random() * 20_000)
    let c: Docker.Container
    try {
      await ensureImage(docker, PROBE_IMAGE)
      c = await docker.createContainer({
        Image: PROBE_IMAGE,
        Cmd: ['true'],
        Labels: baseLabels(app.instanceId, 'probe'),
        ExposedPorts: { '80/tcp': {} },
        HostConfig: {
          PortBindings: { '80/tcp': [{ HostIp: ip, HostPort: String(port) }] },
          AutoRemove: false,
        },
      })
    } catch (err) {
      // no probe (e.g. busybox cannot be pulled): Caddy keeps its old container if the address does not work
      app.log.warn({ err }, 'could not check the server LAN IP')
      return
    }
    try {
      await c.start()
      return
    } catch (err) {
      const message = dockerErrorMessage(err)
      // that port is taken, not the address: try another
      if (/already (allocated|in use)/i.test(message)) continue
      fail(`Ports cannot be published on ${ip}, so the proxy could not use it: ${message}`)
    } finally {
      await c.remove({ force: true }).catch(() => {})
    }
  }
}

/** A host address as Docker binds it: '' and the wildcard addresses all mean every interface. */
const bindAddress = (ip: string | undefined | null): string => (!ip || isUnspecifiedIp(ip) ? '' : ip)

export interface StaleHostPorts {
  id: string
  name: string
  slug: string
  projectSlug: string
  /** Desired state running. Redeploying a stopped service would start it. */
  running: boolean
  /** The addresses its container publishes those ports on ('' = every interface). */
  boundTo: string[]
}

/**
 * Services whose container publishes a host port that names no address (so it means the server LAN IP) somewhere
 * else than the LAN IP set now. Docker fixes the address when it creates a container, so these keep the old one
 * until they are redeployed. Nothing is listed while Docker is not connected.
 */
export async function staleHostPorts(app: App): Promise<StaleHostPorts[]> {
  const conn = app.docker.conn
  if (!conn) return []
  const lan = bindAddress(app.settings.get('serverLanIp'))
  const out: StaleHostPorts[] = []
  for (const s of listAllServices(app)) {
    // a service staged for deletion goes away with the next deploy
    if (s.pendingDelete) continue
    let live: ReturnType<typeof liveDeployment>
    try {
      live = liveDeployment(app, s)
    } catch {
      continue
    }
    const containerId = live?.deployment.container_id
    if (!live || !containerId || live.spec.networking.mode !== 'bridge') continue
    const ports = live.spec.ports.filter((m) => m.hostIp === '')
    if (ports.length === 0) continue
    const info = await conn.docker
      .getContainer(containerId)
      .inspect()
      .catch(() => null)
    if (!info || !isOurs(info.Config.Labels, app.instanceId)) continue
    const bindings = (info.HostConfig.PortBindings ?? {}) as Record<
      string,
      { HostIp?: string; HostPort?: string }[] | null
    >
    // A container port can have several mappings, and two may share a host port on different addresses (the LAN IP
    // and 127.0.0.1). A binding that a mapping with its own address asked for is that mapping's, not a stale one.
    const pinned = new Set(
      live.spec.ports
        .filter((m) => m.hostIp !== '')
        .map((m) => `${m.containerPort}/${m.protocol}|${bindAddress(m.hostIp)}|${m.hostPort}`),
    )
    const stale = new Set<string>()
    for (const m of ports) {
      const key = `${m.containerPort}/${m.protocol}`
      for (const b of bindings[key] ?? []) {
        if (b.HostPort !== String(m.hostPort)) continue
        const at = bindAddress(b.HostIp)
        if (at !== lan && !pinned.has(`${key}|${at}|${m.hostPort}`)) stale.add(at)
      }
    }
    if (stale.size === 0) continue
    out.push({
      id: s.id,
      name: s.name,
      slug: s.slug,
      projectSlug: getProject(app, s.projectId)?.slug ?? '',
      running: s.desiredState === 'running',
      boundTo: [...stale],
    })
  }
  return out
}

export const settingsRouter = router({
  get: protectedProcedure.query(({ ctx }) => {
    const s = ctx.app.settings
    return {
      serverLanIp: s.get('serverLanIp'),
      panelRoute: s.get('panelRoute'),
      github: { connected: s.get('githubToken') !== null, login: s.get('githubLogin') },
      instanceId: ctx.app.instanceId,
      panelPort: ctx.app.cfg.port,
    }
  }),

  update: protectedProcedure
    .input(
      z.object({
        serverLanIp: z.union([z.literal(''), z.ipv4(), z.ipv6()]).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const s = ctx.app.settings
      const ip = input.serverLanIp
      // '' already means every interface: a wildcard would only silence every warning that no address is set
      if (ip && isUnspecifiedIp(ip)) fail(unspecifiedIpMessage(ip))
      const ipChanged = ip !== undefined && ip !== s.get('serverLanIp')
      if (ip && ipChanged && ctx.app.docker.conn) await checkBindable(ctx.app, ip)
      if (input.serverLanIp !== undefined) s.set('serverLanIp', input.serverLanIp)
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'settings.update',
        detail: Object.keys(input).join(', '),
        ip: ctx.ip,
      })
      ctx.app.bus.change({ kind: 'settings' })
      if (ipChanged) {
        // the domains' DNS checks compared with the old address: forget them at once, check again in the background
        clearDnsChecks(ctx.app)
        ctx.app.bus.change({ kind: 'domains' })
        // the networks' problems name a subnet that holds the LAN IP (engine/networks.ts checkNetworkProblems)
        ctx.app.bus.change({ kind: 'networks' })
        void recheckAllDns(ctx.app).catch((err) =>
          ctx.app.log.warn({ err }, 'could not check the domains again'),
        )
      }
      if (!ipChanged) return { ok: true, rebind: [] }
      // the LAN IP is where Caddy publishes 80/443: Caddy is recreated on the new address; services' containers
      // keep theirs until redeployed
      void ctx.app.caddy.apply()
      return { ok: true, rebind: await staleHostPorts(ctx.app) }
    }),

  /** The accent colour, apart from update so a colour change never touches Caddy. */
  setTheme: protectedProcedure.input(z.object({ color: themeColorSchema })).mutation(({ ctx, input }) => {
    ctx.app.settings.set('themeColor', input.color)
    audit(ctx.app.db, {
      actor: ctx.user.username,
      action: 'settings.theme',
      detail: input.color,
      ip: ctx.ip,
    })
    ctx.app.bus.change({ kind: 'settings' })
    return { color: input.color }
  }),

  /**
   * Whether the daily automatic cleanup runs (engine/cleanup.ts); the System page's Automatic switch. `scheduled` is
   * false on a start that schedules no automatic run (development, test, smoke), whatever the switch says.
   */
  autoCleanup: protectedProcedure.query(({ ctx }) => ({
    enabled: ctx.app.settings.get('autoCleanup'),
    scheduled: ctx.app.autoCleanupScheduled,
  })),

  /**
   * Switches the automatic cleanup on or off. The schedule reads the setting before each run, so nothing restarts;
   * a run already going finishes.
   */
  setAutoCleanup: protectedProcedure.input(z.object({ enabled: z.boolean() })).mutation(({ ctx, input }) => {
    ctx.app.settings.set('autoCleanup', input.enabled)
    audit(ctx.app.db, {
      actor: ctx.user.username,
      action: 'settings.auto_cleanup',
      detail: input.enabled ? 'on' : 'off',
      ip: ctx.ip,
    })
    ctx.app.bus.change({ kind: 'settings' })
    return { enabled: input.enabled, scheduled: ctx.app.autoCleanupScheduled }
  }),

  /** Services still publishing host ports on an earlier LAN IP (see staleHostPorts). */
  staleHostPorts: protectedProcedure.query(async ({ ctx }) => staleHostPorts(ctx.app)),

  /**
   * Asks the host which source address it uses for outbound traffic: a throwaway busybox container in the host
   * network namespace runs `ip route get`. On Docker Desktop this is the VM's address.
   */
  detectLanIp: protectedProcedure.mutation(async ({ ctx }) => {
    const { docker } = ctx.app.docker.get()
    await ensureImage(docker, PROBE_IMAGE)
    const c = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['ip', '-4', 'route', 'get', '1.1.1.1'],
      Labels: baseLabels(ctx.app.instanceId, 'probe'),
      HostConfig: { NetworkMode: 'host', AutoRemove: false },
    })
    try {
      await c.start()
      await c.wait()
      const out = (
        (await c.logs({ stdout: true, stderr: true, follow: false })) as unknown as Buffer
      ).toString('utf8')
      const m = /\bsrc\s+(\d+\.\d+\.\d+\.\d+)/.exec(out)
      if (!m) fail('Could not detect the address; enter it by hand')
      return { ip: m[1] as string }
    } finally {
      await c.remove({ force: true }).catch(() => {})
    }
  }),
})
