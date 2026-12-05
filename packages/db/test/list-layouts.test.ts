import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import {
  createListLayout,
  deleteListLayout,
  listListLayouts,
  ListLayoutError,
  MAX_LIST_LAYOUTS,
  renameListLayout,
  saveListLayout,
  setDefaultListLayout,
} from '../src/list-layouts';
import { provisionWorkspace } from '../src/provision';
import { users } from '../src/schema';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

let t: TestDatabase;
const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

async function seedUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: 'Lister', email })
    .returning({ id: users.id });
  await provisionWorkspace(t.app.db, { userId: row!.id, displayName: 'L' });
  return row!.id;
}

const LIST = 'execution.cycles';
const cols = [
  { id: 'reason', visible: true },
  { id: 'fees', visible: false },
  { id: 'net', visible: true, width: 2000 },
];

beforeAll(async () => {
  t = await createTestDatabase();
}, 120_000);
afterAll(async () => {
  await t?.drop();
});

describe('list layouts (N590)', () => {
  it('saves, renames, makes default and deletes, each person their own', async () => {
    const a = await seedUser('layout-a@example.test');
    const b = await seedUser('layout-b@example.test');
    const test = await as(a, (tx) =>
      createListLayout(tx, a, { listId: LIST, name: '  Test ', columns: cols }),
    );
    expect(test).toMatchObject({ name: 'Test', isDefault: false });
    // Widths stay within bounds.
    expect(test.columns).toEqual([
      { id: 'reason', visible: true },
      { id: 'fees', visible: false },
      { id: 'net', visible: true, width: 640 },
    ]);
    expect(await as(b, (tx) => listListLayouts(tx, LIST))).toEqual([]);

    await as(a, (tx) => setDefaultListLayout(tx, LIST, test.id));
    const other = await as(a, (tx) =>
      createListLayout(tx, a, { listId: LIST, name: 'Other', columns: cols, isDefault: true }),
    );
    let rows = await as(a, (tx) => listListLayouts(tx, LIST));
    // One default per list: the newer one took it over.
    expect(rows.map((r) => [r.name, r.isDefault])).toEqual([
      ['Other', true],
      ['Test', false],
    ]);

    await as(a, (tx) => saveListLayout(tx, test.id, [{ id: 'fees', visible: true }]));
    await as(a, (tx) => renameListLayout(tx, test.id, 'Wide'));
    rows = await as(a, (tx) => listListLayouts(tx, LIST));
    expect(rows.find((r) => r.id === test.id)).toMatchObject({
      name: 'Wide',
      columns: [{ id: 'fees', visible: true }],
    });

    // Deleting the default leaves none: the list opens in System default.
    await as(a, (tx) => deleteListLayout(tx, other.id));
    rows = await as(a, (tx) => listListLayouts(tx, LIST));
    expect(rows.some((r) => r.isDefault)).toBe(false);

    // B cannot touch A's layouts.
    await expect(as(b, (tx) => saveListLayout(tx, test.id, cols))).rejects.toBeInstanceOf(
      ListLayoutError,
    );
    await as(b, (tx) => deleteListLayout(tx, test.id));
    expect(await as(a, (tx) => listListLayouts(tx, LIST))).toHaveLength(1);

    // Back to System default.
    await as(a, (tx) => setDefaultListLayout(tx, LIST, test.id));
    await as(a, (tx) => setDefaultListLayout(tx, LIST, null));
    expect((await as(a, (tx) => listListLayouts(tx, LIST)))[0]!.isDefault).toBe(false);
  });

  it('refuses no shown column, a taken or reserved name, and an eleventh layout', async () => {
    const a = await seedUser('layout-guards@example.test');
    const save = (name: string, columns = cols) =>
      as(a, (tx) => createListLayout(tx, a, { listId: LIST, name, columns }));

    await expect(
      save('Nothing', [
        { id: 'reason', visible: false },
        { id: 'fees', visible: false },
      ]),
    ).rejects.toThrow('Show at least one column.');
    const first = await save('One');
    await expect(save('one')).rejects.toThrow('already a layout');
    await expect(save('System default')).rejects.toBeInstanceOf(ListLayoutError);
    await expect(save('')).rejects.toThrow('Give the layout a name.');
    await expect(
      as(a, (tx) => saveListLayout(tx, first.id, [{ id: 'reason', visible: false }])),
    ).rejects.toThrow('Show at least one column.');

    for (let i = 2; i <= MAX_LIST_LAYOUTS; i++) await save(`L${i}`);
    await expect(save('Eleven')).rejects.toThrow(`at most ${MAX_LIST_LAYOUTS}`);
    // The cap is per list.
    await as(a, (tx) =>
      createListLayout(tx, a, { listId: 'execution.orders', name: 'Eleven', columns: cols }),
    );
  });

  it('keeps the first and second sort, and column filters only when asked (N592)', async () => {
    const a = await seedUser('layout-sort@example.test');
    const made = await as(a, (tx) =>
      createListLayout(tx, a, {
        listId: LIST,
        name: 'Sorted',
        columns: cols,
        sort: [
          { col: 'reason', dir: 'asc' },
          { col: 'net', dir: 'desc' },
          { col: 'fees', dir: 'asc' },
          { col: 'bad id!', dir: 'asc' },
        ],
      }),
    );
    expect(made.sort).toEqual([
      { col: 'reason', dir: 'asc' },
      { col: 'net', dir: 'desc' },
    ]);
    expect(made.filters).toBeNull();

    const filters = { reason: { kind: 'values', values: ['Take profit'] } };
    const saved = await as(a, (tx) =>
      saveListLayout(tx, made.id, cols, { sort: [{ col: 'net', dir: 'desc' }], filters }),
    );
    expect(saved).toMatchObject({ sort: [{ col: 'net', dir: 'desc' }], filters });
    // Saving without filters drops them.
    const plain = await as(a, (tx) => saveListLayout(tx, made.id, cols, { sort: [] }));
    expect(plain).toMatchObject({ sort: [], filters: null });
    await expect(
      as(a, (tx) =>
        saveListLayout(tx, made.id, cols, {
          filters: { reason: { kind: 'values', values: ['x'.repeat(9_000)] } },
        }),
      ),
    ).rejects.toThrow('too long');
  });
});
