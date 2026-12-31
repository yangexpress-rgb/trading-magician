import type { TwinReport } from '@tm/db';
import { Badge, Table, Td, Th } from '@tm/ui';

/**
 * N963 (v5 §4 measure 4): a live run's dry run beside its Alpaca paper twin,
 * day by day. Decisions and orders are compared, never fills; the dry run's
 * fills are simulated (instant).
 */
export function DryRunTwin({ report }: { report: TwinReport }) {
  return (
    <section aria-labelledby={`twin-${report.runtimeId}`} className="space-y-2">
      <h2 id={`twin-${report.runtimeId}`} className="section-title">
        Dry run against the paper twin
      </h2>
      <p className="text-sm text-ink-muted">
        {report.twinRuntimeId
          ? 'This live dry run is compared with the same strategy running on Alpaca paper. Fills in the dry run are simulated fills (instant); only decisions and orders are compared.'
          : 'No paper twin is running: start this strategy on Alpaca paper too, so the dry run has something to be compared with.'}
      </p>
      <p className="text-sm text-content">
        {report.cleanDays} of 5 clean trading days, {report.entries}{' '}
        {report.entries === 1 ? 'entry' : 'entries'}, {report.exits}{' '}
        {report.exits === 1 ? 'exit' : 'exits'}.{' '}
        {report.ready ? <Badge tone="ok">Ready for live</Badge> : <Badge>Not ready yet</Badge>}
      </p>
      {report.days.length > 0 && (
        <Table label="Dry run against the paper twin by day">
          <thead>
            <tr>
              <Th>Day</Th>
              <Th>Dry run</Th>
              <Th>Paper twin</Th>
              <Th>Differences</Th>
            </tr>
          </thead>
          <tbody>
            {[...report.days].reverse().map((d) => (
              <tr key={d.day}>
                <Td>
                  {d.day}
                  {!d.finished ? ' (not counted)' : d.clean ? ' (clean)' : ''}
                </Td>
                <Td>{d.dryRun.length}</Td>
                <Td>{d.twin.length}</Td>
                <Td>
                  {d.differences.length === 0
                    ? 'None'
                    : d.differences
                        .map(
                          (x) =>
                            `${x.key}: dry run ${x.dryRun}, twin ${x.twin}${x.explained ? ` (explained: ${x.explained})` : ''}`,
                        )
                        .join('; ')}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}
