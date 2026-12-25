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

/**
 * Runs a command in a container (no TTY) and collects its output; ExecTimeoutError when it takes too long.
 *
 * `stdin`: bytes the command reads from its standard input (a file's new content, docker/volume-files.ts). They are
 * written and the input is then left open: Docker Desktop does not always pass on the end of the input, and a command
 * that waited for it would never end. So the command must read a known number of bytes (`head -c <n>`), and read them
 * on every path it can take: one that ends before it did would break the connection the output comes back on.
 */
export async function execCollect(
  docker: Docker,
  container: Docker.Container,
  cmd: string[],
  opts: { env?: string[]; timeoutMs?: number; user?: string; stdin?: Buffer } = {},
): Promise<ExecResult> {
  const stdin = opts.stdin !== undefined
  const exec = await container.exec({
    Cmd: cmd,
    Env: opts.env,
    User: opts.user,
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: stdin,
    Tty: false,
  })
  const stream = await exec.start({ hijack: true, stdin })
  const out = new PassThrough()
  const err = new PassThrough()
  const chunks = { out: [] as Buffer[], err: [] as Buffer[] }
  out.on('data', (c: Buffer) => chunks.out.push(c))
  err.on('data', (c: Buffer) => chunks.err.push(c))
  docker.modem.demuxStream(stream, out, err)
  if (opts.stdin?.length) stream.write(opts.stdin)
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
      // A command that ended without reading all of its input leaves the rest of it unsent, and the connection then
      // fails as it closes: the command still ran, and its exit code says how (read below).
      if (stdin) resolve()
      else reject(e)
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
