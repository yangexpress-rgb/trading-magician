# ADR 0241: The live service and dry runs on TradeStation live accounts

- **Status:** accepted (2026-12-31). Step 2 of the agreed TradeStation design (v5, Drive 1GH_hlahAtwWi1-FXmRwRceAljTQYUkcT), agreed by Yong at 17:51 New York on Dec 30. Yong said yes at 18:40 New York on Dec 30 to creating the Railway service "live" after this step merges.
- **Date:** 2026-12-31
- **Design refs:** N958. Builds on ADR 0109 (live gate), ADR 0240 (TradeStation Connect).

## Context

Live trading must stay apart from everything else in the one app: research, discovery, paper and back tests must never wait for it, and a deploy of the worker must not touch a live run. Before any live order, each strategy runs a dry run of 5 trading days with at least one entry and one exit, beside an Alpaca paper twin.

## Decision

1. **Runs and platform checks are split by mode.** `strategy_runtime.dry_run` (migration 0212) marks a live run that sends nothing; a CHECK keeps it on live runs only. New overloads `claim_strategy_runtimes(..., trading_mode)` and `claim_broker_checks(..., trading_mode)` lease one mode only. The worker leases paper runs and paper platforms; the old three-argument functions stay for code mid-deploy.
2. **The live service** (`apps/worker/src/live-main.ts`, `pnpm --filter @tm/worker start:live`, `TM_SERVICE=live`, `deploy/railway/live.json`) leases live runs and checks live platforms, with its own small pool (3 connections) and its own half of the owner's TradeStation limits. It reads Alpaca prices by REST and opens no stream, so the worker's stream is untouched. It refuses to start without `TM_SERVICE=live`. Only it opens live credentials. Its watch paths are `deploy/live-path.txt`.
3. **TradeStation live accounts take dry runs only.** A live TradeStation key and platform can be added with the live switch off (admin, live key and real-money acknowledgement as before). A start on such an account records `dry_run = true`, needs no live switch, and keeps the real-time feed rule and the pilot caps. A dry run's account resolves to the app's simulator for every order: nothing reaches TradeStation's order endpoints. Its shadow book starts empty.
4. **Real live orders** still need `LIVE_TRADING_ENABLED`, which only the live service is ever given, and the §6 conditions (Alpaca's written answer, a tested restore, a drill, and the owner turning the switch on with the password). Alpaca live platforms behave as before.
5. **The start dialog says so.** On a TradeStation live account it reads "Start a dry run?" and the owner confirms that nothing is sent.

## Consequences

- Until the Railway service exists, live runs are leased by nobody: a dry run waits, and nothing else is affected.
- The twin view, TradeStation balance and position reads in the dry run, outside holdings and the password re-check come in the next steps (SIM stocks, safeguards).
- A change to a shared file the live service runs (listed in `deploy/live-path.txt`) redeploys it; other changes do not, so it can run older code of the worker package for a while. Migrations stay additive for that reason.
