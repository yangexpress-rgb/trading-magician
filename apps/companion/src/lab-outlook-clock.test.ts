import { HOST_WATCH } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { OUTLOOK_CLOCK } from './lab-outlook-clock';

/** The silent-host alert keeps its own copy of the run times (N810): the two must not drift. */
describe('the times the ML host is watched at', () => {
  it("are the outlook clock's own", () => {
    const watched = [
      HOST_WATCH.preopenBeforeOpenMin,
      HOST_WATCH.precloseBeforeCloseMin,
      HOST_WATCH.outcomeAfterCloseMin,
      HOST_WATCH.eveningAfterOpenMin,
    ];
    expect(watched).toEqual([
      OUTLOOK_CLOCK.preopenBeforeOpenMin,
      OUTLOOK_CLOCK.precloseBeforeCloseMin,
      OUTLOOK_CLOCK.eveningAfterCloseMin,
      OUTLOOK_CLOCK.eveningFreezeAfterOpenMin,
    ]);
    expect(watched).toEqual([20, 10, 31, 720]);
  });
});
