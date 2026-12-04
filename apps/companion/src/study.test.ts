import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STUDY_ONE_REGISTER, STUDY_ONE_RESULTS } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { dataMoveListing, localVerdictProblem, readStudyFile, waitForPush } from './study';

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
});
