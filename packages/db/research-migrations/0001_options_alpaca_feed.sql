-- ADR 0134: Alpaca's indicative option chains replace CBOE's blocked file.
ALTER TABLE "option_chain_snapshot" DROP CONSTRAINT "option_chain_snapshot_feed";--> statement-breakpoint
ALTER TABLE "option_chain_snapshot" ADD COLUMN "open_interest_date" date;--> statement-breakpoint
ALTER TABLE "option_chain_snapshot" ADD CONSTRAINT "option_chain_snapshot_feed" CHECK (feed = ANY (ARRAY['cboe'::text, 'opra'::text, 'alpaca_indicative'::text]));
