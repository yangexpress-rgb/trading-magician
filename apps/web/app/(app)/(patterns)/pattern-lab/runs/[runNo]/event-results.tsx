import type { LabEventRunResult } from '@tm/domain';
import { labDay } from '@tm/domain';
import { Badge, Card, Table, Td, Th } from '@tm/ui';
import Link from 'next/link';

const n = (x: number) => x.toLocaleString('en-US');

/**
 * An "After an event I choose" run's result (design v3 §4, step 1, N968): the verdict sentence,
 * the count line and the event list with chart links. The paths, both yardsticks and the tally
 * come with step 2.
 */
export function EventResults({ result }: { result: LabEventRunResult }) {
  const c = result.count;
  return (
    <>
      <Card className="space-y-3" data-testid="lab-event-result">
        <h2 className="section-title">Results</h2>
        <p className="text-base font-semibold" data-testid="lab-event-verdict">
          {result.verdict.text}
        </p>
        <p className="text-sm" data-testid="lab-event-count">
          {n(c.events)} event{c.events === 1 ? '' : 's'}, {n(c.apart)} kept apart by the window,{' '}
          {c.years} year{c.years === 1 ? '' : 's'} covered
          {c.firstDay && c.lastDay ? ` (${labDay(c.firstDay)} to ${labDay(c.lastDay)})` : ''}, on{' '}
          {n(c.instruments)} instrument{c.instruments === 1 ? '' : 's'}. Needed: at least{' '}
          {n(c.minimum.events)} in at least {c.minimum.years} years.{' '}
          {c.enough ? <Badge tone="ok">Enough</Badge> : <Badge tone="warn">Too few</Badge>}
        </p>
      </Card>
      <details
        className="rounded-lg border border-line bg-surface p-4"
        data-testid="lab-event-list"
      >
        <summary className="cursor-pointer text-sm font-semibold">
          Event list ({n(result.list.length)}
          {result.list.length < c.events ? ` of ${n(c.events)}` : ''})
        </summary>
        <div className="mt-3 max-h-[32rem] overflow-auto">
          <Table label="Events">
            <thead>
              <tr>
                <Th>Event bar</Th>
                <Th>Instrument</Th>
                <Th>Buy fills at the open of</Th>
                <Th>Chart</Th>
              </tr>
            </thead>
            <tbody>
              {result.list.map((e) => (
                <tr key={`${e.symbol}-${e.day}`}>
                  <Td>{labDay(e.day)}</Td>
                  <Td>{e.symbol}</Td>
                  <Td>{e.entryDay ? labDay(e.entryDay) : 'after the search period'}</Td>
                  <Td>
                    <Link
                      className="underline"
                      href={`/research?symbol=${encodeURIComponent(e.symbol)}&date=${e.day}`}
                    >
                      Open
                    </Link>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      </details>
      {result.notes.length > 0 && (
        <details
          className="rounded-lg border border-line bg-surface p-4"
          data-testid="lab-event-notes"
        >
          <summary className="cursor-pointer text-sm font-semibold">Data notes</summary>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
            {result.notes.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

/** The event run's lines under Advanced. */
export function EventAdvanced({ result }: { result: LabEventRunResult }) {
  return (
    <>
      <dt className="text-ink-muted">Engine</dt>
      <dd>{result.engine}</dd>
      <dt className="text-ink-muted">Bars worked out</dt>
      <dd>
        {n(result.count.bars)}; true on {n(result.count.trueBars)}; could not be worked out on{' '}
        {n(result.count.unknownBars)}
      </dd>
      <dt className="text-ink-muted">Run time</dt>
      <dd>
        {result.seconds.total} s (reading bars {result.seconds.load} s)
      </dd>
    </>
  );
}
