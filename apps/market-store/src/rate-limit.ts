/**
 * The store's hard cap on vendor requests (ADR 0223, decision 6): a token
 * bucket of `perMinute` tokens a minute with room for `burst` back to back.
 * The Alpaca key is shared with Railway's worker, whose plan allows 10,000
 * market-data requests a minute; the store keeps to about 10% of that.
 *
 * A 429 from the vendor empties the bucket and holds every request until the
 * vendor's own retry time (or an exponential backoff when it gave none).
 */

export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const realClock: Clock = {
  now: Date.now,
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

export class TokenBucket {
  private tokens: number;
  private last: number;
  private heldUntil = 0;
  private throttles = 0;
  /** Requests taken, for the batch log. */
  taken = 0;

  constructor(
    readonly perMinute: number,
    readonly burst: number,
    private readonly clock: Clock = realClock,
  ) {
    if (!(perMinute > 0) || !(burst >= 1)) throw new Error('A rate limit needs a positive rate');
    this.tokens = burst;
    this.last = clock.now();
  }

  private refill(now: number) {
    const elapsed = Math.max(0, now - this.last);
    this.tokens = Math.min(this.burst, this.tokens + (elapsed * this.perMinute) / 60_000);
    this.last = now;
  }

  /** Waits until one request may go, then counts it. */
  async take(): Promise<void> {
    for (;;) {
      const now = this.clock.now();
      if (now < this.heldUntil) {
        await this.clock.sleep(this.heldUntil - now);
        continue;
      }
      this.refill(now);
      if (this.tokens >= 1) {
        this.tokens -= 1;
        this.taken += 1;
        return;
      }
      const wait = Math.ceil(((1 - this.tokens) * 60_000) / this.perMinute);
      await this.clock.sleep(Math.max(1, wait));
    }
  }

  /**
   * The vendor said 429. Holds every request for its retry time, else 2 s,
   * 4 s, 8 s … up to a minute; the bucket starts empty afterwards.
   * Returns the hold in ms.
   */
  throttled(retryAfterMs: number | undefined): number {
    this.throttles += 1;
    const backoff = Math.min(60_000, 2_000 * 2 ** Math.min(this.throttles - 1, 5));
    const hold = retryAfterMs !== undefined ? Math.min(retryAfterMs + 250, 65_000) : backoff;
    const now = this.clock.now();
    this.heldUntil = Math.max(this.heldUntil, now + hold);
    this.tokens = 0;
    this.last = now + hold;
    return hold;
  }

  /** A request went through: the throttle backoff starts over. */
  ok(): void {
    this.throttles = 0;
  }
}
