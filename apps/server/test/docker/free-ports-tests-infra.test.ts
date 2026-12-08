import { createServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { findFreePort, findFreePorts } from './harness.ts'

// The harness's free ports, which the Docker tests publish on the host (Caddy's HTTP and HTTPS ports, host ports of
// services): each one free when it is handed out, and no two the same.

/** Whether something can listen on the port of 127.0.0.1 right now. */
function canListen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const srv = createServer()
    srv.once('error', () => done(false))
    srv.listen({ port, host: '127.0.0.1' }, () => srv.close(() => done(true)))
  })
}

describe('findFreePorts', () => {
  it('gives a different port for each name, each one free', async () => {
    const ports = await findFreePorts('http', 'https', 'other')
    const values = [ports.http, ports.https, ports.other]
    expect(new Set(values).size).toBe(3)
    for (const port of values) {
      expect(port).toBeGreaterThan(0)
      expect(await canListen(port)).toBe(true)
    }
  })

  it('never hands out a port something listens on', async () => {
    const holder = createServer()
    await new Promise<void>((done) => holder.listen({ port: 0, host: '127.0.0.1' }, done))
    const { port: held } = holder.address() as { port: number }
    try {
      for (let i = 0; i < 20; i++) {
        const port = await findFreePort()
        expect(port).not.toBe(held)
        expect(await canListen(port)).toBe(true)
      }
    } finally {
      await new Promise((done) => holder.close(done))
    }
  })
})
