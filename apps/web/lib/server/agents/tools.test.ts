import { describe, expect, it } from 'vitest';
import { headerText, summarizeArgs } from './mcp';
import { AGENT_TOOLS, toolListing } from './tools';

/**
 * The tool list is the security boundary (Bring your own AI agent brief §4,
 * ADR 0092). This test pins it to the design doc: adding, removing or
 * re-scoping a tool fails here until N264 and this list say so.
 */
const CATALOGUE: Record<string, 'read' | 'operate'> = {
  search_theories: 'read',
  get_theory: 'read',
  list_strategies: 'read',
  get_strategy: 'read',
  list_backtests: 'read',
  get_backtest: 'read',
  get_tries: 'read',
  // N964 (ADR 0246): screen_stocks, get_positions, list_orders and list_fills are gone: they
  // return Alpaca market data or what the person holds, which AI tools may not read.
  get_paper_accounts: 'read',
  get_strategy_performance: 'read',
  get_reconciliation: 'read',
  get_screen_context: 'read',
  // N979 (ADR 0249): Pattern Lab, discovery and the other Patterns pages, read only.
  list_discovery_runs: 'read',
  get_discovery_run: 'read',
  list_saved_events: 'read',
  get_index_outlook_record: 'read',
  get_model_and_study_reports: 'read',
  get_patterns_setup: 'read',
  create_strategy: 'operate',
  update_strategy: 'operate',
  run_backtest: 'operate',
  cancel_backtest: 'operate',
  archive_strategy: 'operate',
  unarchive_strategy: 'operate',
  create_theory: 'operate',
};

/**
 * Names that match FORBIDDEN on a word but act on no order, execution or account:
 * canceling a back test stops a simulation (N774, spec Dec 18 Q4; ADR 0092 amended);
 * archive_strategy and unarchive_strategy hide and restore a strategy that isn't running and
 * delete nothing (N784, spec Dec 18 P2-5).
 */
const ALLOWED = new Set(['cancel_backtest', 'archive_strategy', 'unarchive_strategy']);

/** What no agent tool may ever do, at any scope (brief §4). */
const FORBIDDEN =
  /order|execut|start|stop|pause|resume|cancel|flatten|close_position|share|accept|bill|plan|subscri|checkout|credential|secret|key|feed|route|invite|admin|user|member|delete|remove|archive|purge|kill|revoke|password/i;

describe('agent tool catalogue', () => {
  it('lists exactly the tools in the design doc, each at its scope', () => {
    const listed = Object.fromEntries(AGENT_TOOLS.map((t) => [t.name, t.scope]));
    expect(listed).toEqual(CATALOGUE);
    expect(AGENT_TOOLS.map((t) => toolListing(t).name)).toEqual(Object.keys(CATALOGUE));
  });

  it('has no execution, order, sharing, billing, credential, admin or delete tools', () => {
    for (const t of AGENT_TOOLS) {
      if (ALLOWED.has(t.name)) continue;
      expect(t.name, t.name).not.toMatch(FORBIDDEN);
    }
  });

  it('describes every tool with an object input schema and honest hints', () => {
    for (const t of AGENT_TOOLS) {
      const listing = toolListing(t);
      expect(listing.inputSchema.type, t.name).toBe('object');
      expect(listing.description.length, t.name).toBeGreaterThan(40);
      expect(listing.annotations.readOnlyHint).toBe(t.scope === 'read');
      expect(listing.annotations.destructiveHint).toBe(false);
    }
  });

  it('keeps tools/list small enough for an agent to read', () => {
    const size = JSON.stringify(AGENT_TOOLS.map(toolListing)).length;
    expect(size).toBeLessThan(60_000);
  });
});

describe('activity argument summaries', () => {
  it('keeps short values, sizes big ones and drops secret-looking fields', () => {
    expect(
      summarizeArgs({
        name: 'Test',
        limit: 5,
        definition: { a: 1, b: 2 },
        symbols: ['SPY', 'QQQ'],
        many: Array.from({ length: 9 }, (_, i) => String(i)),
        apiKey: 'x',
        accessToken: 'y',
        note: 'z'.repeat(200),
      }),
    ).toEqual({
      name: 'Test',
      limit: 5,
      definition: '{2 fields}',
      symbols: ['SPY', 'QQQ'],
      many: '[9 items]',
      note: `${'z'.repeat(77)}…`,
    });
    expect(summarizeArgs(null)).toEqual({});
  });
});

describe('headerText', () => {
  it('keeps WWW-Authenticate descriptions ASCII and readable', () => {
    expect(headerText('Connect again in Trading Magician › Admin › AI agents.')).toBe(
      'Connect again in Trading Magician > Admin > AI agents.',
    );
    expect(headerText('say "hi" — ok')).toBe('say hi  ok');
  });
});

describe('run_backtest inputs (N728)', () => {
  const runBacktest = AGENT_TOOLS.find((t) => t.name === 'run_backtest');
  if (!runBacktest) throw new Error('run_backtest is listed');

  it('takes initialCapital for one run (N783), within the app range', () => {
    expect(
      runBacktest.input.safeParse({ strategy: 'S00394', initialCapital: '100000' }).success,
    ).toBe(true);
    const small = runBacktest.input.safeParse({ strategy: 'S00394', initialCapital: '50' });
    expect(small.success).toBe(false);
    expect(small.error?.issues[0]?.message).toBe('Enter at least $100');
  });

  it('refuses any other unknown field by name', () => {
    const parsed = runBacktest.input.safeParse({ strategy: 'S00394', leverage: 2 });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toBe('Not run_backtest inputs: leverage');
  });

  it('still takes the inputs it lists', () => {
    expect(
      runBacktest.input.safeParse({ strategy: 'S00394', lookBack: '1y', endDate: '2026-12-14' })
        .success,
    ).toBe(true);
  });

  it('says so in the listing', () => {
    const listing = toolListing(runBacktest);
    expect(listing.description).toContain('used for this run only and never saved');
    expect(listing.inputSchema.additionalProperties).toBe(false);
  });
});

describe('cancel_backtest (N774)', () => {
  const cancel = AGENT_TOOLS.find((t) => t.name === 'cancel_backtest');
  if (!cancel) throw new Error('cancel_backtest is listed');

  it('takes a run id and nothing else', () => {
    expect(cancel.input.safeParse({ runId: '0b1dd949-0000-4000-8000-000000000000' }).success).toBe(
      true,
    );
    expect(cancel.input.safeParse({ runId: 'nope' }).success).toBe(false);
    expect(
      cancel.input.safeParse({ runId: '0b1dd949-0000-4000-8000-000000000000', strategy: 'S1' })
        .success,
    ).toBe(false);
  });
});
