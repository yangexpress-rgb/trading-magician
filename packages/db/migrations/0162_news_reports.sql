CREATE TYPE "public"."news_report_status" AS ENUM('pending', 'ready', 'failed');--> statement-breakpoint
CREATE TABLE "news_report" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"symbol" text NOT NULL,
	"status" "news_report_status" DEFAULT 'pending' NOT NULL,
	"articles" jsonb,
	"source" text,
	"message" text,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "news_report_symbol" CHECK ("news_report"."symbol" ~ '^[A-Z][A-Z0-9.]{0,9}$'),
	CONSTRAINT "news_report_ready_has_articles" CHECK (("news_report"."status" = 'ready') = ("news_report"."articles" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "news_report" ADD CONSTRAINT "news_report_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "news_report_pending_idx" ON "news_report" USING btree ("created_at") WHERE "news_report"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "news_report_reuse_idx" ON "news_report" USING btree ("user_id","symbol","created_at");--> statement-breakpoint
-- News for the ticker pop-up (N659, ADR 0180): people ask for a ticker's news,
-- the worker answers from the price feed's news service.
CREATE TRIGGER news_report_set_updated_at BEFORE UPDATE ON "news_report"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
ALTER TABLE "news_report" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_report" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "news_report" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON "news_report" TO tm_app;
--> statement-breakpoint
GRANT UPDATE (status, articles, source, message, lease_expires_at, attempts) ON "news_report" TO tm_app;
--> statement-breakpoint
-- The worker claims pending news across tenants, then answers each in its
-- tenant's scope. Claiming also clears news older than a day: a cache, not a record.
CREATE FUNCTION claim_news_reports(p_lease_seconds integer, p_limit integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_lease_seconds NOT BETWEEN 5 AND 3600 OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  DELETE FROM news_report WHERE created_at < now() - interval '1 day';

  RETURN QUERY
  UPDATE news_report AS r
     SET lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         attempts = r.attempts + 1
   WHERE r.id IN (
           SELECT p.id FROM news_report AS p
            WHERE p.status = 'pending'
              AND (p.lease_expires_at IS NULL OR p.lease_expires_at < now())
            ORDER BY p.created_at
            FOR UPDATE SKIP LOCKED
            LIMIT p_limit)
  RETURNING r.id, r.user_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_news_reports(integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_news_reports(integer, integer) TO tm_app;

--> statement-breakpoint
-- The purge (ADR 0039) also removes cached ticker news (N659).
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
