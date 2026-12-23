/**
 * The service sheet's Terminal tab: a shell in the service's running container, over a WebSocket of its own
 * (packages/shared/src/terminal.ts says what goes over it, the server's http/terminal.ts serves it), drawn by
 * xterm.js. The sheet loads this module on the tab's first visit only (a chunk of its own, with xterm.js), and keeps it
 * mounted while the sheet is open, so a look at another tab keeps the session; closing the sheet closes the socket,
 * which ends the shell.
 *
 * The shell runs as the container's user; Open as root starts another as root, and back. Tab and Escape belong to the
 * shell, so Ctrl+M (Control+Shift+M on a Mac) takes the focus back to the tabs, and the sheet does not close on an
 * Escape typed here (service-sheet.tsx). The rules are in lib/terminal.ts.
 */
import '@xterm/xterm/css/xterm.css'
import {
  isRootUser,
  parseTerminalServerMessage,
  SESSION_ENDED_CLOSE_CODE,
  terminalPath,
} from '@space-station/shared'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useEffect, useId, useRef, useState } from 'react'
import { copyText } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { readSessionKey } from '@/lib/session-key'
import {
  binaryBytes,
  clipboardKey,
  exitText,
  leaveKeyName,
  leavesTerminal,
  TERMINAL_FONT,
  TERMINAL_FONT_SIZE,
  TERMINAL_THEME,
  terminalSocketUrl,
  userSwitch,
} from '@/lib/terminal'
import { sessionEnded } from '@/lib/trpc'
import { cn, IS_MAC } from '@/lib/utils'

type State =
  | { kind: 'connecting' }
  | { kind: 'ready'; user: string; containerUser: string }
  | { kind: 'ended'; text: string }
  | { kind: 'error'; message: string }

export default function ServiceTerminal({ serviceId }: { serviceId: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [term, setTerm] = useState<Terminal | null>(null)
  const socket = useRef<WebSocket | null>(null)
  /** The shell is ready for input: typing and sizes go over the socket only then. */
  const ready = useRef(false)
  /** The user started this session from the tab (New terminal, the user switch): the shell takes the focus. */
  const focusOnReady = useRef(false)
  const [asRoot, setAsRoot] = useState(false)
  /** Bumped by New terminal and Try again: a new socket and shell. */
  const [session, setSession] = useState(0)
  const [state, setState] = useState<State>({ kind: 'connecting' })
  const hintId = useId()

  // one xterm.js for the tab's life, opened once the bundled font is in: it measures the font as it opens
  useEffect(() => {
    const el = box.current
    if (!el) return
    let gone = false
    let t: Terminal | null = null
    let observer: ResizeObserver | null = null
    void document.fonts
      .load(`${TERMINAL_FONT_SIZE}px ${TERMINAL_FONT}`)
      .catch(() => [])
      .then(() => {
        if (gone) return
        const created = new Terminal({
          fontFamily: TERMINAL_FONT,
          fontSize: TERMINAL_FONT_SIZE,
          theme: TERMINAL_THEME,
          cursorBlink: true,
          scrollback: 5000,
          disableStdin: true,
        })
        t = created
        const fit = new FitAddon()
        created.loadAddon(fit)
        created.open(el)
        created.textarea?.setAttribute('aria-describedby', hintId)

        const send = (data: Uint8Array<ArrayBuffer> | string) => {
          const ws = socket.current
          if (ready.current && ws?.readyState === WebSocket.OPEN) ws.send(data)
        }
        const encoder = new TextEncoder()
        created.onData((d) => send(encoder.encode(d)))
        created.onBinary((d) => send(binaryBytes(d)))
        created.onResize(({ cols, rows }) => send(JSON.stringify({ type: 'resize', cols, rows })))
        created.attachCustomKeyEventHandler((e) => {
          if (leavesTerminal(e, IS_MAC)) {
            if (e.type === 'keydown') {
              e.preventDefault()
              el.closest('[role="dialog"]')
                ?.querySelector<HTMLElement>('[role="tab"][data-state="active"]')
                ?.focus()
            }
            return false
          }
          const clip = clipboardKey(e, IS_MAC)
          if (clip === 'copy') {
            if (e.type === 'keydown' && created.hasSelection()) {
              e.preventDefault()
              // over plain HTTP too, where the browser has no navigator.clipboard
              void copyText(created.getSelection(), undefined, el)
            }
            return false
          }
          // the browser pastes into xterm.js's textarea, which sends the text on
          return clip !== 'paste'
        })

        // refit whenever the box changes size; a hidden tab (no size) keeps the size it had
        const refit = () => {
          if (el.clientWidth > 0 && el.clientHeight > 0) fit.fit()
        }
        observer = new ResizeObserver(refit)
        observer.observe(el)
        refit()
        setTerm(created)
      })
    return () => {
      gone = true
      observer?.disconnect()
      t?.dispose()
    }
  }, [hintId])

  // a socket, and a shell, per session: a new one for the other user, New terminal and Try again
  // biome-ignore lint/correctness/useExhaustiveDependencies: `session` is what New terminal and Try again change
  useEffect(() => {
    if (!term) return
    term.reset()
    term.options.disableStdin = true
    ready.current = false
    setState({ kind: 'connecting' })
    const path = terminalPath(serviceId, { cols: term.cols, rows: term.rows }, asRoot)
    const ws = new WebSocket(terminalSocketUrl(window.location, path))
    ws.binaryType = 'arraybuffer'
    socket.current = ws
    // a plain-HTTP session's key comes first: the server opens nothing before it (lib/session-key.ts)
    ws.onopen = () => {
      const key = readSessionKey()
      if (key) ws.send(JSON.stringify({ type: 'auth', key }))
    }
    /** The server said how it ended (exit or error): the close that follows says nothing more. */
    let settled = false
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return term.write(new Uint8Array(e.data as ArrayBuffer))
      const m = parseTerminalServerMessage(e.data)
      if (!m) return
      if (m.type === 'ready') {
        ready.current = true
        term.options.disableStdin = false
        setState({ kind: 'ready', user: m.user, containerUser: m.containerUser })
        // the box may have changed size while it connected
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }))
        if (focusOnReady.current) {
          focusOnReady.current = false
          term.focus()
        }
        return
      }
      settled = true
      setState(
        m.type === 'exit' ? { kind: 'ended', text: exitText(m) } : { kind: 'error', message: m.message },
      )
    }
    ws.onclose = (e) => {
      ready.current = false
      term.options.disableStdin = true
      if (e.code === SESSION_ENDED_CLOSE_CODE) return sessionEnded()
      if (!settled) setState({ kind: 'ended', text: 'The connection closed' })
    }
    return () => {
      ws.onopen = null
      ws.onmessage = null
      ws.onclose = null
      if (socket.current === ws) socket.current = null
      ws.close()
    }
  }, [term, serviceId, asRoot, session])

  /** Starts another session from a button of the tab: the shell then takes the focus. */
  const restart = (root: boolean) => {
    focusOnReady.current = true
    if (root === asRoot) setSession((n) => n + 1)
    else setAsRoot(root)
  }
  const switchTo = state.kind === 'ready' ? userSwitch(asRoot, state.containerUser) : null

  return (
    <div className="flex h-[calc(100vh-15rem)] min-h-64 flex-col overflow-hidden rounded-lg border bg-log">
      <div className="flex min-h-10 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
        {state.kind === 'connecting' && (
          <>
            <Spinner className="size-3.5 text-muted-foreground" />
            <span className="text-muted-foreground">Connecting…</span>
          </>
        )}
        {state.kind === 'ready' && (
          <span className="text-muted-foreground">
            User{' '}
            <span className={cn('font-mono text-foreground', isRootUser(state.user) && 'text-warning')}>
              {state.user}
            </span>
          </span>
        )}
        {state.kind === 'ended' && <span className="text-muted-foreground">{state.text}</span>}
        {state.kind === 'error' && (
          <span role="alert" className="text-destructive">
            {state.message}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {switchTo && (
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => restart(!asRoot)}>
              {switchTo === 'root' ? 'Open as root' : 'Open as the container’s user'}
            </Button>
          )}
          {(state.kind === 'ended' || state.kind === 'error') && (
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => restart(asRoot)}>
              {state.kind === 'ended' ? 'New terminal' : 'Try again'}
            </Button>
          )}
        </div>
      </div>
      <p id={hintId} className="sr-only">
        Press {leaveKeyName(IS_MAC)} to leave the terminal.
      </p>
      {/* xterm.js names its own input ("Terminal input"); the hint above is that input's description */}
      <div ref={box} data-terminal className="min-h-0 flex-1 overflow-hidden px-2 py-1.5" />
    </div>
  )
}
