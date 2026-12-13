import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { partDir, partsToFetch, partWindows, previousTradingDay, studyPairs } from './exthours';
import { EXTHOURS_DAYS } from './exthours-days';

describe('extended-hours entry study (N655)', () => {
  it('holds the 144 Track B study days, 48 per stratum', () => {
    expect(EXTHOURS_DAYS).toHaveLength(144);
    expect(new Set(EXTHOURS_DAYS.map((d) => d.day)).size).toBe(144);
    for (const s of ['calm', 'normal', 'stressed'])
      expect(EXTHOURS_DAYS.filter((d) => d.stratum === s)).toHaveLength(48);
    const vix = EXTHOURS_DAYS.map((d) => d.vix);
    expect(Math.min(...vix)).toBe(14);
    expect(Math.max(...vix)).toBe(35.89);
  });

  it('fetches T+1 04:00 to 10:46 ET and T 16:00 to 17:16 ET, back to back', () => {
    const m = partWindows('2026-06-04', 'morning'); // summer: ET = UTC-4
    expect(m.start).toBe('2026-06-04T08:00:00Z');
    expect(m.end).toBe('2026-06-04T14:45:59.999999999Z');
    const quotes = m.windows.filter((w) => w.stream === 'quotes');
    expect(quotes).toHaveLength(4);
    for (let i = 1; i < quotes.length; i++) {
      const prevEnd = Date.parse(quotes[i - 1]!.end.replace(/\.\d+Z$/, 'Z')) + 1000;
      expect(Date.parse(quotes[i]!.start)).toBe(prevEnd);
    }
    expect(m.windows.filter((w) => w.stream === 'trades')).toHaveLength(1);
    const a = partWindows('2026-01-05', 'afternoon'); // winter: ET = UTC-5
    expect(a.start).toBe('2026-01-05T21:00:00Z');
    expect(a.end).toBe('2026-01-05T22:15:59.999999999Z');
  });

  it('steps over weekends and holidays', () => {
    expect(previousTradingDay('2026-01-20')).toBe('2026-01-16'); // MLK day 01-19
    expect(previousTradingDay('2026-06-08')).toBe('2026-06-05');
  });

  it('pairs each study day with T-1 and T+1 and lists each window once', async () => {
    const h = await mkdtemp(join(tmpdir(), 'exthours-'));
    await mkdir(partDir(h, 'SPY'), { recursive: true });
    const ok = JSON.stringify({ status: 'ok' });
    await writeFile(join(partDir(h, 'SPY'), '2025-11-04.afternoon.manifest.json'), ok);
    await writeFile(join(partDir(h, 'SPY'), '2025-11-05.morning.manifest.json'), ok);
    await writeFile(
      join(partDir(h, 'SPY'), '2025-11-10.afternoon.manifest.json'),
      JSON.stringify({ status: 'problem' }),
    );
    const pairs = await studyPairs(h, 'SPY');
    expect(pairs).toHaveLength(144);
    expect(pairs[0]).toMatchObject({
      T: '2025-11-04',
      prev: '2025-11-03',
      next: '2025-11-05',
      stratum: 'stressed',
      vix: 19,
      afternoon: true,
      morning: true,
    });
    // a window stored with problems is fetched again
    expect(pairs.find((p) => p.T === '2025-11-10')?.afternoon).toBe(false);
    const todo = partsToFetch(pairs);
    const keys = todo.map((t) => `${t.day}.${t.part}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain('2025-11-04.afternoon');
    expect(keys).not.toContain('2025-11-05.morning');
    // 2025-11-11 is both a study day and 2025-11-10's next day: an afternoon and a morning
    expect(keys).toContain('2025-11-11.afternoon');
    expect(keys).toContain('2025-11-11.morning');
    expect(todo.filter((t) => t.part === 'afternoon')).toHaveLength(143);
  });
});
