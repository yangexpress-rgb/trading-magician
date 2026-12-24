CREATE TABLE "backtest_runner_setting" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"runs_on" text DEFAULT 'railway' NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_by" uuid,
	CONSTRAINT "backtest_runner_setting_one" CHECK ("backtest_runner_setting"."id" = 1),
	CONSTRAINT "backtest_runner_setting_runs_on" CHECK ("backtest_runner_setting"."runs_on" in ('railway', 'studio'))
);
--> statement-breakpoint
ALTER TABLE "companion_fetch" DROP CONSTRAINT "companion_fetch_kind";--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "claimed_under" text;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "options_legs" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "store_version" text;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "data_through" date;--> statement-breakpoint
ALTER TABLE "research_companion" ADD COLUMN "commit" text;--> statement-breakpoint
ALTER TABLE "backtest_runner_setting" ADD CONSTRAINT "backtest_runner_setting_changed_by_user_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_claimed_under" CHECK ("backtest_run"."claimed_under" is null or "backtest_run"."claimed_under" in ('railway', 'studio'));--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_store_version_length" CHECK (char_length("backtest_run"."store_version") <= 64);--> statement-breakpoint
ALTER TABLE "companion_fetch" ADD CONSTRAINT "companion_fetch_kind" CHECK ("companion_fetch"."kind" in ('members', 'bars', 'filings', 'events', 'pattern_members', 'option_signals', 'pattern_scan', 'pattern_decay_due', 'research_export', 'trackb_sip', 'lab_runs', 'lab_symbol_bars', 'index_outlook_calls', 'index_quotes', 'alpaca_probe', 'core_mirror', 'backtest_claim'));--> statement-breakpoint
ALTER TABLE "research_companion" ADD CONSTRAINT "research_companion_commit" CHECK (char_length("research_companion"."commit") <= 64);--> statement-breakpoint
-- N817 (ADR 0223, decision 9): "Back tests run on: Railway / Studio", the owner's switch. No
-- row reads as Railway. tm_app reads it; only set_backtest_runs_on changes it.
GRANT SELECT ON TABLE backtest_runner_setting TO tm_app;
--> statement-breakpoint
-- Railway's worker claims a back test only while the setting is Railway. While it is the
-- Studio, runs wait in the queue for the Mac Studio: no fallback, no timer. The claim records
-- which setting it was made under. Lapsed runs are still ended here, as before.
CREATE OR REPLACE FUNCTION claim_backtest_run(p_worker text, p_lease_seconds integer, p_max_attempts integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_lease_seconds NOT BETWEEN 5 AND 3600 OR p_max_attempts NOT BETWEEN 1 AND 10
     OR char_length(p_worker) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE backtest_run AS r
     SET status = CASE WHEN r.cancel_requested THEN 'canceled'::backtest_run_status
                       ELSE 'failed'::backtest_run_status END,
         error = CASE WHEN r.cancel_requested THEN NULL
                      ELSE 'The back test stopped responding and was abandoned' END,
         finished_at = now(),
         lease_owner = NULL,
         lease_expires_at = NULL
   WHERE r.status = 'running'
     AND r.lease_expires_at < now()
     AND (r.cancel_requested OR r.attempts >= p_max_attempts);

  -- The setting as it stands at this claim; a change waits for the claim to finish.
  IF coalesce((SELECT s.runs_on FROM backtest_runner_setting AS s WHERE s.id = 1 FOR SHARE),
              'railway') <> 'railway' THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE backtest_run AS r
     SET status = 'running',
         lease_owner = p_worker,
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         attempts = r.attempts + 1,
         started_at = coalesce(r.started_at, now()),
         claimed_under = 'railway',
         store_version = NULL,
         data_through = NULL
   WHERE r.id = (
           SELECT c.id FROM backtest_run AS c
            WHERE (c.status = 'queued' OR (c.status = 'running' AND c.lease_expires_at < now()))
              AND NOT c.cancel_requested
            ORDER BY c.created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1)
  RETURNING r.id, r.user_id;
END
$$;
--> statement-breakpoint
-- The Mac Studio's claim, through its companion (N817): only the ML host's live pairing
-- (lab_host), only while the setting is the Studio, and never a run whose legs trade options
-- (the Studio has no options history yet; those wait). The lease is held as
-- 'studio:<connection id>', so only that pairing can renew, finish or hand back the run.
CREATE FUNCTION claim_studio_backtest_run(p_connection uuid, p_lease_seconds integer, p_max_attempts integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_lease_seconds NOT BETWEEN 5 AND 3600 OR p_max_attempts NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM lab_host AS h JOIN agent_connection AS a ON a.id = h.connection_id
     WHERE h.id = 1 AND h.connection_id = p_connection AND a.revoked_at IS NULL
  ) THEN
    RETURN;
  END IF;

  UPDATE backtest_run AS r
     SET status = CASE WHEN r.cancel_requested THEN 'canceled'::backtest_run_status
                       ELSE 'failed'::backtest_run_status END,
         error = CASE WHEN r.cancel_requested THEN NULL
                      ELSE 'The back test stopped responding and was abandoned' END,
         finished_at = now(),
         lease_owner = NULL,
         lease_expires_at = NULL
   WHERE r.status = 'running'
     AND r.lease_expires_at < now()
     AND (r.cancel_requested OR r.attempts >= p_max_attempts);

  IF coalesce((SELECT s.runs_on FROM backtest_runner_setting AS s WHERE s.id = 1 FOR SHARE),
              'railway') <> 'studio' THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE backtest_run AS r
     SET status = 'running',
         lease_owner = 'studio:' || p_connection::text,
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         attempts = r.attempts + 1,
         started_at = coalesce(r.started_at, now()),
         claimed_under = 'studio'
   WHERE r.id = (
           SELECT c.id FROM backtest_run AS c
            WHERE (c.status = 'queued' OR (c.status = 'running' AND c.lease_expires_at < now()))
              AND NOT c.cancel_requested
              AND NOT c.options_legs
            ORDER BY c.created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1)
  RETURNING r.id, r.user_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_studio_backtest_run(uuid, integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_studio_backtest_run(uuid, integer, integer) TO tm_app;
--> statement-breakpoint
-- Whose run a Studio lease is on, so the companion's calls can act inside that tenant. Only
-- the pairing that holds the lease gets an answer.
CREATE FUNCTION studio_backtest_owner(p_run uuid, p_connection uuid) RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT r.user_id FROM backtest_run AS r
     WHERE r.id = p_run AND r.status = 'running'
       AND r.lease_owner = 'studio:' || p_connection::text
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION studio_backtest_owner(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION studio_backtest_owner(uuid, uuid) TO tm_app;
--> statement-breakpoint
-- The setting and the Studio's last contact (the ML host's pairing: its last call or hello),
-- version and commit, for Settings and for a waiting run's words. Any member may ask: only
-- the setting, one name and three short values are read.
CREATE FUNCTION backtest_runner_status()
  RETURNS TABLE (runs_on text, changed_at timestamptz, studio_name text,
                 studio_contact_at timestamptz, studio_version text, studio_commit text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT coalesce(s.runs_on, 'railway'), s.changed_at, a.name,
           greatest(a.last_used_at, c.seen_at), c.version, c."commit"
      FROM (SELECT 1) AS one
      LEFT JOIN backtest_runner_setting AS s ON s.id = 1
      LEFT JOIN lab_host AS h ON h.id = 1
      LEFT JOIN agent_connection AS a ON a.id = h.connection_id AND a.revoked_at IS NULL
      LEFT JOIN research_companion AS c ON c.connection_id = a.id
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION backtest_runner_status() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION backtest_runner_status() TO tm_app;
--> statement-breakpoint
-- The owner's click: only a platform admin, as the caller, changes where back tests run.
CREATE FUNCTION set_backtest_runs_on(p_runs_on text) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM platform_admin WHERE user_id = app_current_user_id()) THEN
    RAISE EXCEPTION 'only a platform admin chooses where back tests run'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_runs_on NOT IN ('railway', 'studio') THEN
    RAISE EXCEPTION 'back tests run on railway or studio' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO backtest_runner_setting (id, runs_on, changed_at, changed_by)
    VALUES (1, p_runs_on, now(), app_current_user_id())
    ON CONFLICT (id) DO UPDATE SET runs_on = excluded.runs_on,
      changed_at = excluded.changed_at, changed_by = excluded.changed_by;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION set_backtest_runs_on(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_backtest_runs_on(text) TO tm_app;
--> statement-breakpoint
-- N817: the companion's hello also says which commit it runs.
GRANT UPDATE ("commit") ON "research_companion" TO tm_app;
