import { STRATEGY_CATEGORY_LABELS, type StrategyCategory } from '@tm/domain';
import { Badge } from '@tm/ui';

/**
 * A strategy's type, Options or Stock-ETF (N413, ADR 0126): derived from its
 * definition, never chosen, and shown wherever strategies are listed.
 */
export function StrategyTypeTag({
  category,
  className,
}: {
  category: StrategyCategory;
  className?: string;
}) {
  return (
    <Badge
      tone={category === 'options' ? 'info' : 'neutral'}
      icon={false}
      {...(className ? { className } : {})}
    >
      <span title="Strategy type, from its rules">{STRATEGY_CATEGORY_LABELS[category]}</span>
    </Badge>
  );
}
