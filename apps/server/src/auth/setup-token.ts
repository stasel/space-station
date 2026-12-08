import { randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Until the admin account exists, creating it needs a one-time token that is only printed to the panel's
 * own log (docker logs space-station). Someone who merely reaches the port on the LAN cannot claim the panel.
 */
export class SetupToken {
  #token: string | null = null

  constructor(fixed?: string) {
    if (fixed && fixed.length >= 16) this.#token = fixed
  }

  issue(): string {
    this.#token ??= randomBytes(18).toString('base64url')
    return this.#token
  }

  verify(candidate: string): boolean {
    if (!this.#token) return false
    const a = Buffer.from(candidate.trim())
    const b = Buffer.from(this.#token)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  consume(): void {
    this.#token = null
  }
}
