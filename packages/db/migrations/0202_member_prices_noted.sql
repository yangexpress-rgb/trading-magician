-- N880: some members' prices and member-list periods were corrected. The list itself is corrected by
-- the worker's next sync. The periods it changes are kept here as they are now, for the readers that
-- stay on them until the owner adopts the corrected list: the Local Companion's Pattern Lab and
-- index outlook. The two periods that only the corrected list has are marked as not served.
CREATE TABLE "group_membership_held" (
	"group_id" text NOT NULL,
	"symbol" text NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date,
	"instrument_id" uuid,
	"served" boolean NOT NULL,
	CONSTRAINT "group_membership_held_pk" PRIMARY KEY("group_id","symbol","from_date")
);
--> statement-breakpoint
ALTER TABLE "backtest_run" DROP CONSTRAINT "backtest_run_note_length";--> statement-breakpoint
ALTER TABLE "group_membership_held" ADD CONSTRAINT "group_membership_held_instrument_id_instrument_id_fk" FOREIGN KEY ("instrument_id") REFERENCES "public"."instrument"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_note_length" CHECK (char_length("backtest_run"."run_note") <= 1500);;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "group_membership_held" TO tm_secrets;--> statement-breakpoint
GRANT SELECT ON "group_membership_held" TO tm_app;--> statement-breakpoint
INSERT INTO "group_membership_held" ("group_id", "symbol", "from_date", "to_date", "instrument_id", "served")
SELECT p."group_id", p."symbol", p."from_date", p."to_date", p."instrument_id", true
  FROM "group_membership_period" AS p
  JOIN (VALUES
    ('sp500', 'AABA', '1999-12-08'::date),
    ('sp500', 'ARNC', '1996-01-02'),
    ('sp500', 'CBS', '1996-01-02'),
    ('sp500', 'CCEP', '2016-01-04'),
    ('sp500', 'CPRI', '2016-01-04'),
    ('sp500', 'DD', '1996-01-02'),
    ('sp500', 'DOW', '1996-01-02'),
    ('sp500', 'FBHS', '2016-06-24'),
    ('sp500', 'KORS', '2013-11-13'),
    ('sp500', 'PARA', '2022-02-17'),
    ('sp500', 'SATS', '2026-03-23'),
    ('sp500', 'SNDK', '2006-04-20'),
    ('sp500', 'STI', '1996-01-02'),
    ('sp500', 'TE', '2001-10-10'),
    ('sp500', 'VIAC', '2019-12-05'),
    ('sp500', 'WYND', '2006-08-01'),
    ('ndx', 'QVCA', '2014-10-07'),
    ('ndx', 'SNDK', '2009-12-21')
  ) AS k ("group", symbol, first_day)
    ON k."group" = p."group_id" AND k.symbol = p."symbol" AND k.first_day = p."from_date";
--> statement-breakpoint
-- A database set up later has the corrected list alone, and nothing to keep.
INSERT INTO "group_membership_held" ("group_id", "symbol", "from_date", "served")
SELECT v."group", v.symbol, v.first_day, false
  FROM (VALUES
    ('sp500', 'CB.2016', '2016-01-04'::date),
    ('sp500', 'CPRI', '2018-09-19')
  ) AS v ("group", symbol, first_day)
 WHERE EXISTS (SELECT 1 FROM "group_membership_held");
--> statement-breakpoint
-- N880: back tests of the S&P 500 and the Nasdaq-100 made before some members' prices were
-- corrected. Until then these members had no bars on the days below, another company's bars, or
-- were in the index twice. The results stay as they are; the note names the stocks a run could
-- meet: an index member's stretch that the run's window, or the year of prices before it, reaches.
-- The runs are those stored when this migration runs, right before the first corrected version, and
-- after an index's dated list came into use (N324, N765): earlier runs read the list of their day,
-- whose members were all under their present tickers.
WITH dated ("group", since) AS (
  VALUES ('sp500', '2026-11-23T14:49:29Z'::timestamptz), ('ndx', '2026-12-18T01:18:53Z'::timestamptz)
), stretch ("group", symbol, first_day, last_day) AS (
  VALUES
    ('sp500', 'AABA', '2016-01-04', '2017-06-16'),
    ('sp500', 'ANDV', '2016-01-04', '2017-07-31'),
    ('sp500', 'APTV', '2016-01-04', '2017-12-04'),
    ('sp500', 'ARNC', '2016-01-04', '2016-10-31'),
    ('sp500', 'ARNC', '2020-04-01', '2020-04-03'),
    ('sp500', 'BHGE', '2016-01-04', '2017-07-03'),
    ('sp500', 'CBS', '2016-01-04', '2019-12-04'),
    ('sp500', 'CCEP', '2016-01-04', '2016-05-27'),
    ('sp500', 'CDAY', '2021-09-20', '2024-01-31'),
    ('sp500', 'COG', '2016-01-04', '2021-10-01'),
    ('sp500', 'CPRI', '2016-01-04', '2018-09-18'),
    ('sp500', 'DD', '2016-01-04', '2017-08-31'),
    ('sp500', 'DOW', '2016-01-04', '2017-08-31'),
    ('sp500', 'FBHS', '2022-12-15', '2022-12-16'),
    ('sp500', 'FTI', '2016-01-04', '2017-01-13'),
    ('sp500', 'LB', '2016-01-04', '2021-08-02'),
    ('sp500', 'PARA', '2022-02-17', '2025-08-06'),
    ('sp500', 'SATS', '2026-03-23', '2026-06-23'),
    ('sp500', 'SNDK', '2016-01-04', '2016-05-11'),
    ('sp500', 'STI', '2016-01-04', '2019-12-06'),
    ('sp500', 'TE', '2016-01-04', '2016-06-30'),
    ('sp500', 'UAA', '2016-01-04', '2016-04-07'),
    ('sp500', 'VIAC', '2019-12-05', '2022-02-16'),
    ('sp500', 'WYND', '2016-01-04', '2018-05-30'),
    ('ndx', 'QVCA', '2018-03-12', '2018-04-06'),
    ('ndx', 'SNDK', '2016-01-04', '2016-03-15')
), met AS (
  SELECT r."id", string_agg(DISTINCT s.symbol, ', ' ORDER BY s.symbol) AS symbols
    FROM "backtest_run" AS r
    JOIN "strategy_version" AS v ON v."id" = r."version_id"
   CROSS JOIN LATERAL (
         -- The first two schema versions kept the group in Entry's selection.
         SELECT coalesce(v."definition" #> '{trade,universe}',
                         v."definition" #> '{entry,selection,universe}') AS universe) AS u
    JOIN dated AS d ON d."group" = u.universe->>'id'
    JOIN stretch AS s ON s."group" = d."group"
   WHERE r."status" = 'completed'
     AND u.universe->>'type' = 'builtin'
     AND r."created_at" >= d.since
     AND s.first_day <= r."inputs"->>'to'
     AND s.last_day >= to_char((r."inputs"->>'from')::date - 366, 'YYYY-MM-DD')
     AND (r."inputs"->'symbols' IS NULL OR r."inputs"->'symbols' ? s.symbol)
   GROUP BY r."id"
)
UPDATE "backtest_run" AS r
   SET "run_note" = left(
         coalesce(r."run_note" || ' ', '') ||
         'In this run''s window, or in the year of prices before it, these index members had no prices, another company''s, or were counted twice: ' ||
         met.symbols || '. That was corrected later (N880); this result is kept as it was.', 800)
  FROM met
 WHERE met."id" = r."id";
--> statement-breakpoint
-- Yong, 2026-12-26: S00112 and S00163 cannot buy every signal with $5,000, so what they end with
-- hangs on which orders were filled first. The range is that of their measured runs on slightly
-- different prices. The average trade is that of the corrected prices with every signal taken. Its
-- t value counts the trades entered in one month as one draw, since trades overlap for weeks.
WITH spread (number, low, high, average, spy, usual, timing, more) AS (
  VALUES ('S00112', '$9,505.43', '$10,689.29', '0.90% on average (t = 2.0', '0.95%', '0.72%', '0.23% (t = 0.5)', ''),
         ('S00163', '$5,763.31', '$6,644.04', '0.78% on average (t = 1.7', '0.80%', '0.76%', '0.04% (t = 0.1)',
          ' With each entry day counted once, whatever its number of trades, the average is 0.31% (t = 1.5): much of it comes from a few crowded days, such as 2025-04-25 with 62 trades that averaged 7.5%.')
)
UPDATE "backtest_run" AS r
   SET "run_note" =
         coalesce(r."run_note" || ' ', '') ||
         'This result depends on the order of fills: $5,000 does not cover every signal, so one changed price changes what is bought later. From 2023-12-24 to 2026-12-23 this strategy ended between ' ||
         spread.low || ' and ' || spread.high || ' on slightly different prices. With every signal taken, a trade returned ' ||
         spread.average || ', errors clustered by entry month); SPY returned ' || spread.spy || ' over the same days, so the gain was the market''s own. The signals did not choose better moments either: over all stretches of the same length in that window SPY returned ' ||
         spread.usual || ', so their timing added ' || spread.timing || '.' || spread.more
  FROM "strategy" AS s
  JOIN spread ON spread.number = split_part(s."lab_number", '-', 1)
 WHERE s."id" = r."strategy_id"
   AND r."status" = 'completed'
   AND (r."inputs"->>'initialCapital')::numeric = 5000;
