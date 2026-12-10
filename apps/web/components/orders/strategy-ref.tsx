import Link from 'next/link';
import type { ReactNode } from 'react';
import { strategyExecutionPath } from '@/lib/execution-tabs';

/** "S00001-SD Name": the strategy's own number with its name, for plain text (N246). */
export function strategyLabel(s: { strategyName: string; strategyNumber: string | null }) {
  return s.strategyNumber ? `${s.strategyNumber} ${s.strategyName}` : s.strategyName;
}

/**
 * A strategy as Orders shows it (N246): its S number (ADR 0066) before its name,
 * linked to the strategy. Strategies without a number show the name alone.
 */
export function StrategyRef({
  strategyId,
  strategyName,
  strategyNumber,
  href,
  className,
  children,
}: {
  strategyId: string;
  strategyName: string;
  strategyNumber: string | null;
  href?: string;
  className?: string;
  children?: ReactNode;
}) {
  const content = (
    <>
      {strategyNumber && (
        <>
          <span className="whitespace-nowrap font-mono text-xs">{strategyNumber}</span>{' '}
        </>
      )}
      <span>{strategyName}</span>
      {children}
    </>
  );
  if (!strategyId) return <span className={className}>{content}</span>;
  return (
    <Link href={href ?? `/strategy-lab/${strategyId}`} className={className ?? 'underline'}>
      {content}
    </Link>
  );
}

/**
 * A strategy on a phone card, linked as the desktop lists link it (N674): the
 * S number opens the strategy's execution page, the name opens Strategy Lab.
 * A strategy without a number shows its name alone, to Strategy Lab.
 */
export function StrategyNumberRef({
  strategyId,
  strategyName,
  strategyNumber,
  className,
}: {
  strategyId: string;
  strategyName: string;
  strategyNumber: string | null;
  className?: string;
}) {
  if (!strategyId)
    return <span className={className}>{strategyLabel({ strategyName, strategyNumber })}</span>;
  return (
    <span className={className}>
      {strategyNumber && (
        <>
          <Link
            href={strategyExecutionPath(strategyId)}
            title={`${strategyNumber}: positions, cycles and results`}
            className="whitespace-nowrap font-mono text-xs underline"
          >
            {strategyNumber}
          </Link>{' '}
        </>
      )}
      <Link href={`/strategy-lab/${strategyId}`} className="underline">
        {strategyName}
      </Link>
    </span>
  );
}
