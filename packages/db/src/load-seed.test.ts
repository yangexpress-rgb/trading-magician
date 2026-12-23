import { describe, expect, it } from 'vitest';
import { assertSeedTarget, isLocalAppUrl, removalInstructions, seedPassword } from './load-seed';

describe('load seed guards', () => {
  it('treats only this machine and local development names as local', () => {
    for (const url of [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
      'http://app.localhost',
      'http://tm.test',
    ]) {
      expect(isLocalAppUrl(url)).toBe(true);
    }
    for (const url of [
      'https://web-staging-737c.up.railway.app',
      'https://localhost.example.com',
      'not a url',
    ]) {
      expect(isLocalAppUrl(url)).toBe(false);
    }
  });

  it('refuses a non-local app unless the flag names its host, and production always', () => {
    const host = 'web-staging-737c.up.railway.app';
    const staging = `https://${host}`;
    expect(() => assertSeedTarget('http://localhost:3000', {})).not.toThrow();
    expect(() => assertSeedTarget(staging, {})).toThrow(`LOAD_SEED_ALLOW_REMOTE=${host}`);
    for (const flag of ['1', 'true', 'yes', 'web-staging-other.up.railway.app', staging]) {
      expect(() => assertSeedTarget(staging, { LOAD_SEED_ALLOW_REMOTE: flag })).toThrow();
    }
    expect(() => assertSeedTarget(staging, { LOAD_SEED_ALLOW_REMOTE: host })).not.toThrow();
    expect(() =>
      assertSeedTarget('https://web-production.up.railway.app', {
        LOAD_SEED_ALLOW_REMOTE: 'web-production.up.railway.app',
      }),
    ).toThrow(/production/);
  });

  it('uses the given password or a new random one per run, never a fixed one', () => {
    expect(seedPassword({ LOAD_SEED_PASSWORD: 'a-long-enough-password' })).toBe(
      'a-long-enough-password',
    );
    expect(() => seedPassword({ LOAD_SEED_PASSWORD: 'short' })).toThrow(/16 characters/);
    const a = seedPassword({});
    const b = seedPassword({});
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(24);
  });

  it('prints how to remove exactly the accounts of this run', () => {
    const text = removalInstructions('abc123', 20);
    expect(text).toContain('load-abc123-%@example.test');
    expect(text).toContain('load test abc123');
    expect(text).toContain('Lock');
  });
});
