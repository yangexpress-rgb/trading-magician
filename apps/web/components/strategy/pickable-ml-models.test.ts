import { describe, expect, it } from 'vitest';
import { pickableMlModels } from './editor-context';

const m = (modelKey: string, stage?: 'experimental' | 'promoted' | 'not_promoted') => ({
  modelKey,
  name: modelKey,
  status: 'registered' as const,
  latestTrainingEnd: null,
  latestPrediction: null,
  ...(stage ? { stage } : {}),
});

describe('model picker (ADR 0212, N791)', () => {
  it('offers promoted series, plus the one already chosen', () => {
    const models = [
      m('ridge'),
      m('lab-a', 'experimental'),
      m('lab-b', 'not_promoted'),
      m('lab-c', 'promoted'),
    ];
    expect(pickableMlModels(models).map((x) => x.modelKey)).toEqual(['ridge', 'lab-c']);
    expect(pickableMlModels(models, 'lab-b').map((x) => x.modelKey)).toEqual([
      'ridge',
      'lab-b',
      'lab-c',
    ]);
  });
});
