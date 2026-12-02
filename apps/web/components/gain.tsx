import { formatSignedMoney } from '@/lib/backtest-text';
import { formatPercent } from '@/lib/chart-history';
import { Signed } from './signed';

/**
 * A holding's gain or loss on what was paid (N515): "+$12.40" and "+1.23%",
 * green above zero and red below, "—" without a price.
 */
export function GainMoney({ value }: { value: string | null }) {
  if (value === null) return <span className="text-ink-muted">—</span>;
  return <Signed value={value}>{formatSignedMoney(value)}</Signed>;
}

export function GainPct({ value }: { value: string | null }) {
  if (value === null) return <span className="text-ink-muted">—</span>;
  return <Signed value={value}>{formatPercent(Number(value))}</Signed>;
}
