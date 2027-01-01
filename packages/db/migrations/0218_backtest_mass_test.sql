-- N995 (ADR 0257): a Mass Test queues a set of back tests over back-to-back periods. Each run
-- keeps its set, its place in it (1 = the latest period), the set's size and each run's length.
-- All four stay null for a single run.
ALTER TABLE "backtest_run" ADD COLUMN "mass_test_id" uuid;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "mass_test_run" smallint;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "mass_test_runs" smallint;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "mass_test_each" text;--> statement-breakpoint
CREATE INDEX "backtest_run_mass_test_idx" ON "backtest_run" USING btree ("mass_test_id") WHERE "backtest_run"."mass_test_id" is not null;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_mass_test" CHECK (("backtest_run"."mass_test_id" is null and "backtest_run"."mass_test_run" is null and "backtest_run"."mass_test_runs" is null and "backtest_run"."mass_test_each" is null) or ("backtest_run"."mass_test_id" is not null and "backtest_run"."mass_test_run" between 1 and "backtest_run"."mass_test_runs" and "backtest_run"."mass_test_runs" between 2 and 12 and char_length("backtest_run"."mass_test_each") <= 8));