import type { SetupState } from '@tm/db';
import {
  addDays,
  isTradingDay,
  jobStatus,
  labHostState,
  nextDue,
  nyDate,
  plainLine,
  regularSession,
  SETUP_DATA_WHERE,
  SETUP_DATASETS,
  FROZEN_MARK,
  SETUP_JOB_GROUPS,
  SETUP_JOBS,
  SETUP_SWITCHES,
  SETUP_USE_LABEL,
  setupJob,
  whenText,
  type LabStatusPush,
  type SetupDataset,
  type SetupJob,
  type SetupJobRun,
  type SetupJobStatus,
  clockText,
  STUDIO_TIMING_DEFAULTS,
  type StudioTiming,
} from '@tm/domain';

/**
 * Patterns › Setup's rows (N909, spec patterns_setup_tab_spec_v1 §3.1–3.4), worked out from the
 * registry and what the hosts reported: the Studio's check-in and its report, the market store's
 * coverage summary, Pattern Lab's status, the outlook record and the worker's heartbeat. Pure, so
 * the page and its tests read the same thing.
 */

export interface SetupInputs {
  state: SetupState;
  lab: { madeAt: string; receivedAt: string; status: LabStatusPush } | null;
  railway: { commit: string | null };
  runner: { runsOn: 'railway' | 'studio'; changedAt: string | null };
  /** Code constants every deploy carries (backtest-studio.ts). */
  code: { studioBars: readonly string[]; minutesFrom: string; optionsOnStudio: boolean };
  /** N949: the owner's job times; without them the defaults. */
  timing?: StudioTiming;
  now: Date;
}

/** N949: the "When" line of the jobs whose time the owner sets, from the setting. */
export function timedWhen(id: string, t: StudioTiming): string | null {
  switch (id) {
    case 'studio.lab-second-read':
      return `Trading days from ${clockText(t.eveningAt)}, in the Pattern Lab data pass (Evening prices)`;
    case 'studio.lab-copy':
      return `After each finished night update, in the Pattern Lab data pass (Night prices, from ${clockText(t.nightAt)})`;
    case 'studio.intraday-refresh':
      return `After the night's copy, starts from ${clockText(t.nightAt)} until ${clockText(t.intradayUntil)} (Night prices)`;
    case 'studio.discovery':
      return `Every 5 minutes; up to ${t.discoverySlots} ${t.discoverySlots === 1 ? 'run' : 'runs'} side by side`;
    default:
      return null;
  }
}

export const STATUS_LABEL: Record<SetupJobStatus, string> = {
  ok: 'OK',
  running: 'Running',
  late: 'Late',
  failed: 'Failed',
  off: 'Off',
  unknown: 'Not reported',
};

export const STATUS_TONE: Record<SetupJobStatus, 'ok' | 'info' | 'warn' | 'danger' | 'neutral'> = {
  ok: 'ok',
  running: 'info',
  late: 'warn',
  failed: 'danger',
  off: 'neutral',
  unknown: 'neutral',
};

export interface JobRow {
  id: string;
  name: string;
  what: string;
  machine: string;
  group: string;
  when: string;
  last: {
    start: string | null;
    end: string | null;
    seconds: number | null;
    result: string | null;
  } | null;
  /** An ISO time, or words ("All the time", "With …"). */
  next: { at: string } | { text: string };
  status: SetupJobStatus;
  /** An open alert, for alert rows. */
  alertSince?: string;
  /** N911: its last runs, newest first, as the hosts kept them (at most 14). */
  history: {
    start: string;
    end: string | null;
    seconds: number | null;
    ok: boolean | null;
    result: string | null;
  }[];
}

interface Found extends SetupJobRun {
  result: string | null;
}

const MACHINE = { studio: 'Mac Studio', railway: 'Railway' } as const;
const WORKER_ALIVE_MS = 3 * 60_000;

const ran = (at: string | null | undefined, result: string | null, ok = true): Found | null =>
  at ? { start: at, end: at, ok, result } : null;

const day = (d: string) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });

/** The last session whose close has passed: where daily data should reach. */
export function lastClosedSession(now: Date): string {
  let d = nyDate(now);
  for (let i = 0; i < 15; i++) {
    const s = regularSession(d);
    if (s && Date.parse(s.close) <= now.getTime()) return d;
    d = addDays(d, -1);
  }
  return d;
}

/** What the cloud itself knows of a job's last run, for jobs the Studio's report does not carry. */
function fromCloud(job: SetupJob, input: SetupInputs): Found | null {
  const { state, lab } = input;
  const store = state.store?.payload ?? null;
  const prices = store?.prices ?? null;
  const snap = (kind: string) => state.outlook.snapshots.find((s) => s.snapshot === kind);
  switch (job.id) {
    case 'studio.checkin':
      return ran(
        state.studio?.seenAt,
        state.studio
          ? `Companion ${state.studio.version ?? '?'}${state.studio.commit ? `, code ${state.studio.commit.slice(0, 8)}` : ''}`
          : null,
      );
    case 'studio.lab':
      return lab
        ? ran(
            lab.madeAt,
            lab.status.bars.lastDay
              ? `Bars to ${day(lab.status.bars.lastDay)}, features to ${lab.status.features.lastDay ? day(lab.status.features.lastDay) : 'none yet'}`
              : 'No bars yet',
          )
        : null;
    case 'studio.ml-features': {
      const m = lab?.status.mlStore;
      if (!m) return null;
      const end = new Date(Date.parse(m.ranAt)).toISOString();
      const start =
        m.seconds !== null ? new Date(Date.parse(m.ranAt) - m.seconds * 1000).toISOString() : end;
      return {
        start,
        end,
        ok: m.ok,
        result: m.ok
          ? `Files through ${m.through ? day(m.through) : '?'}${m.rowDropPct !== null && m.rowDropPct > 0 ? `, ${m.rowDropPct}% fewer rows than the day before` : ''}`
          : plainLine(m.error ?? 'The build did not finish'),
      };
    }
    case 'store.nightly':
      if (!state.store) return null;
      return ran(
        prices?.checkedAt ?? state.store.receivedAt,
        `Store version ${state.store.storeVersion}, data through ${state.store.dataThrough ? day(state.store.dataThrough) : '?'}`,
      );
    case 'store.price-check': {
      if (!prices) return null;
      const daily = prices.daily;
      const passed = prices.known?.tolerance?.passed ?? prices.differing === 0;
      return {
        start: prices.checkedAt,
        end: prices.checkedAt,
        ok: prices.failed ? false : passed,
        result: prices.failed
          ? plainLine(prices.failed)
          : `${daily.bars.toLocaleString('en-US')} daily bars of ${daily.stocks} stocks compared, ${prices.differing} differ${prices.known?.tolerance ? `; ${plainLine(prices.known.tolerance.line, 120)}` : ''}`,
      };
    }
    case 'store.night-options': {
      const o = store?.nightOptions;
      if (!o) return null;
      return {
        start: o.startedAt,
        end: o.endedAt,
        ok: o.ok,
        result: o.ok ? 'Done' : plainLine(o.error ?? 'A part of it failed'),
      };
    }
    case 'outlook.preopen':
    case 'outlook.preclose':
    case 'outlook.evening': {
      const kind = {
        'outlook.preopen': 'preopen',
        'outlook.preclose': 'preclose',
        'outlook.evening': 'close',
      }[job.id];
      const s = snap(kind);
      return s ? ran(s.frozenAt, `For the ${day(s.day)} session`) : null;
    }
    case 'outlook.outcome':
      return state.outlook.outcome
        ? ran(state.outlook.outcome.receivedAt, `${day(state.outlook.outcome.day)} recorded`)
        : null;
    default:
      return null;
  }
}

function workerBeat(state: SetupState): string | null {
  return state.heartbeats.find((h) => h.service === 'worker')?.beatAt ?? null;
}

export function jobRows(input: SetupInputs): JobRow[] {
  const { state, now } = input;
  const timing = input.timing ?? STUDIO_TIMING_DEFAULTS;
  const report = state.studio?.report ?? null;
  const reported = new Map((report?.jobs ?? []).map((j) => [j.id, j]));
  const beat = workerBeat(state);
  const workerUp = beat !== null && now.getTime() - Date.parse(beat) < WORKER_ALIVE_MS;
  const found = new Map<string, Found | null>();

  const find = (job: SetupJob): Found | null => {
    if (found.has(job.id)) return found.get(job.id) ?? null;
    let f: Found | null = null;
    const own = reported.get(job.id);
    const cloud = fromCloud(job, input);
    // N911: the run history the hosts write themselves (Railway's loops, backup and trainer).
    const h = state.runs[job.id]?.[0];
    const kept: Found | null = h
      ? { start: h.start, end: h.end, ok: h.ok, running: h.end === null, result: h.result }
      : null;
    const at = (x: Found | null | undefined) => (x ? (x.end ?? x.start ?? '') : '');
    const newest = [own ? { ...own } : null, cloud, kept]
      .filter((x): x is Found => x !== null)
      .sort((a, b) => at(b).localeCompare(at(a)))[0];
    if (own?.running) f = { ...own };
    else if (newest && job.source.kind !== 'alert') f = newest;
    else if (job.source.kind === 'worker')
      f = beat
        ? {
            start: beat,
            end: beat,
            ok: true,
            result: workerUp
              ? 'The worker is running; this loop sends no run times of its own yet'
              : 'The worker has not checked in',
          }
        : null;
    else if (job.source.kind === 'alert') {
      const since = state.alerts[job.source.rule];
      const seen = kept?.end ?? kept?.start ?? beat;
      f = seen
        ? {
            start: kept?.start ?? seen,
            end: seen,
            ok: since ? false : true,
            result: since ? 'Alert open' : 'No alert open',
          }
        : null;
    } else if (job.schedule.kind === 'with') {
      const parent = setupJob(job.schedule.job);
      const p = parent ? find(parent) : null;
      f = p
        ? { ...p, result: `Runs inside “${parent?.name}”; no run of its own reported yet` }
        : null;
    }
    found.set(job.id, f);
    return f;
  };

  return SETUP_JOBS.map((job) => {
    const f = find(job);
    let status = jobStatus(job.schedule, f, now, timing);
    if (job.off) status = 'off';
    // Railway's loops are as alive as the worker.
    if ((job.source.kind === 'worker' || job.source.kind === 'alert') && f && !workerUp)
      status = 'late';
    if (job.source.kind === 'alert' && f?.ok === false) status = 'failed';
    const next: JobRow['next'] = job.off
      ? { text: '—' }
      : job.schedule.kind === 'always'
        ? { text: 'All the time' }
        : job.schedule.kind === 'with'
          ? { text: `With “${setupJob(job.schedule.job)?.name ?? job.schedule.job}”` }
          : job.schedule.kind === 'note'
            ? { text: 'In its own window' }
            : (() => {
                const at = nextDue(job.schedule, now, f, timing);
                return at === null ? { text: '—' } : { at: new Date(at).toISOString() };
              })();
    const seconds =
      f?.start && f.end
        ? Math.max(0, Math.round((Date.parse(f.end) - Date.parse(f.start)) / 1000))
        : null;
    const alertSince = job.source.kind === 'alert' ? state.alerts[job.source.rule] : undefined;
    return {
      id: job.id,
      name: job.name,
      what: job.what,
      machine: MACHINE[job.machine],
      group: SETUP_JOB_GROUPS.find((g) => g.id === job.group)?.label ?? job.group,
      when: timedWhen(job.id, timing) ?? whenText(job.schedule, now, timing),
      last: job.off
        ? { start: null, end: null, seconds: null, result: job.off }
        : f
          ? { start: f.start, end: f.end, seconds, result: f.result ? plainLine(f.result) : null }
          : null,
      next,
      status,
      ...(alertSince ? { alertSince } : {}),
      history: (state.runs[job.id] ?? []).map((r) => ({
        start: r.start,
        end: r.end,
        seconds: r.end
          ? Math.max(0, Math.round((Date.parse(r.end) - Date.parse(r.start)) / 1000))
          : null,
        ok: r.ok,
        result: r.result ? plainLine(r.result) : null,
      })),
    };
  });
}

export interface DataRow {
  id: string;
  name: string;
  where: string;
  firstDay: string | null;
  lastDay: string | null;
  howMuch: string | null;
  updatedAt: string | null;
  updatedBy: { id: string; name: string } | null;
  version: string | null;
  usedBy: string;
  behind: boolean;
  note: string | null;
  /** In the host's report but not in the registry: the registry missed it. */
  unregistered?: boolean;
}

const n = (x: number) => x.toLocaleString('en-US');
const bytes = (b: number) =>
  b >= 1e12
    ? `${(b / 1e12).toFixed(1)} TB`
    : b >= 1e9
      ? `${(b / 1e9).toFixed(1)} GB`
      : `${Math.round(b / 1e6)} MB`;

export function dataRows(input: SetupInputs): DataRow[] {
  const { state, lab, now } = input;
  const store = state.store?.payload ?? null;
  const report = state.studio?.report ?? null;
  const closed = lastClosedSession(now);
  const rows: DataRow[] = [];
  const base = (d: SetupDataset) => {
    const by = d.updatedBy ? setupJob(d.updatedBy) : undefined;
    return {
      id: d.id,
      name: d.name,
      where: SETUP_DATA_WHERE[d.where],
      updatedBy: by ? { id: by.id, name: by.name } : null,
      usedBy: d.usedBy.map((u) => SETUP_USE_LABEL[u]).join(', ') || '—',
    };
  };
  for (const d of SETUP_DATASETS) {
    let r: Omit<DataRow, keyof ReturnType<typeof base> | 'behind'> = {
      firstDay: null,
      lastDay: null,
      howMuch: null,
      updatedAt: null,
      version: null,
      note: null,
    };
    const s = d.source;
    if (s.kind === 'store') {
      const ds = store?.datasets.find((x) => x.id === s.dataset);
      r = ds
        ? {
            firstDay: ds.firstDay,
            lastDay: ds.lastDay,
            howMuch: `${n(ds.symbols)} ${s.dataset === 'index_history' ? 'series' : 'symbols'}, ${n(ds.rows)} rows${ds.bytes != null ? `, ${bytes(ds.bytes)} on disk` : ''}`,
            updatedAt: ds.updatedAt,
            version: ds.version ?? (state.store ? `store v${state.store.storeVersion}` : null),
            note: ds.note ? plainLine(ds.note) : null,
          }
        : {
            ...r,
            note: state.store
              ? 'The market store does not report this one yet.'
              : 'The market store has not reported.',
          };
    } else if (s.kind === 'lab') {
      const st = lab?.status;
      if (!st) r = { ...r, note: 'Pattern Lab has not reported.' };
      else if (s.part === 'bars')
        r = {
          firstDay: st.bars.firstDay,
          lastDay: st.bars.lastDay,
          howMuch: `${n(st.bars.symbols)} symbols, ${n(st.bars.rows)} rows${st.host.dataBytes ? `; ${bytes(st.host.dataBytes)} on disk with features` : ''}`,
          updatedAt: lab.madeAt,
          version: null,
          note: st.bars.behind ? `${n(st.bars.behind)} current members behind` : null,
        };
      else if (s.part === 'features')
        r = {
          firstDay: st.features.firstDay,
          lastDay: st.features.lastDay,
          howMuch: `${n(st.features.columns)} features, ${n(st.features.rows)} rows`,
          updatedAt: lab.madeAt,
          version: `library v${st.libraryVersion}`,
          note: st.features.pending ? `${n(st.features.pending)} symbols catching up` : null,
        };
      else if (s.part === 'ranks')
        r = {
          firstDay: st.features.firstDay,
          lastDay: st.features.rankedTo,
          howMuch: `${n(st.features.families.filter((f) => f.kind === 'rank').reduce((a, f) => a + f.columns, 0))} rank columns`,
          updatedAt: lab.madeAt,
          version: `library v${st.libraryVersion}`,
          note: null,
        };
      else if (s.part === 'labels')
        r = {
          firstDay: null,
          lastDay: st.mlStore?.labelsThrough ?? null,
          howMuch: null,
          updatedAt: st.mlStore?.ranAt ?? null,
          version: st.mlStore?.version ?? null,
          note: 'Label rows never change once written.',
        };
      else
        r = st.mlStore
          ? {
              firstDay: null,
              lastDay: st.mlStore.through,
              howMuch:
                st.mlStore.rowsLastDay !== null
                  ? `${n(st.mlStore.rowsLastDay)} rows on the last day`
                  : null,
              updatedAt: st.mlStore.ranAt,
              version: st.mlStore.version,
              note: st.mlStore.ok ? null : 'The last build did not finish.',
            }
          : { ...r, note: 'No build reported yet.' };
    } else if (s.kind === 'report') {
      const x = report?.data.find((y) => y.id === s.id);
      r = x
        ? {
            firstDay: x.firstDay ?? null,
            lastDay: x.lastDay ?? null,
            howMuch: x.rows != null ? `${n(x.rows)} rows` : x.bytes != null ? bytes(x.bytes) : null,
            updatedAt: x.updatedAt ?? null,
            version: x.version ?? r.version,
            note: x.note ? plainLine(x.note) : null,
          }
        : {
            ...r,
            note: report
              ? 'The Studio does not report this one yet.'
              : "Comes with the Studio's next restart.",
          };
    } else if (s.kind === 'outlook') {
      const rec = state.outlook.record;
      r = {
        firstDay: rec.firstDay,
        lastDay: rec.lastDay,
        howMuch: `${n(rec.rows)} snapshots`,
        updatedAt:
          state.outlook.snapshots
            .map((x) => x.receivedAt)
            .sort()
            .at(-1) ?? null,
        version: null,
        note: 'Sessions the outlook was made for; the Studio keeps the full record.',
      };
    } else r = { ...r, note: s.why };
    const behind = Boolean(d.daily && r.lastDay && r.lastDay < closed && isTradingDay(closed));
    const standing = d.frozen ? FROZEN_MARK : (d.note ?? null);
    const note = [standing, r.note].filter(Boolean).join(' ') || null;
    rows.push({ ...base(d), ...r, note, behind });
  }
  // What the store reports that the registry does not hold.
  for (const ds of store?.datasets ?? []) {
    if (SETUP_DATASETS.some((d) => d.source.kind === 'store' && d.source.dataset === ds.id))
      continue;
    rows.push({
      id: `store.${ds.id}`,
      name: ds.label,
      where: SETUP_DATA_WHERE.store,
      firstDay: ds.firstDay,
      lastDay: ds.lastDay,
      howMuch: `${n(ds.symbols)} symbols, ${n(ds.rows)} rows`,
      updatedAt: ds.updatedAt,
      updatedBy: { id: 'store.nightly', name: 'Nightly market-data update' },
      version: ds.version ?? null,
      usedBy: '—',
      behind: false,
      note: 'Reported by the store but not in the registry.',
      unregistered: true,
    });
  }
  return rows;
}

export interface SwitchRow {
  id: string;
  name: string;
  value: string;
  since: string | null;
  other: string;
  /** Reported by nothing yet. */
  missing?: boolean;
}

export function switchRows(input: SetupInputs): SwitchRow[] {
  const report = input.state.studio?.report ?? null;
  return SETUP_SWITCHES.map((sw) => {
    const label = (v: string) => sw.choices.find((c) => c.value === v)?.label ?? v;
    const other = (v: string) =>
      sw.choices
        .filter((c) => c.value !== v)
        .map((c) => c.label)
        .join(' or ') || '—';
    let value: string | null = null;
    let since: string | null = null;
    if (sw.id === 'backtests.runs_on') {
      value = input.runner.runsOn;
      since = input.runner.changedAt;
    } else if (sw.id === 'backtests.studio_bars') value = input.code.studioBars.join(', ');
    else if (sw.id === 'backtests.minutes_from') {
      const from = input.code.minutesFrom;
      return {
        id: sw.id,
        name: sw.name,
        value: day(from),
        since: null,
        other: 'Set in the code; changes with a deploy',
      };
    } else if (sw.id === 'backtests.options_on_studio')
      value = input.code.optionsOnStudio ? 'yes' : 'no';
    else {
      const x = report?.switches.find((s) => s.id === sw.id);
      if (x) {
        value = x.value;
        since = x.since;
      }
    }
    if (value === null)
      return {
        id: sw.id,
        name: sw.name,
        value: report ? 'Not reported by the Studio' : "Comes with the Studio's next restart",
        since: null,
        other: sw.choices.map((c) => c.label).join(' or ') || '—',
        missing: true,
      };
    if (sw.choices.length === 0)
      return { id: sw.id, name: sw.name, value, since, other: 'Any number the owner sets' };
    return { id: sw.id, name: sw.name, value: label(value), since, other: other(value) };
  });
}

export interface HostCards {
  studio: {
    state: 'online' | 'offline' | 'never';
    seenAt: string | null;
    version: string | null;
    commit: string | null;
    since: string | null;
    disk: string | null;
  };
  railway: { commit: string | null; workerBeat: string | null; workerUp: boolean };
  runsOn: { value: string; since: string | null };
}

export function hostCards(input: SetupInputs): HostCards {
  const st = input.state.studio;
  const seen = st ? ([st.seenAt, st.usedAt].filter(Boolean).sort().at(-1) ?? null) : null;
  const disk = st?.report?.disk;
  const beat = workerBeat(input.state);
  return {
    studio: {
      state: labHostState(seen ? new Date(seen) : null, input.now),
      seenAt: seen,
      version: st?.version ?? null,
      commit: st?.commit ? st.commit.slice(0, 8) : null,
      since: st?.report?.startedAt ?? null,
      disk: disk ? `${bytes(disk.freeBytes)} free of ${bytes(disk.totalBytes)}` : null,
    },
    railway: {
      commit: input.railway.commit ? input.railway.commit.slice(0, 8) : null,
      workerBeat: beat,
      workerUp: beat !== null && input.now.getTime() - Date.parse(beat) < WORKER_ALIVE_MS,
    },
    runsOn: {
      value: input.runner.runsOn === 'studio' ? 'Mac Studio' : 'Railway',
      since: input.runner.changedAt,
    },
  };
}

/** The warning line §3.3 asks for: no backup outside the Studio's own disk. */
export function backupWarning(rows: DataRow[]): string | null {
  const notes = rows.filter((r) => r.id.startsWith('backup.')).map((r) => r.note ?? '');
  if (notes.some((x) => /no copy outside|No backup folder/.test(x)))
    return "There is no backup outside the Mac Studio's own disk for some of its data (see Backup rows).";
  if (rows.find((r) => r.id === 'backup.store')?.note)
    return "The market store reports no backup of its own: its data has no copy outside the Mac Studio's disk that the app knows of.";
  return null;
}

export interface ChangeRow {
  at: string;
  kind: string;
  what: string;
  from: string | null;
  to: string | null;
}

const HOST_NAME: Record<string, string> = {
  studio: "Mac Studio's companion",
  store: 'Market store',
  railway: 'Railway (web app and worker)',
};

/** A commit as the page shows it: its first 8 characters; other values as they are. */
const shown = (v: string | null) =>
  v === null ? null : /^[0-9a-f]{40,64}$/.test(v) ? v.slice(0, 8) : plainLine(v, 120);

/** Section 3.5 (N911): the last restarts, installs and switches, newest first. */
export function changeRows(state: SetupState): ChangeRow[] {
  return state.changes.map((c) => {
    const sw = c.kind === 'switch' ? SETUP_SWITCHES.find((x) => x.id === c.what) : undefined;
    const label = (v: string | null) =>
      v === null ? null : (sw?.choices.find((x) => x.value === v)?.label ?? shown(v));
    return {
      at: c.at,
      kind: { restart: 'Restart', install: 'Install', switch: 'Switch' }[c.kind],
      what:
        c.kind === 'switch'
          ? (SETUP_SWITCHES.find((x) => x.id === c.what)?.name ?? c.what)
          : (HOST_NAME[c.what] ?? c.what),
      from: sw ? label(c.from) : shown(c.from),
      to: sw ? label(c.to) : shown(c.to),
    };
  });
}
