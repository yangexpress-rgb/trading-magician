ALTER TABLE "strategy_runtime" ADD COLUMN "dry_run" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- N958 (ADR 0241): only a live run is ever in a dry run.
ALTER TABLE "strategy_runtime" ADD CONSTRAINT "strategy_runtime_dry_run_live"
  CHECK (NOT "dry_run" OR "mode" = 'live');
--> statement-breakpoint
-- N958 (ADR 0241): live is separated. The worker leases paper runs and checks paper platforms;
-- only the live service leases live runs and checks live platforms. The three-argument
-- functions stay for a worker still on the old code during a deploy.
CREATE FUNCTION claim_strategy_runtimes(p_worker text, p_lease_seconds integer, p_limit integer,
    p_mode trading_mode)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_lease_seconds NOT BETWEEN 5 AND 3600 OR p_limit NOT BETWEEN 1 AND 100
     OR char_length(p_worker) NOT BETWEEN 1 AND 100 OR p_mode IS NULL THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY
  UPDATE strategy_runtime AS r
     SET lease_owner = p_worker,
         lease_expires_at = now() + make_interval(secs => p_lease_seconds)
   WHERE r.id IN (
           SELECT c.id FROM strategy_runtime AS c
            WHERE c.mode = p_mode
              AND (c.lease_expires_at IS NULL OR c.lease_expires_at < now())
              AND (c.status <> 'stopped' OR EXISTS (
                     SELECT 1 FROM order_intent AS i
                       JOIN broker_order AS b ON b.intent_id = i.id
                      WHERE i.runtime_id = c.id
                        AND b.state IN ('ready', 'submitted', 'acknowledged', 'partially_filled')))
            ORDER BY c.lease_expires_at NULLS FIRST, c.started_at
            FOR UPDATE SKIP LOCKED
            LIMIT p_limit)
  RETURNING r.id, r.user_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_strategy_runtimes(text, integer, integer, trading_mode) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_strategy_runtimes(text, integer, integer, trading_mode) TO tm_app;
--> statement-breakpoint
CREATE FUNCTION claim_broker_checks(p_lease_seconds integer, p_every_seconds integer,
    p_limit integer, p_environment trading_mode)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_lease_seconds NOT BETWEEN 5 AND 3600 OR p_every_seconds NOT BETWEEN 10 AND 86400
     OR p_limit NOT BETWEEN 1 AND 100 OR p_environment IS NULL THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY
  UPDATE broker_connection AS b
     SET check_lease_expires_at = now() + make_interval(secs => p_lease_seconds)
   WHERE b.id IN (
           SELECT c.id FROM broker_connection AS c
            WHERE c.environment = p_environment
              AND (c.check_lease_expires_at IS NULL OR c.check_lease_expires_at < now())
              AND (c.check_requested_at IS NOT NULL
                   OR (c.is_active AND (c.last_checked_at IS NULL
                       OR c.last_checked_at < now() - make_interval(secs => p_every_seconds))))
            ORDER BY c.check_requested_at NULLS LAST, c.last_checked_at NULLS FIRST
            FOR UPDATE SKIP LOCKED
            LIMIT p_limit)
  RETURNING b.id, b.user_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_broker_checks(integer, integer, integer, trading_mode) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_broker_checks(integer, integer, integer, trading_mode) TO tm_app;
