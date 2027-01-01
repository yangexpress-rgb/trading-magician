import { tradingDays } from '@tm/domain';
import { a1Rows, runA1, type A1Result } from './a1';
import { a2Days, runA2, type A2Result } from './a2';
import { type StudyData } from './data';
import { DEFINITIONS, type SymbolName } from './definitions';
import {
  calibrateA1,
  calibrateA2,
  plantA1,
  plantA2,
  type Calibration,
  type PlantLine,
} from './plant';

/** The study's steps on the loaded data (pure apart from the data given). */

const sessions = () => tradingDays(DEFINITIONS.load.dailyFrom, DEFINITIONS.load.to);

const rowsOf = (d: StudyData, signal: SymbolName, trade: SymbolName) =>
  a1Rows(d.funds[signal].days, d.funds[trade].days, d.vix, sessions());

/** Known answers: A1 on each try's real rows (shuffled, then planted) and A2 on synthetic days. */
export function plants(d: StudyData): { lines: PlantLine[]; calibrations: Calibration[] } {
  const lines: PlantLine[] = [];
  const calibrations: Calibration[] = [];
  DEFINITIONS.a1.tries.forEach((t, i) => {
    const rows = rowsOf(d, t.signal, t.trade).rows;
    const seed = DEFINITIONS.control.seed + 10 + i;
    lines.push(...plantA1(t.name, rows, seed));
    calibrations.push(calibrateA1(t.name, rows, seed));
  });
  lines.push(...plantA2());
  calibrations.push(calibrateA2());
  return { lines, calibrations };
}

export interface Results {
  a1: A1Result[];
  a2: A2Result;
  /** Window days each fund lacks minutes for (counts only). */
  noMinutes: Record<SymbolName, number>;
}

/** Every try once: A1-SPY, A1-QQQ, A1-TLT and the TQQQ line, then A2. */
export function runAll(d: StudyData): Results {
  const a1: A1Result[] = [];
  for (const t of DEFINITIONS.a1.tries)
    a1.push(runA1(t.name, t.signal, t.trade, rowsOf(d, t.signal, t.trade), true));
  for (const t of DEFINITIONS.a1.descriptions)
    a1.push(runA1(t.name, t.signal, t.trade, rowsOf(d, t.signal, t.trade), false));
  const a2 = runA2(a2Days(d.funds[DEFINITIONS.a2.symbol].days, d.vix, sessions()));
  const { W1, W2 } = DEFINITIONS.windows;
  const noMinutes = Object.fromEntries(
    DEFINITIONS.symbols.map((s) => [
      s,
      d.funds[s].noMinutes.filter((x) => x >= W1.from && x <= W2.to).length,
    ]),
  ) as Record<SymbolName, number>;
  return { a1, a2, noMinutes };
}
