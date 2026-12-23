/** Serializes async work per key (one deploy at a time per service). */
export class KeyedMutex {
  readonly #tails = new Map<string, Promise<void>>()

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const mine = new Promise<void>((r) => {
      release = r
    })
    const tail = prev.then(() => mine)
    this.#tails.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.#tails.get(key) === tail) this.#tails.delete(key)
    }
  }
}

/**
 * One lock per project, for what changes a project as a whole: applying its staged changes, a rollback (both check
 * the whole project before they queue anything), deleting the project with its services, saving its network's
 * settings and recreating a network its services use. Not the services' own locks (the Engine's, one deploy or action
 * at a time per service): work under a project lock may wait for those, never the other way round, so the two cannot
 * deadlock.
 *
 * The lock order, for whatever takes more than one kind: project locks first (withProjectLocks, sorted ids), then
 * service locks (the Engine's: one per deploy or action, or every one of a list at once with Engine.exclusive, sorted
 * ids), then network locks (withNetworkLocks, sorted names), then volume locks (withVolumeLocks, sorted names), which
 * nothing holds while it asks for another lock. A network recreate (engine/network-recreate.ts) takes the first three
 * in that order. None of them is reentrant.
 */
const projectLocks = new KeyedMutex()

/**
 * Runs `fn` while holding the lock of each project named, taken in a fixed order so two callers that need the same
 * projects cannot deadlock. KeyedMutex is not reentrant: `fn` must not ask for a project lock it already holds.
 */
export function withProjectLocks<T>(
  projectIds: string | readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  return withLocks(projectLocks, typeof projectIds === 'string' ? [projectIds] : projectIds, fn)
}

/** Runs `fn` holding `mutex`'s lock of each key, taken in sorted order (see withProjectLocks). */
function withLocks<T>(mutex: KeyedMutex, keys: readonly string[], fn: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(keys)].sort()
  const take = (i: number): Promise<T> => {
    const key = sorted[i]
    return key === undefined ? fn() : mutex.run(key, () => take(i + 1))
  }
  return take(0)
}

/**
 * One lock per Docker network name, for the moment a network is created (ensureNetwork, holding the other network of
 * its pair too: its settings are read and the other network inspected, then Docker creates it), for a change of
 * its address settings (engine/networks.ts), so a save never lands between a
 * deploy's read of the settings and its create: the save sees the network either missing, then created later with
 * what was saved, or there, and for a recreate of the pair (engine/network-recreate.ts), so nothing creates or joins
 * either network while it is replaced. Held for a few Docker calls, never across a deploy. Taken after the project
 * locks and a service's own lock, never before them.
 */
const networkLocks = new KeyedMutex()

/** Runs `fn` holding the lock of each Docker network named, in sorted order. Not reentrant either. */
export function withNetworkLocks<T>(names: readonly string[], fn: () => Promise<T>): Promise<T> {
  return withLocks(networkLocks, names, fn)
}

/**
 * One lock per service volume (by the name mounts use), for the moments its Docker volume and folder must not change
 * under a caller: a deploy holds it from its last check that the volume is there (ensureVolume) until Docker has
 * created the container that mounts it, and a volume delete (Engine.removeVolume) from its last check that nothing
 * uses the volume until the Docker volume is gone and the folder has left the volume's name. So a deploy never creates
 * its container between a delete's removal of the Docker volume and of the folder (Docker would make a plain volume of
 * that name, with no folder, which Space station then refuses as not its own), and a delete never removes a volume a
 * container is being created with. Held for a few Docker calls; a delete of a folder that cannot leave the volume's
 * name (a mount point of its own) holds it until the folder is empty, so a deploy never adopts half of its files. The
 * last lock of the order (see projectLocks): nothing else is taken while one is held.
 */
const volumeLocks = new KeyedMutex()

/** Runs `fn` holding the lock of each volume named, in sorted order. Not reentrant either. */
export function withVolumeLocks<T>(volumes: readonly string[], fn: () => Promise<T>): Promise<T> {
  return withLocks(volumeLocks, volumes, fn)
}

/** Limits how many tasks run at once (image builds). */
export class Semaphore {
  #free: number
  readonly #waiters: (() => void)[] = []

  constructor(size: number) {
    this.#free = size
  }

  /** True when a new task would have to wait. */
  get full(): boolean {
    return this.#free === 0
  }

  /** Runs fn once a slot is free. An abort while waiting gives up the place in the queue (rejects "Cancelled"). */
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new Error('Cancelled')
    if (this.#free > 0) this.#free--
    else
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const i = this.#waiters.indexOf(waiter)
          if (i === -1) return // already handed the slot: fn runs and checks the signal itself
          this.#waiters.splice(i, 1)
          reject(new Error('Cancelled'))
        }
        const waiter = () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        this.#waiters.push(waiter)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    try {
      return await fn()
    } finally {
      const next = this.#waiters.shift()
      if (next) next()
      else this.#free++
    }
  }
}

/** Waits `ms`, or until the signal aborts (not at all once it has). It never rejects: the caller checks the signal. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    const t = setTimeout(() => {
      // a loop sleeps on one signal many times: each would leave its listener there
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
