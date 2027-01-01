import { randomUUID } from 'node:crypto';
import { ALPACA_FIRST_DAY, massTestPeriods, type BacktestInputs } from '@tm/backtest';
import { startBacktestRequest, type MassTestDto } from '@tm/contracts';
import { assertMassTestFits, startBacktest, type MassTestPlace, type Transaction } from '@tm/db';
import { addDays, nyDate } from '@tm/domain';
import { DEMO_HISTORY_START } from '@tm/market-data';
import { HttpError } from './api-errors';

/**
 * Queues a back test of a strategy's current draft (§7, §14.2) after the
 * date checks the run form relies on. The Back test panel's route and the
 * agent tool `run_backtest` (ADR 0092) both start runs here.
 */
export async function queueBacktest(
  tx: Transaction,
  userId: string,
  strategyId: string,
  asked: BacktestInputs,
  now = new Date(),
  /** N824: platform admins only, a run pinned to the Mac Studio (parity runs). */
  options: { pinnedRunner?: 'studio'; massTest?: MassTestPlace } = {},
) {
  const today = nyDate(now.toISOString());
  if (asked.to > today) {
    throw new HttpError('bad_request', 'Some fields need attention', [
      { path: ['to'], message: 'Choose today or an earlier date' },
    ]);
  }
  // Today's bars are still forming (N234): a run that ends today reads up to yesterday's close.
  const inputs =
    asked.to === today
      ? {
          ...asked,
          to: addDays(today, -1),
          from: asked.from > addDays(today, -1) ? addDays(today, -1) : asked.from,
        }
      : asked;
  if (inputs.from < DEMO_HISTORY_START) {
    throw new HttpError('bad_request', 'Some fields need attention', [
      { path: ['from'], message: `Back tests start no earlier than ${DEMO_HISTORY_START}` },
    ]);
  }
  return startBacktest(tx, userId, strategyId, inputs, options);
}

/**
 * N995 (ADR 0257): queues a Mass Test: one back test of the current draft for each back-to-back
 * period counting back from `ends`, all in one transaction, so the set is queued whole or not at
 * all. Each run is checked as a single run is; the plan's limits are checked for the whole set.
 */
export async function queueMassTest(
  tx: Transaction,
  userId: string,
  strategyId: string,
  asked: { ends: string; runs: number; each: BacktestInputs['lookback'] & string; inputs: unknown },
  now = new Date(),
): Promise<MassTestDto> {
  const today = nyDate(now.toISOString());
  if (asked.ends > today) {
    throw new HttpError('bad_request', 'Some fields need attention', [
      { path: ['ends'], message: 'Choose today or an earlier date' },
    ]);
  }
  // Periods are cut at the feed's first day (Alpaca's SIP history), as the form shows them.
  const firstDay = ALPACA_FIRST_DAY > DEMO_HISTORY_START ? ALPACA_FIRST_DAY : DEMO_HISTORY_START;
  const periods = massTestPeriods(asked.ends, asked.each, asked.runs, firstDay);
  if (periods.length < 2) {
    throw new HttpError('bad_request', 'Some fields need attention', [
      {
        path: ['ends'],
        message: `A Mass Test needs at least two periods with data; bars start ${firstDay}`,
      },
    ]);
  }
  await assertMassTestFits(tx, userId, periods.length);
  const id = randomUUID();
  const base = (asked.inputs ?? {}) as Record<string, unknown>;
  const runs = [];
  for (const p of periods) {
    const parsed = startBacktestRequest.safeParse({
      ...base,
      from: p.from,
      to: p.to,
      lookback: asked.each,
    });
    if (!parsed.success) {
      throw new HttpError(
        'bad_request',
        'Some fields need attention',
        parsed.error.issues.map((i) => ({ path: i.path.map(String), message: i.message })),
      );
    }
    runs.push(
      await queueBacktest(tx, userId, strategyId, parsed.data, now, {
        massTest: { id, run: p.run, runs: periods.length, each: asked.each },
      }),
    );
  }
  return { id, runs } as unknown as MassTestDto;
}
