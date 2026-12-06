# ADR 0166: Production deploys from a `production` branch; everything else runs on the local install

- **Status:** accepted (cutover not started; its timing is Yong's call); decision 5 superseded by
  ADR 0170 B1 (the local install updates itself every evening)
- **Date:** 2026-12-06
- **Design refs:** N625, N626. Live-trading readiness brief v0.5 (Yong, 2026-12-06): D6 (staging,
  back tests, paper trading and research move to a local install on Yong's Mac; Railway hosts
  only production), §3.2 (production's footprint and branch), §3.6 (the move). Replaces the
  2026-11-08 rule "don't update the local Mac app" once the cutover happens. Builds on ADR 0025
  (two Railway environments), ADR 0115 (Core and Research stores) and ADR 0116 (companion).

## Context

Railway staging auto-deploys every merge to `main`, which is right for a test copy and wrong for
real money: a merged PR would reach live trading minutes later, untested anywhere but CI. D6
also moves all non-live work off Railway, so the place that tries new commits becomes the Mac.

## Decision

1. **Production watches `production`, never `main`.** Its web, worker and backup services deploy
   from a `production` branch. A merge to `main` deploys nothing to production.
2. **Promotion is a pull request into `production`** that fast-forwards it to a commit of `main`
   the local install has run for at least one full trading day (open to the next morning's
   final close) with a clean worker log. The PR body names the commit, the day it ran locally
   and any migrations it carries. It needs Yong's own OK in words; the standing auto-merge rule
   (2026-11-03) does not apply to it, and auto-merge is never turned on for it.
3. **Migrations reach production only by promotion.** A promotion with a migration is made in
   the evening (after 8:15 PM ET), never during market hours.
4. **The local install** (`deploy/local/`, `docs/local-install.md`) runs the production
   `Dockerfile` with Docker Compose: Core and Research Postgres 18 (Railway's major version), a
   one-shot migrate, web, worker and a nightly backup. It is paper-only by construction: its
   env files never hold live keys or `LIVE_TRADING_ENABLED`, and its credential key is a local
   key pair, not KMS (Yong re-enters paper keys there by hand; brief v0.5).
5. **Updating the local install is Yong's, by hand**: the Update action pulls `main`, rebuilds
   and restarts, and refuses during market hours unless he types `update`. Nothing updates it
   automatically, and no session updates it without his ask.
6. **One paper fleet.** A paper account runs on one install only. After the cutover the local
   install runs the paper fleet; production runs only the pilot and its paper twin, by name.

## Consequences

- The `production` branch must exist before production is built; branch protection on it
  (PR required, no force-push) is set by Yong in GitHub.
- `main` keeps auto-merging and keeps feeding staging until the cutover; after it, staging is
  retired once the §3.6 parity gate passes, and `main` feeds only the local install.
- A hot fix still goes `main` → local install → promotion, unless Yong says otherwise for that
  fix.
- The backup image moves to `postgres:18-alpine` (a PostgreSQL 17 `pg_dump` cannot dump the
  version 18 servers Railway runs).
