/**
 * A stand-in for main's apps/companion/src/backtest-child.ts (9d62b6e4) in the tests: the same
 * start-up check (`process.argv.includes('--child')`, argv[1] is this file), the same messages
 * (`{ packageText, storeModule }` in; `{ type: 'progress' }` and one `{ type: 'done' }` out).
 * It does not run an engine: it answers by the package's text.
 */
import { fileURLToPath } from 'node:url';

type ToChild = { packageText: string; storeModule: string };
const SELF = fileURLToPath(import.meta.url);

async function childMain(): Promise<void> {
  const send = (m: unknown) =>
    new Promise<void>((resolve) => {
      process.send?.(m, () => resolve());
    });
  const message = await new Promise<ToChild>((resolve) =>
    process.once('message', (m) => resolve(m as ToChild)),
  );
  const { openBarStore } = (await import(message.storeModule)) as {
    openBarStore: () => Promise<{ version(): Promise<{ version: unknown; dataThrough: string }> }>;
  };
  const store = await openBarStore();
  const v = await store.version();
  if (message.packageText === 'hang') {
    await send({ type: 'progress', progress: { stage: 'loading', done: 0, total: 0 } });
    setInterval(() => undefined, 1_000);
    return;
  }
  if (message.packageText === 'crash') process.exit(3);
  if (message.packageText.startsWith('{')) {
    await send({ type: 'progress', progress: { stage: 'simulating', done: 1, total: 2 } });
    await send({
      type: 'done',
      outcome: {
        ok: true,
        result: JSON.stringify({ echo: JSON.parse(message.packageText) }),
        store: { version: String(v.version), dataThrough: v.dataThrough },
      },
    });
  } else
    await send({
      type: 'done',
      outcome: { ok: false, message: 'The work package cannot be read' },
    });
  process.exit(0);
}

if (process.argv.includes('--child') && process.argv[1] === SELF && process.send) {
  void childMain();
}
