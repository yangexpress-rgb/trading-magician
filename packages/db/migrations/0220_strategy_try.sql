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
GRANT SELECT, INSERT, UPDATE ON "strategy_try" TO tm_app;;--> statement-breakpoint
-- Account purge (design v1.1 D1): the tries go with the account's back tests.
CREATE OR REPLACE FUNCTION purge_deleted_accounts(p_after_days integer, p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_user record;
  v_count integer := 0;
BEGIN
  IF p_after_days < 30 THEN
    RAISE EXCEPTION 'accounts are kept at least 30 days after deletion'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_user IN
    SELECT id, email FROM "user"
     WHERE deleted_at IS NOT NULL
       AND purged_at IS NULL
       AND deleted_at <= now() - make_interval(days => p_after_days)
     ORDER BY deleted_at
     LIMIT greatest(p_limit, 1)
     FOR UPDATE SKIP LOCKED
  LOOP
    -- Sign-in material and anything that names the person.
    DELETE FROM "session" WHERE user_id = v_user.id;
    DELETE FROM "account" WHERE user_id = v_user.id;
    DELETE FROM "verification" WHERE value = v_user.id::text OR identifier = v_user.email;
    -- Provider keys: connections keep their rows (orders point at them) but lose the key.
    UPDATE data_feed_connection
       SET credential_ref = NULL, is_active = false, name = 'Deleted feed', last_error = NULL,
           -- A custom feed must keep a config (0053), so its settings become empty.
           config = CASE WHEN config IS NULL THEN NULL ELSE '{}'::jsonb END
     WHERE user_id = v_user.id;
    UPDATE broker_connection
       SET credential_ref = NULL, is_active = false, name = 'Deleted platform', last_error = NULL
     WHERE user_id = v_user.id;
    DELETE FROM credential WHERE user_id = v_user.id;
    UPDATE trading_account
       SET nickname = 'Deleted account', masked_external_id = '••••', external_id = NULL,
           is_active = false
     WHERE user_id = v_user.id;
    -- Strategies stay because orders and versions point at them; their own words go.
    UPDATE strategy
       SET name = 'Deleted strategy', description = '', tags = '{}'
     WHERE user_id = v_user.id;
    -- Not order records: back tests, notifications and research caches.
    -- N1006: the tries ledger, the owner's words about each change and its scores.
    DELETE FROM strategy_try WHERE user_id = v_user.id;
    DELETE FROM backtest_run WHERE user_id = v_user.id;
    DELETE FROM notification WHERE user_id = v_user.id;
    DELETE FROM instrument_lookup WHERE user_id = v_user.id;
    DELETE FROM price_chart WHERE user_id = v_user.id;
    DELETE FROM stock_screen WHERE user_id = v_user.id;
    DELETE FROM company_report WHERE user_id = v_user.id;
    DELETE FROM news_report WHERE user_id = v_user.id;
    -- Custom REST feeds (0053): saved tests, cached answers and request counts.
    DELETE FROM custom_feed_test WHERE user_id = v_user.id;
    DELETE FROM custom_feed_cache WHERE user_id = v_user.id;
    DELETE FROM custom_feed_usage WHERE user_id = v_user.id;
    -- AI agent connections (0092): credentials, codes, activity and the connections.
    DELETE FROM agent_credential WHERE user_id = v_user.id;
    DELETE FROM agent_oauth_code WHERE user_id = v_user.id;
    DELETE FROM agent_call_log WHERE user_id = v_user.id;
    DELETE FROM screen_snapshot WHERE user_id = v_user.id;
    DELETE FROM ai_assistant WHERE user_id = v_user.id;
    -- Watch lists (0100): group names are the person's own words.
    DELETE FROM watch_list_item WHERE user_id = v_user.id;
    DELETE FROM watch_list_group WHERE user_id = v_user.id;
    DELETE FROM watch_list_view WHERE user_id = v_user.id;
    DELETE FROM order_price_view WHERE user_id = v_user.id;
    -- List layouts (0150).
    DELETE FROM list_layout WHERE user_id = v_user.id;
    DELETE FROM agent_connection WHERE user_id = v_user.id;
    -- Pattern discovery (0093): scans, with their patterns and occurrences, are research.
    DELETE FROM pattern_scan WHERE user_id = v_user.id;
    -- Shares (0071): names go; what the person sent and nobody took goes too.
    UPDATE strategy_share SET sender_name = NULL WHERE sender_id = v_user.id;
    UPDATE strategy_share SET recipient_name = NULL WHERE recipient_id = v_user.id;
    UPDATE strategy_share SET snapshot = '{}'::jsonb, note = NULL
     WHERE sender_id = v_user.id AND status <> 'accepted';
    UPDATE profile SET display_name = 'Deleted account', notification_prefs = '{}'
     WHERE user_id = v_user.id;
    UPDATE "user"
       SET name = 'Deleted account',
           email = 'deleted-' || id::text || '@deleted.invalid',
           email_verified = false,
           image = NULL,
           purged_at = now()
     WHERE id = v_user.id;
    INSERT INTO audit_event (user_id, actor_type, action, resource_type, resource_id)
      VALUES (v_user.id, 'system', 'account.purged', 'user', v_user.id);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$$;
