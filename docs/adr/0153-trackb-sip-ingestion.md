# ADR 0153: Track B S1, SIP trades and quotes reach the Local Companion through its data channel

- **Status:** accepted
- **Date:** 2026-12-03
- **Design refs:** N559. Track B brief v0.2 (Yong, 2026-12-03), §3.1 to §3.4; Yong's S1
  go-ahead on 2026-12-03 ("propose the simplest route … and proceed with it", unless it needs a
  new credential, a new paid service or a key entered anywhere). Builds on ADR 0052 (per-key
  Alpaca budget) and ADR 0121 (research on the Local Companion).

## Context

Track B studies order flow from SIP trades and the NBBO for SPY, then QQQ, over 144 sampled days
from 2025-11-03. Step 0 showed that the free Alpaca plan serves these historically and that a
day's tape ties out exactly to Alpaca's SIP daily bar. The study runs on the Local Companion,
which holds no Alpaca key, while the admin's key lives only in the cloud (KMS). A day is about
3.85M quotes and 0.49M trades, about 440 pages of 10,000 rows.

## Decision

1. **The route: a new data-request kind, `trackb_sip`**, on the companion's existing fetch
   channel. The worker fetches one Alpaca page (trades, quotes or the raw daily bar, `feed=sip`)
   with the admin's key inside the key's background budget and returns the page and its next
   token. Only an admin of the options key may ask; symbols are limited to SPY and QQQ. Answers
   sit in Core only until the companion takes them, as with every other kind. No new credential,
   service, bucket or paid plan; the key never leaves the cloud.
2. **The sample is drawn once** (`tm-companion trackb-plan`): full trading days from 2025-11-03
   to the end of the last complete month, early closes excluded, VIX terciles by rank from Cboe's
   VIX history (a dated copy and its sha256 kept), 48 days a stratum by a seeded shuffle with at
   most 5 a month; the rest of each shuffle, in order, are that stratum's reserves.
3. **A day is all or nothing.** The companion fetches the day's windows into a raw folder; Python
   (pyarrow 25.0.1, installed into the companion's own environment) writes the final tape
   (canceled and incorrect trades removed and kept aside, corrections kept), the quotes, session
   and auction flags, and ties the tape out to the SIP daily bar exactly (conditions M, Q and 9
   excluded from volume, per Alpaca's daily-bar rules). A failed tie-out is retried whole up to
   three times, never spliced, then replaced from the stratum's reserves. The raw pages are
   deleted.
4. **The storage checkpoint** after the first stratum projects the full study's size; above
   60 GB the remaining strata drop to 32 days each.
5. SIP data stays on the Mac. Nothing of it is committed or sent anywhere else.

## Consequences

The fetch is bounded by the channel's four open requests and the worker's poll, about a day for
SPY. The `trackb-probe` Railway service is no longer needed for S1. `tm-companion trackb-report`
writes the S1 report from the day manifests.

## Amendment (2026-12-03): pacing the page requests

The first run spent most of its time refused: each page was a request plus a status read every
second, over three lanes, against the companion's 120 calls a minute, and a refused status read
abandoned the request and asked again, leaving unread answers holding the four open slots for up
to an hour. The companion now paces its own calls (90 a minute by default, `--calls`), first looks
for an answer after the worker's 3-second loop and then every 1.5 seconds, and waits out a refusal
and reads the same request again, never re-asking. The cloud's limits are unchanged.

## Amendment (2026-12-12): raising our own limits (N706)

QQQ's stressed days ran at about a page every few seconds. Every limit was on our side: the
companion paced itself at 90 calls a minute under the cloud's 120 per pairing (shared with the
regular companion's pushes), only 4 requests could wait at once, and the worker answered them one
at a time on a 3-second loop. Alpaca's market-data limit on the admin's key follows its plan
(10,000 a minute on Algo Trader Plus, ADR 0178), far above any of these. On Yong's say-so
(2026-12-12): a platform admin's companion gets 1,200 calls a minute (everyone else keeps 120);
study pages (`trackb_sip`) have their own 16 open requests, counted apart from the companion's
other 4 so a download never blocks the companion; the worker answers 8 requests side by side and
starts its next pass at once while requests keep coming; and the download paces at 1,000 calls a
minute over 12 lanes, first looking for an answer after 1 second and then every 0.75 seconds
(`--calls` and `--concurrency` still override). The pages, their order within a window and the
tie-out are unchanged; only how many are in flight changes.

`trackb-plan --top-up` can fill a stratum the monthly cap leaves short, raising that stratum's cap
only as far as needed and keeping the plain picks first; it is used only on Yong's say-so.

## Amendment (2026-12-04): days the bar left Texas Stock Exchange prints out of

Four early S1 days missed the exact tie by exactly their prints on venue F, the Texas Stock
Exchange's SIP participant ID (trading since July 2026), to the share and the trade; days with F
prints from October on tie exactly. Alpaca's daily bar evidently left TXSE out until late
September 2026. Yong decided (2026-12-04) that such a day counts as tied out: the tie-out passes
when the residual is zero (`tie_rule: exact`) or equals exactly the day's counted F volume and
trade count (`tie_rule: bar_omits_txse`). F prints stay in the tape. `python -m trackb.retie`
re-checks stored tie_failed days from their Parquet. The S1 report lists the days under each rule
and takes, per stratum, the first 48 ok days in plan order, so reserves fetched to replace days
that now pass are kept but not used (`selected-<symbol>.json`).

## Amendment (2026-12-06): QQQ follows SPY's study days

Yong accepted S1 for SPY and asked for QQQ to run alongside S2 under the same tie-out rule and
same-stratum replacement. Brief §3.1 uses the same days for both symbols, so QQQ tries SPY's 144
study days (`selected-SPY.json`) first in each stratum, then the plan's order for any day it must
replace itself. The S1 report for QQQ lists the pairing and any day only one symbol has.
