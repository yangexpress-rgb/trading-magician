import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Alert, Badge, Card } from '@tm/ui';
import type { ReactNode } from 'react';
import {
  STATUS_LABEL,
  STATUS_TONE,
  type ChangeRow,
  type DataRow,
  type HostCards,
  type JobRow,
  type SwitchRow,
} from '@/lib/setup-view';

/**
 * Patterns › Setup's sections (N909, spec §3.1–3.4, §4). Each table is a table from the `sm`
 * breakpoint up and a list of cards on a phone, with the status and "when" on the card's face.
 */

const NY = 'America/New_York';

function timeFormatter(locale: string) {
  const prefs: DisplayPreferences = { timeZone: NY, locale };
  return (iso: string | null | undefined, fallback = '—') =>
    iso
      ? formatDateTime(iso, prefs, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : fallback;
}

const shortDay = (d: string | null) =>
  d
    ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      })
    : '—';

const took = (s: number | null) =>
  s === null
    ? ''
    : s < 60
      ? `${s} s`
      : s < 3600
        ? `${Math.round(s / 60)} min`
        : `${(s / 3600).toFixed(1)} h`;

function Section({
  id,
  title,
  hint,
  collapsed,
  open,
  children,
}: {
  id: string;
  title: string;
  /** What a closed section still says, e.g. how many jobs are late. */
  hint?: string;
  /** Closed until opened (the owner, 2026-12-27). */
  collapsed?: boolean;
  /** Opened for a link to one of its rows (N911). */
  open?: boolean;
  children: ReactNode;
}) {
  if (!collapsed)
    return (
      <Card aria-labelledby={`${id}-heading`}>
        <h2 id={`${id}-heading`} className="section-title mb-3">
          {title}
        </h2>
        {children}
      </Card>
    );
  return (
    <Card aria-labelledby={`${id}-heading`}>
      <details data-section={id} open={open || undefined}>
        <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id={`${id}-heading`} className="section-title inline">
            {title}
          </h2>
          {hint && <span className="text-sm text-ink-muted">{hint}</span>}
        </summary>
        <div className="mt-3">{children}</div>
      </details>
    </Card>
  );
}

/** A part of a section, closed until opened, with what it still says when closed. */
function Part({
  title,
  hint,
  open,
  children,
}: {
  title: string;
  hint?: string;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="mb-3 last:mb-0" data-part={title} open={open || undefined}>
      <summary className="cursor-pointer py-1">
        <h3 className="inline text-sm font-semibold">{title}</h3>
        {hint && <span className="ml-2 text-xs text-ink-muted">{hint}</span>}
      </summary>
      <div className="mt-1">{children}</div>
    </details>
  );
}

/** "12 jobs · 1 late, 2 failed": the count and what needs a look. */
function jobsHint(rows: JobRow[]): string {
  const count = (s: JobRow['status']) => rows.filter((j) => j.status === s).length;
  const look = (['failed', 'late'] as const)
    .map((s) => [count(s), STATUS_LABEL[s].toLowerCase()] as const)
    .filter(([c]) => c > 0)
    .map(([c, l]) => `${c} ${l}`);
  return [`${rows.length} ${rows.length === 1 ? 'job' : 'jobs'}`, look.join(', ')]
    .filter(Boolean)
    .join(' · ');
}

/** A job's last runs (N911), opened from its row. */
function History({ job, at }: { job: JobRow; at: (iso: string | null | undefined) => string }) {
  if (!job.history.length) return null;
  return (
    <details className="mt-1" data-history={job.id}>
      <summary className="cursor-pointer text-xs text-accent">
        Last {job.history.length} {job.history.length === 1 ? 'run' : 'runs'}
      </summary>
      <ol className="mt-1 space-y-0.5 text-xs">
        {job.history.map((r) => (
          <li key={r.start} className="flex flex-wrap gap-x-2">
            <span className="tabular-nums">{at(r.start)}</span>
            {r.seconds !== null && <span className="text-ink-muted">{took(r.seconds)}</span>}
            <span className={r.ok === false ? 'text-danger' : 'text-ink-muted'}>
              {r.ok === null ? 'running' : r.ok ? (r.result ?? 'done') : (r.result ?? 'failed')}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function StatusBadge({ status }: { status: JobRow['status'] }) {
  return <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>;
}

const th = 'px-2 py-1.5 text-left text-xs font-medium text-ink-muted';
const td = 'px-2 py-2 align-top text-sm text-content';

export function SetupView({
  hosts,
  jobs,
  data,
  switches,
  changes,
  rules,
  backupWarning,
  reportAt,
  labUnreachable,
  locale,
  now,
  focus,
}: {
  hosts: HostCards;
  jobs: JobRow[];
  data: DataRow[];
  switches: SwitchRow[];
  changes: ChangeRow[];
  rules: readonly string[];
  backupWarning: string | null;
  reportAt: string | null;
  labUnreachable: boolean;
  locale: string;
  now: string;
  /** A job's or data set's registry id, from a link on another page (N911): its section opens. */
  focus?: string | undefined;
}) {
  const at = timeFormatter(locale);
  const groups = [...new Set(jobs.map((j) => j.group))];
  const lastRun = (j: JobRow) =>
    j.last
      ? [
          j.last.start || j.last.end ? at(j.last.start ?? j.last.end) : null,
          took(j.last.seconds) || null,
        ]
          .filter(Boolean)
          .join(', ')
      : 'No run reported';
  const nextRun = (j: JobRow) => ('at' in j.next ? at(j.next.at) : j.next.text);
  const studio = hosts.studio;
  return (
    <div className="space-y-4" data-testid="setup-view" data-now={now}>
      {!reportAt && (
        <Alert tone="info">
          The Studio has not sent its setup report yet: it starts with the companion&apos;s next
          restart. Until then, rows show what the app itself has from the Studio.
        </Alert>
      )}
      {labUnreachable && (
        <Alert tone="warn">
          Research storage isn&apos;t reachable right now, so Pattern Lab&apos;s rows are empty.
        </Alert>
      )}

      {/* 3.1 Where things run */}
      <Section id="where" title="Where things run">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-md border border-line p-3" data-testid="host-studio">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-medium">Mac Studio</h3>
              <Badge tone={studio.state === 'online' ? 'ok' : 'warn'}>
                {studio.state === 'online'
                  ? 'Online'
                  : studio.state === 'offline'
                    ? 'Offline'
                    : 'Never seen'}
              </Badge>
            </div>
            <dl className="mt-2 space-y-1 text-sm">
              <div>
                <dt className="inline text-ink-muted">Last check-in: </dt>
                <dd className="inline">{at(studio.seenAt)}</dd>
              </div>
              <div>
                <dt className="inline text-ink-muted">Companion: </dt>
                <dd className="inline">
                  {studio.version ?? '—'}
                  {studio.commit ? `, code ${studio.commit}` : ''}
                  {studio.since ? `, since ${at(studio.since)}` : ''}
                </dd>
              </div>
              <div>
                <dt className="inline text-ink-muted">Disk: </dt>
                <dd className="inline">{studio.disk ?? 'Comes with its next restart'}</dd>
              </div>
            </dl>
          </div>
          <div className="rounded-md border border-line p-3" data-testid="host-railway">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-medium">Railway</h3>
              <Badge tone={hosts.railway.workerUp ? 'ok' : 'warn'}>
                {hosts.railway.workerUp ? 'Worker up' : 'Worker silent'}
              </Badge>
            </div>
            <dl className="mt-2 space-y-1 text-sm">
              <div>
                <dt className="inline text-ink-muted">Version: </dt>
                <dd className="inline">
                  {hosts.railway.commit ? `code ${hosts.railway.commit}` : 'local'}
                </dd>
              </div>
              <div>
                <dt className="inline text-ink-muted">Worker heartbeat: </dt>
                <dd className="inline">{at(hosts.railway.workerBeat)}</dd>
              </div>
            </dl>
          </div>
          <div className="rounded-md border border-line p-3" data-testid="host-backtests">
            <h3 className="font-medium">Back tests run on</h3>
            <p className="mt-2 text-sm">
              <span className="font-medium text-content">{hosts.runsOn.value}</span>
              {hosts.runsOn.since ? ` since ${at(hosts.runsOn.since)}` : ''}
            </p>
          </div>
        </div>
      </Section>

      {/* 3.2 Scheduled jobs */}
      <Section
        id="jobs"
        title="Scheduled jobs"
        collapsed
        open={jobs.some((j) => j.id === focus)}
        hint={jobsHint(jobs)}
      >
        {groups.map((g) => {
          const rows = jobs.filter((j) => j.group === g);
          return (
            <Part key={g} title={g} hint={jobsHint(rows)} open={rows.some((j) => j.id === focus)}>
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full border-collapse" aria-label={`${g} jobs`}>
                  <thead>
                    <tr className="border-b border-line">
                      <th className={th}>Job</th>
                      <th className={th}>Runs on</th>
                      <th className={th}>When</th>
                      <th className={th}>Last run</th>
                      <th className={th}>Next run</th>
                      <th className={th}>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((j) => (
                      <tr
                        key={j.id}
                        id={`job-${j.id}`}
                        className={`border-b border-line/60${j.id === focus ? ' bg-accent/10' : ''}`}
                        data-status={j.status}
                      >
                        <td className={td} title={j.id}>
                          <div className="font-medium">{j.name}</div>
                          <div className="text-xs text-ink-muted">{j.what}</div>
                        </td>
                        <td className={td}>{j.machine}</td>
                        <td className={td}>{j.when}</td>
                        <td className={td}>
                          <div>{lastRun(j)}</div>
                          {j.last?.result && (
                            <div className="text-xs text-ink-muted">{j.last.result}</div>
                          )}
                          {j.alertSince && (
                            <div className="text-xs text-danger">
                              Alert open since {at(j.alertSince)}
                            </div>
                          )}
                          <History job={j} at={at} />
                        </td>
                        <td className={td}>{nextRun(j)}</td>
                        <td className={td}>
                          <StatusBadge status={j.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <ul className="space-y-2 sm:hidden" aria-label={`${g} jobs`}>
                {rows.map((j) => (
                  <li
                    key={j.id}
                    className="rounded-md border border-line p-3"
                    data-status={j.status}
                  >
                    <details>
                      <summary className="cursor-pointer list-none">
                        <div className="flex items-start justify-between gap-2">
                          <span className="font-medium">{j.name}</span>
                          <StatusBadge status={j.status} />
                        </div>
                        <div className="mt-1 text-xs text-ink-muted">
                          {j.machine} · {j.when}
                        </div>
                      </summary>
                      <dl className="mt-2 space-y-1 text-sm">
                        <div className="text-xs text-ink-muted">{j.what}</div>
                        <div>
                          <dt className="inline text-ink-muted">Last run: </dt>
                          <dd className="inline">{lastRun(j)}</dd>
                        </div>
                        {j.last?.result && (
                          <div className="text-xs text-ink-muted">{j.last.result}</div>
                        )}
                        {j.alertSince && (
                          <div className="text-xs text-danger">
                            Alert open since {at(j.alertSince)}
                          </div>
                        )}
                        <div>
                          <dt className="inline text-ink-muted">Next run: </dt>
                          <dd className="inline">{nextRun(j)}</dd>
                        </div>
                      </dl>
                      <History job={j} at={at} />
                    </details>
                  </li>
                ))}
              </ul>
            </Part>
          );
        })}
        <Part title="Rules that affect when jobs run" hint={`${rules.length} rules`}>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {rules.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </Part>
      </Section>

      {/* 3.3 Data */}
      <Section
        id="data"
        title="Data"
        collapsed
        open={data.some((d) => d.id === focus)}
        hint={[
          `${data.length} data sets`,
          data.some((d) => d.behind) ? `${data.filter((d) => d.behind).length} behind` : null,
          backupWarning ? 'no backup outside the Studio' : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        {backupWarning && <Alert tone="warn">{backupWarning}</Alert>}
        <div className="hidden overflow-x-auto sm:block">
          <table className="w-full border-collapse" aria-label="Data sets">
            <thead>
              <tr className="border-b border-line">
                <th className={th}>Data</th>
                <th className={th}>Where</th>
                <th className={th}>Covers</th>
                <th className={th}>How much</th>
                <th className={th}>Updated</th>
                <th className={th}>Version</th>
                <th className={th}>Used by</th>
              </tr>
            </thead>
            <tbody>
              {data.map((d) => (
                <tr
                  key={d.id}
                  id={`data-${d.id}`}
                  className={`border-b border-line/60${d.id === focus ? ' bg-accent/10' : ''}`}
                  data-behind={d.behind || undefined}
                >
                  <td className={td} title={d.id}>
                    <div className="font-medium">{d.name}</div>
                    {d.behind && <Badge tone="warn">Behind</Badge>}
                    {d.note && <div className="text-xs text-ink-muted">{d.note}</div>}
                  </td>
                  <td className={td}>{d.where}</td>
                  <td className={td}>
                    {d.firstDay || d.lastDay
                      ? `${shortDay(d.firstDay)} to ${shortDay(d.lastDay)}`
                      : '—'}
                  </td>
                  <td className={td}>{d.howMuch ?? '—'}</td>
                  <td className={td}>
                    <div>{at(d.updatedAt)}</div>
                    {d.updatedBy && (
                      <a className="text-xs underline" href={`#job-${d.updatedBy.id}`}>
                        {d.updatedBy.name}
                      </a>
                    )}
                  </td>
                  <td className={td}>{d.version ?? '—'}</td>
                  <td className={td}>{d.usedBy}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="space-y-2 sm:hidden" aria-label="Data sets">
          {data.map((d) => (
            <li key={d.id} className="rounded-md border border-line p-3">
              <div className="flex items-start justify-between gap-2">
                <span className="font-medium">{d.name}</span>
                {d.behind && <Badge tone="warn">Behind</Badge>}
              </div>
              <div className="mt-1 text-xs text-ink-muted">
                {d.where} ·{' '}
                {d.firstDay || d.lastDay
                  ? `${shortDay(d.firstDay)} to ${shortDay(d.lastDay)}`
                  : 'no dates'}
              </div>
              <dl className="mt-2 space-y-1 text-sm">
                {d.howMuch && <div>{d.howMuch}</div>}
                <div>
                  <dt className="inline text-ink-muted">Updated: </dt>
                  <dd className="inline">
                    {at(d.updatedAt)}
                    {d.updatedBy ? ` by ${d.updatedBy.name}` : ''}
                  </dd>
                </div>
                {d.version && (
                  <div>
                    <dt className="inline text-ink-muted">Version: </dt>
                    <dd className="inline">{d.version}</dd>
                  </div>
                )}
                <div>
                  <dt className="inline text-ink-muted">Used by: </dt>
                  <dd className="inline">{d.usedBy}</dd>
                </div>
                {d.note && <div className="text-xs text-ink-muted">{d.note}</div>}
              </dl>
            </li>
          ))}
        </ul>
      </Section>

      {/* 3.4 Choices in force */}
      <Section id="switches" title="Choices in force" collapsed hint={`${switches.length} choices`}>
        <div className="hidden overflow-x-auto sm:block">
          <table className="w-full border-collapse" aria-label="Choices in force">
            <thead>
              <tr className="border-b border-line">
                <th className={th}>Choice</th>
                <th className={th}>Set to</th>
                <th className={th}>Since</th>
                <th className={th}>The other choice</th>
              </tr>
            </thead>
            <tbody>
              {switches.map((s) => (
                <tr key={s.id} className="border-b border-line/60">
                  <td className={td} title={s.id}>
                    {s.name}
                  </td>
                  <td className={`${td} ${s.missing ? 'text-ink-muted' : 'font-medium'}`}>
                    {s.value}
                  </td>
                  <td className={td}>{at(s.since)}</td>
                  <td className={td}>{s.other}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="space-y-2 sm:hidden" aria-label="Choices in force">
          {switches.map((s) => (
            <li key={s.id} className="rounded-md border border-line p-3 text-sm">
              <div className="text-ink-muted">{s.name}</div>
              <div className={s.missing ? 'text-ink-muted' : 'font-medium'}>{s.value}</div>
              <div className="mt-1 text-xs text-ink-muted">
                {s.since ? `Since ${at(s.since)} · ` : ''}Other: {s.other}
              </div>
            </li>
          ))}
        </ul>
      </Section>

      {/* 3.5 Recent changes (N911) */}
      <Section
        id="changes"
        title="Recent changes"
        collapsed
        hint={changes.length ? `${changes.length} newest` : 'none noted yet'}
      >
        {changes.length === 0 ? (
          <p className="text-sm text-ink-muted">
            No restart, install or switch noted yet: they are noted from now on, as the hosts report
            them.
          </p>
        ) : (
          <>
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full border-collapse" aria-label="Recent changes">
                <thead>
                  <tr className="border-b border-line">
                    <th className={th}>When</th>
                    <th className={th}>Change</th>
                    <th className={th}>What</th>
                    <th className={th}>From</th>
                    <th className={th}>To</th>
                  </tr>
                </thead>
                <tbody>
                  {changes.map((c) => (
                    <tr key={`${c.kind}-${c.what}-${c.at}`} className="border-b border-line/60">
                      <td className={td}>{at(c.at)}</td>
                      <td className={td}>{c.kind}</td>
                      <td className={td}>{c.what}</td>
                      <td className={td}>{c.from ?? '—'}</td>
                      <td className={`${td} font-medium`}>{c.to ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="space-y-2 sm:hidden" aria-label="Recent changes">
              {changes.map((c) => (
                <li
                  key={`${c.kind}-${c.what}-${c.at}`}
                  className="rounded-md border border-line p-3 text-sm"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-medium">{c.what}</span>
                    <span className="text-xs text-ink-muted">{c.kind}</span>
                  </div>
                  <div className="mt-1 text-xs text-ink-muted">
                    {at(c.at)} · {c.from ?? '—'} → {c.to ?? '—'}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </Section>
    </div>
  );
}
