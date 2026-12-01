-- N463: closes 49/50/199/200 sessions back on the stored 52-week rows, for the
-- 50-day and 200-day change. N464: a stock screen of a few named symbols
-- (universe 'symbols') for Price charts' Prices section.
ALTER TABLE "price_range_52w" ADD COLUMN "close_49" double precision;--> statement-breakpoint
ALTER TABLE "price_range_52w" ADD COLUMN "close_50" double precision;--> statement-breakpoint
ALTER TABLE "price_range_52w" ADD COLUMN "close_199" double precision;--> statement-breakpoint
ALTER TABLE "price_range_52w" ADD COLUMN "close_200" double precision;--> statement-breakpoint
ALTER TABLE "stock_screen" ADD COLUMN "symbols" text[];