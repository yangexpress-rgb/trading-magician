import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STUDY_ONE_REGISTER, STUDY_ONE_RESULTS } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import {
  dataMoveListing,
  isFlowEvalFile,
  localVerdictProblem,
  readStudyFile,
  waitForPush,
} from './study';

describe('study uploads from the companion (brief v0.2 §6.1, N568)', () => {
  it('check 5: the data move listing leaves the study tables in the cloud', () => {
    const { copied, cloudOnly } = dataMoveListing();
    for (const t of ['study', 'study_result']) {
      expect(copied).not.toContain(t);
      expect(cloudOnly).toContain(t);
    }
    expect(copied).toContain('pattern_scan');
  });

  it('reads a study file against the shared schema, with a key that follows its content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'study-'));
    const path = join(dir, 'register.json');
    await writeFile(path, JSON.stringify(STUDY_ONE_REGISTER));
    const a = await readStudyFile('study_register', path);
    const b = await readStudyFile('study_register', path);
    expect(a.clientKey).toBe(b.clientKey);
    expect(a.clientKey.startsWith('study_register:flow-signals-phase-1:')).toBe(true);
    await writeFile(path, JSON.stringify({ ...STUDY_ONE_REGISTER, title: 'Changed' }));
    expect((await readStudyFile('study_register', path)).clientKey).not.toBe(a.clientKey);
    await writeFile(path, JSON.stringify({ ...STUDY_ONE_REGISTER, bar: { scopes: [] } }));
    await expect(readStudyFile('study_register', path)).rejects.toThrow();
  });

  it('catches a results file whose verdict does not follow from its own bar', () => {
    expect(localVerdictProblem(STUDY_ONE_RESULTS)).toBeNull();
    expect(localVerdictProblem({ ...STUDY_ONE_RESULTS, verdict: 'met' } as never)).toMatch(
      /says met but its own bar gives not_met/,
    );
  });

  it('reports a refusal from the cloud', async () => {
    const pushes = [{ id: 'p1', error: 'STUDY-1’s pass bar is locked' }];
    const client = { openPushes: async () => pushes as never };
    expect(await waitForPush(client, 'p1', { everyMs: 1 })).toEqual({
      state: 'refused',
      error: 'STUDY-1’s pass bar is locked',
    });
    expect(await waitForPush(client, 'p2', { everyMs: 1 })).toEqual({ state: 'applied' });
  });
  it('turns a flow-eval result file (full or short) into STUDY-1 results with its own numbers', async () => {
    const pass = (s: boolean) => ({
      materiality: s,
      direction: true,
      survival: false,
      significance: false,
    });
    const horizon = (gap: number, t: number, short: boolean) => ({
      pass: pass(gap > 0.001),
      main: short
        ? { raw: [gap * 1.4, t * 1.5, 900], controlled: [gap, t, 900, 0] }
        : {
            raw: { gap: gap * 1.4, t: t * 1.5, clusters: 900 },
            controlled: { gap, t, clusters: 900, dropped: 0 },
          },
    });
    const file = (short: boolean) => ({
      madeAt: '2026-12-04T01:25:38.583Z',
      ...(short ? { key: 'summaries are [n, mean, median, hit]' } : {}),
      definitions: ['primary', 'close85', 'abn2'].map((id) => ({
        ...(short ? { id } : { definition: { id } }),
        passes: false,
        byHorizon: {
          5: horizon(0.000452183, 0.401927, short),
          10: horizon(0.00127844, 0.932561, short),
        },
      })),
    });
    const dir = await mkdtemp(join(tmpdir(), 'flow-eval-'));
    for (const short of [false, true]) {
      expect(isFlowEvalFile(file(short))).toBe(true);
      const path = join(dir, `eval-${short}.json`);
      await writeFile(path, JSON.stringify(file(short)));
      const { payload } = await readStudyFile('study_results', path);
      const p = payload as Extract<typeof payload, { outcome: 'completed' }>;
      expect(p.key).toBe('flow-signals-phase-1');
      expect(p.verdict).toBe('not_met');
      expect(p.actuals['10d']).toEqual({
        raw_gap: 0.00127844 * 1.4,
        controlled_gap: 0.00127844,
        controlled_t: 0.932561,
        raw_t: 0.932561 * 1.5,
      });
      expect(p.actuals['5d']?.controlled_gap).toBe(0.000452183);
      expect(p.conditions?.['10d']?.materiality).toBe(true);
      expect(p.additions.map((a) => a.actuals['10d']?.controlled_t)).toEqual([0.932561, 0.932561]);
      expect(localVerdictProblem(p)).toBeNull();
    }
    expect(isFlowEvalFile(STUDY_ONE_RESULTS)).toBe(false);
  });
});
