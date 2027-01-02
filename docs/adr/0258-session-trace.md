# ADR 0258: Strategy Tune slice 1a, a session-by-session trace of a back test

- **Status:** accepted (2027-01-02). Design "Strategy Tune" v3 (Drive 1-Chp_fVV8zLAh6PXvwhDUnfo2vhpV4sb), agreed by Yong on 2027-01-02; slice 1a only. Every later slice waits for the owner's word.
- **Date:** 2027-01-02
- **Design refs:** N997.

## Context

Tuning a strategy starts with seeing what it did each session: the price, whether it held, how close each Entry check was to flipping, and how close the stops were. The results already keep condition bars, but only up to 2,500 per phase (`MAX_CONDITION_BARS`) and without the price, the holding or the stop levels. v3 asks for a view of a single-asset daily rules strategy first, on S00011 (SPY), with the rows kept on Railway, owner only, and never read by AI tools (N964).

## Decision

1. **Opt-in.** A run is traced when its inputs say `trace: true` (the back test form's "Keep a session-by-session trace" box, shown only when the rules can be traced). Only a rules run of one traded stock or ETF on daily bars is traced (`traceable`): no group or per-leg selection, no second entry group, no options. Other runs ignore the flag.
2. **The engine writes it.** `SessionTracer` takes one step per run step: the asset's bar, shares held, their value, equity, the open cycle, and the stop levels the Exit rules watched at that close (ATR stop, trailing stop, expected-move exit, and the strategy trailing stop as an equity floor). At the end it joins the fills (each on the session whose bar it filled in), the Entry and Exit checks from the recorders' whole logs (so the 2,500-bar cap does not apply to a trace), the close-to-close return, and the next 1, 3, 5 and 10 session returns. Each check keeps its two sides and its distance from flipping as a share of the threshold, (left − right) / |right|; each stop its room, (value − level) / value.
3. **Stored in pages.** `completeRun` stores the rows in `backtest_trace_page` (250 rows a page; Core migration 0219, Research Store migration 0011), beside the position timeline and with its tenant rule and purge, and keeps only `traceRows` on the result. The table is cloud-resident: not part of the companion's data move. The Studio's result shape accepts `trace`.
4. **Owner only, in the app.** `GET /api/v1/backtests/{id}/trace?page=n` needs a signed-in session and the run's owner. No agent tool reads it, and the agent allow-lists (N964) are unchanged.
5. **The view.** Under a traced run's results, "Session by session": the close with entries, exits, held stretches and stop levels; a strip per Entry check (green where it held, grey where not, paler the nearer it was to flipping), an Entry-fired strip and a stop-room strip; the chosen session's full readings beside the chart; each trade's best and worst close while held (`traceTradeExtremes`); every session in a table. It opens with the strategy's count of back tests and rule versions, and says that an idea read off the chart is a try, to be tested through "What if" (slice 2a).

## Consequences

- Untraced runs, their results and their engine output are unchanged.
- A Studio run emits a trace only once the Studio's companion runs this engine (a restart, which needs the owner's yes); until then a traced run from the Studio completes without one.
- A 5-year daily trace is about 1,260 rows, a few hundred kB in the Research Store.
- Not built here: groups, not-funded candidates and the feature join (1b), the diagnoses (1c), "What if" (2a) and the search (2b).
