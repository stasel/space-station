import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sharedNamesNetwork, sharedNetwork } from '#/core/naming.ts'
import { execCollect } from '#/docker/exec.ts'
import { run } from '#/security/spawn.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
const tag = Math.floor(Math.random() * 1e6)
const projectA = `itesta${tag}`
const projectB = `itestb${tag}`
const shared = `itestnet${tag}`

beforeAll(async () => {
  h = await bootPanel()
})

afterAll(async () => {
  await h?.close()
})

/** A busybox service that only sleeps, with a short health gate. */
async function sleeper(projectId: string, name: string, networks: string[] = []): Promise<string> {
  const id = (
    await h.api.services.create.mutate({ projectId, name, source: { type: 'image', image: 'busybox:1.37' } })
  ).id
  const deploy = (await h.api.services.get.query({ id })).effective?.deploy
  if (!deploy) throw new Error('no deploy settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: {
        ...deploy,
        watchSeconds: 1,
        healthTimeoutSeconds: 60,
        stopTimeoutSeconds: 1,
        command: ['sleep', '3600'],
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  if (networks.length)
    await h.api.services.update.mutate({
      id,
      change: { section: 'networking', value: { mode: 'bridge', shared: networks } },
    })
  return id
}

async function deployAll(projectId: string) {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 120_000))))
    expect(d.status, d.error ?? '').toBe('active')
  // active as soon as it is activated; the engine joins the names networks after that
  await Promise.all(deploymentIds.map((x) => h.panel.app.engine.whenDone(x)))
}

async function containerOf(serviceId: string) {
  const name = (await h.api.services.get.query({ id: serviceId })).activeDeployment?.containerName
  if (!name) throw new Error('no active container')
  return h.panel.app.docker.get().docker.getContainer(name)
}

/** What Docker's embedded DNS answers for a name inside the service's container. */
async function lookup(serviceId: string, name: string): Promise<string> {
  const { docker } = h.panel.app.docker.get()
  const r = await execCollect(docker, await containerOf(serviceId), ['nslookup', name])
  return `${r.stdout}\n${r.stderr}`
}

/** The service's container's addresses, on every network it is on. */
async function ipsOf(serviceId: string): Promise<string[]> {
  const nets = (await (await containerOf(serviceId)).inspect()).NetworkSettings.Networks
  return Object.values(nets).flatMap((n) => (n?.IPAddress ? [n.IPAddress] : []))
}

/** Every name each service of an exported project has on a network, as `docker compose config` reads the file. */
async function composeNamesOn(projectId: string, network: string): Promise<string[]> {
  const out = await h.api.projects.exportCompose.mutate({ id: projectId })
  const dir = mkdtempSync(join(tmpdir(), 'space-station-compose-'))
  try {
    writeFileSync(join(dir, out.filename), out.yaml)
    const r = await run(
      'docker',
      ['compose', '-f', out.filename, '--profile', 'stopped', 'config', '--format', 'json'],
      {
        cwd: dir,
        capture: true,
        timeoutMs: 60_000,
      },
    )
    if (r.code !== 0) throw new Error(`docker compose config failed:\n${r.stderr}\n---\n${out.yaml}`)
    const cfg = JSON.parse(r.stdout) as {
      services: Record<string, { networks?: Record<string, { aliases?: string[] } | null> }>
    }
    // Compose makes the service's own name an alias on every network it joins
    return Object.entries(cfg.services).flatMap(([name, s]) =>
      s.networks && network in s.networks ? [name, ...(s.networks[network]?.aliases ?? [])] : [],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const hasIp = (output: string, ip: string) =>
  new RegExp(`(^|[^0-9.])${ip.replaceAll('.', '\\.')}($|[^0-9.])`, 'm').test(output)

describe('container hostnames', () => {
  it("never let another project's service answer for a bare service name", async () => {
    await h.api.networks.create.mutate({ slug: shared })
    const a = (await h.api.projects.create.mutate({ name: 'A', slug: projectA })).id
    const b = (await h.api.projects.create.mutate({ name: 'B', slug: projectB })).id
    const aDb = await sleeper(a, 'db')
    const aWeb = await sleeper(a, 'web', [shared])
    const bDb = await sleeper(b, 'db', [shared])
    await deployAll(a)
    await deployAll(b)

    // the hostname is the private name, so the shared network (and its names network) knows B's db only by that
    const bInfo = await (await containerOf(bDb)).inspect()
    expect(bInfo.Config.Hostname).toBe(`db.${projectB}.internal`)
    for (const net of [sharedNetwork(shared), sharedNamesNetwork(shared)]) {
      const dnsNames = (bInfo.NetworkSettings.Networks[net] as { DNSNames?: string[] } | undefined)?.DNSNames
      expect(dnsNames ?? []).not.toContain('db')
      expect(dnsNames ?? []).toContain(`db.${projectB}.internal`)
    }
    const aIps = await ipsOf(aDb)
    const bIps = await ipsOf(bDb)
    expect(aIps.length && bIps.length).toBeTruthy()

    // controls: each name reaches its own container (through the names networks)
    const aAnswer = await lookup(aWeb, 'db')
    expect(aIps.some((ip) => hasIp(aAnswer, ip))).toBe(true)
    const bAnswer = await lookup(aWeb, `db.${projectB}.internal`)
    expect(bIps.some((ip) => hasIp(bAnswer, ip))).toBe(true)

    // while A's db is down (a recreate, a crash, a stop), `db` must not lead to B's db over the shared network
    await h.api.services.stop.mutate({ id: aDb })
    const down = await lookup(aWeb, 'db')
    expect(bIps.filter((ip) => hasIp(down, ip))).toEqual([])

    // the Compose exports of both projects keep the same rule: no bare name on the shared network
    const aNames = await composeNamesOn(a, sharedNetwork(shared))
    const bNames = await composeNamesOn(b, sharedNetwork(shared))
    expect([...new Set(aNames)]).toEqual([`web.${projectA}.internal`])
    expect([...new Set(bNames)]).toEqual([`db.${projectB}.internal`])
  })
})
