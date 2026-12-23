import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { brotliCompress, gzip } from 'node:zlib'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const apiTarget = process.env.SPACE_STATION_API_URL ?? 'http://127.0.0.1:3000'

/**
 * Writes a .br and a .gz next to each script and stylesheet, which the server sends instead (`preCompressed`,
 * apps/server/src/http/server.ts): about a third of the bytes, compressed once and at the best level. Both, because
 * browsers take Brotli over HTTPS only, and the direct port is plain HTTP. The fonts are compressed already.
 */
function compressAssets(): Plugin {
  return {
    name: 'compress-assets',
    apply: 'build',
    async writeBundle({ dir = '' }, bundle) {
      const files = Object.keys(bundle).filter((f) => /\.(js|css)$/.test(f))
      await Promise.all(
        files.map(async (f) => {
          const path = join(dir, f)
          // as written: what later plugins still changed in the bundle is in the file
          const data = await readFile(path)
          // Brotli's default is its best level; gzip's is not
          await writeFile(`${path}.br`, await promisify(brotliCompress)(data))
          await writeFile(`${path}.gz`, await promisify(gzip)(data, { level: 9 }))
        }),
      )
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), compressAssets()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: apiTarget, ws: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
