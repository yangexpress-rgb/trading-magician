'use client';

import { STRATEGY_CATEGORIES, STRATEGY_CATEGORY_LABELS } from '@tm/domain';
import { Button } from '@tm/ui';
import type { RuntimeListFilters } from '@/lib/runtime-list';

type Flag = 'activeToday' | 'profitableToday' | 'profitable';

const FLAGS: { key: Flag; label: string; title: string }[] = [
  {
    key: 'activeToday',
    label: 'Active today',
    title: 'Holds a position, or entered, completed or was rejected in today’s session',
  },
  {
    key: 'profitableToday',
    label: 'Profitable today',
    title: 'Today’s return, realized and unrealized, is above zero',
  },
  {
    key: 'profitable',
    label: 'Profitable',
    title: 'Realized P/L since it started is above zero',
  },
];

/**
 * Quick filters on Strategies in execution (N415): toggle buttons by key
 * columns, in the row with List and Cards. They combine with each other and
 * with the column filters, and apply to the cards too.
 */
export function QuickFilters({
  filters,
  onFilters,
}: {
  filters: RuntimeListFilters;
  onFilters: (f: RuntimeListFilters) => void;
}) {
  return (
    <div role="group" aria-label="Quick filters" className="flex flex-wrap gap-1">
      {STRATEGY_CATEGORIES.map((c) => {
        const on = filters.type === c;
        return (
          <Button
            key={c}
            size="sm"
            variant={on ? 'primary' : 'secondary'}
            aria-pressed={on}
            title={`Only ${STRATEGY_CATEGORY_LABELS[c]} strategies`}
            onClick={() => onFilters({ ...filters, type: on ? '' : c })}
          >
            {STRATEGY_CATEGORY_LABELS[c]}
          </Button>
        );
      })}
      {FLAGS.map((f) => (
        <Button
          key={f.key}
          size="sm"
          variant={filters[f.key] ? 'primary' : 'secondary'}
          aria-pressed={filters[f.key]}
          title={f.title}
          onClick={() => onFilters({ ...filters, [f.key]: !filters[f.key] })}
        >
          {f.label}
        </Button>
      ))}
    </div>
  );
}
