/**
 * Einfaches Token-Bucket für ausgehende KI-Anfragen. Standard: 1 Anfrage pro
 * Sekunde, Kapazität 1 (kein Burst). Der Bucket ist prozesslokal; die
 * Warteschlange persistiert die Aufträge, nicht die Tokens.
 */
export interface TokenBucketClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultClock: TokenBucketClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly ratePerSecond: number,
    private readonly capacity = 1,
    private readonly clock: TokenBucketClock = defaultClock
  ) {
    if (!(ratePerSecond > 0)) throw new Error("TokenBucket rate must be positive");
    if (!(capacity >= 1)) throw new Error("TokenBucket capacity must be at least 1");
    this.tokens = capacity;
    this.lastRefill = clock.now();
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsedMs = Math.max(0, now - this.lastRefill);
    if (elapsedMs > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.ratePerSecond);
      this.lastRefill = now;
    }
  }

  async acquire(): Promise<void> {
    this.refill();
    while (this.tokens < 1) {
      const waitMs = Math.max(1, Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000));
      await this.clock.sleep(waitMs);
      this.refill();
    }
    this.tokens -= 1;
  }
}
