ALTER TABLE "option_chain_snapshot" DROP CONSTRAINT "option_chain_snapshot_feed";--> statement-breakpoint
ALTER TABLE "option_daily_signal" DROP CONSTRAINT "option_daily_signal_feed";--> statement-breakpoint
ALTER TABLE "option_chain_snapshot" ADD COLUMN "open_interest_date" date;--> statement-breakpoint
ALTER TABLE "option_chain_snapshot" ADD CONSTRAINT "option_chain_snapshot_feed" CHECK ("option_chain_snapshot"."feed" in ('cboe', 'opra', 'alpaca_indicative'));--> statement-breakpoint
ALTER TABLE "option_daily_signal" ADD CONSTRAINT "option_daily_signal_feed" CHECK ("option_daily_signal"."feed" in ('cboe', 'opra', 'alpaca_bars', 'alpaca_indicative'));