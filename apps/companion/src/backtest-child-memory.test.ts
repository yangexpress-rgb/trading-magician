import { describe, expect, it, vi } from 'vitest';
import { CHILD_HEAP_MB, memorySampler } from './backtest-child';

/** ADR 0265: a Studio back test child reports its memory peak in one log line at its end. */

describe('the back test child’s memory line', () => {
  it('keeps the highest heap sampled and the process’s peak resident size', () => {
    vi.useFakeTimers();
    const heaps = [100, 900, 300].map((mb) => mb * 1_048_576);
    let i = 0;
    const m = memorySampler(
      () => ({ heapUsed: heaps[Math.min(i++, heaps.length - 1)] as number }),
      () => 2_048 * 1_024,
      1_000,
    );
    vi.advanceTimersByTime(2_000);
    const line = JSON.parse(m.line());
    vi.useRealTimers();
    expect(line).toMatchObject({
      event: 'backtest_child_memory',
      peakHeapUsedMb: 900,
      maxRssMb: 2_048,
      heapLimitMb: CHILD_HEAP_MB,
    });
  });
});
