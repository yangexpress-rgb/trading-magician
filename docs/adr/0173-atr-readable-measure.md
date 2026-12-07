# ADR 0173: ATR as a readable measure, sharing the risk machinery's ATR

- **Status:** accepted
- **Date:** 2026-12-07
- **Design refs:** "Brief v0.1 — ATR as a readable measure" (Yong, 2026-12-06; Drive file id
  `1GlGIaoyFwB5hgM8PmiQiWo6Qg06lkl4B`), P0 checkpoint 2026-12-07 with Yong's decisions D1 to D4,
  N645. Builds on ADR 0049 (one RSI) and design v1.2 item 9 (ATR stop and ATR sizing).

## Context

The ATR existed only behind the ATR stop, ATR sizing and the `atrs_below_entry` holding value
(`atrExpr()` in `risk-exits.ts`), and as the builder's `ATR` indicator. Conditions, state-machine
rows and ranking could not read it as a measure the way they read `rsi` or `volatility`. The brief
asks for two measures that read that same ATR, with no second implementation.

## The ATR as the code has it (P0, corrections to the brief accepted by Yong)

- True range = max(H − L, |H − previous close|, |L − previous close|); bar 1 has no previous close,
  so its TR is H − L.
- `atr()` smooths with `wilder(tr, n, 1)`: the seed is the simple average of the TRs of bars 2 to
  n + 1, so **bar 1's TR is worked out but never used**, and the first ATR is at bar n + 1. Then
  ATR = (previous ATR × (n − 1) + TR) ÷ n. The recursion depends on where the loaded series starts.
- `atrExpr()` reads daily bars, regular session, offset 0, at the bar Entry is decided (the latest
  daily bar that has ended). Paper runs read split- and dividend-adjusted bars; **back tests read
  the run's Price adjustment** (the fill basis; split and dividend by default).

## Decision

1. Two registry metrics next to `rsi`, category price, params Period (1 to 500, default 14) and
   Bars (default daily):
   - `atr` "ATR", unit usd (price points, $ per share);
   - `atr_pct` "ATR % of price" = ATR ÷ the close of the same bar, unit **fraction** (0.025 is
     2.5%), like every other percent measure (D2; the brief's percent points are not used).
2. Both read `atrMeasureSeries()`, which is `atrExpr(instrument, period, 'split_and_dividend')`
   with the measure's interval and its own id. The market view caches indicator values by series
   key, name, params and field, never by id, so on daily bars a measure and the ATR stop read the
   very same cached values. No second ATR exists.
3. Stocks and ETFs only (D3): indices come as daily closes without highs and lows.
4. Price basis stays split and dividend like `rsi` (D4). In a back test whose Price adjustment is
   unadjusted or split-only, the stop's ATR is on that basis and the measure's is not; the `atr`
   help text says so.
5. Surfaces: everything that lists the registry gets them with no surface code: rule conditions,
   state-machine rows, Selection ranking, Patterns' metric references and the agent tools. The
   Quant Research stock screener has a fixed column list and reads no measures (D1); ATR columns
   there would be a separate follow-up calling the same `atr()`.

## Fixture (published with the PR; `packages/domain/src/strategy/atr-measure.test.ts`)

Period 3. Bar 5 gaps up and bar 9 gaps down, so their TR comes from the previous close.

| Bar | Open | High | Low  | Close | TR  | TR from            | ATR(3)               | ATR % of price (fraction) |
| --- | ---- | ---- | ---- | ----- | --- | ------------------ | -------------------- | ------------------------- |
| 1   | 10.0 | 11.0 | 9.0  | 10.0  | 2.0 | H − L (unused)     | —                    | —                         |
| 2   | 10.0 | 10.6 | 9.4  | 10.2  | 1.2 | H − L              | —                    | —                         |
| 3   | 10.2 | 10.6 | 9.7  | 10.4  | 0.9 | H − L              | —                    | —                         |
| 4   | 10.4 | 10.8 | 9.9  | 10.5  | 0.9 | H − L              | 1.0 (seed: bars 2–4) | 0.095238…                 |
| 5   | 11.8 | 12.1 | 11.6 | 12.0  | 1.6 | \|H − prev close\| | 1.2                  | 0.1                       |
| 6   | 12.0 | 12.3 | 11.7 | 12.1  | 0.6 | H − L              | 1.0                  | 0.082644…                 |
| 7   | 12.1 | 12.9 | 11.6 | 12.6  | 1.3 | H − L              | 1.1                  | 0.087301…                 |
| 8   | 12.6 | 12.8 | 12.3 | 12.5  | 0.5 | H − L              | 0.9                  | 0.072                     |
| 9   | 10.9 | 11.0 | 10.7 | 10.8  | 1.8 | \|L − prev close\| | 1.2                  | 0.111111…                 |
| 10  | 10.8 | 11.4 | 10.5 | 11.2  | 0.9 | H − L              | 1.1                  | 0.098214…                 |

Had bar 1's TR entered the seed, a value (2.0 + 1.2 + 0.9) ÷ 3 would appear at bar 3; the test
pins bar 3 as undefined.

## Consequences

No change to the ATR stop, ATR sizing or `atrs_below_entry`: behaviour, defaults and texts are
untouched, and their tests pass unchanged. `packages/backtest/src/atr-measure.test.ts` pins the
measure to `evaluateExpr(atrExpr())` as the same value at every bar, and to the ATR a back test's
ATR stop and sizing report at each trade's decision bar. Both measures read bars only, so they are
production-eligible under ADR 0170. A 252-day ATR percentile is a plausible follow-up, not built.
