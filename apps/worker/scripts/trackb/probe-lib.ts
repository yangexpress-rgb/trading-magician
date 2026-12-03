/** Helpers for the Track B Step 0 probe (brief v0.2 §2). Pure, so they are tested. */

export interface RawTrade {
  t: string;
  x: string;
  p: number;
  s: number;
  c?: string[] | null;
  i?: number;
  z?: string;
  /** Alpaca's cancel/correct flag: canceled, incorrect or corrected. */
  u?: string;
}

export interface RawQuote {
  t: string;
  ax: string;
  ap: number;
  as: number;
  bx: string;
  bp: number;
  bs: number;
  c?: string[] | null;
  z: string;
}

/** An RFC 3339 UTC timestamp with up to 9 fractional digits, as nanoseconds since the epoch. */
export function parseNs(t: string): bigint {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(t);
  if (!m) throw new Error(`Unreadable timestamp ${t}`);
  const ms = Date.parse(`${m[1]}Z`);
  const frac = (m[2] ?? '').padEnd(9, '0');
  return BigInt(ms) * 1_000_000n + BigInt(frac);
}

/** New York's offset from UTC on that day, in minutes (−300 in winter, −240 in summer). */
export function nyOffsetMinutes(day: string): number {
  const noon = new Date(`${day}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(noon);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  return (hour - 12) * 60;
}

/** The New York calendar day as a UTC [start, end) window, the span a daily bar covers. */
export function dayWindowUtc(day: string): { start: string; end: string } {
  const off = nyOffsetMinutes(day);
  const startMs = Date.parse(`${day}T00:00:00Z`) - off * 60_000;
  return {
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + 24 * 3600_000).toISOString(),
  };
}

/** What a sample of sizes looks like: enough to tell shares from round lots. */
export function summariseSizes(xs: number[]) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  const share = (f: (x: number) => boolean) =>
    Math.round((xs.filter(f).length / xs.length) * 1e4) / 100;
  return {
    n: xs.length,
    min: s[0],
    p10: q(0.1),
    p50: q(0.5),
    p90: q(0.9),
    max: s[s.length - 1],
    pctMultipleOf100: share((x) => x % 100 === 0),
    pctMultipleOf40: share((x) => x % 40 === 0),
    pctUnder40: share((x) => x < 40),
    pctUnder100: share((x) => x < 100),
    top: [...counts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([v, n]) => [v, n]),
  };
}
