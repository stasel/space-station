import { createHash } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { App } from '#/app.ts'
import { LABEL } from '#/docker/labels.ts'
import { inspectImage, pullImage } from '#/engine/images.ts'
import { workDir } from '#/github/build.ts'
import { run } from '#/security/spawn.ts'

export const CADDY_VERSION = '2.11.9'

/**
 * Official image, for installs that never needed DNS-01 (only internal-CA and HTTP-only domains, no DNS key). Once
 * the DNS image is built, Caddy runs that instead, for good (CaddyManager).
 */
export const STOCK_IMAGE = `caddy:${CADDY_VERSION}-alpine`

/**
 * The DNS provider modules for ACME DNS-01, pinned (the DigitalOcean module has no tags, so a commit). Adding a
 * provider means one line here plus its adapter in dns/providers.ts; the image tag changes with this file.
 */
const DNS_MODULES = [
  'github.com/caddy-dns/digitalocean@04bde2867106',
  'github.com/caddy-dns/cloudflare@v0.2.4',
]

/**
 * The one copy of the DNS image's Dockerfile (there is no file in deploy/). Its text names the image (DNS_IMAGE), so
 * any change to it, comments included, makes every install build a new image and recreate Caddy once.
 */
export const DNS_DOCKERFILE = `# Caddy with the DNS provider modules Space station supports, for ACME DNS-01 (wildcard certificates).
# Built by Space station on the Docker host the first time a domain uses DNS-01.
FROM caddy:${CADDY_VERSION}-builder AS build
RUN xcaddy build ${DNS_MODULES.map((m) => `--with ${m}`).join(' ')}

FROM caddy:${CADDY_VERSION}-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
`

export const DNS_IMAGE = `space-station/caddy-dns:${CADDY_VERSION}-${createHash('sha256').update(DNS_DOCKERFILE).digest('hex').slice(0, 8)}`

export async function imageExists(app: App, ref: string): Promise<boolean> {
  return (await inspectImage(app.docker.get().docker, ref)) !== null
}

/** Pulls the stock image or builds the DNS image, reporting progress lines. */
export async function prepareImage(
  app: App,
  ref: string,
  onLine: (line: string) => void,
  signal: AbortSignal,
): Promise<void> {
  if (ref !== DNS_IMAGE) {
    await pullImage(app.docker.get().docker, ref, { onLine, signal })
    return
  }
  const dir = workDir(app, 'caddy')
  try {
    writeFileSync(join(dir, 'Dockerfile'), DNS_DOCKERFILE)
    onLine(`Building ${DNS_IMAGE} with ${DNS_MODULES.join(', ')}. This takes a few minutes, once.`)
    // The image is shared by every panel install on this host, so it carries no instance label.
    const res = await run(
      'docker',
      [
        'build',
        '--pull',
        '--progress=plain',
        '--tag',
        DNS_IMAGE,
        '--label',
        `${LABEL.managed}=true`,
        '--label',
        `${LABEL.role}=caddy`,
        dir,
      ],
      {
        env: app.cfg.dockerHost ? { DOCKER_HOST: app.cfg.dockerHost } : {},
        onLine: (line) => onLine(line),
        signal,
        timeoutMs: 30 * 60_000,
      },
    )
    if (signal.aborted) throw new Error('Cancelled')
    if (res.timedOut)
      throw new Error('Building the Caddy image was stopped after 30 minutes, the longest it may take')
    if (res.code !== 0) {
      const last = res.stderr.trim().split('\n').slice(-3).join(' ').trim()
      throw new Error(`Building the Caddy image failed (exit ${res.code}): ${last || 'see the build log'}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
