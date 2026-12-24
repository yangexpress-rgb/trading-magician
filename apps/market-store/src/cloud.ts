import { z } from 'zod';

/**
 * A read-only slice of the companion's cloud client (copied from
 * apps/companion/src/api.ts, which this app does not import so the
 * companion's code stays untouched): the instruments and the point-in-time
 * group membership, with the companion's pairing token. The store never says
 * hello as the companion and pushes nothing yet; `CoverageSink` is where a
 * coverage push will go once the cloud accepts one.
 */

export const Instrument = z.object({
  id: z.string(),
  symbol: z.string(),
  assetClass: z.string(),
  kind: z.string(),
  displayName: z.string(),
  venue: z.string(),
  currency: z.string(),
});
export type Instrument = z.infer<typeof Instrument>;

export const MembershipPeriod = z.object({
  groupId: z.string(),
  symbol: z.string(),
  instrumentId: z.string().nullable(),
  fromDate: z.string(),
  toDate: z.string().nullable(),
});
export type MembershipPeriod = z.infer<typeof MembershipPeriod>;

const InstrumentsReply = z.object({
  instruments: z.array(Instrument),
  next: z.string().nullable(),
});
const MembershipReply = z.object({ periods: z.array(MembershipPeriod) });

export class CloudError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CloudError';
  }
}

export interface UniverseSource {
  allInstruments(): Promise<Instrument[]>;
  membership(): Promise<MembershipPeriod[]>;
}

export class CloudClient implements UniverseSource {
  private readonly base: string;

  constructor(
    apiBase: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.base = `${apiBase.replace(/\/+$/, '')}/api/companion/v1`;
  }

  toJSON() {
    return { base: this.base };
  }

  async allInstruments(): Promise<Instrument[]> {
    const out: Instrument[] = [];
    let after: string | undefined;
    for (let page = 0; page < 1_000; page++) {
      const q = after ? `?after=${encodeURIComponent(after)}` : '';
      const r = await this.get(`/instruments${q}`, InstrumentsReply);
      out.push(...r.instruments);
      if (!r.next) break;
      after = r.next;
    }
    return out;
  }

  async membership(): Promise<MembershipPeriod[]> {
    return (await this.get('/membership', MembershipReply)).periods;
  }

  private async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}${path}`, {
        headers: { authorization: `Bearer ${this.token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new CloudError(0, 'Could not reach Trading Magician');
    }
    if (!response.ok) {
      throw new CloudError(response.status, `Trading Magician answered ${response.status}`);
    }
    const ok = schema.safeParse(await response.json().catch(() => null));
    if (!ok.success) throw new CloudError(response.status, `Unexpected reply from ${path}`);
    return ok.data;
  }
}

/** The coverage summary the app's coverage page will show (pushed by a later change). */
export interface CoverageSummary {
  storeVersion: number | null;
  dataThrough: string | null;
  schemaVersion: number;
  instruments: number;
  withBars: number;
  misses: { symbol: string; reason: string }[];
  withGaps: number;
  rows: number;
  firstDay: string | null;
  lastDay: string | null;
  readjustmentsLast7Days: number;
  checkedAt: string;
}

/** Where a coverage summary goes. The cloud end does not exist yet. */
export interface CoverageSink {
  publish(summary: CoverageSummary): Promise<void>;
}

/**
 * The mirror of Core's non-bar inputs (earnings, filings, option signals,
 * rates, short interest, group membership) through the companion's outbound
 * fetch is built by another change; it plugs in here.
 */
export interface NonBarMirror {
  readonly kinds: readonly string[];
  syncNightly(storeVersion: number): Promise<{ kind: string; rows: number }[]>;
}
