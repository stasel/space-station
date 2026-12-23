import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import fastifyCookie from '@fastify/cookie'
import fastifyHelmet from '@fastify/helmet'
import fastifyStatic from '@fastify/static'
import fastifyWebsocket from '@fastify/websocket'
import { faviconSvg, parseThemeColor } from '@space-station/shared'
import { type FastifyTRPCPluginOptions, fastifyTRPCPlugin } from '@trpc/server/adapters/fastify'
import Fastify, { type FastifyInstance, LogController } from 'fastify'
import type { App } from '#/app.ts'
import { checkSameOrigin, isAllowedHost } from '#/auth/guards.ts'
import type { Config } from '#/config.ts'
import { renderIndexHtml, themeColor } from '#/core/theme.ts'
import { createContextFactory } from '#/trpc/context.ts'
import type { AppRouter } from '#/trpc/router.ts'
import { registerBackupDownload } from './backup-download.ts'
import { registerTerminal } from './terminal.ts'

/** Pretty one-line logs in development; JSON lines (for docker logs / log shippers) in production. */
function devLogStream() {
  const levels: Record<number, string> = {
    10: 'TRACE',
    20: 'DEBUG',
    30: 'INFO ',
    40: 'WARN ',
    50: 'ERROR',
    60: 'FATAL',
  }
  return {
    write(line: string) {
      try {
        const {
          level,
          time,
          msg,
          pid: _p,
          hostname: _h,
          reqId: _r,
          err,
          ...rest
        } = JSON.parse(line) as Record<string, unknown>
        const t = new Date(time as number).toTimeString().slice(0, 8)
        const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : ''
        const stack =
          err && typeof err === 'object' && 'stack' in err
            ? `\n${String((err as { stack: string }).stack)}`
            : ''
        process.stdout.write(
          `${t} ${levels[level as number] ?? level} ${String(msg ?? '')}${extra}${stack}\n`,
        )
      } catch {
        process.stdout.write(line)
      }
    },
  }
}

/** The largest request body: Fastify enforces it for JSON, tRPC for the bodies it streams itself (multipart). */
const BODY_LIMIT = 2 * 1024 * 1024

/**
 * 180 days, renewed by every visit. Modest on purpose: should the panel's name later lose HTTPS, a browser that
 * remembered it refuses plain HTTP for that long (the direct port, an IP address, is never affected).
 */
export const HSTS = 'max-age=15552000'

export function createFastify(cfg: Config, trustedProxies: ReadonlySet<string>): FastifyInstance {
  return Fastify({
    logger: cfg.production ? { level: cfg.logLevel } : { level: cfg.logLevel, stream: devLogStream() },
    logController: new LogController({ disableRequestLogging: true }),
    // X-Forwarded-* is honoured only from the managed Caddy container, never from arbitrary LAN clients.
    trustProxy: (address: string) => trustedProxies.has(address),
    bodyLimit: BODY_LIMIT,
    routerOptions: { maxParamLength: 5000 },
  })
}

export async function registerHttp(fastify: FastifyInstance, app: App, appRouter: AppRouter): Promise<void> {
  const { cfg } = app
  await fastify.register(fastifyCookie)
  await fastify.register(fastifyHelmet, {
    hsts: false, // sent below, over HTTPS only: the direct port is plain HTTP on the LAN
    crossOriginEmbedderPolicy: false,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  })

  // Caddy terminates TLS but sets no Strict-Transport-Security, so the panel does, when Caddy (the only trusted
  // proxy) says the browser came over HTTPS. Not includeSubDomains: other names under the domain may be HTTP only.
  fastify.addHook('onSend', async (req, reply) => {
    if (req.protocol === 'https') reply.header('strict-transport-security', HSTS)
  })

  // before the guard: its hooks mark upgrade requests, and close the socket of one the guard refuses
  await fastify.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } })

  fastify.addHook('onRequest', async (req, reply) => {
    // Browsers and Caddy send "/path"; the router would also take "http://host/path", with its own host.
    if (!req.url.startsWith('/')) return reply.code(400).type('text/plain').send('Bad request target')
    if (!isAllowedHost(req.headers.host, app.allowedHosts)) {
      return reply.code(421).type('text/plain').send('This hostname is not configured for Space station.')
    }
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase() === 'websocket'
    const mutating = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS'
    // Whatever the path: the router decodes it ("/%61pi/trpc" is "/api/trpc"), and only the API takes these anyway.
    if (upgrade || mutating) {
      const problem = checkSameOrigin(req.headers, req.protocol)
      if (problem) {
        req.log.warn({ url: req.url, problem }, 'blocked cross-origin request')
        return reply.code(403).send({ error: 'Cross-origin request blocked' })
      }
    }
  })

  await fastify.register(fastifyTRPCPlugin, {
    prefix: '/api/trpc',
    useWSS: true,
    trpcOptions: {
      router: appRouter,
      createContext: createContextFactory(app),
      // Fastify's bodyLimit doesn't cover multipart bodies: tRPC reads those itself, before any procedure runs.
      maxBodySize: BODY_LIMIT,
      // A query may come as a POST, with an input too long for a URL in its body (variables.resolve, lib/trpc.ts). It
      // passes the same-origin check above like any change; a change never comes as a GET.
      allowMethodOverride: true,
      keepAlive: { enabled: true, pingMs: 25_000, pongWaitMs: 10_000 },
      onError({ path, error }) {
        if (error.code === 'INTERNAL_SERVER_ERROR')
          app.log.error({ err: error.cause ?? error, path }, 'tRPC error')
      },
    } satisfies FastifyTRPCPluginOptions<AppRouter>['trpcOptions'],
  })

  fastify.get('/api/health', async () => ({
    ok: true,
    docker: app.docker.conn !== null && app.docker.unreachable === null,
  }))
  // The favicon in the accent colour; public like index.html, which links it. ?theme= names the preset (index.html and
  // the web app ask for the current one by name, so a browser's favicon cache never shows an old colour); a value
  // that is no preset reads as the default, and only the preset's own hex values reach the SVG.
  fastify.get<{ Querystring: { theme?: string } }>('/api/favicon.svg', async (req, reply) =>
    reply
      .header('cache-control', 'no-cache')
      .type('image/svg+xml')
      .send(faviconSvg(req.query.theme === undefined ? themeColor(app) : parseThemeColor(req.query.theme))),
  )
  registerBackupDownload(fastify, app)
  registerTerminal(fastify, app)

  if (cfg.webDist && existsSync(join(cfg.webDist, 'index.html'))) {
    const indexPath = join(cfg.webDist, 'index.html')
    await fastify.register(fastifyStatic, {
      root: cfg.webDist,
      wildcard: false,
      index: false,
      // index.html always goes through the not-found handler below, which writes the accent colour into it
      allowedPath: (path) => path !== '/index.html',
      // the web app's build writes a .br and a .gz next to each script and stylesheet (apps/web/vite.config.ts); a
      // browser that takes neither, or a build without them, gets the file itself
      preCompressed: true,
      // @fastify/static defaults to max-age 0 and no immutable; hashed assets can be cached forever.
      setHeaders(res, path) {
        if (path.includes('/assets/')) res.header('cache-control', 'public, max-age=31536000, immutable')
        else res.header('cache-control', 'no-cache')
      },
    })
    // Every page of the app is index.html, with the accent colour on <html data-theme> so the first paint has it and
    // the CSP needs no inline script. Read on each request, as sendFile did: a rebuild of the web app takes effect.
    // Not so for a missing asset: a tab left open across an upgrade asks for the old version's scripts, and a page in
    // their place would hide that they are gone.
    fastify.setNotFoundHandler(async (req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/'))
        return reply
          .header('cache-control', 'no-cache')
          .type('text/html; charset=utf-8')
          .send(renderIndexHtml(await readFile(indexPath, 'utf8'), themeColor(app)))
      return reply.code(404).send({ error: 'Not found' })
    })
  }
}
