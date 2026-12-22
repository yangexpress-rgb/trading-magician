import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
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
  const sources = ['apps', 'packages']
    .flatMap((group) => readdirSync(join(root, group)).map((name) => join(root, group, name)))
    .flatMap((dir) =>
      ['src', 'lib', 'scripts'].flatMap((sub) => {
        try {
          return readdirSync(join(dir, sub), { recursive: true, encoding: 'utf8' }).map((f) =>
            join(dir, sub, f),
          );
        } catch {
          return []; // not every package has all three
        }
      }),
    )
    .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => ({ file: relative(root, f), text: readFileSync(f, 'utf8') }));

  it('only the two readers the owner allowed name a browser', () => {
    expect(sources.length).toBeGreaterThan(500);
    expect(
      sources
        .filter((s) => /Mozilla\/\d/.test(s.text))
        .map((s) => s.file)
        .sort(),
    ).toEqual([
      'packages/domain/src/market/index-quotes.ts',
      'packages/domain/src/market/sentiment.ts',
    ]);
  });

  it('nothing reads Yahoo', () => {
    expect(sources.filter((s) => /finance\.yahoo\.com/.test(s.text)).map((s) => s.file)).toEqual(
      [],
    );
  });
});
