import type { TradeStationClient } from './client';
import type { TradeStationEnvironment } from './endpoints';

/**
 * Account discovery (ADR 0240). One sign-in reaches every account the owner
 * holds at TradeStation. Stocks and ETFs only for now, so only Cash and Margin
 * accounts are listed; Futures and DVP accounts wait for their own round.
 *
 * SIM accounts' numbers start with "SIM". A SIM platform lists only those, and
 * a live platform refuses them, so a SIM account can never be taken for a
 * live one or the other way round, even with one key for both.
 */

export interface TradeStationAccount {
  AccountID: string;
  AccountType: string;
  Alias?: string;
  Currency?: string;
  Status?: string;
  AccountDetail?: {
    DayTradingQualified?: boolean;
    OptionApprovalLevel?: number;
    PatternDayTrader?: boolean;
    IsStockLocateEligible?: boolean;
  };
}

export interface FoundTradeStationAccount {
  externalId: string;
  displayId: string;
  accountType: 'Cash' | 'Margin';
  currency: string;
  status: string;
  optionApprovalLevel: number;
}

export const STOCK_ACCOUNT_TYPES = new Set(['Cash', 'Margin']);

export function isSimAccountId(id: string): boolean {
  return /^SIM/i.test(id);
}

export function maskAccountId(id: string): string {
  return id.length <= 4 ? '••••' : `••••${id.slice(-4)}`;
}

/** Keeps the accounts this platform may hold; throws if the environment and numbers disagree. */
export function accountsFor(
  environment: TradeStationEnvironment,
  accounts: readonly TradeStationAccount[],
): FoundTradeStationAccount[] {
  const kept: FoundTradeStationAccount[] = [];
  for (const a of accounts) {
    if (!a.AccountID || !STOCK_ACCOUNT_TYPES.has(a.AccountType)) continue;
    const sim = isSimAccountId(a.AccountID);
    if (environment === 'paper' && !sim) continue;
    if (environment === 'live' && sim) continue;
    kept.push({
      externalId: a.AccountID,
      displayId: maskAccountId(a.AccountID),
      accountType: a.AccountType as 'Cash' | 'Margin',
      currency: a.Currency || 'USD',
      status: a.Status || 'Unknown',
      optionApprovalLevel: a.AccountDetail?.OptionApprovalLevel ?? 0,
    });
  }
  return kept;
}

export async function discoverTradeStationAccounts(
  client: TradeStationClient,
): Promise<FoundTradeStationAccount[]> {
  const body = await client.get<{ Accounts?: TradeStationAccount[] }>('/brokerage/accounts');
  return accountsFor(client.environment, body.Accounts ?? []);
}

/** Balances as TradeStation sends them: numbers are strings. */
export interface TradeStationBalance {
  AccountID: string;
  AccountType?: string;
  CashBalance?: string;
  BuyingPower?: string;
  Equity?: string;
  MarketValue?: string;
  TodaysProfitLoss?: string;
  UnclearedDeposit?: string;
  BalanceDetail?: Record<string, string | undefined>;
}

export interface TradeStationPosition {
  AccountID: string;
  Symbol: string;
  AssetType?: string;
  LongShort?: 'Long' | 'Short';
  Quantity: string;
  AveragePrice?: string;
  Last?: string;
  MarketValue?: string;
}

function accountPath(ids: readonly string[], tail: string): string {
  if (ids.length === 0 || ids.some((id) => !/^[A-Za-z0-9]+$/.test(id))) {
    throw new Error('Account numbers must be letters and digits');
  }
  return `/brokerage/accounts/${ids.join(',')}/${tail}`;
}

export async function readBalances(
  client: TradeStationClient,
  ids: readonly string[],
): Promise<TradeStationBalance[]> {
  const body = await client.get<{ Balances?: TradeStationBalance[] }>(accountPath(ids, 'balances'));
  return body.Balances ?? [];
}

export async function readPositions(
  client: TradeStationClient,
  ids: readonly string[],
): Promise<TradeStationPosition[]> {
  const body = await client.get<{ Positions?: TradeStationPosition[] }>(
    accountPath(ids, 'positions'),
  );
  return body.Positions ?? [];
}

/**
 * Every account the sign-in reaches at this client's address, unfiltered.
 * Only the SIM checklist uses it (N965), to see whether a SIM sign-in also
 * opens the live address; nothing is kept from it but counts.
 */
export async function listAllAccounts(client: TradeStationClient): Promise<TradeStationAccount[]> {
  const body = await client.get<{ Accounts?: TradeStationAccount[] }>('/brokerage/accounts');
  return body.Accounts ?? [];
}

export interface TradeStationQuote {
  Symbol: string;
  Last?: string;
  Bid?: string;
  Ask?: string;
}

/** One stock's quote from TradeStation's own market data. */
export async function readQuote(
  client: TradeStationClient,
  symbol: string,
): Promise<TradeStationQuote | undefined> {
  if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(symbol)) throw new Error('Not a stock symbol');
  const body = await client.get<{ Quotes?: TradeStationQuote[] }>(
    `/marketdata/quotes/${symbol}`,
    'quotes',
  );
  return body.Quotes?.find((q) => q.Symbol === symbol);
}
