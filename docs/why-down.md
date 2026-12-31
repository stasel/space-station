# Why a service is down

When a service that should run does not, or keeps failing, its General tab says why: what happened, in a sentence, and
the app's last lines, Docker's error or the output of the health check. A notification gives the same sentence. It is
one banner, on purpose: no page, no table, nothing stored.

This page explains how it works, the rules to keep and how it was built, for people and agents who change it. When a
service counts as down for a message is in [notifications.md](notifications.md); references and secrets are in
[variables.md](variables.md).

- [What it shows](#what-it-shows)
- [Where the code is](#where-the-code-is)
- [How it works](#how-it-works): [the sentence](#the-sentence), [what Docker forgets](#what-docker-forgets),
  [a start that Docker refused](#a-start-that-docker-refused), [the box](#the-box), [what is masked](#what-is-masked),
  [the banner](#the-banner)
- [Rules to keep](#rules-to-keep)
- [Tests](#tests)
- [How it was built](#how-it-was-built)
- [Limits](#limits)

## What it shows

| Status                  | The sentence, for example                                                                             | The box                         |
| ----------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------- |
| Crashed                 | "Its container stopped with exit code 137 (it was killed)."                                           | the last lines of that run      |
| Crashed, start refused  | "Docker could not start its container."                                                               | Docker's error, and what to fix |
| Crashing                | "Its container keeps crashing with exit code 3: Docker restarted it 14 times in the last 10 minutes." | the last lines of one run       |
| Crashed (out of memory) | "Its container ran out of memory."                                                                    | the last lines of that run      |
| Unhealthy               | "Its container runs, but its health check fails."                                                     | what the last check printed     |

Between the two, only what applies: when it stopped, why Docker does not start it again, the memory limit it ran out of
(with a link) or that it has none, and the exit code of a check that printed nothing. When a newer deployment failed it
says whose container this is, or its lines read as why that one failed.

There is no banner after a Stop, for a service staged for deletion, or while a deploy, an action or a recovery works on
the container. Nor for a container that is missing: the drift banner has the fix. One that ended with exit code 0 (and
did not run out of memory), or is paused, reads Stopped, and **Drifted** says that it should run.

One fact shows once: the drift banner and the card's count leave out "should be running" while the status is Crashed or
out of memory (`shownDrift`), and a failed deployment says that the previous one still runs only while it does.

## Where the code is

| What                                                         | Where                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| the sentence, which statuses are down, what exit codes mean  | `packages/shared/src/down.ts`; the status: `status.ts`       |
| restarts, the last run, refused starts                       | `apps/server/src/docker/state.ts` (`ContainerStates`)        |
| what Docker is asked: its error, the lines, the health check | `apps/server/src/engine/why-down.ts`, for `services.whyDown` |
| which secrets are masked, and the masking                    | `core/env.ts` (`pageSecrets`), `security/redact.ts`          |
| the banner's words, what other banners leave out             | `apps/web/src/lib/down.ts`                                   |
| the banner                                                   | `apps/web/src/features/service-sheet.tsx` (`DownBanner`)     |

## How it works

### The sentence

`downReason` makes it from the status and the container's snapshot, for the page and the phone alike. So a status that
is added to `DOWN_STATUSES` for the page is told on the phone too.

- A refused start goes first, whatever the status reads, and names no code: the one Docker still has is of the run
  before, or 128 in place of a 0.
- A code gets words only when it means the same for every app: a shell's own (126, 127) and those of a signal.
- Docker restarts a container that ends with 0 too. That "keeps ending" and is no crash, though its status is Crashing.
- Docker marks a run as out of memory when any process in it is killed. With another code than 137 the container went on
  without it: "stopped with exit code 3, after a process in it was killed for running out of memory".

### What Docker forgets

After a run of 10 s or more Docker starts the next one within a moment. An inspect then finds that one: exit code 0, its
own start, and no mark of the memory. `ContainerStates` keeps what is gone by then, and stores none of it:

| Kept                                        | From                                                     | Until                                                               |
| ------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------- |
| the restarts (`recentRestarts`), at most 60 | `RestartCount`, when it went up between two inspects     | 10 minutes later (`RESTART_WINDOW_MS`), or a clean record           |
| that the run ran out of memory              | the `oom` event, or an inspect                           | the restart that uses it up, or a clean record                      |
| the last run's exit code (`lastExitCode`)   | the `die` event, or an inspect while it is down or waits | a clean record, or a new event stream: a crash can have been missed |
| when that run started (`lastRunStart`)      | the snapshot from before the `die`, or the same inspect  | a clean record                                                      |

A clean record comes with a start or restart that is not the restart policy's, and with a live update of the memory
limit (`forgetRestarts`), as the crashes before it ran out of another limit.

### A start that Docker refused

Docker sends no event for it, and the refresh every 60 s skips a container whose state is the same. So whoever starts an
active container tells `ContainerStates.startRefused` when that fails: Start, Restart, a live update, the restore after
a failed deploy, the recovery and a network recreate. It reads the container again and tells the pages.

- **Mostly Docker notes its error on the container** (`State.Error`): a host port that is taken. The next start that
  works clears it.
- **Some it notes nowhere.** Docker looks up the host folders before it tries, and answers 400 for a network mount that
  is dead. `startRefused` keeps that answer until the container runs, Docker notes another error, or the container is
  gone. It comes before an error that Docker still has, which is then of an earlier start.

Both set `startFailed`, and the service is Crashed, whatever the run before ended with, or when there was none.

### The box

`whyDown` takes a fresh inspect and answers with Docker's error, or the lines, or the last health check, plus the
restart policy and the memory limit. What cannot be read is null, never an error.

The lines are those of the run that went down, and none when it printed none:

| The container                      | Asked of its log                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| is down, or waits for its next try | the last 2000 lines since `StartedAt`, which is that run's                                                  |
| runs again                         | from the start of the run that ended, at most 10 s before its end (`FinishedAt`), until the new `StartedAt` |

- Not until `FinishedAt`: Docker stamps a line when it reads it, which can be after the exit, and the last line is lost.
- No `tail` for one that runs again: Docker applies it before `until`, so it would count the new run's lines.
- No `until` for one that waits: that would compare Space station's clock with Docker's.

`shownLines` cleans them, and those of a health check, in this order: colour codes go, as one inside a secret would hide
it; blank lines and stack frames (`at …`) go; the last 60 are masked as one text, for a secret of several lines; the
last 20 of them stay; and a line is cut at 200 characters last. Docker's error is never cut, as its reason comes last.

### What is masked

`pageSecrets` lists what the box, and the steps and settings on a deployment's page, must not show:

- every secret of the project and the server, as stored and as resolved, and those the deployment got;
- **the former value of a secret** (`formerSecrets`). When a secret that a plain variable refers to
  (`postgres://app:${{shared.PASSWORD}}@db`) has another value since, or is gone, nothing keeps the old one. It is read
  back from the resolved variable, by the text around the reference. Where that leaves several readings all of them are
  hidden, unless one is the value of today and a plain value beside it changed, which explains the difference;
- **what was made secret since**, also in an edit that is only staged: the staged settings say which variables are
  secret, the applied ones give the values. No app has got the staged ones, and they may not resolve yet.

The build and deploy logs and a deployment's error are masked once, as they are stored, with the first two
(`deploymentSecrets`). The Logs tab masks nothing: it shows what the app prints.

### The banner

The title comes with the service, so it is there at once. `services.whyDown` is a request of its own (`UNBATCHED`), or
the status would wait for Docker's log. It is asked each time General opens (`staleTime: 0`), with every change of the
service, and every 10 s while it is unhealthy: one more failed check is no change, as `ContainerStates` leaves out the
`exec_*` events of a check.

It is on General because the sheet's header does not scroll, and a phone has no room for log lines there. It stays
mounted with its tab, and a new one asks once while another tab is open (`enabled`): without the lines General would
come back in another place. Its answer goes with it (`gcTime: 0`), or the next crash would open with old lines.

## Rules to keep

1. **The sentence holds nothing that Docker or the app wrote.** It leaves the server with a notification.
2. **Only the lines of the run that went down.** The last words of an earlier one, after a Stop and Start say, read as
   the reason of this one. No box is better.
3. **Mask before you cut, and all lines together.** A cut can leave a part of a secret that nothing recognises.
4. **Every place that starts an active container calls `startRefused` when it fails**, with Docker's own error and
   without the hint: `whyDown` adds that.
5. **An inspect of a container that waits for its next try marks no new run.** Docker still has the memory mark of the
   run that ended then. General and a live update look a second time in that wait, and the next crash would read as out
   of memory whatever its reason (`#trackRestarts`).
6. **`resolvedSecrets` keeps values that do not resolve.** Without them the Compose export writes a login that is being
   made secret in plain text. Its last parameter is for `pageSecrets` only.
7. **Do not mask more than needed.** The address of a deleted service, or `postgres:`, can be the reason itself.
8. **The banner is a `group`, not an `alert`**: a screen reader would read a loop aloud at every restart.

## Tests

| File                                                             | What it covers                                                                         |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `packages/shared/test/down.test.ts`                              | every sentence and exit code; the statuses: `docker-state-health.test.ts` beside it    |
| `notify-messages.test.ts`, `test/docker/notifications.test.ts`   | the message: both quote the sentence, so other words break them                        |
| `apps/server/test/unit/docker-state-health.test.ts`              | restarts, the last run, refused starts, with a fake Docker and clock                   |
| `why-down.test.ts`                                               | which lines, their order of cleaning, what is masked, what cannot be read              |
| `former-secrets.test.ts`                                         | former secrets, and what stays readable beside them                                    |
| `engine-queue-recovery.test.ts`, `network-recreate.test.ts`      | that each place that starts a container reports a refusal                              |
| `web-down.test.ts`                                               | the banner's words, when it shows, `shownDrift`                                        |
| `apps/server/test/docker/crash-loop-docker-state-health.test.ts` | a real Docker: loops, a silent crash after a Stop, a taken port, a folder that is gone |
| `e2e/ui-coverage.spec.ts`, "a service that crashed says why"     | the banner, its masking, its place after a look at another tab, no drift               |

```bash
npx vitest run --project unit down former-secrets docker-state-health engine-queue network-recreate notify-messages
npx vitest run --project docker crash-loop-docker-state-health test/docker/notifications
```

## How it was built

A coding agent built it on 30 and 31 December 2026 from a written spec. What Docker does was measured first, on Engine
29.10 with throwaway containers. The spec fixed the place of the banner, that a message gets the sentence alone, and
that an end with exit code 0 keeps **Drifted** without a banner, as it can be a job that is done.

Three rounds of review followed, by agents that attacked the code on a real Docker and in a browser. Most of what they
found is in the rules above. The rest that matters, each with a test by now:

- **12 lines were too few.** A database client prints some 20 after its message, which was cut off.
- **A new limit took the blame.** For ten minutes after the memory limit was raised, the page named the new one as what
  the service ran out of: hence the clean record.
- **Secrets that overlap.** Replaced one after the other, one left the rest of the next readable. `createRedactor` looks
  for each in the text as it came.

## Limits

- A restart of Space station starts the count of the restarts anew, and a start that Docker refused for a host folder
  then reads as the last run ended, until the next start ([server-setup.md](server-setup.md#drift-detection)).
- After a `docker restart` by hand whose first try ends within about 0.15 s while the second stays up, the box can show
  the end of the run before the restart: no inspect ran in between, so the start that is kept is that one's.
- While General stays open, the first answer of a new banner can come after the next crash (an app that floods its log,
  or a slow Docker). Its lines are then of the run before, until the service changes again.
- The box of a container that waits for its next try can have the first line of that try, when it starts just then.
- Docker keeps only the start of what a health check prints. A secret that is cut there is not recognised.

What can still show in the box or on a deployment's page:

- An old password that came through another variable's **URL** (shared, server-wide or another service's) is masked only
  as that whole URL. Printed alone, or with another database name, it shows. With a direct reference to the password
  both are masked. One that came through a shared value that holds no secret any more is not masked at all.
- After a failed deploy, the old container keeps running. What it got shows when that deploy was to make the variable
  secret and change its value. So does a former text with a reference in it, when that is staged back as a secret.
- When one staged edit renames a variable and makes it secret, and its text has a reference, until it is deployed.
- The error and the logs of a deployment stay as they were masked then: a value that is made secret later shows there.
- The health gate cuts the line of a failed check at 200 characters before it is masked (`health.ts`). A secret at the
  cut shows in part in the deployment's error, which the phone gets too.
- What the recovery after a restart writes in a deploy log is not masked: Docker's error for a refused start, say.

Hidden without need: the value of a reference that is gone since, as nothing says any more whether it was a secret; and
the former value of a shared variable that holds one, whole, once a plain part of it is corrected.
