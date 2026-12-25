CREATE SCHEMA IF NOT EXISTS store;

CREATE TABLE store.store_version (
         version bigserial PRIMARY KEY,
         kind text NOT NULL CHECK (kind IN ('backfill', 'update', 'recompute', 'universe')),
         started_at timestamptz NOT NULL DEFAULT now(),
         finished_at timestamptz,
         status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed', 'stopped')),
         data_through date,
         code_commit text,
         detail jsonb NOT NULL DEFAULT '{}'::jsonb
       );

CREATE TABLE store.fetch_batch (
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
       );

CREATE INDEX fetch_batch_vendor_idx ON store.fetch_batch (vendor);

CREATE TABLE store.instrument (
         instrument_id bigserial PRIMARY KEY,
         app_instrument_id uuid UNIQUE,
         symbol text NOT NULL,
         asset_class text NOT NULL,
         name text,
         listed_on date,
         delisted_on date,
         in_scope boolean NOT NULL DEFAULT true,
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id)
       );

CREATE UNIQUE INDEX instrument_symbol_unlisted_uq ON store.instrument (symbol) WHERE app_instrument_id IS NULL;

CREATE INDEX instrument_symbol_idx ON store.instrument (symbol);

CREATE TABLE store.symbol_history (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id) ON DELETE CASCADE,
         symbol text NOT NULL,
         valid_from date NOT NULL,
         valid_to date,
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (instrument_id, valid_from, vendor)
       );

CREATE INDEX symbol_history_symbol_idx ON store.symbol_history (symbol);

CREATE TABLE store.membership_period (
         group_id text NOT NULL,
         symbol text NOT NULL,
         app_instrument_id uuid,
         from_date date NOT NULL,
         to_date date,
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (group_id, symbol, from_date)
       );

CREATE TABLE store.vendor_listing (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id) ON DELETE CASCADE,
         vendor_symbol text NOT NULL,
         status text,
         exchange text,
         name text,
         payload jsonb NOT NULL,
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (instrument_id, vendor)
       );

CREATE TABLE store.bar_1d_raw (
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
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (instrument_id, day)
       );

CREATE INDEX bar_1d_raw_batch_idx ON store.bar_1d_raw (batch_id);

CREATE TABLE store.auction_1d_raw (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         day date NOT NULL,
         symbol text NOT NULL,
         d text NOT NULL,
         open_prints jsonb,
         close_prints jsonb,
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (instrument_id, day)
       );

CREATE TABLE store.corporate_action (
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
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (vendor, vendor_action_id)
       );

CREATE INDEX corporate_action_instrument_idx ON store.corporate_action (instrument_id, ex_date);

CREATE INDEX corporate_action_symbol_idx ON store.corporate_action (symbol);

CREATE TABLE store.factor_set (
         instrument_id bigint NOT NULL REFERENCES store.instrument (instrument_id),
         set_no integer NOT NULL,
         store_version bigint REFERENCES store.store_version (version),
         digest text NOT NULL,
         is_current boolean NOT NULL DEFAULT true,
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (instrument_id, set_no)
       );

CREATE UNIQUE INDEX factor_set_current_uq ON store.factor_set (instrument_id) WHERE is_current;

CREATE TABLE store.factor (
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
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (instrument_id, set_no, ex_date),
         FOREIGN KEY (instrument_id, set_no) REFERENCES store.factor_set (instrument_id, set_no)
       );

CREATE TABLE store.readjustment (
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
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id)
       );

CREATE INDEX readjustment_instrument_idx ON store.readjustment (instrument_id, at);

CREATE TABLE store.coverage (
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
         
  vendor text NOT NULL,
  feed text NOT NULL,
  fetched_at timestamptz NOT NULL,
  batch_id uuid NOT NULL REFERENCES store.fetch_batch (batch_id),
         PRIMARY KEY (instrument_id, series)
       );

ALTER TABLE store.instrument
         ADD COLUMN ticker_of bigint REFERENCES store.instrument (instrument_id),
         ADD COLUMN ticker_until date,
         ADD CONSTRAINT instrument_former_ck
           CHECK ((ticker_of IS NULL) = (ticker_until IS NULL)
                  AND (ticker_of IS NULL OR app_instrument_id IS NULL));

DROP INDEX store.instrument_symbol_unlisted_uq;

CREATE UNIQUE INDEX instrument_symbol_unlisted_uq ON store.instrument (symbol)
         WHERE app_instrument_id IS NULL AND ticker_of IS NULL;

CREATE UNIQUE INDEX instrument_former_uq ON store.instrument (ticker_of, ticker_until);
