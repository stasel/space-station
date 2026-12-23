import {
  domainNameSchema,
  externalRouteInputSchema,
  hostnameFor,
  hostOf,
  idSchema,
  sameIp,
  subdomainSchema,
} from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import {
  type CertMode,
  type CredentialRow,
  checkDomainDns,
  dnsTokenRedactor,
  getDomain,
  listDomains,
  panelHostname,
  type RouteUse,
  recordDnsCheck,
  routeUses,
  syncAllowedHosts,
  UnreadableDeploymentError,
} from '#/core/domains.ts'
import { externalHostnames, listExternalRoutes, storedExternalRoutes } from '#/core/external-routes.ts'
import { audit } from '#/db/audit.ts'
import type { StoredExternalRoute } from '#/db/settings.ts'
import {
  DNS_PROVIDER_IDS,
  DNS_PROVIDERS,
  dnsProvider,
  type TokenCheck,
  uncoveredDomains,
} from '#/dns/providers.ts'
import { isNotFound } from '#/docker/client.ts'
import { isOurs } from '#/docker/labels.ts'
import { type RuntimeLine, tailContainerLogs } from '#/docker/logs.ts'
import { newId } from '#/ids.ts'
import { fail, protectedProcedure, router } from '../init.ts'

/** The certificate modes; the web app's `CERT_MODES` (apps/web/src/lib/dns-keys.ts) describes each. */
export const certModeSchema = z.enum(['dns01', 'internal', 'http'])
const tokenSchema = z.string().trim().min(10, 'Paste the whole token').max(500)

/** Re-renders and reloads Caddy in the background (apply never throws; problems show in its status). */
function reconfigure(app: App): void {
  void app.caddy.apply()
}

function getCredential(app: App, id: string): CredentialRow {
  return (
    app.db.get<CredentialRow>('SELECT * FROM dns_credentials WHERE id = :id', { id }) ??
    fail('DNS key not found', 'NOT_FOUND')
  )
}

/**
 * Whether a token can manage these domains: each must be one of its zones, or under one. Null when it can; else a
 * failed check naming the domains it cannot. `who` names the token in the message ("the new token").
 */
async function coverage(
  provider: string,
  token: string,
  names: string[],
  who: string,
  signal?: AbortSignal,
): Promise<TokenCheck | null> {
  if (names.length === 0) return null
  let zones: string[]
  try {
    zones = await dnsProvider(provider).listZones(token, signal)
  } catch (err) {
    return { ok: false, message: `Could not list the domains ${who} manages: ${(err as Error).message}` }
  }
  const missing = uncoveredDomains(zones, names)
  if (missing.length === 0) return null
  return {
    ok: false,
    message: `${who[0]?.toUpperCase()}${who.slice(1)} cannot manage ${missing.join(', ')}: not among the ${zones.length} domain${zones.length === 1 ? '' : 's'} it can see${zones.length ? ` (${zones.slice(0, 5).join(', ')}${zones.length > 5 ? ', …' : ''})` : ''}.`,
  }
}

/** The provider's test, then that the token can still manage every domain that uses the key. */
async function checkKey(
  app: App,
  cred: CredentialRow,
  token: string,
  who: string,
  signal?: AbortSignal,
): Promise<TokenCheck> {
  const check = await dnsProvider(cred.provider).test(token, signal)
  if (!check.ok) return check
  const names = listDomains(app)
    .filter((d) => d.credential_id === cred.id)
    .map((d) => d.name)
  return (await coverage(cred.provider, token, names, who, signal)) ?? check
}

/**
 * The hostnames services use, before one is taken or its domain removed: refused while a service's current deployment
 * cannot be read, since it may serve that hostname.
 */
function knownRouteUses(app: App): RouteUse[] {
  try {
    return routeUses(app, { strict: true })
  } catch (err) {
    if (err instanceof UnreadableDeploymentError) fail(err.message)
    throw err
  }
}

/**
 * Why a LAN host cannot take this hostname, or null: Space station's own address, a service's HTTP address (live,
 * applied or staged, as the Routes list shows them) or another LAN host already has it. The same name counts however
 * it is split: lan.example.com as @ of lan.example.com or as lan of example.com.
 */
function externalRouteClash(app: App, hostname: string, exceptId: string | null): string | null {
  if (panelHostname(app) === hostname) return `${hostname} is Space station's own address`
  const use = knownRouteUses(app).find((u) => u.hostname === hostname)
  if (use) return `${hostname} is used by ${use.projectSlug}/${use.serviceSlug}`
  const other = listExternalRoutes(app).find((r) => r.hostname === hostname && r.id !== exceptId)
  if (other) return `${hostname} already goes to ${other.target}`
  return null
}

/** Checks a LAN host and stores the list with it in place of `id` (null: added). Returns its hostname. */
function saveExternalRoute(
  app: App,
  id: string | null,
  input: { domainId: string; subdomain: string; target: string; upstreamTls: boolean },
): { route: StoredExternalRoute; hostname: string } {
  const d = getDomain(app, input.domainId) ?? fail('Domain not found', 'NOT_FOUND')
  const hostname = hostnameFor(input.subdomain, d.name)
  // the proxy itself, by its container's name or on the ports it publishes: the request would come back to this
  // route, again and again (loopback addresses the schema refuses already). The LAN host's own name leads to the
  // proxy too, through the wildcard record; other names under the domain can have records of their own
  const [host, port] = [hostOf(input.target), input.target.split(':').pop()]
  const server =
    host === 'host.docker.internal' || host === hostname || sameIp(host, app.settings.get('serverLanIp'))
  if (
    host === app.cfg.caddyContainer ||
    (server && [app.cfg.caddyHttpPort, app.cfg.caddyHttpsPort].map(String).includes(port ?? ''))
  )
    fail(`${input.target} is the proxy itself: point a LAN host at the device's own address and port.`)
  const clash = externalRouteClash(app, hostname, id)
  if (clash) fail(clash)
  const all = storedExternalRoutes(app)
  const old = id ? (all.find((r) => r.id === id) ?? fail('LAN host not found', 'NOT_FOUND')) : null
  const route: StoredExternalRoute = {
    id: old?.id ?? newId(),
    domainId: d.id,
    subdomain: input.subdomain,
    target: input.target,
    upstreamTls: input.upstreamTls,
    createdAt: old?.createdAt ?? Date.now(),
  }
  app.settings.set('externalRoutes', old ? all.map((r) => (r.id === old.id ? route : r)) : [...all, route])
  return { route, hostname }
}

const externalDetail = (hostname: string, r: StoredExternalRoute) =>
  `${hostname} → ${r.upstreamTls ? 'https' : 'http'}://${r.target}`

function recordTest(app: App, id: string, r: { ok: boolean; message: string }): void {
  app.db.run(
    'UPDATE dns_credentials SET last_test_at = :t, last_test_ok = :ok, last_test_message = :m WHERE id = :id',
    {
      t: Date.now(),
      ok: r.ok,
      m: r.message,
      id,
    },
  )
}

export const domainsRouter = router({
  providers: protectedProcedure.query(() =>
    DNS_PROVIDER_IDS.map((id) => ({
      id,
      name: DNS_PROVIDERS[id].name,
      tokenHelp: DNS_PROVIDERS[id].tokenHelp,
      docsUrl: DNS_PROVIDERS[id].docsUrl,
    })),
  ),

  credentials: protectedProcedure.query(({ ctx }) => {
    const rows = ctx.app.db.all<CredentialRow>('SELECT * FROM dns_credentials ORDER BY label COLLATE NOCASE')
    const used = new Map<string, string[]>()
    for (const d of listDomains(ctx.app))
      if (d.credential_id) used.set(d.credential_id, [...(used.get(d.credential_id) ?? []), d.name])
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      providerName: DNS_PROVIDERS[r.provider as keyof typeof DNS_PROVIDERS]?.name ?? r.provider,
      label: r.label,
      lastTestAt: r.last_test_at,
      lastTestOk: r.last_test_ok === null ? null : r.last_test_ok === 1,
      lastTestMessage: r.last_test_message,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      domains: used.get(r.id) ?? [],
    }))
  }),

  /** Stores a provider token after checking that it works. */
  createCredential: protectedProcedure
    .input(
      z.object({
        provider: z.enum(DNS_PROVIDER_IDS),
        label: z.string().trim().min(1).max(64),
        token: tokenSchema,
      }),
    )
    .mutation(async ({ ctx, input, signal }) => {
      const check = await dnsProvider(input.provider).test(input.token, signal)
      if (!check.ok) fail(check.message)
      const id = newId()
      const t = Date.now()
      ctx.app.db.run(
        `INSERT INTO dns_credentials (id, provider, label, token, last_test_at, last_test_ok, last_test_message, created_at, updated_at)
         VALUES (:id, :p, :l, :tok, :t, 1, :m, :t, :t)`,
        { id, p: input.provider, l: input.label, tok: ctx.app.box.seal(input.token), t, m: check.message },
      )
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'dns_key.create',
        target: `${input.provider}:${input.label}`,
        ip: ctx.ip,
      })
      ctx.app.bus.change({ kind: 'domains' })
      // the first key starts building the Caddy image with the DNS modules, so it is usually there by the time a
      // domain uses the key
      reconfigure(ctx.app)
      return { id, message: check.message }
    }),

  /** Renames a key, or rotates its token (the new token is checked first). */
  updateCredential: protectedProcedure
    .input(z.object({ id: idSchema, label: z.string().trim().min(1).max(64), token: tokenSchema.optional() }))
    .mutation(async ({ ctx, input, signal }) => {
      const cred = getCredential(ctx.app, input.id)
      if (input.token) {
        // nothing is saved unless the new token also manages the domains that use this key
        const check = await checkKey(ctx.app, cred, input.token, 'the new token', signal)
        if (!check.ok) fail(check.message)
        ctx.app.db.run('UPDATE dns_credentials SET token = :tok, updated_at = :t WHERE id = :id', {
          tok: ctx.app.box.seal(input.token),
          t: Date.now(),
          id: cred.id,
        })
        recordTest(ctx.app, cred.id, check)
        // the old token's certificate error is not the new one's: the status says so once Caddy reports again
        ctx.app.db.run(
          `UPDATE domains SET cert_status = CASE cert_status WHEN 'error' THEN 'pending' ELSE cert_status END, cert_error = NULL WHERE credential_id = :id`,
          { id: cred.id },
        )
        audit(ctx.app.db, {
          actor: ctx.user.username,
          action: 'dns_key.rotate',
          target: cred.label,
          ip: ctx.ip,
        })
        reconfigure(ctx.app)
      }
      // updated_at says when the token changed: certificate errors from before it no longer count (caddy/manager.ts)
      ctx.app.db.run('UPDATE dns_credentials SET label = :l WHERE id = :id', {
        l: input.label,
        id: cred.id,
      })
      ctx.app.bus.change({ kind: 'domains' })
      return { ok: true }
    }),

  testCredential: protectedProcedure
    .input(z.object({ id: idSchema }))
    .mutation(async ({ ctx, input, signal }) => {
      const cred = getCredential(ctx.app, input.id)
      const check = await checkKey(ctx.app, cred, ctx.app.box.open(cred.token), 'the token', signal)
      recordTest(ctx.app, cred.id, check)
      ctx.app.bus.change({ kind: 'domains' })
      return check
    }),

  deleteCredential: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    const cred = getCredential(ctx.app, input.id)
    const users = listDomains(ctx.app).filter((d) => d.credential_id === cred.id)
    if (users.length)
      fail(`Used by ${users.map((d) => d.name).join(', ')}. Switch those domains to another key first.`)
    ctx.app.db.run('DELETE FROM dns_credentials WHERE id = :id', { id: cred.id })
    audit(ctx.app.db, { actor: ctx.user.username, action: 'dns_key.delete', target: cred.label, ip: ctx.ip })
    ctx.app.bus.change({ kind: 'domains' })
    return { ok: true }
  }),

  /** Domains (zones) the key can manage, to pick from when adding a domain. */
  providerZones: protectedProcedure
    .input(z.object({ credentialId: idSchema }))
    .query(async ({ ctx, input, signal }) => {
      const cred = getCredential(ctx.app, input.credentialId)
      try {
        return await dnsProvider(cred.provider).listZones(ctx.app.box.open(cred.token), signal)
      } catch (err) {
        fail(`Could not list domains: ${(err as Error).message}`)
      }
    }),

  list: protectedProcedure.query(({ ctx }) => {
    const { app } = ctx
    const creds = new Map(
      app.db
        .all<{ id: string; label: string; provider: string }>(
          'SELECT id, label, provider FROM dns_credentials',
        )
        .map((c) => [c.id, c]),
    )
    const uses = routeUses(app)
    const panelRoute = app.settings.get('panelRoute')
    const external = listExternalRoutes(app)
    return listDomains(app).map((d) => {
      const cred = d.credential_id ? creds.get(d.credential_id) : undefined
      return {
        id: d.id,
        name: d.name,
        certMode: d.cert_mode,
        credentialId: d.credential_id,
        credentialLabel: cred?.label ?? null,
        provider: cred?.provider ?? null,
        certStatus: d.cert_status,
        certExpiresAt: d.cert_expires_at,
        certError: d.cert_error,
        dnsCheckAt: d.dns_check_at,
        dnsCheckOk: d.dns_check_ok === null ? null : d.dns_check_ok === 1,
        dnsCheckMessage: d.dns_check_message,
        createdAt: d.created_at,
        scheme: d.cert_mode === 'http' ? ('http' as const) : ('https' as const),
        routes: uses.filter((u) => u.domainId === d.id),
        panel: panelRoute?.domainId === d.id ? hostnameFor(panelRoute.subdomain, d.name) : null,
        external: external
          .filter((r) => r.domainId === d.id)
          .map((r) => ({
            id: r.id,
            subdomain: r.subdomain,
            hostname: r.hostname ?? hostnameFor(r.subdomain, d.name),
            target: r.target,
            upstreamTls: r.upstreamTls,
          })),
      }
    })
  }),

  /** Adds a LAN host: a hostname on a domain that the proxy forwards to an address outside Docker. */
  createExternalRoute: protectedProcedure.input(externalRouteInputSchema).mutation(({ ctx, input }) => {
    const { app } = ctx
    const { route, hostname } = saveExternalRoute(app, null, input)
    audit(app.db, {
      actor: ctx.user.username,
      action: 'external_route.create',
      target: hostname,
      detail: externalDetail(hostname, route),
      ip: ctx.ip,
    })
    app.bus.change({ kind: 'domains' })
    reconfigure(app)
    return { id: route.id, hostname }
  }),

  updateExternalRoute: protectedProcedure
    .input(externalRouteInputSchema.extend({ id: idSchema }))
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      const { route, hostname } = saveExternalRoute(app, input.id, input)
      audit(app.db, {
        actor: ctx.user.username,
        action: 'external_route.update',
        target: hostname,
        detail: externalDetail(hostname, route),
        ip: ctx.ip,
      })
      app.bus.change({ kind: 'domains' })
      reconfigure(app)
      return { id: route.id, hostname }
    }),

  deleteExternalRoute: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    const { app } = ctx
    const route =
      listExternalRoutes(app).find((r) => r.id === input.id) ?? fail('LAN host not found', 'NOT_FOUND')
    app.settings.set(
      'externalRoutes',
      storedExternalRoutes(app).filter((r) => r.id !== route.id),
    )
    audit(app.db, {
      actor: ctx.user.username,
      action: 'external_route.delete',
      target: route.hostname ?? route.subdomain,
      ip: ctx.ip,
    })
    app.bus.change({ kind: 'domains' })
    reconfigure(app)
    return { ok: true }
  }),

  create: protectedProcedure
    .input(z.object({ name: domainNameSchema, certMode: certModeSchema, credentialId: idSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      if (app.db.get('SELECT 1 FROM domains WHERE name = :n', { n: input.name }))
        fail(`${input.name} is already added`)
      if (input.certMode === 'dns01' && !input.credentialId)
        fail('Choose the DNS key that can edit this domain')
      if (input.credentialId) getCredential(app, input.credentialId)
      const id = newId()
      const t = Date.now()
      app.db.run(
        `INSERT INTO domains (id, name, credential_id, cert_mode, cert_status, created_at, updated_at)
         VALUES (:id, :n, :c, :m, 'pending', :t, :t)`,
        {
          id,
          n: input.name,
          c: input.certMode === 'dns01' ? input.credentialId : null,
          m: input.certMode,
          t,
        },
      )
      audit(app.db, { actor: ctx.user.username, action: 'domain.create', target: input.name, ip: ctx.ip })
      app.bus.change({ kind: 'domains' })
      reconfigure(app)
      // last: a LAN DNS that does not answer takes many seconds, and the proxy (its image, on a first setup) need
      // not wait for it
      recordDnsCheck(app, id, await checkDomainDns(app, input.name))
      app.bus.change({ kind: 'domains' })
      return { id }
    }),

  update: protectedProcedure
    .input(z.object({ id: idSchema, certMode: certModeSchema, credentialId: idSchema.nullable() }))
    .mutation(async ({ ctx, input, signal }) => {
      const { app } = ctx
      const d = getDomain(app, input.id) ?? fail('Domain not found', 'NOT_FOUND')
      // Space station's own address stays on HTTPS (setPanelRoute's rule)
      const panel = app.settings.get('panelRoute')
      if (panel?.domainId === d.id && input.certMode === 'http')
        fail(
          `Space station's own address, ${hostnameFor(panel.subdomain, d.name)}, is on this domain and needs HTTPS. Move it to another domain or remove it (Domains → Space station address) first.`,
        )
      if (input.certMode === 'dns01' && !input.credentialId)
        fail('Choose the DNS key that can edit this domain')
      const cred = input.credentialId ? getCredential(app, input.credentialId) : null
      const credentialId = input.certMode === 'dns01' ? input.credentialId : null
      // Nothing changed: the proxy would have nothing to reload, so the status (and the error of a failing
      // certificate) stays as it is. Trying again is the proxy card's Re-apply.
      if (d.cert_mode === input.certMode && d.credential_id === credentialId) return { ok: true }
      // switching to a key: it must manage this domain, or the certificate fails only at the next issue or renewal
      if (cred && input.certMode === 'dns01') {
        const who = `the key ${cred.label}`
        const problem = await coverage(cred.provider, app.box.open(cred.token), [d.name], who, signal)
        if (problem) fail(problem.message)
      }
      app.db.run(
        `UPDATE domains SET cert_mode = :m, credential_id = :c, cert_status = 'pending', cert_error = NULL, updated_at = :t WHERE id = :id`,
        {
          m: input.certMode satisfies CertMode,
          c: credentialId,
          t: Date.now(),
          id: d.id,
        },
      )
      audit(app.db, { actor: ctx.user.username, action: 'domain.update', target: d.name, ip: ctx.ip })
      app.bus.change({ kind: 'domains' })
      reconfigure(app)
      return { ok: true }
    }),

  delete: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    const { app } = ctx
    const d = getDomain(app, input.id) ?? fail('Domain not found', 'NOT_FOUND')
    // live routes count too: after a failed deploy the running deployment can serve a hostname its spec dropped
    const users = knownRouteUses(app).filter((u) => u.domainId === d.id)
    if (users.length) {
      const services = [...new Set(users.map((u) => `${u.projectSlug}/${u.serviceSlug}`))].join(', ')
      const stillLive = [...new Set(users.filter((u) => u.live && !u.applied).map((u) => u.hostname))]
      fail(
        `Still used by ${services}. Remove those subdomains first.${
          stillLive.length
            ? ` The running deployment still serves ${stillLive.join(', ')} until a deploy without ${stillLive.length === 1 ? 'it' : 'them'} succeeds.`
            : ''
        }`,
      )
    }
    if (app.settings.get('panelRoute')?.domainId === d.id)
      fail(
        "Space station's own address uses this domain. Move it to another domain or remove it (Domains → Space station address) first.",
      )
    const lan = listExternalRoutes(app).filter((r) => r.domainId === d.id)
    if (lan.length)
      fail(
        `LAN hosts use this domain (${lan.map((r) => r.hostname ?? r.subdomain).join(', ')}). Remove them (Domains → LAN hosts) first.`,
      )
    app.db.run('DELETE FROM domains WHERE id = :id', { id: d.id })
    audit(app.db, { actor: ctx.user.username, action: 'domain.delete', target: d.name, ip: ctx.ip })
    app.bus.change({ kind: 'domains' })
    reconfigure(app)
    return { ok: true }
  }),

  checkDns: protectedProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const d = getDomain(ctx.app, input.id) ?? fail('Domain not found', 'NOT_FOUND')
    const r = await checkDomainDns(ctx.app, d.name)
    recordDnsCheck(ctx.app, d.id, r)
    ctx.app.bus.change({ kind: 'domains' })
    return r
  }),

  /** The managed Caddy: state, image, ports and the last error. */
  caddy: protectedProcedure.query(({ ctx }) => ctx.app.caddy.status()),

  /**
   * Starts a restart and answers at once: this request may come through the Caddy being restarted. The status
   * ('starting', then 'running' or 'error') tells how it went.
   */
  restartCaddy: protectedProcedure.mutation(({ ctx }) => {
    audit(ctx.app.db, { actor: ctx.user.username, action: 'caddy.restart', ip: ctx.ip })
    ctx.app.caddy.restart()
    return ctx.app.caddy.status()
  }),

  /**
   * Re-applies the config (e.g. after a failed build) and re-reads the certificates. A running Caddy reloads it even
   * when nothing changed, and then requests the certificates it does not have yet at once. When the image is missing
   * this only starts its pull or build ('preparing'). A new Caddy (address, image or ports) that did not start before
   * is tried again, though that stops the one that serves for a moment.
   */
  retryCaddy: protectedProcedure.mutation(async ({ ctx }) => {
    await ctx.app.caddy.apply({ recreate: true })
    await ctx.app.caddy.refreshCertificates()
    return ctx.app.caddy.status()
  }),

  /**
   * The last lines of the managed Caddy's own log: runtime errors, upstream failures, ACME messages. Only from a
   * container this install created; the DNS keys, which its config holds, are masked.
   */
  caddyLog: protectedProcedure
    .input(z.object({ tail: z.number().int().min(1).max(5000).default(500) }))
    .query(async ({ ctx, input }) => {
      const { app } = ctx
      const { docker } = app.docker.get()
      const info = await docker
        .getContainer(app.cfg.caddyContainer)
        .inspect()
        .catch((err) => {
          if (isNotFound(err)) return null
          throw err
        })
      if (!info)
        return { lines: [] as RuntimeLine[], note: 'The proxy has no container yet' as string | null }
      if (!isOurs(info.Config.Labels, app.instanceId))
        return {
          lines: [],
          note: `${app.cfg.caddyContainer} was not created by this Space station; its log is not shown`,
        }
      const redact = dnsTokenRedactor(app)
      const lines = await tailContainerLogs(docker, info.Id, input.tail)
      return { lines: lines.map((l) => ({ ...l, m: redact(l.m) })), note: null }
    }),

  /** Root certificate of Caddy's internal CA, for devices to trust the internal-CA domains. */
  rootCertificate: protectedProcedure.query(async ({ ctx }) => ({
    pem: await ctx.app.caddy.rootCertificate(),
  })),

  /**
   * The panel's own hostname through Caddy (Domains → Space station address). null removes it. HTTPS domains only:
   * on plain HTTP the password and the session cookie would cross the network in the clear. `update` keeps the
   * domain on HTTPS and `delete` keeps the domain.
   */
  setPanelRoute: protectedProcedure
    .input(z.object({ route: z.object({ domainId: idSchema, subdomain: subdomainSchema }).nullable() }))
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      if (input.route) {
        const d = getDomain(app, input.route.domainId) ?? fail('Domain not found', 'NOT_FOUND')
        if (d.cert_mode === 'http')
          fail(
            `${d.name} is plain HTTP, and Space station's address needs HTTPS: its password and session would cross the network in the clear. Pick a domain with Let's Encrypt or the local CA, or switch ${d.name} to one of them in its certificate settings.`,
          )
        const host = hostnameFor(input.route.subdomain, d.name)
        const clash = knownRouteUses(app).find((u) => u.hostname === host)
        if (clash) fail(`${host} is used by ${clash.projectSlug}/${clash.serviceSlug}`)
        const lan = externalHostnames(app).get(host)
        if (lan) fail(`${host} is a LAN host that goes to ${lan}`)
      }
      app.settings.set('panelRoute', input.route)
      syncAllowedHosts(app)
      audit(app.db, {
        actor: ctx.user.username,
        action: 'settings.panel_route',
        detail: panelHostname(app) ?? 'removed',
        ip: ctx.ip,
      })
      app.bus.change({ kind: 'settings' })
      app.bus.change({ kind: 'domains' })
      reconfigure(app)
      return { hostname: panelHostname(app) }
    }),
})
