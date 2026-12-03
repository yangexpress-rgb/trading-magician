import { expect, type Locator, type Page } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * The Sentiment tab's mood chart (brief v0.2, N505): SPY and QQQ as % change
 * from the first day both share, F&G as a stepped line and zones on a fixed
 * axis, the VIX in a bottom band with its 20 and 30 lines, legend toggles
 * remembered per browser, and a readout the crosshair moves by mouse or touch.
 * The price feed is replaced here with known closes, so every number on the
 * chart can be checked by hand; F&G comes from the worker's CNN stand-in.
 */

const DAY = 86_400_000;
const nyDate = (t: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(t));

/** Weekdays up to yesterday in New York, oldest first (holidays drop out in the chart). */
function weekdays(count: number): string[] {
  const out: string[] = [];
  const today = nyDate(Date.now());
  for (let t = Date.parse(`${today}T15:00:00Z`) - DAY; out.length < count; t -= DAY) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) out.unshift(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const DATES = weekdays(420);
/** The first three weekdays of the 3M window have no QQQ close, so 0% falls later. */
const lastDate = DATES.at(-1) as string;
const threeMonthsFrom = new Date(Date.parse(`${lastDate}T12:00:00Z`) - 92 * DAY)
  .toISOString()
  .slice(0, 10);
const QQQ_MISSING = new Set(DATES.filter((d) => d >= threeMonthsFrom).slice(0, 3));
/** A VIX spike to 45 about 200 trading days back: inside 1Y, outside 3M. */
const SPIKE = DATES[DATES.length - 200] as string;

const SERIES = {
  SPY: (i: number) => 500 * (1 + 0.0006 * i) + 6 * Math.sin(i / 9),
  QQQ: (i: number) => 400 * (1 + 0.0009 * i) + 9 * Math.sin(i / 7),
  VIX: (i: number, d: string) => (d === SPIKE ? 45 : 15 + 4 * Math.sin(i / 5)),
};
const ADJ = (symbol: 'SPY' | 'QQQ') =>
  new Map(DATES.map((d, i) => [d, Math.round(SERIES[symbol](i) * 100) / 100]));
const SPY_ADJ = ADJ('SPY');
const QQQ_ADJ = ADJ('QQQ');

const IDS = {
  SPY: '00000000-0000-4000-8000-00000000a5b1',
  QQQ: '00000000-0000-4000-8000-00000000a0a1',
  VIX: '00000000-0000-4000-8000-00000000a1c1',
} as const;
const SYMBOL_OF = Object.fromEntries(Object.entries(IDS).map(([s, id]) => [id, s])) as Record<
  string,
  keyof typeof IDS
>;

function bars(symbol: keyof typeof IDS, adjusted: boolean) {
  return DATES.flatMap((d, i) => {
    if (symbol === 'QQQ' && QQQ_MISSING.has(d)) return [];
    const base =
      symbol === 'VIX'
        ? SERIES.VIX(i, d)
        : ((symbol === 'SPY' ? SPY_ADJ : QQQ_ADJ).get(d) as number) * (adjusted ? 1 : 1.012);
    const c = Math.round(base * 100) / 100;
    return [[Date.parse(`${d}T14:30:00Z`), c, c, c, c, 1000]];
  });
}

/** Instrument lookups and price charts answered at once with the closes above. */
async function stubPrices(page: Page) {
  await page.route('**/api/v1/instrument-lookups', async (route) => {
    const { symbol } = route.request().postDataJSON() as { symbol: keyof typeof IDS };
    await route.fulfill({
      status: 202,
      json: {
        id: `lookup-${symbol}`,
        symbol,
        status: 'found',
        message: null,
        candidates: [],
        createdAt: new Date().toISOString(),
        instrument: {
          id: IDS[symbol],
          symbol,
          displayName: symbol,
          assetClass: symbol === 'VIX' ? 'index' : 'etf',
          venue: symbol === 'VIX' ? 'CBOE' : 'ARCA',
          kind: symbol === 'VIX' ? 'indicator_only' : 'tradable',
        },
      },
    });
  });
  await page.route('**/api/v1/research/price-charts', async (route) => {
    const body = route.request().postDataJSON() as {
      instrumentId: string;
      adjustment?: string;
      range: string;
      interval: string;
    };
    const symbol = SYMBOL_OF[body.instrumentId] as keyof typeof IDS;
    const adjustment = body.adjustment ?? 'split_only';
    await route.fulfill({
      status: 202,
      json: {
        id: `chart-${symbol}-${adjustment}`,
        instrument: {
          id: body.instrumentId,
          symbol,
          displayName: symbol,
          assetClass: symbol === 'VIX' ? 'index' : 'etf',
          venue: 'TEST',
          kind: 'tradable',
        },
        interval: body.interval,
        range: body.range,
        adjustment,
        from: DATES[0],
        to: lastDate,
        status: 'ready',
        message: null,
        source: 'Test feed',
        warnings: [],
        bars: bars(symbol, adjustment === 'split_and_dividend'),
        createdAt: new Date().toISOString(),
      },
    });
  });
}

/** Opens the Sentiment tab once the worker's CNN stand-in has stored F&G. */
async function openSentiment(page: Page) {
  await stubPrices(page);
  await expect(async () => {
    await page.goto('/research/sentiment');
    await expect(page.getByTestId('mood-chart')).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
}

/** Moves the crosshair to day `i` of the chart (the chart's own geometry: 960 wide, 52/40 margins). */
async function hoverDay(chart: Locator, i: number) {
  // The mouse moves in viewport coordinates: keep the chart on screen below the strip.
  await chart.evaluate((el) => {
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom > window.innerHeight) el.scrollIntoView({ block: 'center' });
  });
  const n = Number(await chart.getAttribute('data-days'));
  const box = (await chart.boundingBox()) as {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  const vx = 52 + (i + 0.5) * ((960 - 52 - 40) / n);
  await chart.page().mouse.move(box.x + (vx / 960) * box.width, box.y + box.height * 0.3);
}

const pctOf = async (readout: Locator, label: string) => {
  const text =
    (await readout
      .getByText(new RegExp(`^${label}`))
      .locator('..')
      .textContent()) ?? '';
  const m = /\(([+−]?[\d.]+)%\)/.exec(text);
  return m ? Number((m[1] as string).replace('−', '-')) : null;
};

test('draws the four series and rebases from the first shared day (checks 1, 2)', async ({
  page,
}) => {
  await signUpAndVerify(page, uniqueEmail('mood-rebase'));
  await openSentiment(page);
  const chart = page.getByTestId('mood-chart');
  const readout = page.getByTestId('mood-readout');
  await expect(page.getByTestId('mood-as-of')).toContainText(/Prices to \w{3} \d+, \d{4} close/);
  await expect(chart).toHaveAttribute('data-range', '1y');

  // At 3M the first days have no QQQ: 0% is on the first day both lines share.
  await page.getByRole('group', { name: 'Range' }).getByRole('button', { name: '3M' }).click();
  await expect(chart).toHaveAttribute('data-range', '3m');
  let base: string | null = null;
  for (let i = 0; i < 6 && !base; i++) {
    await hoverDay(chart, i);
    const date = (await readout.getAttribute('data-date')) as string;
    if (QQQ_MISSING.has(date)) {
      expect(await pctOf(readout, 'SPY')).toBeNull();
      continue;
    }
    expect(await pctOf(readout, 'SPY')).toBe(0);
    expect(await pctOf(readout, 'QQQ')).toBe(0);
    base = date;
  }
  expect(base).not.toBeNull();

  // A mid-window % equals the hand-computed change from that day's adjusted close.
  const n = Number(await chart.getAttribute('data-days'));
  await hoverDay(chart, Math.floor(n / 2));
  const mid = (await readout.getAttribute('data-date')) as string;
  const want = (s: Map<string, number>) =>
    ((s.get(mid) as number) / (s.get(base as string) as number) - 1) * 100;
  expect(Math.abs(((await pctOf(readout, 'SPY')) as number) - want(SPY_ADJ))).toBeLessThan(0.01);
  expect(Math.abs(((await pctOf(readout, 'QQQ')) as number) - want(QQQ_ADJ))).toBeLessThan(0.01);
  // The readout's levels are the unadjusted closes.
  await expect(readout).toContainText(
    ((SPY_ADJ.get(mid) as number) * 1.012).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','),
  );
  // F&G and VIX are there too.
  await expect(readout).toContainText(/VIX\s*1\d\.\d\d/);
  await expect(readout).toContainText(/F&G\s*\d+ (Extreme fear|Fear|Neutral|Greed|Extreme greed)/);
});

test('keeps the F&G axis fixed and the VIX band at least 10 to 40 (checks 3, 4)', async ({
  page,
}) => {
  await signUpAndVerify(page, uniqueEmail('mood-scales'));
  await openSentiment(page);
  const chart = page.getByTestId('mood-chart');
  const range = page.getByRole('group', { name: 'Range' });
  const y = (sel: string) => chart.locator(sel).first().getAttribute('y1');

  await range.getByRole('button', { name: '3M' }).click();
  await expect(chart).toHaveAttribute('data-range', '3m');
  const grid3m = await y('[data-fng-grid="50"]');
  // Calm window (VIX under 30): the band spans 10 to 40.
  expect(Number(await y('[data-vix-line="30"] line'))).toBeCloseTo(374 - (20 / 30) * 72.4, 1);
  expect(Number(await y('[data-vix-line="20"] line'))).toBeCloseTo(374 - (10 / 30) * 72.4, 1);

  await range.getByRole('button', { name: '1Y' }).click();
  await expect(chart).toHaveAttribute('data-range', '1y');
  expect(await y('[data-fng-grid="50"]')).toBe(grid3m);
  // Stressed window (a 45 inside it): the band widens to 10 to 45, both lines still there.
  expect(Number(await y('[data-vix-line="30"] line'))).toBeCloseTo(374 - (20 / 35) * 72.4, 1);
  expect(Number(await y('[data-vix-line="20"] line'))).toBeCloseTo(374 - (10 / 35) * 72.4, 1);

  await range.getByRole('button', { name: '5Y' }).click();
  await expect(chart).toHaveAttribute('data-range', '5y');
  expect(await y('[data-fng-grid="50"]')).toBe(grid3m);
});

test('hides series from the legend and remembers it in this browser (check 6)', async ({
  page,
}) => {
  await signUpAndVerify(page, uniqueEmail('mood-toggles'));
  await openSentiment(page);
  const chart = page.getByTestId('mood-chart');
  const legend = page.getByRole('group', { name: 'Show on chart' });
  await expect(chart.locator('[data-zone]').first()).toBeAttached();
  await legend.getByRole('button', { name: 'QQQ' }).click();
  await legend.getByRole('button', { name: 'F&G shading' }).click();
  await expect(legend.getByRole('button', { name: 'QQQ' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(chart.locator('[data-zone]')).toHaveCount(0);
  await expect(chart.getByTestId('fng-line')).toBeVisible();

  await page.reload();
  await expect(page.getByTestId('mood-chart')).toBeVisible();
  await expect(legend.getByRole('button', { name: 'F&G shading' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.getByTestId('mood-chart').locator('[data-zone]')).toHaveCount(0);
});

test('scrubs by touch at phone width, the readout wrapping (check 6)', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  await signUpAndVerify(page, uniqueEmail('mood-touch'));
  await openSentiment(page);
  const chart = page.getByTestId('mood-chart');
  const readout = page.getByTestId('mood-readout');
  const last = await readout.getAttribute('data-date');
  // Taps land in viewport coordinates, so bring the chart to the middle of the
  // screen first: near the top, the phone's sticky bar would take the tap.
  await chart.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect.poll(async () => (await chart.boundingBox())?.y ?? -1).toBeGreaterThan(80);
  const box = (await chart.boundingBox()) as {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  await page.touchscreen.tap(box.x + box.width * 0.3, box.y + box.height * 0.4);
  await expect(readout).not.toHaveAttribute('data-date', last as string);
  // The chips wrap onto more than one line instead of overflowing.
  const r = (await readout.boundingBox()) as { width: number; height: number };
  expect(r.width).toBeLessThanOrEqual(390);
  expect(r.height).toBeGreaterThan(30);
  await page.screenshot({ path: 'test-results/mood-chart-phone.png', fullPage: false });
  await context.close();
});

test('shows the indices strip with a time or date on every figure (N524)', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('index-strip'));
  const strip = page.getByTestId('indices-strip');
  // The worker's first pass stores the figures from its Cboe stand-in.
  await expect(async () => {
    await page.goto('/research/sentiment');
    await expect(strip.locator('tr[data-symbol="SPX"] td').nth(1)).not.toHaveText('—', {
      timeout: 3_000,
    });
  }).toPass({ timeout: 60_000 });
  for (const symbol of ['SPX', 'NDX', 'VIX']) {
    const row = strip.locator(`tr[data-symbol="${symbol}"]`);
    await expect(row.getByTestId('strip-as-of')).toHaveText(
      /^(15-min delayed · \d{1,2}:\d{2}\s?[AP]M|Close · \w{3}, \w{3} \d{1,2}|Quotes unavailable — last close shown · .+)$/,
    );
    // The 52-week range as a bar with the last value marked (N549).
    await expect(row.getByTestId('range-52')).toHaveAttribute('data-at', /^[01]\.\d{3}$/);
  }
  // F&G under the VIX, from the stored daily scores (N552).
  await expect(strip.locator('tbody tr')).toHaveCount(4);
  await expect(strip.locator('tbody tr').nth(3)).toHaveAttribute('data-symbol', 'F&G');
  const fng = strip.locator('tr[data-symbol="F&G"]');
  await expect(fng.getByTestId('strip-as-of')).toHaveText(/^Close · \w{3}, \w{3} \d{1,2}$/);
  await expect(fng.getByTestId('range-52')).toHaveAttribute('data-at', /^[01]\.\d{3}$/);
  await expect(fng).toContainText('one score a day');
  await expect(strip.locator('thead')).not.toContainText('Volume');
});
