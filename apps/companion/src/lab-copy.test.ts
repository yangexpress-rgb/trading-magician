import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ASK_AT_NIGHT_MS,
  awaitingNightCopy,
  judgeCopy,
  labCopyFile,
  readLabCopy,
  storeLayOut,
  writeLabCopy,
  type CopyPair,
  type Figures,
} from './lab-copy';

const days = Array.from({ length: 30 }, (_, i) => `2024-03-${String(i + 1).padStart(2, '0')}`);
const bar = (raw: number, k = 1, volume = 1_000): Figures => [
  raw * k,
  raw * k,
  raw * k,
  raw * k,
  volume,
  raw,
  volume,
];
const pairs = (store: (i: number) => Figures, lab: (i: number) => Figures | null): CopyPair[] =>
  days.map((day, i) => ({ day, lab: lab(i), store: store(i) }));
const raw = (i: number) => 50 + i;
const causes = (p: CopyPair[], last = days.at(-1) as string, accepted: string[] = []) => {
  const j = judgeCopy(p, last, new Set(accepted));
  return { off: j.off.length, list: j.changes.map((c) => `${c.pair.day.slice(-2)} ${c.cause}`) };
};

describe('why a copied bar changes (N896)', () => {
  it('equal bars change nothing', () => {
    expect(
      causes(
        pairs(
          (i) => bar(raw(i)),
          (i) => bar(raw(i)),
        ),
      ),
    ).toEqual({ off: 0, list: [] });
  });

  it('a dividend since scales every day before it: a re-adjustment, whatever its size', () => {
    const got = causes(
      pairs(
        (i) => bar(raw(i), i < 20 ? 0.97 : 1),
        (i) => bar(raw(i)),
      ),
    );
    expect(got.off).toBe(0);
    expect(got.list).toHaveLength(20);
    expect(new Set(got.list.map((x) => x.slice(3)))).toEqual(new Set(['readjustment']));
  });

  it('an adjustment wrong for a stretch in the middle is not one (Aptiv, 2017)', () => {
    const got = causes(
      pairs(
        (i) => bar(raw(i)),
        (i) => bar(raw(i), i >= 10 && i < 17 ? 1.032 : 1),
      ),
    );
    expect(got.off).toBe(7);
    expect(got.list[0]).toBe('11 other');
  });

  it('tells volumes, single prices, missing days and new days apart', () => {
    const got = causes(
      pairs(
        (i) => bar(raw(i)),
        (i) => {
          if (i < 2 || i > 27) return null;
          const b = [...bar(raw(i))] as unknown as [
            number,
            number,
            number,
            number,
            number,
            number,
            number,
          ];
          if (i === 5) b[4] = b[6] = 400;
          if (i === 8) b[0] = b[0] * 1.02;
          if (i === 11) b[5] = 12;
          return b;
        },
      ),
      '2024-03-28',
    );
    expect(got.list).toEqual([
      '01 company',
      '02 company',
      '06 volume',
      '09 other',
      '12 company',
      '29 new',
      '30 new',
    ]);
    // The two days the Lab lacked, the open and the other close as traded.
    expect(got.off).toBe(4);
  });

  it('a named day changes as any other, but is not counted as off', () => {
    const p = pairs(
      (i) => bar(raw(i)),
      (i) => {
        const b = [...bar(raw(i))] as unknown as [number, number, ...number[]];
        if (i === 5 || i === 8) b[1] = b[1] * 1.02;
        return b as unknown as Figures;
      },
    );
    expect(causes(p).off).toBe(2);
    const got = causes(p, undefined, [days[5] as string]);
    expect(got).toEqual({ off: 1, list: ['06 other', '09 other'] });
  });
});

describe('the switch and the hand-over', () => {
  it('is off without its file, and refuses one it cannot read', async () => {
    const home = await mkdtemp(join(tmpdir(), 'tm-lab-copy-'));
    try {
      expect(await readLabCopy(home)).toEqual({ on: false, accept: [] });
      await writeLabCopy(home, { on: true, accept: ['APTV'] });
      expect(await readLabCopy(home)).toEqual({ on: true, accept: ['APTV'] });
      await writeFile(labCopyFile(home), '{"on": "yes"}');
      await expect(readLabCopy(home)).rejects.toThrow('must be true or false');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('asks the store at most every half hour, holds it open meanwhile and passes a failure on', async () => {
    const events: string[] = [];
    let clock = 0;
    let answer = { code: 0, tail: ['noise', '{"nothing": "no update"}'] };
    const layOut = storeLayOut({
      now: () => clock,
      openStore: async () => {
        events.push('open');
        return { close: async () => void events.push('close') } as never;
      },
      run: async (args) => {
        events.push(args.slice(2).join(' '));
        return answer;
      },
    });
    expect(await layOut(3)).toEqual({ nothing: 'no update' });
    clock += 10 * 60_000;
    expect(await layOut(3)).toHaveProperty('nothing');
    expect(events).toEqual(['open', '--after 3', 'close']);
    clock += 30 * 60_000;
    answer = { code: 1, tail: ['connection refused'] };
    await expect(layOut(3)).rejects.toThrow('connection refused');
    expect(events.at(-1)).toBe('close');
  });

  it('asks every minute while the night copy is awaited (N949)', async () => {
    let clock = 0;
    let hurry = true;
    const asked: number[] = [];
    const layOut = storeLayOut({
      now: () => clock,
      askEveryMs: () => (hurry ? ASK_AT_NIGHT_MS : 30 * 60_000),
      run: async () => {
        asked.push(clock);
        return { code: 0, tail: ['{"nothing": "no update"}'] };
      },
    });
    await layOut(3);
    clock += 30_000;
    expect(await layOut(3)).toEqual({ nothing: 'asked a moment ago' });
    clock += 30_000;
    await layOut(3);
    hurry = false;
    clock += 60_000;
    expect(await layOut(3)).toEqual({ nothing: 'asked less than half an hour ago' });
    expect(asked).toEqual([0, 60_000]);
  });
});

describe('awaitingNightCopy (N949)', () => {
  // Winter: New York is UTC-5.
  const ny = (iso: string) => new Date(`${iso}-05:00`);
  it('awaits the copy from the night start until one is applied that night', () => {
    const yesterday = ny('2026-12-30T23:44:00'); // copied after the old 22:00 night
    expect(awaitingNightCopy(ny('2026-12-31T01:59:00'), yesterday, '02:00')).toBe(false);
    expect(awaitingNightCopy(ny('2026-12-31T02:00:00'), yesterday, '02:00')).toBe(true);
    expect(awaitingNightCopy(ny('2026-12-31T03:10:00'), null, '02:00')).toBe(true);
    const tonight = ny('2026-12-31T03:08:00');
    expect(awaitingNightCopy(ny('2026-12-31T03:10:00'), tonight, '02:00')).toBe(false);
    expect(awaitingNightCopy(ny('2026-12-31T08:00:00'), yesterday, '02:00')).toBe(false);
    // Default night: a copy at 23:20 the evening before counts for that night only.
    const evening = ny('2026-12-30T23:20:00');
    expect(awaitingNightCopy(ny('2026-12-31T01:00:00'), evening, '22:00')).toBe(false);
    expect(awaitingNightCopy(ny('2026-12-31T22:05:00'), evening, '22:00')).toBe(true);
  });
});
