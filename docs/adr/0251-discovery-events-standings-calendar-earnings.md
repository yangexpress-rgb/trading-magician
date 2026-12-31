# ADR 0251: Discovery events read standings across the universe, the trading day of the month and earnings reactions

- **Status:** accepted (2026-12-31). Discovery value design v2 (agreed 2026-12-31, Drive 1yXJCHabKr2RVJpOFghv8YmmFO5cBU5ef), build B1: what the frozen named list (Drive 1R0x0832tJViHkohfCstQ1ubsUTpM8z2P, 12 ideas, 13 tries) needs in events.
- **Date:** 2026-12-31
- **Design refs:** N981. Builds on ADR 0248 (discovery after an event) and ADR 0250 (rise, fall or either, N980).

## Context

Ideas 2, 3, 4 and 12 rank each stock against the other members on the day ("top tenth by 12-1 return", "5-day return in the bottom tenth"), which events refused. Idea 7 needs the second-to-last trading day of the month and idea 3 the first, and no metric read the calendar. Ideas 8 and 9 start at the first close after an earnings release, and the earnings window metric was refused in events (a yes/no, `is_true`).

## Decision

1. **Standings across the universe.** An each-stock event may compare a metric of the stock itself with `top_quintile`, `bottom_quintile` and the new `top_tenth` (fraction ≥ 0.9) and `bottom_tenth` (fraction < 0.1). The companion reads every member's values first, then places each stock among that day's members exactly as the group strategies' standings pass does (at least 50 known values, ties share the lower rank). The tenths are offered in the Strategy Lab too. Named and every-bar events still refuse them.
2. **Trading day of the month** (`trading_day_of_month`, from the start or the end): 1 on the first or last NYSE trading day. The second-to-last is `from end = 2`.
3. **Earnings reaction** (`earnings_reaction`, each stock, discovery events only): on the first close after a release in Pattern Lab's releases (lab.earnings_release, members from 2016), that close / the close before the release − 1. A release before the open or during the session reacts that day, one after the close the next day. Every other day reads 0, so "≥ 0.05" or "≤ −0.05" is false there and "first bar it becomes true" fires on the reaction day; a threshold at 0 would be true on ordinary days and is not meaningful. The run stops if Pattern Lab holds no releases for the period.
4. **Older hosts** never get these runs: the ML host lists `event-cross` (standings) and `event-calendar` (both metrics).

## Consequences

- An each-stock run with a standing reads the universe twice; the second pass is the usual one.
- The earnings metric is hidden from the Strategy Lab's metric picker: back tests and paper strategies have no releases table behind it.
- Fingerprints of stored runs are unchanged (no new fields with defaults).
