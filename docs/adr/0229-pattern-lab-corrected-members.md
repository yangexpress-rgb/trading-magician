# ADR 0229: Pattern Lab reads the corrected member list, the index outlook keeps the earlier one

- **Status:** accepted (2026-12-27; ordered by the reviewer 2026-12-26 20:50 and 2026-12-27 00:22 New York:
  its own change with its own comparison, on Monday)
- **Date:** 2026-12-27
- **Design refs:** N902; design doc §16.10. Follows ADR 0227 (the bars) and N880/N882 (the list).

## Context

N880 corrected 18 periods of the index member lists that were priced as another company or counted a
company twice (E. I. du Pont before September 2017, SanDisk, SunTrust, TECO, ViacomCBS and Paramount,
Kors with Capri). N882 kept the Local Companion on the list as it was, because two readers rest on it:
Pattern Lab and the index outlook. The outlook has since taken its corrected version into use, which is
made by applying corrections to the earlier list and gives no number on another one. So the companion's
list can't simply be replaced.

## Decision

1. **Two lists side by side.** The companion pulls both from the app: the earlier one into
   `companion.membership_period` as before, the corrected one into `companion.membership_corrected`.
2. **One view for Pattern Lab.** `lab.pattern_membership` gives the list the switch names. Discovery runs,
   ranks and the Pattern Lab checks read it. `lab.membership`, which the outlook, the ML feature store and
   every other reader use, does not change.
3. **A period both lists have keeps its price source.** A corrected one is priced as the company the
   corrected list names, so CBS, ViacomCBS and Paramount are one company there.
4. **New companies come from the market store alone** (ADR 0227). They have no download of their own: the
   feed answers their old tickers with today's owner of the ticker. The switch therefore needs the copy on.
5. **One command each way:** `tm-companion lab-bars members corrected` and
   `tm-companion lab-bars members held`. The next lab pass ranks every day again; until then discovery runs
   wait. Going back gives the ranks as they were, value for value. Stored runs, their labels and ledgers
   are never written.
6. **The check** is `python -m lab.compare_bars` on two copies of the database. Own features of the stocks
   in both lists must be equal. A rank moves because the day's members changed, and to show that nothing
   else moved it, every rank of the new side is worked out again from the stored features.

## Consequences

- Every rank of a day on which the lists differ can move a little, so a discovery run's fingerprint changes
  and the earlier reference run is replaced by one on the corrected list.
- The outlook and Pattern Lab read different member lists until the outlook has a version made for the
  corrected one. N882's guard in the app stays until then.
