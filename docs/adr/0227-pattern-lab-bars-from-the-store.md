# ADR 0227: Pattern Lab's daily bars are copied from the market store

- **Status:** accepted (2026-12-26; plan accepted by the reviewer 20:48 New York, switched on without a
  gate and checked afterwards by the owner's direction of 20:54)
- **Date:** 2026-12-26
- **Design refs:** N896; design doc §16.10. Builds on ADR 0223 (the store) and ADR 0205 (Pattern Lab).

## Context

Pattern Lab works out its features, ranks and labels from `lab.bar`, which the Local Companion
downloads itself. The Mac Studio's market store holds the same days corrected every night: volumes
Alpaca changed later, members priced as the company they were (N880), and histories adjusted again
after a dividend. Two copies of the same prices drift apart, and only one of them is checked.

## Decision

1. **Copy, not a second reader.** After each finished night update, `python -m lab.bars.copy_in` lays the
   store's daily bars out in `lab.bar`'s own shape and the companion's lab pass replaces what differs.
   Everything that reads `lab.bar` follows without a change. The store is only read.
2. **The companion's own downloads stay.** The day's bars after the close (the 16:31 run), the
   20:15 second read, the whole-history download after a dividend and first downloads go on. They
   are the reserve when the night update has not finished. The store's bars replace them that night.
3. **Every replaced value is kept**: bars with their cause in `lab.bar_prior`, library features in
   `lab.feature_prior`, ML rows and labels in their own revision tables. Ranks and market context are
   worked out again from the kept features, so they keep no revisions of their own. Stored discovery
   runs with their labels and ledgers, and the outlook's frozen tables, are never written.
4. **Tolerance.** A stock whose prices differ beyond T1 on more than five days, for another reason
   than a re-adjustment, waits until it is named with `--accept`. When the rest together exceed T1,
   nothing is copied until the day it comes from is named too. A day only the Lab has is never removed.
5. **Off by default, one command each way**: `tm-companion lab-bars copy on --accept A,B` and
   `tm-companion lab-bars copy off`. Off puts the kept values back at the next lab pass; a stock whose
   bars changed again since is downloaded as before the copy.
6. **The member list does not change here.** Pattern Lab keeps the list from before N880 (N882); the
   corrected one is a change and a comparison of its own.
7. **The check after the switch** is `python -m lab.compare_bars` on two copies of the database, on the
   T3 line for a change of bars (`docs/tolerances.md`, amendment of 2026-12-26).

## Amendment, 2026-12-28 (N937)

Decision 2 no longer holds for a history that has ended. The companion read every instrument's last ten
days again after each close, former members' too. For ADS, DD and QRTEA, whose prices the store had
corrected (N905, N910), the feed's figures no longer fitted, so the companion downloaded the uncorrected
history whole and ranked every day again, until the next copy put it right: every trading day. While the
copy is on, a history that ended more than ten days before the last copied day is now the store's alone
and counts as read. Switched off, the companion downloads it as before.

## Amendment, 2026-12-30 (N953)

The companion's own downloads now carry the hand-kept corrections (`sourcedData`: joined tickers, stray
prints, dividends taken off twice), as back tests and the store do. N882 had kept them out until the owner
adopted the corrected prices, which happened on 2026-12-27. Left out, they undid the copy: when a
re-adjustment made the companion download a corrected stock's whole history again, the uncorrected prices
came back. The next copy then found more than five differing days, and held the stock unless it was named.
AstraZeneca and Becton Dickinson were held so in the copy of the night of 2026-12-29. The member list the
outlook reads stays the one from before N880. Former members read by ticker (N749) stay as they are.

## Consequences

- The copy waits while an outlook run is near, like back tests do, so a run never reads a half-changed
  history.
- The first copy changes many bars; later nights only what the store corrected.
- The kept values take space on the Studio. Nothing deletes them.
- A dividend after the store's last day moves the Lab's whole history first. Such a stock waits for the
  next night, when both are on one basis.
