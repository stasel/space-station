import { PassThrough } from 'node:stream'
import type Docker from 'dockerode'

/** Runs a command in a container (no TTY, no stdin) and collects its output. */
export async function execCollect(
  docker: Docker,
  container: Docker.Container,
  cmd: string[],
  opts: { env?: string[]; timeoutMs?: number; user?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const exec = await container.exec({
    Cmd: cmd,
    Env: opts.env,
    User: opts.user,
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: false,
    Tty: false,
  })
  const stream = await exec.start({ hijack: true, stdin: false })
  const out = new PassThrough()
  const err = new PassThrough()
  const chunks = { out: [] as Buffer[], err: [] as Buffer[] }
  out.on('data', (c: Buffer) => chunks.out.push(c))
  err.on('data', (c: Buffer) => chunks.err.push(c))
  docker.modem.demuxStream(stream, out, err)
  const timeoutMs = opts.timeoutMs ?? 30_000
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      stream.destroy()
      reject(new Error(`Command timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    stream.on('end', () => {
      clearTimeout(timer)
      resolve()
    })
    stream.on('close', () => {
      clearTimeout(timer)
      resolve()
    })
    stream.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
  const info = await exec.inspect()
  return {
    code: info.ExitCode ?? -1,
    stdout: Buffer.concat(chunks.out).toString('utf8'),
    stderr: Buffer.concat(chunks.err).toString('utf8'),
  }
}
