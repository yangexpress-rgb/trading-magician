# ADR 0263: Joined bars say how many half hours they lack

- **Status:** accepted (2027-01-02). Hourly back test plan v0.1, item 2.5; Yong included it on
  2027-01-02 ("Include optional 2.5 for joined-bar component counts. The actual store installation
  requires separate authorization.").
- **Date:** 2027-01-02
- **Design refs:** N1002. Closes the gap ADR 0260 left ("a joined bar missing a half hour"). Builds on
  N847 and ADR 0230 (clock-hour bars joined from 30-minute bars), N955 (4-hour bars).

## Context

Hourly and 4-hour bars are joined from Alpaca's 30-minute bars. Alpaca sends no 30-minute bar for a
half hour in which nothing traded, and the joined bar keeps its whole slot's times, so the intraday
check (ADR 0260) couldn't tell it from a whole bar.

## Decision

1. **The join counts its parts.** The Alpaca adapter (`toSeries`, `packages/alpaca/src/market-data.ts`)
   counts the 30-minute bars behind each hourly and 4-hour bar. A bar with fewer than its slot holds
   (1 for 9:30–10:00, 2 for a clock hour, 7 for 9:30–13:00, 6 for 13:00–16:00, fewer on a 13:00 close)
   carries `partsMissing`. A whole bar carries nothing, so every whole bar, series and data version
   is exactly as before.
2. **The expected parts come from the session, not a fixed hour (Yong, 2027-01-02).** The count is
   the slot's own length in half hours, and the slot is already cut at the open and at the close.
   So the 9:30–10:00 opening bar is whole with its one 30-minute part. On a 13:00 early close the
   hours are 9:30, 10, 11 and 12, and the day's one 4-hour bar is 9:30–13:00 with seven parts. A
   bar past an early close is never made. Tests cover both (`auctions.test.ts`: the 9:30 half hour;
   27 Nov 2026 whole, with its last half hour missing, and as one 4-hour bar).
3. **Distinct parts (Yong, 2027-01-02).** The join counts distinct 30-minute start times, not
   bars received. Two bars both starting at 10:00 with none at 10:30 leave the 10:00–11:00 bar one
   part short. Nothing upstream promises Alpaca or the store never repeats a bar, so the count
   itself holds the rule. Test: `auctions.test.ts`, "counts distinct half hours" (fails on a count
   of bars).
4. **The check reads it.** The intraday check counts such a bar as `incomplete`. It keeps its slot
   as the span matched against positions, and records `partsMissing` with the bar as received.
5. **Both runners, one code path.** Railway's worker reads Alpaca through this adapter. The Studio's
   store serves 30-minute bars built from its 1-minute bars (none for a half hour with no minute)
   through the same adapter, so it counts the same way. The store needs no code change, but the
   Studio only runs it once the store's checkout is updated: a store install, on the owner's
   separate yes.

## Consequences

- No price, fill or result changes: the engine never reads the field.
- Railway runs show these bars after the next deploy. Studio runs show them after the store install.
- Weekly bars (joined from daily ones) are not counted: a missing session is already a daily gap.
