# ADR 0245: live orders held after new code, and after the live switch comes on

- **Status:** accepted (2026-12-31). Step 4 (part 3) of the agreed TradeStation design (v5, Drive 1GH_hlahAtwWi1-FXmRwRceAljTQYUkcT), decision 8.
- **Date:** 2026-12-31
- **Design refs:** N962. Builds on ADR 0241 (live service, watch paths) and ADR 0244 (live send guards).

## Context

New code on the live path must not send real orders before it has been seen working on the simulator, and in the first weeks of live the owner wants to look before it does.

## Decision

1. **One hold per commit** (`live_deploy_hold`, migration 0214, not a tenant table). Railway redeploys the live service only when a live-path file changed, so the service opens a row for its commit (`RAILWAY_GIT_COMMIT_SHA`) when it starts; a restart on the same commit keeps the row.
2. **The simulator check.** Since the hold began, at least one TradeStation SIM order was sent and linked, and no SIM send is waiting on a lost answer.
3. **The owner's release.** While the account has fewer than 20 New York days with linked live orders, the owner also releases the hold in Settings, as an admin and with his password; it is audited (`live.deploy_hold_released`). After that the check alone ends it.
4. **Where it bites.** In the send path for live orders, after start-up matching and before the runaway breaker: a held commit makes the order wait for the next pass. Paper, SIM and dry runs never wait.
5. **The live switch going on** (decision 10, `live_switch`, same migration). The live service records the switch at each start and keeps the time it last went from off to on. A live run started or resumed before that time pauses at its next live send ("resume this run with your password"); the owner's resume, with his password, lets it go. A restart with the switch still on keeps the first time.
6. Settings › Trading platforms shows the hold when there are live platforms: the commit, what it waits for, and the release button.

## Consequences

- Without `RAILWAY_GIT_COMMIT_SHA` (local runs, tests) there is no hold.
- A SIM strategy must trade on new code before live sends; with no SIM run, live waits, as designed.
