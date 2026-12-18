import type { ConventionCode } from '@tm/domain';

/**
 * What the letters of a strategy number mean (N790, spec Dec 18 P3-11),
 * opened from the Strategy Lab list. A number such as S00417-SD is the record
 * letter S (a Strategy Lab strategy; theories start with T), the sequence,
 * then the asset class and the timeframe letters, read from the convention in
 * effect, so the legend never disagrees with the numbers issued.
 */
export function NumberLegend({
  assetClass,
  timeframe,
  example,
}: {
  assetClass: readonly ConventionCode[];
  timeframe: readonly ConventionCode[];
  /** A number from the list to explain; a made-up one when the list has none. */
  example?: string | null | undefined;
}) {
  const sample = example && /^S\d+-[A-Z]{2}$/.test(example) ? example : 'S00417-SD';
  const [head, letters = ''] = sample.split('-');
  const meaning = (table: readonly ConventionCode[], code: string | undefined) =>
    table.find((c) => c.code === code)?.meaning ?? 'not in the current convention';
  return (
    <details className="relative inline-block" data-testid="number-legend">
      <summary className="cursor-pointer text-sm text-ink-muted underline decoration-dotted underline-offset-2">
        What the number letters mean
      </summary>
      <div className="absolute left-0 z-20 mt-1 w-80 rounded-md border border-line bg-surface p-3 text-sm shadow-lg">
        <p>
          <span className="font-mono">{sample}</span>: {head?.slice(0, 1)} is a Strategy Lab
          strategy (theories start with T), {head?.slice(1)} is its sequence, {letters.slice(0, 1)}{' '}
          is what it trades ({meaning(assetClass, letters[0])}) and {letters.slice(1, 2)} is how
          often it decides ({meaning(timeframe, letters[1])}).
        </p>
        <LegendTable title="Asset class (first letter after the dash)" codes={assetClass} />
        <LegendTable title="Timeframe (second letter)" codes={timeframe} />
        <p className="mt-2 text-xs text-ink-muted">
          The letters come from the rules when the strategy is first saved with instruments and stay
          with the number afterwards.
        </p>
      </div>
    </details>
  );
}

function LegendTable({ title, codes }: { title: string; codes: readonly ConventionCode[] }) {
  return (
    <div className="mt-2">
      <p className="font-medium">{title}</p>
      <dl className="mt-1 grid grid-cols-[2rem_1fr] gap-x-2 gap-y-0.5">
        {codes.map((c) => (
          <div key={c.code} className="contents">
            <dt className="font-mono">{c.code}</dt>
            <dd>{c.meaning}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
