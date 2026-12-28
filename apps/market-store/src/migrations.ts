/**
 * The market store's own migrations (ADR 0223), self-contained in this app:
 * they never touch the companion's `research` database or the cloud's.
 * Each entry runs once, in order, inside one transaction, and is recorded in
 * `store.schema_migration`. Never edit an applied entry: add a new one.
 *
 * Every table that holds vendor data, or anything computed from it, carries
 * the source tag (vendor, feed, fetched_at, batch_id), so the deletion drill
 * can remove one vendor's rows and nothing else (ADR 0223 decision 4 and
 * addition B). The table list with each table's class is `TABLE_CLASSES`.
 */

export interface Migration {
  id: number;
  name: string;
  statements: string[];
}

/** The source tag on every vendor row and every row derived from one. */
const SOURCE = `
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id)`;

export const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    name: 'daily store',
    statements: [
      `CREATE SCHEMA IF NOT EXISTS store`,
      // One row per updater, backfill or recompute run; monotonic.
      `CREATE TABLE store.store_version (
         version bigserial PRIMARY KEY,
         kind text NOT NULL CHECK (kind IN ('backfill', 'update', 'recompute', 'universe')),
         started_at timestamptz NOT NULL DEFAULT now(),
         finished_at timestamptz,
         status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed', 'stopped')),
         data_through date,
         code_commit text,
         detail jsonb NOT NULL DEFAULT '{}'::jsonb
       )`,
      // One row per group of vendor requests (or per derivation pass); the batch id on every row.
      `CREATE TABLE store.fetch_batch (
         batch_id uuid PRIMARY KEY,
         store_version bigint REFERENCES store.store_version (version),
         vendor text NOT NULL,
         feed text NOT NULL,
         endpoint text NOT NULL,
         request jsonb NOT NULL DEFAULT '{}'::jsonb,
         started_at timestamptz NOT NULL DEFAULT now(),
         finished_at timestamptz,
         requests integer NOT NULL DEFAULT 0,
         rows integer NOT NULL DEFAULT 0,
         status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed'))
       )`,
      `CREATE INDEX fetch_batch_vendor_idx ON store.fetch_batch (vendor)`,
      // The store's instruments. Identity comes from the app (tm-cloud) where it has one,
      // else from the symbol alone (a former member the app never listed).
      `CREATE TABLE store.instrument (
         instrument_id bigserial PRIMARY KEY,
         app_instrument_id uuid UNIQUE,
         symbol text NOT NULL,
         asset_class text NOT NULL,
         name text,
         listed_on date,
         delisted_on date,
         in_scope boolean NOT NULL DEFAULT true,
         ${SOURCE}
       )`,
      `CREATE UNIQUE INDEX instrument_symbol_unlisted_uq ON store.instrument (symbol) WHERE app_instrument_id IS NULL`,
      `CREATE INDEX instrument_symbol_idx ON store.instrument (symbol)`,
      `CREATE TABLE store.symbol_history (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id) ON DELETE CASCADE,
         symbol text NOT NULL,
         valid_from date NOT NULL,
         valid_to date,
         ${SOURCE},
         PRIMARY KEY (instrument_id, valid_from, vendor)
       )`,
      `CREATE INDEX symbol_history_symbol_idx ON store.symbol_history (symbol)`,
      // Membership periods from the cloud (the universe), as served.
      `CREATE TABLE store.membership_period (
         group_id text NOT NULL,
         symbol text NOT NULL,
         app_instrument_id uuid,
         from_date date NOT NULL,
         to_date date,
         ${SOURCE},
         PRIMARY KEY (group_id, symbol, from_date)
       )`,
      // The vendor's own listing record (Alpaca's asset), apart from the app's instrument row.
      `CREATE TABLE store.vendor_listing (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id) ON DELETE CASCADE,
         vendor_symbol text NOT NULL,
         status text,
         exchange text,
         name text,
         payload jsonb NOT NULL,
         ${SOURCE},
         PRIMARY KEY (instrument_id, vendor)
       )`,
      // Raw daily OHLCV exactly as the vendor returned it with adjustment=raw. Numbers keep the
      // vendor's digits (numeric from the JSON number's shortest text); t is the vendor's text.
      `CREATE TABLE store.bar_1d_raw (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         day date NOT NULL,
         symbol text NOT NULL,
         t text NOT NULL,
         o numeric NOT NULL,
         h numeric NOT NULL,
         l numeric NOT NULL,
         c numeric NOT NULL,
         v numeric NOT NULL,
         n bigint,
         vw numeric,
         ${SOURCE},
         PRIMARY KEY (instrument_id, day)
       )`,
      `CREATE INDEX bar_1d_raw_batch_idx ON store.bar_1d_raw (batch_id)`,
      // The day's opening (and closing) auction prints as served (SIP auctions), unadjusted;
      // back tests open at the official opening auction (N663, ADR 0182).
      `CREATE TABLE store.auction_1d_raw (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         day date NOT NULL,
         symbol text NOT NULL,
         d text NOT NULL,
         open_prints jsonb,
         close_prints jsonb,
         ${SOURCE},
         PRIMARY KEY (instrument_id, day)
       )`,
      `CREATE TABLE store.corporate_action (
         vendor_action_id text NOT NULL,
         kind text NOT NULL,
         instrument_id bigint REFERENCES store.instrument (instrument_id),
         symbol text NOT NULL,
         other_symbol text,
         ex_date date,
         record_date date,
         payable_date date,
         process_date date,
         old_rate numeric,
         new_rate numeric,
         cash_rate numeric,
         payload jsonb NOT NULL,
         first_seen_at timestamptz NOT NULL DEFAULT now(),
         changed_at timestamptz,
         ${SOURCE},
         PRIMARY KEY (vendor, vendor_action_id)
       )`,
      `CREATE INDEX corporate_action_instrument_idx ON store.corporate_action (instrument_id, ex_date)`,
      `CREATE INDEX corporate_action_symbol_idx ON store.corporate_action (symbol)`,
      // Factor sets: each recompute that changes an instrument's factors adds a new set_no;
      // older sets stay, so any past adjustment can be rebuilt. Full-precision numerics.
      `CREATE TABLE store.factor_set (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         set_no integer NOT NULL,
         store_version bigint REFERENCES store.store_version (version),
         digest text NOT NULL,
         is_current boolean NOT NULL DEFAULT true,
         ${SOURCE},
         PRIMARY KEY (instrument_id, set_no)
       )`,
      `CREATE UNIQUE INDEX factor_set_current_uq ON store.factor_set (instrument_id) WHERE is_current`,
      // One row per ex-date: the event's own price multipliers and the cumulative multipliers
      // that apply to every bar strictly before it (and on or after the previous ex-date).
      `CREATE TABLE store.factor (
         instrument_id bigint NOT NULL,
         set_no integer NOT NULL,
         ex_date date NOT NULL,
         split_ratio numeric NOT NULL,
         dividend_factor numeric NOT NULL,
         spinoff_factor numeric NOT NULL,
         cum_split numeric NOT NULL,
         cum_all numeric NOT NULL,
         cash_amount numeric,
         prev_close numeric,
         status text NOT NULL,
         action_ids text[] NOT NULL,
         ${SOURCE},
         PRIMARY KEY (instrument_id, set_no, ex_date),
         FOREIGN KEY (instrument_id, set_no) REFERENCES store.factor_set (instrument_id, set_no)
       )`,
      // A dated row every time an instrument's factor set changes, with what changed.
      `CREATE TABLE store.readjustment (
         readjustment_id bigserial PRIMARY KEY,
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         at timestamptz NOT NULL DEFAULT now(),
         store_version bigint REFERENCES store.store_version (version),
         from_set integer,
         to_set integer NOT NULL,
         -- Every bar strictly before this day changed (the latest ex-date touched).
         affects_before date,
         reason text NOT NULL,
         before jsonb NOT NULL,
         after jsonb NOT NULL,
         ${SOURCE}
       )`,
      `CREATE INDEX readjustment_instrument_idx ON store.readjustment (instrument_id, at)`,
      // Coverage per instrument and series; misses (no bars at all) are rows with rows = 0.
      `CREATE TABLE store.coverage (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         series text NOT NULL,
         symbol text NOT NULL,
         wanted_from date NOT NULL,
         wanted_to date NOT NULL,
         first_day date,
         last_day date,
         rows integer NOT NULL,
         expected integer NOT NULL,
         gaps jsonb NOT NULL DEFAULT '[]'::jsonb,
         miss_reason text,
         store_version bigint REFERENCES store.store_version (version),
         checked_at timestamptz NOT NULL DEFAULT now(),
         ${SOURCE},
         PRIMARY KEY (instrument_id, series)
       )`,
    ],
  },
  {
    id: 2,
    name: 'intraday, options daily and the chain mirror (N818)',
    statements: [
      // Raw 1-minute and 5-minute bars exactly as Alpaca returns them (adjustment=raw, SIP),
      // partitioned by month of the bar's start (UTC). `ts` is the bar's start; Alpaca's own
      // text for it is kept in `t_text` only when it is not the canonical second-precision form,
      // so a row is small (about 1.7 billion 1-minute rows for scope (b) from 2016).
      ...(['bar_1m_raw', 'bar_5m_raw'] as const).flatMap((table) => [
        `CREATE TABLE store.${table} (
           instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
           ts timestamptz NOT NULL,
           t_text text,
           o numeric NOT NULL,
           h numeric NOT NULL,
           l numeric NOT NULL,
           c numeric NOT NULL,
           v numeric NOT NULL,
           n bigint,
           vw numeric,
           ${SOURCE},
           PRIMARY KEY (instrument_id, ts)
         ) PARTITION BY RANGE (ts)`,
        ...monthPartitions(table, '2020-01', '2027-12'),
      ]),
      // Per instrument and New York day: the intraday bars held (coverage reads this, not the
      // billion-row tables). Derived from the raw rows, so tagged and deleted with them.
      `CREATE TABLE store.intraday_day (
         series text NOT NULL CHECK (series IN ('bar_1m', 'bar_5m')),
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         day date NOT NULL,
         rows integer NOT NULL,
         first_ts timestamptz NOT NULL,
         last_ts timestamptz NOT NULL,
         ${SOURCE},
         PRIMARY KEY (series, instrument_id, day)
       )`,
      // The resumable backfill's ledger: one row per series, instrument and month, with the last
      // New York day asked for. A unit is done once asked through its end (rows may be 0).
      `CREATE TABLE store.intraday_progress (
         series text NOT NULL CHECK (series IN ('bar_1m', 'bar_5m')),
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         month date NOT NULL,
         through date NOT NULL,
         rows integer NOT NULL,
         store_version bigint REFERENCES store.store_version (version),
         ${SOURCE},
         PRIMARY KEY (series, instrument_id, month)
       )`,
      // Alpaca's option contracts (active and expired) as served, one row per OCC symbol.
      `CREATE TABLE store.option_contract (
         contract_id bigserial PRIMARY KEY,
         symbol text NOT NULL,
         underlying_symbol text NOT NULL,
         root_symbol text,
         expiry date NOT NULL,
         option_right text NOT NULL CHECK (option_right IN ('call', 'put')),
         strike numeric NOT NULL,
         status text,
         payload jsonb NOT NULL,
         first_seen_at timestamptz NOT NULL DEFAULT now(),
         ${SOURCE},
         UNIQUE (vendor, symbol)
       )`,
      `CREATE INDEX option_contract_underlying_idx ON store.option_contract (underlying_symbol, expiry)`,
      // Daily OPRA bars of each contract, raw as served.
      `CREATE TABLE store.option_bar_1d_raw (
         contract_id bigint NOT NULL REFERENCES store.option_contract (contract_id),
         day date NOT NULL,
         t text NOT NULL,
         o numeric NOT NULL,
         h numeric NOT NULL,
         l numeric NOT NULL,
         c numeric NOT NULL,
         v numeric NOT NULL,
         n bigint,
         vw numeric,
         ${SOURCE},
         PRIMARY KEY (contract_id, day)
       )`,
      // Each session's first 30-minute OPRA bar (the one starting at the open): its VWAP is the
      // options fill price on Railway (N664, ADR 0183). Other 30-minute bars are not kept.
      `CREATE TABLE store.option_bar_open30_raw (
         contract_id bigint NOT NULL REFERENCES store.option_contract (contract_id),
         day date NOT NULL,
         t text NOT NULL,
         o numeric NOT NULL,
         h numeric NOT NULL,
         l numeric NOT NULL,
         c numeric NOT NULL,
         v numeric NOT NULL,
         n bigint,
         vw numeric,
         ${SOURCE},
         PRIMARY KEY (contract_id, day)
       )`,
      // The options backfill's ledger: contracts per underlying (unit 'all'), and bars per
      // underlying and expiry month (unit 'YYYY-MM'), each with the last day asked for.
      `CREATE TABLE store.option_progress (
         series text NOT NULL CHECK (series IN ('contracts', 'option_1d', 'option_open30')),
         underlying text NOT NULL,
         unit text NOT NULL,
         through date NOT NULL,
         rows integer NOT NULL,
         store_version bigint REFERENCES store.store_version (version),
         ${SOURCE},
         PRIMARY KEY (series, underlying, unit)
       )`,
      // Railway's recorded option chains (CBOE or Alpaca snapshots it took because they cannot be
      // fetched again), mirrored nightly through core_mirror `option_chains`. The tag is the
      // cloud's (tm-cloud); the chain's own source is kept, and origin_vendor names the market-data
      // vendor behind it, so the deletion drill removes Alpaca-sourced chains with Alpaca.
      `CREATE TABLE store.option_chain_mirror (
         underlying_app_id uuid NOT NULL,
         symbol text,
         as_of_date date NOT NULL,
         occ_symbol text,
         expiry date NOT NULL,
         strike numeric NOT NULL,
         option_right text NOT NULL,
         bid numeric,
         ask numeric,
         last numeric,
         volume integer,
         open_interest integer,
         open_interest_date date,
         iv numeric,
         delta numeric,
         gamma numeric,
         vega numeric,
         theta numeric,
         rho numeric,
         theo numeric,
         iv_calc numeric,
         delta_calc numeric,
         gamma_calc numeric,
         underlying_close numeric,
         origin_source text NOT NULL,
         origin_feed text NOT NULL,
         origin_vendor text NOT NULL,
         origin_file_timestamp timestamptz NOT NULL,
         origin_fetched_at timestamptz NOT NULL,
         origin_data_version text NOT NULL,
         ${SOURCE},
         PRIMARY KEY (underlying_app_id, as_of_date, expiry, strike, option_right)
       )`,
      `CREATE INDEX option_chain_mirror_symbol_idx ON store.option_chain_mirror (symbol, as_of_date)`,
      `CREATE INDEX option_chain_mirror_batch_idx ON store.option_chain_mirror (batch_id)`,
      // Where each mirrored dataset's nightly pull resumes (the cloud's nextUpdatedSince).
      `CREATE TABLE store.mirror_state (
         dataset text PRIMARY KEY,
         next_updated_since timestamptz,
         last_full_at timestamptz,
         last_pull_at timestamptz,
         last_batch uuid,
         pages integer NOT NULL DEFAULT 0,
         entities integer NOT NULL DEFAULT 0
       )`,
    ],
  },
  {
    id: 3,
    name: 'Alpaca adjusted daily bars as served (N823)',
    statements: [
      // Split-adjusted and split-and-dividend daily bars exactly as Alpaca serves them
      // (adjustment=split and =all, SIP), one symbol per request. Back tests read these, so they
      // see the numbers Railway's back tests see; the raw bars and factors stay for the ML
      // readers and as a cross-check (`compare`).
      `CREATE TABLE store.bar_1d_adj (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         adjustment text NOT NULL CHECK (adjustment IN ('split', 'all')),
         day date NOT NULL,
         symbol text NOT NULL,
         t text NOT NULL,
         o numeric NOT NULL,
         h numeric NOT NULL,
         l numeric NOT NULL,
         c numeric NOT NULL,
         v numeric NOT NULL,
         n bigint,
         vw numeric,
         ${SOURCE},
         PRIMARY KEY (instrument_id, adjustment, day)
       )`,
      `CREATE INDEX bar_1d_adj_batch_idx ON store.bar_1d_adj (batch_id)`,
    ],
  },
  {
    id: 4,
    name: 'Adjusted daily bars keep every version (N825)',
    statements: [
      // Each adjusted bar carries the store version that first stored its values. When Alpaca
      // re-adjusts a series (a split or a dividend), the nightly update re-reads it whole; the
      // values it replaces move to bar_1d_adj_prior with the version that replaced them, so a
      // back test that recorded store version v reads exactly what it read then.
      `ALTER TABLE store.bar_1d_adj ADD COLUMN version bigint REFERENCES store.store_version (version)`,
      `UPDATE store.bar_1d_adj a
          SET version = coalesce(b.store_version,
                (SELECT max(version) FROM store.store_version WHERE status = 'done'))
         FROM store.fetch_batch b WHERE b.batch_id = a.batch_id`,
      `ALTER TABLE store.bar_1d_adj ALTER COLUMN version SET NOT NULL`,
      `CREATE TABLE store.bar_1d_adj_prior (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         adjustment text NOT NULL CHECK (adjustment IN ('split', 'all')),
         day date NOT NULL,
         symbol text NOT NULL,
         t text NOT NULL,
         o numeric NOT NULL,
         h numeric NOT NULL,
         l numeric NOT NULL,
         c numeric NOT NULL,
         v numeric NOT NULL,
         n bigint,
         vw numeric,
         ${SOURCE},
         version bigint NOT NULL REFERENCES store.store_version (version),
         replaced_in bigint NOT NULL REFERENCES store.store_version (version),
         PRIMARY KEY (instrument_id, adjustment, day, version),
         CHECK (replaced_in > version)
       )`,
      `CREATE INDEX bar_1d_adj_prior_batch_idx ON store.bar_1d_adj_prior (batch_id)`,
      // Values replaced within the version that stored them were never part of a finished
      // version, so nothing is kept for them.
      `CREATE FUNCTION store.bar_1d_adj_keep_prior() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.version > OLD.version THEN
           INSERT INTO store.bar_1d_adj_prior
             (instrument_id, adjustment, day, symbol, t, o, h, l, c, v, n, vw,
              vendor, feed, fetched_at, batch_id, version, replaced_in)
           VALUES (OLD.instrument_id, OLD.adjustment, OLD.day, OLD.symbol, OLD.t, OLD.o, OLD.h,
                   OLD.l, OLD.c, OLD.v, OLD.n, OLD.vw, OLD.vendor, OLD.feed, OLD.fetched_at,
                   OLD.batch_id, OLD.version, NEW.version)
           ON CONFLICT DO NOTHING;
         END IF;
         RETURN NEW;
       END $$`,
      `CREATE TRIGGER bar_1d_adj_keep_prior BEFORE UPDATE ON store.bar_1d_adj
         FOR EACH ROW EXECUTE FUNCTION store.bar_1d_adj_keep_prior()`,
    ],
  },
  {
    id: 5,
    name: 'Index histories copied from Railway (N834)',
    statements: [
      // Each index's whole daily history (VIX, SPX, NDX from Cboe or FRED; FNG from the app's own
      // stored days) as Railway's back tests read it, one row per store version that brought a
      // different one. A back test that recorded store version v reads the newest row up to v.
      // Rows are never updated; origin_vendor names whose data it is, for the deletion drill.
      `CREATE TABLE store.index_history (
         symbol text NOT NULL,
         version bigint NOT NULL REFERENCES store.store_version (version),
         kind text NOT NULL CHECK (kind IN ('file', 'platform')),
         source text NOT NULL,
         digest text NOT NULL,
         skipped integer NOT NULL DEFAULT 0,
         close_only boolean NOT NULL DEFAULT false,
         fred_by_design boolean NOT NULL DEFAULT false,
         first_day date,
         last_day date,
         rows integer NOT NULL,
         days jsonb NOT NULL,
         origin_vendor text NOT NULL,
         ${SOURCE},
         PRIMARY KEY (symbol, version)
       )`,
      `CREATE INDEX index_history_batch_idx ON store.index_history (batch_id)`,
    ],
  },
  {
    id: 6,
    name: 'One instrument per company for a reused ticker (N837)',
    statements: [
      // A ticker another company took over: its former owner is an instrument of its own, naming
      // the one that holds the ticker now and the last day the ticker counts as its own. Bars,
      // auctions and actions up to that day are the former owner's.
      `ALTER TABLE store.instrument
         ADD COLUMN ticker_of bigint REFERENCES store.instrument (instrument_id),
         ADD COLUMN ticker_until date,
         ADD CONSTRAINT instrument_former_ck
           CHECK ((ticker_of IS NULL) = (ticker_until IS NULL)
                  AND (ticker_of IS NULL OR app_instrument_id IS NULL))`,
      `DROP INDEX store.instrument_symbol_unlisted_uq`,
      `CREATE UNIQUE INDEX instrument_symbol_unlisted_uq ON store.instrument (symbol)
         WHERE app_instrument_id IS NULL AND ticker_of IS NULL`,
      `CREATE UNIQUE INDEX instrument_former_uq ON store.instrument (ticker_of, ticker_until)`,
    ],
  },
  {
    id: 7,
    name: '1-minute option bars and recorded option quotes (N927)',
    statements: [
      // Alpaca's 1-minute OPRA bars of the contracts near the money (from 2024-01-18), raw as
      // served, partitioned by month of the bar's start (UTC), loaded from the download's files.
      `CREATE TABLE store.option_bar_1m_raw (
         contract_id bigint NOT NULL REFERENCES store.option_contract (contract_id),
         ts timestamptz NOT NULL,
         o numeric NOT NULL,
         h numeric NOT NULL,
         l numeric NOT NULL,
         c numeric NOT NULL,
         v numeric NOT NULL,
         n bigint,
         vw numeric,
         ${SOURCE},
         PRIMARY KEY (contract_id, ts)
       ) PARTITION BY RANGE (ts)`,
      ...monthPartitions('option_bar_1m_raw', '2024-01', '2027-12'),
      // Recorded option quotes (Alpaca has no past bid/ask): one row per contract and 5-minute
      // slot, the OPRA best bid and offer, last trade, IV and greeks at the slot, as served.
      `CREATE TABLE store.option_quote_raw (
         contract_id bigint NOT NULL REFERENCES store.option_contract (contract_id),
         slot timestamptz NOT NULL,
         underlying_price numeric,
         bid numeric,
         bid_size numeric,
         bid_exchange text,
         ask numeric,
         ask_size numeric,
         ask_exchange text,
         quote_at timestamptz,
         trade_price numeric,
         trade_size numeric,
         trade_at timestamptz,
         iv numeric,
         delta numeric,
         gamma numeric,
         theta numeric,
         vega numeric,
         ${SOURCE},
         PRIMARY KEY (contract_id, slot)
       ) PARTITION BY RANGE (slot)`,
      ...monthPartitions('option_quote_raw', '2026-12', '2027-12'),
      // The files loaded (relative to their folder), so a load runs again without double work.
      `CREATE TABLE store.option_file_load (
         kind text NOT NULL CHECK (kind IN ('option_1m', 'option_quote')),
         path text NOT NULL,
         rows integer NOT NULL,
         ${SOURCE},
         PRIMARY KEY (kind, path)
       )`,
    ],
  },
];

/** `YYYY-MM` plus one month. */
export function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/** The partition of `table` holding bars that start in `month` (UTC). */
export function partitionName(table: string, month: string): string {
  return `${table}_p${month.replace('-', '')}`;
}

/** CREATE statements for the monthly partitions of a partitioned bar table, inclusive. */
export function monthPartitions(table: string, from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to; m = nextMonth(m)) {
    out.push(
      `CREATE TABLE IF NOT EXISTS store.${partitionName(table, m)} PARTITION OF store.${table}
         FOR VALUES FROM ('${m}-01 00:00:00+00') TO ('${nextMonth(m)}-01 00:00:00+00')`,
    );
  }
  return out;
}

/** The partitioned (by month) tables. */
export const PARTITIONED_TABLES = [
  'store.bar_1m_raw',
  'store.bar_5m_raw',
  'store.option_bar_1m_raw',
  'store.option_quote_raw',
] as const;

/**
 * Each table's class for ADR 0223 addition B: vendor prices, derived from
 * them, or neither (kept with a source tag either way, so the drill sees it).
 */
export const TABLE_CLASSES: Readonly<Record<string, 'vendor' | 'derived' | 'neither'>> = {
  'store.bar_1d_raw': 'vendor',
  'store.bar_1d_adj': 'vendor',
  'store.bar_1d_adj_prior': 'vendor',
  'store.auction_1d_raw': 'vendor',
  'store.corporate_action': 'vendor',
  'store.vendor_listing': 'vendor',
  'store.factor_set': 'derived',
  'store.factor': 'derived',
  'store.readjustment': 'derived',
  'store.coverage': 'derived',
  'store.bar_1m_raw': 'vendor',
  'store.bar_5m_raw': 'vendor',
  'store.option_contract': 'vendor',
  'store.option_bar_1d_raw': 'vendor',
  'store.option_bar_open30_raw': 'vendor',
  'store.option_bar_1m_raw': 'vendor',
  'store.option_quote_raw': 'vendor',
  'store.option_file_load': 'derived',
  // Railway's recorded chains: vendor prices (CBOE's or Alpaca's), mirrored from the cloud.
  'store.option_chain_mirror': 'vendor',
  // The indices' histories (Cboe's, FRED's, CNN's values), mirrored from the cloud (N834).
  'store.index_history': 'vendor',
  'store.intraday_day': 'derived',
  'store.intraday_progress': 'derived',
  'store.option_progress': 'derived',
  'store.mirror_state': 'neither',
  'store.symbol_history': 'neither',
  'store.instrument': 'neither',
  'store.membership_period': 'neither',
  'store.fetch_batch': 'neither',
  'store.store_version': 'neither',
};

/** Tables with the source tag, children first (the order a vendor's rows are deleted in). */
export const TAGGED_TABLES = [
  'store.intraday_day',
  'store.intraday_progress',
  'store.bar_1m_raw',
  'store.bar_5m_raw',
  'store.option_progress',
  'store.option_file_load',
  'store.option_bar_1m_raw',
  'store.option_quote_raw',
  'store.option_bar_1d_raw',
  'store.option_bar_open30_raw',
  'store.option_contract',
  'store.option_chain_mirror',
  'store.index_history',
  'store.factor',
  'store.readjustment',
  'store.coverage',
  'store.factor_set',
  'store.bar_1d_raw',
  'store.bar_1d_adj_prior',
  'store.bar_1d_adj',
  'store.auction_1d_raw',
  'store.corporate_action',
  'store.vendor_listing',
  'store.symbol_history',
  'store.membership_period',
  'store.instrument',
] as const;

/**
 * Tables whose rows came through the cloud but hold another vendor's prices: the drill
 * deletes a vendor's rows there by `origin_vendor` too (an Alpaca-sourced chain goes with
 * Alpaca even though the cloud delivered it).
 */
export const ORIGIN_TABLES: ReadonlySet<string> = new Set([
  'store.option_chain_mirror',
  'store.index_history',
]);
