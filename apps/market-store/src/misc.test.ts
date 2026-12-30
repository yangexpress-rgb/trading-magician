import { mkdtemp, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareSeries, studyRounding } from './compare';
import { coverageOf } from './coverage';
import { cloudSyncedReason } from './export';
import { computeFactors } from './factors';
import { KEY_ID_SERVICE, readAlpacaKey, SECRET_SERVICE } from './keychain';
import { LAB_TICKERS, buildUniverse } from './universe';
import {
  countsForNight,
  lastFinalDay,
  markNightSettled,
  nightKey,
  nightOf,
  nyHHMM,
  settledNight,
} from './run';
import { insertParts } from './util';
import Decimal from 'decimal.js';

describe('universe (scope b)', () => {
  const inst = (id: string, symbol: string, assetClass = 'stock', kind = 'tradable') => ({
    id,
    symbol,
    assetClass,
    kind,
    displayName: symbol,
    venue: 'XNAS',
    currency: 'USD',
  });
  it('takes members past and present, every listed stock and ETF, and former members by symbol', () => {
    const u = buildUniverse(
      [
        inst('1', 'AAPL'),
        inst('2', 'SPY', 'etf'),
        inst('3', 'VIX', 'index', 'indicator_only'),
        inst('4', 'ZZZ'),
      ],
      [
        {
          groupId: 'sp500',
          symbol: 'AAPL',
          instrumentId: '1',
          fromDate: '2016-01-04',
          toDate: null,
        },
        { groupId: 'ndx', symbol: 'AAPL', instrumentId: '1', fromDate: '2016-01-04', toDate: null },
        {
          groupId: 'sp500',
          symbol: 'ATVI',
          instrumentId: null,
          fromDate: '2016-01-04',
          toDate: '2023-10-17',
        },
        // A symbol-only member the app lists elsewhere is the listed one.
        { groupId: 'ndx', symbol: 'SPY', instrumentId: null, fromDate: '2016-01-04', toDate: null },
      ],
      LAB_TICKERS,
    );
    const lab = u.filter((e) => e.groups.includes('lab'));
    expect(lab.map((e) => [e.symbol, e.appInstrumentId, e.assetClass])).toEqual(
      LAB_TICKERS.map((t) => [t.symbol, null, t.assetClass]).sort((a, b) =>
        a[0]! < b[0]! ? -1 : 1,
      ),
    );
    const rest = u.filter((e) => !lab.includes(e));
    expect(rest.map((e) => [e.symbol, e.appInstrumentId, e.groups.join('+')])).toEqual([
      ['AAPL', '1', 'sp500+ndx'],
      ['ATVI', null, 'sp500'],
      ['SPY', '2', 'etf'],
      // In no group, but the app lists it, so a strategy may name it (N834).
      ['ZZZ', '4', 'app'],
    ]);
  });
  it('takes a ticker Pattern Lab reads as the app lists it, once the app does (N866)', () => {
    const u = buildUniverse([inst('9', 'XLRE', 'etf')], [], LAB_TICKERS);
    expect(u.filter((e) => e.symbol === 'XLRE').map((e) => e.appInstrumentId)).toEqual(['9']);
    expect(u).toHaveLength(LAB_TICKERS.length);
  });
});

describe('export folders', () => {
  const home = '/Users/owner';
  it.each([
    ['/Users/owner/Library/Mobile Documents/com~apple~CloudDocs/x', 'iCloud Drive'],
    ['/Users/owner/Library/CloudStorage/GoogleDrive-a@b/x', 'a cloud-storage provider folder'],
    ['/Users/owner/Dropbox/backups', 'Dropbox'],
    ['/Users/owner/OneDrive/x', 'OneDrive'],
    ['/Users/owner/Google Drive/x', 'Google Drive'],
    ['/Users/owner/Documents/store', 'Desktop or Documents (iCloud can sync them)'],
    ['/Users/owner/Desktop', 'Desktop or Documents (iCloud can sync them)'],
  ])('refuses %s', (path, reason) => {
    expect(cloudSyncedReason(path, home)).toBe(reason);
  });
  it('accepts the encrypted external drive', () => {
    expect(cloudSyncedReason('/Volumes/Vault/tm-market-store-exports', home)).toBeNull();
  });
  it('sees through a link into a synced folder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-link-'));
    await mkdir(join(dir, 'Dropbox'));
    await symlink(join(dir, 'Dropbox'), join(dir, 'exports'));
    expect(cloudSyncedReason(join(dir, 'exports', 'new'), '/nonexistent')).toBe('Dropbox');
  });
});

describe('Keychain', () => {
  it('reads both items by service name only', async () => {
    const asked: string[][] = [];
    const creds = await readAlpacaKey(async (args) => {
      asked.push([...args]);
      return args.includes(KEY_ID_SERVICE) ? 'AKID\n' : 'SECRET\n';
    }, 'darwin');
    expect(asked).toEqual([
      ['find-generic-password', '-s', KEY_ID_SERVICE, '-w'],
      ['find-generic-password', '-s', SECRET_SERVICE, '-w'],
    ]);
    expect(creds).toMatchObject({ keyId: 'AKID', secretKey: 'SECRET' });
    expect(JSON.stringify(creds)).not.toContain('SECRET');
  });
  it('says how to store a missing item, without any secret', async () => {
    await expect(
      readAlpacaKey(async () => {
        throw new Error('security: item not found');
      }, 'darwin'),
    ).rejects.toThrow(`security add-generic-password -U -a "$USER" -s ${KEY_ID_SERVICE} -w`);
  });
});

describe('coverage', () => {
  it('finds first, last, rows and gaps in trading days', () => {
    const c = coverageOf(['2024-06-03', '2024-06-04', '2024-06-07', '2024-06-10', '2024-06-12'], {
      from: '2016-01-04',
      to: '2024-06-30',
    });
    expect(c).toMatchObject({
      firstDay: '2024-06-03',
      lastDay: '2024-06-12',
      rows: 5,
      expected: 8,
    });
    expect(c.gaps).toEqual([
      ['2024-06-05', '2024-06-06'],
      ['2024-06-11', '2024-06-11'],
    ]);
  });
  it('records a miss', () => {
    expect(coverageOf([], { from: '2024-06-03', to: '2024-06-07' })).toMatchObject({
      rows: 0,
      expected: 5,
      missReason: 'no bars from the vendor for this symbol in scope',
    });
  });
});

describe('last final day', () => {
  it('is today from 20:00 New York, else the session before', () => {
    expect(lastFinalDay(new Date('2026-12-23T03:00:00Z'))).toBe('2026-12-22'); // 22:00 Dec 22
    expect(lastFinalDay(new Date('2026-12-22T20:00:00Z'))).toBe('2026-12-21'); // 15:00 Dec 22
    expect(lastFinalDay(new Date('2026-12-26T03:00:00Z'))).toBe('2026-12-24'); // Christmas night
  });
});

describe('the nightly tick', () => {
  it('belongs to the evening it started, 22:00 to 08:00 New York', () => {
    expect(nightOf(new Date('2026-12-23T02:59:00Z'))).toBeNull(); // 21:59
    expect(nightOf(new Date('2026-12-23T03:00:00Z'))).toBe('2026-12-22'); // 22:00
    expect(nightOf(new Date('2026-12-23T05:30:00Z'))).toBe('2026-12-22'); // 00:30
    expect(nyHHMM(new Date('2026-12-23T05:05:00Z'))).toBe('00:05');
    expect(nightOf(new Date('2026-12-23T12:59:00Z'))).toBe('2026-12-22'); // 07:59
    expect(nightOf(new Date('2026-12-23T13:00:00Z'))).toBeNull(); // 08:00
    // N949: the owner's start at 2:00 AM belongs to the evening before.
    expect(nightOf(new Date('2026-12-23T03:30:00Z'), '02:00')).toBeNull(); // 22:30
    expect(nightOf(new Date('2026-12-23T06:59:00Z'), '02:00')).toBeNull(); // 01:59
    expect(nightOf(new Date('2026-12-23T07:00:00Z'), '02:00')).toBe('2026-12-22'); // 02:00
    expect(nightOf(new Date('2026-12-23T12:59:00Z'), '02:00')).toBe('2026-12-22'); // 07:59
    expect(nightOf(new Date('2026-12-23T13:00:00Z'), '02:00')).toBeNull(); // 08:00
    // An update begun at 22:05 under the old start still counts for the night after a move.
    expect(nightKey(new Date('2026-12-23T03:05:00Z'))).toBe('2026-12-22');
    expect(nightKey(new Date('2026-12-23T07:05:00Z'))).toBe('2026-12-22');
    expect(countsForNight(new Date('2026-12-23T03:05:00Z'), '2026-12-22')).toBe(true); // 22:05
    expect(countsForNight(new Date('2026-12-23T07:05:00Z'), '2026-12-22')).toBe(true); // 02:05
    // An update run by hand at 13:00 or 17:00 is not the night's (it reads through the day before).
    expect(countsForNight(new Date('2026-12-22T18:00:00Z'), '2026-12-22')).toBe(false); // 13:00
    expect(countsForNight(new Date('2026-12-22T22:00:00Z'), '2026-12-22')).toBe(false); // 17:00
    expect(countsForNight(new Date('2026-12-23T01:00:00Z'), '2026-12-22')).toBe(true); // 20:00
  });
});

describe('compare', () => {
  const stored = [
    {
      day: '2024-06-07',
      t: '2024-06-07T04:00:00Z',
      o: '1203.33',
      h: '1216.92',
      l: '1180.22',
      c: '1208.88',
      v: '41238580',
      n: '1',
      vw: '1201.01',
    },
    {
      day: '2024-06-10',
      t: '2024-06-10T04:00:00Z',
      o: '120.37',
      h: '123.1',
      l: '117.01',
      c: '121.79',
      v: '314162700',
      n: '2',
      vw: '120.5',
    },
  ];
  const rows = computeFactors(
    stored.map((b) => ({ day: b.day, c: b.c })),
    [
      {
        id: 's',
        kind: 'forward_split',
        exDate: '2024-06-10',
        oldRate: '1',
        newRate: '10',
        cashRate: null,
      },
    ],
    '2026-12-24',
  );
  const events = rows.map((r) => ({ ...r }));
  it('finds the rounding that reproduces the vendor', () => {
    const vendorBars = [
      {
        t: '2024-06-07T04:00:00Z',
        o: 120.333,
        h: 121.692,
        l: 118.022,
        c: 120.888,
        v: 412385800,
        n: 1,
        vw: 120.101,
      },
      {
        t: '2024-06-10T04:00:00Z',
        o: 120.37,
        h: 123.1,
        l: 117.01,
        c: 121.79,
        v: 314162700,
        n: 2,
        vw: 120.5,
      },
    ];
    const s = studyRounding('NVDA', 'split', vendorBars, stored, events, '2026-12-24');
    expect(s.compared).toBe(2);
    expect(s.exact['3 decimals half-up, whole volume']).toBe(2);
    expect(s.exact['2 decimals half-up, whole volume']).toBe(1);
    expect(s.maxAbsDiff).toBeLessThan(1e-9);
  });
  it('compares series bar by bar and by data version', () => {
    const b = (c: number) => ({
      start: 's',
      end: 'e',
      open: new Decimal(c),
      high: new Decimal(c),
      low: new Decimal(c),
      close: new Decimal(c),
      volume: new Decimal(1),
    });
    const a = { bars: [b(1)], dataVersion: 'v1', warnings: [] };
    expect(compareSeries('X', 'none', a, a)).toMatchObject({ differing: 0, sameVersion: true });
    expect(compareSeries('X', 'none', a, { ...a, bars: [b(2)], dataVersion: 'v2' })).toMatchObject({
      differing: 1,
      sameVersion: false,
      samples: ['open', 'high', 'low', 'close'].map((field) => ({
        start: 's',
        field,
        vendor: '1',
        store: '2',
      })),
    });
  });
});

describe('insertParts (N872)', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => i);
  it('keeps every row once and in order', () => {
    for (const n of [0, 1, 3, 1_999, 2_000, 2_001, 4_719])
      expect(insertParts(rows(n), 2_000).flat()).toEqual(rows(n));
  });
  it('uses few sizes whatever the number of rows, so few statements are prepared', () => {
    const sizes = new Set<number>();
    for (let n = 1; n <= 4_000; n += 1)
      for (const part of insertParts(rows(n), 2_000)) sizes.add(part.length);
    // 1, 2, 4 ... 1,024, and the full 2,000.
    expect(sizes.size).toBe(12);
    expect(Math.max(...sizes)).toBe(2_000);
  });
});

describe('settled night file (N949)', () => {
  it('reads back the night written, and null without a file', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = join(await mkdtemp(join(tmpdir(), 'night-')), 'logs');
    expect(await settledNight(dir)).toBeNull();
    await markNightSettled(dir, '2026-12-30');
    expect(await settledNight(dir)).toBe('2026-12-30');
    await markNightSettled(dir, '2026-12-31');
    expect(await settledNight(dir)).toBe('2026-12-31');
  });
});
