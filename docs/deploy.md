# Deploying to Railway (production)

**Since brief v0.5 (D6, ADR 0166) Railway hosts only production.** Back tests, paper trading,
research and trying new commits of `main` run on the local install on Yong's Mac
([local-install.md](local-install.md)). Railway staging keeps running until the cutover and the
§3.6 parity gate; the steps below still describe how it was built.

Production runs as Railway services in one environment: **Postgres** (Core only; see
[Production's footprint](#productions-footprint)), **web** (Next.js), **worker** (paper and live
runtimes, broker checks, valuations) and **backup**. Web and worker build from the same
`Dockerfile`; their start commands live in `deploy/railway/web.json` and
`deploy/railway/worker.json`. **Production deploys from the `production` branch, never `main`**
(ADR 0166): a merge to `main` reaches the local install first, and production only through a
promotion PR Yong approves.

Every web deploy first runs migrations, the seed (a no-op unless `DEMO_DATA=on`, which only
the tests set and which Railway ignores; ADRs 0039, 0046) and `db:setup-logins` (the
`preDeployCommand`). All three are safe to repeat. Railway runs that command without a shell,
so it is wrapped in `sh -c '…'`; without the wrapper only the migration runs and the database
logins are never created (the worker then logs `password authentication failed for user
"tm_worker_login"`).

### If Railway will not take the config file path

When staging was first built (2026-11-06), Railway refused the config-as-code paths below. If
that happens, set the same values by hand in each service's Settings; they are what
`deploy/railway/*.json` hold:

| Setting            | web                                                                                                               | worker                           | backup                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- | -------------------------------- | -------------------------------------- |
| Builder            | Dockerfile, `Dockerfile`                                                                                          | Dockerfile, `Dockerfile`         | Dockerfile, `deploy/backup/Dockerfile` |
| Pre-deploy command | `sh -c 'pnpm --filter @tm/db db:migrate && pnpm --filter @tm/db db:seed && pnpm --filter @tm/db db:setup-logins'` | none                             | none                                   |
| Start command      | `pnpm --filter @tm/web start`                                                                                     | `pnpm --filter @tm/worker start` | `backup.sh`                            |
| Health check       | `/api/health`, timeout 120 s                                                                                      | none                             | none                                   |
| Restart policy     | On failure, 5 retries                                                                                             | Always                           | Never; cron `30 7 * * *`               |

Paper trading only, as everywhere else (`docs/adr/0002-paper-only-guard.md`).

## What you need

- A Railway account on the Hobby plan, with GitHub connected so it can see this repository.
- Optional: a Resend account for sign-up and password-reset emails, and one API key from it.
  Until you verify a domain with Resend, it only delivers to the address you signed up to
  Resend with, so that is the only address that can finish signing up. Without a mail service,
  set `EMAIL_VERIFICATION=off` on web instead (see [No mail service](#no-mail-service)).
- Four random strings of letters and digits, at least 32 characters each (a password manager's
  generator works). They are only ever pasted into Railway.

## Steps

1. **Create the project.** In Railway, choose New project → Deploy PostgreSQL. Rename the
   database service to `Postgres` if Railway named it differently.

2. **Shared variables.** Project Settings → Shared Variables. Add:

   ```text
   DB_APP_LOGIN_PASSWORD=<random string 1>
   DB_AUTH_LOGIN_PASSWORD=<random string 2>
   DB_WORKER_LOGIN_PASSWORD=<random string 3>
   ```

3. **Web service.** New → GitHub Repo → this repository. Name the service `web`. In its
   Settings:
   - Source: set the branch to deploy.
   - Config-as-code: set the path to `/deploy/railway/web.json`. Railway no longer accepts
     this path on new services (it asks for `.railway/railway.ts` instead). If it refuses,
     copy the settings from `web.json` into the service by hand: Dockerfile path `Dockerfile`,
     the pre-deploy command, start command, health check `/api/health` with a 120 s timeout,
     and restart on failure. Keep the pre-deploy command wrapped in `sh -c "…"`: Railway runs
     it without a shell, so a bare `a && b && c` only runs `a`.
   - Networking: Generate Domain.

   In Variables, open the Raw Editor and paste:

   ```text
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   DB_APP_LOGIN_PASSWORD=${{shared.DB_APP_LOGIN_PASSWORD}}
   DB_AUTH_LOGIN_PASSWORD=${{shared.DB_AUTH_LOGIN_PASSWORD}}
   DB_WORKER_LOGIN_PASSWORD=${{shared.DB_WORKER_LOGIN_PASSWORD}}
   DATABASE_APP_URL=postgresql://tm_app_login:${{shared.DB_APP_LOGIN_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   DATABASE_AUTH_URL=postgresql://tm_auth_login:${{shared.DB_AUTH_LOGIN_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   APP_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
   BETTER_AUTH_SECRET=<random string 4>
   SMTP_URL=smtps://resend:<Resend API key>@smtp.resend.com:465
   MAIL_FROM=Trading Magician <onboarding@resend.dev>
   AUTH_IP_HEADERS=x-real-ip
   ```

   Without a Resend key, leave out `SMTP_URL` and `MAIL_FROM` and add `EMAIL_VERIFICATION=off`.

   `AUTH_IP_HEADERS` tells the sign-in rate limits which header holds the visitor's address
   (ADR 0004). Railway's edge sets `X-Real-IP`; check one request's headers after the first
   deploy, and if it is missing use `AUTH_TRUSTED_PROXIES` with the proxy's address range
   instead. Without either, every visitor shares one sign-in limit.

4. **Worker service.** New → GitHub Repo → the same repository, same branch. Name it
   `worker`. Config-as-code path: `/deploy/railway/worker.json` (if Railway refuses it, set the
   start command `pnpm --filter @tm/worker start` and restart policy Always by hand). No domain.
   Variables:

   ```text
   DATABASE_WORKER_URL=postgresql://tm_worker_login:${{shared.DB_WORKER_LOGIN_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   ```

   Add the credential key variables from [Credential key (AWS KMS)](#credential-key-aws-kms) as
   well, once that key exists. Never set `CREDENTIALS_PRIVATE_KEY` on Railway: the worker refuses
   to start with it there.

   The worker restarts until the web service's first deploy has created its database login.

5. **Mint your own invite code.** Sign-up is invite-only (ADR 0026), so make a code before you
   try to sign up. From a checkout with `DATABASE_URL` pointing at the Railway database:

   ```sh
   pnpm --filter @tm/db invites:mint 1 "me"
   ```

   Railway's database is private by default. Either run this inside the web service
   (`railway ssh -s web -- sh -c 'cd /app && pnpm --filter @tm/db invites:mint 1 "me"'`), or add
   a TCP proxy to Postgres for a moment, use its public URL, and delete the proxy straight after.

   Codes are printed once. `invites:list` shows how many are left, and
   `invites:release <code> [note]` frees one that was claimed but never used. Each mint and
   release writes an `invite.minted` or `invite.released` audit event with the count and note,
   never the code (ADR 0034). To see them:
   `select occurred_at, action, context from audit_event where user_id is null order by 1;` To let anyone sign up without a code, set
   `SIGNUP_MODE=open` on web; keep it unset in production.

6. **Deploy and sign up.** Deploy both services, open the web domain, and sign up with your
   Resend address, using the code you minted. The verification email arrives from
   `onboarding@resend.dev`. With `EMAIL_VERIFICATION=off`, sign-up takes you straight in.

### AI agent connections

`AGENT_API_ENABLED=true` on web turns on agent connections (ADR 0092): the MCP endpoint at
`/api/mcp`, Settings › AI agents token minting, and the OAuth sign-in for Claude and ChatGPT
connectors (`/.well-known/oauth-*`, `/oauth/authorize`, `/api/oauth/*`). Unset, all of them
answer that agent connections are off. `APP_URL` must be the public origin: it is the OAuth
issuer and the endpoint URL agents are given.

### Back test runner name (N812)

Set `RUNNER_NAME` on each worker that runs back tests, for example `Railway staging worker` on
staging's worker. Every back test records it as "Ran on", with the commit Railway built
(`RAILWAY_GIT_COMMIT_SHA`), and keeps both after the run ends. Unset, the worker names itself
`Railway <service> (<environment>)` and logs `RUNNER_NAME is not set`. The local install sets
`Local install worker` (override with `TM_RUNNER_NAME`).

### Live trading (off)

Live trading stays off unless `LIVE_TRADING_ENABLED=true` is set on **both** web and worker
(ADR 0109). Leave it unset: with it off no live key, platform or account can be added and no live
run starts, resumes or reaches the broker. Setting it is a deliberate launch step for the owner,
not part of a deploy. Even with it on, a live platform needs a live Alpaca key, a platform admin
and the real-money acknowledgement, and new live accounts trade under pilot caps.

### Fear & Greed (not read)

The worker no longer reads CNN's Fear & Greed Index (ADR 0218, N806), and no setting starts it again:
`FNG_POLL` and `FNG_URL` are gone and can be removed from the worker's variables. The stored days
keep working and show with their date. Until CNN's terms have been read by a person, FNG is for
staging and the admin's own research only (see the launch checks).

### Market data plan (Alpaca Algo Trader Plus)

The worker asks Alpaca for stock and ETF data on the consolidated `sip` feed and for option chains,
quotes and deltas on `opra` (ADR 0160, N609). These are code settings, not variables: the Alpaca
account whose keys the deployment's feeds use must be on **Algo Trader Plus**, or recent SIP requests
are refused (HTTP 403) and options requests fail. The subscription is per Alpaca account (Yong's
since 2026-12-05); a production deployment using a different Alpaca account needs its own.

### Options trading (off)

Options trading stays off unless `OPTIONS_TRADING_ENABLED=true` is set on **both** web and worker
(ADR 0123, options brief v0.2). Leave it unset: with it off every options leg fails validation with
a plain reason, no options run starts, no options order is sent and no options job runs. Turning it
on is the owner's separate decision after review, paper accounts only, and options runs need an
Alpaca paper account kept for options (no stock or ETF runs on it). Optional, both services:
`OPTIONS_MAX_SPREAD_PCT` (default 30) and `OPTIONS_FILL_SLIPPAGE_PCT` (default 5).

### No mail service

`EMAIL_VERIFICATION=off` on web makes the app work without any email: sign-up signs the person
straight in, and no verification or password-reset email is sent. The invite code is the only
gate on who can sign up (web refuses to start with it and `SIGNUP_MODE=open`). Nobody can reset
a forgotten password themselves; the operator does it (ADR 0036):

```sh
railway ssh -s web -- sh -c 'cd /app && pnpm --filter @tm/web users:reset-password person@example.com'
```

It prints a temporary password once and signs the person out everywhere. Give it to them over a
channel you trust; they sign in and change it in Settings › Security. Staging uses this. Decide
for production before inviting anyone.

### Admin page

The app has an admin page at `/admin` (ADR 0037) for testers, invite codes, password resets,
system health and the audit log. Make yourself an admin once, after signing up:

```sh
railway ssh -s web -- sh -c 'cd /app && pnpm --filter @tm/db users:grant-admin you@example.com'
```

An **Admin** tab then appears under Settings in the side bar. `users:revoke-admin` takes it
away. Admins can lock and unlock people (locking signs them out everywhere and refuses sign-in),
reset passwords, create, revoke and release invite codes, and read the whole audit trail.

### Research database (ADR 0115)

For staging (until the cutover) and the local install only. Production never has one (ADR 0170
A2); under `DEPLOY_PROFILE=production` these variables stop web and worker from starting.

Research data (factor snapshots, raw option chains, pattern results, ML training data, back test
trades) lives in a second Postgres service with its own volume, so a full research volume can
never stop trading. Without the variables below the same tables in the main database are used.

1. New → Database → PostgreSQL. Name it `Research`. It gets its own volume.
2. On **web**, add:

   ```text
   RESEARCH_DATABASE_URL=${{Research.DATABASE_URL}}
   RESEARCH_DATABASE_APP_URL=postgresql://tm_app_login:${{shared.DB_APP_LOGIN_PASSWORD}}@${{Research.PGHOST}}:${{Research.PGPORT}}/${{Research.PGDATABASE}}
   ```

   The pre-deploy command then also applies the Research migrations and creates its logins.

3. On **worker** and **ml-trainer**, add:

   ```text
   RESEARCH_DATABASE_WORKER_URL=postgresql://tm_worker_login:${{shared.DB_WORKER_LOGIN_PASSWORD}}@${{Research.PGHOST}}:${{Research.PGPORT}}/${{Research.PGDATABASE}}
   ```

4. On **worker**, set each volume's size in MB so the 80% storage alert measures against it:
   `CORE_VOLUME_MB` and `RESEARCH_VOLUME_MB` (both default to 10000; 0 turns a check off).
   Update them whenever a volume is grown.
5. Copy the existing research rows with `pnpm --filter @tm/db research:move` (needs
   `DATABASE_URL` and `RESEARCH_DATABASE_URL`, both owner URLs). Run it once before step 2's
   `RESEARCH_DATABASE_APP_URL` and step 3, and once after; the second pass must print
   `VERIFIED`. It never deletes. `pnpm --filter @tm/db research:clear-core` empties the main
   database's copies, and only after a verifying pass: run it only when the owner says so.

## Staging and production

Railway environments keep two full copies apart (ADR 0025). Staging was built first with the
steps above; after the D6 cutover it is retired and the local install takes its place.
Production is **built from scratch**, never duplicated from staging, so no staging secret,
variable or data reaches it.

1. Project Settings → Environments → New Environment → **Empty**, named `production`. Add
   Postgres (Railway's Postgres 18 image), web, worker and backup, each from this repository with
   **branch `production`** (Settings → Source). Before that, create the `production` branch from
   the commit to promote and protect it in GitHub (pull request required, no force-push).
2. Set every random string and key with **new** values: the shared login passwords,
   `BETTER_AUTH_SECRET`, production's own KMS key ARN and IAM access key and
   `CREDENTIALS_PUBLIC_KEY` from that key ([Credential key](#credential-key-aws-kms)), Stripe's
   production webhook. Never share a secret with staging or the local install. Leave
   `SIGNUP_PLAN` and `SIGNUP_MODE` unset.
3. Set `DEPLOY_PROFILE=production` on **web** and **worker** (the web pre-deploy step reads web's
   variables). This is the production profile ([below](#the-production-profile-adr-0170)). Set no
   `RESEARCH_DATABASE_*` variable and no `RESEARCH_MODE`: under the profile web, worker and the
   migrate step refuse to start when one is set, so a Research database can never be attached by
   accident. Create no Research Postgres, no ml-trainer and no volume besides Core's.
4. Nothing else to switch off: under the profile the worker starts no research loop, whatever
   `OPTIONS_RECORDING`, `ML_SNAPSHOTS` and the other per-loop switches say. Leave them unset.

5. Check production: the home page loads over HTTPS, `/api/health/system` is 200, the worker log
   shows `credential key loaded` with `source: aws-kms`, and `pnpm --filter @tm/db db:migrate`
   run once more against production's `DATABASE_URL` applies nothing.

### Promoting a commit to production (ADR 0166, ADR 0170 B2 to B5)

A promotion is a **package** of two parts:

1. **The promotion PR**, fast-forwarding `production` to a commit of `main` that the local install
   has run for at least one full trading day (open to the next morning's final close) with a clean
   worker log. Auto-merge is never turned on for it.
2. **The promotion note**, one page, from [`docs/templates/promotion-note.md`](templates/promotion-note.md),
   in the PR body: what changed, the soak evidence (which install, since when), the D4 evidence
   (a current back test of the exact version and its paper record) and the A4 eligibility result
   of each live strategy version, as the strategy page shows it.

Yong's only acts are reading the note and merging the PR. Then:

- Production deploys itself from `production` on merge (Railway auto-deploy, B3).
- Migrations ride the promotion; a promotion with a migration is merged in the evening (after
  8:15 PM New York), never during market hours.
- Watch the web pre-deploy (migrations) and the worker's first valuation pass.
- **Nothing is edited directly on production** (B5): no variable change, hand-run SQL or redeploy
  of another commit outside a promotion. A hotfix goes `main` → local install → promotion like
  any change; only Yong's explicit word, recorded in the note, waives the soak.
- **Secrets stay put** (B6): live keys exist only on production and are entered there by Yong;
  paper keys only on the local install. Keys never travel with a promotion, a dump or a document.

### Rolling back production (ADR 0170 B4)

Reverting `production` to its previous commit is exempt from the soak and the evening window: it
needs only Yong's approval. Open a PR into `production` that resets it to the previous commit (or
reverts the promotion's merge), Yong merges it, production redeploys. The promotion note's
Rollback line and the paperwork follow afterwards. A migration that already ran is not undone by
a rollback: the previous code must still run on the newer schema, which is why migrations are
written to be backward compatible for one release.

### Production's footprint

Production holds Core only (ADR 0170 A2): accounts, credentials, theories, strategies, runtimes,
orders, fills, positions, valuations, incidents, error rules and their notifications, plus the
instruments and calendars they need. Prices come live from the broker (Alpaca bars and quotes).
None of the Research data (option chains, patterns, factors, ML, back test trades, companion
data) is there, and no service, variable or volume exists for it. The pilot's paper twin runs on
production by name (brief v0.5 Option A); its back test evidence comes from the local install in
the promotion note.

### The production profile (ADR 0170)

`DEPLOY_PROFILE=production` on web and worker is the production shape (N636). The build lands after
the Dec 11 local cutover; until then this section is the design it follows. Under the profile:

**Starts with Core only.** Web, worker and the pre-deploy migrate refuse to start when
`RESEARCH_DATABASE_URL`, `RESEARCH_DATABASE_APP_URL`, `RESEARCH_DATABASE_WORKER_URL` or
`RESEARCH_MODE` is set. The migrate step applies Core migrations only and skips the Research
Store migrations and the study backfill.

**Worker: the research loops it never starts** (enumerated from `apps/worker/src/main.ts`):

| Loop                                           | What it does                                                                    | Why it is research                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------- |
| Back-test queue (`startBacktestLoop`)          | Runs queued back tests                                                          | Back tests run locally (A3)                 |
| Options chain recording (`startOptionsLoop`)   | Records daily option chains, options volume, the options history rebuild        | Research recording (option chains, signals) |
| Live chains (`startLiveChainLoop`)             | Answers Research › Options chain requests                                       | Research page                               |
| Events recording (`startEventsLoop`)           | EDGAR earnings and deals, the FMP/Finnhub calendar, DTB3 and FRED regime series | Research recording                          |
| Short interest (`startShortInterestLoop`)      | FINRA short interest                                                            | Research recording                          |
| Fear & Greed (`startSentimentLoop`)            | CNN Fear & Greed                                                                | Research recording                          |
| Index strip (`startIndexLoop`)                 | SPX, NDX and VIX daily history, live SPX/NDX estimates                          | Research page and recording                 |
| 52-week ranges (`startPriceRangeLoop`)         | Stored 52-week lows and highs                                                   | Screener and Price charts data              |
| Group membership sync (`startMembershipSync`)  | Point-in-time S&P 500 membership and its factor-store bars                      | Back tests and factor store                 |
| ML snapshots (`startMlSnapshotLoop`)           | ML feature snapshots and labels                                                 | ML                                          |
| Pattern snapshots (`startPatternSnapshotLoop`) | The factor store                                                                | Patterns                                    |
| Event paths (`startEventPathLoop`)             | Pattern occurrences' event-study paths                                          | Patterns                                    |
| Companion inbox (`startCompanionInboxLoop`)    | Applies the Local Companion's pushes (ML runs, predictions, pattern results)    | Companion                                   |
| Companion fetch (`startCompanionFetchLoop`)    | Serves the companion's data requests, incl. Track B SIP pages                   | Companion, Track B ingestion                |
| Stock screens (`startStockScreenLoop`)         | Research › Screener                                                             | Research page                               |
| Price charts (`startPriceChartLoop`)           | Research › Price charts                                                         | Research page                               |
| Watch-list quotes (`startWatchQuoteLoop`)      | Research › Watch list prices                                                    | Research page                               |
| Company reports (`startCompanyReportLoop`)     | SEC company sections                                                            | Research page                               |
| Uncovered probe (`runUncoveredProbe`)          | The one-off P0b broker test                                                     | Paper experiment                            |

The ml-trainer service is not a worker loop: it is simply not created. Track B's S2 features run on
the Local Companion, which production never pairs.

**Worker: what still runs**: paper and live runtimes (incl. state machines and options lifecycle),
feed checks, broker checks, valuations (closes and the catch-up), billing, heartbeat, instrument
lookups, storage upkeep on Core (retention trims and the Core 80% alert) and the Alpaca traffic
log. On start the worker logs `worker jobs` with the profile and every loop marked on or off, and
`/healthz` reports the same list.

**Web**: the Quantitative Research section, Settings › Local research storage and every back-test
surface (the strategy page's Back test section and the back test API) are hidden and answer
404; the companion API (`/api/companion/*`) answers 404 and pairing a companion is refused; the AI
agent tools that run or read back tests or screens are refused. Theories, strategies, runs,
orders, positions, performance, incidents, error rules, accounts and data feeds work as before.

### Local research companion (ADR 0116)

The companion pairs with the local install only (and with staging until the cutover). Production
never pairs one (ADR 0170 A2): under the production profile pairing is refused.

`RESEARCH_MODE` on web is `cloud` (the default): research runs in the cloud and nothing changes.
Set it to `companion` only once the producing companion (the platform admin's) is paired in
Settings › Local research storage and has caught up; research pages then say local research storage
isn't connected whenever that companion has not said hello for 48 hours. Trading ignores it.

The companion runs on the admin's own computer (Node 22 and pnpm; not as root):

```sh
pnpm install
pnpm --filter @tm/companion companion pair --api https://<site>   # paste the token from Settings
pnpm --filter @tm/companion companion run                          # keeps running; Ctrl-C stops it
pnpm --filter @tm/companion companion status
```

Its settings and local Research Store live in `~/Library/Application Support/Trading Magician
Companion` on macOS (`TM_COMPANION_HOME` overrides). The cloud images never include it.

It trains the ML models locally (ADR 0117), so it needs Python 3.12 or later on the computer
(`TM_COMPANION_PYTHON` names a particular one); on first run it makes its own environment in the
data folder and installs `apps/ml-trainer/requirements.txt`. Its pushes are applied by the worker,
and only the platform admin's companion may publish.

### Production must not contain

`CREDENTIALS_PRIVATE_KEY`, any `RESEARCH_DATABASE_*` variable, `RESEARCH_MODE`, `SIGNUP_PLAN`, `SIGNUP_MODE=open`, `PAPER_CLOCK_START`, `ALPACA_FAKE`,
`SEC_FAKE`, `EVENTS_FAKE`, `CUSTOM_REST_FAKE`, `CBOE_OPTIONS_FAKE`, `BILLING_FAKE`, `FNG_FAKE`, or any Stripe key that does not start with `sk_test_`/`rk_test_`
(the apps refuse a live Stripe key). It must contain `DEPLOY_PROFILE=production` on web and
worker. Check the Variables tab of web and worker before inviting
anyone.

## The local install's evening auto-update (ADR 0170 B1)

The local install updates itself from `main` every evening (N638). It supersedes the by-hand rule
of 2026-12-05 (ADR 0166 decision 5, brief v0.5 §3.6). The build lands after the Dec 11 cutover;
until then this is the design it follows.

- A macOS LaunchAgent made by `./tm setup` (and by `./tm open` or `./tm update` on an install that
  lacks it) runs `./tm update --auto` every 15 minutes; it does something only from 8:15 PM to
  11:59 PM New York, once per evening.
- It goes through the same path as `./tm update`: the market-hours refusal (weekdays 9:25 AM to
  4:05 PM New York, market holidays counted as open) refuses instead of asking; then fetch `main`,
  build, migrate and restart, and wait for the app to answer.
- Each update that finds a new commit leaves an in-app notification for the platform admins
  (kind `install_update`) with the from and to commits and the result, plus a line in
  `deploy/local/update.log`. Nothing new on `main`: no notification.
- A failure leaves the previous version running: a failed fetch or build changes nothing (the
  checkout goes back to the previous commit and the running containers are not touched); a failed
  start puts the previous images back and starts them again. The notification says which step
  failed. A migration that already ran stays applied.
- `./tm update` by hand is unchanged. `./tm auto-update off` removes the LaunchAgent (and sets
  `TM_AUTO_UPDATE=off` in `deploy/local/.env` so Open does not put it back); `./tm auto-update on`
  and `./tm auto-update status` do what they say.

## Credential key (AWS KMS)

Stored provider keys (Alpaca) are sealed with a key whose private half lives in AWS KMS and never
leaves it (ADR 0035). Do this once per environment (staging, then production):

1. In the AWS console, KMS → Customer managed keys → Create key: **Asymmetric**, key usage
   **Encrypt and decrypt**, key spec **RSA_3072**, alias `tm-credentials-<environment>`. Copy its
   ARN.
2. IAM → Users → Create user `tm-worker-<environment>`, no console access. Attach an inline
   policy allowing only `kms:Decrypt` and `kms:GetPublicKey` on that key's ARN. Create an access
   key for it.
3. Worker variables:

   ```text
   CREDENTIALS_KMS_KEY_ID=<key ARN>
   AWS_REGION=<the key's region, e.g. us-east-1>
   AWS_ACCESS_KEY_ID=<tm-worker access key id>
   AWS_SECRET_ACCESS_KEY=<tm-worker secret>
   ```

4. Print the key's public half and give it to web:

   ```sh
   CREDENTIALS_KMS_KEY_ID=<key ARN> AWS_REGION=<region> AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
     pnpm --filter @tm/worker credentials:kms-public-key
   ```

   Set web's `CREDENTIALS_PUBLIC_KEY` to the PEM it prints (all lines). The fingerprint it prints
   must match `keyId` in the worker's `credential key loaded` log line.

5. Check: add an Alpaca paper key in Settings, restart the worker (Deployments → Restart), and
   confirm the feed check still passes. Then confirm neither service has a
   `CREDENTIALS_PRIVATE_KEY` variable.

Local development keeps using `pnpm --filter @tm/db credentials:keygen` and
`CREDENTIALS_PRIVATE_KEY`; that variable is for development only.

## Monitoring

- **Error reports (Sentry).** Create a free Sentry account and a Node project, copy its DSN
  (Settings → Client Keys), and add `SENTRY_DSN=<dsn>` to web and worker in each environment.
  Reports are tagged with the Railway environment and commit. To check it works, send one
  deliberate error with the worker's own settings and look for "Deliberate Sentry test error" in
  Sentry:

  ```sh
  railway run --service worker --environment staging pnpm --filter @tm/worker sentry:test
  ```

- **Uptime check.** In an uptime service such as Better Stack or UptimeRobot (free tiers are
  enough), add an HTTP monitor for `https://<web domain>/api/health/system` every minute,
  alerting by email when it is not 200 for 2 checks in a row. It answers 200 with
  `{"status":"ok",…}` when the database answers and a worker heartbeat is fresh, and 503
  otherwise, so it turns red when the database or the worker is down. (`/api/health` is the
  lighter check Railway's deploy uses; it does not look at the worker.)
- **Deliberate-failure check** (do it once in staging after the monitor is green): remove the
  worker's deployment (worker → Deployments → ⋯ → Remove). Within about 2 minutes
  `/api/health/system` answers 503 and the monitor should email you. Note when the email arrived,
  then redeploy the worker and check the monitor goes green again.
- **Logs.** Railway's Logs tab per service; lines are JSON, so filter by field, e.g. `@level:50`.

## Backups

1. **R2.** In Cloudflare → R2, create a bucket (e.g. `tm-backups`). Under Manage R2 API tokens,
   create a token with Object Read & Write on that bucket only. Note the access key id, secret
   and the S3 endpoint `https://<account id>.r2.cloudflarestorage.com`.
2. **Backup service.** New → GitHub Repo → this repository, same branch. Name it `backup`.
   Config-as-code path: `/deploy/railway/backup.json` (a daily cron at 07:30 UTC). Variables:

   ```text
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   R2_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
   R2_BUCKET=tm-backups
   AWS_ACCESS_KEY_ID=<R2 token access key id>
   AWS_SECRET_ACCESS_KEY=<R2 token secret>
   ```

   Dumps go under `<environment name>/` in the bucket and are kept 30 days.

3. Run it once by hand (the service's Cron Runs → Run now) and check the log ends with
   `backup: done`. Then follow `docs/runbooks/backups.md` for the monthly restore test.

The backup image is `postgres:18-alpine`, matching Railway's Postgres 18: an older `pg_dump`
refuses to dump a newer server. The local install keeps its own nightly backups
([local-install.md](local-install.md)).

Retention: one dump a day at 07:30 UTC, kept 30 days (`BACKUP_KEEP_DAYS`), under
`<environment>/tm-<time>.dump` in the bucket. Staging and production use the same bucket with
different prefixes, or one bucket each.

## Recovery objectives

For the invite-only, paper-trading launch (up to 20 people, one operator):

- **Recovery point objective (RPO): 24 hours.** The newest R2 dump is at most a day old (daily at
  07:30 UTC). Anything after it is lost: strategies edited, back tests run, and paper orders and
  fills recorded since. Paper orders at Alpaca survive at Alpaca; reconciliation reports the
  difference as incidents rather than inventing history.
- **Recovery time objective (RTO): 4 hours** from the moment the operator sees the alert, during
  the operator's waking hours. The measured restore itself must take well under that; the rest is
  noticing, deciding, and checking. There is no on-call outside waking hours, so an overnight
  outage can last until morning; running strategies are paper only.

These are checked by the restore drill below, not assumed.

## Restore drill

Run in staging before launch and after any change to backups. Restore the newest **scheduled**
R2 backup (not a manual export) into a new, empty Postgres service, point a copy of web at it,
and sign in.

1. In staging, create a second Postgres service `Postgres-restore`.
2. From a machine with the AWS CLI, `psql` and `pg_restore` (or the backup image), with the
   staging R2 read token: start a timer, then follow "Restoring for real" in
   `docs/runbooks/backups.md` against `Postgres-restore`, using
   `aws s3 cp s3://<bucket>/staging/<newest dump> .`.
3. Point staging web's database variables at `Postgres-restore`, redeploy web, sign in with a
   staging account, and open a strategy and the Orders tab. Stop the timer.
4. Point web back at `Postgres` and delete `Postgres-restore`.
5. Record the drill below.

| Date       | Environment                           | Backup used (time)                                            | Restore took                | Signed in?                 | Met RPO / RTO?   | What failed or surprised                                                                 |
| ---------- | ------------------------------------- | ------------------------------------------------------------- | --------------------------- | -------------------------- | ---------------- | ---------------------------------------------------------------------------------------- |
| 2026-11-05 | Rehearsal in a container, not staging | `backup.sh` to an S3 stand-in, then `restore-check.sh latest` | under 2 s for a 0.3 MB dump | Not tried (no app started) | Not a real drill | Both scripts ran unchanged against an S3-compatible endpoint. Real timings need staging. |
| _pending_  | staging                               |                                                               |                             |                            |                  | Needs Railway, R2 and the uptime monitor set up                                          |

## Later

- **Alpaca paper keys.** Saving a provider key needs the credential key set up in
  [Credential key (AWS KMS)](#credential-key-aws-kms). Paper keys only.
- **Stripe (test mode).** Paid plans need a Stripe account (`docs/adr/0023-billing-with-stripe.md`).
  Only test-mode keys are accepted; the app refuses to start with a live one.
  1. In Stripe's test mode, create a product "Pro" with a monthly price, and copy the price id
     (`price_…`).
  2. Point the Pro plan at it. In Railway's Postgres service, open the Data tab's query editor
     and run `update plan set stripe_price_id = 'price_…' where code = 'pro';`.
  3. Developers → Webhooks → Add endpoint: `https://<web domain>/api/v1/webhooks/billing`, with
     the events `checkout.session.completed`, `customer.subscription.created`,
     `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid` and
     `invoice.payment_failed`. Copy its signing secret (`whsec_…`).
  4. Settings → Billing → Customer portal: turn it on, allowing cancelling and card updates.
  5. Add to web: `STRIPE_SECRET_KEY=sk_test_…` and `STRIPE_WEBHOOK_SECRET=whsec_…`. Add to worker:
     `STRIPE_SECRET_KEY=sk_test_…` (it re-reads subscriptions hourly in case a webhook is missed).
- **Plans.** Prices and limits live in the `plan` table (`docs/adr/0022-plans-and-limits.md`).
  Change them with an `update plan …` in the same query editor; they apply at once.
- **More invites.** Mint one code per person, up to the 20 Yong settled on: `invites:mint 5
"second round"`.
- **Your own domain.** Add it under the web service's Networking, then change `APP_URL`.
- **VIX sources.** The worker reads the VIX from Cboe's free history CDN and, when that fails,
  from FRED's VIXCLS closes. Both are optional worker variables, for a mirror or a moved URL:
  `CBOE_HISTORY_URL` (default `https://cdn.cboe.com/api/global/us_indices/daily_prices`) and
  `FRED_CSV_URL` (default `https://fred.stlouisfed.org/graph/fredgraph.csv`); both must be https.
  The data is Cboe's either way, and its display terms have not been reviewed for a paid service
  (ADR 0042, `CBOE_DISPLAY_TERMS`); the launch gate lists it.
- **Options data (ADR 0047).** The worker records option chains once a day for everyone. Give it
  the app's own Alpaca paper key as `OPTIONS_ALPACA_KEY_ID` and `OPTIONS_ALPACA_SECRET_KEY` (both
  or neither): it reads the underlyings' daily closes, rebuilds history from option bars and finds
  the seed symbols with it. Without those variables the worker uses the platform admin's Alpaca
  paper feed key instead (ADR 0050; read at start, so restart the worker after changing that feed).
  With neither, the chains are stored but no signal is worked out. Optional:
  `CBOE_OPTIONS_URL` (default `https://cdn.cboe.com/api/global/delayed_quotes/options`, https only),
  `OPTIONS_HISTORY_DAYS` (default 400) and `OPTIONS_RECORDING=off` to stop the recording. Each
  person then adds "CBOE delayed options (daily)" under Settings › Data feeds to use the options
  metrics. The chains are for internal use only (`CBOE_OPTIONS_DISPLAY_TERMS`); the launch gate
  lists the terms review.
- **Earnings, deals and rates (ADR 0058).** The worker reads SEC EDGAR each evening and rebuilds
  history to February 2024 on first start. It needs a contact for the SEC's User-Agent:
  `SEC_CONTACT_EMAIL`, or the platform admin's SEC EDGAR feed. The forward earnings calendar is
  optional: `FMP_API_KEY` or `FINNHUB_API_KEY` (free tiers), or the admin's FMP or Finnhub feed
  under Settings › Data feeds. `EARNINGS_CALENDAR_PROVIDER` (`fmp` default, `finnhub`, `none`) is
  the kill switch; with no key the app runs EDGAR-only. `EVENTS_RECORDING=off` stops the jobs.
  The T-bill rate is stored from the options computation's FRED fetch, with no setting.
- **Owner connection.** `DATABASE_URL` stays on the web service only because Railway runs the
  pre-deploy step with that service's variables. The running app never connects with it.

## Leftover demo instruments

`pnpm --filter @tm/db demo:check` (owner connection) lists any demo instruments still in the
database and whose strategies, orders or positions use them. `demo:remove-unused` deletes the
ones nothing uses any more (ADR 0046).

## Live service (ADR 0241)

A small service beside the worker, in the same project, environment and database. It alone leases
live runs and checks live platforms; the worker never touches them.

1. **Its database login.** Add a shared variable `DB_LIVE_LOGIN_PASSWORD` (generate it in the
   dashboard; never paste it anywhere else) and add it to the web service too. The web service's
   next deploy runs `db:setup-logins`, which makes `tm_live_login` with the worker's grants.
2. **The service.** New → GitHub Repo → the same repository, branch `main`. Name it `live`. Settings
   as in `deploy/railway/live.json`: Dockerfile build, start command
   `pnpm --filter @tm/worker start:live`, restart policy Always, one replica, watch paths from
   `deploy/live-path.txt`. No domain. Variables:

   ```text
   TM_SERVICE=live
   DATABASE_WORKER_URL=postgresql://tm_live_login:${{shared.DB_LIVE_LOGIN_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   AWS_REGION=${{worker.AWS_REGION}}
   AWS_ACCESS_KEY_ID=${{worker.AWS_ACCESS_KEY_ID}}
   AWS_SECRET_ACCESS_KEY=${{worker.AWS_SECRET_ACCESS_KEY}}
   CREDENTIALS_KMS_KEY_ID=${{worker.CREDENTIALS_KMS_KEY_ID}}
   ```

   Never set `LIVE_TRADING_ENABLED` here until the owner turns the live switch on for a strategy
   that has passed its dry run and the §6 conditions; never set it on the worker or web.
