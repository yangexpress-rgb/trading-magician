-- ADR 0134: option chains now come from Alpaca's indicative feed. Saved options
-- feeds that still carry the old default name are renamed; a name a member
-- chose is left alone. The provider id stays cboe_options.
UPDATE "data_feed_connection"
   SET "name" = 'Alpaca indicative options (daily)'
 WHERE "provider" = 'cboe_options' AND "name" = 'CBOE delayed options (daily)';
