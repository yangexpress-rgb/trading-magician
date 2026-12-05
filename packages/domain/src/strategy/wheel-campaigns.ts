import Decimal from 'decimal.js';
import type { AssetTrade, WheelSaleRecord } from './wheel-sales';

/**
 * A Wheel's campaigns (cycle-records brief v0.2 §4.4): the run of sales from
 * one put sale until the share count is back to zero — a call-away, an Asset
 * Sell, or a put that expires or is bought back with no shares held. A run
 * keeps one cycle (ADR 0127); this splits its sales, and the attribution's
 * sum (N408), into campaigns, oldest first. Every sale and share trade lands
 * in exactly one campaign, or in the run's unsegmented remainder, so the
 * campaign totals and the remainder always add up to the run's total.
 *
 * Each unit of a process is its own stream of campaigns. With one unit every
 * sale is unit 1. With several, a sale needs its stored unit (`wheel_sale.unit`,
 * kept since §4.4): older rows, orders shared by several units and the share
 * trades (which carry no unit) stay in the remainder, labelled as such.
 */

export interface CampaignSale extends Pick<
  WheelSaleRecord,
  'side' | 'right' | 'contracts' | 'premium' | 'closeCost' | 'sharePl' | 'openedAt' | 'closedAt'
> {
  id: string;
  status: WheelSaleRecord['status'];
  /** The unit it opened for; null when not recorded. */
  unit: number | null;
}

export type CampaignAsset = Pick<AssetTrade, 'intentId' | 'side' | 'shares' | 'fee' | 'at' | 'pl'>;

export interface CampaignTotals {
  /** Premium taken in on sold contracts, net of fees. */
  creditsKept: string;
  /** Paid to buy sold contracts back: a cost, so 0 or more. */
  buyBacks: string;
  /** Realised on call-aways. */
  shareLeg: string;
  /** Bought contracts: what they brought in less what they cost. */
  longLegs: string;
  /** Asset blocks' share trades, net of fees. */
  assetTrades: string;
  /** creditsKept − buyBacks + shareLeg + longLegs + assetTrades. */
  total: string;
}

export type CampaignEnd =
  'called_away' | 'shares_sold' | 'put_expired' | 'put_bought_back' | 'closed';

export interface WheelCampaign extends CampaignTotals {
  /** 1, 2, … within its unit, oldest first. */
  seq: number;
  unit: number;
  openedAt: string;
  /** When the share count came back to zero with nothing open; null while running. */
  closedAt: string | null;
  endedBy: CampaignEnd | null;
  saleIds: string[];
  assetTradeIds: string[];
}

export interface WheelCampaigns {
  campaigns: WheelCampaign[];
  /** Sales and share trades no campaign could take (see above); null when there are none. */
  unsegmented: (CampaignTotals & { saleIds: string[]; assetTradeIds: string[] }) | null;
}

const ZERO = new Decimal(0);
const cents = (d: Decimal) => d.toFixed(2);

/** What a share trade put into the result: its realised P/L, or a buy's fee. */
const assetResult = (t: CampaignAsset) =>
  t.pl !== null ? new Decimal(t.pl) : t.side === 'buy' ? new Decimal(t.fee).neg() : ZERO;

function totalsOf(
  sales: readonly CampaignSale[],
  assets: readonly CampaignAsset[],
): CampaignTotals {
  let credits = ZERO;
  let buyBacks = ZERO;
  let share = ZERO;
  let long = ZERO;
  for (const s of sales) {
    if (s.side === 'long') {
      long = long.plus(s.premium).minus(s.closeCost);
      continue;
    }
    credits = credits.plus(s.premium);
    buyBacks = buyBacks.plus(s.closeCost);
    if (s.sharePl) share = share.plus(s.sharePl);
  }
  const asset = assets.reduce((sum, t) => sum.plus(assetResult(t)), ZERO);
  return {
    creditsKept: cents(credits),
    buyBacks: cents(buyBacks),
    shareLeg: cents(share),
    longLegs: cents(long),
    assetTrades: cents(asset),
    total: cents(credits.minus(buyBacks).plus(share).plus(long).plus(asset)),
  };
}

type Event =
  | { at: number; order: number; kind: 'open'; sale: CampaignSale }
  | { at: number; order: number; kind: 'close'; sale: CampaignSale }
  | { at: number; order: number; kind: 'asset'; trade: CampaignAsset };

/** One unit's stream of sales (and, with one unit, share trades) into campaigns. */
function stream(
  unit: number,
  sales: readonly CampaignSale[],
  assets: readonly CampaignAsset[],
): WheelCampaign[] {
  // At one instant: closes first, then share trades, then new sales (a roll ends one, starts the next).
  const events: Event[] = [
    ...sales.map((sale) => ({
      at: Date.parse(sale.openedAt),
      order: 2,
      kind: 'open' as const,
      sale,
    })),
    ...sales.flatMap((sale) =>
      sale.closedAt && sale.status !== 'open'
        ? [{ at: Date.parse(sale.closedAt), order: 0, kind: 'close' as const, sale }]
        : [],
    ),
    ...assets.map((trade) => ({
      at: Date.parse(trade.at),
      order: 1,
      kind: 'asset' as const,
      trade,
    })),
  ].sort((a, b) => a.at - b.at || a.order - b.order);

  const out: {
    c: WheelCampaign;
    sales: CampaignSale[];
    assets: CampaignAsset[];
    open: Set<string>;
  }[] = [];
  let cur: (typeof out)[number] | undefined;
  let shares = ZERO;
  const start = (at: number) => {
    cur = {
      c: {
        seq: out.length + 1,
        unit,
        openedAt: new Date(at).toISOString(),
        closedAt: null,
        endedBy: null,
        saleIds: [],
        assetTradeIds: [],
        ...totalsOf([], []),
      },
      sales: [],
      assets: [],
      open: new Set(),
    };
    out.push(cur);
    return cur;
  };
  for (const e of events) {
    let end: CampaignEnd | null = null;
    if (e.kind === 'open') {
      const c = cur ?? start(e.at);
      c.sales.push(e.sale);
      c.c.saleIds.push(e.sale.id);
      c.open.add(e.sale.id);
      continue;
    }
    if (e.kind === 'asset') {
      const c = cur ?? start(e.at);
      c.assets.push(e.trade);
      c.c.assetTradeIds.push(e.trade.intentId);
      const q = new Decimal(e.trade.shares);
      shares = e.trade.side === 'buy' ? shares.plus(q) : shares.minus(q);
      if (e.trade.side === 'sell') end = 'shares_sold';
    } else {
      const s = e.sale;
      const c = out.find((x) => x.open.has(s.id));
      if (!c) continue;
      c.open.delete(s.id);
      const q = new Decimal(s.contracts).times(100);
      if (s.status === 'assigned') shares = shares.plus(q);
      if (s.status === 'called_away') shares = shares.minus(q);
      end =
        s.status === 'called_away'
          ? 'called_away'
          : s.side === 'short' && s.right === 'put' && s.status === 'expired'
            ? 'put_expired'
            : s.side === 'short' && s.right === 'put' && s.status === 'bought_back'
              ? 'put_bought_back'
              : 'closed';
    }
    if (cur && shares.lte(0) && cur.open.size === 0) {
      cur.c.closedAt = new Date(e.at).toISOString();
      cur.c.endedBy = end;
      shares = ZERO;
      cur = undefined;
    }
  }
  return out.map((x) => ({ ...x.c, ...totalsOf(x.sales, x.assets) }));
}

/**
 * The run's campaigns, oldest first, per unit. `units` is the process's unit
 * count (1 for a Wheel run on one unit).
 */
export function wheelCampaigns(
  sales: readonly CampaignSale[],
  assets: readonly CampaignAsset[],
  units: number,
): WheelCampaigns {
  if (units <= 1) return { campaigns: stream(1, sales, assets), unsegmented: null };
  const campaigns: WheelCampaign[] = [];
  for (let u = 1; u <= units; u++) {
    const own = sales.filter((s) => s.unit === u);
    if (own.length > 0) campaigns.push(...stream(u, own, []));
  }
  const restSales = sales.filter((s) => s.unit === null || s.unit < 1 || s.unit > units);
  const rest =
    restSales.length > 0 || assets.length > 0
      ? {
          ...totalsOf(restSales, assets),
          saleIds: restSales.map((s) => s.id),
          assetTradeIds: assets.map((t) => t.intentId),
        }
      : null;
  campaigns.sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.unit - b.unit);
  return { campaigns, unsegmented: rest };
}
