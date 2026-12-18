# ADR 0213: Pattern Lab "what matters today" cards and the not-promoted stage

- **Status:** accepted
- **Date:** 2026-12-18
- **Design refs:** N791. Spec `docs/ml/ml_ui_spec_v1.md` (Yong's Pattern Lab UI spec v1 with his
  2026-12-18 readings, §11). Builds on ADR 0205/0209 (Pattern Lab), ADR 0210 (ml_v1 store, raw
  prices stay on the Mac) and ADR 0212 (lab series, stages).

## Context

Pattern Lab showed host health, a data line and discovery runs. Yong wants the market regime,
today's rule signals and model scores on the page, computed on the ML host from its store and
sent as small derived summaries only.

## Decision

1. **A daily summary beside the status.** The ML host adds `mlSummary` (`LabMlSummary` in
   `packages/domain/src/lab/ml-summary.ts`) to its status push: the latest session's regime
   numbers with 60 sessions of history, and for S00429 / S00431 / S00402's rules the signals and
   near misses with their features — no prices. `applyLabStatus` checks it on its own and keeps it
   as a `lab_artifact` of kind `ml_summary` (Research migration 0009, Core migration 0184 for the
   mirrored constraint), one row per session and content. A summary that fails its check is
   refused alone; the status still lands.
2. **The page computes what needs the app.** Gate lights, tile changes and stale badges come from
   the summary in the domain; "about M would be funded" reads the live strategy's open positions
   (`ruleStrategiesLive`).
3. **A third stage.** `ml_model.stage` gains `not_promoted`: a series trained, reported and failed
   its pass bar. Only `promoted` series are offered in the strategy picker. The two v1 LightGBM
   series move to `not_promoted` (Yong, 2026-12-18).

## Consequences

- The Mac sends the summary once the web side is deployed; until then the cards say "Nothing yet".
- Later cards (scorecard, discovery findings, stock lookup, top scores) extend the same summary or
  read stored results; each is its own change.
