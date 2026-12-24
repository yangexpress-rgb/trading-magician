CREATE TABLE "market_store_coverage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"source" text NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"store_version" text NOT NULL,
	"data_through" date,
	"payload" jsonb NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "market_store_coverage_version" CHECK (char_length("market_store_coverage"."store_version") BETWEEN 1 AND 80)
);
--> statement-breakpoint
ALTER TABLE "companion_fetch" DROP CONSTRAINT "companion_fetch_kind";--> statement-breakpoint
ALTER TABLE "companion_push" DROP CONSTRAINT "companion_push_kind";--> statement-breakpoint
ALTER TABLE "market_store_coverage" ADD CONSTRAINT "market_store_coverage_connection_id_agent_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."agent_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "market_store_coverage_latest_idx" ON "market_store_coverage" USING btree ("connection_id","received_at");--> statement-breakpoint
ALTER TABLE "companion_fetch" ADD CONSTRAINT "companion_fetch_kind" CHECK ("companion_fetch"."kind" in ('members', 'bars', 'filings', 'events', 'pattern_members', 'option_signals', 'pattern_scan', 'pattern_decay_due', 'research_export', 'trackb_sip', 'lab_runs', 'lab_symbol_bars', 'index_outlook_calls', 'index_quotes', 'alpaca_probe', 'core_mirror'));--> statement-breakpoint
ALTER TABLE "companion_push" ADD CONSTRAINT "companion_push_kind" CHECK ("companion_push"."kind" in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report', 'study_register', 'study_results', 'lab_status', 'lab_run_state', 'lab_run_result', 'lab_lockbox_result', 'index_outlook_snapshot', 'index_outlook_outcome', 'market_store_coverage'));--> statement-breakpoint
-- The Mac Studio store's coverage summaries (ADR 0223, spec rule L4, N816).
-- Only the worker writes them (applying the store's push) and prunes the
-- history; in the web app only a platform admin reads them.
ALTER TABLE "market_store_coverage" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY market_store_coverage_admin_read ON "market_store_coverage" FOR SELECT TO tm_app
  USING (app_current_user_id() IS NOT NULL AND is_platform_admin());
--> statement-breakpoint
CREATE POLICY market_store_coverage_worker ON "market_store_coverage" TO tm_secrets
  USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT SELECT ON TABLE market_store_coverage TO tm_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE market_store_coverage TO tm_secrets;
