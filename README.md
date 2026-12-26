# Trading Magician

A web app for planning, testing and running multi-asset trading strategies, built from the Trading App Design Document v1.0.

> **Paper trading only.** Live trading is off unless the server runs with `LIVE_TRADING_ENABLED=true`, which no deployment sets (`docs/adr/0109-live-gate.md`, which replaced the hard-coded guard of `docs/adr/0002-paper-only-guard.md`).

## Status

Phases 0 to 6 of the v1.0 plan are built, followed by every later change through December 6, 2026 (rows to N633), including options trading on paper and state-machine strategies. The current specification is `docs/design/design-doc-v1.4.md`; `docs/traceability.md` is the requirement-by-requirement record and `docs/adr/README.md` indexes the ADRs.

## Layout

```text
apps/web        Next.js UI and REST API
apps/worker     Background worker: runs queued back tests and paper strategies (needs DATABASE_APP_URL)
apps/ml-trainer Python batch service: ML trainer and pattern miner
apps/companion  Local research companion (runs on the admin's own computer, ADR 0116)
apps/studies    One-off research studies run by hand; nothing in the app uses them
packages/config Environment validation helpers
packages/domain Pure domain logic shared by web, backtester and runtime
packages/market-data Demo market data: generated history and a simulated live feed
packages/backtest    The back-test engine (pure simulation, fill model, metrics)
packages/broker      Broker adapter contract suite and the simulated paper broker
packages/db     Drizzle schema, migrations, row-level security, tenant scoping
packages/ui     Design tokens and accessible UI primitives (Tailwind CSS)
packages/alpaca, sec, billing, contracts, observability  Provider adapters, API contracts, logging
docs/design     The design document (v1.4) and the v1.2 change list
docs/adr        Architecture decision records (index in README.md)
docs/traceability.md  Requirement-to-code matrix
docs/ci.md      Which CI jobs run when, the required gate check, gitleaks rule
```

## Getting started

Requirements: Node 22, pnpm 10 (`corepack enable`), Docker (for Postgres and Mailpit from M0.2).

```sh
pnpm install
pnpm dev          # web on http://localhost:3000, worker health on :4001/healthz
pnpm check        # format check, lint, typecheck, tests
pnpm build
```

Copy `.env.example` to `.env` and fill in values locally. Never commit `.env`.

To deploy production, see `docs/deploy.md` (Railway, from the `production` branch). The local install for everything that is not real trading is in `docs/local-install.md`.

### Database

```sh
docker compose up -d postgres
export DATABASE_URL=postgres://tm_owner:tm_owner_local@localhost:5432/trading_magician
pnpm --filter @tm/db db:migrate
pnpm --filter @tm/db db:seed
DB_APP_LOGIN_PASSWORD=... DB_AUTH_LOGIN_PASSWORD=... DB_WORKER_LOGIN_PASSWORD=... pnpm --filter @tm/db db:setup-logins

# Integration tests create and drop their own database:
TEST_DATABASE_URL=postgres://tm_owner:tm_owner_local@localhost:5432/postgres pnpm test:integration
```

The app never connects as the owner at runtime. See `docs/adr/0003-tenant-isolation.md`.

### Running the web app

```sh
export DATABASE_APP_URL=postgres://tm_app_login:<password>@localhost:5432/trading_magician
export DATABASE_AUTH_URL=postgres://tm_auth_login:<password>@localhost:5432/trading_magician
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
# Provider API keys are sealed with a key pair (docs/adr/0015-credential-storage.md).
# Put CREDENTIALS_PUBLIC_KEY in the web app's env and CREDENTIALS_PRIVATE_KEY in the worker's only:
pnpm --filter @tm/db credentials:keygen
docker compose up -d mailpit   # verification and reset emails appear at http://localhost:8025
pnpm --filter @tm/web dev
```

The worker connects with its own login, which may also read sealed credentials:
`DATABASE_WORKER_URL=postgres://tm_worker_login:<password>@localhost:5432/trading_magician`.

### End-to-end tests

The tests run on invented demo instruments and a demo feed, which exist only with
`DEMO_DATA=on` (docs/adr/0039-no-demo-data-in-deployments.md). With the database migrated,
seeded with `DEMO_DATA=on pnpm --filter @tm/db db:seed`, logins created, and the env above set:

```sh
pnpm --filter @tm/web build
pnpm --filter @tm/web exec playwright install chromium   # or set PW_CHROMIUM_PATH
pnpm --filter @tm/web test:e2e
```

Tests use `MAIL_TRANSPORT=outbox` and read emails from `apps/web/.mail-outbox/`.

## Rules for contributors

- Do not collapse a strategy to one symbol; every expression picks its own instrument.
- Money and quantities use decimal arithmetic, never floats.
- Store timestamps in UTC; a date/time without a timezone is invalid.
- No secrets in code, seed data, logs or browser storage.
- No live-trading code paths before Phase 7.
- CI: the one required check is `gate`; a gitleaks finding may be ignored without
  asking only when it is an API payload field name, by exact fingerprint (`docs/ci.md`).
