-- An account that is turned off is not valued any more (N827). Its earlier rows stay as they are.
-- Without this, an inactive account kept being read through its platform's key, which can belong
-- to another account, and collected that account's figures under its own name.
CREATE OR REPLACE FUNCTION claim_valuations(p_lease_seconds integer, p_every_seconds integer, p_limit integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_lease_seconds NOT BETWEEN 5 AND 3600 OR p_every_seconds NOT BETWEEN 10 AND 86400
     OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY
  UPDATE trading_account AS a
     SET valuation_lease_expires_at = now() + make_interval(secs => p_lease_seconds)
   WHERE a.id IN (
           SELECT t.id FROM trading_account AS t
            WHERE t.is_active
              AND (t.valuation_lease_expires_at IS NULL OR t.valuation_lease_expires_at < now())
              AND (t.valued_at IS NULL OR t.valued_at < now() - make_interval(secs => p_every_seconds))
            ORDER BY t.valued_at NULLS FIRST
            FOR UPDATE SKIP LOCKED
            LIMIT p_limit)
  RETURNING a.id, a.user_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_valuations(integer, integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_valuations(integer, integer, integer) TO tm_app;
