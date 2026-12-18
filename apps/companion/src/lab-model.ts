import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type postgres from 'postgres';
import type { CompanionClient } from './api';
import { pushOnce } from './ml';

/**
 * LightGBM series trained in Pattern Lab (ADR 0212, docs/ml/ml_model_spec_v1.md).
 *
 * `python -m lab.model` writes, per series, one run file per refit under
 * `<home>/lab/ml/models/<series>/runs/` (already in the `ml_run` push shape: the
 * run with its date range and every served day's predictions) and a report.
 * Publishing pushes what the cloud doesn't have yet. A run that the daily stage
 * extended (a later `servesTo`) is pushed again; the cloud adds only its new days.
 */

export const LAB_MODEL_SERIES = [
  'ml_v1-lgbm-xs5-sp500',
  'ml_v1-lgbm-xs5-sp500-noix',
  // v2 (docs/ml/ml_model_spec_v2.md): pre-registered, S&P 500 only.
  'ml_v2-rank-xs5-sp500',
  'ml_v2-rank-xs10-sp500',
  'ml_v2-event-hit10-sp500',
  'ml_v2-event-fwd5-sp500',
] as const;
export const LAB_MODEL_STAGES = [
  'cv',
  'walk',
  'holdout',
  'report',
  'daily',
  'repro',
  'events',
  'summary',
] as const;

export const labModelDir = (home: string, series: string) =>
  join(home, 'lab', 'ml', 'models', series);

interface RunFile {
  run: { id: string; modelKey: string; predictionDate: string; servesTo: string };
  predictions: [string, number, string][];
}

/** The push key of a run file: a run extended to a later day is a new push. */
export const runPushKey = (f: RunFile) => `labrun:${f.run.id}:${f.run.servesTo}`;

export interface PublishResult {
  runs: number;
  alreadySent: number;
  report: boolean;
}

export async function publishLabModel(
  sql: postgres.Sql,
  client: CompanionClient,
  home: string,
  series: string,
  log: (line: string) => void,
): Promise<PublishResult> {
  const dir = labModelDir(home, series);
  const runsDir = join(dir, 'runs');
  const out: PublishResult = { runs: 0, alreadySent: 0, report: false };
  const files = existsSync(runsDir)
    ? (await readdir(runsDir)).filter((f) => f.endsWith('.json')).sort()
    : [];
  const sent = new Set(
    (
      await sql<{ client_key: string }[]>`
        select client_key from companion.pushed where client_key like ${`labrun:%`}`
    ).map((r) => r.client_key),
  );
  for (const name of files) {
    const file = JSON.parse(await readFile(join(runsDir, name), 'utf8')) as RunFile;
    if (file.run.modelKey !== series) throw new Error(`${name} belongs to ${file.run.modelKey}`);
    const key = runPushKey(file);
    if (sent.has(key)) {
      out.alreadySent += 1;
      continue;
    }
    await pushOnce(sql, client, 'ml_run', key, file);
    out.runs += 1;
    log(
      `pushed run ${file.run.predictionDate}..${file.run.servesTo} (${file.predictions.length} scores)`,
    );
  }
  const report = join(dir, 'report.json');
  if (existsSync(report)) {
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    const summary = JSON.parse(await readFile(report, 'utf8')) as Record<string, unknown>;
    const { createHash } = await import('node:crypto');
    const key = `labreport:${series}:${createHash('sha256').update(markdown).digest('hex').slice(0, 16)}`;
    const [done] = await sql`select 1 from companion.pushed where client_key = ${key}`;
    if (!done) {
      // The report's summary without the equity curves (the Markdown has the tables).
      const periods = summary['periods'] as Record<
        string,
        { portfolio: Record<string, Record<string, unknown>> }
      >;
      for (const p of Object.values(periods ?? {}))
        for (const v of Object.values(p.portfolio ?? {})) delete v['equity'];
      await pushOnce(sql, client, 'ml_report', key, {
        id: randomUUID(),
        modelKey: series,
        markdown,
        summary,
        codeVersion: 'lab-model 1',
      });
      out.report = true;
      log('pushed report');
    }
  }
  return out;
}
