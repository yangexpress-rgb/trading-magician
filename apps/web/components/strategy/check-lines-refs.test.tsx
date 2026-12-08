import { QQQ, workedExample } from '@tm/domain/machine-fixtures';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CheckLines, type RowReading } from './machine-report';

/** N654: a rule that refers to another row shows that row's conditions and values under it. */

const machine = workedExample();
const row = (id: string) => {
  const r = machine.machine.rows.find((x) => x.id === id);
  if (!r?.condition) throw new Error(`${id} has a condition`);
  return r.condition;
};
const symbol = (id: string) => (id === QQQ ? 'QQQ' : undefined);
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');

describe('CheckLines with row references (N654)', () => {
  const r9 = row('r9');
  const [ref13, vol] = r9.children;
  const r13 = row('r13');
  const [branchA] = r13.children;
  if (!ref13 || !vol || !branchA) throw new Error('row 9 and row 13 have their checks');
  const why9 = [
    { id: ref13.id, truth: false },
    { id: vol.id, truth: true, left: '0.4312', right: '0.3' },
    { id: r9.id, truth: false },
  ];
  const refs = new Map<string, RowReading>([
    ['r9', { truth: false, why: why9 }],
    [
      'r13',
      {
        truth: false,
        why: [
          { id: branchA.id, truth: false },
          { id: r13.id, truth: false },
        ],
      },
    ],
  ]);

  it("shows row 13's conditions under row 9's reference to it", () => {
    const t = text(
      renderToStaticMarkup(
        <CheckLines machine={machine} rowId="r9" why={why9} symbol={symbol} refs={refs} />,
      ),
    );
    expect(t).toContain('rule of row 13');
    expect(t).toContain("Row 13's conditions at this close:");
    expect(t).toContain('Moving-average distance(200) of QQQ &gt; 0 AND Drawdown');
  });

  it('a referenced row not read at this close says so', () => {
    const t = text(
      renderToStaticMarkup(
        <CheckLines machine={machine} rowId="r9" why={why9} symbol={symbol} refs={new Map()} />,
      ),
    );
    expect(t).toContain('Row 13 was not read at this close.');
  });

  it('without readings (transitions, back tests) a reference stays one line', () => {
    const t = text(
      renderToStaticMarkup(<CheckLines machine={machine} rowId="r9" why={why9} symbol={symbol} />),
    );
    expect(t).not.toContain("Row 13's conditions");
  });
});
