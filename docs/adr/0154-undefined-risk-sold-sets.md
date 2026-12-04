# ADR 0154: Undefined-risk sold sets — modelled and back tested, a broker test, Start refused

- **Status:** accepted
- **Date:** 2026-12-04
- **Design refs:** N560, N561. Undefined-risk brief v0.2 (Yong, 2026-12-03), §1–§3; Claude's
  review of v0.1 (Drive 1fFlzpPOHYmFoRC4pjA6PMaNyCmLh_L4INKoLwAYPLsI) and Yong's settlements of
  2026-12-03. Builds on ADR 0127 (options processes), ADR 0132 (process back tests, sold sets
  never assigned), ADR 0139 (the one option reserve rule, O313).

## Context

S00110-SD "Short Straddle — SPY" sells an at-the-money put and call as one set. Sold-set
validation (N431) refuses any set that sells more of a right than it buys, so the strategy can't
be back tested. Alpaca, the only broker in the app that trades options, says it supports no
uncovered short options strategies, and its multi-leg orders are accepted only when every leg is
covered; the built-in paper broker trades no options.

## Decision

1. **P0b, the broker test (N561).** One naked SPY call, 1 contract, sold to open as a marketable
   limit on the options paper account, once, during market hours, under one fixed client order
   id (`tm-probe-uncovered-1`). A refusal is logged verbatim; a fill is bought back at once at
   market; an order unfilled after a minute is cancelled. It runs only while the worker's
   `UNCOVERED_PROBE_ACCOUNT` and `UNCOVERED_PROBE_DATE` are set, and they are unset afterwards.
   No run, intent or cycle is made: it tests the broker, not a strategy.
