# The local install (Mac)

Everything that is not real trading runs here: back tests, paper trading, research and trying new
commits of `main` (ADR 0166, brief v0.5 D6). Railway keeps only production. The local install is
the same `Dockerfile` production builds, run with Docker Compose from `deploy/local/`.

**Paper only.** Never put live broker keys or `LIVE_TRADING_ENABLED` in `deploy/local/*.env`.

## In plain words

- **Open Trading Magician** (Desktop): starts Docker if needed, starts the app and opens
  <http://localhost:3000>. The app then keeps running in the background, also after you close the
  browser, and starts again by itself when Docker starts.
- **Stop Trading Magician**: stops the app. Paper strategies stop being checked until you Open it
  again; nothing is lost.
- **Update Trading Magician**: fetches the newest `main`, rebuilds and restarts (a few minutes).
  During market hours (9:25 AM–4:05 PM New York, weekdays; market holidays count as open, to be
  safe) it asks you to type `update` first, because running strategies pause while it restarts.
- **Evening auto-update** (ADR 0170 B1, supersedes the by-hand rule of 2026-12-05; the build
  lands after the Dec 11 cutover): every evening after 8:15 PM New York the install updates
  itself from `main` the same way, never during market hours, and leaves a notification in the
  app with the from and to commits and the result. A failed update leaves the previous version
  running. `./tm auto-update off|on|status` switches it; see
  [deploy.md](deploy.md#the-local-installs-evening-auto-update-adr-0170-b1).
- A **backup** of both databases is made every night at 2:30 AM New York time into
  `~/SyntriForce/Trading Magician/backups/local` (kept 14 days).

The Mac must be awake for paper trading and for the evening close and option-chain steps. A day
the Mac slept through its close is caught up on the next start (N624); an option chain not
recorded before the next session opens is lost for that day.

## What the Mac needs (once)

1. Docker Desktop. In its Settings: _Start Docker Desktop when you sign in_ on; Resources →
   Memory at least 8 GB.
2. Keep the Mac awake on power: System Settings → Battery/Energy → _Prevent automatic sleeping
   when the display is off_, or in Terminal `sudo pmset -c sleep 0`.
3. If it is switched off at night: `sudo pmset repeat wakeorpoweron MTWRF 08:30:00` (local
   time; pick a time before 9:00 AM New York).
4. This repository checked out (the install builds from it), for example
   `~/SyntriForce/Trading Magician/trading-magician`.

## First setup

```sh
cd <repository>/deploy/local
./tm setup        # passwords, credential key pair, env files, Desktop actions; builds the image
./tm open
```

`tm setup` writes `deploy/local/.env`, `web.env` and `worker.env` (never committed, never in the
image). It makes a local credential key pair: web gets the public key, the worker the private
key. It does not set `FMP_API_KEY`; add it to `worker.env` by hand if wanted.

Other commands: `./tm status`, `./tm logs [service]`, `./tm backup` (one now),
`./tm counts` (row counts of every table), `./tm restore <core.dump> <research.dump>`.

If another app already uses port 3000, Open stops and names it (a Docker container or a
program); stop that app and Open again. If the app's web part ever starts without its port,
Open makes it again by itself.

## Cutover from Railway staging

Yong decides the evening (after 8:15 PM ET). Brief v0.5 §3.6 is the authority; these are the
mechanics.

1. Update and Open the local install on the commit staging runs; check it starts empty and clean.
2. Stop staging's **worker** first, so no paper account is ever driven by two installs.
3. Dump staging's Core and Research (`pg_dump -Fc`, Postgres 18 client) and copy the files to the
   Mac. Staging data actions need Yong's OK.
4. `./tm restore core.dump research.dump` (asks you to type `replace`; the worker stays stopped).
5. `./tm counts` locally and `./tm counts <staging core url> <staging research url>`: every table
   must match.
6. Sign in with the same e-mail and password. Then re-enter each paper broker key in Settings ›
   Brokers (Rotate): staging's stored keys were sealed with its KMS key and cannot be opened
   here. Keys never go through chat or documents.
7. Re-pair the research companion: `tm-companion pair --api http://localhost:3000` with a new
   token from Settings › Local research companion.
8. `./tm open` (starts the worker). Watch `./tm logs worker` through the first valuation pass and
   the next morning's open.
9. The parity gate (named back tests to the cent, record continuity, paper-fleet continuity)
   passes before staging is retired.

Notes: the local `BETTER_AUTH_SECRET` is new, so everyone signs in again and invite codes made on
staging show only their first four characters. Back tests run with the admin allowance as before.
