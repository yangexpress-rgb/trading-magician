# ADR 0262: Historical members only, the member history a run read, and picks by span

- **Status:** accepted (2027-01-02). Hourly back test plan v0.1, item 2.1 (Drive
  1SMrFSG993usQEs5FnSexpiTjKA2axAxnic-YjlcZ-dI); design v0.2 "fail-closed membership". Yong approved
  the plan's direction on 2027-01-02.
- **Date:** 2027-01-02
- **Design refs:** N1001. Builds on N324 and ADR 0112 (point-in-time S&P 500), N765 (Nasdaq-100),
  N761 (changes kept by hand after the import), O208 (membership on a run's face).

## Context

A back test of the S&P 500 or the Nasdaq-100 reads members as of each day when the app holds the
group's history for the run's days. Three gaps were left for research that relies on it:

- When no stored periods answered, the run quietly fell back to today's list.
- A run didn't record which history it read, when the hand-kept changes after the import were last
  checked, or how many members had no instrument.
- Picked members (ADR 0082) were checked against today's list, so a 2019 pick of a company that
  left the index since was refused.

## Decision

1. **Historical members only.** A built-in group may set `historicalOnly: true`. Its back tests then
   fail, and never fall back to today's list, when:
   - the group has no member history in the app;
   - the run's days lie outside what the history describes (from its first day to the later of the
     import's last day and the hand-kept changes' check);
   - no stored periods answer for the run's days.

   The first two are refused at start (`historical_members`), before the run is queued. All three
   are refused again when Railway resolves the members. Absent means today's behaviour.

2. **What the run records.** For a point-in-time group, the run's `membership` adds:
   - `source`: the imported file's name, SHA-256 and first and last days, the day the hand-kept
     changes were last checked, and how many hand-kept changes fall in the run's days;
   - `unresolved`: members with no instrument;
   - `historicalOnly`, when set.

   When hand-kept changes fall in the run's days, a warning names them and the day they were last
   checked.

3. **Picks by span.** For a group with a history, a picked symbol is accepted when it was a member on
   some day of the run, under its own symbol or the one it trades under now (renames). Other groups
   keep today's list.

4. **Membership on each signal date (Yong, 2027-01-02).** The engine already reads a point-in-time
   group per evaluation. Each Selection round ranks and enters only the members whose span covers
   that round's New York day (`membersOnDay`, engine). A stock that joins during the test becomes a
   candidate from the day it joins; one that leaves stops being a candidate the day after its span
   ends, even while its bars run on. This PR pins that behaviour with tests
   (`packages/backtest/src/membership-per-day.test.ts`): a leaver is never bought after it left, and
   a joiner is bought only from its join day, where without the history both are bought as soon as
   they qualify. A position already held when its stock leaves follows the strategy's own exit rules
   (for example "Left the group"), as before.

## Not covered

- Paper and live runs keep today's list, as before.
- Whether a stock that was a member is priced in the store is still found when bars load, and counted
  as before (`priceable`).

## Consequences

- No stored result changes. The new fields appear on new point-in-time runs only.
- A T01–T05 strategy sets `historicalOnly` so a gap in the history can't turn into survivorship bias.
