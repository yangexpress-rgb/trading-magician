import type { AlpacaClient } from './client';

/**
 * Alpaca's corporate actions beyond cash dividends (N662, ADR 0181): splits,
 * spin-offs, mergers, redemptions, name changes and delistings for the
 * symbols the app's members hold. Cash dividends stay with the options path
 * (`cashDividends`, Phase O2), and stock dividends and rights are left out.
 */

export type CorporateActionKind =
  | 'forward_split'
  | 'reverse_split'
  | 'unit_split'
  | 'spin_off'
  | 'cash_merger'
  | 'stock_merger'
  | 'stock_and_cash_merger'
  | 'redemption'
  | 'name_change'
  | 'worthless_removal';

export const CORPORATE_ACTION_KINDS: readonly CorporateActionKind[] = [
  'forward_split',
  'reverse_split',
  'unit_split',
  'spin_off',
  'cash_merger',
  'stock_merger',
  'stock_and_cash_merger',
  'redemption',
  'name_change',
  'worthless_removal',
];

export interface CorporateAction {
  /** Alpaca's id for the action. */
  id: string;
  kind: CorporateActionKind;
  /** The symbol a holder of it is affected through (the old one, the acquiree, the source). */
  symbol: string;
  /** The other symbol involved: the new one, the acquirer, the spun-off company. */
  otherSymbol: string | null;
  /** When Alpaca processes it, YYYY-MM-DD. */
  processDate: string | null;
  /** Ex-date or effective date, when Alpaca gives one. */
  effectiveDate: string | null;
  oldRate: number | null;
  newRate: number | null;
  /** Cash per share (cash mergers, redemptions). */
  cashRate: number | null;
}

type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/** Alpaca's group name for each kind in the answer (plural). */
const GROUPS: Record<CorporateActionKind, string> = {
  forward_split: 'forward_splits',
  reverse_split: 'reverse_splits',
  unit_split: 'unit_splits',
  spin_off: 'spin_offs',
  cash_merger: 'cash_mergers',
  stock_merger: 'stock_mergers',
  stock_and_cash_merger: 'stock_and_cash_mergers',
  redemption: 'redemptions',
  name_change: 'name_changes',
  worthless_removal: 'worthless_removals',
};

function toAction(kind: CorporateActionKind, r: Raw): CorporateAction | undefined {
  const id = str(r.id);
  if (!id) return undefined;
  const base = {
    id,
    kind,
    processDate: str(r.process_date),
    effectiveDate: str(r.ex_date) ?? str(r.effective_date),
    oldRate: null as number | null,
    newRate: null as number | null,
    cashRate: null as number | null,
  };
  switch (kind) {
    case 'forward_split':
    case 'reverse_split': {
      const symbol = str(r.symbol);
      return symbol
        ? { ...base, symbol, otherSymbol: null, oldRate: num(r.old_rate), newRate: num(r.new_rate) }
        : undefined;
    }
    case 'unit_split':
    case 'name_change': {
      const symbol = str(r.old_symbol);
      return symbol
        ? {
            ...base,
            symbol,
            otherSymbol: str(r.new_symbol),
            oldRate: num(r.old_rate),
            newRate: num(r.new_rate),
          }
        : undefined;
    }
    case 'spin_off': {
      const symbol = str(r.source_symbol);
      return symbol
        ? {
            ...base,
            symbol,
            otherSymbol: str(r.new_symbol),
            oldRate: num(r.source_rate),
            newRate: num(r.new_rate),
          }
        : undefined;
    }
    case 'cash_merger':
    case 'stock_merger':
    case 'stock_and_cash_merger': {
      const symbol = str(r.acquiree_symbol);
      return symbol
        ? {
            ...base,
            symbol,
            otherSymbol: str(r.acquirer_symbol),
            oldRate: num(r.acquiree_rate),
            newRate: num(r.acquirer_rate),
            cashRate: num(r.cash_rate) ?? (kind === 'cash_merger' ? num(r.rate) : null),
          }
        : undefined;
    }
    case 'redemption':
    case 'worthless_removal': {
      const symbol = str(r.symbol);
      return symbol ? { ...base, symbol, otherSymbol: null, cashRate: num(r.rate) } : undefined;
    }
  }
}

/** Symbols in one corporate-actions request. */
export const CORPORATE_ACTION_BATCH = 50;

/**
 * The listed kinds of corporate actions for these symbols between two dates
 * (YYYY-MM-DD, at most 90 days apart, as Alpaca allows), every page.
 */
export async function fetchCorporateActions(
  client: Pick<AlpacaClient, 'data'>,
  symbols: readonly string[],
  start: string,
  end: string,
): Promise<CorporateAction[]> {
  const out = new Map<string, CorporateAction>();
  const wanted = [...new Set(symbols)];
  for (let at = 0; at < wanted.length; at += CORPORATE_ACTION_BATCH) {
    const batch = wanted.slice(at, at + CORPORATE_ACTION_BATCH);
    let pageToken: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await client.data<{
        corporate_actions?: Record<string, unknown> | null;
        next_page_token?: string | null;
      }>('/v1/corporate-actions', {
        symbols: batch.join(','),
        types: CORPORATE_ACTION_KINDS.join(','),
        start,
        end,
        limit: 1000,
        page_token: pageToken,
      });
      for (const kind of CORPORATE_ACTION_KINDS) {
        const list = r.corporate_actions?.[GROUPS[kind]];
        if (!Array.isArray(list)) continue;
        for (const raw of list) {
          if (!raw || typeof raw !== 'object') continue;
          const a = toAction(kind, raw as Raw);
          if (a) out.set(a.id, a);
        }
      }
      if (!r.next_page_token) break;
      pageToken = r.next_page_token;
    }
  }
  return [...out.values()];
}

const rate = (n: number | null) =>
  n === null ? '?' : Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, '');

/** The action in a few words, for a notification title: "NVDA 10-for-1 split". */
export function describeCorporateAction(a: CorporateAction): string {
  switch (a.kind) {
    case 'forward_split':
    case 'reverse_split':
      return `${a.symbol} ${rate(a.newRate)}-for-${rate(a.oldRate)} ${a.kind === 'reverse_split' ? 'reverse split' : 'split'}`;
    case 'unit_split':
      return `${a.symbol} unit split${a.otherSymbol ? ` into ${a.otherSymbol}` : ''}`;
    case 'spin_off':
      return `${a.symbol} spin-off${a.otherSymbol ? ` of ${a.otherSymbol}` : ''}`;
    case 'cash_merger':
      return `${a.symbol} acquired for cash${a.otherSymbol ? ` by ${a.otherSymbol}` : ''}${a.cashRate !== null ? ` ($${rate(a.cashRate)} a share)` : ''}`;
    case 'stock_merger':
    case 'stock_and_cash_merger':
      return `${a.symbol} merging into ${a.otherSymbol ?? 'another company'}`;
    case 'redemption':
      return `${a.symbol} redemption${a.cashRate !== null ? ` at $${rate(a.cashRate)}` : ''}`;
    case 'name_change':
      return `${a.symbol} renamed to ${a.otherSymbol ?? 'a new symbol'}`;
    case 'worthless_removal':
      return `${a.symbol} removed as worthless`;
  }
}
