# Launch checks

The record for the invite-only, paper-only launch (pre-launch punch list, design v1.1
deviations D9 and D10). Each row says what was done, where, when, and the result. A row is only
"passed" when its acceptance check was seen to pass, not when code for it was merged.

Status on 2026-11-13: Sections 1 and 2 passed; staging runs web, worker and ml-trainer from main with auto-deploy. Everything else below waits on Yong (accounts, go-aheads or licence reviews).

Note (2026-12-06, documentation refresh): since ADR 0166 production is built from scratch and deploys from the `production` branch, and after the D6 cutover staging's role moves to the local install (`docs/local-install.md`); checks below that name staging then run on the local install or on production as `docs/deploy.md` says. Market data moved to Alpaca Algo Trader Plus (SIP, OPRA) on 2026-12-05 (ADR 0160); the display-terms items below that name IEX or Cboe chains predate that.

Status on 2026-11-06: code for every item is merged. Web deployment was on hold from
2026-11-05 16:03Z and resumed 2026-11-06 00:18Z (Yong: deploy to Railway); staging now exists,
production does not.
Railway, the AWS KMS key, Sentry, the uptime monitor, R2, staging Alpaca keys and the k6 run
resume when Yong says so. The real-provider checks in Section 7 were run on Yong's Mac instead;
they count as evidence about the providers, and are repeated in staging when deployment resumes.

## Section 1. Invite administration audited (D6)

| Date       | Environment                            | What was done                                                                                              | Result                                                                                                                         |
| ---------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 2026-11-05 | Test database, owner without superuser | `invites:mint 3 "D6 acceptance batch"`, claimed one code, `invites:release <code> "D6 acceptance release"` | Passed: `invite.minted` (count 3, note) and `invite.released` (count 1, note, invite id); no code found in `audit_event::text` |
| 2026-11-05 | CI and local                           | Full unit, integration and e2e suites on PR #61                                                            | Passed; merged into main at 4829733                                                                                            |

## Section 2. Credential key out of the environment

| Date       | Environment | What was done                                                                                                                                                                                       | Result                                                                                                                                                                    |
| ---------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-05 | Unit tests  | Value sealed by today's web code opened through a KMS stand-in (same format) and still by the PEM key                                                                                               | Passed                                                                                                                                                                    |
| 2026-11-06 | staging     | AWS KMS key (us-east-2) created by Yong; web `CREDENTIALS_PUBLIC_KEY` from `kms-public-key`; Yong's Alpaca **paper** feed key and paper broker re-sealed into his staging account; worker restarted | Passed: worker logs `credential key loaded` keyId `9ca8bf65f1fe9a07` `source: aws-kms`; Alpaca-Paper and SEC EDGAR feeds healthy; worker has no `CREDENTIALS_PRIVATE_KEY` |
| 2026-11-12 | staging     | Worker redeploys at 20:50Z and 21:15Z (after a settings mix-up was put right)                                                                                                                       | Passed again: `credential key loaded` `source: aws-kms`; `/api/health/system` 200 with worker ok; ML snapshot job read Alpaca bars for 485–497 S&P 500 members per pass   |

## Section 3. Recovery objectives and restore drill

RPO 24 hours, RTO 4 hours: see `docs/deploy.md`, Recovery objectives. The drill table is in
`docs/deploy.md`, Restore drill.

| Date       | Environment | What was done                                                                         | Result                                |
| ---------- | ----------- | ------------------------------------------------------------------------------------- | ------------------------------------- |
| 2026-11-05 | Container   | Rehearsed `backup.sh` and `restore-check.sh latest` against an S3-compatible stand-in | Scripts work unchanged; not the drill |
| _pending_  | staging     | Restore newest scheduled R2 backup into a clean Postgres, start web, sign in          | Needs Railway, R2                     |
| _pending_  | staging     | Deliberate failure: remove worker deployment, monitor emails                          | Needs uptime monitor                  |

## Section 4. Observability and backups

| Check                  | Code side (2026-11-05)                                                                                                                                                                      | Live check                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Sentry DSN from config | Web and worker read `SENTRY_DSN`; `pnpm --filter @tm/worker sentry:test` sends a deliberate error and reports Sentry's answer (tried against a local stand-in: HTTP 200, envelope received) | _pending_: needs Sentry account   |
| Uptime endpoint        | `https://<web domain>/api/health/system`: 200 when database and worker heartbeat are fine, else 503                                                                                         | _pending_: needs monitor, staging |
| Scheduled R2 backups   | `deploy/railway/backup.json`, daily 07:30 UTC, 30 days kept, size-checked upload                                                                                                            | _pending_: needs R2, Railway      |

## Section 5. Railway staging and production

| Step                                                                                                 | Result                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staging created, variables set, migrations current, services start                                   | Passed 2026-11-06: https://web-staging-737c.up.railway.app, web and worker from main; pre-deploy migrated, seeded and created the logins; `/api/health` 200 with `liveTrading: false`; `/api/health/system` 200 (database and worker ok). Mail, Sentry, KMS, Stripe and R2 not set yet. |
| Smoke test: sign up, sign in, strategy, back test, paper run, Orders                                 | _pending_                                                                                                                                                                                                                                                                               |
| Production built from scratch (ADR 0166, not from staging), `/api/health` shows `liveTrading: false` | _pending_ (after 6 and 7)                                                                                                                                                                                                                                                               |

## Section 6. k6 load test (staging only)

Targets (Phase 6 plan, `load/README.md`): 20 people x 5 strategies, 10 back tests at once, page
and API p95 under 1 s, checks 100%, paper orders submitted within 5 s of their trigger.

Reports: `/mnt/project-files/load-test/k6-report-2026-12-13.json`, `-13b.json` (dry runs, back tests
not queued because of script bugs fixed in PRs #573 and #574) and `-14.json` (the run below). The
load accounts and their invite codes stay on staging.

| Date                       | Staging configuration                                                                                                                           | Profile                                                                                                                                                      | Page p95                                                                     | API p95         | Checks                                                                | Orders p95                             | Misses and likely cause                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | --------------- | --------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-14 04:01–04:05 UTC | staging on Railway Pro at 07568c0 (web, worker, ml-trainer, Postgres 10 GB; 24 vCPU / 24 GB limits each); k6 2.4.0 from Yong's Mac, one address | 20 accounts (`load-mxlyl20t-*`), 5 browsing rounds each over Strategy Lab, Orders, Performance, Billing; 10 back tests at once (SPY, 2024-01-02..2024-06-28) | 1.03 s (missed by 30 ms; 0.60–0.69 s in the two dry runs without back tests) | 1.72 s (missed) | 100% (430/430); 10/10 back tests completed, wait p50 3.6 s, p95 4.5 s | not measured (Sunday, no paper orders) | Application time per request, not Railway resources: web peaked 0.26 vCPU / 351 MB, worker 0.21 vCPU / 1.42 GB, Postgres 0.26 vCPU / 514 MB. Both misses appear only while the 10 back tests run. API p95 is the strategy list, back-test queue and status polls (list alone p95 1.2 s in the dry runs). Follow-up: profile `GET /api/v1/strategies` and the back-test status read under concurrent back tests. |

## Section 7. Real-provider checks (paper credentials only)

| Date                               | Environment                                                       | Provider      | What was done                                                                                                                                                                 | Result                                                                                                                                                                                                       |
| ---------------------------------- | ----------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-11-05 16:11 UTC (market open) | Yong's Mac, main 469f2ee, his own workspace, Alpaca **paper** key | Alpaca data   | Through the app's own worker code paths (instrument lookup, routed quotes, price charts): live quote and daily and 5-minute bars for AAPL (stock, NASDAQ) and SPY (ETF, ARCA) | Passed. AAPL bid 347.35 / ask 348.24, 23 daily bars for 1M, 20 five-minute bars for 1D. SPY bid 742.95 / ask 742.99, 23 daily, 20 five-minute. Source `alpaca-iex`, charts show the IEX-only volume warning. |
| 2026-11-05 16:11 UTC               | Yong's Mac, as above                                              | SEC EDGAR     | His existing, healthy SEC EDGAR feed; company report for AAPL                                                                                                                 | Passed. CIK 320193 Apple Inc., 5 fiscal years of financials, 12 filings (newest 10-K filed 2026-11-03) with sec.gov links, SIC 3571, shares outstanding as of 2026-10-23.                                    |
| _pending_                          | Yong's Mac                                                        | Alpaca orders | Small paper order placed through a temporary strategy, seen at Alpaca and in Orders; cancelled in the app, cancellation seen on both sides (ADR 0018)                         | Waiting on Yong's go-ahead. The app has no manual order entry, so the order has to come from a strategy.                                                                                                     |
| _later_                            | staging                                                           | all three     | Repeat when web deployment resumes                                                                                                                                            |                                                                                                                                                                                                              |

**Real versus fake.** Differences seen: real symbols and venues (NASDAQ, ARCA) where the fakes
use made-up ones, live uneven spreads (AAPL $0.89 wide on IEX), real CIKs and sec.gov links,
`website` empty and `formerNames` present in SEC data. None is a behaviour the fakes model
wrongly, so no fixture changed. One candidate was checked and ruled out: during the session the
real daily series ends at yesterday with no partial bar for today, and FakeAlpaca does the same
(checked 2026-11-05 with its clock at 2026-10-07 16:11Z: last daily bar 2026-10-06).

## Section 8. Launch gate

Send no invite until every line is ticked.

- [x] D6 closed (Section 1)
- [ ] No credential master key in production variables (Section 2): passed on staging 2026-11-06; production check waits for production
- [ ] RPO and RTO written down (done) and a staging restore from the real backup path succeeded
- [ ] Sentry receives errors, uptime monitor green, scheduled backups exist (Section 4)
- [ ] Production on Railway with the paper-only guard confirmed (Section 5)
- [ ] k6 report against staging on record, misses explained (Section 6)
- [ ] Alpaca data, Alpaca place-and-cancel and SEC EDGAR checks recorded (Section 7): data and SEC passed on the Mac; place-and-cancel pending; staging repeat pending
- [ ] Full test suite passes on the production build
- [ ] Invites capped at 20 (`invites:list` shows at most 20 minted)
- [ ] Stripe in test mode (the apps refuse a live key; check Variables)
- [ ] Cboe display terms for the VIX reviewed for a paid service, or the data licensed; then set
      `reviewed: true` in `CBOE_DISPLAY_TERMS` (`packages/domain/src/market/indices.ts`, ADR 0042)
- [ ] **Blocking:** CNN's terms for the Fear & Greed Index read by a person before any paid or
      member-facing display of FNG (the stored days came from an unofficial endpoint that refuses
      plain requests; Yong's call 2026-12-01: staging and his own research only, ADR 0140); then set
      `reviewed: true` in `CNN_DISPLAY_TERMS` (`packages/domain/src/market/indices.ts`). The app no
      longer reads CNN (ADR 0218, N806).
- [ ] **Blocking:** Cboe's terms for its delayed index quotes, and S&P Dow Jones Indices' and Nasdaq's
      terms for showing the S&P 500 and the Nasdaq-100, read by a person before any paid or
      member-facing display of the indices strip or of SPX/NDX (Cboe's quote files refuse plain
      requests and the worker sends browser-like headers; Yong's call 2026-12-02: staging and his own
      research only, ADR 0146); then set `reviewed: true` in `SPX_DISPLAY_TERMS` and
      `NDX_DISPLAY_TERMS` (`packages/domain/src/market/indices.ts`). `INDEX_QUOTES=off` on the worker
      stops all quote requests to Cboe.
- [ ] Cboe's terms for the delayed options chains reviewed for a paid service (derived values are
      shown as strategy inputs and screener columns, and Research shows the app's own computed IVs
      and greeks with open interest and volume; CBOE's quotes and greeks are never shown, ADR 0048);
      then set `reviewed: true` in
      `CBOE_OPTIONS_DISPLAY_TERMS` (`packages/domain/src/options/cboe.ts`, ADR 0047)
- [ ] **O45 (scope narrowed by Yong 2026-12-06):** whether Cboe-sourced data may be shown to
      members. Covers Cboe-sourced displays only: the indices strip (Cboe's delayed SPX, NDX and VIX
      quotes, item above) and any display of CBOE open interest or volume. Option chain data from
      Alpaca on OPRA (ADRs 0134, 0160) is out of its scope; its display terms are the Alpaca options
      check below (design v1.4 §20.4, §25).
- [ ] Alpaca's terms checked for showing other users the options history rebuilt from the app's
      own key (ADR 0047, design v1.2 open point O36)
- [ ] **Blocking:** Alpaca's display terms for options quotes read by a person before any paid or
      member-facing display of the Option chain tool's Bid × Ask (option chain brief v0.2 D1, Yong
      2026-12-03: staging and personal use only until then; the quotes arrive through the admin's
      key, ADR 0050, ADR 0155); then set `reviewed: true` in `ALPACA_OPTIONS_DISPLAY_TERMS`
      (`packages/domain/src/options/cboe.ts`). Nothing is ever labelled OPRA.
