-- How the replay entered the state a state-machine run started in (N523,
-- ADR 0147): kept on the Start transition so order Details can show the row
-- and values behind a Start rebalance. Null on rows from before.
ALTER TABLE "strategy_transition" ADD COLUMN "entered_on" date;--> statement-breakpoint
ALTER TABLE "strategy_transition" ADD COLUMN "entered_from_state_id" text;--> statement-breakpoint
ALTER TABLE "strategy_transition" ADD COLUMN "entered_row_id" text;--> statement-breakpoint
ALTER TABLE "strategy_transition" ADD COLUMN "entered_why" jsonb;