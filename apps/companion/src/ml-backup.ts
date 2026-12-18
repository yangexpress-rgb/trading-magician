import { cp, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * A local copy of the ML feature store's Parquet files (Yong 2026-12-18): after
 * each build that wrote something, `lab/ml/ml_v1` is copied to a folder he
 * chooses (an external drive), keeping the copy before as `ml_v1.prev`. Never a
 * cloud-synced folder and never the Research Store: the files hold price-derived
 * data that stays on his own disks. Off until a folder is set.
 *
 * Copy to `ml_v1.new`, then `ml_v1` → `ml_v1.prev` and `ml_v1.new` → `ml_v1`, so
 * a copy cut short never replaces a whole one. A folder that isn't there (a
 * drive not plugged in) skips the copy with a note.
 */

export const ML_BACKUP_ENV = 'TM_ML_BACKUP_DIR';
export const ML_BACKUP_MARKER = 'tm-ml-backup.json';

/** Folders that sync to a cloud service, refused as backup places. */
const SYNCED = [
  /\/Library\/Mobile Documents\//i, // iCloud Drive
  /\/Library\/CloudStorage\//i, // Google Drive, Dropbox, OneDrive, Box (File Provider)
  /\/(Google Drive|My Drive|Dropbox|OneDrive|iCloud Drive|Box)(\/|$)/i,
];

export function backupRefusal(dir: string, home = homedir()): string | null {
  const full = resolve(dir.replace(/^~(?=$|\/)/, home));
  if (SYNCED.some((re) => re.test(`${full}/`)))
    return `${full} looks like a cloud-synced folder; choose a local or external drive`;
  return null;
}

export interface MlBackupResult {
  status: 'copied' | 'skipped' | 'refused' | 'failed';
  note: string;
  dir?: string;
  seconds?: number;
}

/** Copies `<source>/ml_v1` into `dir`, keeping one previous copy. */
export async function backupMlStore(
  source: string,
  dir: string,
  now: () => Date = () => new Date(),
): Promise<MlBackupResult> {
  const refused = backupRefusal(dir);
  if (refused) return { status: 'refused', note: refused };
  const target = resolve(dir.replace(/^~(?=$|\/)/, homedir()));
  try {
    const s = await stat(target);
    if (!s.isDirectory())
      return { status: 'skipped', note: `${target} is not a folder`, dir: target };
  } catch {
    return {
      status: 'skipped',
      note: `${target} is not there (drive not plugged in?)`,
      dir: target,
    };
  }
  const from = join(source, 'ml_v1');
  try {
    await stat(join(from, 'manifest.json'));
  } catch {
    return { status: 'skipped', note: 'no ml_v1 build yet', dir: target };
  }
  const started = now().getTime();
  const fresh = join(target, 'ml_v1.new');
  const current = join(target, 'ml_v1');
  const prev = join(target, 'ml_v1.prev');
  try {
    await rm(fresh, { recursive: true, force: true });
    await mkdir(fresh, { recursive: true });
    await cp(from, fresh, { recursive: true, preserveTimestamps: true });
    await rm(prev, { recursive: true, force: true });
    if (await exists(current)) await rename(current, prev);
    await rename(fresh, current);
    await writeFile(
      join(target, ML_BACKUP_MARKER),
      `${JSON.stringify({ copiedAt: now().toISOString(), from }, null, 2)}\n`,
    );
    const seconds = Math.round((now().getTime() - started) / 100) / 10;
    return { status: 'copied', note: `copied to ${current} in ${seconds} s`, dir: target, seconds };
  } catch (error) {
    return {
      status: 'failed',
      note: `copy failed: ${error instanceof Error ? error.message : String(error)}`,
      dir: target,
    };
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** The backup folder: the environment variable, else the settings file's, else none. */
export function mlBackupDir(configured: string | undefined): string | undefined {
  const env = process.env[ML_BACKUP_ENV]?.trim();
  return env || configured?.trim() || undefined;
}
