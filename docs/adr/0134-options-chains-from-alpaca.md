# ADR 0134: Option chains from Alpaca's indicative feed

- **Status:** accepted
- **Date:** 2026-11-30
- **Design refs:** N453; O-024; Core migration 0128 and Research migration 0001. Supersedes the
  CBOE source of ADR 0047/0048 for new snapshots; the CBOE code stays behind
  `OPTIONS_CHAIN_SOURCE=cboe`. Chosen by Yong on 2026-11-30 ("start with the free Alpaca feed,
  widen coverage to the S&P 500, tag stored rows honestly as Alpaca's derived feed").

## Context

CBOE's delayed options file moved behind a Cloudflare bot block on 2026-11-20 (every request gets
HTTP 403), so no options snapshot has been stored since 2026-11-19. FMP has no options data.
Alpaca's option chain on the Basic (free) plan serves the indicative feed: quotes derived from
OPRA and modified by Alpaca, trades delayed. A staging probe on 2026-11-30 (SPY 12,776 contracts,
NKE 976) showed that open interest is on `/v2/options/contracts` with its own date (lagging a
session or two) and that a contract's `dailyBar` is its last traded day's bar, which can be months
old.

## Decision

- **Source.** `alpacaChainSource` (apps/worker/src/options/alpaca-chain.ts) behind the existing
  `ChainSource`: `GET /v1beta1/options/snapshots/{underlying}?feed=indicative` (1,000 a page) and
  `GET /v2/options/contracts` (10,000 a page), through the admin's Alpaca key and its background
  budget (ADR 0052). Pages are capped at 60 each.
- **Honest tag.** Stored rows carry `source = 'alpaca'` and `feed = 'alpaca_indicative'`, never
  `opra`; signals derived from them carry the same feed. The check constraints on
  `option_chain_snapshot` (Research store) and `option_daily_signal` (Core) allow the new value.
- **Volume** is the daily bar's volume only when that bar is from the same New York session as the
  latest quote; otherwise 0. A listed contract with no snapshot has unknown volume (null).
- **Open interest** is copied with its date into the new `open_interest_date` column.
- **Quotes.** A zero bid or ask is stored as missing, as CBOE's nulls were; a crossed quote is
  skipped and counted. The chain's timestamp is the latest quote time, which the existing
  freshness guard checks against the session. Only standard contracts (root equal to the
  underlying, multiplier 100) are kept. The app keeps computing its own IV and greeks; Alpaca's
  are stored as reported.
- **Universe.** With Alpaca as the source the seed universe is widened to the S&P 500 plus the
  existing seed list (about 500 chains a day, roughly 1,000–1,500 calls, inside the free plan's
  200 a minute).
- **Switch.** `OPTIONS_CHAIN_SOURCE=alpaca|cboe` on the worker, default `alpaca`. Tests and fake
  Alpaca deployments keep the CBOE fake.
- **Names.** The feed is shown as "Alpaca indicative options (daily)" (migration 0132 renames saved
  feeds that kept the old default name); the provider id stays
  `cboe_options` so saved feeds keep working.

## Consequences

- IV, IV rank and the other signals are solved from a modified quote, so they can differ from
  OPRA-based values; history before 2026-11-20 stays CBOE-based and the feed tag on every row keeps
  the two apart. OPRA quotes later would be the Algo Trader Plus plan and a feed change.
- Open-interest metrics use the latest published open interest, usually one or two sessions old.
- Retention is unchanged: raw chains 90 days in the Research store (`RAW_CHAIN_DAYS`), daily
  signals 400 days.
