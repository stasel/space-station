# Notifications

How Space station tells the admin that something needs them: what is told and when, the way from an event to the bell
and to a phone, the rules that must keep holding, how to extend it, and how and why it was built this way.

This page is for people and agents who change it. It assumes the parts of the server that
[architecture.md](architecture.md) explains: the engine and its recovery, the bus, the proxy manager and the settings.
[development.md](development.md) has the rules for tests and migrations. To set up a channel, or for the webhook's
payload, read [server-setup.md](server-setup.md#notifications).

- [In short](#in-short)
- [What is told](#what-is-told)
- [Where the code is](#where-the-code-is)
- [How it works](#how-it-works): [told once](#told-once), [the sources](#the-sources),
  [the notification center](#the-notification-center), [delivery](#delivery), [the requests](#the-requests),
  [the API](#the-api), [the web app](#the-web-app), [start and stop](#start-and-stop)
- [Security](#security)
- [When something goes wrong](#when-something-goes-wrong)
- [Rules to keep](#rules-to-keep)
- [Extending it](#extending-it)
- [Tests](#tests)
- [Why was I told, or not?](#why-was-i-told-or-not)
- [How it was built](#how-it-was-built)
- [Limits](#limits)

## In short

The code that knows of an event calls a hook of the notifier (`app.notify`). The notifier compares it with what it told
last of the same thing, and makes a message only when that is news. The message is stored in the notification center
(the bell and the Notifications page), then queued for every channel that is switched on and has that kind of event
ticked. The admin needs no channel: the center has everything.

```
engine: deploymentEnded ───────────────┐
engine/updates.ts: checkAll ───────────┤
bootstrap, system.backupNow ───────────┼──▶ Notifier (app.notify)
caddy/manager.ts: refreshCertificates ─┤      news? the state told last, per key (table `notified`)
metrics/host.ts: HostSampler ──────────┤      messages.ts: title, text, severity, page
bus ──▶ ServiceWatch + Engine.status ──┘
                                                │
                                              #post
                                                ├──▶ inbox.ts, table `notifications` ──▶ the bell, the page
                                                └──▶ a queue per channel, in memory
                                                       └──▶ channels.ts send() ──▶ ntfy, Gotify, a webhook
```

Two words that look alike: a **notification event** (`NotificationEvent`, such as `service-status`) is what a channel
can be told of, a checkbox in its dialog. A **message event** (`MessageEvent`, such as `service.down`) is what one
message is about, and the webhook's `event` field. And "told" means here that a message was made and its state noted,
whether or not a channel took it.

## What is told

| Checkbox (`NotificationEvent`) | Message (`MessageEvent`)                   | Severity                                   | When                                                                                                        |
| ------------------------------ | ------------------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `deploy-failed`                | `deploy.failed`                            | error                                      | a deployment failed, whatever started it, or a restart cut it short                                         |
| `service-status`               | `service.down`                             | error, `unhealthy` a warning               | the service has been down for 30 s                                                                          |
|                                | `service.recovered`                        | success                                    | it has been online for 60 s, after it was told down                                                         |
| `update-installed`             | `update.installed`                         | success                                    | an automatic update is live                                                                                 |
| `updates-available`            | `update.available`                         | info                                       | a check of every service found updates not told yet: one message for all                                    |
| `backup`                       | `backup.failed`, `backup.recovered`        | error, success                             | the daily database copy or Back up now failed; the next one that works                                      |
| `certificate`                  | `certificate.failed`, `certificate.issued` | error (a failed renewal: warning), success | a domain cannot get its certificate, or not renew it, and Space station knows the error; it is issued again |
| `disk`                         | `disk.low`, `disk.recovered`               | warning, success                           | a disk of Space station's data or of Docker is nearly full; it has room again                               |
| (none)                         | `held-back`                                | warning                                    | a channel reached its limit. The channel's own message, not in the center                                   |
| (none)                         | `test`                                     | info                                       | Send test. Not in the center either                                                                         |

A problem and its end are one checkbox: "back online" alone would say nothing. The bell is red while an `error` or a
`warning` is unread, and blue for `success` and `info` only.

Not told, on purpose:

- a deployment somebody cancelled, and one that worked, unless it is an automatic update;
- a service the user stopped, or whose container is paused or ended with exit code 0, unless Docker refused to start it
  again: all of these read as Stopped. An end with 0 is a job that is done, but also a server that somebody stopped
  cleanly outside Space station;
- in the list of updates, the services that update automatically: their update, or its failure, is a message of its own.

## Where the code is

| What                                                       | Where                                                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| what is news, the queues, tries and limits (`app.notify`)  | `apps/server/src/notify/notifier.ts`                                                                                               |
| when a service counts as down, or as back                  | `apps/server/src/notify/watch.ts` (`ServiceWatch`)                                                                                 |
| every title and text (pure)                                | `apps/server/src/notify/messages.ts`; why a service is down: `packages/shared/src/down.ts`, which its page shows too               |
| the request per channel type, sending, what a refusal says | `apps/server/src/notify/channels.ts`                                                                                               |
| the notification center's rows                             | `apps/server/src/notify/inbox.ts`                                                                                                  |
| channel types, events, labels, the rules of every field    | `packages/shared/src/notifications.ts` (the dialog and the server both use them)                                                   |
| the API                                                    | `apps/server/src/trpc/routers/notifications.ts` (channels), `inbox.ts` (the center)                                                |
| the tables                                                 | `apps/server/src/db/migrations/009_notifications.sql`, `010_notification_center.sql`                                               |
| the bell                                                   | `apps/web/src/components/notification-bell.tsx`, in `PageHeader` (`page.tsx`)                                                      |
| the Notifications page                                     | `apps/web/src/pages/notifications.tsx`, `lib/inbox.ts`                                                                             |
| Settings → Notifications and its dialog                    | `apps/web/src/features/notification-settings.tsx`, `lib/notifications.ts`                                                          |
| links to `/settings#notifications`                         | `apps/web/src/hooks/use-section-link.ts`                                                                                           |
| the command palette's two entries, the route               | `apps/web/src/components/command-palette.tsx` (`settingsSection`, with the search words), `app-layout.tsx` (`PAGES`), `router.tsx` |

The hooks into the rest of the server:

| Hook                                   | Called by                                                                                                                                    |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `notify.deploymentEnded(id)`           | the engine's `deploymentEnded`, set in `bootstrap.ts`                                                                                        |
| `notify.tellCutShort()`                | `bootstrap.ts`, once the recovery of interrupted deployments is done                                                                         |
| `notify.updatesChecked()`              | `checkAll` in `engine/updates.ts`                                                                                                            |
| `notify.backupDone(ok)`                | the daily `backup()` in `bootstrap.ts`, and `system.backupNow`                                                                               |
| `notify.certificateChecked(domain, …)` | `refreshCertificates` in `caddy/manager.ts`, each time, also when nothing changed. Domains that need a certificate only while the proxy runs |
| `notify.disksChecked(disks)`           | the server's sampler (`metrics/host.ts`) every 10 s, also when nothing changed                                                               |
| `notify.keepWaiting()`                 | every new message, and `bootstrap.ts` every minute once the containers were read, so not while Docker is away                                |
| `notify.channelChanged(id)`            | the `notifications` router, after a save, a switch or a delete                                                                               |
| `watch.changed(id)`, `watch.sweep()`   | the bus (`service` and `system` changes), the engine's `activeChanged`, and `bootstrap.ts` every minute, as above                            |

## How it works

### Told once

`notified` holds one state per key, and when it was told. A message is made only when the state is another one than the
stored one, so nothing is told twice, and a restart neither repeats a message nor forgets what is still broken.

| Key                    | State                                                    | Told by                           |
| ---------------------- | -------------------------------------------------------- | --------------------------------- |
| `service:<service id>` | the status (`crashed`, `oom`…), `ok`, or `ended`         | `ServiceWatch`                    |
| `deploy:<service id>`  | the id of the service's last deployment that was told of | `deploymentEnded`, `tellCutShort` |
| `update:<service id>`  | the digest or commit that was found                      | `updatesChecked`                  |
| `backup`               | `failed`, `ok`                                           | `backupDone`                      |
| `cert:<domain id>`     | `failed`, `renewal:<expiry of the one in use>`, `ok`     | `certificateChecked`              |
| `disk-data`            | `low`, `ok`                                              | `disksChecked`                    |
| `disk-docker`          | the same, for Docker's disk when it is another one       | `disksChecked`                    |

The notifier's methods for it:

- `problem(key, state, event, message)`: tells it, unless that state was told last.
- `recovered(key, good, event, message)`: tells it, only when something else was told before. No row means that no
  problem is open: none was told, or it was forgotten. So a first good state is no news, and neither is a service that
  runs again after the user stopped it.
- `note(key, state)`: stores a state without a word.
- `forget(key)`: removes the row, without a word, when what was told no longer matters.

The state is stored **before** the message goes out, so a message that no channel takes is not made again. The
notification center is what keeps it.

`prune()` removes the rows of deleted services and domains at the start.

### The sources

**Deployments.** The engine calls `deploymentEnded(id)` where one ends: at the end of its run (also one that crashed),
of its recovery after a restart, and at once for one whose variables do not resolve. Not for one cancelled while it was
still queued, which is no news. It can be called twice for one deployment; the `deploy:` key tells it once. The
notifier reads the row:

- `failed`: told, with the stored error, shortened to 600 characters, and what Docker says runs now
  (`#previousVersion`). "The previous version keeps running." is only said of a container that ran all along: one that
  was started after the deployment began, or that Docker restarted lately, reads "was started again".
- `cancelled` by a shutdown (`SHUTDOWN_ERROR`): not told then, as the queue is about to go, but by `tellCutShort` at the
  next start, when it is the service's latest deployment and at most 7 days old (`CUT_SHORT_FOR_MS`).
- `failed` with `INTERRUPTED_ERROR`, by the recovery at the next start: one that a crash interrupted, that was still
  queued at a shutdown, or that did not wind down in the 5 seconds a shutdown gives it. This one and the one before read
  "was cut short by a restart of Space station", without an error, as nothing is wrong with the version.
- `active`, with the trigger `update`, started by `auto-update`: "Updated". The `deployments` table does not say who
  started one, the audit log does (`deploy.update`).

**Services** (`watch.ts`). The status is the one the cards show (`Engine.status`), so a message never disagrees with
the page. `crashing`, `crashed`, `oom`, `unhealthy` and `missing` are down (`DOWN_STATUSES`). Why it is down is one
sentence, the one at the top of the service's General tab (for `missing`, the page has the drift banner instead). The
statuses and the sentence are in `packages/shared/src/down.ts` ([why-down.md](why-down.md#the-sentence)). `dueAt` holds the whole timing:

- down is told after 30 s, counted across problems: a crash loop goes from one to the other;
- back online after 60 s, only when it was told down;
- from one problem to another: it holds for 30 s, and at most one message per 10 minutes;
- one that was told down and then ends by itself (a job whose next run went well) is noted as `ended` after 60 s,
  without a message. Its next failure is news again, and so is that it is online for good.

A service whose deployment, action or recovery is in flight (`Engine.busy`) is left alone, and its clock starts again
after. What was told of one that the user stopped, or that is deleted, is forgotten. Nothing at all is looked at before
Docker is connected, its containers were read once (`states.refreshed`) and the recovery is done, nor while Docker does
not answer: every status is out of date then.

It looks when the bus says that a service or Docker changed, when the timer for the next due moment ends, and every
minute for what no event told. After a deployment it is the engine's `activeChanged` that starts the clock: the last bus
change comes while the service still counts as busy, so that call in `bootstrap.ts` is no duplicate.

**Updates.** After `checkAll`, `availableUpdates` gives the services with an update to install. Those whose digest or
commit was not told are listed in one message, 20 names at most. A service that updates automatically is left out and
its row forgotten, so that switching this off makes a waiting update news.

**The database copy.** `backupDone(false)` or `backupDone(true)`, from the daily copy and from Back up now.

**Certificates.** The proxy manager reads them every 20 s while one is missing, every 5 minutes while a renewal fails,
and hourly otherwise. `failed` means that there is no valid certificate and that Space station knows why: an error in
Caddy's log, or no DNS key selected. While Caddy is still getting one (`pending`), nothing is told and the row stays; a
domain that needs none has its row forgotten. A failing renewal has the expiry of the certificate in use in its state:
Space station knows the error only from Caddy's log, and forgets it when it restarts, so a certificate without an error
counts as renewed only once its date moved.

**Disks.** The server's sampler reads the free space every 10 s and judges it by two limits, with the state told last to
decide in between ([server-metrics.md](server-metrics.md#nearly-full)). A server with one disk for the data folder and
Docker is told of it once, as `disk-data`, and `disk-docker` is forgotten. A disk that cannot be read is not in the call,
and its row stays.

### The notification center

Table `notifications`: every message with its severity, the page it is about, and when it was read.

- `addToInbox` stores a message and removes what is beyond the newest 1000, in one transaction. `pruneInbox` removes
  those older than 90 days, at the start and daily.
- One that cannot be stored (a full disk) waits in memory and is tried again, in order, with the next message and every
  minute while Docker answers (`keepWaiting`). At most 100 wait; beyond that the oldest are lost. The channels are told
  all the same.
- An id is never used again (`AUTOINCREMENT`). `markRead` and `clear` take the newest id the page had and act on
  everything **up to** it, so a message that came in meanwhile stays, and stays unread.
- `markRead` answers the oldest id that was unread. The page marks everything from there on as new, also the older ones
  it loads later.
- An item whose service is gone has no link.

### Delivery

Each channel has a queue of its own in memory (a `Lane`), sent one message at a time and in order, so "back online"
never overtakes "crashed", and a dead server holds up no other channel.

| What                          | Value                                    | Constant                                    |
| ----------------------------- | ---------------------------------------- | ------------------------------------------- |
| one try                       | 10 s, the answer included                | `SEND_TIMEOUT_MS` (`channels.ts`)           |
| tries again after             | 10 s, 1 minute, 5 minutes, then dropped  | `RETRY_DELAYS_MS` (`notifier.ts`)           |
| the limit                     | 20 messages a channel took in 10 minutes | `LIMIT`, `LIMIT_WINDOW_MS` (`notifier.ts`)  |
| down, back online             | 30 s, 60 s                               | `DOWN_FOR_MS`, `ONLINE_FOR_MS` (`watch.ts`) |
| from one problem to another   | 10 minutes                               | `CHANGE_EVERY_MS` (`watch.ts`)              |
| a deploy a shutdown cut short | told for 7 days                          | `CUT_SHORT_FOR_MS` (`notifier.ts`)          |
| waiting for the center        | 100 messages                             | `UNKEPT_MAX` (`notifier.ts`)                |
| kept in the center            | 90 days, the newest 1000                 | `KEEP_DAYS`, `KEEP_NEWEST` (`inbox.ts`)     |

- A message that waited behind others for as long as all the tries take (6 minutes 10 s) gets a single try, or a server
  that is down would be tried for that long for each.
- At the limit, everything queued is counted instead of sent, and so is what comes after. Once the window allows it, one
  "N more held back" goes out. The center has them all.
- A channel that is saved wakes its queue: what waits is tried at once, with the new settings. One that is switched off
  or deleted drops it.
- `last_sent_at` and `last_error` are stored only for the settings the message was sent with. Settings shows them.
- `test()` goes past the queue and the limit, and answers what the server said.

### The requests

`channelRequest` makes one `POST` with JSON per type, sent with plain `fetch`:

| Type    | Address            | Secret                    | Severity as                                   | Link                                   |
| ------- | ------------------ | ------------------------- | --------------------------------------------- | -------------------------------------- |
| ntfy    | the server's root  | `Authorization: Bearer …` | `priority` 4 for errors, else 3; an emoji tag | `click`                                |
| Gotify  | `<url>/message`    | `X-Gotify-Key`            | `priority` 8 for errors, else 5               | `extras["client::notification"].click` |
| webhook | the URL as entered | the header the user named | the `severity` field                          | the `url` field                        |

- ntfy's topic is in the body ([JSON publishing](https://docs.ntfy.sh/publish/#publish-as-json)), so a title with any
  character needs no header encoding. It works at a server's root only, so an ntfy address with a path is refused. ntfy
  refuses a message over 4,096 bytes, or makes it an attachment, so the text is cut at 3,800.
- Gotify can be served under a path. Its [message](https://gotify.net/docs/pushmsg) and
  [extras](https://gotify.net/docs/msgextras) are documented on its site.
- The link's address is `stationUrl()`: Space station's own hostname (`panelRoute`), else the server's LAN IP and port,
  else none.

### The API

Both routers need a session. A change to a channel is audited by its name, and so is Send test, with what the server
answered. A removed message is audited by its title, Clear all by the number removed.

| Procedure                                  | What it does                                                                                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `notifications.list`                       | the channels; `secretSet` says that there is a token, never what it is                                                                          |
| `notifications.create`, `update`, `delete` | a save without `secret` keeps the stored one. `null` removes ntfy's token; a webhook's value goes with its `headerName`. The type cannot change |
| `notifications.test`                       | sends to a saved channel, or with the settings in the dialog, before they are saved                                                             |
| `inbox.unread`                             | the bell's count, and how many of them are problems                                                                                             |
| `inbox.list`                               | the newest first, 50 at a time, with a cursor                                                                                                   |
| `inbox.markRead`, `remove`, `clear`        | see [the notification center](#the-notification-center)                                                                                         |

Two kinds of bus change, and `apps/web/src/lib/live.ts` maps both: `notifications` refetches the center, `settings`
the channels (also when a channel took or refused a message).

### The web app

- **The bell** is always the last control of the top bar. Its badge has the count (`99+` at most) and the colour, its
  accessible name says both in words, and tests read the tone from `data-tone`.
- **The Notifications page** marks everything as read when it is opened, and what comes in while it is open. It does so
  only while its tab is visible. What was new keeps a blue dot until the page is left. Clear all takes the newest id
  when its dialog **opens**, and sends that one when it is confirmed.
- **Settings → Notifications** lists the channels, each with a switch and its last result. The dialog's logic is pure
  and in `lib/notifications.ts`: what is wrong with each field, what is sent, and whether the stored token stays (shown
  as Set, with Replace) or has to be entered again.
- **The command palette** has both: "Notifications" opens the page, "Notification channels" the section in Settings,
  which "ntfy", "gotify" or "webhook" find too.

### Start and stop

At the start (`bootstrap.ts`):

1. `prune()` and `watch.start()`.
2. Docker connects, and the recovery begins in the background: interrupted deployments, and network recreates that a
   stop cut short.
3. Meanwhile a database copy is made if the last one is more than 20 hours old, and the old notifications go.
4. Once the recovery is done, `tellCutShort()` and `watch.recovered()`. From here on the clocks run, so a service that
   did not come back after a reboot is told 30 s later. While Docker cannot be reached, this waits.

At the stop, `watch.stop()` and `await notify.stop()` come after the update checks, the recovery (3 s at most) and the
proxy, and before the web server and the database close. It ends the requests in flight and drops what is queued. A hook
called after that does nothing, and notes no state.

## Security

- A token, or a webhook header's value, is sealed with the master key (`app.box`), travels in a request header only, and
  never goes back to the browser.
- A stored token is used only for the **same origin**: scheme, host and port, compared by `channelOrigin` in
  `packages/shared`. The router refuses a save or a test for another one (`configFor`), and the dialog asks for the
  token again (`anotherServer`). Otherwise whoever is at an open Settings page could change the address and have the
  token sent to a server of theirs.
- **A webhook's address is not sealed**, though its path or query is often its key. It is in the database and its copies
  as entered, and `notifications.list` gives it to the browser for the dialog. Only the row in Settings, and every
  error, leave it out. The owner was asked and chose to leave it so (25 December 2026): do not change it unasked.
- A redirect is an error and is never followed: it would take the token to another host.
- What a server answers ends up in the channel's last error, the audit log and the server's log. So at most 4 KB of a
  refusal is read, the token and a webhook's path and query (often its key) are masked, and only then is it cut to 200
  characters. Texts name a server by its host only, never by its whole address.
- A message holds names, statuses and a failed deployment's stored error. The notifier masks that once more, with what
  is secret by then (`deploymentMask` in `core/env.ts`), and hides the password and the query of the addresses in it
  (`redactUrls`): do the same with any error a new message quotes. The center masks it again whenever it is shown
  (`inbox.ts`), as it stays for months: [why-down.md](why-down.md#what-is-masked). It can still quote a line of a build
  or a health check, or the value of a variable that is not secret: README and server-setup.md say so. The error of a
  database copy or a certificate is not quoted, as nothing redacts those for the outside: the message names the page
  that shows it. Nor is anything that Docker or the app wrote when a service is down: that is on its General tab only
  ([why-down.md](why-down.md)), and the message has the sentence.

## When something goes wrong

| What happens                                      | What Space station does                                                                                                                                                                                              |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a hook throws                                     | it is logged, and the deploy, check or timer that called it goes on                                                                                                                                                  |
| a channel's server is down or refuses             | tries again, then drops the message; Settings shows the error, the center has the message                                                                                                                            |
| Space station restarts                            | what was queued for the channels is dropped and not sent later; the center keeps it, and what was told is known                                                                                                      |
| Space station stops in the moment something fails | it may never be told: after `stop()` a hook does nothing, and a message being made is lost though its state may be noted                                                                                             |
| the disk is full                                  | messages wait in memory and are stored once there is room; the channels are told. A state that could not be stored stays in memory until its key changes again. A restart loses both, so a problem can be told again |
| Docker does not answer                            | no service is looked at, and every clock starts again after                                                                                                                                                          |
| the proxy does not run                            | no domain that needs a certificate is looked at, and that the proxy is down is not told: it is no service                                                                                                            |
| the server's clock is set back                    | a wait can start again, so it takes up to twice its length, however far the clock went                                                                                                                               |
| a stored token cannot be opened                   | the channel's error says to edit and save it again, with the token entered anew (Replace). With a wrong or missing master key Space station does not start at all                                                    |

## Rules to keep

1. **A hook returns at once and never throws.** Its work goes through `#guard`, and what it awaits runs in the
   background. A notification must never delay or fail a deploy. Nor may a hook write inside its caller's `db.tx`: a
   rollback would undo the state and the center's row while the channels still get the message. When the caller can be
   in one, begin with `await Promise.resolve()`, as `deploymentEnded` does.
2. **Note the state, then post.** The other way round, a failure in between tells it again with every check.
3. **Store in the center, then queue.** The center is the only copy that lasts.
4. **`Engine.status` is the only judge** of whether a service is down or back. Do not work it out from Docker here. The
   one place that asks Docker is `#previousVersion`, as the status does not say whether a container ran all along.
5. **Act up to an id, never on "all".** Something can come in between what the admin saw and the click.
6. **Names are an interface.** Users' scripts match on `MessageEvent` and the webhook's fields: add, never rename. The
   names in `notificationEvents` are stored with every channel: a renamed one is silently not sent any more. The keys
   and states in `notified` are stored too: a renamed one is told again.
7. **Mask before you cut**, and quote no error that nothing redacted. A cut in the middle of a token leaves half of it.
8. **No test calls an outside host.** A unit test that has a channel passes the `Notifier` a sender of its own: without
   one it is the real `send`, as in `backup-now` and `caddy-core`, which have no channel. The others use a listener on
   `127.0.0.1`.
9. **Keep this page current** with the change that makes it wrong.

## Extending it

**A new event**. The one for a disk that is nearly full (`disk`) is a short example of every step:

1. `packages/shared/src/notifications.ts`: a new checkbox needs an entry in `notificationEvents` and its label. One that
   fits a checkbox that exists needs nothing here.
2. `messages.ts`: its `MessageEvent` and a function that makes the message, with a severity and the page it is about.
3. `notifier.ts`: a hook that calls `problem` and `recovered` with a key of its own, within `#guard`.
4. Call the hook where the event is known, each time it is checked: the state decides what is news. `problem` and
   `recovered` do not wait, so a value that moves around a limit is told at every turn. Use two limits (`isNearlyFull`
   in `metrics/host.ts`), or let the state hold for a while first, as `watch.ts` does.
5. **A key `<kind>:<id>` must have a service's or a domain's id**, or `prune()` removes its row at the next start. Then
   a problem that is still there is told again, and one that ended is never told to be over. Extend the query there for
   another kind of id. A key without a colon (`backup`) is left alone.
6. **Existing channels are not told of a new checkbox**: each stores the list of its events. To switch it on for them,
   add a migration (012 did), or say in the release that it has to be ticked.
7. The info text of the Notifications page (`PageTitle` in `pages/notifications.tsx`) lists the kinds of events. The
   bell, the page's rows and the dialog need no change: they go by the severity and by `notificationEvents`.
8. Tests in `notify-messages`, `notify-notifier` and the test of the module that calls the hook.
9. Docs: on this page the tables of what is told, of the hooks and of the keys, and [Limits](#limits) if it names the
   event; the list and the values of `event` in server-setup.md; the README's bullet.

**A new channel type:**

1. `packages/shared/src/notifications.ts`: `notificationChannelTypes`, its label, `channelUrlProblem`,
   `channelSecretProblem` and its part of `channelConfigSchema`.
2. `channels.ts`: a case in `channelRequest`, how it shows a severity, and any new field in `StoredConfig`, `Target`,
   `channelTarget` and `toStoredConfig`. Then what the service answers: any status from 200 to 299 counts as taken and
   is not read, so one that reports errors with a 200 needs a check in `send`; a refusal is quoted from
   `errorDescription`, `error` or `message` (`refusal`).
3. If its address holds a key, as many chat services' do: `addressKeys` keeps a key out of errors for the type `webhook`
   only, so let it take the new type too. The address itself is not sealed (see [Security](#security)). To protect it
   like a token, make the key the `secret`, and put it into the address in `channelRequest`.
4. `trpc/routers/notifications.ts`: whether it needs a secret (`configFor`), and new fields in `list`.
5. `lib/notifications.ts` (web): `channelConfigInput` (what is sent), `secretProblem` (whether a token is needed), and
   new fields in `SavedChannel`, `ChannelForm`, `channelForm` and `channelProblems`.
6. `features/notification-settings.tsx`: `FIELDS`, new fields, and the section's info text, which names the types. The
   search words of the command palette are in `components/command-palette.tsx`.
7. No migration: `type` is plain text and `config` is JSON.
8. Tests: the request against a listener (`notify-channels`), what the dialog asks for and sends (`notifications-web`),
   and what the API refuses (`notifications-api`).
9. Docs: a section in server-setup.md, the README's bullet, the tables on this page.

**The compiler does not ask for all of this.** It finds the missing example address, the missing request and the missing
`FIELDS`. It does not find `channelConfigSchema`, `configFor`, `secretProblem` and `channelConfigInput`: a type that the
last one does not know is saved as a webhook, without its token. Read the service's current documentation first.

Email needs an SMTP package: ask the owner before adding a dependency.

**Another text** is in `messages.ts` only, except why a service is down: that sentence is the page's too
(`downReason` in `packages/shared/src/down.ts`). Several tests match on titles and texts, not all of them with `notif`
in their name: run `npm test`, and look at the e2e spec and the Docker test too.

## Tests

| File                                                                 | What it covers                                                                                      |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `apps/server/test/unit/notify-messages.test.ts`                      | every message event; the titles and texts of deploys and updates in full, most of those of services |
| `packages/shared/test/down.test.ts`                                  | why a service is down: every sentence and exit code                                                 |
| `notify-notifier.test.ts`                                            | told once, tries, order, limit, deployments, copies, certificates, disks; a fake clock and sender   |
| `notify-watch.test.ts`                                               | when a service is told down and back; a fake clock and engine                                       |
| `notify-channels.test.ts`                                            | the requests, refusals and masking, against a local listener; the rules of the fields               |
| `notify-inbox.test.ts`                                               | the center: pages, read, clean-up, the bell's badge                                                 |
| `notifications-api.test.ts`, `notifications-web.test.ts`             | the channels' router; the dialog's logic                                                            |
| `engine-queue-recovery`, `update-checks`, `caddy-core`, `backup-now` | that the engine, `checkAll`, the proxy manager and Back up now call their hook                      |
| `apps/server/test/docker/notifications.test.ts`                      | a container that is killed and started again, with the real 30 and 60 s                             |
| `e2e/notifications.spec.ts`                                          | a channel from the dialog to the listener, a failed deploy, the bell, the page, the clean-up        |
| `host-metrics.test.ts`                                               | that the server's sampler calls its hook, and what is told of a disk around the two limits          |

No test covers these calls in `bootstrap.ts`: `tellCutShort`, `keepWaiting`, and `backupDone` after the daily copy. Look
at them by hand when you change that file.

The first command runs the files with `notif` in their name, so not the five that test the hooks: `npm test` has all.

```bash
npx vitest run --project unit notif
```

```bash
npx vitest run --project docker apps/server/test/docker/notifications.test.ts
```

```bash
npm run build && npx playwright test --project notifications
```

To see what a channel sends without a phone, run a listener and add a webhook channel with the URL
`http://127.0.0.1:8099/` (a dev server; from a container, `localhost` is the container itself):

```bash
node -e "require('node:http').createServer((q,s)=>{let b='';q.on('data',c=>{b+=c}).on('end',()=>{console.log(b);s.end()})}).listen(8099,'127.0.0.1')"
```

## Why was I told, or not?

1. **It is on the Notifications page, but not on the phone.** Was the channel switched on, and its event ticked? Was it
   added after the message? A channel gets only what happens from then on. Did it get "N more held back" around that
   time, or did Space station restart just after? Does Settings show an error? No error there proves little, as the next
   message that gets through clears it; the log keeps its line.
2. **It is nowhere, but was told.** Its row in `notified` has the current state. Then it was removed: by somebody (the
   audit log has `inbox.remove` with the title, and `inbox.clear`), or by itself, after 90 days or beyond the newest
   1000. Or it never got there: Space station stopped at that moment, or the center could not store it before a restart
   (the log has `cannot keep a notification yet`).
3. **It is nowhere, and was not told.** For a service, look at its card. It must read as down for 30 s without a break,
   not busy, and not stopped by the user. When its row has another problem, the new one waits until 10 minutes after
   that.
4. **"Back online" comes late.** After a crash loop, the card shows Crashing until 10 minutes after the last restart
   (`RESTART_WINDOW_MS` in `docker/state.ts`), and the 60 s start after that.
5. **The log**, all as warnings:
   - `a notification was dropped: the channel did not take it`, after the last try;
   - `sending notifications failed`: a channel's queue stopped with an error, and goes on with the next message;
   - `cannot keep a notification yet`, `cannot store what was notified`, `cannot store how a notification went`: the
     database takes no writes;
   - `telling of … failed`: an error in a hook;
   - `looking at the services for notifications failed`, or the same with `looking at a service's status`: an error in
     the watch.

The tables are in `space-station.db` in the data folder (`/data` in the container, `apps/server/data` in development).
Open it read-only, and change no row by hand: what it is about would be told again, or never. Times are in UTC.

```sql
SELECT key, state, datetime(at / 1000, 'unixepoch') AS at FROM notified ORDER BY at DESC;
SELECT id, event, title, datetime(at / 1000, 'unixepoch') AS at, read_at FROM notifications ORDER BY id DESC LIMIT 20;
```

The image has no `sqlite3`, but it has Node. On a server, with the container's name from the bootstrap compose file:

```bash
docker exec space-station node -e "const {DatabaseSync}=require('node:sqlite');console.table(new DatabaseSync('/data/space-station.db',{readOnly:true}).prepare('SELECT * FROM notified ORDER BY at DESC').all())"
```

## How it was built

A coding agent built it on 23 December 2026 from two requests of the owner, and it shipped the next day as one commit
(`8422991`, image 1.23). The first was a written brief for messages to ntfy, Gotify and webhooks. It fixed the events,
the timings, the `notified` table, the limits, the security rules, the tests and what to leave out. The second came
while the first was being tested: a bell with a red or blue badge, and a page with all notifications that can be cleaned
up.

The order of the work, which suits a next feature of this kind too:

1. Read the current docs of ntfy and Gotify, not from memory: that is where ntfy's root-only JSON publishing and its
   4,096 bytes came from.
2. Find the hook points in the engine, the update checks, the proxy, the copy and the start.
3. Write from the inside out: shared rules and migration, senders, texts, notifier, watch, hooks, API, dialog.
4. Test each layer without the ones above it, then a real container and a real browser.
5. Have it reviewed by agents that did not write it, from several angles (server, security, web, tests and docs), with a
   second pass that tries to refute each finding. Then have the fixes reviewed.

### Decisions, and why

| Decision                                                        | Why                                                                                                                                                                                            |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a state per key, not a log of what was sent                     | one rule covers "once", "again only when it changes" and restarts, for every kind of event                                                                                                     |
| the channels' queues are in memory                              | asked for in the brief: a restart drops what was queued. The center is what lasts                                                                                                              |
| the status comes from `Engine.status`, not from Docker's events | the message and the card can't disagree, and the engine already knows what it is replacing itself                                                                                              |
| a key `deploy:<service id>`, which the brief did not have       | the engine can report the same deployment twice, and `tellCutShort` finds the same one at every start for 7 days                                                                               |
| a deploy that a shutdown cancels is told at the next start      | the brief wants it told, and the queue dies with the process                                                                                                                                   |
| "who started it" is read from the audit log                     | the `deployments` table has no such column, and only this needs it                                                                                                                             |
| migrations 009 and 010, where the brief said 007                | 007 and 008 were taken, and a migration in the repository is never edited                                                                                                                      |
| everything is recorded, with or without a channel               | the center needs it. At first nothing was recorded without a channel, so that a new one heard of what was broken: the center tells that now                                                    |
| `ended` as a state of its own                                   | forgetting the row instead lost the "back online" of a service that stopped cleanly and came back                                                                                              |
| a failed deployment's error is quoted in the message            | the brief took it to hold no output and no variable's value, but it can. The quoted line is what makes the message useful on a phone, secrets are masked, and the texts were corrected instead |
| on a phone, the project page's top bar leaves out Import        | the bell left the project's name a few letters; the canvas menu and the command palette have Import                                                                                            |

### What the reviews found

Three rounds, before anything was committed: 23 confirmed findings in the first version, 5 more when its fixes were
checked, and 23 in the notification center, some of them the same defect seen from two angles. The ones worth knowing
before you change this code:

- **The first start after an upgrade.** The table of what was told is empty then, and old rows look new: deploys that
  shutdowns had cancelled months before were all told as failed. Hence `CUT_SHORT_FOR_MS`. Ask of every new source what
  its first run finds.
- **One look at Docker proves little.** A crashed container that was just started again reads as running for a moment,
  so a failed deploy said that the previous version "keeps running". Hence the check of when it was started.
- **A full disk.** The small write of the state still fitted when the larger one of the message did not, so the message
  was lost and never made again. Hence `keepWaiting`.
- **Cut before masked.** A refusal was cut to 200 characters first, and half a token was left at the end.
- **What the admin saw is not what is there.** Clear all took a message that came in behind its dialog, and the second
  click of a double click removed the next row.
- **A test that could not fail.** One broke a table that the code under test never read. Break the code, and see the
  test fail.
- **A new control in the top bar** moved the last tab stop, which the canvas e2e test relied on. Run the specs of every
  page a shared component is on.

One more, from running the tests: Docker was slow that evening and answered in seconds instead of milliseconds. Tests
failed that had nothing to do with the change, first with the e2e suite and the Docker tests running together, then with
the e2e suite alone. Run one of them at a time. When tests of other features fail, look at how fast Docker answers and
run those projects again without a change, before you look for the cause in your code.

## Limits

- Requests were tested against a local listener, not against a real ntfy or Gotify server, as of `8422991`.
- Not built, by choice of the brief: email (it needs a dependency), the formats of chat services, quiet hours, muting a
  project or a service, and messages about drift, Docker that does not answer, and sign-ins.
- "Back online" after a crash loop comes about 10 minutes late, see [above](#why-was-i-told-or-not).
- That the proxy (Caddy) is down is not told, though no domain answers then.
- A channel's queue does not survive a restart.
- A channel can get the same message twice: when its server took it but did not answer within 10 s, it is tried again. A
  webhook's receiver can tell by the same `event`, `title` and `at`.
- A webhook's address is stored as entered, see [Security](#security).
