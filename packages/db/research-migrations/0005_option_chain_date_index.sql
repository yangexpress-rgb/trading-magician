-- N622: the options recording loop (snapshotsAwaitingSignal) and the options
-- volume capture loop (volumeDaysDue) each ask every minute which days since a
-- date have stored chains, for any underlying. The only date index led with
-- underlying_id, so both read the whole option_chain_snapshot table (4.6M rows
-- on staging) each time, which kept it in the Research database's memory. This
-- index leads with the date and carries the columns both queries read, so they
-- read only the recent days, from the index.
CREATE INDEX IF NOT EXISTS "option_chain_snapshot_date_idx" ON "option_chain_snapshot" USING btree ("as_of_date","underlying_id","fetched_at");
