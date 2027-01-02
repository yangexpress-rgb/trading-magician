-- N1006 amended (ADR 0267, Strategy Tune 2a): the ledger tells a declared try (scored to be
-- kept or dropped; the count the search's deflation and overfitting checks use) from a
-- diagnosis look (changed nothing; counts toward seen years only), and keeps the years and
-- outcome of a look entered by hand.
ALTER TABLE "strategy_try" ADD COLUMN "purpose" text DEFAULT 'try' NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_try" ADD COLUMN "years" integer[];--> statement-breakpoint
ALTER TABLE "strategy_try" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "strategy_try" ADD CONSTRAINT "strategy_try_purpose" CHECK ("strategy_try"."purpose" in ('try', 'diagnosis'));--> statement-breakpoint
ALTER TABLE "strategy_try" ADD CONSTRAINT "strategy_try_outcome_length" CHECK (char_length("strategy_try"."outcome") <= 500);--> statement-breakpoint
ALTER TABLE "strategy_try" ADD CONSTRAINT "strategy_try_what_if_is_try" CHECK ("strategy_try"."kind" <> 'what_if' or "strategy_try"."purpose" = 'try');