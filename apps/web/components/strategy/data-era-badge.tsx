import { IEX_ERA_LABEL, IEX_ERA_TEXT, type BacktestDataEra } from '@tm/backtest';
import { Badge } from '@tm/ui';

/** N634: marks a back test run before the SIP switch; nothing for later runs. */
export function DataEraBadge({ era }: { era: BacktestDataEra | undefined }) {
  if (era !== 'iex') return null;
  return (
    <span title={IEX_ERA_TEXT} aria-label={`${IEX_ERA_LABEL}: ${IEX_ERA_TEXT}`}>
      <Badge tone="warn">{IEX_ERA_LABEL}</Badge>
    </span>
  );
}
