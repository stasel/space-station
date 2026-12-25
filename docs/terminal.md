# Terminal

The service sheet's Terminal tab is a shell in the service's running container, in the browser: what `docker exec -it
<container> sh` gives on the server, without SSH. It runs bash when the image has it, else sh, as the container's user,
or as root when asked.

This page is the reference for the feature: what it does, how the code is laid out, how it works, why it was built this
way, and what to watch for when you change it. For the rest of the system, read [architecture.md](architecture.md).

## In short

- **Where**: the Terminal tab of a service's sheet, between Logs and Advanced, and the Terminal item of the service
  card's menu (right click), which opens the sheet on that tab (`?tab=terminal`). Both are unavailable for a service
  that was never deployed.
- **Who it runs as**: the container's user (the service's User setting under Advanced, else the image's `USER`, else
  root). "Open as
  root" starts a new shell as uid 0; "Open as the container's user" goes back. Neither is offered when the container's
  user is root already.
- **How long it lives**: while the sheet is open. Switching to another tab and back keeps the session and its output.
  Closing the sheet, reloading the page, signing out or closing the browser ends the shell, with no question first.
- **What is recorded**: each terminal that opens is in the audit log (`service.terminal`, with "as root" when root was
  asked for). What is typed and what the shell prints are never stored or logged.
- **Limits**: 8 terminals at once on a server. Only a running container, and only one that Space station deployed.

## What the user sees

The tab is a dark box with a header row and the terminal under it.

| Header row                                                   | When                                                 |
| ------------------------------------------------------------ | ---------------------------------------------------- |
| Connecting…                                                  | The socket is opening and the shell starting         |
| User `1000` (the name in the warning colour when it is root) | The shell runs. Typing goes to it from now on        |
| The shell ended / The shell ended with code N                | The shell exited (`exit`, Ctrl+D), with New terminal |
| The container stopped                                        | The container stopped or a deploy replaced it        |
| The connection closed                                        | The socket closed without the server saying why      |
| An error in red (`role="alert"`), with Try again             | The terminal could not open: see the messages below  |

The errors a user can meet, each sent by the server before it closes the socket:

| Message                                             | Cause                                                           |
| --------------------------------------------------- | --------------------------------------------------------------- |
| The service is not running                          | No active deployment, its container is gone, stopped or paused  |
| This image has no shell, so a terminal cannot open. | No `sh` on the image's PATH (distroless and scratch images)     |
| 8 terminals are open already. Close one first.      | The server-wide limit                                           |
| Docker is unavailable: …                            | Space station has no connection to Docker                       |
| The terminal could not open: …                      | Docker refused the exec, or the shell did not start within 15 s |
| Service not found                                   | Unknown id, or the container lacks this instance's labels       |
| The terminal's size is out of range                 | The browser asked for a size outside 2–500 columns, 1–200 rows  |

Keys:

| Key                                                   | What it does                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Tab, Escape, Ctrl+C, Ctrl+D, arrows                   | Go to the shell. Escape does not close the sheet while the focus is in the terminal   |
| Ctrl+M (Control+Shift+M on a Mac)                     | Takes the focus back to the sheet's tabs. Ctrl+M is Enter in a shell, so none is lost |
| Cmd+C, Cmd+V (Mac)                                    | Copy and paste, as the browser does them                                              |
| Ctrl+Shift+C, Ctrl+V or Ctrl+Shift+V (Windows, Linux) | Copy the selection, paste. Ctrl+C stays an interrupt                                  |
| Ctrl+K (Windows, Linux)                               | Goes to the shell (cut to the end of the line), not to the command palette            |

The terminal's input carries a description for screen readers: "Press Ctrl+M to leave the terminal." xterm.js names the
input itself ("Terminal input").

## Where the code is

| Part                                               | Where                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------- |
| The messages, size limits, the path, user names    | `packages/shared/src/terminal.ts`                                         |
| The shell: open, read the PID, end, stopped or not | `apps/server/src/docker/terminal.ts`                                      |
| The WebSocket route: checks, audit, flow control   | `apps/server/src/http/terminal.ts`, registered in `http/server.ts`        |
| The session key (plain HTTP)                       | `packages/shared/src/session.ts`, `apps/server/src/auth/sessions.ts`      |
| Closing sockets when a session ends (4401)         | `apps/server/src/auth/socket-registry.ts`                                 |
| The tab: xterm.js, the socket, the header row      | `apps/web/src/features/service-terminal.tsx`                              |
| Its rules: keys, colours, texts, the user switch   | `apps/web/src/lib/terminal.ts` (pure, unit-tested)                        |
| The tab in the sheet, Escape, the chunk            | `apps/web/src/features/service-sheet.tsx` (`ServiceTerminal`, `ChunkTab`) |
| The tab's place and name                           | `apps/web/src/lib/service-tabs.ts`                                        |
| The card menu's item                               | `apps/web/src/lib/service-actions.ts`, `features/service-card-menu.tsx`   |
| Ctrl+K left to the shell                           | `apps/web/src/components/command-palette.tsx`                             |
| Signing in again after 4401                        | `sessionEnded` in `apps/web/src/lib/trpc.ts`                              |

There is no table, migration, tRPC procedure or bus change: a terminal is a socket and a process, and leaves only its
audit entry.

## How it works

### The connection, step by step

1. The tab opens `ws(s)://<host>/api/services/:id/terminal?cols=&rows=[&root=1]`. The size comes from xterm.js after it
   fitted the box, so the shell starts at the right size. A plain GET of that path gets 404 (`@fastify/websocket`).
2. The upgrade passes the request guard of every request (`http/server.ts`: Host allowlist, same-origin Origin). The
   route checks the Origin again and closes with 1008 if it is not the page's own.
3. The session: the `__Host-` cookie of an HTTPS sign-in counts on its own. The plain cookie of a sign-in over HTTP
   needs its session key too, which the browser sends as its first message, `{"type":"auth","key":…}`. The route reads
   nothing else and opens nothing until it arrives, 10 s at most. No cookie, no key or a wrong one: close with 4401.
4. The socket is tracked with its session (`trackSessionSocket`), so signing out, or a session revoked or expired,
   closes it with 4401. The browser then signs in again (`sessionEnded`).
5. The checks, in order: fewer than 8 terminals open, a size within the limits, the service exists, it has an active
   deployment with a container, Docker is connected, the container exists, carries this instance's labels (`isOurs`),
   runs and is not paused. A failed check sends `error` with its message, then closes with 1000.
6. `openTerminal` starts the shell (next section).
7. The audit entry is written: actor, `service.terminal`, `project/service`, "as root" when asked, the IP.
8. The server sends `ready` with the user the shell runs as and the container's own user. The tab enables typing,
   sends its current size once more (the box may have changed meanwhile), and shows the user.
9. From here, binary frames carry typed bytes in and output out, and `resize` frames resize the terminal.
10. When the shell ends on its own, the server waits for the last of its output, sends `exit`, and closes with 1000.
    When the socket closes first, the server ends the shell.

An unexpected error in the route is logged and closes the socket with 1011.

### The messages

Binary frames are the terminal's bytes, both ways, as they are: no base64, no JSON. Text frames are JSON, checked with
zod on both sides (`packages/shared/src/terminal.ts`). A text frame that is no known message is ignored.

| Message                                  | From    | When                                                           |
| ---------------------------------------- | ------- | -------------------------------------------------------------- |
| `{ type: 'auth', key }`                  | browser | First, on a session signed in over plain HTTP only             |
| `{ type: 'resize', cols, rows }`         | browser | The box changed size, and once after `ready`                   |
| `{ type: 'ready', user, containerUser }` | server  | The shell runs                                                 |
| `{ type: 'exit', code, stopped }`        | server  | The shell ended: its code (null if unknown), container stopped |
| `{ type: 'error', message }`             | server  | No terminal; the socket closes next                            |

Close codes: 1000 after `exit` or `error`, 1008 for another origin, 1011 for a failure in the route, 4401 for no
session or a session that ended (`SESSION_ENDED_CLOSE_CODE`, shared with the tRPC socket).

### Opening the shell

`openTerminal` (`docker/terminal.ts`) creates an exec in the container:

- `Cmd: ['sh', '-c', TERMINAL_START]`, where the script prints its own PID on a line of its own, then `exec`s bash if
  `command -v bash` finds it, else sh. `exec` replaces the process, so the PID printed is the interactive shell's.
- `Tty: true` with stdin, stdout and stderr attached, `ConsoleSize: [rows, cols]`, `Env: ['TERM=xterm-256color']`.
- `User: '0'` when root was asked for, else none, which runs it as the container's configured user. The exec is never
  privileged: root in it has the container's capabilities and limits, not more.

The first line of the output is read with `FirstLineReader`, which takes chunks cut anywhere, strips the `\r` that a
TTY adds, and gives up after 4 KiB without a line end. Once the line is in, the stream is paused and whatever came after
the line is written first to the `PassThrough` the route reads, so nothing is lost or shown twice. The PID line never
reaches the browser.

If the first line is not a number, the shell did not start, and the line is Docker's message. An exec that ended with
127, or a message like `executable file not found in $PATH`, is `NoShellError`. Anything else is a `TerminalStartError`
with Docker's words. No line within 15 s is a `TerminalStartError` too.

### Ending the shell

Docker has no call that ends an exec, and a shell whose connection drops keeps running: Docker keeps its terminal open.
So `end()` ends it by its PID:

1. Ask Docker whether the exec still runs (`exec.inspect().Running`). If not, or the exec or container is gone (404),
   there is nothing to end.
2. Run a second, short exec as the same user: `sh -c 'kill -HUP "$1"' sh <pid>`.
3. Ask again every 100 ms, up to 2 s.
4. If it still runs, the same with KILL.
5. Let go of the connection, whatever happened.

HUP first, because it lets programs clean up, and bash passes it on to its jobs. The kill exec runs as
the shell's own user, as a signal between processes of one user needs no privilege: a non-root terminal never causes a
root process. The PID is checked through Docker right before each signal: while Docker says the exec runs, the shell has
not exited, so its PID is not another process's. `end()` returns the same promise when called again.

It runs when the socket closes for any reason, including a browser that stopped answering pings, and for every open
terminal when the server shuts down (a `preClose` hook that waits 5 s at most).

### When the shell ends on its own

`exited` settles once the shell has ended. Docker can close the stream a moment before it records that the exec ended,
so after the stream closes `exited` asks Docker every 100 ms, up to 2 s, until `Running` is false, then gives its
`ExitCode` (null when Docker can no longer say). The route waits for both `exited` and the end of the output, so the
shell's last words arrive before `exit`.

`containerStopped` decides between "the shell ended" and "the container stopped". The container stopped if it no longer
runs, is gone, or runs again since a different start (its `StartedAt` is not the one from when the shell opened: a
restart). Docker kills the shells of a stopping container a moment before it records the stop, so after a killed shell
(code 137, or none) it asks again every 100 ms for up to 1 s before deciding.

If the connection to Docker fails rather than ends, the output ends too (`stream.once('close')`), so the browser is
told instead of showing a terminal that nothing reaches.

### Flow control and limits

| Limit                         | Value                                        | Why                                                     |
| ----------------------------- | -------------------------------------------- | ------------------------------------------------------- |
| Terminals open at once        | 8 per server (`MAX_TERMINALS`)               | A shell each in some container, and a socket each       |
| Output queued for the browser | Paused above 1 MiB, on below 256 KiB         | `yes` would otherwise fill the server's memory          |
| Ping                          | Every 25 s, closed after 10 s without a pong | A browser that slept or lost its network ends its shell |
| Messages before `ready`       | 64 kept, the rest dropped                    | The tab sends none: typing is disabled until `ready`    |
| Waiting for the session key   | 10 s                                         | A socket that never authenticates is not kept           |
| Size                          | 2–500 columns, 1–200 rows                    | Docker is given only sizes that make sense              |
| Starting                      | 15 s, a first line of 4 KiB at most          | A shell that does not start is reported                 |

### The web side

- **Loading.** `service-terminal.tsx` and xterm.js come in a chunk of their own, loaded on the tab's first visit
  (`lazy`). If the chunk cannot be loaded (the server was upgraded since the page was opened), only the tab says so,
  with "Reload the page" (`ChunkTab`), so edits in the other tabs are not lost.
- **Staying open.** The tab's `TabsContent` is force-mounted from its first visit until the sheet closes, and hidden
  while another tab shows. Unmounting it closes the socket, and that ends the shell: the session lives exactly as long
  as the sheet.
- **xterm.js.** One instance for the tab's life, opened after the bundled font (JetBrains Mono) has loaded, as it
  measures the font when it opens. 13 px, 5000 lines of scrollback, the default DOM renderer. The fit add-on sizes it
  to the box on every `ResizeObserver` change; a hidden box (no size) keeps the size it had.
- **A session** is one socket and one shell. New terminal, Try again and the user switch start another, and the old
  one's shell ends. The shell takes the focus when the user started it from one of those buttons, not on the tab's first
  open.
- **Typing** is disabled (`disableStdin`) until `ready` and after the socket closes, and only sent while ready.
- **Escape.** The sheet's `onEscapeKeyDown` prevents its own close when the key comes from inside `[data-terminal]`.
  xterm.js's key handler does not look at `defaultPrevented`, so the shell still gets the Escape.
- **Ctrl+K.** The command palette leaves Ctrl+K alone inside `[data-terminal]` off a Mac. Cmd+K still opens it on a Mac.
- **Copy** off a Mac goes through `copyText`, which works over plain HTTP too, where browsers have no
  `navigator.clipboard`. Paste is the browser's own paste into xterm.js's textarea.
- **Colours.** The panel is dark only: the log viewer's background (`#090909`) and the page's text, with ANSI colours
  that read on it (`TERMINAL_THEME`).
- **4401** calls `sessionEnded()`, which hands over to the same handler as a tRPC call refused for no session: the
  sign-in page (`main.tsx`).

## Security

Access to Space station already means access to the Docker socket, which is root-equivalent on the host (see the
README's security model). The terminal gives an admin no power they did not have; it makes one easy, so it is checked
like everything else and recorded.

- **Who.** A valid session only, from the cookie and, over plain HTTP, the session key that only the panel's own pages
  hold. The key matters here: browsers send a host's cookies to every port of that host, so without it a service
  published on another port of the server could replay the cookie and open a shell.
- **From where.** The Origin must be the page's own, checked by the request guard and again in the route. Browsers do
  not apply CORS to WebSockets, so this is what stops another site from opening a terminal with the user's cookie.
- **Into what.** Only the container of the service's active deployment, and only if it carries this instance's labels
  (`isOurs`). Never Caddy, Space station's helpers, or other containers on the host.
- **As whom.** The container's user unless root is asked for. Root is uid 0 inside the container, with its
  capabilities; the exec is never privileged. Ending a shell never runs as a different user.
- **What is kept.** One audit entry per terminal, with the user, the service, "as root" and the IP. Not the input, not
  the output: those can hold passwords.
- **On the wire.** Over the direct port, keystrokes and output cross the network as plain HTTP, like the rest of the
  panel there. Off your own LAN, use a domain with HTTPS.
- **Resources.** The limits above keep a browser or a noisy command from exhausting the server.
- **CSP.** `connect-src 'self'` already allowed the tRPC socket and allows this one; no change was needed.

## How it was built

The owner asked for "a browser shell to run commands in the container". It was planned, agreed and built on
2026-12-16, and shipped as `0117101` on 2026-12-17.

### Decisions taken with the owner

| Question                 | Decision                                                  | Why                                                                             |
| ------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| The name                 | Terminal, in the UI and in the code                       | "Shell" already names the app's frame in the code (`staged-shell.spec.ts`)      |
| How long a session lives | While the sheet is open                                   | Switching tabs should not lose the work; closing the sheet is a clear end       |
| Which user               | The container's user, root on request                     | What the container runs as is what one debugs as; root is one click when needed |
| Extras                   | Only the card menu's item                                 | No idle timeout, no question before the sheet closes: kept small and direct     |
| New dependencies         | `@xterm/xterm` 6.0.0 and `@xterm/addon-fit` 0.11.0, exact | The usual terminal for the web; loaded only on the tab                          |

### Decisions in the build

| Decision                                                | Why                                                                                                                                                                          |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A WebSocket route of its own, not a tRPC subscription   | Subscriptions carry the server's messages only, and a terminal carries keystrokes too, as raw bytes                                                                          |
| Binary frames for bytes, JSON text frames for the rest  | No encoding of the output, and control messages that cannot be mistaken for typing                                                                                           |
| The size in the URL                                     | The shell starts at its real size (`ConsoleSize`), so its first prompt is drawn right                                                                                        |
| The start script prints its PID, then `exec`s the shell | Docker cannot end an exec; a PID can be signalled, and `exec` keeps it the shell's                                                                                           |
| A check through Docker before each signal               | The plan used a marker in the shell's environment, read from `/proc`. Asking whether the exec runs needs nothing in the image and gives the same safety against a reused PID |
| The kill exec as the shell's own user                   | A signal within one user needs no privilege, so ending a shell never runs as root                                                                                            |
| HUP, then KILL after 2 s                                | HUP lets programs clean up, and bash passes it on to its jobs; KILL only for a shell that ignores it                                                                         |
| Asking Docker again after the stream closes             | The tests showed Docker can close the stream before it records the exit                                                                                                      |
| The tab force-mounted while the sheet is open           | The simplest way to keep a session across tab switches, with no state anywhere else                                                                                          |
| xterm.js in a chunk loaded on first visit               | It is large, and most visits to a sheet never open the terminal                                                                                                              |
| Ctrl+M (Control+Shift+M on a Mac) to leave              | Tab and Escape belong to the shell. Code editors on the web use the same key, and Ctrl+M is Enter in a shell                                                                 |
| The protocol in the shared package                      | The browser and the server validate the same messages and size limits                                                                                                        |
| `lib/terminal.ts` without xterm.js's types              | Those typings bring the DOM's types into the server's unit tests, where Node's `WebSocket` then fails to compile                                                             |
| Audit only                                              | Recording a session would store passwords typed into it                                                                                                                      |

### What probing and the tests found

Before writing the shell code, a probe script ran execs against the local Docker (29.10.1) to settle what the plan left
open:

- A shell started this way prints its PID line as `7\r\n` (the TTY adds `\r`), then its prompt.
- With no `sh` on the PATH, the stream carries `OCI runtime exec failed: … executable file not found in $PATH` and the
  exec ends with 127. That became `NoShellError`.
- Dropping the connection leaves the shell running. That made the explicit end necessary rather than a safeguard.

While building:

- One Docker test run failed with `exited` null after a shell ended. Its output was not kept, so the cause below is the
  likely one, not a proven one: Docker closed the stream before it marked the exec as ended. `exited` now asks Docker
  until it says so; 8 runs in a row passed after the change.
- A shell ended by `end()` exits with 129, 128 + SIGHUP: HUP alone was enough for busybox's sh.
- `ConsoleSize` at creation sets the starting size (the Docker test reads it with `stty size`), so no resize is needed
  right after the start, as the plan had feared.
- xterm.js's typings carry `/// <reference lib="dom"/>`. Importing even a type from it into `lib/terminal.ts` broke
  `new WebSocket(url, { headers })` in the server's existing tests. The theme is a plain object and the key rules take
  a small interface instead (also in AGENTS.md's gotchas).
- xterm.js handles keys without checking `defaultPrevented`, which is what lets the sheet prevent its close on Escape
  while the shell still receives it.
- Biome's accessibility rules refused a `role="group"` on the box; xterm.js already labels its input.
- The new menu item moved the context-menu e2e test's keyboard walk (Logs → Terminal → Deployments) and made five
  items unavailable on a service that was never deployed, not four.

## History

- **2026-12-17, `0117101`**: the feature, its unit, Docker and e2e tests.
- **2026-12-20, `08c48c2`** (session key for plain HTTP): a session signed in over HTTP authenticates the terminal with
  its key, sent as the socket's first message, `auth`. Nothing opens before it.
- **2026-12-23, `34d77ec`** (code review):
  - `containerStopped`: a container that stopped read as a shell that failed, as Docker kills the shells a moment before
    it records the stop; a restarted container now counts as stopped too.
  - The output ends when the connection to Docker fails, so the tab says the shell ended instead of going quiet.
  - Copy works over plain HTTP (`copyText`).
  - Ctrl+K in the terminal goes to the shell off a Mac, not to the command palette.
  - A chunk that cannot load shows "This tab could not be loaded" in the tab only, with a reload button.

## What it does not do

- **Come back.** There is no session to return to after the sheet closes, the page reloads, or in another browser. Each
  opening is a new shell.
- **Time out.** A sheet left open keeps its shell until it closes, by the owner's choice. A browser that sleeps or loses
  its network does end it, through the missed pings.
- **Open in a stopped service.** Only a running, unpaused container. A shell in the image of a stopped service would
  be a container of its own, which is not built.
- **Open without a shell.** Distroless and scratch images have no `sh`.
- **End background jobs for sure.** `end()` signals the shell. The Docker test proves that a foreground command ends
  with it; a job started with `&`, `nohup` or `setsid` may survive, depending on the shell. Not tested.
- **Keep changes.** What a shell changes in the container's own files is gone at the next deploy, which creates a new
  container; only volumes keep data. Drift detection compares settings, not files, so such changes are not reported.
- **Pick any user.** The container's user or root.
- **Move files.** Use the Files page for a volume's files.
- **Follow a start-first deploy.** A terminal stays in the container it opened in. When a deploy replaces it, the tab
  says "The container stopped", and New terminal opens one in the new container.

## Changing it

- Every Docker call that reaches a container must stay behind `isOurs(labels, instanceId)`, and the terminal only ever
  opens in the active deployment's container.
- New messages go in `packages/shared/src/terminal.ts`, with a zod schema, so both sides check them. The server must
  keep ignoring text frames it does not know.
- On a plain-HTTP session, `auth` must stay the first message, and nothing may open, or be read, before the key checks
  out.
- Never log or store what goes over the socket. Errors from the route may be logged; frames may not.
- If you change `TERMINAL_START`, its first line must stay the PID and its last step an `exec` of the shell, or `end()`
  signals the wrong process.
- Keep the kill exec running as the shell's user, and keep the check through Docker before each signal.
- Keep `lib/terminal.ts` free of imports from xterm.js and of DOM types: the server's unit tests type-check it.
- Keep the `data-terminal` attribute on the box: the sheet's Escape handling, the command palette and the e2e test rely
  on it.
- Unmounting the tab ends the shell. A change to how the sheet mounts its tabs (`forceMount`) changes how long a session
  lives.
- A change to the card menu's items moves `e2e/context-menus.spec.ts`: run that project too.

## Tests

| File                                         | Covers                                                                                                                                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared/test/terminal.test.ts`      | The messages, `auth`'s key length, size limits, the path, user names and root                                                                                                                       |
| `apps/server/test/unit/terminal.test.ts`     | `FirstLineReader` with chunks cut anywhere, `parsePidLine`, the start script, the output's end, `containerStopped`                                                                                  |
| `apps/server/test/unit/web-terminal.test.ts` | The leave key, the clipboard keys, the socket URL, the ended texts, the user switch                                                                                                                 |
| `apps/server/test/unit/http-auth.test.ts`    | The route's checks without Docker: another origin, no session, unknown or undeployed service, sizes, no audit                                                                                       |
| `apps/server/test/docker/terminal.test.ts`   | Real shells: size and resize, exit codes, uid 1000 and root, `end()` leaving no process, no shell, the route's audit, a stop, a closed socket and an ended session ending the shell, the limit of 8 |
| `e2e/terminal.spec.ts`                       | A command and its output, Escape, output kept across tabs, the leave key, root and back, the card menu's item                                                                                       |

The Docker tests use busybox probe containers labelled with the test instance, without a network or host ports. The e2e
test deploys a busybox of its own (user 1000, `sleep 1d`) in a project of its own, removes it after, and reads the
screen from xterm.js's `.xterm-rows`.

```bash
npx vitest run --project unit terminal http-auth
npx vitest run --project docker apps/server/test/docker/terminal.test.ts
npm run build && npx playwright test --project terminal
```
