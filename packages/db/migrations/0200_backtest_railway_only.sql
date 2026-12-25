ALTER TABLE "backtest_run" ADD COLUMN "railway_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "run_note" text;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "store_fetched" text;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_store_fetched_length" CHECK (char_length("backtest_run"."store_fetched") <= 500);--> statement-breakpoint
ALTER TABLE "backtest_run" ADD CONSTRAINT "backtest_run_note_length" CHECK (char_length("backtest_run"."run_note") <= 500);--> statement-breakpoint
-- N836: runs waiting now that read what the Studio's store does not serve go to Railway too.
UPDATE "backtest_run" SET "railway_only" = true
 WHERE "status" IN ('queued', 'running') AND "pinned_runner" IS NULL
   AND ("options_legs" OR "inputs"->>'interval' IS DISTINCT FROM '1d');--> statement-breakpoint
-- N836: four parity runs of 2026-12-24 (S00069, S00106, S00123, S00107) recorded the engine
-- commit the companion read when it started, not the one they ran. The record stays as written;
-- the note says what is right. These ids exist on staging only.
UPDATE "backtest_run" SET "run_note" =
  'The engine commit shown is wrong. The Mac Studio''s copy of the engine was at ed4f55e9 when this run ran; its companion still named 450bceb6, read when it started. The record is kept as written.'
 WHERE "id" IN ('0c19eaa7-8d61-4f28-9518-1e319383df4e', '6ed917a4-0b56-4862-a8ac-ef928bd85f55',
                'b9550989-9f66-4e4f-9182-17cb743fa691', 'ce0604ea-0a9a-4229-a8a8-5418c2a0f6ac');--> statement-breakpoint
-- The same for the Studio's two 5-minute runs of S00033 later that evening.
UPDATE "backtest_run" SET "run_note" =
  'The engine commit shown is wrong. The Mac Studio''s copy of the engine was at 3994a23b when this run ran; its companion still named 450bceb6, read when it started. The record is kept as written.'
 WHERE "id" IN ('1096e7a8-13ec-4a29-a8cc-c7988a257991', '599ced29-c048-43c7-b1b5-6b990fbeb198');--> statement-breakpoint
-- N836: a run the Studio cannot serve (railway_only) is Railway's whatever the setting, and never
-- the Studio's. Every other run follows the setting, and waits for the Studio while it says so.
CREATE OR REPLACE FUNCTION claim_backtest_run(p_worker text, p_lease_seconds integer, p_max_attempts integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_runs_on text;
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
  v_runs_on := coalesce((SELECT s.runs_on FROM backtest_runner_setting AS s WHERE s.id = 1 FOR SHARE),
                        'railway');

  RETURN QUERY
  UPDATE backtest_run AS r
     SET status = 'running',
         lease_owner = p_worker,
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         attempts = r.attempts + 1,
         started_at = coalesce(r.started_at, now()),
         claimed_under = v_runs_on,
         store_version = NULL,
         data_through = NULL,
         store_fetched = NULL
   WHERE r.id = (
           SELECT c.id FROM backtest_run AS c
            WHERE (c.status = 'queued' OR (c.status = 'running' AND c.lease_expires_at < now()))
              AND NOT c.cancel_requested
              AND c.pinned_runner IS NULL
              AND (v_runs_on = 'railway' OR c.railway_only)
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
              AND NOT c.railway_only
              AND (v_all OR c.pinned_runner = 'studio')
            ORDER BY c.created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1)
  RETURNING r.id, r.user_id;
END
$$;
