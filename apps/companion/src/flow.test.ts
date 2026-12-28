import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { withCooldown, type BreakoutEvent } from './flow';

const e = (instrumentId: string, idx: number): BreakoutEvent => ({
  instrumentId,
  asOf: `d${idx}`,
  abnormal: null,
  close: null,
  idx,
});

describe('breakout cooldown (brief v0.2 §7.1)', () => {
  it('drops events within the next 10 stored trading days of the last kept one, per instrument', () => {
    const kept = withCooldown([
      e('A', 1),
      e('A', 2),
      e('A', 11),
      e('A', 12),
      e('A', 22),
      e('A', 23),
      e('B', 3),
    ]);
    expect(kept.map((k) => `${k.instrumentId}${k.idx}`)).toEqual(['A1', 'A12', 'A23', 'B3']);
  });
});

describe('browser-style headers (N803, ADR 0218)', () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const isTest =
    /(^|\/)(tests?|e2e|docs)\/|\.(test|spec)\.[a-z]+$|(^|\/)(test_[^/]*|conftest)\.py$/;
  // Every source file git tracks, wherever it is: a folder list would miss new folders.
  const sources = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((f) => /\.(ts|tsx|js|mjs|py)$/.test(f) && !isTest.test(f) && existsSync(join(root, f)))
    .map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }));
  const having = (pattern: RegExp) =>
    sources
      .filter((s) => pattern.test(s.text))
      .map((s) => s.file)
      .sort();

  it('scans the pages, the components, the servers and the Python', () => {
    for (const folder of [
      'apps/web/app/',
      'apps/web/components/',
      'apps/web/lib/',
      'apps/worker/src/',
      'apps/companion/src/',
      'apps/ml-trainer/',
      'packages/domain/src/',
    ])
      expect(sources.filter((s) => s.file.startsWith(folder)).length, folder).toBeGreaterThan(10);
  });

  it('nothing that reads another site names a browser', () => {
    expect(having(/Mozilla\/\d|AppleWebKit\/\d|Chrome\/\d|Safari\/\d/)).toEqual([
      'apps/web/playwright.config.ts', // our own pages opened as a phone: it calls no one else
      'apps/worker/src/sentiment/cnn.ts', // CNN's Fear & Greed: the owner's permission, 2026-12-28 (N936)
    ]);
  });

  it('nothing reads Yahoo', () => {
    expect(having(/yahoo(apis)?\.(com|net)|yfinance/i)).toEqual([]);
  });

  it("nothing reads Cboe's delayed index quotes (N833)", () => {
    expect(having(/delayed_quotes\/quotes/)).toEqual([]);
  });

  it('only the Fear & Greed reader reads CNN (N936)', () => {
    expect(having(/\bcnn\.(io|com)\b/i)).toEqual(['apps/worker/src/sentiment/cnn.ts']);
  });
});
