import { shownPct } from '../decimals';
import { comboStructureProblem } from '../options/combo';
import { coveredStructureProblem, coveredStructures } from '../options/covered';
import { LEVEL_NEEDED, OPTIONS_LEVEL_TEXT, type OptionsLevel } from '../options/trading';
import { CONTEXT_INSTRUMENT_ID } from './evaluate';
import type { PlannedOrder, StrategyDefinition } from './schema';
import { isOptionLeg } from './schema';
import type { ValidationAdd, ValidationContext } from './validate';

/**
 * Validation of options legs (options trading brief v0.2 §5.1, ADR 0123).
 * Runs only when a strategy has an options leg or an options exit rule, so no
 * stock or ETF strategy is checked any differently.
 */

/** Whether any leg of the strategy, its entry groups included, trades options. */
export function hasOptionLegs(def: StrategyDefinition): boolean {
  const phases = [def.entry, def.exit, ...(def.groups ?? []).flatMap((g) => [g.entry, g.exit])];
  return phases.some((p) => p?.orders.some(isOptionLeg));
}

/**
 * The options cross-use warning (strategy creation brief v0.1 §3, N443, ADR 0131):
 * a rules-form strategy with an options leg. A warning, never a blocker: such
 * strategies save, start and run as before. An options process is options by
 * construction (its Asset blocks trade shares by design) and a state machine
 * can't hold options legs, so neither ever shows it.
 */
export const OPTIONS_CROSS_USE_CODE = 'options_in_rules_form';
export const OPTIONS_CROSS_USE_MESSAGE =
  'This strategy trades options, which are usually built as an options process, where the legs are managed together as one position. You can keep this strategy as it is: it will still run.';

/** Whether a rules-form strategy (not an options process) has an options leg, entry or exit (N443). */
export const crossUsesOptions = (def: StrategyDefinition): boolean =>
  !def.process && hasOptionLegs(def);

/** The first options leg of a rules-form strategy, where the editor shows the warning (N443). */
export function firstCrossUseLegId(def: StrategyDefinition): string | undefined {
  if (def.process) return undefined;
  const phases = [def.entry, def.exit, ...(def.groups ?? []).flatMap((g) => [g.entry, g.exit])];
  for (const p of phases) {
    const leg = p?.orders.find(isOptionLeg);
    if (leg) return leg.id;
  }
  return undefined;
}

const OPTION_RULES = new Set(['optionTarget', 'optionDte', 'optionRoll']);

/** Whether the strategy uses an options-only exit rule (§8.4). */
export const hasOptionRules = (def: StrategyDefinition) =>
  [def.exit, ...(def.groups ?? []).map((g) => g.exit)].some((x) =>
    (x.rules ?? []).some((r) => OPTION_RULES.has(r.kind)),
  );

/** Options legs buy or sell to open, and sell or buy to close (selling only in combos, covered calls and cash-secured puts). */
const OPEN_SIDES: readonly PlannedOrder['side'][] = ['buy', 'sell_short'];
const CLOSE_SIDES: readonly PlannedOrder['side'][] = ['sell', 'close', 'reduce', 'buy_to_cover'];

export function checkOptionLegs(
  def: StrategyDefinition,
  ctx: ValidationContext,
  add: ValidationAdd,
): void {
  // Options exits need options legs to read (§8.4).
  if (!hasOptionLegs(def)) {
    (def.exit.rules ?? []).forEach((r, i) => {
      if (OPTION_RULES.has(r.kind))
        add(
          'error',
          'option_rule_without_options',
          'Options exits need an options leg to read: this strategy trades no options',
          ['exit', 'rules', i],
          r.id,
        );
    });
    return;
  }
  // Options legs belong to the strategy's own Entry and Exit (ADR 0123).
  (def.groups ?? []).forEach((g, gi) => {
    for (const phase of ['entry', 'exit'] as const)
      g[phase].orders.forEach((o, i) => {
        if (isOptionLeg(o))
          add(
            'error',
            'options_in_group',
            `"${o.legLabel}" is an options leg: options legs can't be in an entry group`,
            ['groups', gi, phase, 'orders', i, 'option'],
            o.id,
          );
      });
  });
  if (!ctx.optionsTradingEnabled) {
    for (const phase of ['entry', 'exit'] as const)
      def[phase].orders.forEach((o, i) => {
        if (isOptionLeg(o))
          add(
            'error',
            'options_off',
            `Options trading is turned off on this server, so "${o.legLabel}" can't trade options`,
            [phase, 'orders', i, 'option'],
            o.id,
          );
      });
    return;
  }
  if (def.trade.kind === 'group')
    add(
      'error',
      'options_in_selection',
      'Options legs trade one named stock or ETF: a Selection group strategy can’t trade options',
      ['trade'],
    );
  if (def.execution.marketHoursPolicy === 'extended_if_supported')
    add(
      'error',
      'options_extended_hours',
      'Options trade in the regular session only: choose another market-hours setting',
      ['execution', 'marketHoursPolicy'],
    );
  // §7.3 at save time: a combo's structure is bounded, and a lone sold option is refused.
  const comboLegIds = new Set<string>();
  const byUnderlying = new Map<string, PlannedOrder[]>();
  for (const o of def.entry.orders.filter(isOptionLeg)) {
    const k = `${o.instrumentId}|${o.accountId}`;
    byUnderlying.set(k, [...(byUnderlying.get(k) ?? []), o]);
  }
  // Phase O3: one call sold on the Entry's own shares, or one put sold alone.
  const covered = new Map(coveredStructures(def.entry.orders).map((c) => [c.option.id, c]));
  for (const legs of byUnderlying.values()) {
    if (legs.length < 2 && !legs.some((o) => o.side === 'sell_short')) continue;
    if (legs.length >= 2) for (const o of legs) comboLegIds.add(o.id);
    const single = legs.length === 1 && legs[0] ? covered.get(legs[0].id) : undefined;
    const problem = single ? coveredStructureProblem(single) : comboStructureProblem(legs);
    const first = legs[0];
    if (problem && first) {
      const i = def.entry.orders.indexOf(first);
      add('error', problem.code, problem.message, ['entry', 'orders', i, 'option'], first.id);
    }
  }
  // A process's sold sets (N431): every leg of a set that sells one.
  const soldSetLegs = new Set(
    (def.process?.blocks ?? []).flatMap((b) => {
      const ids = b.legs ?? [b.id];
      const sells = ids.some(
        (id) => def.entry.orders.find((o) => o.id === id)?.side === 'sell_short',
      );
      return ids.length > 1 && sells ? ids : [];
    }),
  );
  const entryUnderlyings = new Set(
    def.entry.orders.filter(isOptionLeg).map((o) => `${o.instrumentId}|${o.option?.right}`),
  );
  for (const phase of ['entry', 'exit'] as const) {
    def[phase].orders.forEach((o, i) => {
      if (!isOptionLeg(o)) return;
      const path = [phase, 'orders', i];
      const err = (code: string, message: string, at: (string | number)[] = []) =>
        add('error', code, message, [...path, ...at], o.id);
      const allowed = phase === 'entry' ? OPEN_SIDES : CLOSE_SIDES;
      if (!allowed.includes(o.side))
        err(
          o.side === 'sell_short' ? 'options_sell_to_open' : 'options_side',
          o.side === 'sell_short'
            ? `"${o.legLabel}" sells an option to open in Exit: options are sold to open only in Entry, in a combo, a covered call or a cash-secured put`
            : phase === 'entry'
              ? `"${o.legLabel}" must buy or sell its option to open`
              : `"${o.legLabel}" must close the option its Entry leg holds`,
          ['side'],
        );
      if (o.instrumentId !== CONTEXT_INSTRUMENT_ID) {
        const inst = ctx.instruments.get(o.instrumentId);
        if (inst && inst.assetClass !== 'stock' && inst.assetClass !== 'etf')
          err(
            'options_underlying',
            `"${o.legLabel}" trades options on ${inst.symbol}: options need a stock or ETF underlying`,
            ['instrumentId'],
          );
      }
      const account = ctx.accounts.get(o.accountId);
      if (account && account.mode !== 'paper')
        err(
          'options_live_account',
          `"${o.legLabel}" trades options on ${account.nickname}, a live account: options trade on paper accounts only`,
          ['accountId'],
        );
      const level = account?.capabilities.optionsLevel;
      // A process sells cash-secured puts and covered calls (N403) and buys to
      // open (N417); a set that sells a leg is a spread (level 3, N431).
      const needsFor = (x: PlannedOrder) =>
        def.process
          ? soldSetLegs.has(x.id)
            ? LEVEL_NEEDED.combo
            : x.side === 'buy'
              ? LEVEL_NEEDED.long
              : LEVEL_NEEDED.covered
          : comboLegIds.has(x.id)
            ? LEVEL_NEEDED.combo
            : covered.has(x.id)
              ? LEVEL_NEEDED.covered
              : x.side === 'sell_short'
                ? LEVEL_NEEDED.combo
                : LEVEL_NEEDED.long;
      // An Exit leg closes what its Entry leg opened, and needs that leg's level.
      const opener =
        phase === 'exit'
          ? def.entry.orders.find(
              (e) =>
                isOptionLeg(e) &&
                e.instrumentId === o.instrumentId &&
                e.option?.right === o.option?.right,
            )
          : undefined;
      const needs = needsFor(opener ?? o);
      if (account && level !== undefined && level < needs)
        err(
          'options_level',
          `${account.nickname} is at options level ${level} (${OPTIONS_LEVEL_TEXT[level as OptionsLevel] ?? 'unknown'}); "${o.legLabel}" needs level ${needs} (${OPTIONS_LEVEL_TEXT[needs]})`,
          ['accountId'],
        );
      if (o.timeInForce !== 'day' && o.timeInForce !== 'gtc')
        err(
          'options_time_in_force',
          `"${o.legLabel}" is an options leg: use day or good-till-canceled`,
          ['timeInForce'],
        );
      // §7.1: the app prices every options order as a limit at the quote's mid.
      if (o.orderType !== 'market' || o.limitPrice || o.stopPrice)
        err(
          'options_order_type',
          `"${o.legLabel}" is an options leg: the app sends it as a limit at the quote's mid, so leave its order type at Market and set no price`,
          ['orderType'],
        );
      if (o.quantity.type !== 'units' && o.quantity.type !== 'notional')
        err(
          'options_quantity',
          `"${o.legLabel}" is an options leg: size it in contracts or in dollars of premium`,
          ['quantity', 'type'],
        );
      if (
        phase === 'exit' &&
        !def.exit.mirrorEntry &&
        !entryUnderlyings.has(`${o.instrumentId}|${o.option?.right}`)
      )
        err(
          'options_exit_unmatched',
          `"${o.legLabel}" closes an option no Entry leg buys: match its stock and call or put to an Entry leg`,
          ['option'],
        );
    });
  }
  // Phase O3: a roll opens contracts again from the Entry's rules, which must
  // pick ones with more days left than the roll's, or it would roll again at once.
  const minDte = Math.min(
    ...def.entry.orders.filter(isOptionLeg).map((o) => o.option?.expiryRule.minDte ?? 0),
  );
  (def.exit.rules ?? []).forEach((r, i) => {
    if (r.kind !== 'optionRoll' || r.days < minDte) return;
    add(
      'error',
      'options_roll_days',
      `The roll happens at ${r.days} days to expiry, but the Entry may pick a contract with only ${minDte} days left: set the roll below the Entry's minimum days to expiry`,
      ['exit', 'rules', i, 'days'],
      r.id,
    );
  });
  if (
    (def.exit.rules ?? []).some((r) => r.kind === 'optionRoll') &&
    (def.exit.rules ?? []).some((r) => r.kind === 'optionDte')
  )
    (def.exit.rules ?? []).forEach((r, i) => {
      if (r.kind === 'optionDte')
        add(
          'warning',
          'options_roll_and_close',
          'This strategy both rolls and closes its options before expiry: whichever has more days runs first',
          ['exit', 'rules', i],
          r.id,
        );
    });
  // A strategy trailing stop reads the premium, which moves many times faster than the stock.
  const trail = def.risk.trailingStopPct;
  if (trail !== undefined && Number(trail) < 25)
    add(
      'warning',
      'options_trailing_stop',
      `The strategy trailing stop of ${shownPct(trail)}% is measured on option premium, which can move that much in minutes: widen it or turn it off`,
      ['risk', 'trailingStopPct'],
    );
}
