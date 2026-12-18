import { isTestStrategy } from './run-limits';

/**
 * The pre-start checklist (N781, spec Dec 18 P1-3). Six items, each passing,
 * to be acknowledged with a reason (its warnings), blocked (Start refuses), or
 * not applicable. The Start dialog shows it, Start enforces it through the
 * warnings and refusals it is built from, and `get_strategy` returns it.
 */

export type ChecklistState = 'pass' | 'acknowledge' | 'blocked' | 'not_applicable';

export type ChecklistItemId =
  'backtest' | 'warnings' | 'allocation' | 'loss_limit' | 'assignment' | 'run_until';

export interface ChecklistItem {
  id: ChecklistItemId;
  label: string;
  state: ChecklistState;
  /** In words: why it passes, what to acknowledge, or why Start refuses. */
  detail: string;
  /** The warnings this item asks to acknowledge, each with a reason. */
  codes: string[];
}

/** The back test item's warnings: none, changed since, IEX-era data, older than 30 days. */
export const BACKTEST_CHECK_CODES: readonly string[] = [
  'no_backtest',
  'stale_backtest',
  'backtest_iex_era',
  'backtest_old',
];
/**
 * A sold option's block that ends the process holding assigned shares (C2), or
 * (N786, spec Dec 18 P2-7) one that keeps holding them with nothing that sells
 * them or writes calls on them: either is "hold", acknowledged with a reason.
 */
export const ASSIGNMENT_CHECK_CODES: readonly string[] = [
  'process_end_holding',
  'process_put_waits',
];
/** A test strategy started with no run-until date and no stop after its first cycle. */
export const RUN_UNTIL_CHECK_CODE = 'test_without_run_until';

const RUN_UNTIL_MESSAGE =
  'This test strategy has no run-until date and does not stop after its first cycle, so it runs until someone stops it';

/** The run-until warning Start adds for a test strategy that would run without an end (N781). */
export function runUntilWarning(input: {
  tags: readonly string[];
  runUntil: string | null | undefined;
  stopAfterFirstCycle: boolean | undefined;
}): { severity: 'warning'; code: string; message: string; path: (string | number)[] } | null {
  if (!isTestStrategy(input.tags)) return null;
  if (input.runUntil || input.stopAfterFirstCycle) return null;
  return { severity: 'warning', code: RUN_UNTIL_CHECK_CODE, message: RUN_UNTIL_MESSAGE, path: [] };
}

export interface ChecklistInput {
  /** The strategy's warnings as Start sees them (the run-until warning included). */
  warnings: readonly { code: string; message: string }[];
  /** The account budget check; null without an account or a known equity. */
  allocation: { ok: boolean; message: string } | null;
  /** Whether the strategy needs a daily loss limit, and why Start refuses when it has none. */
  lossLimit: { required: boolean; problem: string | null };
  /** Whether the strategy sells options to open. */
  sellsOptions: boolean;
  /** Whether it is tagged test. */
  test: boolean;
}

export function startChecklist(input: ChecklistInput): ChecklistItem[] {
  const pick = (codes: readonly string[]) => input.warnings.filter((w) => codes.includes(w.code));
  const say = (ws: readonly { message: string }[]) => ws.map((w) => w.message).join('; ');
  const ack = (
    id: ChecklistItemId,
    label: string,
    ws: readonly { code: string; message: string }[],
    passed: string,
  ): ChecklistItem =>
    ws.length > 0
      ? {
          id,
          label,
          state: 'acknowledge',
          detail: say(ws),
          codes: [...new Set(ws.map((w) => w.code))],
        }
      : { id, label, state: 'pass', detail: passed, codes: [] };

  const own = [...BACKTEST_CHECK_CODES, ...ASSIGNMENT_CHECK_CODES, RUN_UNTIL_CHECK_CODE];
  const items: ChecklistItem[] = [
    ack(
      'backtest',
      'Back tested on this version, on SIP data, within 30 days',
      pick(BACKTEST_CHECK_CODES),
      'The latest back test is of this version, on SIP data, within 30 days.',
    ),
    ack(
      'warnings',
      'No open warnings',
      input.warnings.filter((w) => !own.includes(w.code)),
      'No other warnings.',
    ),
    input.allocation === null
      ? {
          id: 'allocation',
          label: 'Allocation fits the account budget',
          state: 'not_applicable',
          detail: 'Checked at Start against the chosen account.',
          codes: [],
        }
      : {
          id: 'allocation',
          label: 'Allocation fits the account budget',
          state: input.allocation.ok ? 'pass' : 'blocked',
          detail: input.allocation.message,
          codes: [],
        },
    !input.lossLimit.required
      ? {
          id: 'loss_limit',
          label: 'Daily loss limit set where required',
          state: 'not_applicable',
          detail: 'Not required: it sells no options and trades no leveraged or volatility ETF.',
          codes: [],
        }
      : input.lossLimit.problem
        ? {
            id: 'loss_limit',
            label: 'Daily loss limit set where required',
            state: 'blocked',
            detail: input.lossLimit.problem,
            codes: [],
          }
        : {
            id: 'loss_limit',
            label: 'Daily loss limit set where required',
            state: 'pass',
            detail: 'It has its own daily loss limit.',
            codes: [],
          },
    input.sellsOptions
      ? ack(
          'assignment',
          'Short options have an assignment action other than ending while holding',
          pick(ASSIGNMENT_CHECK_CODES),
          'Every sold option has an assignment action that deals with the shares.',
        )
      : {
          id: 'assignment',
          label: 'Short options have an assignment action other than ending while holding',
          state: 'not_applicable',
          detail: 'It sells no options.',
          codes: [],
        },
    input.test
      ? ack(
          'run_until',
          'Test strategies have a run-until date',
          pick([RUN_UNTIL_CHECK_CODE]),
          'It stops itself on its run-until date or after its first cycle.',
        )
      : {
          id: 'run_until',
          label: 'Test strategies have a run-until date',
          state: 'not_applicable',
          detail: 'Not tagged test.',
          codes: [],
        },
  ];
  return items;
}

/** Whether Start can go: nothing blocked, every item to acknowledge acknowledged. */
export function checklistReady(
  items: readonly ChecklistItem[],
  acknowledged: ReadonlySet<string>,
): boolean {
  return items.every((i) => i.state !== 'blocked' && i.codes.every((c) => acknowledged.has(c)));
}

/**
 * N784 (spec Dec 18 P2-5): a copy keeps the name "Copy of …" until someone renames it, and it
 * can't start until they do, so a run is never one nobody looked at after copying.
 */
export function copyNameProblem(name: string): string | null {
  return /^\s*copy of\b/i.test(name)
    ? `Rename this copy before starting it: a strategy named "${name.trim()}" can't start. Give it a name of its own (double-click the name to rename it).`
    : null;
}
