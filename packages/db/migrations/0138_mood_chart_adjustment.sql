-- Sentiment mood chart (N505): a price chart says which adjustment it asked the feed for.
-- Existing and Price charts' requests stay split-only; the mood chart's % lines ask for dividends too.
ALTER TABLE "price_chart" ADD COLUMN "adjustment" text DEFAULT 'split_only' NOT NULL;
