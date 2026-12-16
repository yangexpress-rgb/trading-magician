import {
  addBlockLeg,
  changeBlockAction,
  newProcessBlock,
  newWheelDefinition,
  parseDefinition,
  WHEEL_CALL_LEG_ID,
  WHEEL_DEFAULTS,
  WHEEL_PUT_LEG_ID,
  type StrategyDefinition,
} from '@tm/domain';
import { writeFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EditorContext, type EditorContextValue } from './editor-context';
import { ProcessEditor } from './process-editor';
import { parseIvBound, withIvBound } from './entry-conditions';
import { S00188_STORED } from '@tm/domain/iv-gate-fixtures';

/** The process editor (N419, ADR 0127) on the Wheel preset and on a changed process. */

const UNDERLYING = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-000000000002';

const ctx: EditorContextValue = {
  instruments: [],
  accounts: [{ id: ACCOUNT, nickname: 'Options paper', mode: 'paper', isDefault: true }],
  timeZone: 'America/New_York',
  baseCurrency: 'USD',
  issueAt: () => undefined,
  editable: true,
  slotMode: 'none',
  universeClasses: [],
  optionUnderlyings: [
    { id: UNDERLYING, symbol: 'SPY', latestAsOf: '2026-11-27', latestClose: '730' },
  ],
  optionsTrading: true,
};

const render = (def: StrategyDefinition) =>
  renderToStaticMarkup(
    <EditorContext.Provider value={ctx}>
      <ProcessEditor definition={def} onChange={() => undefined} />
    </EditorContext.Provider>,
  );
const wheel = () =>
  newWheelDefinition({ underlyingId: UNDERLYING, accountId: ACCOUNT, price: 730 });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the process editor (N419)', () => {
  it('opens the Wheel preset as two blocks with their transitions in words', () => {
    const html = render(wheel());
    if (process.env.PROCESS_EDITOR_HTML) writeFileSync(process.env.PROCESS_EDITOR_HTML, html);
    const t = text(html);
    expect(t).toContain('The Wheel');
    expect(t).toContain('Block 1: Sell put');
    expect(t).toContain('Block 2: Sell call');
    expect(t).toContain('When the put is assigned');
    expect(t).toContain('When the call is called away');
    expect(t).toContain('Never sell a call below what the shares cost');
    expect(t).toContain('Add a block');
    expect(t).not.toContain('Trading days before expiry');
  });

  it('only the box and its name tick "Never sell a call below…"; the description sits outside the label (N721)', () => {
    const html = render(wheel());
    const label = html.match(
      /<label[^>]*>(?:(?!<\/label>).)*Never sell a call below(?:(?!<\/label>).)*<\/label>/s,
    )?.[0];
    expect(label).toBeDefined();
    expect(label).not.toContain('The strike is raised');
    expect(text(html)).toContain('The strike is raised to the lowest listed strike');
    // No label anywhere in the editor holds a tick box together with a description line.
    for (const l of html.match(/<label[^>]*>(?:(?!<\/label>).)*<\/label>/gs) ?? []) {
      if (/type="(checkbox|radio)"/.test(l)) expect(l).not.toMatch(/class="[^"]*\bblock\b/);
    }
  });

  it('a changed process is titled as one and can start (P2: the Start guard is gone)', () => {
    const def = wheel();
    const process = def.process ?? { units: 1, blocks: [] };
    const ended: StrategyDefinition = {
      ...def,
      process: {
        ...process,
        blocks: process.blocks.map((b) =>
          b.id === WHEEL_CALL_LEG_ID ? { ...b, on: { ...b.on, assigned: { kind: 'end' } } } : b,
        ),
      },
    };
    const html = render(ended);
    const t = text(html);
    expect(t).toContain('Options process');
    expect(t).not.toContain('can start for now');
    expect(html).toContain('<option value="end" selected="">End the process</option>');
  });

  it('offers Wait for Entry conditions, and shows the Entry conditions once an outcome waits (N734)', () => {
    const def = wheel();
    expect(render(def)).toContain(
      '<option value="awaitEntry">Wait for Entry conditions, then start again</option>',
    );
    expect(render(def)).not.toContain('process-entry-heading');
    const process = def.process ?? { units: 1, blocks: [] };
    const waiting: StrategyDefinition = {
      ...def,
      process: {
        ...process,
        blocks: process.blocks.map((b) =>
          b.id === WHEEL_CALL_LEG_ID
            ? { ...b, on: { ...b.on, expired: { kind: 'awaitEntry' } } }
            : b,
        ),
      },
    };
    const html = render(waiting);
    expect(html).toContain(
      '<option value="awaitEntry" selected="">Wait for Entry conditions, then start again</option>',
    );
    expect(text(html)).toContain('Checked at each decision while a unit waits');
    expect(text(html)).toContain('Add an Entry condition to wait for');
  });

  it('a Buy block with a second leg is a set; an Asset block has the Filled sentence (N424, N426)', () => {
    const bought = changeBlockAction(
      wheel(),
      WHEEL_PUT_LEG_ID,
      { kind: 'option', side: 'buy', right: 'call' },
      WHEEL_DEFAULTS.put,
    );
    const straddle = addBlockLeg(bought, WHEEL_PUT_LEG_ID, 'put', () => 'leg-2');
    const def = changeBlockAction(
      straddle,
      WHEEL_CALL_LEG_ID,
      { kind: 'asset', side: 'sell' },
      WHEEL_DEFAULTS.call,
    );
    const html = render(def);
    if (process.env.PROCESS_EDITOR_AMENDED_HTML)
      writeFileSync(process.env.PROCESS_EDITOR_AMENDED_HTML, html);
    const t = text(html);
    expect(t).toContain('Block 1: Buy call + put');
    expect(t).toContain('Leg 2: Buy put');
    expect(t).toContain('When the legs are sold early');
    expect(t).toContain('For a straddle, buy a call and a put, both At the money');
    expect(t).toContain('Block 2: Sell shares');
    expect(t).toContain('When the shares are sold');
    expect(html).toContain('<option value="asset-sell" selected="">Sell all shares</option>');
    // The set's sale of one leg alone, or an Asset block's exits, aren't offered.
    expect(def.process?.blocks[1]).toEqual({
      id: WHEEL_CALL_LEG_ID,
      kind: 'asset',
      on: { filled: { kind: 'repeat' } },
    });
    // Selling Leg 1 keeps the set's other legs (N431): a sold set, defined risk.
    const sold = changeBlockAction(
      def,
      WHEEL_PUT_LEG_ID,
      { kind: 'option', side: 'sell', right: 'put' },
      WHEEL_DEFAULTS.put,
    );
    expect(sold.entry.orders.map((o) => o.id)).toEqual([
      WHEEL_PUT_LEG_ID,
      'leg-2',
      WHEEL_CALL_LEG_ID,
    ]);
    expect(sold.process?.blocks[0]?.legs).toEqual([WHEEL_PUT_LEG_ID, 'leg-2']);
  });

  it('a sold set: each leg has its side, the put shares’ choice, and the sold-set help (N431, N432)', () => {
    const one = changeBlockAction(
      wheel(),
      WHEEL_CALL_LEG_ID,
      { kind: 'asset', side: 'sell' },
      WHEEL_DEFAULTS.call,
    );
    const spread = addBlockLeg(one, WHEEL_PUT_LEG_ID, 'put', () => 'leg-b', 'buy');
    const html = render(spread);
    if (process.env.PROCESS_EDITOR_SOLD_HTML)
      writeFileSync(process.env.PROCESS_EDITOR_SOLD_HTML, html);
    const t = text(html);
    expect(t).toContain('Block 1: Sell put + Buy put');
    expect(t).toContain('Leg 2: Buy put');
    expect(t).toContain('When a leg is assigned');
    expect(t).toContain('When the legs are closed early');
    expect(t).toContain('When a sold put is assigned');
    expect(t).toContain('Sell the shares with the rest of the set');
    expect(t).toContain('A set that sells a leg is defined risk');
    expect(html).toContain('aria-label="Leg 2 of Block 1: buy or sell"');
    expect(t).not.toContain('Never sell a call below');
  });
});

/** IV gate range brief v0.1 §6 E1 (N716): each block's Entry condition, inside its card. */
describe("a block's Entry condition (N716)", () => {
  it('sits inside each options block, first, with a new strategy unset; no strategy-level section', () => {
    const html = render(wheel());
    const t = text(html);
    // N734: the strategy's own Entry conditions show only once an outcome waits for them.
    expect(html).not.toContain('process-entry-heading');
    for (const [n, title] of [
      [1, 'Block 1: Sell put'],
      [2, 'Block 2: Sell call'],
    ] as const) {
      const card = t.indexOf(title);
      const condition = t.indexOf(
        'Entry condition Enter only when the IV percentile is between',
        card,
      );
      const contract = t.indexOf('Strike', card);
      expect(card).toBeGreaterThan(-1);
      expect(condition).toBeGreaterThan(card);
      expect(contract).toBeGreaterThan(condition);
      expect(html).toMatch(new RegExp(`id="block-${n}-iv-min"[^>]*value=""`));
      expect(html).toMatch(new RegExp(`id="block-${n}-iv-max"[^>]*value=""`));
    }
    expect(t).not.toMatch(/high enough|IV percentile \(1 year\), at least/);
  });

  it('a newly added block offers it too, unset until the person fills it in', () => {
    const def = wheel();
    const { block, leg } = newProcessBlock(def, WHEEL_DEFAULTS.put);
    const added: StrategyDefinition = {
      ...def,
      entry: { ...def.entry, orders: [...def.entry.orders, leg] },
      process: { units: def.process?.units ?? 1, blocks: [...(def.process?.blocks ?? []), block] },
    };
    expect(block.ivGate).toBeUndefined();
    const html = render(added);
    expect(html).toContain('data-testid="block-3-entry-condition"');
    expect(html).toMatch(/id="block-3-iv-min"[^>]*value=""/);
    expect(html).toMatch(/id="block-3-iv-max"[^>]*value=""/);
  });

  it('S00188 opens with its floor as the lower bound and no upper bound (R1)', () => {
    const html = render(parseDefinition(S00188_STORED));
    expect(html).toMatch(/id="block-1-iv-min"[^>]*value="30"/);
    expect(html).toMatch(/id="block-1-iv-max"[^>]*value=""/);
  });

  it('setting and clearing each bound saves and reloads exactly', () => {
    const roundTrip = (gate: ReturnType<typeof withIvBound>) => {
      const def = wheel();
      const [first, ...rest] = def.process?.blocks ?? [];
      const saved = {
        ...def,
        process: {
          units: 1,
          blocks: first ? [gate ? { ...first, ivGate: gate } : first, ...rest] : [],
        },
      };
      return parseDefinition(JSON.parse(JSON.stringify(saved))).process?.blocks[0]?.ivGate;
    };
    let gate = withIvBound(undefined, 'maxPercentile', parseIvBound('30'));
    expect(roundTrip(gate)).toEqual({ maxPercentile: 30 });
    gate = withIvBound(gate, 'minPercentile', parseIvBound('20'));
    expect(roundTrip(gate)).toEqual({ minPercentile: 20, maxPercentile: 30 });
    gate = withIvBound(gate, 'maxPercentile', parseIvBound(''));
    expect(roundTrip(gate)).toEqual({ minPercentile: 20 });
    gate = withIvBound(gate, 'minPercentile', parseIvBound(''));
    expect(gate).toBeUndefined();
    expect(roundTrip(gate)).toBeUndefined();
    expect(parseIvBound('140')).toBe(100);
    expect(parseIvBound(' ')).toBeUndefined();
  });
});
