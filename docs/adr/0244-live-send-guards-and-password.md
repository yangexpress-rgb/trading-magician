# ADR 0244: TradeStation safeguards, part 2: last checks before a live send, and the password for live actions

- **Status:** accepted (2026-12-31). Step 4 (part 2) of the agreed TradeStation design (v5, Drive 1GH_hlahAtwWi1-FXmRwRceAljTQYUkcT), §3 items 5 and 6 and decision 9.
- **Date:** 2026-12-31
- **Design refs:** N961. Builds on ADR 0241 (live service), ADR 0242 (send records), ADR 0243 (part 1).

## Context

A real-money order must not go out in a burst, at a price far from the market, or from a strategy whose Studio readings have gone stale, and the live service must know what TradeStation already holds before its first send. A browser session alone must not be enough to widen what live does.

## Decision

These checks run in the runtime's single send path, only for live runs past their dry run (paper and dry runs never see them), after the existing caps and the cash rule:

1. **Start-up matching.** Each process reconciles every account once against the broker before anything else on it; a live order waits until its account has been matched since the process started.
2. **Runaway breaker.** 10 orders that left for the account in 10 minutes, or 40 on the New York day (from `broker_send`), engage the account's kill switch with the reason, which pauses its runs and cancels its working orders. The owner releases it as any kill switch.
3. **Price check.** The order's limit (else its decision price) must be within 5% of the market's price now (mid of bid and ask, else the last trade), from a quote at most 60 s old. A stale or missing price or a halt waits for the next pass; outside the band the order is refused with the figures.
4. **Studio-freshness guard.** A strategy whose rules read model scores (the Mac Studio is the ML host) makes no new entries while the Studio has not contacted the app for over 30 minutes; the entry is refused with the reason. Exits still go, and only that strategy is affected.
5. **Password for live actions.** Start on a live account, resume a live run, change a pilot cap and end the pilot need the owner's password typed again (Better Auth `verifyPassword`). The screens ask for it in one dialog and retry; it is never stored or logged.

## Consequences

- Still to come (part 3): live accounts held after a deploy that touched the live path, released by the simulator check plus the owner's tap for the first 20 trading days.
- The borrowing and shorting switches, when they are added, join the password list.
