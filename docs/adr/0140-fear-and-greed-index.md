# ADR 0140: CNN's Fear & Greed Index as a stored platform series

- **Status:** accepted
- **Date:** 2026-12-01
- **Design refs:** N498; migration 0136. Built to Yong's "Fear & Greed Index — design brief v0.2"
  (2026-12-01), scope confirmed by Yong on 2026-12-01 with O1 to O5 decided as recommended in the
  v0.1 review, and the step-0 spike's corrections folded in at Yong's word the same day.

## Context

Yong wants CNN's Fear & Greed Index (FNG) as data: an indicator-only index next to the VIX that
strategies can read, and a Sentiment tab in Quantitative Research. CNN offers no licensed feed. Its
page reads an undocumented JSON endpoint (`production.dataviz.cnn.io/index/fearandgreed/graphdata`)
that answers 418 to a plain request and 200 to a request with browser headers. The step-0 spike from
the staging worker on 2026-12-01 found:

- history points sit at midnight UTC of each trading day, and CNN also lists some NYSE holidays
  (Thanksgiving 2026-11-26);
- the point dated today moves during the day, and the last point is the real-time reading;
- `previous_close` matches no listed point, while `previous_1_week`, `previous_1_month` and
  `previous_1_year` match listed points exactly;
- the nine component blocks give current scores only; their histories hold raw inputs, not scores;
- a dated call (`/graphdata/<YYYY-MM-DD>`) serves a little over five years; older starts answer 500.

## Decision

1. **The 418 decision (Yong, 2026-12-01).** The app fetches the endpoint with browser headers, for
   **staging and Yong's own research only**. `CNN_DISPLAY_TERMS.reviewed` is `false` and the launch
   checks hold a blocking item: no paid or member-facing display of FNG until a person has read
   CNN's terms. The worker's `FNG_POLL=off` switch stops every request to CNN at once.
2. **One platform series, no per-user feed (option b).** FNG is stored once for everyone in
   `sentiment_day` (one row per NYSE trading day; score, rating, the day's components when a poll
   saw them, `known_at`, `fetched_at`, `via` backfill or poll). The worker writes it with
   `tm_secrets` and may only insert: a stored day is **never rewritten**. A later answer that
   disagrees is logged and counted on the poll's scan state. `sentiment_reading` keeps the latest
   reading (score, comparisons, nine component scores) and `sentiment_payload` the last good and
   last failed raw answers. The listing (`provider: 'cnn'`, `platform: true`) skips feed routing:
   `routed-history` serves it from the table for any tenant, and validation needs no feed for it.
3. **What is stored (spike corrections).** Rows are keyed by the UTC date of `x`; days that are not
   NYSE trading days are dropped and reported; the live last point is never stored; a day is stored
   only once final (its publication time has passed). All nine component keys are stored; the tab
   shows the seven indicators and says "components since" the first poll that saw them. Week,
   month and year comparisons are checked against listed days; `previous_close` is not.
4. **Point in time.** A day's value is known at its publication time, 18:00 New York
   (`FNG_PUBLISH_AT`), or at the fetch time when the poll was late; the backfill uses the
   publication time. Each bar spans the regular session for charts but **ends when the value became
   known**, so a daily strategy deciding at the 16:00 close reads the previous trading day's value.
   FNG never sets the engine's or the runtime's clock (watch-only series are left out of the
   timeline and of data time), and the runtime bar cache rechecks it every 10 minutes.
5. **Age limit.** A value more than 3 NYSE trading days old reads as unknown (the listing's
   `maxAgeTradingDays`); the VIX has no such limit and keeps its own behaviour.
6. **Schedule.** One evening poll on trading days at the publication time, plus one 08:00 retry the
   next morning only when the evening poll failed. A one-time backfill about five years back (a
   month later each time CNN answers 500) runs first and is retried after six hours if it fails.
   The publication time comes from the observation Yong asked for (2026-12-01 to 02): the Dec 1
   point read 34.97 at 16:30, 18:00 and 20:00 New York, and the next morning's `previous_close` was
   the same 34.97, so the value is settled by 16:30 and 18:00 stands. By 08:00, though, CNN had
   rewritten the Dec 1 history point to 34.91 with overnight moves (as Nov 30's point had been on
   the spike). So the 08:00 retry stores the missed day from `previous_close`, without components,
   and backfilled days hold CNN's rewritten points; that expected rewrite of the last two
   trading days is not counted as a disagreement (older ones are).
   Failures keep the raw answer, set the job's scan state to failed and show on Settings › Data
   feeds under "Data the app provides" and on the Sentiment tab; nothing else waits on the job.

## Consequences

- FNG is free to use in strategies and back tests, but a shape change at CNN stops new days (the
  whole answer is refused) rather than storing anything odd; old days keep working.
- Values are "as currently published by CNN"; CNN can revise history, which the app logs but does
  not follow.
- Follow-ups named in the brief: an FNG overlay on Price charts (v1 links to Price charts with SPY
  compared), a Watch-list row, and the miner using FNG.

## Amendment 2026-12-06 (N632)

`register_instrument` allowed an index only from venue CBOE / provider cboe, so a lookup that
matched the FNG listing (venue CNN, provider cnn) raised in the database every time the worker
claimed it and stayed pending. Migration 0157 lets an index register from CNN / cnn too. The lookup
worker now answers each claimed lookup on its own: one that breaks unexpectedly is logged with its
error code and message, the rest of the batch still runs, and it is marked failed once its
attempts are spent. The cap of five pending lookups per person is removed (Yong 2026-12-06).

## Amendment 2026-12-06 (N633)

A Watch list row for FNG is priced from the stored CNN reading (score against CNN's previous
close, the latest stored day when no reading is kept) and marked as a daily value. The stock feed
never prices it: Alpaca answered for an unrelated ticker that trades as FNG.

## Amendment 2026-12-22 (N803)

The browser headers were looked at again and kept, with one test request that names the app instead. ADR 0218 lists every such reader and each permission's date.

## Amendment 2026-12-22 (N806)

The app no longer reads CNN. The test request that named the app was answered 418, so the read, its
browser headers and the `FNG_POLL` and `FNG_URL` settings are removed (ADR 0218). This ends decision
1 and the evening job in use; the stored days, the FNG bars and the 3-trading-day rule stay as
decided here.
