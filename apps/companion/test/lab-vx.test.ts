import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  allVxContracts,
  fetchVx,
  parseVxHistory,
  recentVxContracts,
  vxContracts,
  vxCoverage,
  vxExpiry,
  vxPair,
  vxUrl,
} from '../src/lab-vx';
import { localDatabase } from '../src/features';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

describe('VIX futures settlements (outlook-model 4, reading 52)', () => {
  it('dates each monthly contract’s final settlement by Cboe’s rule', () => {
    // The Wednesday 30 days before the next month's third Friday.
    expect(vxExpiry('2016-01')).toBe('2016-01-20');
    expect(vxExpiry('2024-12')).toBe('2024-12-18');
    expect(vxExpiry('2025-01')).toBe('2025-01-22');
    // April 2022's third Friday was Good Friday: count from the Thursday, so a Tuesday.
    expect(vxExpiry('2022-03')).toBe('2022-03-15');
    // The Wednesday itself a holiday (Juneteenth 2024): the business day before.
    expect(vxExpiry('2024-06')).toBe('2024-06-18');
    // December's contract counts from January's third Friday.
    expect(vxExpiry('2026-12')).toBe('2026-12-16');
    // Good Friday 2019 and 2025, Juneteenth 2026 on the Friday.
    expect([vxExpiry('2019-03'), vxExpiry('2025-03'), vxExpiry('2026-05')]).toEqual([
      '2019-03-19',
      '2025-03-18',
      '2026-05-19',
    ]);
  });

  it('pairs the next two monthly expiries after a day, never the next two held', () => {
    expect(vxPair('2024-12-17')).toEqual(['2024-12-18', '2025-01-22']);
    expect(vxPair('2024-12-18')).toEqual(['2025-01-22', '2025-02-19']);
    expect(vxPair('2026-12-31')).toEqual(['2027-01-20', vxExpiry('2027-02')]);
  });

  it('lists the contracts from January 2016 to the second after today, and the recent ones', () => {
    const now = new Date('2026-12-19T15:00:00Z');
    const all = allVxContracts(now);
    expect(all[0]).toBe('2016-01-20');
    expect(all.at(-3)).toBe('2026-12-16');
    expect(all.slice(-2)).toEqual([vxExpiry('2027-01'), vxExpiry('2027-02')]);
    expect(new Set(all).size).toBe(all.length);
    // From a week back: December's (a late correction) and the next two.
    expect(recentVxContracts(now)).toEqual([
      '2026-12-16',
      vxExpiry('2027-01'),
      vxExpiry('2027-02'),
    ]);
    expect(vxContracts('2025-01', '2025-03-31')).toEqual([
      '2025-01-22',
      '2025-02-19',
      '2025-03-18',
    ]);
    expect(vxUrl('2025-01-22')).toBe(
      'https://cdn.cboe.com/data/us/futures/market_statistics/historical_data/VX/VX_2025-01-22.csv',
    );
  });

  it('reads a contract file’s settlements in either date form, skipping rows without one', () => {
    const csv = [
      'Trade Date,Futures,Open,High,Low,Close,Settle,Change,Total Volume,EFP,Open Interest',
      '2024-12-17,Z (Dec 2024),15.2,15.9,15.0,15.7,15.6875,0.3,1000,0,20000',
      '2024-12-16,Z (Dec 2024),15.0,15.4,14.9,15.3,15.3875,0.1,900,0,21000',
      '12/13/2024,Z (Dec 2024),0,0,0,0,0,0,0,0,0',
      '"12/12/2024","Z (Dec 2024)",14.8,15.1,14.7,15.0,"15.05",0,800,0,22000',
    ].join('\n');
    const { rows, skipped } = parseVxHistory(csv);
    expect(rows).toEqual([
      { day: '2024-12-12', settle: 15.05 },
      { day: '2024-12-16', settle: 15.3875 },
      { day: '2024-12-17', settle: 15.6875 },
    ]);
    expect(skipped).toBe(1);
    expect(() => parseVxHistory('Date,Close\n2024-12-17,15\n')).toThrow(/Settle/);
  });
});

const isRoot = process.getuid?.() === 0;
const port = await freePort();
let dir: string;
let store: LocalStore;

describe.skipIf(isRoot)('VIX futures on the host', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-vx-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    // The running companion shares this client with Drizzle, which turns off the driver's own
    // date[] handling; a file read by hand does not (Mac, 2026-12-21: every live read failed).
    localDatabase(store.sql);
  }, 120_000);
  afterAll(async () => {
    await store?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('stores new days once, keeps the first settlement of a changed day, and survives a missing file', async () => {
    const head = 'Trade Date,Futures,Open,High,Low,Close,Settle\n';
    const files: Record<string, string> = {
      '2025-01-22': `${head}2024-12-16,F,1,1,1,1,16.1\n2024-12-17,F,1,1,1,1,16.2\n`,
      '2025-02-19': `${head}2024-12-16,G,1,1,1,1,17.1\n2024-12-17,G,1,1,1,1,17.3\n2025-02-20,G,1,1,1,1,17.0\n`,
    };
    const fetchText = async (url: string) => {
      const hit = Object.entries(files).find(([e]) => url.endsWith(`VX_${e}.csv`));
      if (!hit) throw new Error('cdn.cboe.com answered 404');
      return hit[1];
    };
    const first = await fetchVx(store.sql, ['2025-01-22', '2025-02-19', '2025-03-18'], {
      fetchText,
    });
    // A row after the contract's own expiry is left out.
    expect(first.map((r) => [r.expiry, r.rows, r.added, r.error ?? null])).toEqual([
      ['2025-01-22', 2, 2, null],
      ['2025-02-19', 2, 2, null],
      ['2025-03-18', 0, 0, 'cdn.cboe.com answered 404'],
    ]);
    files['2025-01-22'] =
      `${head}2024-12-16,F,1,1,1,1,16.1\n2024-12-17,F,1,1,1,1,16.25\n2024-12-18,F,1,1,1,1,16.4\n`;
    const lines: string[] = [];
    const second = await fetchVx(store.sql, ['2025-01-22'], {
      fetchText,
      log: (l) => lines.push(l),
    });
    expect(second.map((r) => [r.added, r.changed])).toEqual([[1, 1]]);
    expect(lines).toEqual(['VX 2025-01-22 2024-12-17: settlement 16.2 is now 16.25']);
    const [row] = await store.sql<{ settle: number; first_value: number; changed: boolean }[]>`
      select settle, first_value, changed_at is not null as changed from lab.vx_settlement
       where expiry = '2025-01-22' and day = '2024-12-17'`;
    expect(row).toEqual({ settle: 16.25, first_value: 16.2, changed: true });
    // On 12-16 and 12-17 the front month is December's (12-18), not held here: those days are
    // missing, never read as January and February. On 12-18 only January's is held.
    let cov = await vxCoverage(store.sql, new Date('2024-12-19T12:00:00Z'));
    expect(cov.find((y) => y.year === 2024)?.days).toBe(0);
    files['2024-12-18'] = `${head}2024-12-16,Z,1,1,1,1,15.0\n2024-12-17,Z,1,1,1,1,15.2\n`;
    await fetchVx(store.sql, ['2024-12-18'], { fetchText });
    cov = await vxCoverage(store.sql, new Date('2024-12-19T12:00:00Z'));
    expect(cov.find((y) => y.year === 2024)?.days).toBe(2);
  });
});
