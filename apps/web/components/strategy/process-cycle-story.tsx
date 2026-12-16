'use client';

import type { CycleStory } from '@/lib/process-cycle-story';

/**
 * One cycle's story (brief v0.1 §4.3, N704): Entered, Held, Disposed, Money.
 * Every value comes from `cycleStory`; "—" marks one the run did not record.
 */
export function ProcessCycleStory({ story }: { story: CycleStory }) {
  const e = story.entered;
  return (
    <ol className="grid gap-4 text-sm text-content lg:grid-cols-2">
      <Beat n={1} title="Entered">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          <dt className="text-ink-muted">Decided</dt>
          <dd>{e.decided}</dd>
          <dt className="text-ink-muted">Filled</dt>
          <dd>{e.filled}</dd>
          <dt className="text-ink-muted">Underlying</dt>
          <dd>{e.underlying}</dd>
          <dt className="text-ink-muted">Credit</dt>
          <dd>{e.credit}</dd>
          <dt className="text-ink-muted">Reserve at the decision</dt>
          <dd>{e.reserveAtDecision}</dd>
          <dt className="text-ink-muted">Reserve held</dt>
          <dd>{e.reserveHeld}</dd>
        </dl>
        <p className="text-ink-muted">{e.rule}</p>
        {e.ivGate && <p>{e.ivGate}</p>}
        {e.entryChecks.length > 0 && (
          <ul aria-label="Entry conditions at the decision">
            {e.entryChecks.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        <table className="w-full text-left text-xs">
          <caption className="sr-only">Legs at entry</caption>
          <thead className="text-ink-muted">
            <tr>
              <th className="pr-2 font-normal">Contract</th>
              <th className="pr-2 font-normal">Side</th>
              <th className="pr-2 text-right font-normal">Delta</th>
              <th className="pr-2 font-normal">Days to expiry</th>
              <th className="text-right font-normal">Fill</th>
            </tr>
          </thead>
          <tbody>
            {e.legs.map((l) => (
              <tr key={l.contract}>
                <td className="pr-2">{l.contract}</td>
                <td className="pr-2">{l.side}</td>
                <td className="pr-2 text-right tabular-nums">{l.delta}</td>
                <td className="pr-2">{l.dte}</td>
                <td className="text-right tabular-nums">{l.fill}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Beat>
      <Beat n={2} title="Held">
        <ul className="space-y-1">
          {story.held.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </Beat>
      <Beat n={3} title="Disposed">
        <p className="font-medium">{story.disposed.label}</p>
        <ul className="space-y-1">
          {story.disposed.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </Beat>
      <Beat n={4} title="Money">
        <table className="w-full text-left text-xs">
          <caption className="sr-only">Each leg&apos;s result</caption>
          <tbody>
            {story.money.legs.map((l) => (
              <tr key={l.contract}>
                <td className="pr-2">{l.contract}</td>
                <td className="pr-2">
                  {l.entry} → {l.exit}
                </td>
                <td className="text-right tabular-nums">{l.result}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          <dt className="text-ink-muted">Slippage</dt>
          <dd>{story.money.slippage}</dd>
          <dt className="text-ink-muted">Cycle net</dt>
          <dd className="font-medium">{story.money.net}</dd>
          <dt className="text-ink-muted">Equity</dt>
          <dd>{story.money.equity}</dd>
        </dl>
      </Beat>
    </ol>
  );
}

function Beat({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="space-y-2 rounded-md border border-line p-3">
      <h5 className="text-sm font-semibold">
        {n} · {title}
      </h5>
      {children}
    </li>
  );
}
