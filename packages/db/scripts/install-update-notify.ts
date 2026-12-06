/**
 * Leaves the local install's update notification (N638, ADR 0170 B1). Called
 * by deploy/local/tm after each update that found a new commit:
 *
 *   pnpm --filter @tm/db install:notify --from <sha> --to <sha> --result ok|failed [--step build] [--trigger auto|manual]
 *
 * Needs DATABASE_URL (owner), as the migrate step has.
 */
import { createDb } from '../src/client';
import { loadOwnerDbEnv } from '../src/env';
import { notifyInstallUpdate } from '../src/install-update';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const from = arg('from');
const to = arg('to');
const result = arg('result');
const trigger = arg('trigger') === 'manual' ? 'manual' : 'auto';
if (!from || !to || (result !== 'ok' && result !== 'failed')) {
  process.stderr.write(
    'usage: install-update-notify --from <sha> --to <sha> --result ok|failed [--step <step>] [--trigger auto|manual]\n',
  );
  process.exit(2);
}
const { DATABASE_URL } = loadOwnerDbEnv();
const { db, close } = createDb(DATABASE_URL, { max: 1 });
try {
  const told = await notifyInstallUpdate(db, {
    from,
    to,
    ok: result === 'ok',
    step: arg('step'),
    trigger,
  });
  process.stdout.write(`Update notification left for ${told} admin(s).\n`);
} finally {
  await close();
}
