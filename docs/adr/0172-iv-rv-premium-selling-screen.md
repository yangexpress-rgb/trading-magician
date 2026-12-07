# ADR 0172: The IV/RV premium-selling screen

- **Status:** accepted
- **Date:** 2026-12-07
- **Design refs:** N644; §14.2a. Yong's brief v0.1 (2026-12-06), the P0 report of 2026-12-07 and
  Yong's go of 2026-12-07 03:09Z on decisions D1–D6 with three conditions.

## Context

Yong asked for a daily research screen of the option universe for premium-selling candidates:
implied volatility high against its own history and against realised volatility, while the
stock itself is calm, the term structure is not inverted, and a put near the target delta can
actually be traded. P0 showed the stock screener cannot express it: it has no IV percentile
column, no RV20/RV60, no liquidity test, it screens stock groups rather than the option
universe, and it keeps no history, no unranked list and no near misses.

## Decision

- **A dedicated research record (D1)**, not a STUDY: `option_screen_run` in the Research Store
  (Core migration 0159 on staging, where Research shares Core; Research migration 0006 for a
  separate Research database). One row per screen and scan date holding the whole output as
  JSON; a re-run replaces the day. Cloud-only (never exported to the Mac companion).
- **The rules** live in `packages/domain/src/options/iv-rv-screen.ts` (screen id `iv_rv_v1`).
  Six named thresholds, each printed on every output with its pass count: IV percentile ≥ 70,
  IV/RV ≥ 1.3, RV20 ≤ 25%, RV20 ≤ RV60, term structure ≤ 1.10, and a tradeable put (spread ≤
  the app's options spread standard, `OPTIONS_MAX_SPREAD_PCT`, default 30%). Overrides through
  the worker's `IV_RV_SCREEN` JSON variable.
- **Stored measures first (Yong's condition 3).** Where a stored signal row exists the screen
  reads IV30, IV percentile, IV/RV and term structure from `option_daily_signal`, the numbers
  strategies see. Bars-based RV (registry `volatility(20)` and `volatility(60)`: sample stdev of
  daily close-to-close returns × √252 over split-and-dividend-adjusted closes) is used for the
  two calm tests only, and that definition is printed in the output header.
- **The put rule (D3).** The day's stored chain snapshot: expiry 21–45 days, nearest 30; put
  delta −0.40 to −0.20 (the app's delta), nearest −0.30; spread from the snapshot's bid and
  ask (D2). No quoted put in the window fails Tradeable with that reason.
- **Lists.** Qualifiers (pass all six, ranked by IV/RV), near misses (fail exactly one, with
  the failed test named), unranked (under 120 days of IV history or no percentile; listed, never
  dropped) and a standing "No IV reading today" section with its count shown prominently
  (Yong's condition 2; D4: no carry from earlier days), each with the reason (no chain stored,
  no signal row derived, or IV30 empty). Each row shows its recorded and rebuilt IV days (D5).
- **Three limitation lines on every output** (brief + Yong's condition 1): the term-structure
  test is a calendar check, not a skew check; symbols with under 120 days of IV history are
  unranked; IV history before 2026-11-30 was rebuilt from option bars and is approximate.
- **When it runs.** The worker's options loop scans each trading day from 2026-12-04, from
  20:30 New York (after the 16:45 recording and signal derivation), retrying missing days for 7
  days. Bars are fetched only for symbols that reach the tests. It never runs under
  `DEPLOY_PROFILE=production`.
- **Where it shows.** Research › Screener › "IV/RV premium-selling screen" at
  `/research/screener/iv-rv`, a day picker over stored runs. Research surface only: no orders,
  no strategies, nothing that trades reads it.
- RV percentile (D6) is not built.

## Consequences

- The production profile (ADR 0170, PR #492) must list the IV/RV scan among the research
  jobs; the scan also checks the profile itself.
- The screen's quality is bounded by the stored signals: on days when many recorded symbols
  have no IV30, the no-reading count says so rather than hiding it.
- Thresholds are starting values; changing them changes only later runs (each stored run keeps
  the settings it used).
