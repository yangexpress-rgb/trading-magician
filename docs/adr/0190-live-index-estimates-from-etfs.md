# ADR 0190: Live SPX and NDX estimated from SPY and QQQ

- **Status:** accepted
- **Date:** 2026-12-10
- **Design refs:** N687. Builds on ADR 0146 (indices strip, Cboe delayed quotes) and ADR 0160
  (Alpaca Algo Trader Plus, SIP). Yong's pick "A: Free estimate from SPY/QQQ" on 2026-12-10, from
  the options report "Real-time SPX and NDX: options and costs" (Drive, 2026-12-10).

## Context

Yong asked for real-time SPX and NDX in the indices strip. The strip shows Cboe's 15-minute delayed
quotes (ADR 0146). Alpaca, even on Algo Trader Plus, has no index levels: its index-options docs
leave the underlying index level out, its beta index endpoints were withdrawn on 2026-07-24, and its
staff say there are no plans for index data. Licensed real-time values cost $99/mo for one person
(Massive Indices Advanced, individual licence) or about $2,500/mo to show every member (Massive
Indices Business, or direct Cboe and Nasdaq licences). SPY and QQQ trade on the SIP feed the app
already pays for.

## Decision

1. **The estimate.** For SPX (from SPY) and NDX (from QQQ):
   `ratio = official index close on day D / ETF close on day D`, and
   `estimate = live ETF price × ratio`. D is the index's last finished session in the strip's daily
   figures. ETF closes are Alpaca daily bars with the `all` adjustment, so an ex-dividend morning's
   prior close is already lowered by the dividend. The ETF price is the SIP NBBO midpoint when both
   sides are there and the spread is at most 0.1%, else the last trade. The change is against the
   previous session's ETF close × ratio, which is the official index close when D is that session.
2. **The poll.** The indices job runs every 5 seconds while estimates are on (Yong, 2026-12-10); Cboe's quotes are
   still read once a minute (ADR 0146). In the regular session only, one Alpaca snapshots request
   for SPY and QQQ per pass (about 12 requests a minute), on the app's Alpaca key. The ratio is
   rebuilt each New York day, when the index's daily figures move, and every 30 minutes.
   `INDEX_ESTIMATES=off`, the Alpaca fake, or no app key sends none.
3. **The strip.** In the session an index with a fresh estimate (under 2 minutes old, priced after
   the open) shows state `live`: "≈ 7,401.23", "Live est. from SPY · 10:32:15 AM", and under it
   Cboe's "Official 7,398.50 · 15-min delayed 10:17 AM" when that quote is fresh. The day range
   stays Cboe's official one. Before the open, after the close and when the estimate is stale the
   strip falls back to ADR 0146's states. The strip reads its index rows again every 5 seconds while the tab
   is visible (`/api/v1/research/index-strip`). The same rows show as a block at the top of the
   phone's Home and a banner in the desktop sidebar (N688), with the VIX and the Fear & Greed
   score under SPX and NDX (N694). The VIX has no estimate.
4. **Accuracy is measured, not assumed.** Each Cboe quote is matched to the estimate made within 30
   seconds of the quote's own time (15 minutes earlier) and the gap kept per day (10 days) on the
   index's snapshot. The strip's footnote names the latest day's average and largest gap; the
   worker logs each index's day summary at the after-close read.
5. **Correction from the records (N695, Yong 2026-12-10).** Each match also gives
   `official / uncorrected estimate`. From the third match of the day, the live estimate is multiplied
   by the median of the day's last 10 such factors (each within ±1%; a new day starts over). This
   removes the slow error (the ETF's premium or discount to its index, a ratio built on a late or
   close-only file) while the ETF's live moves still drive the value. The gaps of both the shown and
   the uncorrected estimate are kept, every match is logged ("index estimate matched to Cboe"), and the
   after-close log names both day summaries.
6. **SPY and QQQ's own prices (N700, Yong 2026-12-10).** The ETF reads the estimate is built on are
   also shown as SPY and QQQ rows in the phone Home block and desktop sidebar banner: the last SIP
   trade (the midpoint when none), change against the ETF's previous close, "Real time" in the
   session and "Last · time" after it. No extra request: the worker stores the last trade with each
   estimate.
7. **Display only.** Conditions, rankings and back tests keep reading finished daily bars (ADR 0007,
   ADR 0146 decision 4). No migration: the new fields live in the snapshot JSON.

## Consequences

- Live index levels with no new cost. They are estimates and say so; an ETF can lead or lag its
  index slightly in the first minutes and in fast markets.
- A licensed feed (Massive, Cboe, Nasdaq) can later replace the estimate per index without changing
  the strip's states.

## Amendment 2026-12-24 (N833)

Cboe's delayed quotes are no longer read (ADR 0218). The estimate stands alone: there is no official
value under it, no correction during the day (N695) and no new accuracy readings. The label is
"Estimate from SPY" or "Estimate from QQQ". After the close the strip shows the last published close
with its date, which for the finished session arrives in the evening.
