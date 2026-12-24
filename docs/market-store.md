# Market store on the Mac Studio (N815, ADR 0223 P1)

`apps/market-store` is the Studio's one local market-data store, fed only by Alpaca (the owner's
Algo Trader Plus key, SIP feed), scope (b): every index and group member past and present plus the
ETFs the app uses, from 2016-01-04. This first part holds **daily bars**; 1-minute bars and options
daily bars come later in the same tables' pattern.

It is a separate Node process run from **its own checkout** (`~/tm-market-store`), beside the
companion. The companion's code, folder, installed commit, Postgres server and data are not
touched. The store runs **its own Postgres 18 instance**: its own data folder (default
`~/tm-market-store-data/pg`, WAL included, kept out of Time Machine), its own port (default
54332, on 127.0.0.1 only) and its own superuser `market_store`, whose password `init` makes and
keeps in the macOS Keychain (`tm-market-store-postgres`) and never prints. The binaries are the
ones the companion runs (the `embedded-postgres` package at the companion's version). Its database
is `market_store`. Because the whole instance is the store's, deleting it (`drill --live
--wipe-instance`) removes the vendor data, its WAL and nothing else (ADR 0223 additions A and B).
From the companion's `companion.json` the store reads only the cloud address and pairing token, for
the universe.

## What it keeps

| Table                     | Holds                                                                                                     | Class (addition B) |
| ------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------ |
| `store.bar_1d_raw`        | Daily OHLCV, VWAP and trade count exactly as Alpaca returns them with `adjustment=raw`                    | vendor prices      |
| `store.auction_1d_raw`    | Each day's opening and closing auction prints (SIP), unadjusted; back tests open at the official auction  | vendor prices      |
| `store.corporate_action`  | Splits, stock and cash dividends, spin-offs, renames, mergers, redemptions, as served (with the raw JSON) | vendor prices      |
| `store.vendor_listing`    | Alpaca's asset record (status, exchange, name)                                                            | vendor prices      |
| `store.factor_set`        | One numbered factor set per instrument and change; the current one is marked                              | derived            |
| `store.factor`            | Per ex-date: split ratio, dividend and spin-off factors, cumulative split and all multipliers (numeric)   | derived            |
| `store.readjustment`      | A dated row each time a set changes: before, after, which ex-dates, and before which day bars moved       | derived            |
| `store.coverage`          | Per instrument: first and last day, rows, expected trading days, gaps, misses                             | derived            |
| `store.instrument`        | The store's instruments: the app's instrument id where it has one, else a former member's symbol          | neither            |
| `store.symbol_history`    | Symbol valid-from and valid-to (from the app, and from Alpaca's renames)                                  | neither            |
| `store.membership_period` | Group membership periods from the cloud (the universe)                                                    | neither            |
| `store.fetch_batch`       | One row per group of requests: vendor, feed, endpoint, request (no secrets), counts                       | neither            |
| `store.store_version`     | One row per run (backfill, update), monotonic, with its data-through date and commit                      | neither            |

Every row of every table above but the last two carries the source tag: `vendor`, `feed`,
`fetched_at`, `batch_id`. Rows computed from vendor rows carry the vendor's tag, so the deletion
drill removes them with the vendor's rows. Instrument and membership rows carry `tm-cloud`.

**Adjusted prices are never stored.** They are computed from raw bars and the current factor set:
a bar before an ex-date is multiplied by the product of every later event's factors (split ratio
`old/new`; cash dividend `1 − cash / previous raw close`; spin-off `1 − ratio × child close /
previous close`). Volume is divided by the split multiplier only. The store serves the result in
Alpaca's own JSON shape to the app's own Alpaca history code (`createAlpacaHistory` from
`@tm/alpaca`, opening auctions on, as back tests run it). So the bar times, the auction open and
its adjustment, the warnings and the data version's digest come from the same code as on Railway.
A symbol the store does not hold is refused, never answered empty.

**Rounding.** Alpaca's rounding of adjusted bars is not published. The store rounds adjusted
prices to 4 decimals (half-up) and volume to whole shares by default. `compare` measures which
rounding reproduces Alpaca's numbers exactly and `compare --apply` saves it. Until `compare` has
run against the real API, exact parity with Railway's adjusted bars is **unverified**. Raw bars
(`adjustment: none`) are byte-identical by construction.

## On the Mac Studio

Everything below runs in Terminal as the owner, on the Studio. The companion must be paired (the
universe comes from the cloud with its pairing token); its Postgres is not used. Times are New
York.

### 1. The checkout (once)

```sh
git clone https://github.com/yangexpress-rgb/trading-magician.git ~/tm-market-store
cd ~/tm-market-store
git checkout <the merged commit>
pnpm install --frozen-lockfile --filter "@tm/market-store..."
```

Never put the checkout or the store's files in iCloud Drive, Dropbox, Google Drive or OneDrive;
the store refuses those folders (and Desktop and Documents) for its exports and its database
files.

### 2. The store's own Postgres and its database (once)

```sh
cd ~/tm-market-store && pnpm --filter @tm/market-store cli init
pnpm --filter @tm/market-store cli migrate
pnpm --filter @tm/market-store cli status
```

`init` creates `~/tm-market-store-data/pg` (mode 700) and runs `initdb` there with the companion's
flags (scram-sha-256, UTF8), listening on 127.0.0.1:54332 only. It makes a random superuser
password and stores it in the Keychain item `tm-market-store-postgres` (macOS may ask once to
allow it); the password is never printed. It then runs `tmutil addexclusion` on the folder and
prints what `tmutil` said (`[Excluded]` from `tmutil isexcluded`). Run again, it only re-applies
the exclusion. `--data-dir <absolute folder>` and `--port <n>` choose others (saved in the store's
settings); a folder in iCloud, Dropbox, Google Drive, OneDrive, Desktop or Documents, or in the
companion's folder, is refused, and so is the companion's port 54329.

`migrate` starts the instance if it is not running and creates `market_store` and its tables.
Every command that reads or writes the store does the same and leaves the instance running;
`pnpm --filter @tm/market-store cli stop` stops it and `start` starts it. `status` says whether it
runs, whether Time Machine excludes it, whether the Keychain item is there, and the store version.
The server's own log is `server.log` in the data folder.

### 3. The Alpaca key (the owner types it; Fri Dec 25, 18:00)

Each command asks for the value twice, without showing it. The first asks for the **key id**, the
second for the **secret**:

```sh
security add-generic-password -U -a "$USER" -s tm-market-store-alpaca-key-id -w
security add-generic-password -U -a "$USER" -s tm-market-store-alpaca-secret -w
```

Then one tiny request that prints only whether SIP data comes back:

```sh
cd ~/tm-market-store && pnpm --filter @tm/market-store cli check-key
```

It prints `SIP data: yes. …` or `SIP data: no. …`. The key is read with
`security find-generic-password -s <service> -w` when a command needs it. It is never written to
a file, an environment variable, a log or a command line.

### 4. The daily backfill (the same evening)

```sh
cd ~/tm-market-store && pnpm --filter @tm/market-store cli backfill-daily
```

This reads the universe from the cloud (with the companion's pairing token, read only), then raw
daily bars, auction prints and corporate actions from 2016-01-04, and computes factors and
coverage. Scope (b) is about 2,000 requests. At the cap of 1,000 a minute that is a few minutes of
requests; writing about 3.5 million rows takes longer. It pauses in every outlook window and
resumes by itself. It is safe to run again: rows are only rewritten when Alpaca's numbers changed.
`--symbols NVDA,KO --from 2024-01-02 --to 2024-12-31` limits it.

Then check it:

```sh
pnpm --filter @tm/market-store cli coverage
pnpm --filter @tm/market-store cli compare --apply
```

`compare` fetches Alpaca's own adjusted bars for a sample (NVDA, AVGO, CMG, WMT, KO, AAPL, TSLA,
GE, MMM, SPY), reports which rounding matches them, and checks whole series end to end. The report
is saved in the store's log folder.

### 5. The nightly updater (LaunchAgent)

```sh
~/tm-market-store/apps/market-store/launchd/install.sh --dry-run   # shows the plist
~/tm-market-store/apps/market-store/launchd/install.sh             # installs and loads it
```

Label `com.tradingmagician.market-store`, normal priority. It ticks every 30 minutes. Outside the
night a tick starts nothing. In the night it starts the store's Postgres if it is not running,
and when it started it, stops it again afterwards unless something else is connected (so the
instance runs only while it is needed; one the owner started stays running). `nightly`
runs `update` once a night from 22:00 New York, whatever the Mac's time zone, and tries at most
three times a night. Each update syncs the universe, reads new instruments' history, re-reads the
last week of bars (for late corrections) and the auctions, reads corporate actions from 30 days
back to 90 days ahead, recomputes every instrument's factors (a dated re-adjustment row for each
change) and refreshes coverage. Logs go to
`~/Library/Application Support/Trading Magician Market Store/logs/`. `install.sh --remove`
removes it.

### 6. Exports and the deletion drill

```sh
pnpm --filter @tm/market-store cli export /Volumes/<encrypted drive>/tm-market-store-exports
pnpm --filter @tm/market-store cli export /Volumes/<encrypted drive>/tm-market-store-exports --format copy
pnpm --filter @tm/market-store cli drill
```

- `export` writes `market_store-<UTC time>.dump` (needs pg_dump 18: `brew install postgresql@18`),
  or with `--format copy` a folder of gzipped COPY files with a manifest that needs nothing else.
  `import-copy <folder> --database <new_name>` restores it into a new database. Exports refuse
  iCloud, Dropbox, Google Drive, OneDrive, Box and the Desktop and Documents folders. The last
  folder used is remembered as the store's export folder, and every folder ever used is listed
  for the deletion drill. Keep those folders out of Time Machine too.
- `drill` copies the store to a new database in the store's instance, deletes every `alpaca` row
  there (and every row derived from them), lists what is left table by table, names each export
  folder and the exports a real deletion would wipe (and the `compare-*` reports in the log folder, which quote a few
  vendor prices), then drops the copy. Run it while the updater is idle; the copy
  needs no other session on the store.
- `drill --live --vendor alpaca` does it for real: it lists the export folders and their store
  exports, asks for the vendor's name typed back, then deletes the rows from the store, the
  store's exports from every export folder and the `compare-*` reports.
- `drill --live --vendor alpaca --wipe-instance` then also stops the instance and removes its
  whole data folder (every database, the WAL in `pg_wal`, the server log), so no deleted row
  survives in WAL; Time Machine never held it. The Keychain item is left; `init` makes a new
  instance. These two are for the owner's go only (MSA §20(d): within 5 business days of
  termination).

## For other Studio programs

`@tm/market-store` exports `createStoreHistory(sql, { rounding, now, openingAuctions })`, a
`HistoricalDataProvider` with the worker's back-test provider's behaviour and no vendor behind it.
It also exports `dailyBars(sql, symbols, from, to, adjustment, options)` and
`currentStoreVersion(sql)` (the version and data-through date a run records beside `ran_on`).
To connect, `resolveInstance(await readStoreSettings(storeHome()))` gives the instance,
`startInstance(instance, defaultDeps(companionHome()))` starts it if needed and
`instanceServer(…)` gives the address with the Keychain's password.
`CoverageSink` (the coverage page's push) and `NonBarMirror` (the mirror of Core's non-bar inputs)
are interfaces only; they are built by other changes.

## Back tests on the Mac Studio (N817)

The companion reads back-test bars only from this store. Point it at the store's adapter once, from the companion's checkout:

```sh
tm-companion backtest-store ~/tm-market-store/apps/market-store/src/bar-store.ts
```

(The path must be absolute; `~` is expanded by the shell.) With no store module set, or a store with no finished version, the companion claims no back test and runs wait. Whether back tests run on Railway or the Studio is the owner's choice in Settings › Local research storage.
