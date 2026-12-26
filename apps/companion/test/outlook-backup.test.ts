import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureOutlookSchema } from '../src/lab-outlook';
import {
  backupOutlookRecord,
  copiesToPrune,
  copyName,
  OUTLOOK_BACKUP_FOLDER,
  outlookBackupState,
  outlookCopies,
  restoreOutlookRecord,
} from '../src/outlook-backup';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * Copies of the index outlook's daily record (spec reading 22; owner,
 * 2026-12-18): a copy of its own whenever the record has changed, never
 * written over, 30 daily copies and every month's last one kept, a warning
 * when the newest is too old, and a copy can be put back.
 */

describe('which copies are kept', () => {
  it('names a copy by the New York day and time', () => {
    expect(copyName(new Date('2027-01-12T21:45:07Z'))).toBe('2027-01-12_164507');
    // After midnight UTC it is still the evening before in New York.
    expect(copyName(new Date('2027-01-13T02:10:00Z'))).toBe('2027-01-12_211000');
  });

  it('keeps the newest of each day for 30 days and the newest of every month for good', () => {
    const names = [
      '2026-10-30_164500', // October's last: kept for good
      '2026-11-27_164500',
      '2026-11-30_091200', // the same day's earlier copy goes
      '2026-11-30_164500', // November's last: kept
      '2026-12-10_164500', // more than 30 days before 2027-01-12, not a month's last: goes
      '2026-12-14_164500', // within 30 days: kept
      '2026-12-31_164500',
      '2027-01-12_091200',
      '2027-01-12_164500',
      'notes.txt',
    ];
    expect(copiesToPrune(names, '2027-01-12')).toEqual([
      '2026-11-27_164500',
      '2026-11-30_091200',
      '2026-12-10_164500',
      '2027-01-12_091200',
    ]);
  });
});

describe('copying the record and putting it back', () => {
  let dir: string;
  let home: string;
  let target: string;
  let store: LocalStore;
  let now = new Date('2027-01-12T21:45:00Z');
  const clock = () => now;

  const snapshot = (day: string, kind: 'close' | 'preopen') => store.sql`
    insert into lab.outlook_snapshot (day, snapshot, frozen_at, version, code_version, push, features, context, run)
    values (${day}, ${kind}, ${now}, 'baselines-2027-01-c5', 'index-outlook 5',
            ${store.sql.json({ day })}, ${store.sql.json({ vix: 20.38, r5: -0.0123456789012345 })},
            ${store.sql.json({})}, ${store.sql.json({ lateMinutes: 0 })})`;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-outlook-backup-'));
    await chmod(dir, 0o700);
    home = join(dir, 'home');
    target = join(dir, 'drive');
    store = await startLocalStore({ home, port: await freePort(), password: 'test-password' });
    await ensureOutlookSchema(store.sql);
  }, 120_000);
  afterAll(async () => {
    await store?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('skips a folder that is not there and refuses a cloud-synced one', async () => {
    expect((await backupOutlookRecord(store.sql, home, target, clock)).status).toBe('skipped');
    const synced = '/Users/someone/Library/CloudStorage/GoogleDrive-x/My Drive/TM backup';
    expect((await backupOutlookRecord(store.sql, home, synced, clock)).status).toBe('refused');
  });

  it('writes nothing while the record is empty', async () => {
    await mkdir(target, { recursive: true });
    expect((await backupOutlookRecord(store.sql, home, target, clock)).status).toBe('empty');
    expect(await outlookCopies(target)).toEqual([]);
    expect((await outlookBackupState(store.sql, target, now)).warning).toBeUndefined();
  });

  it('copies the record with its version files, once per change', async () => {
    await store.sql`
      insert into lab.outlook_version (version, code_version, fit_through, params)
      values ('baselines-2027-01-c5', 'index-outlook 5', '2026-12-31', ${store.sql.json({ spx: 0.54 })})`;
    await snapshot('2027-01-13', 'close');
    await mkdir(join(home, 'lab', 'ml', 'outlook', 'versions'), { recursive: true });
    await writeFile(
      join(home, 'lab', 'ml', 'outlook', 'versions', 'baselines-2027-01-c5.json'),
      '{"spx":0.54}',
    );
    expect((await outlookBackupState(store.sql, target, now)).warning).toMatch(/no copy/);

    const first = await backupOutlookRecord(store.sql, home, target, clock);
    expect(first).toMatchObject({ status: 'copied', copy: '2027-01-12_164500', rows: 2 });
    const copy = join(target, OUTLOOK_BACKUP_FOLDER, '2027-01-12_164500');
    expect((await readdir(join(copy, 'tables'))).length).toBe(8);
    expect(await readFile(join(copy, 'versions', 'baselines-2027-01-c5.json'), 'utf8')).toBe(
      '{"spx":0.54}',
    );
    const line = (await readFile(join(copy, 'tables', 'outlook_snapshot.jsonl'), 'utf8')).trim();
    expect(JSON.parse(line)).toMatchObject({
      day: '2027-01-13',
      features: { r5: -0.0123456789012345 },
    });

    // Nothing new: no second copy.
    now = new Date('2027-01-12T21:50:00Z');
    expect((await backupOutlookRecord(store.sql, home, target, clock)).status).toBe('unchanged');
    expect(await outlookCopies(target)).toEqual(['2027-01-12_164500']);

    // The pre-open snapshot the next morning: a copy of its own, and the day before's is kept.
    now = new Date('2027-01-13T14:12:00Z');
    await snapshot('2027-01-13', 'preopen');
    const second = await backupOutlookRecord(store.sql, home, target, clock);
    expect(second).toMatchObject({
      status: 'copied',
      copy: '2027-01-13_091200',
      rows: 3,
      pruned: [],
    });
    expect(await outlookCopies(target)).toEqual(['2027-01-12_164500', '2027-01-13_091200']);
    expect(await outlookBackupState(store.sql, target, now)).toMatchObject({
      copies: 2,
      newest: '2027-01-13_091200',
      rows: 3,
      copiedRows: 3,
    });
  });

  it('a later copy of the same day replaces the earlier one only after it is whole', async () => {
    now = new Date('2027-01-13T21:45:00Z');
    await snapshot('2027-01-14', 'close');
    const r = await backupOutlookRecord(store.sql, home, target, clock);
    expect(r).toMatchObject({ status: 'copied', pruned: ['2027-01-13_091200'] });
    expect(await outlookCopies(target)).toEqual(['2027-01-12_164500', '2027-01-13_164500']);
  });

  it('warns when the newest copy is more than one trading day older than a record that has grown', async () => {
    // Friday evening: the record grew on Thursday and Friday, the drive was away since Wednesday.
    await snapshot('2027-01-15', 'close');
    expect(
      (await outlookBackupState(store.sql, target, new Date('2027-01-14T22:00:00Z'))).warning,
    ).toBeUndefined();
    const friday = await outlookBackupState(store.sql, target, new Date('2027-01-15T22:00:00Z'));
    expect(friday.warning).toMatch(/2027-01-13, more than one trading day old/);
    expect((await outlookBackupState(store.sql, undefined, now)).warning).toMatch(
      /no backup folder/,
    );
  });

  it('keeps the Phase 2 study files whole, and copies again when a ledger grows', async () => {
    now = new Date('2027-01-14T22:00:00Z');
    const model = join(home, 'lab', 'ml', 'outlook', 'model', 'v3');
    await mkdir(model, { recursive: true });
    await writeFile(join(model, 'walk_forward_days-59d034e80658.parquet'), 'PAR1 rows');
    await writeFile(join(model, 'walk_forward_ledger.jsonl'), '{"event":"start"}\n');
    await writeFile(join(model, '.tmp-walk_forward-59d034e80658.json'), 'half written');
    const made = await backupOutlookRecord(store.sql, home, target, clock);
    expect(made.status).toBe('copied');
    const copy = join(target, OUTLOOK_BACKUP_FOLDER, made.copy ?? '');
    expect(
      await readFile(
        join(copy, 'results', 'model', 'v3', 'walk_forward_days-59d034e80658.parquet'),
        'utf8',
      ),
    ).toBe('PAR1 rows');
    const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
    expect(Object.keys(manifest.results).sort()).toEqual([
      'model/v3/walk_forward_days-59d034e80658.parquet',
      'model/v3/walk_forward_ledger.jsonl',
    ]);
    // Unchanged files: no new copy. A ledger line appended: a new copy.
    now = new Date('2027-01-14T22:05:00Z');
    expect((await backupOutlookRecord(store.sql, home, target, clock)).status).toBe('unchanged');
    await writeFile(
      join(model, 'walk_forward_ledger.jsonl'),
      '{"event":"start"}\n{"event":"result"}\n',
    );
    now = new Date('2027-01-14T22:10:00Z');
    expect((await backupOutlookRecord(store.sql, home, target, clock)).status).toBe('copied');
  });

  it('keeps the corrected inputs and their ledger, but not which inputs are in use', async () => {
    const outlook = join(home, 'lab', 'ml', 'outlook');
    await mkdir(join(outlook, 'corrected-1', 'features'), { recursive: true });
    await writeFile(join(outlook, 'corrected-1', 'corrections.json'), '{}');
    await writeFile(join(outlook, 'corrected-1', 'features', 'manifest.json'), '{}');
    await writeFile(join(outlook, 'inputs_ledger.jsonl'), '{"version":"corrected-1"}\n');
    await writeFile(join(outlook, 'inputs.json'), '{"version":"corrected-1"}');
    now = new Date('2027-01-14T22:15:00Z');
    const made = await backupOutlookRecord(store.sql, home, target, clock);
    expect(made.status).toBe('copied');
    const copy = join(target, OUTLOOK_BACKUP_FOLDER, made.copy ?? '');
    const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
    const mine = Object.keys(manifest.results).filter((p) => !p.startsWith('model/'));
    expect(mine.sort()).toEqual([
      'corrected-1/corrections.json',
      'corrected-1/features/manifest.json',
      'inputs_ledger.jsonl',
    ]);
    await rm(join(outlook, 'corrected-1'), { recursive: true });
    await rm(join(outlook, 'inputs.json'));
    await restoreOutlookRecord(store.sql, home, copy);
    expect(await readFile(join(outlook, 'corrected-1', 'corrections.json'), 'utf8')).toBe('{}');
    // Going back to the stored inputs stands: a restored copy never takes a version into use.
    await expect(readFile(join(outlook, 'inputs.json'))).rejects.toThrow(/ENOENT/);
    await rm(join(outlook, 'corrected-1'), { recursive: true });
    await rm(join(outlook, 'inputs_ledger.jsonl'));
  });

  it('puts a copy back into an emptied store without touching rows that are there', async () => {
    now = new Date('2027-01-15T22:00:00Z');
    const made = await backupOutlookRecord(store.sql, home, target, clock);
    const copy = join(target, OUTLOOK_BACKUP_FOLDER, made.copy ?? '');
    const before =
      await store.sql`select day::text, snapshot, frozen_at, features from lab.outlook_snapshot order by 1, 2`;

    // A new computer: the same store without the record, and without the version file.
    await store.sql.unsafe('drop schema lab cascade');
    await ensureOutlookSchema(store.sql);
    await rm(join(home, 'lab', 'ml', 'outlook', 'versions'), { recursive: true });
    await rm(join(home, 'lab', 'ml', 'outlook', 'model'), { recursive: true });
    const back = await restoreOutlookRecord(store.sql, home, copy);
    expect(back).toMatchObject({
      status: 'restored',
      versions: 1,
      results: 2,
      added: { outlook_version: 1, outlook_snapshot: 4 },
    });
    const after =
      await store.sql`select day::text, snapshot, frozen_at, features from lab.outlook_snapshot order by 1, 2`;
    expect(after).toEqual(before);
    // Again: nothing is added twice, and the record still refuses changes.
    expect((await restoreOutlookRecord(store.sql, home, copy)).added).toMatchObject({
      outlook_snapshot: 0,
    });
    await expect(store.sql`delete from lab.outlook_snapshot`).rejects.toThrow(/append-only/);

    // A copy made before the reconciliation table existed still restores, with none of it.
    const manifestPath = join(copy, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    delete manifest.tables.outlook_reconcile;
    await writeFile(manifestPath, JSON.stringify(manifest));
    expect(await restoreOutlookRecord(store.sql, home, copy)).toMatchObject({
      status: 'restored',
      added: { outlook_reconcile: 0, outlook_snapshot: 0 },
    });
    // A copy without an older table is refused.
    delete manifest.tables.outlook_call;
    await writeFile(manifestPath, JSON.stringify(manifest));
    expect(await restoreOutlookRecord(store.sql, home, copy)).toMatchObject({
      status: 'refused',
      note: 'the copy lists no outlook_call',
    });

    // A copy whose file was changed is refused.
    await writeFile(join(copy, 'tables', 'outlook_snapshot.jsonl'), '{}\n');
    expect(await restoreOutlookRecord(store.sql, home, copy)).toMatchObject({ status: 'refused' });
  });
});
