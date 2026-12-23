import type { Advanced } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  commandText,
  devicesText,
  editedCommand,
  readCommand,
  readDevices,
  readRecord,
  readTmpfs,
  recordText,
  tmpfsText,
} from '../../../web/src/lib/settings-text.ts'

// The service sheet's settings edited as text (web app, lib/settings-text.ts): what is stored survives opening a
// section, and staging something else in it, also where its text cannot say it.

describe('commands', () => {
  it('reads what a command field says', () => {
    expect(readCommand(' redis-server --save "60 1" ')).toEqual({
      value: ['redis-server', '--save', '60 1'],
      error: null,
    })
    expect(readCommand('  ')).toEqual({ value: null, error: null })
    expect(readCommand('sh -c "open')).toEqual({ value: null, error: 'Unterminated double quote' })
  })

  it('keeps the stored command until the field is typed in: [] switches the entrypoint off, null does not', () => {
    for (const stored of [null, [], ['/bin/sh', '-c', 'a\nb']])
      expect(editedCommand(null, stored)).toEqual({ text: commandText(stored), value: stored, error: null })
    expect(editedCommand('nginx -g', [])).toEqual({ text: 'nginx -g', value: ['nginx', '-g'], error: null })
    // emptied by hand: the image's own again
    expect(editedCommand('', [])).toEqual({ text: '', value: null, error: null })
    expect(editedCommand('"', ['nginx'])).toEqual({
      text: '"',
      value: null,
      error: 'Unterminated double quote',
    })
  })

  it('keeps the lines of a script through an edit of its text', () => {
    const script = 'mc alias set local http://minio:9000 a b\nmc mb local/data\nexit 0\n'
    const text = commandText(['/bin/sh', '-c', script])
    expect(editedCommand(`${text} x`, null).value).toEqual(['/bin/sh', '-c', script, 'x'])
  })
})

describe('labels and sysctls', () => {
  const stored = {
    'traefik.rule': 'Host(`x`)\n',
    note: 'first line\nsecond line\n',
    padded: ' x ',
    windows: 'one\r\ntwo',
    plain: 'a=b',
    empty: '',
  }

  it('reads "key=value" lines, trimmed, a line without "=" as a key with no value', () => {
    expect(readRecord(' a = 1 \n\nb=x=y\nc\n', {})).toEqual({ a: '1', b: 'x=y', c: '' })
    expect(readRecord('', stored)).toEqual({})
  })

  it('gives back what is stored while the text is untouched', () => {
    expect(readRecord(recordText(stored), stored)).toEqual(stored)
  })

  it('keeps the values a line cannot say when another label is edited, added or removed', () => {
    // as a text field gives it back: every line break is \n
    const text = recordText(stored).replaceAll('\r\n', '\n')
    expect(readRecord(text.replace('plain=a=b', 'plain=c'), stored)).toEqual({ ...stored, plain: 'c' })
    expect(readRecord(`new=1\n${text}\nlast=2`, stored)).toEqual({ new: '1', ...stored, last: '2' })
    const { plain: _, ...rest } = stored
    expect(readRecord(text.replace('plain=a=b\n', ''), stored)).toEqual(rest)
  })

  it('keeps a value that ends in a line break when a label is typed on the empty line it leaves', () => {
    const last = { plain: 'a', note: 'first line\nsecond line\n' }
    expect(readRecord(`${recordText(last)}new=1`, last)).toEqual({ ...last, new: '1' })
    // the empty line between two labels removed, and the second one edited
    const two = { note: 'first line\nsecond line\n', z: '1' }
    expect(readRecord('note=first line\nsecond line\nz=2', two)).toEqual({ ...two, z: '2' })
  })

  it('reads the lines of a value that was itself edited, and a longer value than the stored one', () => {
    expect(readRecord('note=first\nsecond line', stored)).toEqual({ note: 'first', 'second line': '' })
    expect(readRecord('padded= x y', stored)).toEqual({ padded: 'x y' })
    expect(readRecord('a=12', { a: '1' })).toEqual({ a: '12' })
  })
})

describe('devices', () => {
  const usb = { hostPath: '/dev/ttyUSB0', containerPath: '/dev/ttyACM0', permissions: 'rw' }
  // its path has colons, which split a line
  const byPath = {
    hostPath: '/dev/serial/by-path/pci-0000:00:14.0',
    containerPath: '/dev/serial0',
    permissions: 'rwm',
  }

  it('fills in the container path and the permissions a line leaves out', () => {
    expect(readDevices('/dev/dri\n/dev/a:/dev/b\n/dev/a::r', [])).toEqual([
      { hostPath: '/dev/dri', containerPath: '/dev/dri', permissions: 'rwm' },
      { hostPath: '/dev/a', containerPath: '/dev/b', permissions: 'rwm' },
      { hostPath: '/dev/a', containerPath: '/dev/a', permissions: 'r' },
    ])
  })

  it('keeps a stored device whose path has colons, also beside an edit', () => {
    const stored = [usb, byPath]
    expect(readDevices(devicesText(stored), stored)).toEqual(stored)
    expect(readDevices(`/dev/dri\n${devicesText([byPath])}`, stored)).toEqual([
      { hostPath: '/dev/dri', containerPath: '/dev/dri', permissions: 'rwm' },
      byPath,
    ])
  })
})

describe('tmpfs mounts', () => {
  it('reads "path" and "path:size in MB", and reports every other line', () => {
    const tmpfs: Advanced['tmpfs'] = [
      { target: '/tmp', sizeMb: 64 },
      { target: '/run', sizeMb: null },
    ]
    expect(tmpfsText(tmpfs)).toBe('/tmp:64\n/run')
    expect(readTmpfs(tmpfsText(tmpfs))).toEqual({ value: tmpfs, invalid: [] })
    expect(readTmpfs('/tmp:64m\n/cache : 8\n/a:0')).toEqual({
      value: [{ target: '/cache', sizeMb: 8 }],
      invalid: ['/tmp:64m', '/a:0'],
    })
  })
})
