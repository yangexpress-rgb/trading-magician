import { nyDate, UnsupportedBarRequestError, type StrategyDefinition } from '@tm/domain';
import type { LoadedData, SeriesPlan } from './data';
import type { BacktestInputs } from './inputs';

/**
 * N1000 (ADR 0261): a strategy of a sealed research family (T01–T05 hourly pullback, design
 * v0.2 Q12) never reads a bar on or after its `sealedFrom` day. Checked on the run's dates and
 * on every series it would load, warm-up included, before anything is loaded: when a run is
 * started, when Railway builds its work package, and again where the package runs. Copies
 * carry the seal in their rules, so a variant is held to it too.
 */
export function sealedYearsProblem(
  def: Pick<StrategyDefinition, 'research'> | undefined,
  inputs: Pick<BacktestInputs, 'from' | 'to'>,
  plans: readonly Pick<SeriesPlan, 'from' | 'to'>[] = [],
): string | undefined {
  const seal = def?.research;
  if (!seal) return undefined;
  const last = [inputs.to, ...plans.map((p) => p.to)].sort().at(-1) as string;
  const first = [inputs.from, ...plans.map((p) => p.from)].sort()[0] as string;
  if (last < seal.sealedFrom && first < seal.sealedFrom) return undefined;
  return `This strategy belongs to the ${seal.family} research, whose days from ${seal.sealedFrom} are sealed: a back test may read bars only before then, warm-up included. End the test before ${seal.sealedFrom}.`;
}

/** The day part (YYYY-MM-DD) of a date or an ISO instant. */
const day = (s: string) => s.slice(0, 10);
/** The New York day of a bar's last moment (its end, exclusive). */
const lastDay = (b: { end: string }) => nyDate(new Date(Date.parse(b.end) - 1).toISOString());

/**
 * N1000: after loading, a sealed strategy's data is held to the seal too. A bar on or after
 * `sealedFrom` in any series (traded, warm-up, benchmark, sector ETF or other auxiliary
 * series) stops the run, since the plans should never have asked for one. Filings, options
 * signals, events, rates and model scores are prepared outside the bar plans, so their records
 * dated on or after the seal are dropped instead (a model trained on sealed days too), and the
 * run says how many. Prices are never changed.
 */
export function sealLoadedData(
  def: Pick<StrategyDefinition, 'research'> | undefined,
  data: LoadedData,
): void {
  const seal = def?.research;
  if (!seal) return;
  const from = seal.sealedFrom;
  for (const [key, bars] of data.series) {
    // A bar's last moment, not its start: a weekly or other joined bar that starts before the
    // seal but runs into it holds sealed sessions.
    const late = bars.find((b) => lastDay(b) >= from);
    if (late)
      throw new UnsupportedBarRequestError(
        `The ${seal.family} research's days from ${from} are sealed, but series ${key} holds a bar running to ${lastDay(late)}. Nothing was run.`,
      );
  }
  let dropped = 0;
  const keep = <T>(list: readonly T[], date: (x: T) => string): T[] => {
    const kept = list.filter((x) => date(x) < from);
    dropped += list.length - kept.length;
    return kept;
  };
  const byKey = <T>(m: ReadonlyMap<string, readonly T[]>, date: (x: T) => string) =>
    new Map([...m].map(([k, list]) => [k, keep(list, date)]));
  if (data.fundamentals) data.fundamentals = byKey(data.fundamentals, (o) => day(o.availableFrom));
  if (data.options) data.options = byKey(data.options, (o) => o.asOfDate);
  if (data.events) {
    const e = data.events;
    const deals = new Map(
      [...e.deals].map(([k, list]) => [
        k,
        keep(list, (d) => day(d.announcedAt)).map((d) => ({
          ...d,
          changes: keep(d.changes, (c) => c.date),
        })),
      ]),
    );
    data.events = {
      ...e,
      earnings: byKey(e.earnings, (x) => day(x.announcedAt)),
      calendar: byKey(e.calendar, (x) => x.date),
      deals,
      rates: keep(e.rates, (r) => r.date),
      ...(e.rateSeries ? { rateSeries: byKey(e.rateSeries, (r) => r.date) } : {}),
      ...(e.shortInterest ? { shortInterest: byKey(e.shortInterest, (r) => r.availableDate) } : {}),
    };
  }
  if (data.ml)
    data.ml = new Map(
      [...data.ml].map(([model, byId]) => [
        model,
        byKey(byId, (p) => (p.trainingEnd > p.asOf ? p.trainingEnd : p.asOf)),
      ]),
    );
  if (dropped > 0)
    data.warnings.push(
      `${dropped.toLocaleString('en-US')} filing, event, rate or model records dated from ${from} were left out: the ${seal.family} research's days from then are sealed.`,
    );
}
