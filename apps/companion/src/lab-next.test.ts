import { describe, expect, it } from 'vitest';
import { LAB_AGAIN_MS, LAB_AWAIT_COPY_MS, labNextMs } from './companion';

describe('labNextMs (N949)', () => {
  it('runs again at once while features are owed and moving, at night only', () => {
    const moving = { pendingFeatures: 26, featureRows: 4_000 };
    expect(labNextMs(moving, false, true)).toBe(LAB_AGAIN_MS);
    expect(labNextMs({ pendingMlFeatures: 3, copiedVersion: 55 }, false, true)).toBe(LAB_AGAIN_MS);
    expect(labNextMs(moving, false, false)).toBeUndefined();
  });

  it('does not loop on owed features that made no headway', () => {
    expect(labNextMs({ pendingFeatures: 26, featureRows: 0 }, false, true)).toBeUndefined();
    expect(labNextMs({ pendingFeatures: 26, featureRows: 0 }, true, true)).toBe(LAB_AWAIT_COPY_MS);
  });

  it('looks every minute while the night copy is awaited, else every ten', () => {
    expect(labNextMs({ pendingFeatures: 0 }, true, true)).toBe(LAB_AWAIT_COPY_MS);
    expect(labNextMs({ pendingFeatures: 0 }, false, true)).toBeUndefined();
    expect(labNextMs(undefined, true, false)).toBeUndefined();
  });
});
