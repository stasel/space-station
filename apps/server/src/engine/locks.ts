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

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    })
  })
