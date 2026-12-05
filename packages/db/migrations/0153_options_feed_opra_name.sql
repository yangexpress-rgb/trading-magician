-- ADR 0160 (N609): option chains now come from Alpaca's OPRA feed (Algo Trader
-- Plus). Saved options feeds that still carry the old default name are renamed;
-- a name a member chose is left alone. The provider id stays cboe_options.
UPDATE "data_feed_connection"
   SET "name" = 'Alpaca OPRA options (daily)'
 WHERE "provider" = 'cboe_options' AND "name" = 'Alpaca indicative options (daily)';
