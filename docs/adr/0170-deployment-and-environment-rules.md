# ADR 0170: Deployment and environment rules (local for everything non-live, production for live only)

- **Status:** accepted (the rules take effect with the migration after the Dec 11 local cutover;
  the three builds land after the cutover completes)
- **Date:** 2026-12-06
- **Design refs:** N636 (production profile), N637 (live-eligibility input check), N638 (local
  evening auto-update). Yong's "Deployment & environment rules" brief v0.1, decided 2026-12-06.
  Builds on ADR 0166 (production branch and local install), ADR 0115 (Core and Research stores),
  ADR 0116 (Local Companion) and ADR 0109 (the live gate). **Supersedes ADR 0166 decision 5**
  (the local install is updated only by hand) and **the update mechanics of live-readiness brief
  v0.5 §3.6** (the 2026-12-05 by-hand decision): see B1. Brief v0.5 itself is a dated record and
  is not edited.

## Context

D6 and ADR 0166 split the system in two: Yong's Mac runs everything that is not live trading,
and Railway runs production. ADR 0166 said where things run and how a commit reaches production;
it did not say what production may contain, how a strategy version qualifies to run live there,
or how the local install keeps up with `main`. Left unwritten, production would grow research
services "just in case", a live version could depend on data only the Mac has, and the local
install would drift behind `main` until someone remembers to press Update.

## Decision

These are the standing deployment rules.

### A. Environment boundary

- **A1. Two environments only.** _Local_ (Yong's Mac): everything that is not live trading:
  development, back tests, paper trading, patterns, ML, data mining, Track B. _Production_
  (Railway): live trading only.
- **A2. Production is Core-only:** theories, strategies, runs, orders, positions, accounts,
  incidents, error rules. No Research database, no companion pairing, no ml-trainer, no factor
  store, no pattern or ML data. These are **absent** (no service, no environment variable, no
  volume), not merely unused. The production profile (N636) enforces it: web, worker and the
  pre-deploy migrate refuse to start under `DEPLOY_PROFILE=production` when a Research database
  URL or `RESEARCH_MODE` is set.
- **A3. Research surfaces are disabled and hidden in production** (patterns mining, studies, ML
  pages, research and factor pages, back tests). Back tests run locally; their evidence travels
  in the promotion package (B2).
- **A4. Promotion eligibility.** A strategy version may run live only if every input it reads is
  available in production (broker bars and quotes). Any dependency on a research-only input (an
  ML score, the factor store, companion-held data, research recordings) makes the version
  ineligible. The machine checks it (N637), never memory: the strategy page shows the result and
  a live Start of an ineligible version is refused with the reason. Paper and back tests are
  unaffected.
- **A5. Data flows one way.** Code and strategy definitions flow local → production;
  production's trading records flow back to local (backup or export) for analysis; research data
  never flows to production.

### B. Change process

- **B1. Local updates are automatic** in the evening window (after 8:15 PM New York; the
  existing market-hours refusal, holidays included, still applies). Each automatic update leaves
  a notification with the from and to commits and whether it succeeded; a failed update leaves the
  previous version running. Manual `./tm update` remains. **This supersedes ADR 0166 decision 5
  and brief v0.5 §3.6's update mechanics (the 2026-12-05 by-hand rule).**
- **B2. Promotion package.** Every promotion is (a) the promotion PR fast-forwarding
  `production` to a commit the local install has run for at least one full trading day, and (b)
  a one-page promotion note (`docs/templates/promotion-note.md`): what changed, the soak evidence
  (which install, since when), the D4 evidence (a current back test of the exact version; the
  paper record) and the A4 eligibility result. Yong's only acts are reading the note and merging
  the PR; auto-merge stays off.
- **B3.** Production deploys itself from the `production` branch on merge (Railway auto-deploy).
  Migrations ride the promotion, in the evening window only (ADR 0166 decision 3).
- **B4. Rollback is exempt from the soak:** reverting production to the previous commit needs only
  Yong's approval, no waiting day and no window; the paperwork follows.
- **B5. Nothing is edited directly on production.** A hotfix takes the same road (main → local →
  promotion); the soak may be waived only by Yong's explicit word, recorded in the promotion note.
- **B6. Secrets stay put.** Live keys exist only on production and are entered by Yong; paper
  keys only on local; keys never travel with promotions, dumps or documents.

### Sequencing

The rules take effect as part of the migration after the Dec 11 local cutover. This ADR and the
documents can land any time; the three builds (N636 to N638) land after the cutover completes.
The production environment is only ever created in the production-profile shape. No session
starts the cutover or creates production.

## Consequences

- ADR 0166 decision 5 no longer holds once N638 lands; ADR 0166 decisions 1 to 4 and 6 stand.
  ADR 0166's "needs Yong's own OK in words" for a promotion becomes "Yong reads the note and
  merges" (B2); auto-merge stays off either way.
- `docs/deploy.md` describes the production profile, the promotion package and its note template,
  the rollback exemption and the local auto-update.
- Production's research loop switches (`OPTIONS_RECORDING=off` and the rest) are replaced by the
  one profile variable: under the profile the worker never starts a research loop, whatever the
  individual switches say.
- A live version needs only what production has. A strategy that reads an ML score, a company
  filing, an options signal, earnings or deals, rates, short interest or an index's recorded bars
  stays on paper locally until it is rewritten on broker bars and quotes.
- The rest of the D4 Start checks and per-version promotion records (brief v0.5 §3.5) stay
  design-only.
