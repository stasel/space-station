import { PassThrough } from 'node:stream'
import type Docker from 'dockerode'

/** What a command printed and how it ended. */
export interface ExecResult {
  code: number
  stdout: string
  stderr: string
  /**
   * stdout as the bytes the command wrote, for output that may not be UTF-8 (file names): `stdout` decodes it, and
   * turns bytes that are no UTF-8 into U+FFFD.
   */
  stdoutBytes: Buffer
}

/**
 * The command did not end within its time: its own class, so a caller tells it apart from Docker's errors, some of
 * which say "timed out" too (a registry's TLS handshake, say).
 */
export class ExecTimeoutError extends Error {
  override name = 'ExecTimeoutError'
  constructor(timeoutMs: number) {
    super(`Command timed out after ${timeoutMs}ms`)
  }
}

/** Runs a command in a container (no TTY, no stdin) and collects its output; ExecTimeoutError when it takes too long. */
export async function execCollect(
  docker: Docker,
  container: Docker.Container,
  cmd: string[],
  opts: { env?: string[]; timeoutMs?: number; user?: string } = {},
): Promise<ExecResult> {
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
      reject(new ExecTimeoutError(timeoutMs))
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
  const stdoutBytes = Buffer.concat(chunks.out)
  return {
    code: info.ExitCode ?? -1,
    stdout: stdoutBytes.toString('utf8'),
    stderr: Buffer.concat(chunks.err).toString('utf8'),
    stdoutBytes,
  }
}
