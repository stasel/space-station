import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

// The two compose files that run Space station (deploy/): the one that builds the image and the one for the published
// image read the same .env, so a variable only one of them passes on is silently ignored by the other.

const deploy = join(dirname(fileURLToPath(import.meta.url)), '../../../../deploy')
const read = (name: string) => readFileSync(join(deploy, name), 'utf8')
type Service = { environment: Record<string, string>; ports: string[]; volumes: string[] }
const service = (name: string) =>
  (parse(read(name)) as { services: { 'space-station': Service } }).services['space-station']

const built = service('docker-compose.yml')
const published = service('docker-compose.image.yml')

describe('the compose files in deploy/', () => {
  it('give the container the same environment and volumes', () => {
    expect(published.environment).toEqual(built.environment)
    expect(published.volumes).toEqual(built.volumes)
  })

  it('both use every variable .env.example documents, but the image, which only one of them pulls', () => {
    const documented = [...read('.env.example').matchAll(/^(SPACE_STATION_\w+)=/gm)].map((m) => String(m[1]))
    expect(documented).toContain('SPACE_STATION_ACME_CA')
    for (const s of [built, published]) {
      const used = JSON.stringify([s.environment, s.ports, s.volumes])
      for (const name of documented) expect(used, name).toContain(`\${${name}:`)
    }
  })
})
