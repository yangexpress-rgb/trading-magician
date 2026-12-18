import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backupMlStore, backupRefusal } from '../src/ml-backup';

async function store(root: string, tag: string) {
  await mkdir(join(root, 'ml_v1', 'year=2016'), { recursive: true });
  await writeFile(join(root, 'ml_v1', 'manifest.json'), JSON.stringify({ tag }));
  await writeFile(join(root, 'ml_v1', 'year=2016', 'data.parquet'), tag);
}

describe('ML feature store backup', () => {
  it('copies ml_v1 and keeps exactly one previous copy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mlb-'));
    const src = join(root, 'src');
    const dst = join(root, 'drive');
    await mkdir(dst);
    await store(src, 'one');
    expect((await backupMlStore(src, dst)).status).toBe('copied');
    await store(src, 'two');
    expect((await backupMlStore(src, dst)).status).toBe('copied');
    await store(src, 'three');
    expect((await backupMlStore(src, dst)).status).toBe('copied');
    expect(await readFile(join(dst, 'ml_v1', 'year=2016', 'data.parquet'), 'utf8')).toBe('three');
    expect(await readFile(join(dst, 'ml_v1.prev', 'year=2016', 'data.parquet'), 'utf8')).toBe(
      'two',
    );
  });

  it('skips a folder that is not there (drive unplugged) and refuses cloud-synced folders', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mlb-'));
    await store(join(root, 'src'), 'one');
    expect((await backupMlStore(join(root, 'src'), join(root, 'missing'))).status).toBe('skipped');
    expect(backupRefusal('/Users/y/Library/Mobile Documents/com~apple~CloudDocs/TM')).toMatch(
      /cloud/,
    );
    expect(backupRefusal('/Users/y/Library/CloudStorage/GoogleDrive-x/My Drive/TM')).toMatch(
      /cloud/,
    );
    expect(backupRefusal('/Users/y/Dropbox/TM')).toMatch(/cloud/);
    expect(backupRefusal('/Volumes/Backup/TM backup')).toBeNull();
  });
});
