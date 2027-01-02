-- N1006 (ADR 0267, Strategy Tune 2a): the tries ledger. One row per "What if" (the current
-- version, the copy that states the change, its two whole runs and the score in percentages),
-- or per study try recorded by hand. A row is never deleted with its copy: a try stays counted.
CREATE TABLE "strategy_try" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"base_strategy_id" uuid NOT NULL,
	"base_version_id" uuid,
	"candidate_strategy_id" uuid,
	"candidate_version_id" uuid,
	"kind" text NOT NULL,
	"change" text NOT NULL,
	"base_run_id" uuid,
	"candidate_run_id" uuid,
	"status" text NOT NULL,
	"score" jsonb,
	"failure" text,
	"scored_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "strategy_try_kind" CHECK ("strategy_try"."kind" in ('what_if', 'study')),
	CONSTRAINT "strategy_try_status" CHECK ("strategy_try"."status" in ('running', 'scored', 'failed', 'recorded')),
	CONSTRAINT "strategy_try_change_length" CHECK (char_length("strategy_try"."change") between 1 and 2000),
	CONSTRAINT "strategy_try_failure_length" CHECK (char_length("strategy_try"."failure") <= 500)
);
--> statement-breakpoint
ALTER TABLE "strategy_try" ADD CONSTRAINT "strategy_try_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_try" ADD CONSTRAINT "strategy_try_base_strategy_id_user_id_strategy_id_user_id_fk" FOREIGN KEY ("base_strategy_id","user_id") REFERENCES "public"."strategy"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_try" ADD CONSTRAINT "strategy_try_candidate_strategy_id_strategy_id_fk" FOREIGN KEY ("candidate_strategy_id") REFERENCES "public"."strategy"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_try" ADD CONSTRAINT "strategy_try_base_run_id_backtest_run_id_fk" FOREIGN KEY ("base_run_id") REFERENCES "public"."backtest_run"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_try" ADD CONSTRAINT "strategy_try_candidate_run_id_backtest_run_id_fk" FOREIGN KEY ("candidate_run_id") REFERENCES "public"."backtest_run"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "strategy_try_base_idx" ON "strategy_try" USING btree ("base_strategy_id","created_at");--> statement-breakpoint
CREATE INDEX "strategy_try_running_idx" ON "strategy_try" USING btree ("status") WHERE "strategy_try"."status" = 'running';;--> statement-breakpoint
ALTER TABLE "strategy_try" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "strategy_try" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "strategy_try" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "strategy_try" TO tm_app;