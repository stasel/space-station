import { describe, expect, it } from 'vitest'
import {
  isRootUser,
  parseTerminalClientMessage,
  parseTerminalServerMessage,
  SESSION_KEY_MAX_LENGTH,
  TERMINAL_COLS,
  TERMINAL_ROWS,
  terminalPath,
  terminalUser,
  validTerminalSize,
} from '../src/index.ts'

// The messages of a service's terminal (terminal.ts), which the server's http/terminal.ts and the web's
// service-terminal.tsx both read: a message either side does not know is null, never half-read.

describe('parseTerminalClientMessage', () => {
  it('reads a resize within the limits', () => {
    expect(parseTerminalClientMessage('{"type":"resize","cols":80,"rows":24}')).toEqual({
      type: 'resize',
      cols: 80,
      rows: 24,
    })
    expect(
      parseTerminalClientMessage(
        JSON.stringify({ type: 'resize', cols: TERMINAL_COLS.max, rows: TERMINAL_ROWS.max }),
      ),
    ).not.toBeNull()
  })

  it('reads a session key, of a bounded length', () => {
    expect(parseTerminalClientMessage('{"type":"auth","key":"abc"}')).toEqual({ type: 'auth', key: 'abc' })
    for (const key of ['', 'x'.repeat(SESSION_KEY_MAX_LENGTH + 1), 42])
      expect(parseTerminalClientMessage(JSON.stringify({ type: 'auth', key }))).toBeNull()
  })

  it('refuses sizes out of range or not whole, other types, and text that is no JSON', () => {
    for (const text of [
      '{"type":"resize","cols":1,"rows":24}',
      '{"type":"resize","cols":80,"rows":0}',
      '{"type":"resize","cols":501,"rows":24}',
      '{"type":"resize","cols":80,"rows":201}',
      '{"type":"resize","cols":80.5,"rows":24}',
      '{"type":"resize","cols":"80","rows":24}',
      '{"type":"resize","cols":80}',
      '{"type":"input","data":"ls"}',
      '{"type":"ready","user":"root","containerUser":"root"}',
      'ls -la',
      '',
      'null',
      '[]',
    ])
      expect(parseTerminalClientMessage(text), text).toBeNull()
  })
})

describe('parseTerminalServerMessage', () => {
  it('reads ready, exit and error', () => {
    expect(parseTerminalServerMessage('{"type":"ready","user":"root","containerUser":"node"}')).toEqual({
      type: 'ready',
      user: 'root',
      containerUser: 'node',
    })
    expect(parseTerminalServerMessage('{"type":"exit","code":3,"stopped":false}')).toEqual({
      type: 'exit',
      code: 3,
      stopped: false,
    })
    expect(parseTerminalServerMessage('{"type":"exit","code":null,"stopped":true}')).toEqual({
      type: 'exit',
      code: null,
      stopped: true,
    })
    expect(parseTerminalServerMessage('{"type":"error","message":"The service is not running"}')).toEqual({
      type: 'error',
      message: 'The service is not running',
    })
  })

  it('refuses what it does not know', () => {
    for (const text of [
      '{"type":"ready","user":"root"}',
      '{"type":"exit","code":"3","stopped":false}',
      '{"type":"exit","code":3}',
      '{"type":"error"}',
      '{"type":"resize","cols":80,"rows":24}',
      'not json',
    ])
      expect(parseTerminalServerMessage(text), text).toBeNull()
  })
})

describe('validTerminalSize', () => {
  it('takes whole numbers within the limits only', () => {
    expect(validTerminalSize(80, 24)).toBe(true)
    expect(validTerminalSize(TERMINAL_COLS.min, TERMINAL_ROWS.min)).toBe(true)
    expect(validTerminalSize(TERMINAL_COLS.min - 1, 24)).toBe(false)
    expect(validTerminalSize(80, TERMINAL_ROWS.max + 1)).toBe(false)
    expect(validTerminalSize(Number.NaN, 24)).toBe(false)
    expect(validTerminalSize(80, 24.5)).toBe(false)
  })
})

describe('terminalPath', () => {
  it('names the service and the size, and asks for root only when it should', () => {
    expect(terminalPath('svc_0000000001', { cols: 120, rows: 40 })).toBe(
      '/api/services/svc_0000000001/terminal?cols=120&rows=40',
    )
    expect(terminalPath('svc_0000000001', { cols: 120, rows: 40 }, true)).toBe(
      '/api/services/svc_0000000001/terminal?cols=120&rows=40&root=1',
    )
    // an id is never trusted to be a plain path segment
    expect(terminalPath('a/b?c', { cols: 80, rows: 24 })).toBe(
      '/api/services/a%2Fb%3Fc/terminal?cols=80&rows=24',
    )
  })
})

describe('terminalUser and isRootUser', () => {
  it("name the container's user as Docker gives it, root when it gives none", () => {
    expect(terminalUser('')).toBe('root')
    expect(terminalUser('  ')).toBe('root')
    expect(terminalUser('node')).toBe('node')
    expect(terminalUser('1000:1000')).toBe('1000:1000')
  })

  it('tell root by name or uid, whatever the group', () => {
    for (const u of ['', 'root', '0', '0:0', 'root:wheel', '0:1000']) expect(isRootUser(u), u).toBe(true)
    for (const u of ['node', '1000', '1000:0', 'rooted', '00x']) expect(isRootUser(u), u).toBe(false)
  })
})
