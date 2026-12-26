ALTER TABLE "backtest_run" ADD COLUMN "pinned_runner" text;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_pinned_runner" CHECK ("backtest_run"."pinned_runner" is null or "backtest_run"."pinned_runner" = 'studio');--> statement-breakpoint
-- N824: a run a platform admin pins to the Studio (the parity runs before the owner switches
-- the setting). Railway's worker never claims it, whatever the setting; the Studio claims it
-- even while the setting is Railway. Every other run follows the setting as before.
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
              AND c.pinned_runner IS NULL
            ORDER BY c.created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1)
  RETURNING r.id, r.user_id;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION claim_studio_backtest_run(p_connection uuid, p_lease_seconds integer, p_max_attempts integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_all boolean;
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

  -- While the setting is Railway, only runs an admin pinned to the Studio (N824).
  v_all := coalesce((SELECT s.runs_on FROM backtest_runner_setting AS s WHERE s.id = 1 FOR SHARE),
                    'railway') = 'studio';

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
              AND (v_all OR c.pinned_runner = 'studio')
            ORDER BY c.created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1)
  RETURNING r.id, r.user_id;
END
$$;
