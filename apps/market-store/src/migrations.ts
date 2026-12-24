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
];

/**
 * Each table's class for ADR 0223 addition B: vendor prices, derived from
 * them, or neither (kept with a source tag either way, so the drill sees it).
 */
export const TABLE_CLASSES: Readonly<Record<string, 'vendor' | 'derived' | 'neither'>> = {
  'store.bar_1d_raw': 'vendor',
  'store.auction_1d_raw': 'vendor',
  'store.corporate_action': 'vendor',
  'store.vendor_listing': 'vendor',
  'store.factor_set': 'derived',
  'store.factor': 'derived',
  'store.readjustment': 'derived',
  'store.coverage': 'derived',
  'store.symbol_history': 'neither',
  'store.instrument': 'neither',
  'store.membership_period': 'neither',
  'store.fetch_batch': 'neither',
  'store.store_version': 'neither',
};

/** Tables with the source tag, children first (the order a vendor's rows are deleted in). */
export const TAGGED_TABLES = [
  'store.factor',
  'store.readjustment',
  'store.coverage',
  'store.factor_set',
  'store.bar_1d_raw',
  'store.auction_1d_raw',
  'store.corporate_action',
  'store.vendor_listing',
  'store.symbol_history',
  'store.membership_period',
  'store.instrument',
] as const;
