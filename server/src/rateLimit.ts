// Counts actions per key (here, per network address) and refuses them once a
// limit is reached within a time window. Each window is counted separately:
// simple, and good enough to stop someone creating thousands of accounts.
export class RateLimiter {
  private readonly limit: number
  private readonly windowMs: number
  private readonly windows = new Map<string, { start: number; count: number }>()

  constructor(limit: number, windowMs: number) {
    this.limit = limit
    this.windowMs = windowMs
  }

  /** Records one action for `key`; false if it is over the limit. */
  allow(key: string, now = Date.now()): boolean {
    if (this.windows.size > 10_000) this.dropExpired(now)
    const window = this.windows.get(key)
    if (!window || now - window.start >= this.windowMs) {
      this.windows.set(key, { start: now, count: 1 })
      return true
    }
    window.count++
    return window.count <= this.limit
  }

  private dropExpired(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key)
    }
  }
}
