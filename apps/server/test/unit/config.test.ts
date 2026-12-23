import { describe, expect, it } from 'vitest'
import { loadConfig } from '#/config.ts'

describe('loadConfig', () => {
  it('counts an empty or blank variable as not set', () => {
    const names = [
      'SPACE_STATION_PORT',
      'SPACE_STATION_HOST',
      'SPACE_STATION_DATA_DIR',
      'SPACE_STATION_HOST_DATA_DIR',
      'SPACE_STATION_MASTER_KEY_FILE',
      'SPACE_STATION_WEB_DIST',
      'SPACE_STATION_ALLOWED_HOSTS',
      'SPACE_STATION_LOG_LEVEL',
      'SPACE_STATION_DOCKER_HOST',
      'DOCKER_HOST',
      'SPACE_STATION_CADDY_CONTAINER',
      'SPACE_STATION_CADDY_HTTP_PORT',
      'SPACE_STATION_CADDY_HTTPS_PORT',
      'SPACE_STATION_ACME_CA',
    ]
    for (const NODE_ENV of ['production', 'development'])
      for (const value of ['', '  '])
        expect(loadConfig({ NODE_ENV, ...Object.fromEntries(names.map((n) => [n, value])) })).toEqual(
          loadConfig({ NODE_ENV }),
        )
    expect(
      loadConfig({ NODE_ENV: 'production', SPACE_STATION_PORT: '', SPACE_STATION_HOST: '' }),
    ).toMatchObject({ port: 3000, host: '0.0.0.0', dataDir: '/data', masterKeyFile: '/data/master.key' })
    expect(loadConfig({ SPACE_STATION_DOCKER_HOST: '', DOCKER_HOST: 'unix:///d.sock' }).dockerHost).toBe(
      'unix:///d.sock',
    )
  })

  it('takes port 0 only for Space station itself, and names a variable that is no port', () => {
    expect(loadConfig({ SPACE_STATION_PORT: '0' }).port).toBe(0)
    expect(() => loadConfig({ SPACE_STATION_CADDY_HTTP_PORT: '0' })).toThrow(
      'SPACE_STATION_CADDY_HTTP_PORT must be a port number, got 0',
    )
    expect(() => loadConfig({ SPACE_STATION_PORT: 'http' })).toThrow(
      'SPACE_STATION_PORT must be a port number, got http',
    )
  })
})
