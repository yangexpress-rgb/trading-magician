# ADR 0237: Paper flattens in the session's last minute

- **Status:** accepted (2026-12-29; the owner ruled at 10:24 New York that the five-minute lead should not exist, and at 10:30 that the market order must go out at 3:59 PM)
- **Date:** 2026-12-29
- **Design refs:** N944; design doc §8.6. Amends ADR 0090 (O156).

## Context

Flatten at session end closed paper positions from 15:55 by the clock (`SESSION_END_LEAD_MS` = 5 minutes). Back tests close at the last bar's close (16:00). Ways to get a fill at 4:00 on Alpaca:

- Market-on-close orders (`time_in_force: cls`) are refused after 15:50. Paper fills them at the bid, not the auction, adds random partial fills, and expires the rest after the close. Live accounts generally can't use them.
- Options orders take only `day` and `gtc`.
- A market order sent at 16:00 misses the session.

## Decision

1. Paper sends its session-end closes from 15:59:00 (12:59 on early-close days): market orders for stocks and ETFs; options keep their limit close (§8.3).
2. The paper fill model is unchanged otherwise. Back tests keep closing at the last bar's close.
3. A close the bell cuts off (unfilled or part filled at the close) is followed by a new try once the next session is open, for what is still held, at most three tries in all. It is logged as a safety close with its own reason ("after the close cut it off") in the incident log and as a notification. No migration: it is the existing `safety_close` incident.
4. Entries are not blocked before the close (the last-five-minutes block in the time-window review was dropped with the lead).

## Consequences

- On paper, Alpaca's fill lag (20 s to minutes on this account) means some 15:59 orders will not fill before 16:00. Those positions are held overnight and sold at the next open.
