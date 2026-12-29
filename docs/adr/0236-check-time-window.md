# ADR 0236: An optional time window on Check Entry and Check Exit

- **Status:** accepted (2026-12-29; the owner accepted the review of "Optional time window on the Entry and Exit checks" and its decisions at 10:19 New York, and asked for the build at 10:20)
- **Date:** 2026-12-29
- **Design refs:** N943; design doc §8.4. Builds on ADR 0078 (the three schedule boxes) and ADR 0233 (Before the close).

## Context

Three intraday SPY strategies (S00504–S00507) had no way to say a clock time: "enter at 15:50", "sell at 9:40", "only in the first hour". The review (Drive doc 10hheE3e2zjZ7Xj8R6sjuHCbDvMEFE12-ROPqRIuISiM) found:

- Both engines decide every check through `scheduledPeriod`, so a window placed there holds in back tests and paper alike.
- An Every check exists at the 16:00 bar end in both engines, and its orders fill at the next open.
- 1st, 2nd and Before the close fire at the first check at or after their slot, so a late check would slide into a window if the actual time were tested.
- Every per-cycle stop (time, ATR, expected move, trailing, option exits, rolls) runs inside the Check Exit gate.

## Decision

1. `schedule.window = { from, to, firstDate?, lastDate? }`: from and to are HH:MM New York wall-clock times, both included, on every trading session. The optional dates limit the sessions, both included. Absent means no window and the same behaviour as before. It is an optional field: no schema version change, and stored definitions keep their hashes.
2. A check runs only when the bar it checks ends inside the window. Every intraday bar is tested at its bar end. 1st, 2nd and Before the close are tested at their set slot (open + 1 or 2 bars, close − 1 bar), so a late check never moves into a window. A windowed check never runs at or after the session's close (16:00, or 13:00 on early-close days). Times do not shift on early-close days.
3. The window gates the check, not the fill. The fill model is unchanged.
4. Refused (errors): with Last, any 1-day bar or Before the open (`window_check_kind`), in an options process (`window_process`), with options legs or options rules (`window_options`), from > to (`window_from_after_to`), and first date after last date (`window_dates_reversed`). from = to is a valid one-slot window. An exit window needs a Check Exit to live on (`exit_window_needs_schedule`). The shape enforces this, and the builder offers the window only once a Check Exit is picked. State machines have no Check Entry or Check Exit.
5. Warnings: no bar end of the check's size in the window (`window_no_bar_end`), a window outside 9:30–16:00 (`window_outside_session`), dates with no trading session (`window_no_trading_day`), a window that has passed (`window_passed`), and an exit window over stops (`exit_window_stops`).
6. An exit window gates exactly what Check Exit gates: Exit when and every exit rule, stops included. Independent of it: Flatten at session end, the strategy trailing stop, loss halts, and expiry, assignment and dividend closes.
7. Fire-when counts (confirmations, cooldowns, once per cycle) carry over from one window to the next, as they do overnight. The summaries say so.
8. Paper: a windowed Every check on rules that read no intraday bars goes by the clock (the newest bar end of its size), as back tests step on that bar size.
9. The MCP summary states Check Entry and Check Exit, with the window in words: "only between 3:50 PM and 4:00 PM ET every session", "only at 9:40 AM ET on 2027-01-15".

## Consequences

- An engine built before this change drops the field silently. Windowed back tests on the Studio wait for its companion to restart onto this build.
- The paper flatten timing (3:55 by the clock, against the back test's 4:00 bar close) is a separate fix.
