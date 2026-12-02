-- What the broker says each account holds (N514, ADR 0139 amended): its
-- positions with quantity, price and value, kept with the broker figures for
-- the holdings list on Performance › Accounts.
ALTER TABLE "trading_account" ADD COLUMN "broker_positions" jsonb;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_positions_at" timestamp with time zone;
