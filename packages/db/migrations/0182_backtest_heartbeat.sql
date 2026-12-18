-- N773 (spec Dec 18 Q4): a running back test's heartbeat (stage, bars done out of the total).
ALTER TABLE "backtest_run" ADD COLUMN "progress" jsonb;--> statement-breakpoint
-- A queued run's place in the queue, across every tenant, as claim_backtest_run takes them:
-- oldest first, counting queued runs and running ones whose lease has lapsed. Callers see
-- only their own run's place, never anything about the runs ahead of it.
CREATE FUNCTION backtest_queue_position(p_run uuid) RETURNS integer
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT 1 + (
      SELECT count(*)::integer FROM backtest_run AS c
       WHERE (c.status = 'queued' OR (c.status = 'running' AND c.lease_expires_at < now()))
         AND NOT c.cancel_requested
         AND (c.created_at, c.id) < (r.created_at, r.id)
    )
      FROM backtest_run AS r
     WHERE r.id = p_run
       AND r.user_id = app_current_user_id()
       AND r.status = 'queued'
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION backtest_queue_position(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION backtest_queue_position(uuid) TO tm_app;
