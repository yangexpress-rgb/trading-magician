# Market store on the Mac Studio (N815, ADR 0223 P1)

`apps/market-store` is the Studio's one local market-data store, fed only by Alpaca (the owner's
Algo Trader Plus key, SIP feed), scope (b): every index and group member past and present plus the
ETFs the app uses, from 2016-01-04. This first part holds **daily bars**; 1-minute bars and options
daily bars come later in the same tables' pattern.

It is a separate Node process run from **its own checkout** (`~/tm-market-store`), beside the
companion. The companion's code, folder and installed commit are not touched. The store keeps its
own database, `market_store`, in the companion's Postgres server (127.0.0.1:54329). It reads the
port and password from the companion's `companion.json` each run and never prints them. Because the
database is separate, deleting it removes vendor data and nothing else.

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

Everything below runs in Terminal as the owner, on the Studio, with the companion running (its
Postgres serves the store). Times are New York.

### 1. The checkout (once)

```sh
git clone https://github.com/yangexpress-rgb/trading-magician.git ~/tm-market-store
cd ~/tm-market-store
git checkout <the merged commit>
pnpm install --frozen-lockfile --filter "@tm/market-store..."
```

Never put the checkout or the store's files in iCloud Drive, Dropbox, Google Drive or OneDrive;
the store refuses those folders for its exports and its database files.

### 2. The database (once)

The default puts the database in the companion's Postgres folder. To keep it **out of Time
Machine** apart from the research data (addition A), give it a folder of its own first:

```sh
mkdir -p ~/tm-market-store-data && chmod 700 ~/tm-market-store-data
tmutil addexclusion ~/tm-market-store-data
cd ~/tm-market-store && pnpm --filter @tm/market-store cli migrate --tablespace-dir "$HOME/tm-market-store-data"
```

(`pnpm --filter @tm/market-store cli migrate` without the flag puts it in the companion's folder.)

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

Label `com.tradingmagician.market-store`, normal priority. It ticks every 30 minutes. `nightly`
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
  folder used is remembered as the store's export folder. Keep that folder out of Time Machine
  too.
- `drill` copies the store to a new database, deletes every `alpaca` row there (and every row
  derived from them), lists what is left table by table, names the export folder and the exports
  a real deletion would wipe (and the `compare-*` reports in the log folder, which quote a few
  vendor prices), then drops the copy. Run it while the updater is idle; the copy
  needs no other session on the store.
- `drill --live --vendor alpaca` does it for real: it asks for the vendor's name typed back, then
  deletes the rows from the store, the store's exports from the export folder and the
  `compare-*` reports. This is for the
  owner's go only (MSA §20(d): within 5 business days of termination).

## For other Studio programs

`@tm/market-store` exports `createStoreHistory(sql, { rounding, now, openingAuctions })`, a
`HistoricalDataProvider` with the worker's back-test provider's behaviour and no vendor behind it.
It also exports `dailyBars(sql, symbols, from, to, adjustment, options)` and
`currentStoreVersion(sql)` (the version and data-through date a run records beside `ran_on`).
`CoverageSink` (the coverage page's push) and `NonBarMirror` (the mirror of Core's non-bar inputs)
are interfaces only; they are built by other changes.
