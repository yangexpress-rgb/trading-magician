/**
 * Page entry for the combined-account study. Bundled as one IIFE with esbuild (the copy tsx
 * brings: `esbuild src/combined-account/browser.ts --bundle --format=iife`) and run in a
 * signed-in tab of the app: it reads the stored runs
 * with the person's session and returns the report text only. The equity curves never leave
 * the page (N964); only percentages, ratios and dates do.
 */
import { RUNS } from './definitions';
import { renderReport } from './report';
import { runStudy, type StoredRun } from './study';

/** FRED TB3MS CSV text (observation_date,TB3MS) → yearly % by YYYY-MM. */
export function parseTbill(csv: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of csv.trim().split(/\r?\n/).slice(1)) {
    const [date, value] = row.split(',');
    const v = Number(value);
    if (date && Number.isFinite(v)) out.set(date.slice(0, 7), v);
  }
  return out;
}

export async function combinedAccount(tbillCsv: string): Promise<string> {
  const ids = [
    ...Object.values(RUNS.strategies).flat(),
    ...RUNS.s00553OneBp,
    ...Object.values(RUNS.references).flat(),
  ];
  const runs = new Map<string, StoredRun>();
  for (const id of ids) {
    const res = await fetch(`/api/v1/backtests/${id}`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`Run ${id}: HTTP ${res.status}`);
    runs.set(id, (await res.json()) as StoredRun);
  }
  return renderReport(runStudy(runs, parseTbill(tbillCsv)));
}

(globalThis as { combinedAccount?: typeof combinedAccount }).combinedAccount = combinedAccount;
