-- N948: price charts offer 1-minute bars for 1D and 1W.
ALTER TABLE "price_chart" DROP CONSTRAINT "price_chart_interval";--> statement-breakpoint
ALTER TABLE "price_chart" ADD CONSTRAINT "price_chart_interval" CHECK ("price_chart"."interval" IN ('1m', '5m', '1h', '1d'));