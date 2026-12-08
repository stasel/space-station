import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['packages/*/test/**/*.test.ts', 'apps/server/test/unit/**/*.test.ts'],
        },
      },
      {
        // Needs a Docker daemon. Everything it creates is labelled with a throwaway instance id and removed.
        test: {
          name: 'docker',
          environment: 'node',
          include: ['apps/server/test/docker/**/*.test.ts'],
          testTimeout: 300_000,
          hookTimeout: 300_000,
          fileParallelism: false,
          // the panel's own Docker objects (Caddy, edge networks) get a per-run prefix, apart from a dev instance
          env: { SPACE_STATION_DOCKER_PREFIX: `stationtest${Math.floor(Math.random() * 1e6)}` },
        },
      },
    ],
  },
})
