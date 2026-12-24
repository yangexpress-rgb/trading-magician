import { describe, expect, it } from 'vitest';
import { TokenBucket, type Clock } from './rate-limit';

const fakeClock = (start = 0) => {
  const c = {
    t: start,
    slept: 0,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += ms;
      c.slept += ms;
    },
  };
  return c as Clock & { t: number; slept: number };
};

describe('TokenBucket', () => {
  it('lets the burst go at once, then paces to the cap a minute', async () => {
    const clock = fakeClock();
    const bucket = new TokenBucket(1_000, 50, clock);
    for (let i = 0; i < 50; i++) await bucket.take();
    expect(clock.t).toBe(0);
    for (let i = 0; i < 1_000; i++) await bucket.take();
    // 1,000 more at 1,000 a minute: about a minute.
    expect(clock.t).toBeGreaterThanOrEqual(59_000);
    expect(clock.t).toBeLessThanOrEqual(61_000);
    expect(bucket.taken).toBe(1_050);
  });

  it('never exceeds the cap over any minute once the burst is spent', async () => {
    const clock = fakeClock();
    const bucket = new TokenBucket(600, 10, clock);
    const times: number[] = [];
    for (let i = 0; i < 3_000; i++) {
      await bucket.take();
      times.push(clock.t);
    }
    let worst = 0;
    let lo = 0;
    for (let hi = 0; hi < times.length; hi++) {
      while (times[hi]! - times[lo]! >= 60_000) lo++;
      worst = Math.max(worst, hi - lo + 1);
    }
    expect(worst).toBeLessThanOrEqual(600 + 10);
  });

  it('holds every request after a 429 for the vendor’s time, else backs off', async () => {
    const clock = fakeClock();
    const bucket = new TokenBucket(1_000, 50, clock);
    expect(bucket.throttled(5_000)).toBe(5_250);
    await bucket.take();
    expect(clock.t).toBeGreaterThanOrEqual(5_250);
    const b2 = new TokenBucket(1_000, 50, fakeClock());
    expect(b2.throttled(undefined)).toBe(2_000);
    expect(b2.throttled(undefined)).toBe(4_000);
    expect(b2.throttled(undefined)).toBe(8_000);
    b2.ok();
    expect(b2.throttled(undefined)).toBe(2_000);
  });

  it('refuses a cap of nothing', () => {
    expect(() => new TokenBucket(0, 1)).toThrow();
  });
});
