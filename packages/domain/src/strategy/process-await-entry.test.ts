import { describe, expect, it } from 'vitest';
import { awaitsEntry, processReach, targetWords } from './process';
import {
  releaseWaiting,
  resolveTracks,
  startTracks,
  trackWaitWords,
  waitingTracks,
} from './process-run';
import type { StrategyDefinition } from './schema';
import { context, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_PUT_LEG_ID } from './wheel';

/** N734: an outcome that waits for the Entry conditions, then starts again at Block 1. */

const ctx = context({ optionsTradingEnabled: true });
const wheel = () =>
  newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730 });

function waiting(withCondition: boolean): StrategyDefinition {
  const def = wheel();
  def.process!.blocks = def.process!.blocks.map((b) =>
    b.id === WHEEL_CALL_LEG_ID
      ? { ...b, on: { ...b.on, assigned: { kind: 'awaitEntry' } } }
      : { ...b, on: { ...b.on, expired: { kind: 'awaitEntry' } } },
  );
  if (withCondition)
    def.entry.condition = {
      ...def.entry.condition,
      children: [
        {
          kind: 'comparison',
          id: 'c1',
          left: {
            kind: 'market',
            id: 'm1',
            instrumentId: STOCK_A,
            field: 'close',
            interval: '1d',
            adjustment: 'split_and_dividend',
            session: 'regular',
            offset: 0,
          },
          operator: 'gt',
          right: { kind: 'constant', id: 'k1', value: '1' },
        },
      ],
    };
  return def;
}

describe('Wait for Entry conditions (N734)', () => {
  it('needs an Entry condition to wait for', () => {
    const r = validateStrategy(waiting(false), ctx);
    const e = r.errors.filter((x) => x.code === 'process_await_no_condition');
    expect(e.map((x) => x.message)).toEqual([
      'Add an Entry condition to wait for',
      'Add an Entry condition to wait for',
    ]);
    expect(validateStrategy(waiting(true), ctx).errors.map((x) => x.code)).not.toContain(
      'process_await_no_condition',
    );
  });

  it('says when Entry conditions are set but never read', () => {
    const def = waiting(true);
    def.process!.blocks = wheel().process!.blocks;
    expect(validateStrategy(def, ctx).warnings.map((w) => w.code)).toContain(
      'process_entry_condition_unread',
    );
    expect(validateStrategy(waiting(true), ctx).warnings.map((w) => w.code)).not.toContain(
      'process_entry_condition_unread',
    );
  });

  it('starts every unit waiting, and leads back to Block 1', () => {
    const def = waiting(true);
    expect(awaitsEntry(def)).toBe(true);
    expect(awaitsEntry(wheel())).toBe(false);
    const tracks = startTracks(def, '2026-01-02T15:00:00Z');
    expect(waitingTracks(tracks)).toHaveLength(1);
    expect(trackWaitWords(def, tracks[0]!)).toMatch(/^waiting for the Entry conditions/);
    expect(waitingTracks(releaseWaiting(tracks))).toHaveLength(0);
    expect(startTracks(wheel(), 'x')[0]?.waiting).toBeUndefined();
    expect(targetWords(def, { kind: 'awaitEntry' })).toBe(
      'wait for Entry conditions, then start again',
    );
    // The call called away waits, so a lot-less unit can still reach Block 1.
    expect(processReach(def).reached).toContainEqual({ blockId: WHEEL_PUT_LEG_ID, holding: false });
  });

  it('moves a unit whose put expired to Block 1, waiting', () => {
    const def = waiting(true);
    const [t] = releaseWaiting(startTracks(def, '2026-01-02T15:00:00Z'));
    const r = resolveTracks({
      def,
      tracks: [{ ...t!, open: { attempt: 1, slot: 0 } }],
      sales: [
        {
          blockId: WHEEL_PUT_LEG_ID,
          attempt: 1,
          contracts: 1,
          closes: [{ kind: 'expired', contracts: 1 }],
        },
      ],
      working: () => false,
      assetFilled: () => 0,
      at: '2026-01-17T21:00:00Z',
    });
    expect(r.moves).toEqual([
      expect.objectContaining({ toBlockId: WHEEL_PUT_LEG_ID, awaitEntry: true, repeat: false }),
    ]);
    expect(r.tracks[0]).toMatchObject({ blockId: WHEEL_PUT_LEG_ID, waiting: true });
    expect(r.tracks[0]?.open).toBeUndefined();
  });
});
