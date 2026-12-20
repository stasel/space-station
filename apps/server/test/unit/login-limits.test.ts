import { afterEach, describe, expect, it, vi } from 'vitest'
import { addressKey, RateLimiter, WorkLimiter } from '#/auth/guards.ts'

describe('addressKey', () => {
  it('keeps an IPv4 address, also IPv4-mapped in either spelling', () => {
    expect(addressKey('192.0.2.7')).toBe('192.0.2.7')
    expect(addressKey('::ffff:192.0.2.7')).toBe('192.0.2.7')
    expect(addressKey('::FFFF:c000:207')).toBe('192.0.2.7')
  })

  it('counts an IPv6 address by its /64, however it is written', () => {
    const key = '2001:db8:1:2::/64'
    for (const ip of [
      '2001:db8:1:2::1',
      '2001:0db8:0001:0002:ffff:ffff:ffff:ffff',
      '2001:DB8:1:2:0:0:0:9',
      '2001:db8:1:2::192.0.2.1',
      'fe80::1%eth0'.replace('fe80::1', '2001:db8:1:2::1'),
    ])
      expect(addressKey(ip), ip).toBe(key)
    expect(addressKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64')
    expect(addressKey('::1')).toBe('0:0:0:0::/64')
  })

  it('leaves what is no address as it is', () => {
    expect(addressKey('')).toBe('')
    expect(addressKey('not an address')).toBe('not an address')
  })
})

describe('RateLimiter', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('refuses past its limit within a window, and counts again once it is over', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const limiter = new RateLimiter(2, 60_000)
    expect([limiter.hit('a'), limiter.hit('a')]).toEqual([0, 0])
    expect(limiter.hit('a')).toBe(60)
    expect(limiter.hit('b')).toBe(0)
    vi.setSystemTime(Date.now() + 60_000)
    expect(limiter.hit('a')).toBe(0)
  })

  it('drops keys as their windows end, so a flood of addresses leaves nothing behind', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const limiter = new RateLimiter(10, 60_000)
    for (let i = 0; i < 50_000; i++) limiter.hit(`k${i}`)
    expect(limiter.size).toBe(50_000)
    vi.setSystemTime(Date.now() + 60_000)
    limiter.hit('new')
    expect(limiter.size).toBe(1)
  })

  it('holds at most maxKeys, dropping the oldest', () => {
    const limiter = new RateLimiter(1, 60_000, { maxKeys: 3 })
    for (const k of ['a', 'b', 'c', 'd']) limiter.hit(k)
    expect(limiter.size).toBe(3)
    // 'a' was dropped, so it starts over; 'd' was not
    expect(limiter.hit('a')).toBe(0)
    expect(limiter.hit('d')).toBeGreaterThan(0)
  })

  it('with minSources, refuses only once that many sources tried the key', () => {
    const limiter = new RateLimiter(2, 60_000, { minSources: 3 })
    // one source alone gets past max: its own limiter holds it
    expect([1, 2, 3, 4].map(() => limiter.hit('admin', 'a'))).toEqual([0, 0, 0, 0])
    expect(limiter.hit('admin', 'b')).toBe(0)
    expect(limiter.hit('admin', 'c')).toBe(60)
    // from then on, every source is refused, the first ones too
    expect(limiter.hit('admin', 'a')).toBe(60)
    expect(limiter.hit('other', 'a')).toBe(0)
  })

  it('starts a window over when it ended behind a live one, as after the clock steps back', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const limiter = new RateLimiter(1, 60_000)
    limiter.hit('first')
    vi.setSystemTime(Date.now() - 30_000)
    limiter.hit('victim')
    // the victim's window ends, the first one's (inserted before it) not yet
    vi.setSystemTime(Date.now() + 60_000)
    expect(limiter.hit('victim')).toBe(0)
    expect(limiter.hit('victim')).toBe(60)
  })

  it('never answers a wait below a second', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const limiter = new RateLimiter(1, 60_000)
    limiter.hit('a')
    vi.setSystemTime(Date.now() + 59_999)
    expect(limiter.hit('a')).toBe(1)
  })

  it('stays fast when a flood brings many addresses', () => {
    const limiter = new RateLimiter(10, 60_000)
    const started = performance.now()
    for (let i = 0; i < 100_000; i++) limiter.hit(`2001:db8:${i.toString(16)}::/64`)
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

describe('WorkLimiter', () => {
  /** Work that ends when the test says so. */
  function gate() {
    let open = () => {}
    const done = new Promise<void>((resolve) => {
      open = resolve
    })
    return { open, work: () => done.then(() => true) }
  }

  it('runs up to max at once, queues up to queue more, and refuses the rest', async () => {
    const limiter = new WorkLimiter(1, 1)
    const first = gate()
    const order: string[] = []
    const running = limiter.run(async () => {
      const done = await first.work()
      order.push('first')
      return done
    })
    const queued = limiter.run(async () => {
      order.push('queued')
      return true
    })
    expect(await limiter.run(async () => true)).toBeNull()
    first.open()
    expect(await running).toBe(true)
    expect(await queued).toBe(true)
    expect(order).toEqual(['first', 'queued'])
    // all done: a call runs at once again
    expect(await limiter.run(async () => 'again')).toBe('again')
  })

  it('never refuses a call with priority, and runs it before the ones waiting', async () => {
    const limiter = new WorkLimiter(1, 1)
    const first = gate()
    const order: string[] = []
    const running = limiter.run(first.work)
    const queued = limiter.run(async () => order.push('queued'))
    const urgent = limiter.run(async () => order.push('priority'), { priority: true })
    first.open()
    await Promise.all([running, queued, urgent])
    expect(order).toEqual(['priority', 'queued'])
  })

  it('frees its slot when the work fails', async () => {
    const limiter = new WorkLimiter(1, 0)
    await expect(limiter.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(await limiter.run(async () => 'ok')).toBe('ok')
  })
})
