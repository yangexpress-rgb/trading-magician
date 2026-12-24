ALTER TABLE "backtest_run" ADD COLUMN "ran_on" text;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "ran_commit" text;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_ran_on_length" CHECK (char_length("backtest_run"."ran_on") <= 100);--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_ran_commit_length" CHECK (char_length("backtest_run"."ran_commit") <= 64);