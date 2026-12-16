import { describe, expect, it } from 'vitest'
import {
  binaryBytes,
  clipboardKey,
  exitText,
  leaveKeyName,
  leavesTerminal,
  terminalSocketUrl,
  userSwitch,
} from '../../../web/src/lib/terminal.ts'

// The Terminal tab's rules (the web's lib/terminal.ts): which keys stay with the page rather than the shell, what the
// tab says when the shell ended, and which user switch it offers.

const key = (k: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean } = {}) => ({
  key: k,
  ctrlKey: !!mods.ctrl,
  shiftKey: !!mods.shift,
  altKey: !!mods.alt,
  metaKey: !!mods.meta,
})

describe('leavesTerminal', () => {
  it('is Ctrl+M off a Mac and Control+Shift+M on one, nothing else', () => {
    expect(leavesTerminal(key('m', { ctrl: true }), false)).toBe(true)
    expect(leavesTerminal(key('M', { ctrl: true, shift: true }), true)).toBe(true)
    expect(leavesTerminal(key('M', { ctrl: true, shift: true }), false)).toBe(false)
    expect(leavesTerminal(key('m', { ctrl: true }), true)).toBe(false)
    for (const e of [
      key('m'),
      key('m', { meta: true }),
      key('m', { ctrl: true, alt: true }),
      key('Escape'),
      key('Tab'),
    ])
      expect(leavesTerminal(e, false), JSON.stringify(e)).toBe(false)
    expect(leaveKeyName(false)).toBe('Ctrl+M')
    expect(leaveKeyName(true)).toBe('Control+Shift+M')
  })
})

describe('clipboardKey', () => {
  it('copies with Ctrl+Shift+C and pastes with Ctrl+V off a Mac; Ctrl+C stays an interrupt', () => {
    expect(clipboardKey(key('C', { ctrl: true, shift: true }), false)).toBe('copy')
    expect(clipboardKey(key('v', { ctrl: true }), false)).toBe('paste')
    expect(clipboardKey(key('V', { ctrl: true, shift: true }), false)).toBe('paste')
    expect(clipboardKey(key('c', { ctrl: true }), false)).toBeNull()
    expect(clipboardKey(key('d', { ctrl: true }), false)).toBeNull()
    expect(clipboardKey(key('v'), false)).toBeNull()
  })

  it('leaves every key to the shell on a Mac, where Cmd+C and Cmd+V never reach it', () => {
    expect(clipboardKey(key('C', { ctrl: true, shift: true }), true)).toBeNull()
    expect(clipboardKey(key('v', { ctrl: true }), true)).toBeNull()
  })
})

describe('terminalSocketUrl', () => {
  it('uses wss under https and the page’s own host', () => {
    expect(terminalSocketUrl({ protocol: 'http:', host: '192.168.1.10:3000' }, '/api/x')).toBe(
      'ws://192.168.1.10:3000/api/x',
    )
    expect(terminalSocketUrl({ protocol: 'https:', host: 'station.example.com' }, '/api/x')).toBe(
      'wss://station.example.com/api/x',
    )
  })
})

describe('exitText', () => {
  it('says the container stopped, or the shell ended with its code when that is not 0', () => {
    expect(exitText({ type: 'exit', code: 0, stopped: false })).toBe('The shell ended')
    expect(exitText({ type: 'exit', code: null, stopped: false })).toBe('The shell ended')
    expect(exitText({ type: 'exit', code: 130, stopped: false })).toBe('The shell ended with code 130')
    expect(exitText({ type: 'exit', code: 137, stopped: true })).toBe('The container stopped')
  })
})

describe('userSwitch', () => {
  it("offers root to a container's own user, and the way back, but nothing when that user is root", () => {
    expect(userSwitch(false, 'node')).toBe('root')
    expect(userSwitch(true, 'node')).toBe('container')
    expect(userSwitch(false, '1000:1000')).toBe('root')
    expect(userSwitch(false, 'root')).toBeNull()
    expect(userSwitch(true, '0:0')).toBeNull()
  })
})

describe('binaryBytes', () => {
  it('turns one character into one byte', () => {
    expect([...binaryBytes('\x1b[M !!')]).toEqual([0x1b, 0x5b, 0x4d, 0x20, 0x21, 0x21])
    expect([...binaryBytes('\xff')]).toEqual([0xff])
  })
})
