import {
  CONTEXT_INSTRUMENT_ID,
  contractListVersion,
  coveredStructures,
  hasCombo,
  isOptionLeg,
  MACHINE_FORM,
  parseAnyDefinition,
  type MachineDefinition,
  type ContractListEntry,
  parseOptionsLevel,
  type OptionsAccountView,
  type OptionsUse,
  type StrategyDefinition,
} from '@tm/domain';
import { and, asc, eq, gte, ne, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import {
  brokerConnections,
  brokerOrders,
  optionContractLists,
  optionDividends,
  orderEvents,
  strategies,
  strategyRuntimes,
  strategyVersions,
  tradingAccounts,
} from './schema';

/**
 * Options trading in the database (options brief v0.2, ADR 0123): contracts as
 * instrument rows, and the account facts the options Start gates read.
 */

export interface OptionContractInput {
  underlyingId: string;
  /** OCC symbol, e.g. AAPL251226C00105000. */
  symbol: string;
  expiry: string;
  strike: string;
  right: 'call' | 'put';
  /** As the broker reports it; the resolver accepts only 100 (§5.3). */
  multiplier: string;
  provider: string;
  providerId: string;
}

/**
 * Worker only (tm_secrets): the instrument row of an option contract,
 * inserted or found on the instrument identity key (§5.3). Safe when two runs
 * resolve the same contract at the same moment: both get the same id.
 */
export async function ensureOptionInstrument(
  tx: Transaction,
  c: OptionContractInput,
): Promise<string> {
  const [row] = await tx.execute<{ id: string }>(
    sql`select register_option_contract(${c.underlyingId}::uuid, ${c.symbol}, ${c.expiry}::date, ${c.strike}::numeric, ${c.right}::option_right, ${c.multiplier}::numeric, ${c.provider}, ${c.providerId}) as id`,
  );
  if (!row) throw new Error('option contract registration failed');
  return row.id;
}

/** What a strategy does with options, for the Start gates (§5.4); empty for stocks and ETFs. */
export function optionsUses(def: StrategyDefinition): OptionsUse[] {
  const legs = [...def.entry.orders, ...def.exit.orders].filter(isOptionLeg);
  if (legs.length === 0) return [];
  // A process sells cash-secured puts and covered calls (N403, ADR 0126) and
  // may buy to open (N417, ADR 0127).
  if (def.process) {
    const sides = new Set(def.entry.orders.filter(isOptionLeg).map((o) => o.side));
    return [
      ...(sides.has('sell_short') ? (['covered'] as const) : []),
      ...(sides.has('buy') ? (['long'] as const) : []),
    ];
  }
  const uses = new Set<OptionsUse>();
  // Buying to open is a long option (level 2); an Entry with no options leg reads as one too.
  if (
    def.entry.orders.some((o) => isOptionLeg(o) && o.side === 'buy') ||
    !def.entry.orders.some(isOptionLeg)
  )
    uses.add('long');
  // Two or more options legs on one underlying, or any sold to open, are a combo (§§3, 5.4)...
  if (hasCombo(def)) uses.add('combo');
  // ...except a call covered by the Entry's shares or a cash-secured put (level 1, Phase O3).
  if (coveredStructures(def.entry.orders).length > 0) uses.add('covered');
  return [...uses];
}

/** Whether a definition has any options leg (§5.6). */
export const tradesOptions = (def: StrategyDefinition) => optionsUses(def).length > 0;

/**
 * The account as the options Start gates see it (§§5.4–5.6): its mode, whether
 * it is the simulator, the options level the broker last reported, and what
 * its other runs trade (stopped runs don't count).
 */
export async function optionsAccountView(
  tx: Transaction,
  accountId: string,
): Promise<OptionsAccountView> {
  const [a] = await tx
    .select({
      nickname: tradingAccounts.nickname,
      mode: tradingAccounts.mode,
      level: tradingAccounts.brokerOptionsLevel,
      provider: brokerConnections.provider,
      mixed: tradingAccounts.mixedTrading,
    })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId))
    .where(eq(tradingAccounts.id, accountId));
  if (!a) throw new Error('unknown account');
  const runs = await tx
    .select({ options: strategyRuntimes.tradesOptions, n: sql<number>`count(*)::int` })
    .from(strategyRuntimes)
    .where(and(eq(strategyRuntimes.accountId, accountId), ne(strategyRuntimes.status, 'stopped')))
    .groupBy(strategyRuntimes.tradesOptions);
  return {
    nickname: a.nickname,
    mode: a.mode,
    simulator: a.provider === 'demo',
    optionsLevel: parseOptionsLevel(a.level),
    hasOptionsRuns: runs.some((r) => r.options && r.n > 0),
    hasEquityRuns: runs.some((r) => !r.options && r.n > 0),
    mixed: a.mixed,
  };
}

/** Whether a non-stopped run on the account trades options (§5.6): the lifecycle job's accounts. */
export async function isOptionsAccount(tx: Transaction, accountId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: strategyRuntimes.id })
    .from(strategyRuntimes)
    .where(
      and(
        eq(strategyRuntimes.accountId, accountId),
        eq(strategyRuntimes.tradesOptions, true),
        ne(strategyRuntimes.status, 'stopped'),
      ),
    )
    .limit(1);
  return !!row;
}

// ---------------------------------------------------------------------------
// §6.3 The contract list, cached in Core
// ---------------------------------------------------------------------------

export interface CachedContractList {
  underlyingId: string;
  fetchedOn: string;
  fetchedAt: Date;
  version: string;
  expiryTo: string;
  strikeFrom: string;
  strikeTo: string;
  contracts: ContractListEntry[];
}

/** Worker only: the cached list of an underlying, or undefined while none was read. */
export async function loadContractList(
  tx: Transaction,
  underlyingId: string,
): Promise<CachedContractList | undefined> {
  const [row] = await tx
    .select()
    .from(optionContractLists)
    .where(eq(optionContractLists.underlyingId, underlyingId));
  return row ? { ...row, contracts: row.contracts as ContractListEntry[] } : undefined;
}

/** Worker only: replaces an underlying's cached list (§6.3). */
export async function saveContractList(
  tx: Transaction,
  list: Omit<CachedContractList, 'version'>,
): Promise<CachedContractList> {
  const version = contractListVersion(list.fetchedOn, list.contracts);
  const row = { ...list, version };
  await tx
    .insert(optionContractLists)
    .values(row)
    .onConflictDoUpdate({ target: optionContractLists.underlyingId, set: row });
  return row;
}

/**
 * Worker only (§7.5, Phase O2): an underlying's announced cash dividends, as
 * read today. Rows already known are refreshed; none are removed, since a
 * past ex-date is never read again.
 */
export async function saveOptionDividends(
  tx: Transaction,
  underlyingId: string,
  fetchedOn: string,
  rows: readonly { exDate: string; cashAmount: string }[],
): Promise<void> {
  for (const r of rows)
    await tx
      .insert(optionDividends)
      .values({ underlyingId, fetchedOn, ...r })
      .onConflictDoUpdate({
        target: [optionDividends.underlyingId, optionDividends.exDate],
        set: { cashAmount: r.cashAmount, fetchedOn },
      });
}

/** Worker only (§7.5): the next ex-dividend date on or after `onOrAfter`, with its cash per share. */
export async function nextOptionDividend(
  tx: Transaction,
  underlyingId: string,
  onOrAfter: string,
): Promise<{ exDate: string; cashAmount: string } | undefined> {
  const [row] = await tx
    .select({ exDate: optionDividends.exDate, cashAmount: optionDividends.cashAmount })
    .from(optionDividends)
    .where(
      and(eq(optionDividends.underlyingId, underlyingId), gte(optionDividends.exDate, onOrAfter)),
    )
    .orderBy(asc(optionDividends.exDate))
    .limit(1);
  return row;
}

/**
 * Worker only (§7.1): an options order re-priced in place. The broker gave it
 * a new order id; the intent keeps its own client order id (with `_r` at the
 * broker), and the order's timeline shows the new limit and its quote.
 */
export async function recordReprice(
  tx: Transaction,
  intentId: string,
  change: {
    brokerOrderId: string;
    /** The leg's own limit; a sold set's walk step has none, only the set's net (N574). */
    limitPrice?: string | undefined;
    quote?: { bid: string; ask: string; at: string } | undefined;
    /** N574: a walk step: the set's new net limit, and which step of how many. */
    netLimit?: string | undefined;
    step?: number | undefined;
    steps?: number | undefined;
  },
): Promise<void> {
  const [row] = await tx
    .update(brokerOrders)
    .set({ brokerOrderId: change.brokerOrderId, updatedAt: new Date() })
    .where(eq(brokerOrders.intentId, intentId))
    .returning({ userId: brokerOrders.userId, state: brokerOrders.state });
  if (!row) throw new Error('unknown order');
  await tx.insert(orderEvents).values({
    userId: row.userId,
    intentId,
    source: 'app',
    fromState: row.state,
    toState: row.state,
    payload: { kind: 'option_reprice', ...change },
  });
}

/**
 * O276 (Wheel brief v0.5 G5, ADR 0126, ADR 0169): a Wheel infers its
 * assignments from the shares the broker holds that its book doesn't, so no
 * other active run on the same account may trade its underlying, and a Wheel
 * can't start on an underlying another active run there trades. State-machine
 * runs count on both sides (ADR 0169): a machine trades the instruments its
 * states hold. Returns the refusal in words, or undefined.
 */
const isMachineDefinition = (d: StrategyDefinition | MachineDefinition): d is MachineDefinition =>
  (d as { form?: unknown }).form === MACHINE_FORM;

export function tradedInstruments(def: StrategyDefinition | MachineDefinition): Set<string> {
  if (isMachineDefinition(def))
    return new Set(def.machine.states.flatMap((s) => s.targets.map((t) => t.instrumentId)));
  return new Set(
    [def.entry, def.exit, ...(def.groups ?? []).flatMap((g) => [g.entry, g.exit])].flatMap((p) =>
      p.orders.map((o) => o.instrumentId),
    ),
  );
}

const isProcess = (def: StrategyDefinition | MachineDefinition): boolean =>
  !isMachineDefinition(def) && Boolean(def.process);

export async function wheelAccountProblem(
  tx: Transaction,
  input: {
    strategyId: string;
    accountId: string;
    definition: StrategyDefinition | MachineDefinition;
  },
): Promise<string | undefined> {
  const mine = tradedInstruments(input.definition);
  const others = await tx
    .select({ definition: strategyVersions.definition, name: strategies.name })
    .from(strategyRuntimes)
    .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(
      and(
        eq(strategyRuntimes.accountId, input.accountId),
        ne(strategyRuntimes.status, 'stopped'),
        ne(strategyRuntimes.strategyId, input.strategyId),
      ),
    );
  for (const o of others) {
    let def: StrategyDefinition | MachineDefinition;
    try {
      def = parseAnyDefinition(o.definition).definition;
    } catch {
      continue;
    }
    const theirs = tradedInstruments(def);
    const shared = [...mine].some((id) => theirs.has(id));
    if (!shared) continue;
    if (isProcess(input.definition))
      return `"${o.name}" already trades this stock on this account, and an options process (a Wheel) must be the only run there that does: stop it or choose another account`;
    if (isProcess(def))
      return `The options process "${o.name}" trades this stock on this account, and must be the only run there that does: stop it or choose another account`;
  }
  return undefined;
}

/**
 * N932 (ADR 0234): on an account that takes stocks and options together, an
 * options run and a stock/ETF run may not trade the same stock. Alpaca keeps
 * one position per symbol per account, and an assignment is read from the
 * shares the broker holds against the options run's own book, so shares of
 * that stock must come from the options run alone. A stock run trading a
 * built-in group (S&P 500 and the like) may buy any member on any day, so it
 * can't share a mixed account with options runs at all. Returns the refusal,
 * or undefined. Accounts without the setting keep the split (ADR 0123), which
 * `optionsStartProblem` checks; this adds nothing there.
 */
export async function mixedAccountProblem(
  tx: Transaction,
  input: {
    strategyId: string;
    accountId: string;
    definition: StrategyDefinition | MachineDefinition;
  },
): Promise<string | undefined> {
  const [account] = await tx
    .select({ mixed: tradingAccounts.mixedTrading, nickname: tradingAccounts.nickname })
    .from(tradingAccounts)
    .where(eq(tradingAccounts.id, input.accountId));
  if (!account?.mixed) return undefined;
  const mineOptions = runTradesOptions(input.definition);
  const mine = stockSide(input.definition);
  const others = await tx
    .select({ definition: strategyVersions.definition, name: strategies.name })
    .from(strategyRuntimes)
    .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(
      and(
        eq(strategyRuntimes.accountId, input.accountId),
        ne(strategyRuntimes.status, 'stopped'),
        ne(strategyRuntimes.strategyId, input.strategyId),
      ),
    );
  for (const o of others) {
    let def: StrategyDefinition | MachineDefinition;
    try {
      def = parseAnyDefinition(o.definition).definition;
    } catch {
      continue;
    }
    // Two options runs, or two stock runs, share an account as they always could.
    if (runTradesOptions(def) === mineOptions) continue;
    const theirs = stockSide(def);
    const stockRun = mineOptions ? theirs : mine;
    if (stockRun.group)
      return mineOptions
        ? `"${o.name}" trades a stock group on ${account.nickname}, which may buy any of its members, so an options strategy can't share the account with it: stop it or choose another account`
        : `The options strategy "${o.name}" runs on ${account.nickname}, and a strategy that trades a stock group may buy its stock, so it can't share the account: choose another account`;
    if ([...mine.ids].some((id) => theirs.ids.has(id)))
      return mineOptions
        ? `"${o.name}" trades this stock on ${account.nickname}, and an options strategy must be the only run there trading its stock: stop it or choose another account`
        : `The options strategy "${o.name}" trades this stock on ${account.nickname}, and must be the only run there trading it: choose another account`;
  }
  return undefined;
}

const runTradesOptions = (def: StrategyDefinition | MachineDefinition) =>
  !isMachineDefinition(def) && tradesOptions(def);

/** What a run trades, for the same-stock rule: its legs' assets, a listed group's, or any member of a built-in one. */
function stockSide(def: StrategyDefinition | MachineDefinition): {
  ids: Set<string>;
  group: boolean;
} {
  const ids = tradedInstruments(def);
  // A group's legs name "this stock", not an instrument.
  ids.delete(CONTEXT_INSTRUMENT_ID);
  if (isMachineDefinition(def)) return { ids, group: false };
  const universe = def.trade.kind === 'group' ? def.trade.universe : undefined;
  if (universe?.type === 'list') for (const id of universe.instrumentIds) ids.add(id);
  return { ids, group: universe?.type === 'builtin' };
}
