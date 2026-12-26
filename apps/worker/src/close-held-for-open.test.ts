import { describe, expect, it } from 'vitest';
import { holdsCloseForOpen } from './runtime';

/** N827: Alpaca refuses option market orders outside market hours (S00387-ED, Dec 23). */
describe('a close you asked for waits for the open on options (N827)', () => {
  const option = { option: { right: 'put' } };
  it('holds an options close you asked for', () => {
    expect(holdsCloseForOpen({ source: 'user', phase: 'flatten' }, option)).toBe(true);
  });
  it('leaves stock closes and strategy orders alone', () => {
    expect(holdsCloseForOpen({ source: 'user', phase: 'flatten' }, {})).toBe(false);
    expect(holdsCloseForOpen({ source: 'user', phase: 'flatten' }, undefined)).toBe(false);
    expect(holdsCloseForOpen({ source: 'strategy', phase: 'exit' }, option)).toBe(false);
    expect(holdsCloseForOpen({ source: 'system', phase: 'flatten' }, option)).toBe(false);
  });
});
