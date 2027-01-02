-- N997 (ADR 0258, Strategy Tune 1a): a traced back test's session-by-session record, in
-- pages. Research data like the position timeline: same tenant rule, same purge.
CREATE TABLE "backtest_trace_page" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"page" integer NOT NULL,
	"rows" jsonb NOT NULL,
	CONSTRAINT "backtest_trace_page_uq" UNIQUE("run_id","page"),
	CONSTRAINT "backtest_trace_page_page" CHECK ("backtest_trace_page"."page" >= 0)
);
--> statement-breakpoint
ALTER TABLE "backtest_trace_page" ADD CONSTRAINT "backtest_trace_page_run_id_user_id_backtest_run_id_user_id_fk" FOREIGN KEY ("run_id","user_id") REFERENCES "public"."backtest_run"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backtest_trace_page" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "backtest_trace_page" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "backtest_trace_page" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "backtest_trace_page" TO tm_app;--> statement-breakpoint
CREATE OR REPLACE FUNCTION purge_research_users(p_user_ids uuid[]) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_rows integer := 0;
  v_n integer;
BEGIN
  DELETE FROM backtest_trade WHERE user_id = ANY (p_user_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  DELETE FROM backtest_position_page WHERE user_id = ANY (p_user_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  DELETE FROM backtest_trace_page WHERE user_id = ANY (p_user_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  DELETE FROM pattern_occurrence WHERE user_id = ANY (p_user_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  DELETE FROM pattern WHERE user_id = ANY (p_user_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  DELETE FROM pattern_scan WHERE user_id = ANY (p_user_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  RETURN v_rows;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION research_user_ids() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT user_id FROM backtest_trade UNION SELECT user_id FROM backtest_position_page
  UNION SELECT user_id FROM backtest_trace_page
  UNION SELECT user_id FROM pattern_scan
  UNION SELECT user_id FROM pattern UNION SELECT user_id FROM pattern_occurrence
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION research_trade_run_ids() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT run_id FROM backtest_trade UNION SELECT run_id FROM backtest_position_page
  UNION SELECT run_id FROM backtest_trace_page
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION delete_research_trades(p_run_ids uuid[]) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_rows integer := 0;
  v_n integer;
BEGIN
  DELETE FROM backtest_trade WHERE run_id = ANY (p_run_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  DELETE FROM backtest_position_page WHERE run_id = ANY (p_run_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  DELETE FROM backtest_trace_page WHERE run_id = ANY (p_run_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
  RETURN v_rows;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION research_tables_in_core() RETURNS SETOF text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t text; n integer;
BEGIN
  FOREACH t IN ARRAY ARRAY['option_contract', 'option_chain_snapshot', 'factor_snapshot',
    'factor_coverage', 'pattern_scan', 'pattern', 'pattern_occurrence', 'ml_feature_snapshot',
    'ml_label', 'ml_evaluation', 'ml_report', 'ml_frozen_as_of', 'backtest_trade',
    'backtest_position_page', 'backtest_trace_page'] LOOP
    IF EXISTS (SELECT 1 FROM pg_class WHERE relname = t AND relkind = 'r') THEN
      EXECUTE format('SELECT 1 FROM %I LIMIT 1', t);
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n > 0 THEN RETURN NEXT t; END IF;
    END IF;
  END LOOP;
END
$$;
