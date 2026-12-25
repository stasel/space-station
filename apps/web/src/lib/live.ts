import { useSubscription } from '@trpc/tanstack-react-query'
import { useEffect, useRef, useState } from 'react'
import { queryClient, signedOut, trpc } from './trpc'

type Change = { kind: string }

/** Pending marker for "refetch every query": what changed while the stream was down is unknown. */
const EVERYTHING = '*'

/** After a failed subscription, the waits before each new attempt (the last one repeats). */
export const RETRY_MS = [2_000, 5_000, 10_000]

/**
 * Staging and deploying change which services use a volume or a network, and a deploy creates them (the networks'
 * members, addresses and state, on the Networks page's two tables; projects.network refreshes with the projects path,
 * a service's own addresses, services.addresses, with the services path). The sizes
 * too, for a volume a deploy just created: the server measures only folders it has no size of from the last minute
 * (core/volume-sizes.ts), so a refetch costs little. Not volumes.storage: while its check fails, each call starts a
 * helper container. The recreate dialog's preview too: its refusals (a service deploying, a container paused) and
 * its containers change with these, so an open dialog follows a deploy that ends; while it is closed the query is
 * only marked stale.
 */
const usage = () => [
  trpc.volumes.list.queryKey(),
  trpc.volumes.sizes.queryKey(),
  trpc.networks.list.queryKey(),
  trpc.networks.projects.queryKey(),
  trpc.networks.recreatePreview.queryKey(),
]

/**
 * The Domains page's routes and their staged / not live badges come from the services' specs and deployments. Only
 * the list: the caddyLog tail and the DNS provider's zone list (an outside API) have their own refresh.
 */
const domainRoutes = () => [trpc.domains.list.queryKey()]

/**
 * The ports a service's image exposes: a staged change of source names another image, a variable the image's name
 * refers to may too, and a deploy pulls or builds one. Not ports.detect, a scan the user starts.
 */
const imagePorts = () => [trpc.ports.exposed.queryKey()]

/**
 * The Resources page's list of every service (`metrics.overview`): a service created, renamed, stopped or deleted, or
 * a project renamed or deleted, shows there at once rather than at its next 10-second refetch. A deployment refetches
 * it with the rest of `metrics`.
 */
const resources = () => [trpc.metrics.overview.queryKey()]

/**
 * Settings' services that still publish ports on an earlier LAN IP, and which of them its Redeploy button takes: a
 * deploy moves a service's ports to the current one, a stopped service is left out (a redeploy would start it), and
 * one deleted or staged for deletion is not listed. The server inspects containers for it, but it is refetched only
 * while Settings shows it.
 */
const staleHostPorts = () => [trpc.settings.staleHostPorts.queryKey()]

/**
 * The services a volume's Files page names (files.services): which mount it, where, and their status, which staging,
 * a deploy and a container's state all change. Refetched only while a Files page shows them.
 */
const fileServices = () => [trpc.files.services.queryKey()]

/** Which query groups to refetch for each kind of server-side change. */
const affected: Record<string, () => readonly (readonly unknown[])[]> = {
  // a project deleted or renamed takes its routes, or their links, with it; a deleted one its network's addresses,
  // which other networks' overlap checks count, and its row on the Networks page, and its variables' names, which the
  // environment editor suggests in the other projects (a variable or service edit refreshes them through the
  // variables path below), and its services from Settings' list
  projects: () => [
    trpc.projects.pathKey(),
    ...domainRoutes(),
    trpc.networks.list.queryKey(),
    trpc.networks.projects.queryKey(),
    trpc.variables.suggestions.queryKey(),
    ...resources(),
    ...staleHostPorts(),
  ],
  // the server-wide variables: their editor, and the redeploys and resolved values of every project that uses them.
  // A mount's volume and an image's name can refer to them too: which services use a volume, and the exposed ports.
  // Not the rest of usage(): a network's name takes no references, and a save creates no folder to measure
  variables: () => [
    trpc.projects.pathKey(),
    trpc.services.pathKey(),
    trpc.changes.pathKey(),
    trpc.variables.pathKey(),
    trpc.volumes.list.queryKey(),
    ...imagePorts(),
  ],
  // a staged deletion, a discard or a deploy of the project changes what an open service sheet shows too
  project: () => [
    trpc.projects.pathKey(),
    trpc.services.pathKey(),
    trpc.changes.pathKey(),
    trpc.variables.pathKey(),
    ...usage(),
    ...domainRoutes(),
    ...imagePorts(),
    ...resources(),
    ...staleHostPorts(),
    ...fileServices(),
  ],
  service: () => [
    trpc.services.pathKey(),
    trpc.projects.pathKey(),
    trpc.changes.pathKey(),
    trpc.variables.pathKey(),
    ...usage(),
    ...domainRoutes(),
    ...imagePorts(),
    ...resources(),
    ...staleHostPorts(),
    ...fileServices(),
  ],
  deployment: () => [
    trpc.deployments.pathKey(),
    trpc.services.pathKey(),
    trpc.projects.pathKey(),
    // the charts mark each deployment
    trpc.metrics.pathKey(),
    ...usage(),
    ...imagePorts(),
    ...staleHostPorts(),
    ...fileServices(),
  ],
  // the service cards' links take their scheme from the domain. Not domains.caddyLog (read on open and Refresh) or
  // domains.providerZones (the DNS provider's API, cached for a minute)
  // and the staged changes' review: an apply refuses a service address on a LAN host's hostname
  domains: () => [
    trpc.changes.pathKey(),
    trpc.domains.list.queryKey(),
    trpc.domains.caddy.queryKey(),
    trpc.domains.credentials.queryKey(),
    trpc.domains.providers.queryKey(),
    trpc.services.pathKey(),
    trpc.projects.pathKey(),
  ],
  // the proxy's image pull or build output, every 1.5 s at most while it runs
  caddy: () => [trpc.domains.caddy.queryKey()],
  // network settings saved: every network's overlap check counts the others' addresses, the project networks' too;
  // also sent when the LAN IP changed, which the checks name when a subnet holds it, and after a recreate (networks.
  // projects is under the networks path), which gives each container on the pair a new address: services.addresses
  networks: () => [
    trpc.networks.pathKey(),
    trpc.projects.network.queryKey(),
    trpc.services.addresses.queryKey(),
  ],
  // a delete; not volumes.storage (see usage)
  volumes: () => [trpc.volumes.list.queryKey(), trpc.volumes.sizes.queryKey()],
  // a file of a volume was saved, made, renamed or deleted: the Files page's tree, open files and history. Not the
  // volume's size, measured once a minute at most
  files: () => [trpc.files.pathKey()],
  // the staged changes' host port warnings depend on the LAN IP; auth.state carries the accent colour, so other tabs
  // follow a change; a notification channel was saved, or took a message or refused one
  settings: () => [
    trpc.settings.pathKey(),
    trpc.updates.settings.queryKey(),
    trpc.github.pathKey(),
    trpc.notifications.pathKey(),
    trpc.changes.pathKey(),
    trpc.auth.state.queryKey(),
  ],
  // an update check stored what it found: the cards' arrows (and the projects' counts), the sheets' Updates sections and
  // Settings → Updates
  updates: () => [trpc.projects.pathKey(), trpc.services.pathKey(), trpc.updates.pathKey()],
  // a message came in, or some were read or removed: the bell and the Notifications page. Not the channels, which are
  // Settings' (`settings`)
  notifications: () => [trpc.inbox.pathKey()],
  // a cleanup ran (the button, or the automatic pass): what is left to clean, the disk usage, and the audit log that
  // records it. Not the rest of the System page
  cleanup: () => [trpc.system.cleanupPreview.queryKey(), trpc.system.diskUsage.queryKey(), ['audit-log']],
  // Docker connected, went away or is back: the System page, system.host, the server's size the resource sliders end
  // at, and system.gpus
  system: () => [trpc.system.pathKey()],
}

/**
 * `connecting` until the stream first starts, `reconnecting` while the socket comes back, `offline` after the
 * subscription failed (a new one starts after a while).
 */
export type LiveStatus = 'connecting' | 'reconnecting' | 'live' | 'offline'

/**
 * Subscribes once per tab to server changes and refetches the affected queries (batched per 150 ms). Every
 * subscription, the one after a reconnect too, starts with 'system', and the server sends it again when Docker
 * connects, stops answering or is back: the first one only says the stream is up; after any later one, every query
 * refetches.
 */
export function useLiveUpdates(): LiveStatus {
  const pending = useRef(new Set<string>())
  const timer = useRef<number | undefined>(undefined)
  const started = useRef(false)
  const [wasLive, setWasLive] = useState(false)
  // the server answered the subscription with an error, which ends it: start a new one after a while
  const retry = useRef<{ attempt: number; timer?: number }>({ attempt: 0 })
  const restart = useRef(() => {})
  const sub = useSubscription(
    trpc.events.changes.subscriptionOptions(undefined, {
      onData: (c: Change) => {
        retry.current.attempt = 0
        if (c.kind === 'system') {
          if (started.current) pending.current.add(EVERYTHING)
          started.current = true
          setWasLive(true)
        }
        pending.current.add(c.kind)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => {
          const kinds = [...pending.current]
          pending.current.clear()
          if (kinds.includes(EVERYTHING)) {
            void queryClient.invalidateQueries()
            return
          }
          const keys = new Map<string, readonly unknown[]>()
          for (const k of kinds) for (const key of affected[k]?.() ?? []) keys.set(JSON.stringify(key), key)
          for (const key of keys.values()) void queryClient.invalidateQueries({ queryKey: key })
        }, 150)
      },
      onError: (err) => {
        // the session is gone: signing in again mounts the layout afresh, which subscribes again
        if (signedOut(err)) return
        const r = retry.current
        window.clearTimeout(r.timer)
        r.timer = window.setTimeout(
          () => restart.current(),
          RETRY_MS[Math.min(r.attempt++, RETRY_MS.length - 1)],
        )
      },
    }),
  )
  useEffect(() => {
    restart.current = sub.reset
  }, [sub.reset])
  useEffect(() => () => window.clearTimeout(retry.current.timer), [])
  if (sub.status === 'error') return 'offline'
  if (sub.status === 'connecting') return wasLive ? 'reconnecting' : 'connecting'
  return 'live'
}
