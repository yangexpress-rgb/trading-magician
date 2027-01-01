# Market store on the Mac Studio (N815, ADR 0223 P1)

`apps/market-store` is the Studio's one local market-data store, fed only by Alpaca (the owner's
Algo Trader Plus key, SIP feed), scope (b): every index and group member past and present plus
every stock and ETF the app lists (N834), from 2016-01-04. The indices' daily histories (VIX, SPX,
NDX, FNG) are the one thing Alpaca does not have: they are copied from Railway. It holds **daily bars** (P1), and since N818 (P2) **1-minute
bars** from 2016-01-04, **options daily bars** from February 2024 and a mirror of **Railway's
recorded option chains**, in the same tables' pattern (see "1-minute, options daily and the chain
mirror (N818)" below).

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

| Table                         | Holds                                                                                                     | Class (addition B) |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------ |
| `store.bar_1d_raw`            | Daily OHLCV, VWAP and trade count exactly as Alpaca returns them with `adjustment=raw`                    | vendor prices      |
| `store.auction_1d_raw`        | Each day's opening and closing auction prints (SIP), unadjusted; back tests open at the official auction  | vendor prices      |
| `store.bar_1d_adj`            | Alpaca's split and split-and-dividend daily bars as served (N823); `bar_1d_adj_prior` keeps old values    | vendor prices      |
| `store.index_history`         | Each index's whole daily history copied from Railway, a row per change (N834)                             | vendor prices      |
| `store.corporate_action`      | Splits, stock and cash dividends, spin-offs, renames, mergers, redemptions, as served (with the raw JSON) | vendor prices      |
| `store.vendor_listing`        | Alpaca's asset record (status, exchange, name)                                                            | vendor prices      |
| `store.factor_set`            | One numbered factor set per instrument and change; the current one is marked                              | derived            |
| `store.factor`                | Per ex-date: split ratio, dividend and spin-off factors, cumulative split and all multipliers (numeric)   | derived            |
| `store.readjustment`          | A dated row each time a set changes: before, after, which ex-dates, and before which day bars moved       | derived            |
| `store.coverage`              | Per instrument: first and last day, rows, expected trading days, gaps, misses                             | derived            |
| `store.instrument`            | The store's instruments: the app's instrument id where it has one, else a former member's symbol          | neither            |
| `store.symbol_history`        | Symbol valid-from and valid-to (from the app, and from Alpaca's renames)                                  | neither            |
| `store.membership_period`     | Group membership periods from the cloud (the universe)                                                    | neither            |
| `store.bar_1m_raw`            | 1-minute OHLCV, VWAP, trade count as Alpaca returns them (`adjustment=raw`, SIP), partitioned by month    | vendor prices      |
| `store.bar_5m_raw`            | Alpaca's own 5Min bars, raw, partitioned by month (only after `backfill-minute --series 5m`)              | vendor prices      |
| `store.option_contract`       | Alpaca's option contracts, active and expired, as served                                                  | vendor prices      |
| `store.option_bar_1d_raw`     | Daily OPRA bars of each contract, raw                                                                     | vendor prices      |
| `store.option_bar_open30_raw` | Each session's first 30-minute OPRA bar of each contract (its VWAP is the options fill, N664)             | vendor prices      |
| `store.option_chain_mirror`   | Railway's recorded option chains (CBOE or Alpaca), mirrored nightly; tagged `tm-cloud`, origin kept       | vendor prices      |
| `store.intraday_day`          | Per instrument and New York day: intraday bars held (coverage reads this)                                 | derived            |
| `store.intraday_progress`     | The minute backfill's ledger: per series, instrument and month, the last day asked for                    | derived            |
| `store.option_progress`       | The options backfill's ledger: contracts per underlying, bars per underlying and expiry month             | derived            |
| `store.mirror_state`          | Where the chain mirror's next pull starts (the cloud's `nextUpdatedSince`)                                | neither            |
| `store.fetch_batch`           | One row per group of requests: vendor, feed, endpoint, request (no secrets), counts                       | neither            |
| `store.store_version`         | One row per run (backfill, update), monotonic, with its data-through date and commit                      | neither            |

Every row of every table above but `mirror_state`, `fetch_batch` and `store_version` carries the
source tag: `vendor`, `feed`, `fetched_at`, `batch_id`. Rows computed from vendor rows carry the vendor's tag, so the deletion
drill removes them with the vendor's rows. Instrument and membership rows carry `tm-cloud`.

**Adjusted daily bars are Alpaca's own (N823).** Back tests read `store.bar_1d_adj`, never raw
bars times factors. Adjusted 1-minute and 5-minute bars are computed from raw bars and the current
factor set: a bar before an ex-date is multiplied by the product of every later event's factors
(split ratio `old/new`; cash dividend `1 − cash / previous raw close`; spin-off `1 − ratio × child
close / previous close`), and volume is divided by the split multiplier only. The store serves the
result in Alpaca's own JSON shape to the app's own Alpaca history code (`createAlpacaHistory` from
`@tm/alpaca`, opening auctions on, as back tests run it). So the bar times, the auction open and
its adjustment, the warnings and the data version's digest come from the same code as on Railway.
A symbol the store does not hold, or whose first read was cut short (it has no `store.coverage`
row), is refused, never answered empty.

**Factors as Alpaca applied them (N838, N852).** The arithmetic above gives Alpaca's prices for most
events, not for all. Alpaca's list lacks some events and names others that it never applied. A stock
dividend's rate comes as 0.05 or as 1.05. A dividend or a spin-off is sometimes priced at another
close than the store's, and a spun-off company may have no close in the store at all. So every
recompute compares the factors with Alpaca's own adjusted daily bars (`served.ts`; no request):

- Between two ex-dates an adjusted price is raw × one constant, rounded, so each served price allows
  a small range for that constant. Where the store's constant lies in the ranges, the arithmetic
  stands and the row is `ok`.
- Where it does not, the factor is read from every bar before the event. A value that arithmetic can
  explain (another close in cents, one of two dividends, a plain split ratio) is taken when it lies
  in the range; else the simplest number in it. The row is `vendor_adjusted`.
- Where Alpaca's bars move on a day without an event, that day gets a row without an action. It
  gives way when the list names the event later.
- An event Alpaca never applied keeps its row with factor 1.
- A single day that fits nothing around it moves no factor. A correction is used only when it
  reproduces more of Alpaca's prices than the arithmetic did, and it stays as it is while the bars
  agree with it.
- Events after the last bar of a stock that stopped trading are judged by its bars too (N859):
  Alpaca leaves out some last dividends, and splits of a company that took the ticker over later.
  One it left out counts as 1.
- A former company's bars that Alpaca left out of a later company's split keep their own decimals
  (N870): the move read from the bars undoes the split, and nothing is rounded (STR before 2022).
- **The last ties (N865).** The arithmetic can be right to one part in ten million and still leave a
  price on the wrong side of a half cent. So where a stretch between two ex-dates has a figure left
  over, volumes included, the event after it takes the factor that gives them all (at most one part
  in ten thousand away), and the next older event takes the difference back where its own days need
  the old constant. A factor taken before stays while none does better. A dividend is divided out in
  binary floating point, as a split is. Measured on the whole store on 2026-12-25: 645 differing
  daily bars become 4, three of SNT on an exact half and CCEP's one.

An event without a price that no served bar tells anything about stays `unpriced`, its factor 1. The
update's log says how many of Alpaca's adjusted prices the factors reproduce.
`coverage --unpriced` lists the events with a factor read from the bars.

**Former tickers (N852).** Alpaca lists a split or dividend under the ticker of its day, but returns
a renamed company's bars whole under today's ticker, adjusted for all of them. When the list names a
rename that led to a stock's ticker, the store asks for the former ticker's whole history once, then
records it in `store.symbol_history`; a company renamed twice takes two rounds. Actions under a
former ticker count until the day before the rename. Where the store also holds the old ticker as a
stock of its own, the actions stay filed there and count for both.

**Rounding.** Alpaca's rounding of adjusted bars is not published. The store rounds adjusted
prices to 4 decimals (half-up) and volume to whole shares by default. `compare` measures which
rounding reproduces Alpaca's numbers exactly and `compare --apply` saves it. Until `compare` has
run against the real API, exact parity with Railway's adjusted bars is **unverified**. Raw bars
(`adjustment: none`) are byte-identical by construction. Adjusted **intraday** bars, which the
store computes, are rounded as Alpaca rounds its own (N843; `alpacaPrice` in `adjust.ts`): two
decimals from $10, three from $1, four below; a price no event changes keeps its own decimals.
Adjusted volume is whole shares with the fraction cut off, minute by minute for bars built from
1-minute bars (N852). A
split leaves many exact half cents, and Alpaca works them out in binary floating point (raw ÷ the
split, × 100, rounded, ÷ 100), so a few go down: 1208.55 / 10 is 120.85. Before several splits it
multiplies their ratios in floating point first and divides once, and it rounds a price even where
the splits cancel each other out (N859; GP, SQQQ, SDS, UVXY and SVXY, 2026-12-25). Measured on Alpaca's own
bars: SPY's 5-minute bars (12,336 changed prices, read 2026-12-24) and the daily bars of SNDK, NFLX
and GME before their splits (read 2026-12-25). `compare` prints how many bars the rule reproduces
("rounded as Alpaca does"), and its report lists the ones it doesn't. Railway changes nothing in
Alpaca's bars; from N836 to N843 it rounded adjusted 5-minute prices to the cent, which cut the
third decimal of prices under $10.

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
coverage. Each instrument takes about four requests (raw, split, split and dividend, auctions), so
the 2,220 instruments in scope on 2026-12-24 are about 9,000 requests: 9 minutes at the cap of
1,000 a minute, longer as run. It pauses in every outlook window of a trading day (N858) and
resumes by itself. It is safe to run again: rows are only rewritten when Alpaca's numbers changed.
`--symbols NVDA,KO --from 2024-01-02 --to 2024-12-31` limits it.

Then check it:

```sh
pnpm --filter @tm/market-store cli coverage
pnpm --filter @tm/market-store cli compare --apply
```

Three views of what is missing (N835), symbols, dates and counts only:

```sh
pnpm --filter @tm/market-store cli coverage --gaps            # each instrument's missing days
pnpm --filter @tm/market-store cli coverage --gaps --check    # asks Alpaca for those days again
pnpm --filter @tm/market-store cli coverage --unpriced        # events with no price for a factor, and those with Alpaca's own
```

`--check` says for each stretch whether Alpaca has the bar (the store missed it; the command then
ends with code 2) or has none either (a halt), and names days on which Alpaca lists an auction
print but no bar. It writes nothing. The same lists, with every dataset's dates and counts, go to
the app's page Admin › Market data store after each update and daily backfill; `coverage --send`
sends them by hand.

**Reused tickers (N837).** Alpaca answers by ticker, so a ticker that a second company took over
comes back as one series: APC is Anadarko to 2019 and another company from 2026.

```sh
pnpm --filter @tm/market-store cli tickers            # tickers that stopped trading and came back
pnpm --filter @tm/market-store cli tickers --check    # what Alpaca's records say about each
pnpm --filter @tm/market-store cli tickers --split    # splits those that are another company
```

- **Finding:** more than 20 sessions without a trade, with trades on both sides. Bars of no volume
  are not trades, so a gap under the bars Alpaca carries after a company's end is found too (SE).
- **Deciding:** a ticker is reused when Alpaca records the first company's end or its rename away
  at the gap, when Alpaca lists the ticker under two different names, or when it is one of the known
  cases (`KNOWN_GAPS`) and the ticker's present name is not the first company's. Anything else is
  printed as undecided and left whole; `KNOWN_GAPS` is where a decision about it goes. A company
  that was only halted (NBIS, formerly Yandex) stays one instrument. A case marked `settled` rests
  on public filings and needs no record at Alpaca. A company that cancelled its shares in bankruptcy
  and listed new ones is split too: Peabody's old shares ended at nothing (N853).
- **Splitting:** the first company gets an instrument of its own (`ticker_of` names the one that has
  the ticker now, `ticker_until` the last day the ticker counts as its own). Its bars, auctions,
  corporate actions and minute bars move there as they are, and both sides' factors and coverage are
  worked out again. Later reads of the ticker write each day to its own company. It can be run again.
  An event a company had under another ticker before it took this one over goes to the company that
  had the ticker on its day, and Alpaca's bars decide whether it applies (N874). Every stock's daily
  bars are checked before the split's version ends; the command names those that differ and exits
  with 2 (N875).
  Split only when no back test is running on the Studio, and move every checkout that reads the
  store to this version first: older code doesn't know a ticker can have two instruments.
- **Reading:** back tests ask by ticker and read the companies' days in a row, as Alpaca serves them
  to Railway, so a split changes no back test. The ML and research readers read one instrument: for
  an app id, the company that was the index member; if members' days fall to both, they refuse it.
- A ticker that changed hands without such a gap is listed from Alpaca's records, never split. The
  nightly update names new gaps nobody has settled in the log.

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
three times a night. Each update syncs the universe, copies the index histories (again on a later tick
when one is behind: FRED publishes NDX near midnight; `mirror-indices` does it by hand), reads new instruments' history, re-reads the
last week of bars (for late corrections) and the auctions, reads corporate actions from 30 days
back to 90 days ahead, recomputes every instrument's factors (a dated re-adjustment row for each
change) and refreshes coverage. The copies from Railway wait outside the outlook windows, page by
page, as the Alpaca requests do (N835).

**Two parts a night (N992, ADR 0255).** The update brings stock prices only: daily and minute bars, splits
and dividends, index histories and the price check. Its version is then finished, and Pattern Lab's copy
starts. In the same tick the options follow (`updateOptionsNightly`): new contracts, their daily and opening
bars, and Railway's recorded chains. They have a store version of their own (kind `backfill`, dataset
`night-options`; the copy waits while an `update` runs) and three tries of their own, 30 minutes apart. When
a part of them fails, that version is `failed` and only the options are tried again. The night is settled
when both parts are done or out of tries. `update` by hand runs both. Patterns › Setup shows the options as a
job of their own. While they run, a back test that needs a stock the store lacks waits, as it does during the
update.

Each writing command leaves its ending in the log (N835): `Command update ended: exit code 0, 68.4
min.` 0 is done, 1 failed, 3 is an update that finished while a part of it failed (the log names
it; the nightly job doesn't run again for it), and 128 + n was stopped by signal n. A start without an
end was killed outright. Logs go to
`~/Library/Application Support/Trading Magician Market Store/logs/`. `install.sh --remove`
removes it.

When no update from the night before has finished by 6:00 AM New York on a trading day, or it lacks the
last session's prices, the app tells the admin once (rule "Market store update not finished", N892), and
once more when it has finished. The app goes by the price check in the store's report, so an update that
finished but could not reach the app counts as not finished: `coverage --send` sends the report again.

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

## 1-minute, options daily and the chain mirror (N818, ADR 0223 P2)

### What is kept, and how it is read

- **1-minute bars** of every instrument in scope from 2016-01-04, Alpaca's first day (setting `minuteFrom`), exactly as
  Alpaca returns them with `adjustment=raw` on the SIP feed, extended hours included, in
  `store.bar_1m_raw` (partitioned by the bar's UTC month; partitions 2020–2027 are made by the
  migration, later ones as needed). Alpaca's time text is kept only when it is not the usual
  `2024-06-10T13:30:00Z` form. Adjusted 1-minute and 5-minute bars are computed like daily ones:
  raw × the current factors of the bar's New York day, rounded as Alpaca rounds where an event
  changes the price (N843).
- **1-minute bars for back tests** (N945, N946) are the stored minutes as they are, adjusted as
  above. A run on minutes the store does not hold fetches them first, like 5-minute and hourly runs.
- **5-minute bars for back tests** are built from the 1-minute bars as Alpaca builds its own:
  buckets on the clock (:00, :05 …), every minute that traded (extended hours too, nothing special
  on half days: the session filter is the app's), open of the first minute, high and low over all,
  close of the last, volume and trade count summed, VWAP weighted by volume. Alpaca computes its
  5-minute VWAP from trades, so it can differ in the last digits, and the app's data version is a
  digest that includes VWAP. **`compare-5m` decides**: it fetches Alpaca's raw 5Min bars for a
  sample and compares every field. If all match, the setting `fiveMinuteSource` stays `aggregate`;
  otherwise `compare-5m --apply` sets it to `stored`, and `backfill-minute --series 5m` stores
  Alpaca's own 5Min bars (`store.bar_5m_raw`), which back tests then read. Until `compare-5m` has
  run against the real API, exact parity of the Studio's 5-minute data versions with Railway's is
  **unverified** (the prices themselves are built exactly).
- **Hourly bars for back tests (N844)** are always built from the 1-minute bars the same way, on
  clock hours; none of Alpaca's own are stored. `compare-1h` measures them against Alpaca's field by
  field and changes no setting. The store serves them as 30-minute bars, as Alpaca does, and the
  app's Alpaca code joins them by clock hour, so the bar for 9:30 to 10:00 holds nothing traded
  before the open (N847).
- **15-, 30-minute, 4-hour and weekly bars for back tests (N955)** are built the same way: 15Min
  and 30Min bars from the minutes on the clock (:00, :15, :30 …), and the app's Alpaca code joins
  30-minute bars into 4-hour ones (9:30–13:00, 13:00 to the close) and daily bars into weekly ones
  (Monday to Friday, ending at the week's last close). Nothing new is stored or fetched.
- The store answers `/v2/stocks/bars` with `timeframe=1Min`, `5Min`, `15Min` and `30Min` in Alpaca's shape and paging
  (symbols in name order, each one's bars oldest first, `limit` per page, a page token while more
  may follow), so the app's own `createAlpacaHistory` reads 5-minute bars from it exactly as on
  Railway (it does not take 1-minute requests; the transport serves them to code that asks
  Alpaca's endpoint directly). A symbol-month of the asked range that was never filled (a
  stopped backfill, an instrument never asked) is **refused**, never answered empty.
- **Options**: the contracts of the app's options seed list (`OPTION_SEED_SYMBOLS`) and every S&P
  500 member since February 2024 (the universe's `sp500` periods and the app's current list),
  listed through Alpaca's contracts endpoint, expired and active, with expiries from 2024-02-01 to
  three years ahead; their **daily OPRA bars** from 2024-02-01 (the earliest Alpaca serves); and
  each session's **first 30-minute bar**, whose VWAP is the fill price of Railway's options back
  tests (N664). The store answers `/v2/options/contracts` and `/v1beta1/options/bars` (1Day; 30Min
  answers hold only each session's opening bar, which is all the app's `fetchOptionOpeningVwap`
  reads), so `createStoreOptionsHistory(sql)` (and `optionsHistory` from `bar-store.ts`) is the
  app's own `fetchOptionContracts`, `fetchOptionBars` and `fetchOptionOpeningVwap` over the store.
  Options back tests on the Studio read them there (N846), and all of them run on it since N867.
- **Railway's recorded option chains** (the evening CBOE or Alpaca chains Railway stores because
  they cannot be fetched again, `option_chain_snapshot` in the Research Store) are mirrored nightly
  through the core_mirror dataset `option_chains`: whole underlying-days, at most 50 and 20,000
  contract rows a page, `updatedSince` for changed pulls (which also resend the last 10 days, since
  the app's own IV fills carry no stamp), a full pull on the first night. Every 7 days the store
  counts instead (N991, ADR 0255): the dataset `option_chain_days` lists how many contracts Railway
  holds per underlying and day and when they were recorded, and only the days that differ are pulled.
  No pull takes away a day Railway no longer has, as Railway deletes raw chains after 90 days and the
  store's copy is then the only one. Rows
  carry the cloud's tag (`tm-cloud`, `core-mirror`) and keep the chain's own source, feed, file
  time, fetch time and data version; `origin_vendor` names the market-data vendor behind it
  (`alpaca` for OPRA and indicative chains, `cboe` for CBOE's), so the deletion drill removes
  Alpaca-sourced chains with Alpaca's rows.

### On the Mac Studio (after the daily backfill)

```sh
cd ~/tm-market-store && pnpm --filter @tm/market-store cli migrate      # adds the N818 tables
pnpm --filter @tm/market-store cli plan                                 # counts and times, no request
pnpm --filter @tm/market-store cli backfill-minute                      # 1-minute bars from 2016-01-04
pnpm --filter @tm/market-store cli compare-1h                           # built hourly bars against Alpaca's
pnpm --filter @tm/market-store cli compare-5m --apply                   # which 5-minute source matches Alpaca
pnpm --filter @tm/market-store cli backfill-minute --series 5m          # only if compare-5m chose `stored`
pnpm --filter @tm/market-store cli backfill-options                     # contracts and option bars from Feb 2024
pnpm --filter @tm/market-store cli mirror-chains                        # Railway's recorded chains (first: full)
```

- `plan` prints, from the store's own counts and stated assumptions (about 600 1-minute bars a
  symbol a day, 0.6 s a page, 185 bytes a stored 1-minute row as measured on Postgres 18), the
  requests, the time at the cap and as run, the rows, size and write time of each backfill and of
  the nightly increments. For scope (b) (about 1,300 symbols) it says roughly: **1-minute about
  138,000 requests** (2.3 h at the cap of 1,000 a minute; about 6 h as run with 4 units side by
  side), about 1.4 billion rows, **about 250 GB** and about 8 h of writes; Alpaca's 5Min bars about
  35,000 requests and 63 GB; options about 1,300 requests to list contracts and 25,000 each for
  daily and opening bars (an assumption of 2.5 million contracts until they are listed; `plan` uses
  the listed count after). Outlook windows pause everything and add to these times.
- `backfill-minute [--from D] [--to D] [--symbols A,B] [--series 1m|5m|both] [--concurrency n]`
  works by symbol-month (100 symbols a request, every page written as it comes) and records each
  finished symbol-month in `store.intraday_progress`; a stopped run is simply run again and asks
  only for what is not done. `--concurrency` (default the setting `backfillConcurrency`, 4) runs
  units side by side, all under the one cap and the outlook windows.
- Rows are written in parts of 2,000 and then in powers of two (N872). The driver keeps one prepared
  statement per number of rows on each connection, and with any number each one grew to 7 GB.
- `backfill-options [--underlyings A,B] [--to D] [--without-opening] [--concurrency n]` lists each
  underlying's contracts once (expired, then active) and fetches bars by underlying and expiry
  month, resumable the same way (`store.option_progress`). `--without-opening` leaves out the
  opening 30-minute bars (options back tests then could not fill as Railway does). A name Alpaca
  lists no options for, such as a former ticker (BK, now BNY), is left out and named at the end, and
  the others go on (N869); the nightly update does the same. A back test on such a name still says
  that the store does not hold its options.
- `mirror-chains [--full] [--check]` (`--check`: the weekly count, now) pulls through the companion's fetch queue with its pairing token (the
  owner is a platform admin; the request is admin-only).
- `update` (and so the nightly LaunchAgent) now also extends each N818 dataset **once its backfill
  has started**: 1-minute (and stored 5Min) bars from a week before the store's newest minute day,
  history for instruments new in scope, new option listings of every underlying, option bars from
  a week back for live contracts, and the chain mirror (the options and the chains in the night's second
  part, N992). The options of an underlying one back test
  had fetched, such as a sector ETF, are kept up with the others (N873). A failure of one of these is recorded in the
  version's detail and does not stop the others or fail the daily update. `status` shows how far
  each one is held.
- `drill` and `export` cover the new tables (exports copy the partitioned tables by query; restores
  make missing partitions first). A drill copy of a store holding 1-minute bars is as large as the
  store: check free space first (`plan` gives the size).

## Recorded option quotes (N927)

Alpaca serves no past option bid/ask: its option endpoints give bars and trades back to February 2024,
and quotes only as the latest. So the store records them while the market is open. Every 5 minutes from
the open through the close (79 slots on a full day, 43 on a half day), `record-quotes` asks Alpaca's
option snapshots endpoint (OPRA) for each underlying in `optionQuotes.underlyings` (default SPY, QQQ,
IWM, XLF, XLE, ANT): every contract with a strike within `strikeBandPct` (default 10%) of the underlying's
last SIP trade and an expiry from today to `maxDays` (default 60) days ahead. Each contract keeps its
best bid and offer (prices, sizes, exchanges, time), its last trade, implied volatility and greeks.

Each slot is one file, `<dir>/<New York date>/<HHMM>.json.gz` (default dir
`~/tm-market-store-data/option-quotes`), written atomically; a slot whose file is there is not taken
again. The recorder never starts or signs in to the store's Postgres and takes no run lock, so it does not
hold up the nightly update, back tests or the outlook. It has its own cap (`optionQuotes.requestsPerMinute`,
default 200) inside the store's budget. It records through the pre-close window too (the owner's choice,
Dec 28 2026); with `skipOutlookWindows: true` a slot inside an outlook window is skipped, not held.
Both option folders are kept out of Time Machine and are Alpaca's data for the deletion drill: `drill
--vendor alpaca` lists them and a live deletion empties them.

Install on the Studio from the checkout it runs from:

    TM_AGENT=option-quotes apps/market-store/launchd/install.sh            (loads it)
    TM_AGENT=option-quotes apps/market-store/launchd/install.sh --remove   (the way back)

`record-quotes --force` takes the current slot by hand, also inside a window; `--trial` takes one
snapshot at any time into `<dir>/trial/`. A failing underlying is
written into the slot's file with its error and the others go on (exit 2).

**1-minute option bars to files (N927).** Alpaca's 1-minute OPRA bars start on 2024-01-18.
`download-option-minutes --underlyings SPY,QQQ` lists each underlying's contracts (expired and active)
and its raw daily closes, keeps the contracts whose strike was within `--band` percent (default 10) of a
day's close within `--days` (default 60) of their expiry, and writes their 1-minute bars, 100 contracts of
one expiry a file, to `<dir>/<underlying>/<expiry>/<n>.json.gz` (default dir
`~/tm-market-store-data/option-minutes`). No database is touched; the files are loaded into the store
later. A batch whose file is there is not asked again, so a stopped run resumes. It keeps to
`optionQuotes.requestsPerMinute` (200), waits out the outlook windows and stops by itself at 21:30 New
York (`--until`), before the nightly update. `--rpm` sets its pace, up to the store's cap.

**Into the store (N927, migration 7).** `load-option-files` loads both folders as the store's only
writer (the run lock), one store version of kind `backfill` (`dataset: option-files`): the minute files
into `store.option_bar_1m_raw` (by month of the bar), the quote files into `store.option_quote_raw` (one
row per contract and slot: bid, ask, sizes, exchanges, the quote's time, last trade, IV, greeks and the
underlying's price; contracts with neither a quote nor a trade are left out). Each file is one batch,
its rows carry the file's fetch time, and it goes in through COPY in one transaction with its line in
`store.option_file_load`, so a load stopped half way leaves nothing of that file and the next run goes on.
A contract the store has not listed is added from its OCC symbol. Trial snapshots are not loaded. It
stops by itself at 21:30 New York (`--until`); `--kind minutes|quotes` loads one folder.

## Checking the adjusted prices (N849)

Alpaca's rounding rule (N843) was measured, not published, so it is checked against Alpaca, bar by
bar. Since N884 (ADR 0225, the owner's decision of 2026-12-26) the check passes on **T1's
tolerance**, not on an exact match: a price within the larger of $0.01 and 0.1%, a volume within 1%,
at most two days a year held by one side only; the whole check passes with at least 99.99% of the bars
the same and no stock with more than five that are not (the second line stops a fault like LLL's,
2,354 bars of one stock at 1/15 of the price, 0.03% of all bars). The numbers are in
`packages/domain/src/tolerances/tolerances.json` (see `docs/tolerances.md`); each report prints the
rule it used and whether the comparison was exact.

```bash
pnpm --filter @tm/market-store cli compare --wide            # both checks below
pnpm --filter @tm/market-store cli compare --wide --offline  # the daily one only, no request
```

- **Daily bars, every stock:** the store's raw bars, factors and rounding against the adjusted daily
  bars Alpaca served and the store keeps.
- **5-minute bars, at least 60 stocks:** the bars a back test on the Studio reads against Alpaca's own
  adjusted 5-minute bars, asked now. The stocks are every one with a split in the last two years (the
  three sessions before it and the two from it), 15 under $1 and 20 from $1 to $10 as far as the store holds
  them, and others. It needs the 1-minute bars, and holds the writer lock while it asks.

It prints the counts per price range and writes every differing figure to
`compare-wide-<time>.csv` in the log folder (the daily list ends at 500,000 figures).
`compare-wide-<time>-stocks.csv` names every stock that differs, however long that list is: how many
of its bars, the largest price difference in percent and when. A missing factor shows there as
percents, a rounding difference as hundredths of one (N855). Exit code 0 means the check passes on
T1 (`PASSES on T1 …`, with `exact: yes|no`), 2 means it stops or a sampled stock the store does not
hold. It changes nothing in the store. The full check after `update`, `factors`, `sources --apply`
and `tickers --split` (exit 2) and the nightly alert follow the same rule: a check that passes raises
nothing; the nightly report counts the bars within tolerance and the bars beyond it that the rule
allows, and notes drift when tonight's count is more than twice the average of the seven nights
before (a note, not a stop). Index members (`compare --index-days`, the nightly member check):
prices and volume on T1; a membership's missing days, days only the store has and days its company
counts twice pass while at most two a year are; another company's prices still stop.

`compare --wide --refit` runs the daily part with every factor worked out anew by the version that
runs it, in memory. So a change to the factors is measured on every stock before it is installed. It
writes nothing to the store and asks Alpaca nothing.

**Known differences raise no alert (N865).** Two kinds are counted apart, in the file (`known`), in the
nightly log and on Admin › Market data store: a **tie**, where the price before rounding lies on a half
(within 0.05 of a unit) and Alpaca shows the other neighbour, and a bar of Alpaca's that was looked
into and **accepted** by name in `compare-wide.ts` (CCEP on 2017-04-06, where Alpaca counts one
dividend twice). No factor changes either, so an alert for them would never end. Everything else
still opens the alert until it matches.

**Why a figure differs (N861).** Two commands show what the store works a daily figure out from. Both
only read the store.

```bash
pnpm --filter @tm/market-store cli compare --explain                       # every differing daily figure
pnpm --filter @tm/market-store cli compare --explain --symbols CCEP --from 2017-04-03 --to 2017-04-11
```

- **Without days** (no request) `compare-explain-<time>.csv` lists each differing figure with the raw
  figure, the factor, the result before rounding, its distance from the nearest value that rounds to
  Alpaca's (in units of the last digit, and as a part of the factor), and what Alpaca's own bars between
  the same two events say about the factor: how many prices the store's factor gives, how many the best
  one gives, and the range where that best holds. A price is called a tie when the factor that gives
  Alpaca's price lies in that range; every other one is printed.
- **With days** (at most 31 days and 5 symbols; three requests a symbol) it shows those bars raw and
  adjusted: as kept, as worked out, and as Alpaca has them now, with the events listed around them and
  the factor used for each. With `--ticker-on 2017-08-31` it also shows the raw bars of the company
  that had the ticker on that day, and with `--ticker-on -` the ticker's own bars without its renames
  (N877, one more request a symbol). Alpaca joins a company's days under all its tickers, so DD before
  2017-09-01 is Dow Chemical there, not DuPont.

**Is a member's bar that member's? (N877, N879)** A check that asks Alpaca by ticker cannot see a
ticker that changed hands, because it gets the same answer the store got. So the nightly update runs the
completeness test below (`compare --index-days`), which asks as of days inside each stay, for the app's
member lists: about 1,900 requests in two minutes. A stay without its company's own bars, or a company
counted twice, is pushed to the app, raises the price check's alert and is named on the Market data store
page. Days in `EXPLAINED_DAYS`, and days for which Alpaca has no bar either, are listed there and raise
no alert. `compare --companies --export DIR` writes the own bars of the former members the first run
found (`FORMER_MEMBERS`), daily and by the minute, to files for trials on copies; it stores nothing.

**A former member's adjusted prices (N879).** Asked as of a day, Alpaca gives the right raw bars but
adjusts them for the later owner of the ticker as well: Paramount Global's come back a thousand times
too high. `ownAdjustment` sets the last day to 1 and keeps the moves before it, which are the company's
own splits and dividends.

**Every company under its own symbol (N880).** `PRICE_SOURCES` (`packages/domain/src/market/price-sources.ts`)
lists the companies whose prices are not simply what a ticker gives today: those whose ticker is another
company's now, kept under the ticker and their last year (`DD.2017` is E. I. du Pont), and those Alpaca
keeps in parts under two tickers (Coterra: COG to 2021-10-01, then CTRA). `sourcedData` in `@tm/alpaca`
answers a request for such a symbol from the right tickers, each as of its own day, and works out the
adjusted prices from the raw ones. What a share received at a join (`worth`: a payment, a spun-off
company) lowers the prices before it in the split-and-dividend series alone; a reverse split at a join
(`shares`: Alcoa, one for three on 2016-10-06) moves prices and share counts. The app's Alpaca client and the store both ask through it, so Railway
and the Studio get the same bars. No other request changes.

```bash
pnpm --filter @tm/market-store cli sources                     # the bars around every join; look before adding one
pnpm --filter @tm/market-store cli sources --apply             # the store reads those companies' own days
pnpm --filter @tm/market-store cli compare --index-days        # the completeness test below
pnpm --filter @tm/market-store cli compare --minute-days --from 2016-01-04 --to 2019-12-31  # minutes against daily bars
pnpm --filter @tm/market-store cli compare --jumps              # one-day jumps no holder had
pnpm --filter @tm/market-store cli compare --interval 5m --symbols HWM --from 2016-09-19 --to 2016-09-21  # the bars a back test reads
```

To try it on a copy of the store, set `TM_MARKET_STORE_TRIAL=1` beside the copy's
`TM_MARKET_STORE_HOME`: a trial sends the app nothing, so its page keeps showing the real store.

`sources --apply` deletes nothing. Days a symbol held by ticker before a join move to an instrument
outside the scope (`CTRA.2021` keeps Contura Energy's), then daily bars, auctions, actions and minute
bars are read again, and every stock is checked at the end. It exits 2 when a stock differs. Run again,
it moves nothing.

**Do the minutes belong to the same share as the daily bars? (N897)** `compare --minute-days` sets each
stock-day's regular-hours 1-minute bars beside the store's own daily bar, raw against raw, and asks
nobody. The two are not the same measurement (a daily bar leaves out trades a minute bar counts, and
its open and close are the auctions'), so read a period beside one already in use. A wrong company or a
wrong scale shows as days more than 5% apart, a hole as days on one side only; `--symbols` gives a line
for each stock named, and the whole list is a file in the log folder.

**Does the adjusted history have jumps no holder had? (N903)** Back tests read Alpaca's adjusted bars as
served, on both runners. `compare --jumps` lists each move of 25% or more from a close to the next open
that the adjusting made or widened (Alcoa's October 2016 is served at three times the price, so AA falls
by 75% on 2016-11-01), and each on the day of a split, spin-off or merger the adjusting passes over.
Moves of 60% up or 37.5% down with neither are counted and go in the file: a stock can really halve
overnight. It asks nobody and changes nothing.

**Those days, corrected (N905).** RTX (2020-04-03), TGNA (2017-06-01), WRK (2016-05-16) and EQT
(2018-11-13) are in `PRICE_SOURCES` because Alpaca takes the shares they gave for a split, and AIV
(2020-11-03) because it takes one dividend off twice. Each is joined to itself on that day: its earlier
days are asked for as of the day before, which leaves the false factor out, and `part` (or `worth`)
lowers them by what the shares given, or the dividend, stood for in the last price. The other 18 stocks
of the first run of `--jumps` follow in the list, each with its cause.

**Days the feed passes over (N910).** `--jumps` counts a move with no event but cannot say whether it was
real. So each spin-off, stock dividend and exchange of shares since 2016, those the feed lists and the
known ones it does not, was set beside what a holder made: the value of all parts by the raw closes of
the first day over the close before. Where the adjusted close-to-close move was off by more than one
point, the stock is in `PRICE_SOURCES` with the same `part`, `shares` or `worth` as above (JCI, MRK, PFE,
IBM, PNR, YUM, XRX, WDC and FOXA among them; CBSH's yearly 5% in shares was left out each time). A ticker
another company had before starts on its new owner's `first` day (LB for LandBridge, DV for
DoubleVerify). A day whose raw prices are wrong stays as the feed has it: JWN on 2018-03-26 mixes two
securities' trades.

**Can the feed's own prices be true? (N923)** The checks above ask whether the store holds what Alpaca
serves. `compare --false-prices` asks whether that can be right, from the store alone: a daily close more
than 1% off both the listing exchange's own closing print and the last regular minute while those agree
(a stock that moved to another exchange in the month can show here for days), a high or low 5% beyond
every minute and closing print of the day, a dividend listed twice and taken off twice, and the first two kinds of
`--jumps`. The nightly update does it for its last 14 days; the log and Admin › Market data store name
what it finds. Nothing is corrected by itself: a close, high or low goes into `STRAY_PRINTS` (N921) with
how many times off it is, a dividend into `DOUBLED_DIVIDENDS` (N922) with the payment as a part of the
close before. After a deploy of the app and an update of the store's code,
`backfill-daily --symbols` reads the stocks named again.

**Which day are dividends and splits counted to? (N926)** Alpaca takes a dividend or split off its adjusted
bars once the date in UTC reaches the ex-date, which is 7 pm New York on the evening before (8 pm in summer).
The store counts to the same date (`feedDay`): the nightly update of 10 pm already has the next day's
ex-dates, and its price check agrees with Alpaca's bars. Trading days, tickers and option expiries stay on
New York's date. An ex-date that has come since the last update waits for the next one, minutes included, so
a stock's daily and minute bars always stand on one basis. Should the two dates ever differ again,
the level that the newest bars are under without an event is set apart before older factors are judged
(`readMoves`): on 2026-12-27 it was not, and SKYD's, GE's and CSR's corrections of earlier years were lost
for one night.

**When is the owner told? (N929)** The alert follows T1's pass rule: a check that passes (99.99% of bars the
same, no stock with more than five that are not) sends 0 bars, whatever single bars it logs. When it does not
pass, the notification says why where that is known: "Alpaca re-adjusted 12 stocks for a dividend on
2026-12-28; the store follows with its next update". A stock counts as re-adjusted only when its whole
history is off by the very factor of an event the store holds and has not counted yet, and nothing else of it
is off; every other stock is named under "Cause not known yet". So a routine dividend never covers a lost
correction, as SKYD, GE and CSR had on 2026-12-27. `backfill-daily` checks the daily bars again at its end
and sends the result (`recheckedAt`), also with `--symbols`, so a repair closes the alert at once; `checkedAt` stays the night's,
because the app takes it as the sign that the nightly update finished (N892).

**Is every index member-day complete? (N880)** `compare --index-days` counts, for the S&P 500 and the
Nasdaq-100 on every trading day since 2016-01-04: member-days without a bar, member-days whose bar is not
Alpaca's as of a day inside the stay, and companies in an index twice on one day. Alpaca is asked as of
the first and the last day of each stay; a day on which the two name different companies is a case too. It
does not start from a list of known faults. `--by code` takes the members' companies from this checkout,
`--by app` (the default) from the app's list as the store has it. Each remaining case needs its cause in
`EXPLAINED_DAYS`; the command exits 2 while one is open. Where the list gives a member a ticker it did
not trade under then, `TICKERS_THEN` names the one of the time (Dr Pepper Snapple is KDP in the list and
was DPS), so Alpaca can be asked for it.

**Which member list the app gives (N882).** The store asks the app for `membership?list=corrected`. Without
a name the app answers with the list from before N880, which the Local Companion's Pattern Lab and index
outlook keep. Their bars have carried the corrections since 2026-12-30 (N953).

**A move only the oldest days are under (N880).** Factors are read off Alpaca's adjusted bars. A stock
with no listed event whose first weeks alone are under a move (Under Armour's class C shares, 66 of
2,700 days) agreed in more than 97% of its prices, so the move was passed over. Three days on end that
agree in no price now start a search from there.

**Before new factors are stored (N875).** Back tests use a stored factor at once. So each time factors
are worked out again (a ticker split, a backfill, the nightly update, a fetch for a back test), every
stock whose factors would change is first checked on all its daily bars, without a request. If more
bars would differ from Alpaca's than do with the factors it has, it keeps those, for every owner of its
ticker. The log names it ("keeps its former factors"), the nightly update exits 3 and the other two
commands exit 2. It is tried again every night, so it needs a look at the code or at Alpaca's bars
(`compare --explain`).

**Every night** the update runs the daily check on every stock and the 5-minute check on a sample that
moves: 20 stocks, plus every stock that split in the last 7 days and every 5-minute window that
differed the night before. The counts go to Admin › Market data store. While any bar differs, the rule "Market
store prices differ from Alpaca" keeps one alert open for the admin and names the stocks; it closes
when all of them match. A check that could not be made is said in the log and on the page, and the
update then exits 3.

## A download that is running (N850)

`backfill-minute` tells the app when it starts, every 15 minutes, and when it ends. Admin › Market
data store then shows what is downloading and how much is done. After 45 minutes without a word the
page says it may have stopped.

## For other Studio programs

`@tm/market-store` exports `createStoreHistory(sql, { rounding, now, openingAuctions })`, a
`HistoricalDataProvider` with the worker's back-test provider's behaviour and no vendor behind it.
Its options pick `fiveMinute: 'aggregate' | 'stored'` (N818). `createStoreOptionsHistory(sql)`
is the options history (contracts, daily bars, opening VWAP) over the store, and `bar-store.ts`'s
`openBarStore()` also returns it as `optionsHistory` (not read by the companion yet).
It also exports `dailyBars(sql, symbols, from, to, adjustment, options)` and
`currentStoreVersion(sql)` (the version and data-through date a run records beside `ran_on`).
To connect, `resolveInstance(await readStoreSettings(storeHome()))` gives the instance,
`startInstance(instance, defaultDeps(companionHome()))` starts it if needed and
`instanceServer(…)` gives the address with the Keychain's password.
`NonBarMirror` (the mirror of Core's non-bar inputs) is an interface only; it is built by another
change.

## Back tests on the Mac Studio (N817)

The companion reads back-test bars only from this store. Point it at the store's adapter once, from the companion's checkout:

```sh
tm-companion backtest-store ~/tm-market-store/apps/market-store/src/bar-store.ts
```

(The path must be absolute; `~` is expanded by the shell.) With no store module set, or a store with no finished version, the companion claims no back test and runs wait. Whether back tests run on Railway or the Studio is the owner's choice in Settings › Local research storage.

**Several back tests run side by side (N868).** The companion fills as many slots as the computer
carries, each back test in a process of its own, and claims the next waiting one as soon as one ends.
On the Mac Studio (18 cores, 64 GB) that is 6. `tm-companion backtest-slots` shows the number;
`backtest-slots <1 to 12>` sets it and `backtest-slots auto` works it out again (restart
`tm-companion run` to apply). The number is a third of the cores or one for each 10 GB of memory,
whichever is fewer, and at most 6. Every run reads the store as it stood in one version, so runs
beside it change nothing in its result. All of them stop and go back to the queue when an outlook
window opens. Fetches into the store still take turns, under the one request cap.

**What the store lacks is fetched before the run (N834).** The runner gives the store every series
the run will read. For what it lacks, the store opens a version of its own (`detail.dataset` =
`on-demand`), fetches it once within the request cap and outside the outlook windows, and the run
then starts and reads only the store. It fetches the whole daily history of an instrument, the
minute bars of the run's months, or the index histories; a symbol it does not know first has the
app's list read again. It waits up to a minute for an update or backfill that is writing (10 minutes
before N851), and up to 15 minutes when the writer is another back test's own fetch (N868). If something can't be had, the run does not start, and its message says what and why.
Minute bars fetched for one run do not start the nightly minute update; only `backfill-minute` does.

**A ticker's earlier share (N902).** When a new share takes over a ticker (a merger, a reverse split,
another company), Alpaca answers a request that reaches the new share's first day with that share alone,
and one that ends before it with the earlier share. The store asks for daily bars in one long range and
for minutes month by month, so for about 20 stocks (RAD, TNDM, AA, IR, S ...) it holds minutes of the
earlier share without daily bars. A back test gets what Railway gets: a window that reaches the present
share's first daily bar starts there, minutes included; a run that ends before it goes to Railway, and
its page says why.

**A busy store sends the run to Railway (N851).** When that wait ends with the other writer still at
work, the run does not fail: the app marks it `railway_only`, drops any pin to the Studio, and
Railway runs it. Its page shows "Ran on: Railway staging worker" and a note saying why. The app does
this on the Studio's own sentence, so it needs no install there. A run whose data the store holds is
not affected: it runs on the Studio during a download. The nightly update records how far it read each
stock only as it ends (N873), so a run it does not concern is not affected by it either.

**Days after the last update are read first (N836).** A run may end after the last day the store
read. Its bars would then stop early, and the run would complete as if the later days had not
happened. So the store first reads the missing days for that run's stocks, and copies an index
history that ends too early again, or the run does not start and says why. What counts is the day an
instrument was read through, not its last bar: a delisted stock has no more to come. If the new copy
of an index ends as early as the old one, the run goes on and says where the index ends. The run's
data-through day is the day its own stocks were read through. What was read for a run, with the days,
is recorded on it (`store_fetched`) and shown beside where it ran; a failure names the missing days.

**What goes to Railway while the setting is the Mac Studio (N836).** Since the 1-minute bars are filled
from Alpaca's first day, 2016-01-04 (N893), nothing goes there when it is queued: every run waits for the
Studio, with no fallback. A warm-up that reaches back before that day reads nothing on either runner. The
one exception is a run whose data the store lacks while another program writes to it (N851). A run the
store could not serve would be marked `railway_only` when it is queued, and only Railway claims it: setting
`STUDIO_MINUTES_FROM` (`packages/db/src/backtest-studio.ts`) back to `2020-01-02` sends the runs that read
earlier minutes there again. 5-minute runs joined it on 2026-12-26 (N862),
hourly ones (N864) and those with option legs (N867) after them, each once its pairs matched
Railway's. An options run reads contracts, their daily bars and the first 30 minutes' prices from the
store, which first fetches what it lacks of the underlyings the run trades (N846).

**The engine commit is read at each claim (N836)**, from the checkout the child process runs, so a
store checkout moved without a companion restart is named correctly.

## Looking at the companion's store (N831)

Use these commands to look at what the running companion holds. Do not write a script that signs in to the store: that reads the companion's settings file and its password.

```sh
tm-companion store-read arrivals [--from DAY]                    # when each outlook input was first held
tm-companion store-read snapshots [--from DAY] [--to DAY]        # each snapshot, its numbers, what was left out, or why it was missed
tm-companion store-read outcomes [--from DAY] [--to DAY]         # what each session did and how its numbers scored
tm-companion store-read series [--series vix,spx] [--from DAY]   # stored index closes, their source and times
tm-companion store-read counts [--schema lab] [--exact]          # rows per table; a large table shows an estimate without --exact
```

Days are `YYYY-MM-DD` and times are New York. Without `--from`, a read covers the last two weeks (`arrivals`: since Dec 21 2026). `--json` prints the rows as JSON, except for `arrivals`. The database refuses writes on this connection. If the companion is not running, the command says so and starts nothing.

## ML and research readers on the store (N819)

The ML and research code on the Studio (`apps/ml-trainer`, run by the companion from its own
checkout) can read its daily bars from this store instead of the companion's `lab.bar`, through
`lab.bars` (`apps/ml-trainer/lab/bars`). **Nothing is switched by default**: with no settings file
every reader keeps reading `lab.bar` exactly as before.

- **Same shape, same numbers.** Bars come back as `lab.bar` rows (adjusted open, high, low,
  close, volume; raw close and raw volume), keyed by the lab's instrument ids: the app's id where
  the store has it, else the symbol the lab priced it under (former members and context tickers
  have local ids in the lab). A stock's zero-volume day is no bar, as in `lab.ts`; an instrument
  `lab.bar_state` keeps split-only stays split-only. Adjusted prices are Alpaca's own adjusted
  bars as the store holds them (N866; `store.bar_1d_adj`), with what the companion does to them:
  spin-offs scaled out (`lab-spinoff.ts`), a former member cut 100 days after it left, a ticker's
  earlier company dropped, a member priced under several tickers joined (`lab-former.ts`). A day
  held raw without its adjusted bar is refused. Intraday bars are still raw bars times factors (a
  port of `factors.ts`/`adjust.ts` at 40 digits, half-up, then the store's `priceDecimals`), checked
  against golden cases that `src/ml-fixtures.test.ts` holds equal to the store's own code. The
  universe holds the few former tickers only Pattern Lab reads (BHI, CBS, CDAY, COG, LB, PSKY, TSO,
  XLC, XLRE). A symbol the store lacks is refused, never answered empty. Intraday bars are
  read once the store holds them (migration 2, N818), sealed by their New York day.
- **The 2025 seals are in the readers** (ADR 0223 decision 8). Every read names its purpose, and
  the window is cut before the query runs:

  | Purpose                   | Reads                                                                                 |
  | ------------------------- | ------------------------------------------------------------------------------------- |
  | train, validate, research | days before 2025-01-02 only; a study's own earlier seal wins (e.g. 2020-01-01)        |
  | evaluate                  | the same, and the holdout only for a series whose holdout was opened (`holdout.json`) |
  | live (the outlook runs)   | every day, only while `outlook_bar_source` is `market_store`                          |

  A range that reaches the seal is refused (`SealedError`), or ends on 2024-12-31 when the caller
  asks for that (as the v2 simulators already cut it). The holdout is opened once per series
  (`open_holdout` refuses a second opening, as `lab.model`'s `holdout.json` does).

- **What moves with the switch.** `bar_source: market_store` moves the research readers: the
  model v2 and meta-label simulators (`lab.model_v2.load_bars_for`, which `lab.meta` and
  `lab.meta_model` use). `outlook_bar_source: market_store` alone moves the outlook runs (09:10,
  the 12:50 or 15:50 pre-close run, 16:31, 21:30) and the research on their lake
  (`lab.outlook.outlook_bars`, `lab.outlook_features.context_closes`). These stay on `lab.bar`
  whatever the file says: the companion and its lab jobs (features, ranks, labels, the
  discovery engine's labels and lockbox), the volume-profile study (its code is frozen under its
  first-test record; any change is a new trial), the label-gap and listing checks.

### Before switching: the parity check (on the Studio)

With the store running, from the companion's checkout:

```sh
tm-companion lab-bars status
tm-companion lab-bars compare --symbols SPY,QQQ,AAPL,KO,NVDA,GE,MMM --out ~/tm-lab-bars-compare-sample.json
tm-companion lab-bars compare --out ~/tm-lab-bars-compare-all.json
```

`compare` changes nothing in either database. It compares every figure of every day, counts per
figure the days beyond T1's tolerance (N884) apart from those within it, and
per instrument says **identical**, **prices identical, volume differs**, **explained by
re-adjustments** (at the store's ex-dates the factor `lab.bar` implies is **not applied in lab.bar**
or **differs**), **unexplained differences** or **not in the store**, with the days only one side
holds. The first lines count the verdicts and the days that differ per figure. It prints no prices;
the JSON file holds days, counts and factors.

### Switching (the owner's go, after the parity check)

```sh
tm-companion lab-bars switch store   # research readers only
tm-companion lab-bars switch lab     # back to lab.bar
tm-companion lab-bars switch store --outlook   # the index outlook's 09:10 run only (N894)
tm-companion lab-bars switch lab --outlook     # back to lab.bar
```

The outlook's switch compares every member of either index and the context tickers, with the same
rules and exceptions. `--accept-days SYMBOL:N` (may be repeated) accepts one instrument by name, or by
its id where it has no name, with at most N days that differ or that one side lacks. After it, a 09:10
run whose night update is not finished reads `lab.bar`, records why and alerts the admin (reading 69
of the outlook spec).

`switch store` first compares every instrument the research readers ask for (the stocks with ML
feature rows as index members). Since N884 it switches when the comparison passes on T1: opens and
closes (the two figures those readers use) within the larger of $0.01 and 0.1%, days held by one side
only at most two a year, 99.99% of the days the same and no instrument with more than five that are
not; otherwise it says "Not switched", names what differs beyond tolerance and changes nothing. New
exceptions of the kinds below should no longer be needed; those given stay. Each exception is the
owner's word, for at most so many stocks, which are listed; one that would cover more covers none:

- `--accept-opens 2021-10-25:41` (given 2026-12-25): opens may differ on that day alone. Alpaca
  corrected them after Pattern Lab's download.
- `--accept-after-membership N`: days only `lab.bar` has, every one more than 100 days after the
  stock's last index membership. There the ticker belongs to a later company, which `lab.bar` goes
  on reading and the store keeps apart. No research trade reaches them.
- `--accept-scaled N`: every open and close differs by one and the same ratio, so returns are equal.

The setting is `lab-bars.json` in the companion's folder
(`~/Library/Application Support/Trading Magician Companion/lab-bars.json`). The command never
touches the outlook runs' own setting (`outlook_bar_source`), which stays `lab` until their own
parity check is accepted.

Without the file every reader is on `lab.bar`. The store's address comes from its own settings (port) and
its Keychain password `tm-market-store-postgres`, read with `security` and never printed;
`TM_MARKET_STORE_DSN` overrides both. The store must be running when a switched reader runs (the
nightly LaunchAgent stops an instance it started itself), so start it, or keep the outlook on
`lab.bar`. A reader that cannot reach the store fails; it never falls back to `lab.bar`.

### Pattern Lab's own bars (N896, ADR 0227)

```sh
tm-companion lab-bars copy on --accept A,B   # copied after each finished night update
tm-companion lab-bars copy off               # back: the kept values are restored at the next lab pass
tm-companion lab-bars copy status
```

`copy on` has the companion replace what differs in `lab.bar` by the store's daily bars, at the
first lab pass after each finished night update (a pass every 10 minutes, the store asked at most
every half hour, never near an outlook run). Features, ranks, ML rows and labels then follow. The
setting is `lab-copy.json` in the companion's folder; without it the copy is off, and no restart is
needed for a change.

- **Kept:** every replaced bar with its cause (`lab.bar_prior`), feature row (`lab.feature_prior`), ML
  row and label. One line per copy in `lab.bar_copy`: bars compared, changed by cause, stocks held back.
- **Causes:** `company` (days the Lab lacked, or another price as traded), `readjustment` (the same
  trades adjusted again), `volume`, `other` (another price correction), `new` (a day since).
- **Held back:** a stock with more than five days beyond T1, other than by a re-adjustment, unless
  `--accept` names it. When the other stocks' days together pass T1 (0.01% of all bars), nothing is
  copied, and the message names the days with the most. `--accept` also takes a day, such as
  2021-10-25, on which the vendor corrected many stocks. The status check `bars_from_store` lists both.
- **Still downloaded by the companion:** the day's bars after the close, the 20:15 second read, the
  whole history after a dividend, and first downloads.
- **No longer downloaded (N937):** a history that ended more than ten days before the last copied day,
  such as a former member's. Only the store has its corrected prices, and the feed adds no day to it.

**The member list (N904, ADR 0229).** With the copy on, Pattern Lab can read the corrected index list:

```sh
tm-companion lab-bars members status      # which list, and what the two differ in
tm-companion lab-bars members corrected   # every day is ranked again at the next lab pass
tm-companion lab-bars members held        # back
```

Only discovery runs, ranks and Pattern Lab's checks read it (`lab.pattern_membership`); the outlook stays
on `lab.membership`. A company only the corrected list names has all its bars from the store.

The check afterwards, on two copies of the companion's database (before and after), on the line of
`docs/tolerances.md`; it reads only:

```sh
python -m lab.compare_bars --old DSN --new DSN --run-id RUN --new-run-id COPY --search --out result.json
```

## Intraday options back tests (N928)

Yong chose on 2026-12-28: an options process back test on the Studio runs **intraday** when the store has 1-minute option bars for the run (from 2024-01-18; migration 7 loaded), and daily otherwise. A run can ask for daily with the input `optionsTiming: 'daily'`.

- Each scheduled decision is made at the schedule's own time, as a paper run's Entry check time (the first 30-minute bar: 10:00 New York), on the underlying's 5-minute price then. Contracts are chosen and sized on the previous close (no look-ahead). Its orders fill at each contract's next 1-minute trade within 30 minutes, at its volume-weighted price plus or minus the options slippage; a sold set only when every leg trades. Nothing within 30 minutes: the order lapses and the block decides again at its next scheduled time. A run's first day, or a day without the underlying's 5-minute bars, decides after the close as on a daily run (counted in the warnings).
- Every 5 minutes from 09:35 to 15:55, each held block's exits (profit target, stop, days before expiry) read each contract's last finished 1-minute trade price. A fired exit closes at the next 1-minute trade within 30 minutes; a set only when every leg trades in that window. No trade: checked again at the next check, and at the close as on a daily run (filled at the next morning's first-30-minute VWAP).
- Delta exits, the pin check and rolls stay on the daily timing.
- A contract with no 1-minute bars (outside the downloaded band or names) keeps daily checks; the run's warnings count them.
- Recorded quotes (from 2026-12-28) are not used for fills yet.

## Nightly option load (N940)

Yong said yes on 2026-12-29 to loading both option feeds every night. The LaunchAgent `com.tradingmagician.option-nightly` (`TM_AGENT=option-nightly launchd/install.sh`; `--remove` takes it away) runs `nightly-options` at 17:15 on weekdays:

1. New 1-minute option bars: the sessions after the last day held (the full download's `plan.json`, then `option-minutes/updates/last.json`) through the last session closed an hour before, for the full download's underlyings and scope (strikes within 10%, expiries within 60 days), into `option-minutes/updates/<from>_<to>/`. Requests go through the options cap (200 a minute) and the outlook windows' guard. A run stopped at 20:45 is finished by the next one in the same folder (`updates/pending.json`) before any newer day, so no two folders hold the same bars; the last day is recorded only once every batch is there.
2. `load-option-files --kind both` for what is not yet loaded: those files and the day's recorded quote files, one store version under the run lock, stopping by 20:45.

It runs only from 16:51 to 20:45 New York the same day: a start outside that (launchd starts a missed job when the Mac wakes) does nothing, so it never holds the run lock through the 22:00 update or the morning run. With no new files it opens no store version. `--force` runs it by hand at another time (past the stop time without a stop). The 09:10 and 15:50 outlook runs tolerate a running option-files load only once the companion holds PR 908.
