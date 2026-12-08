import type Docker from 'dockerode'

const BLOCK = 512

function writeString(buf: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > length) throw new Error(`tar header field too long: ${value}`)
  bytes.copy(buf, offset)
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  // length - 1 digits, then NUL
  writeString(buf, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`)
}

/**
 * A ustar archive holding one regular file, for Docker's archive API (`putArchive`), which is how files get into a
 * container without a shell or a bind mount.
 */
export function tarFile(name: string, content: string | Buffer, mode = 0o644, mtime = Date.now()): Buffer {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw new Error(`Unsupported file name for the archive: ${name}`)
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  const header = Buffer.alloc(BLOCK, 0)
  writeString(header, 0, 100, name)
  writeOctal(header, 100, 8, mode)
  writeOctal(header, 108, 8, 0) // uid
  writeOctal(header, 116, 8, 0) // gid
  writeOctal(header, 124, 12, data.length)
  writeOctal(header, 136, 12, Math.floor(mtime / 1000))
  header.fill(' ', 148, 156) // checksum is computed with this field as spaces
  header.write('0', 156) // regular file
  writeString(header, 257, 6, 'ustar\0')
  writeString(header, 263, 2, '00')
  writeString(header, 265, 32, 'root')
  writeString(header, 297, 32, 'root')
  let sum = 0
  for (const byte of header) sum += byte
  writeString(header, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `)
  const padding = Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK, 0)
  return Buffer.concat([header, data, padding, Buffer.alloc(BLOCK * 2, 0)])
}

/** Writes one file into a container (running or not, volumes included). */
export async function putFile(
  container: Docker.Container,
  dir: string,
  name: string,
  content: string | Buffer,
  mode = 0o644,
): Promise<void> {
  await container.putArchive(tarFile(name, content, mode), { path: dir })
}
