import { SETUP_JOBS, type LabStatusPush } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import {
  backupWarning,
  changeRows,
  dataRows,
  hostCards,
  jobRows,
  lastClosedSession,
  switchRows,
  type SetupInputs,
} from './setup-view';
import { input, now, state } from './setup-view.fixtures';

describe('Patterns › Setup rows (N909)', () => {
  it('has a row for every registry job, judged from the schedule', () => {
    const rows = jobRows(input());
    expect(rows).toHaveLength(SETUP_JOBS.length);
    const row = (id: string) => rows.find((r) => r.id === id);
    // The 9:10 run of Monday has not happened at 10:00: Late.
    expect(row('outlook.preopen')).toMatchObject({ status: 'late', when: 'Trading days, 9:10 AM' });
    // The store finished its night at 23:05 New York on Sunday: in time.
    expect(row('store.nightly')?.status).toBe('ok');
    expect(row('store.price-check')).toMatchObject({ status: 'ok' });
    expect(row('studio.checkin')?.status).toBe('ok');
    expect(row('outlook.evening')).toMatchObject({ status: 'off', next: { text: '—' } });
    expect(row('railway.runtimes')).toMatchObject({ status: 'ok', next: { text: 'All the time' } });
    // Nothing reports Railway's backup yet.
    expect(row('railway.backup')?.status).toBe('unknown');
  });

  it("shows the night's options as a job of their own, Failed when their last try was (N992)", () => {
    const withOptions = (ok: boolean, error: string | null) => {
      const s = state();
      const payload = {
        ...s.store!.payload!,
        nightOptions: {
          startedAt: '2026-12-28T04:06:00.000Z',
          endedAt: '2026-12-28T04:56:00.000Z',
          ok,
          error,
        },
      };
      const rows = jobRows(input({ state: { ...s, store: { ...s.store!, payload } } }));
      return rows.find((r) => r.id === 'store.night-options');
    };
    expect(jobRows(input()).find((r) => r.id === 'store.night-options')?.last?.result).toContain(
      'no run of its own reported yet',
    );
    expect(withOptions(true, null)).toMatchObject({ status: 'ok', last: { seconds: 3000 } });
    expect(withOptions(false, 'option_chains: not answered in time')).toMatchObject({
      status: 'failed',
      last: { result: 'option_chains: not answered in time' },
    });
  });

  it('shows an open alert as Failed, and Railway rows Late when the worker is silent', () => {
    const open = jobRows(
      input({ state: state({ alerts: { store_update_late: '2026-12-28T11:00:00.000Z' } }) }),
    );
    expect(open.find((r) => r.id === 'alert.store-update-late')).toMatchObject({
      status: 'failed',
      alertSince: '2026-12-28T11:00:00.000Z',
    });
    const silent = jobRows(
      input({
        state: state({ heartbeats: [{ service: 'worker', beatAt: '2026-12-28T14:00:00Z' }] }),
      }),
    );
    expect(silent.find((r) => r.id === 'railway.runtimes')?.status).toBe('late');
  });

  it("takes the Studio's report over the app's own knowledge", () => {
    const report = {
      madeAt: '2026-12-28T14:55:00.000Z',
      startedAt: '2026-12-27T14:57:00.000Z',
      jobs: [
        {
          id: 'studio.lab-copy',
          start: '2026-12-28T04:30:00.000Z',
          end: '2026-12-28T04:35:00.000Z',
          ok: true,
          result: 'store version 42',
        },
      ],
      switches: [
        { id: 'outlook.fit', value: 'corrected-1', since: '2026-12-27T05:02:00.000Z' },
        { id: 'lab.copy', value: 'on', since: null },
      ],
      data: [
        {
          id: 'ml_backup',
          note: "No backup folder is set: there is no copy outside the Studio's own disk.",
        },
      ],
      disk: { freeBytes: 500e9, totalBytes: 2e12 },
    };
    const s = state();
    const i = input({ state: { ...s, studio: { ...s.studio!, report, reportAt: report.madeAt } } });
    expect(jobRows(i).find((r) => r.id === 'studio.lab-copy')).toMatchObject({
      status: 'ok',
      last: { seconds: 300, result: 'store version 42' },
    });
    const sw = switchRows(i);
    expect(sw.find((x) => x.id === 'outlook.fit')).toMatchObject({
      value: 'Corrected inputs (corrected-1)',
      other: 'The stored inputs',
    });
    expect(sw.find((x) => x.id === 'backtests.runs_on')?.value).toBe('Mac Studio');
    expect(sw.find((x) => x.id === 'lab.members')?.value).toBe('Not reported by the Studio');
    expect(hostCards(i).studio).toMatchObject({ state: 'online', disk: '500.0 GB free of 2.0 TB' });
    expect(backupWarning(dataRows(i))).toMatch(/no backup outside/);
  });

  it('says what is not reported yet, and flags data the registry does not hold', () => {
    const sw = switchRows(input());
    expect(sw.find((x) => x.id === 'outlook.fit')?.value).toBe(
      "Comes with the Studio's next restart",
    );
    const data = dataRows(input());
    expect(data.find((d) => d.id === 'store.daily')).toMatchObject({
      firstDay: '2016-01-04',
      lastDay: '2026-12-24',
      version: 'store v42',
      behind: false,
    });
    expect(data.find((d) => d.id === 'store.minute')?.note).toMatch(/does not report this one yet/);
    expect(data.find((d) => d.id === 'store.surprise')).toMatchObject({ unregistered: true });
  });

  it('marks daily data that stops before the last closed session', () => {
    expect(lastClosedSession(now)).toBe('2026-12-24');
    // After Monday's close, Thursday's bars are behind.
    const evening = new Date('2026-12-28T22:00:00Z');
    expect(lastClosedSession(evening)).toBe('2026-12-28');
    const lab: SetupInputs['lab'] = {
      madeAt: '2026-12-28T21:50:00.000Z',
      receivedAt: '2026-12-28T21:50:01.000Z',
      status: {
        bars: { firstDay: '2016-01-04', lastDay: '2026-12-24', symbols: 900, rows: 2e6, behind: 0 },
        features: {
          firstDay: '2016-03-01',
          lastDay: '2026-12-24',
          rows: 1e6,
          columns: 120,
          pending: 0,
          rankedTo: '2026-12-24',
          families: [],
        },
        host: { version: '0.4.0', platform: 'darwin-arm64', dataBytes: null },
        libraryVersion: 3,
      } as unknown as LabStatusPush,
    };
    const rows = dataRows(input({ now: evening, lab }));
    expect(rows.find((d) => d.id === 'lab.bars')?.behind).toBe(true);
    expect(rows.find((d) => d.id === 'lab.labels')?.behind).toBe(false);
  });

  it('shows no key, token or path with a user name', () => {
    const text = JSON.stringify([jobRows(input()), dataRows(input()), switchRows(input())]);
    expect(text).not.toMatch(/\/Users\/|tma_|password/i);
  });

  it("marks the outlook's frozen tables in the owner's words, and ml_v1 as it is", () => {
    const data = dataRows(input());
    for (const id of ['outlook.features-v1', 'outlook.features-v2', 'outlook.corrected-1'])
      expect(data.find((d) => d.id === id)?.note).toMatch(
        /^Never rewritten; changes are new versions\./,
      );
    const ml = data.find((d) => d.id === 'lab.ml-files');
    expect(ml?.name).toBe('ML feature store ml_v1');
    expect(ml?.note).toMatch(/Not frozen/);
  });

  it("shows a job's kept runs, Railway's own run times, store sizes and recent changes (N911)", () => {
    const i = input();
    const runs = {
      'railway.backup': [
        {
          start: '2026-12-28T07:30:05.000Z',
          end: '2026-12-28T07:31:10.000Z',
          ok: true,
          result: 'uploaded, 5 bytes',
        },
      ],
    };
    const changes = [
      {
        at: '2026-12-28T14:00:00.000Z',
        kind: 'switch' as const,
        what: 'lab.copy',
        from: 'on',
        to: 'off',
      },
      {
        at: '2026-12-27T16:43:00.000Z',
        kind: 'restart' as const,
        what: 'studio',
        from: '83eb814086e021c053b3e80da6bea1ddd48f239c',
        to: '996ac677ca1119d3296720a952a97ccce3795d0d',
      },
    ];
    const withRuns = { ...i, state: { ...i.state, runs, changes } };
    const backup = jobRows(withRuns).find((j) => j.id === 'railway.backup');
    expect(backup?.history).toHaveLength(1);
    expect(backup?.history[0]?.seconds).toBe(65);
    expect(backup?.last?.result).toBe('uploaded, 5 bytes');
    expect(backup?.status).not.toBe('unknown');
    const rows = changeRows(withRuns.state);
    expect(rows[1]).toMatchObject({ kind: 'Restart', from: '83eb8140', to: '996ac677' });
    expect(rows[0]?.kind).toBe('Switch');
  });
});
