import {
  ivGateCheck,
  ivGateNeeds,
  processBlocks,
  type OptionSignal,
  type StrategyDefinition,
} from '@tm/domain';
import { Badge, Card } from '@tm/ui';

/**
 * P2 (N566, ADR 0154): an options process's IV percentile gate and where it
 * stands now for the underlying, so a warm-up or a missing stretch shows
 * before Start. The reading is the one the next decision would use.
 */
export function IvGateCard({
  definition,
  signal,
  symbol,
}: {
  definition: StrategyDefinition;
  signal: OptionSignal | undefined;
  symbol: string;
}) {
  const gated = processBlocks(definition).filter((b) => b.block.ivGate);
  if (gated.length === 0) return null;
  const pct = signal?.values.iv_percentile_252d;
  return (
    <Card aria-labelledby="iv-gate-heading" className="mb-6">
      <h2 id="iv-gate-heading" className="section-title">
        IV percentile range
      </h2>
      <p className="mt-1 text-sm">
        {signal ? (
          <>
            Latest stored reading for {symbol}:{' '}
            <span className="text-content">
              {pct === null || pct === undefined
                ? 'unknown'
                : (Math.round(pct * 10) / 10).toString()}
            </span>{' '}
            on {signal.asOfDate}, over {signal.ivHistoryDays} days of IV history (it needs 120).
          </>
        ) : (
          <>No stored reading for {symbol} in the last 5 trading days: the gate reads unknown.</>
        )}
      </p>
      <ul className="mt-2 space-y-1 text-sm">
        {gated.map((b) => {
          const gate = b.block.ivGate;
          if (!gate) return null;
          const r = ivGateCheck(gate, signal, symbol);
          return (
            <li key={b.block.id}>
              <Badge tone={r.pass ? 'ok' : 'warn'} icon={false} className="mr-2">
                {r.pass
                  ? 'Open'
                  : r.unknown
                    ? 'Unknown: sits out'
                    : r.outside === 'above'
                      ? 'Above: sits out'
                      : 'Below: sits out'}
              </Badge>
              Block {b.index + 1} needs {ivGateNeeds(gate)}.
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
