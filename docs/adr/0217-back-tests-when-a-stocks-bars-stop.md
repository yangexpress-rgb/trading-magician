# ADR 0217: Back tests close a stock whose bars stop at its last price, and show both results

- **Status:** accepted
- **Date:** 2026-12-22
- **Design refs:** N800; design doc §11.2. Builds on ADR 0210 item 7 (the 20-session rule for
  labels) and ADR 0112 (members on each day).

## Context

Bars are read by position, so the engine never noticed that a stock's bars had stopped:

- **They start again.** Tickers are reused. A position in Spectra Energy (SE), bought by Enbridge in
  February 2017, was sold in October 2017 at the first price of Sea Limited, the ticker's next owner.
- **They never do.** The position never closed: a sell order was sent every day, expired every day,
  and the holding kept its last close to the end of the run (Signature Bank, First Republic Bank).

The bars cannot say why they stop. A takeover pays about the last price, a failed company nothing,
and a halted one trades again much later. The app has no feed of delistings to tell them apart.

## Decision

1. **When.** A held stock has no bar for more than 20 sessions (the labels' own rule, `isLongGap`),
   or none for more than the last 20 sessions of the run. Shorter halts change nothing, and a stock
   that stops nearer the end of the run stays open at its last close, as before.
2. **What.** At the end of its last bar the position closes at that bar's close, with the run's
   slippage, and exit reason **Its bars stop** (`bars_stopped`). Orders on that stock still working,
   and an entry decided that day, are canceled, so nothing fills at the price after the gap. Other
   stocks of the same cycle go on.
3. **Both results.** A run that closed any position this way keeps its result with those shares at
   the last price, and beside it the result with them at zero (`metrics.stoppedBars`): the final
   equity less those closing values. Every other trade is the same in both; the money the closing
   freed is not taken out of later trades. Each stock is named with its last bar day, in the result
   tile, in the run's warnings and in `get_backtest`.
4. **Foresight.** Closing on the last bar uses knowledge the day itself did not have. That is a
   settlement of a position nothing can trade any more, not a decision to sell: no rule reads it.
   A long halt is the case it flatters, which is why the stock is named.
5. **Not covered.** State machines and options processes have their own engines, which are unchanged. A signal can still read across a gap for a fixed list or a
   single stock, where no membership ends: the first day back reads as one large move.

6. **Only the feed's own bars count.** The rule reads the run's price series as loaded: the whole
   run plus its warm-up, for every member. Nothing cuts it to a stock's time in the index or to a
   selection window; membership only decides who may be entered on a day. The loaders drop days the
   exchange was closed and a bar still in progress, neither of which is a missing session. A feed
   that answers with only part of the dates would look like bars that stop: Alpaca is read to its
   last page, but a custom REST feed is taken as it answers, so there the named stock and day are
   the check.

7. **Bars carried with no volume are no bars** (N801, added 2026-12-22). After a stock stops, the
   feed can go on answering with a bar a day at the last price and zero volume: Spectra Energy has
   165 of them before Sea Limited starts, Signature Bank 509, Yandex 622. The rule as first merged
   read them as prices, so it saw no gap. More than 20 sessions of them in a row are now left out of
   a stock's or fund's daily bars before the engine reads any, so they neither price, rank nor fill
   anything, and items 1 to 3 apply from the last bar that traded. A shorter stretch stays. The days
   themselves still count as days of the run. A feed that reports no volume at all is taken as it is.
   The Mac's lab data drops every zero-volume bar already (`lab-listing.ts`, rule 1).

**Telling runs apart.** The engine version stays `engine@1`: the regression fixtures that prove other
strategies back test exactly as before fingerprint the whole result, the version included. A reader
goes by two things. A run in which the rule closed a stock has `metrics.stoppedBars` and trades with
the exit reason `bars_stopped`; no earlier run has either. A run without them was made under the
rule if it started after the merge of pull request 758 (2026-12-22), and before it if it started
earlier; of those earlier runs, the ones the rule would change are listed below.

The exit reason joins the check on `backtest_trade` in Core (migration 0191) and in the Research
Store (migration 0010), whose list had also missed the options reasons of 0119 and 0120.

## Stored runs from before this

They are not rewritten. On 2026-12-21 the 1,199 completed runs were read. The 520 with a trade list
were checked trade by trade and gave the 11 below; 660 have no trade list to check (almost all are
options on funds) and 19 made no trade. Read these 11 with this note until they are run again:

| Strategy | Run      | Stock (last bar)    | In the stored run                                  |
| -------- | -------- | ------------------- | -------------------------------------------------- |
| S00393   | 8fb15691 | SE (Spectra Energy) | sold 2017-10-20 at another company's price         |
| S00420   | 3cd1bee2 | NBIS (then Yandex)  | sold 2024-10-21, when trading resumed after a halt |
| S00417   | e5df0fe7 | SBNY (2023-03-10)   | never closed, held at the last close               |
| S00421   | 724771d0 | SBNY (2023-03-10)   | never closed, held at the last close               |
| S00423   | 9d2b590f | SBNY (2023-03-10)   | never closed, held at the last close               |
| S00460   | 4c836e1c | FRC (2023-04-28)    | never closed, held at the last close               |
| S00461   | 65c9958b | SBNY and FRC        | never closed, held at the last close               |
| S00462   | c4905bb1 | SBNY and FRC        | never closed, held at the last close               |
| S00463   | d44f4613 | FRC (2023-04-28)    | never closed, held at the last close               |
| S00464   | 5d2c70b6 | SBNY and FRC        | never closed, held at the last close               |
| S00467   | b4d8f9e7 | SBNY and FRC        | never closed, held at the last close               |

Under the rule as first merged (N800 alone, pull request 758), only FRC in this list closes on its
last trading day. SE is still sold in October 2017, and SBNY and NBIS close at the right price but
about two years late, on their last carried bar (2025-03-21 and 2024-08-19). Item 7 corrects all
three. A re-run of S00393 on 2026-12-22 showed a second case like SE, not in the stored run because
its member list lacked the stock: XL Group, bought by AXA in September 2018, sold in December 2020
at another security's price.

A stored run is also out of date once the same back test has been run again on newer rules or data.
Such a run is marked "Superseded" wherever its results are shown, naming the later run (N802). The
first marked are the stored runs behind S00402, S00429 and S00431, replaced by the runs of
2026-12-22.

## Consequences

- A run on a group with former members can differ from the same run before this, in both directions.
- `packages/backtest/src/stopped-bars.test.ts` covers each case: for good, more than 20 sessions,
  exactly 20, near the end of the run, an entry decided on the last bar, and slippage.
